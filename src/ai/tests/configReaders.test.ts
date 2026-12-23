import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';
import * as ts from 'typescript';
import { ARDUINO_ERRORS, type ArduinoProjectStatus } from '../../shared/messages';
import * as profileEdits from '../profileEdits';

interface ProjectReader {
    getStatus(): ArduinoProjectStatus;
    readConfiguration(): boolean;
    setPort(port: string): void;
    setBoard(board: string): void;
    getBoard(): string;
    getMonitorPortSettings(): { port: string; baudRate: number };
    getArduinoConfiguration(): { schemaVersion: number };
}

interface ProfileReader {
    getYaml(): { profiles: Record<string, unknown> } | undefined;
    getLastError(): string;
    refreshProjectState(): void;
    getProfileRemoveLocalPaths(profileName: string): boolean;
    updateProfileRemoveLocalPaths(update: { profile_name: string; remove_local_paths: boolean }): boolean;
    updateProfileFqbn(update: { profile_name: string; fqbn: string }): boolean;
}

function fixture(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'amw-config-readers-'));
    t.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
    const sketch = path.join(root, 'sketch-a');
    const otherSketch = path.join(root, 'sketch-b');
    fs.mkdirSync(sketch);
    fs.mkdirSync(otherSketch);
    const vscode = {
        workspace: { workspaceFolders: [{ uri: { fsPath: sketch } }], isTrusted: true,
            textDocuments: [] as { isDirty: boolean; uri: { scheme: string; fsPath: string } }[] },
        window: { showErrorMessage() {} },
    };
    let invalidations = 0;
    const extension: {
        arduinoProject?: ProjectReader;
        arduinoExtensionChannel: { appendLine(): void };
        arduinoCLI: { setBuildResult(value: boolean): void; getCLIStatus(): object };
        updateStateCompileUpload(): void;
    } = {
        arduinoExtensionChannel: { appendLine() {} },
        arduinoCLI: { getCLIStatus: () => ({}), setBuildResult(value) { assert.equal(value, false); invalidations++; } },
        updateStateCompileUpload() {},
    };
    const webview = { VueWebviewPanel: { sendMessage() {} }, sendBuildProfiles() {} };
    const repo = process.cwd();
    const repoRequire = createRequire(path.join(repo, 'package.json'));
    let messages: typeof import('../../shared/messages');
    function load<T>(relative: string): T {
        const filename = path.join(repo, relative);
        const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
        const module = { exports: {} as T };
        const customRequire = (name: string) => {
            if (name === 'vscode') { return vscode; }
            if (name === './extension') { return extension; }
            if (name === './VueWebviewPanel') { return webview; }
            if (name === './shared/messages') { return messages; }
            if (name === './ai/profileEdits') { return profileEdits; }
            if (name === '@microsoft/vscode-serial-monitor-api') {
                return {
                    LineEnding: { None: 'none', LF: '\n', CR: '\r', CRLF: '\r\n' },
                    Parity: { None: 'none', Odd: 'odd', Even: 'even', Mark: 'mark', Space: 'space' },
                    StopBits: { One: 'one', Onepointfive: 'onepointfive', Two: 'two' },
                };
            }
            if (name === 'path') { return path; }
            if (name === 'fs') { return fs; }
            if (name === 'yaml') { return repoRequire(name); }
            throw new Error(`Unexpected reader dependency: ${name}`);
        };
        vm.runInThisContext(`(function(require,module,exports){${source}\n})`, { filename })(customRequire, module, module.exports);
        return module.exports;
    }
    messages = load('src/shared/messages.ts');
    const projectModule = load<{ ArduinoProject: new () => ProjectReader }>('src/ArduinoProject.ts');
    const profileModule = load<{ SketchProfileManager: new () => ProfileReader }>('src/sketchProfileManager.ts');
    const project = new projectModule.ArduinoProject();
    extension.arduinoProject = project;
    const profiles = new profileModule.SketchProfileManager();
    const configPath = path.join(sketch, '.vscode', 'arduino.json');
    const yamlPath = path.join(sketch, messages.YAML_FILENAME);
    const inactiveYamlPath = path.join(sketch, messages.YAML_FILENAME_INACTIVE);
    function writeConfig(content: string) {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, content);
    }
    return {
        project, profiles, sketch, otherSketch, configPath, yamlPath, inactiveYamlPath, writeConfig, workspace: vscode.workspace,
        changeSketch: (fsPath: string) => { vscode.workspace.workspaceFolders = [{ uri: { fsPath } }]; },
        invalidations: () => invalidations,
    };
}

test('configuration inspection preserves missing and legacy files; explicit setters persist normalized state', t => {
    const f = fixture(t);
    assert.equal(f.project.readConfiguration(), true);
    assert.equal(fs.existsSync(path.join(f.sketch, '.vscode')), false);
    f.project.setPort('COM_TEST');
    assert.equal(JSON.parse(fs.readFileSync(f.configPath, 'utf8')).monitorPortSettings.port, 'COM_TEST');

    const legacy = JSON.stringify({
        board: 'arduino:avr:uno', port: 'COM_TEST', monitorPortSettings: { settings: { baudRate: 9600 } },
    }, null, 4);
    f.writeConfig(legacy);
    assert.equal(f.project.readConfiguration(), true);
    assert.equal(f.project.getBoard(), 'arduino:avr:uno');
    assert.equal(f.project.getMonitorPortSettings().baudRate, 9600);
    assert.equal(f.project.getMonitorPortSettings().port, 'COM_TEST');
    assert.equal(f.project.getArduinoConfiguration().schemaVersion, 1);
    assert.equal(fs.readFileSync(f.configPath, 'utf8'), legacy);

    f.project.setBoard('arduino:avr:nano');
    const persisted = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
    assert.equal(persisted.schemaVersion, 1);
    assert.equal(persisted.board, 'arduino:avr:nano');
    assert.equal(persisted.monitorPortSettings.baudRate, 9600);
    assert.equal(persisted.monitorPortSettings.settings, undefined);
});

test('switched, deleted, or malformed configuration cannot retain a previous target', t => {
    const f = fixture(t);
    f.writeConfig('{"board":"arduino:avr:uno"}');
    assert.equal(f.project.readConfiguration(), true);
    f.changeSketch(f.otherSketch);
    assert.equal(f.project.readConfiguration(), true);
    assert.equal(f.project.getBoard(), '');
    assert.equal(fs.existsSync(path.join(f.otherSketch, '.vscode')), false);
    f.changeSketch(f.sketch);

    for (const invalid of ['{broken', 'null', '[]', '{"board":42}', '{"monitorPortSettings":null}']) {
        f.writeConfig('{"board":"arduino:avr:uno"}');
        assert.equal(f.project.readConfiguration(), true);
        f.writeConfig(invalid);
        assert.equal(f.project.readConfiguration(), false);
        assert.equal(f.project.getBoard(), '');
        assert.equal(fs.readFileSync(f.configPath, 'utf8'), invalid);
    }
    f.writeConfig('{"board":"arduino:avr:uno"}');
    assert.equal(f.project.readConfiguration(), true);
    fs.unlinkSync(f.configPath);
    assert.equal(f.project.readConfiguration(), true);
    assert.equal(f.project.getBoard(), '');
    assert.equal(fs.existsSync(f.configPath), false);
});

test('defaults-only and malformed YAML inspection preserves original files and active status', t => {
    const f = fixture(t);
    for (const content of ['default_fqbn: arduino:avr:uno\ndefault_port: COM_TEST\n', 'profiles: {}\n']) {
        fs.writeFileSync(f.yamlPath, content);
        assert.deepEqual(f.profiles.getYaml()?.profiles, {});
        assert.equal(fs.readFileSync(f.yamlPath, 'utf8'), content);
        assert.equal(fs.existsSync(f.inactiveYamlPath), false);
    }
    for (const content of ['profiles: [', 'profiles: []\n', 'profiles:\n  broken: null\n', '[]\n', 'null\n']) {
        fs.writeFileSync(f.yamlPath, content);
        assert.equal(f.profiles.getYaml(), undefined);
        assert.notEqual(f.profiles.getLastError(), '');
        assert.equal(fs.readFileSync(f.yamlPath, 'utf8'), content);
        assert.equal(fs.existsSync(f.inactiveYamlPath), false);
    }
    const inactiveContent = fs.readFileSync(f.yamlPath, 'utf8');
    fs.unlinkSync(f.yamlPath);
    fs.writeFileSync(f.inactiveYamlPath, inactiveContent);
    assert.equal(f.profiles.getYaml(), undefined);
    assert.notEqual(f.profiles.getLastError(), '');
    assert.equal(fs.readFileSync(f.inactiveYamlPath, 'utf8'), inactiveContent);
    assert.equal(fs.existsSync(f.yamlPath), false);
});

test('profile inspection invalidates changed targets and malformed active profiles, while allowing port changes', t => {
    const f = fixture(t);
    f.writeConfig('{"compile_profile":"uno"}');
    assert.equal(f.project.readConfiguration(), true);
    f.profiles.refreshProjectState();
    fs.writeFileSync(f.yamlPath, 'profiles:\n  uno:\n    fqbn: arduino:avr:uno\n    port: COM_TEST\n');
    assert.ok(f.profiles.getYaml());
    const baseline = f.invalidations();
    fs.writeFileSync(f.yamlPath, 'profiles:\n  uno:\n    fqbn: arduino:avr:uno\n    port: COM_OTHER\n');
    assert.ok(f.profiles.getYaml());
    assert.equal(f.invalidations(), baseline);
    fs.writeFileSync(f.yamlPath, 'profiles:\n  uno:\n    fqbn: arduino:avr:nano\n');
    assert.ok(f.profiles.getYaml());
    assert.equal(f.invalidations(), baseline + 1);
    fs.writeFileSync(f.yamlPath, 'profiles: [');
    assert.equal(f.profiles.getYaml(), undefined);
    assert.equal(f.invalidations(), baseline + 2);
    assert.equal(f.profiles.getYaml(), undefined);
    assert.equal(f.invalidations(), baseline + 2);
});

test('the path checkbox preserves comments, existing compiler flags and inactive profiles', t => {
    const f = fixture(t);
    f.writeConfig('{"compile_profile":"dev"}');
    assert.equal(f.project.readConfiguration(), true);
    const source = '# Board settings\r\nprofiles:\r\n  dev:\r\n    fqbn: "esp32:esp32:esp32s3" # board\r\n' +
        '    build_properties: [compiler.cpp.extra_flags=-DEXISTING]\r\n  other: { fqbn: arduino:avr:uno }\r\n';
    fs.writeFileSync(f.yamlPath, source);
    assert.equal(f.profiles.getProfileRemoveLocalPaths('dev'), false);
    const before = f.invalidations();
    const toggle = (enabled: boolean) =>
        f.profiles.updateProfileRemoveLocalPaths({ profile_name: 'dev', remove_local_paths: enabled });
    assert.ok(toggle(true), f.profiles.getLastError());
    assert.equal(f.profiles.getProfileRemoveLocalPaths('dev'), true);
    assert.equal(f.profiles.getProfileRemoveLocalPaths('other'), false);
    assert.equal(f.invalidations(), before + 1);
    assert.ok(toggle(false), f.profiles.getLastError());
    assert.equal(f.invalidations(), before + 2);
    assert.equal(fs.readFileSync(f.yamlPath, 'utf8'), source);
    fs.renameSync(f.yamlPath, f.inactiveYamlPath);
    assert.ok(toggle(true), f.profiles.getLastError());
    assert.equal(f.profiles.getProfileRemoveLocalPaths('dev'), true);
    assert.equal(fs.existsSync(f.yamlPath), false);
    assert.equal(f.invalidations(), before + 2);
});

test('the path checkbox rejects dirty YAML, invalid payloads and untrusted workspaces', t => {
    const f = fixture(t);
    const source = 'profiles:\n  dev: {fqbn: esp32:esp32:esp32s3}\n';
    fs.writeFileSync(f.yamlPath, source);
    const edit = { profile_name: 'dev', remove_local_paths: true };
    f.workspace.textDocuments.push({ isDirty: true, uri: { fsPath: f.yamlPath, scheme: 'file' } });
    assert.equal(f.profiles.updateProfileRemoveLocalPaths(edit), false);
    assert.match(f.profiles.getLastError(), /Save the profile/);
    f.workspace.textDocuments.length = 0;
    assert.equal(f.profiles.updateProfileRemoveLocalPaths({ ...edit, remove_local_paths: 'yes' as unknown as boolean }), false);
    f.workspace.isTrusted = false;
    assert.equal(f.profiles.updateProfileRemoveLocalPaths(edit), false);
    assert.equal(fs.readFileSync(f.yamlPath, 'utf8'), source);
    fs.writeFileSync(f.yamlPath, 'profiles:\n  dev: {fqbn: esp32:esp32:esp32s3, remove_local_paths: "true"}\n');
    assert.equal(f.profiles.getYaml(), undefined);
    assert.match(f.profiles.getLastError(), /remove_local_paths/);
});

test('profile board options can be restored after removing the last option', t => {
    const f = fixture(t);
    fs.writeFileSync(f.yamlPath, 'profiles:\n  dev: {fqbn: esp32:esp32:esp32s3, remove_local_paths: true}\n');
    assert.ok(f.profiles.updateProfileFqbn({ profile_name: 'dev', fqbn: 'CPUFreq=240' }));
    assert.deepEqual(f.profiles.getYaml()?.profiles.dev, { fqbn: 'esp32:esp32:esp32s3:CPUFreq=240', remove_local_paths: true });
});

test('a sketch added after opening a folder refreshes Home and AI once per change in status', async t => {
    const f = fixture(t);
    // Exercise the extension's real event handlers with an isolated workspace and project reader.
    const filename = path.join(process.cwd(), 'src', 'extension.ts');
    const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.ES2022, true);
    const functions = source.statements.filter(node => ts.isFunctionDeclaration(node)
        && ['watchProjectFiles', 'isWithin'].includes(node.name?.text ?? ''));
    const script = ts.transpileModule(functions.map(fn => fn.getText(source)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
    const uri = (name: string) => ({ fsPath: path.join(f.sketch, name) });
    const folder = { uri: uri(''), index: 0 };
    type FileUri = ReturnType<typeof uri>;
    let created!: (event: { files: FileUri[] }) => Promise<void>;
    let renamed!: (event: { files: { oldUri: FileUri; newUri: FileUri }[] }) => Promise<void>;
    let changed!: (file: FileUri) => Promise<void>;
    let deleted!: (file: FileUri) => Promise<void>;
    const workspace = {
        workspaceFolders: [folder],
        fs: { readDirectory: async () => fs.readdirSync(f.sketch).map(name => [name, 1]) },
        createFileSystemWatcher: () => ({
            onDidCreate() {}, onDidChange(handler: typeof changed) { changed = handler; },
            onDidDelete(handler: typeof deleted) { deleted = handler; }, dispose() {},
        }),
        onDidCreateFiles(handler: typeof created) { created = handler; },
        onDidRenameFiles(handler: typeof renamed) { renamed = handler; },
        onDidDeleteFiles() {}, onDidChangeWorkspaceFolders() {}, onDidChangeTextDocument() {},
    };
    const home: ArduinoProjectStatus[] = [];
    let starts = 0, connections = 0, builds = 0;
    const context = vm.createContext({
        workspace, path, RelativePattern: class {}, Disposable: class {}, FileType: { Directory: 2 },
        ARDUINO_ERRORS, ARDUINO_SKETCH_EXTENSION: '.ino', YAML_FILENAME: 'sketch.yaml', watchedGlob: '**/*.ino',
        arduinoProject: f.project, arduinoCLI: { setBuildResult: () => { builds++; } },
        isWatchedExtension: (name: string) => name.endsWith('.ino'), updateStateCompileUpload() {},
        VueWebviewPanel: { currentPanel: {}, refreshActiveProject: () => home.push({ ...f.project.getStatus() }) },
    });
    vm.runInContext(script.outputText, context);
    const files = context.watchProjectFiles({ subscriptions: [] }, async () => {
        starts++;
        files.watchSources();
        return true;
    }, () => { connections++; });
    await files.watchFolder();
    await created({ files: [uri('nested/nested.ino'), uri('../sketch-b/sketch-b.ino'), uri('main.cpp')] });
    assert.equal(starts, 0);
    const main = uri('sketch-a.ino'), wrong = uri('other.ino'), second = uri('second.ino');
    fs.writeFileSync(main.fsPath, '');
    await created({ files: [main] });
    assert.equal(starts, 1);
    fs.unlinkSync(main.fsPath);
    await deleted(main);
    assert.equal(home[0]?.status, ARDUINO_ERRORS.NO_INO_FILES);
    fs.writeFileSync(main.fsPath, '');
    await created({ files: [main] });
    await changed(main);
    fs.writeFileSync(second.fsPath, '');
    await created({ files: [second] });
    fs.unlinkSync(second.fsPath);
    await deleted(second);
    assert.equal(home.length, 2, 'duplicate events, edits and secondary files should not reset Home');
    for (const [oldUri, newUri] of [[main, wrong], [wrong, second], [second, main]]) {
        fs.renameSync(oldUri.fsPath, newUri.fsPath);
        await renamed({ files: [{ oldUri, newUri }] });
    }
    fs.unlinkSync(main.fsPath);
    await deleted(main);
    fs.writeFileSync(main.fsPath, '');
    await changed(main);
    assert.deepEqual(home.map(state => state.sketchName ?? state.status), [
        ARDUINO_ERRORS.NO_INO_FILES, ARDUINO_ERRORS.NO_ERRORS, 'other', 'second', ARDUINO_ERRORS.NO_ERRORS,
        ARDUINO_ERRORS.NO_INO_FILES, ARDUINO_ERRORS.NO_ERRORS,
    ]);
    assert.equal(connections, home.length);
    assert.ok(builds > home.length, 'edits still invalidate builds');
    assert.equal(starts, 1);
});
