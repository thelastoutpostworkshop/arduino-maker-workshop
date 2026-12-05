import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as ts from 'typescript';
import { test } from 'node:test';
import type { ProfileSelectionResult } from '../contracts';

// Exercise the actual passive refresh function without activating VS Code or a
// toolchain. A newly written sketch.yaml must not become a selection command.
const filename = path.join(process.cwd(), 'src', 'extension.ts');
const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.ES2022, true);
const declaration = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'updateProfileStatusBarText');
assert.ok(declaration);
const script = ts.transpileModule(declaration.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test('passive profile refresh never selects a newly created profile or rewrites a missing selection', () => {
    for (const selected of [undefined, '', 'missing', 'release', 'default_profile']) {
        let profiles: string[] = [];
        const savedSelections: string[] = [];
        const messages: unknown[] = [];
        const status = { text: '' };
        const context = vm.createContext({
            arduinoYaml: { listProfiles: () => profiles },
            arduinoProject: { getCompileProfile: () => selected, setCompileProfile: (value: string) => savedSelections.push(value) },
            profileStatusBarItem: status,
            VueWebviewPanel: { sendMessage: (value: unknown) => messages.push(value) },
            ARDUINO_MESSAGES: { SET_COMPILE_PROFILE: 'set-profile' },
        });
        vm.runInContext(script, context);
        vm.runInContext('updateProfileStatusBarText()', context);
        profiles = ['release', 'debug'];
        vm.runInContext('updateProfileStatusBarText()', context);
        assert.deepEqual(savedSelections, [], `Saved selection ${String(selected)} must be preserved.`);
        assert.deepEqual(messages, [], 'Refresh must not dispatch a profile selection to Home.');
        assert.equal(status.text, `$(symbol-array) ${selected === 'release' || selected === 'default_profile' ? selected : '<none>'}`);
    }
});

test('explicit profile activation selects first only for a blank or stale selection and syncs Home', () => {
    const activate = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'activateBuildProfiles');
    assert.ok(activate);
    const activationScript = ts.transpileModule(activate.getText(source).replace(/^export\s+/, ''),
        { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    for (const selected of [undefined, '', 'missing', 'release', 'default_profile']) {
        for (const profiles of [[], ['release', 'debug']]) {
            const savedSelections: string[] = [];
            const messages: unknown[] = [];
            const states: string[] = [];
            let refreshed = 0;
            const context = vm.createContext({
                arduinoYaml: { listProfiles: () => profiles, setProfileStatus: (status: string) => states.push(status) },
                arduinoProject: { getCompileProfile: () => selected, setCompileProfile: (value: string) => savedSelections.push(value) },
                VueWebviewPanel: { sendMessage: (value: unknown) => messages.push(JSON.parse(JSON.stringify(value))) },
                PROFILES_STATUS: { ACTIVE: 'active' }, ARDUINO_MESSAGES: { SET_COMPILE_PROFILE: 'set-profile' },
                updateStateCompileUpload: () => { refreshed++; },
            });
            vm.runInContext(activationScript, context);
            vm.runInContext('activateBuildProfiles()', context);
            assert.deepEqual(states, ['active']);
            const choosesFirst = profiles.length > 0 && (!selected || selected === 'missing');
            assert.deepEqual(savedSelections, choosesFirst ? ['release'] : []);
            assert.deepEqual(messages, choosesFirst ? [{ command: 'set-profile', errorMessage: '', payload: 'release' }] : []);
            assert.equal(refreshed, 1);
        }
    }
});

function selectedResult(status: ProfileSelectionResult['status'] = 'success', changed = true): ProfileSelectionResult {
    return { schemaVersion: 1, action: 'select', status, profileName: 'debug', previousProfile: 'release',
        profilePath: path.resolve('sketch/sketch.yaml'), configurationPath: path.resolve('sketch/.vscode/arduino.json'),
        changed, durationMs: 1, notes: [] };
}

function refreshSelection(result: ProfileSelectionResult, options: {
    configurationPath?: string; selection?: string; readable?: boolean; failAt?: 'read' | 'message' | 'profiles';
} = {}) {
    const refresh = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'refreshSelectedBuildProfile');
    assert.ok(refresh);
    const refreshScript = ts.transpileModule(refresh.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const calls: string[] = [];
    const messages: unknown[] = [];
    const freshConfiguration = { compile_profile: options.selection ?? 'debug', board: 'arduino:avr:uno', port: 'COM8' };
    let configuration = { ...freshConfiguration, compile_profile: 'release' };
    const context = vm.createContext({
        path, result,
        arduinoProject: {
            readConfiguration: () => {
                calls.push('read');
                if (options.failAt === 'read') { throw new Error('Read failed'); }
                configuration = freshConfiguration;
                return options.readable ?? true;
            },
            getarduinoConfigurationPath: () => options.configurationPath ?? result.configurationPath,
            getCompileProfile: () => configuration.compile_profile,
            getArduinoConfiguration: () => configuration,
        },
        VueWebviewPanel: { sendMessage: (value: unknown) => {
            calls.push('message');
            if (options.failAt === 'message') { throw new Error('Home unavailable'); }
            messages.push(JSON.parse(JSON.stringify(value)));
        } },
        ARDUINO_MESSAGES: { ARDUINO_PROJECT_INFO: 'project-info' },
        sendBuildProfiles: () => {
            calls.push('profiles-and-status');
            if (options.failAt === 'profiles') { throw new Error('Refresh failed'); }
        },
    });
    vm.runInContext(refreshScript, context);
    vm.runInContext('refreshSelectedBuildProfile(result)', context);
    return { calls, messages, freshConfiguration };
}

test('successful selection and no-op refresh Home from saved configuration and request profile/status refresh', () => {
    for (const changed of [true, false]) {
        const result = selectedResult('success', changed);
        const observed = refreshSelection(result);
        assert.deepEqual(observed.calls, ['read', 'message', 'profiles-and-status']);
        assert.deepEqual(observed.messages, [{ command: 'project-info', errorMessage: '', payload: observed.freshConfiguration }]);
        assert.equal(result.status, 'success');
        assert.equal(result.changed, changed);
        assert.deepEqual(result.notes, []);
    }
});

test('failed or canceled selection does not read configuration or update Home', () => {
    for (const status of ['failed', 'canceled'] as const) {
        const result = selectedResult(status, false);
        const observed = refreshSelection(result);
        assert.deepEqual(observed.calls, []);
        assert.deepEqual(observed.messages, []);
        assert.deepEqual(result.notes, []);
    }
});

test('refresh failures retain the committed selection result and explain how to refresh Home', () => {
    for (const options of [{ readable: false }, { failAt: 'read' as const }, { failAt: 'message' as const }, { failAt: 'profiles' as const }]) {
        for (const changed of [true, false]) {
            const result = selectedResult('success', changed);
            result.notes.push('Original operation note');
            refreshSelection(result, options);
            assert.equal(result.status, 'success');
            assert.equal(result.changed, changed);
            assert.equal(result.notes[0], 'Original operation note');
            assert.match(result.notes[1], /selection was saved.*reopen Arduino Home/);
        }
    }
});

test('a changed project or saved selection is not displayed as the completed selection', () => {
    for (const options of [{ configurationPath: path.resolve('other-sketch/.vscode/arduino.json') }, { selection: 'release' }]) {
        const result = selectedResult();
        const observed = refreshSelection(result, options);
        assert.deepEqual(observed.calls, ['read']);
        assert.deepEqual(observed.messages, []);
        assert.equal(result.status, 'success');
        assert.equal(result.changed, true);
        assert.match(result.notes[0], /selection was saved.*reopen Arduino Home/);
    }
});
