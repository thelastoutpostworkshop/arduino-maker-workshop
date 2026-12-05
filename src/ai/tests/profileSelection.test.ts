import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AiBridgeError } from '../contracts';
import { inspectProject } from '../projectInspection';
import { selectBuildProfile } from '../profileSelection';

const yaml = '# keep profile settings\r\nprofiles:\r\n  release:\r\n    fqbn: arduino:avr:uno\r\n    port: COM3\r\n  debug:\r\n    fqbn: arduino:avr:nano\r\n    port: COM4\r\n    programmer: usbasp\r\ndefault_profile: release\r\ndefault_port: COM7\r\n';

function fixture(t: TestContext, configuration?: string) {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'amw-profile-selection-'));
    const directory = path.join(root, '.vscode');
    const file = path.join(directory, 'arduino.json');
    const profilePath = path.join(root, 'sketch.yaml');
    fs.writeFileSync(path.join(root, `${path.basename(root)}.ino`), 'void setup() {}\nvoid loop() {}\n');
    fs.writeFileSync(profilePath, yaml);
    if (configuration !== undefined) { fs.mkdirSync(directory); fs.writeFileSync(file, configuration); }
    const target = inspectProject({ sketchPath: root, profile: 'debug' }, root);
    t.after(() => {
        assert.equal(path.dirname(root), parent);
        assert.ok(path.basename(root).startsWith('amw-profile-selection-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    return { root, directory, file, profilePath, target,
        select: (guard = () => {}) => selectBuildProfile(target, 'debug', guard),
        text: () => fs.readFileSync(file, 'utf8'),
        files: () => fs.readdirSync(directory),
    };
}

function onlyInsertion(before: string, after: string): void {
    let prefix = 0;
    while (prefix < before.length && before[prefix] === after[prefix]) { prefix++; }
    assert.equal(after.slice(prefix + after.length - before.length), before.slice(prefix));
}

test('selection replaces only the saved profile value and preserves YAML, runtime settings and unknown JSON bytes', t => {
    const original = '{\r\n\t"board": "arduino:avr:uno",\r\n\t"compile_profile" : "release",\r\n\t"port": "COM8", "monitor_port": "COM9", "monitor_baudrate": 115200,\r\n\t"unknown": {"number": 1e3, "text": "\\u0061", "compile_profile":"nested"}\r\n}\r\n';
    const f = fixture(t, original);
    const result = f.select();
    assert.deepEqual(result, { configurationPath: f.file, profilePath: f.profilePath, profileName: 'debug', previousProfile: 'release', changed: true });
    assert.equal(f.text(), original.replace('"release"', '"debug"'));
    assert.equal(fs.readFileSync(f.profilePath, 'utf8'), yaml);
    assert.deepEqual(f.files(), ['arduino.json']);
    assert.equal(fs.lstatSync(f.file).nlink, 1);
    const selected = inspectProject({ sketchPath: f.root }, f.root);
    assert.equal(selected.resolvedProfile, 'debug');
    assert.equal(selected.port, 'COM4');
    assert.equal(selected.defaultProfile, 'release');
});

test('selection adds a missing field without rewriting unrelated JSON including empty and escaped-key objects', t => {
    for (const original of ['{}', '{ \n}', '{"port":"COM8", "custom":[1,true,null]}', '\r\n{\r\n    "port": "COM8"\r\n}\r\n']) {
        const f = fixture(t, original);
        const result = f.select();
        assert.equal(result.previousProfile, undefined);
        assert.deepEqual(JSON.parse(f.text()), { ...JSON.parse(original), compile_profile: 'debug' });
        onlyInsertion(original, f.text());
        if (original.includes('\r\n')) { assert.doesNotMatch(f.text().replace(/\r\n/g, ''), /\n/); }
    }
    const original = '{"compile_\\u0070rofile":"release", "port":"COM8"}';
    const escaped = fixture(t, original);
    escaped.select();
    assert.equal(escaped.text(), original.replace('"release"', '"debug"'));
});

test('selection of the saved profile performs no write and still checks the final guard', t => {
    const original = '{ "compile_profile" : "debug", "port": "COM8" }\n';
    const f = fixture(t, original);
    const before = fs.lstatSync(f.file, { bigint: true });
    let guards = 0;
    assert.equal(f.select(() => { guards++; }).changed, false);
    assert.equal(guards, 2);
    const after = fs.lstatSync(f.file, { bigint: true });
    for (const key of ['dev', 'ino', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'size'] as const) { assert.equal(after[key], before[key]); }
    assert.equal(f.text(), original);
    assert.deepEqual(f.files(), ['arduino.json']);
    assert.throws(() => f.select(() => { throw new AiBridgeError('DIRTY_DOCUMENTS', 'Save first.'); }), { code: 'DIRTY_DOCUMENTS' });
    assert.equal(f.text(), original);
});

test('selection creates only a scoped minimal configuration when the directory or config is missing', t => {
    for (const existingDirectory of [false, true]) {
        const f = fixture(t);
        if (existingDirectory) { fs.mkdirSync(f.directory); fs.writeFileSync(path.join(f.directory, 'settings.json'), '{"keep":true}'); }
        const result = f.select();
        assert.equal(result.changed, true);
        assert.equal(result.previousProfile, undefined);
        assert.deepEqual(JSON.parse(f.text()), { compile_profile: 'debug' });
        assert.equal(fs.readFileSync(f.profilePath, 'utf8'), yaml);
        assert.deepEqual(f.files(), existingDirectory ? ['arduino.json', 'settings.json'] : ['arduino.json']);
        assert.equal(fs.lstatSync(f.file).nlink, 1);
    }
});

test('selection rejects unknown profiles, mismatched inspection, reserved names and inactive profiles', t => {
    const f = fixture(t, '{}');
    for (const name of ['absent', '../escape', 'default_profile', 'constructor']) {
        assert.throws(() => selectBuildProfile(f.target, name, () => {}), AiBridgeError);
    }
    assert.throws(() => selectBuildProfile({ ...f.target, resolvedProfile: 'absent' }, 'absent', () => {}), { code: 'PROFILE_NOT_FOUND' });
    assert.throws(() => selectBuildProfile({ ...f.target, configurationPath: path.join(f.root, 'elsewhere.json') }, 'debug', () => {}), { code: 'UNSAFE_PROFILE_PATH' });
    fs.renameSync(f.profilePath, f.profilePath + '.disabled');
    assert.throws(() => f.select(), { code: 'PROFILE_NOT_FOUND' });
    assert.equal(f.text(), '{}');
    assert.equal(fs.existsSync(f.profilePath), false);
    assert.equal(fs.readFileSync(f.profilePath + '.disabled', 'utf8'), yaml);
});

test('selection rejects malformed, non-object and duplicate-key JSON without rewriting it', t => {
    const f = fixture(t, '{}');
    for (const value of ['{', '[]', 'null', '{"compile_profile":1}', '{"port": "COM1", "port": "COM2"}',
        '{"compile_profile":"release","compile_\\u0070rofile":"debug"}', '{"unknown":{"nested":1,"nested":2}}', '{"port":"COM8",}', '// comment\n{}']) {
        fs.writeFileSync(f.file, value);
        assert.throws(() => f.select(), { code: 'INVALID_CONFIGURATION' });
        assert.equal(f.text(), value);
        assert.deepEqual(f.files(), ['arduino.json']);
    }
    fs.writeFileSync(f.file, Buffer.from([0xc3, 0x28]));
    assert.throws(() => f.select(), { code: 'INVALID_CONFIGURATION' });
    fs.writeFileSync(f.file, ' '.repeat(1024 * 1024 + 1));
    assert.throws(() => f.select(), { code: 'UNSAFE_PROFILE_PATH' });
});

test('selection rejects changed configuration or YAML immediately before publication', t => {
    for (const destination of ['configuration', 'yaml', 'replacement'] as const) {
        const f = fixture(t, '{"compile_profile":"release"}');
        let guards = 0;
        assert.throws(() => f.select(() => {
            if (++guards !== 2) { return; }
            if (destination === 'configuration') { fs.appendFileSync(f.file, ' '); }
            else if (destination === 'yaml') { fs.appendFileSync(f.profilePath, '# changed\n'); }
            else { fs.renameSync(f.file, path.join(f.root, 'previous.json')); fs.writeFileSync(f.file, '{"compile_profile":"release"}'); }
        }), { code: 'PROFILE_SELECTION_CHANGED' });
        assert.equal(JSON.parse(f.text()).compile_profile, 'release');
        assert.deepEqual(f.files(), ['arduino.json']);
    }
});

test('selection propagates dirty or cancelled final guards and removes only its empty newly created directory', t => {
    for (const initial of [undefined, '{"compile_profile":"release"}']) {
        const f = fixture(t, initial);
        let guards = 0;
        assert.throws(() => f.select(() => {
            if (++guards === 2) { throw new AiBridgeError('CANCELED', 'Canceled.'); }
        }), { code: 'CANCELED' });
        if (initial === undefined) { assert.equal(fs.existsSync(f.directory), false); }
        else { assert.equal(f.text(), initial); assert.deepEqual(f.files(), ['arduino.json']); }
        assert.equal(fs.readFileSync(f.profilePath, 'utf8'), yaml);
    }
});

test('selection rejects linked config or YAML files and linked configuration directories', t => {
    for (const linked of ['configuration', 'yaml'] as const) {
        const f = fixture(t, '{}');
        const file = linked === 'configuration' ? f.file : f.profilePath;
        fs.linkSync(file, path.join(f.root, 'linked-file'));
        assert.throws(() => f.select(), { code: 'UNSAFE_PROFILE_PATH' });
        assert.equal(f.text(), '{}');
    }
    const f = fixture(t);
    const other = path.join(f.root, 'actual');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'arduino.json'), '{}');
    fs.symlinkSync(other, f.directory, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => f.select(), { code: 'UNSAFE_PROFILE_PATH' });
    assert.equal(fs.readFileSync(path.join(other, 'arduino.json'), 'utf8'), '{}');
});

test('selection leaves prior configuration intact and cleans its temporary when publication fails', t => {
    const original = '{"compile_profile":"release","port":"COM8"}';
    const f = fixture(t, original);
    // Mock the mutable built-in module, not TypeScript's read-only interop namespace.
    const fsModule = require('node:fs') as typeof fs;
    t.mock.method(fsModule, 'renameSync', () => { throw Object.assign(new Error('write failed'), { code: 'EACCES' }); });
    assert.throws(() => f.select(), { code: 'PROFILE_SELECTION_FAILED' });
    assert.equal(f.text(), original);
    assert.deepEqual(f.files(), ['arduino.json']);
    assert.equal(fs.readFileSync(f.profilePath, 'utf8'), yaml);
});

test('selection never overwrites a concurrently created config or removes another operation\'s directory contents', t => {
    const f = fixture(t);
    let guards = 0;
    assert.throws(() => f.select(() => {
        if (++guards === 2) { fs.writeFileSync(f.file, '{"port":"COM9"}'); }
    }), { code: 'PROFILE_SELECTION_CHANGED' });
    assert.equal(f.text(), '{"port":"COM9"}');
    assert.deepEqual(f.files(), ['arduino.json']);
});
