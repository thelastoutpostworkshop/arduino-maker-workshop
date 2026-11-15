import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as ts from 'typescript';
import { test } from 'node:test';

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
