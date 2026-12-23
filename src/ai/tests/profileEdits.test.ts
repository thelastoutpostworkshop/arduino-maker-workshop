import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { AiBridgeError, type ProfileEdits } from '../contracts';
import { commitProfileEdit, prepareProfileEdit } from '../profileEdits';

const basic = 'profiles:\n  dev:\n    fqbn: esp32:esp32:esp32s3\n';
const advanced = [
    '# device family',
    'profiles:',
    '    dev: # preserve this',
    '        fqbn: "esp32:esp32:esp32s3:USBMode=hwcdc,PSRAM=disabled" # board',
    '        platforms:',
    "            - platform: 'esp32:esp32 (3.2.0)' # ESP32",
    '              platform_index_url: https://example.com/user.json',
    '        libraries:',
    '            - "ArduinoJson (7.1.0)" # direct',
    '            - dependency: Other (1.0.0) # transitive',
    '            - dir: ../local',
    '        build_properties:',
    '            - compiler.cpp.extra_flags=-Wall  -DDEV=0 -DOTHER=2 # existing',
    '            - compiler.c.extra_flags=-DDEV=0 # C',
    "            - 'build.extra_flags=-DWIFI_PASSWORD=hidden'",
    '        port: COM5',
    '        notes: "Do not change"',
    '    old: {fqbn: arduino:avr:uno}',
    'default_profile: old # selected elsewhere',
    'custom: 42',
    '',
].join('\r\n');

function fixture(t: TestContext, content = basic, inactive = false) {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'amw-edit-profile-'));
    t.after(() => {
        assert.equal(path.dirname(root), parent);
        assert.ok(path.basename(root).startsWith('amw-edit-profile-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const file = path.join(root, inactive ? 'sketch.yaml.disabled' : 'sketch.yaml');
    fs.writeFileSync(file, content);
    const preview = (changes: ProfileEdits) => prepareProfileEdit(root, 'dev', changes, { inactive });
    const apply = (changes: ProfileEdits) => {
        const plan = preview(changes);
        commitProfileEdit(plan, () => {});
        return plan;
    };
    const text = () => fs.readFileSync(file, 'utf8');
    return { root, file, preview, apply, text, data: () => parse(text()) };
}

test('previews and applies a combined edit without exposing unrelated values or reformatting YAML', t => {
    const f = fixture(t, advanced);
    const edits: ProfileEdits = {
        boardOptions: { PSRAM: 'opi', CPUFreq: '240' }, defines: { DEV: '1' },
        platforms: { 'esp32:esp32': '3.3.12' }, libraries: { ArduinoJson: '7.4.3', Other: '2.0.0' },
        makeDefault: true, removeLocalPaths: true,
    };
    const plan = f.preview(edits);
    assert.equal(f.text(), advanced);
    assert.deepEqual(fs.readdirSync(f.root), ['sketch.yaml']);
    assert.doesNotMatch(JSON.stringify(plan), /hidden|example\.com|local|COM5|Do not change/);
    assert.deepEqual(plan.platforms, [{ id: 'esp32:esp32', version: '3.3.12' }]);
    assert.deepEqual(plan.libraries, [{ name: 'ArduinoJson', version: '7.4.3' }, { name: 'Other', version: '2.0.0' }]);
    assert.ok(plan.changes.some(change => change.field === 'defines.DEV' && change.before === '0' && change.after === '1'));
    assert.equal(plan.changes.length, 8);
    assert.equal(plan.fingerprint, f.preview({ ...edits, boardOptions: { CPUFreq: '240', PSRAM: 'opi' } }).fingerprint);
    assert.notEqual(plan.fingerprint, f.preview({ ...edits, makeDefault: false }).fingerprint);
    commitProfileEdit(plan, () => {});
    assert.equal(f.text(), advanced.replace('PSRAM=disabled', 'PSRAM=opi,CPUFreq=240')
        .replace('3.2.0', '3.3.12').replace('7.1.0', '7.4.3').replace('1.0.0', '2.0.0')
        .replaceAll('-DDEV=0', '-DDEV=1').replace('    old:', '        remove_local_paths: true\r\n    old:')
        .replace('default_profile: old', 'default_profile: dev'));
    assert.throws(() => commitProfileEdit(plan, () => {}), { code: 'INVALID_PROFILE_PLAN' });
    assert.deepEqual(f.preview(edits).changes, []);
});

test('profile edits create flags in C and C++ and leave unrelated board defaults untouched', t => {
    for (const initial of [basic, basic.trimEnd(), basic.replaceAll('  ', '    '), '\ufeff' + basic]) {
        const f = fixture(t, initial);
        f.apply({ defines: { ATC_DEVELOPER_MODE: '1' }, makeDefault: true, removeLocalPaths: true });
        assert.deepEqual(f.data(), { profiles: { dev: { fqbn: 'esp32:esp32:esp32s3',
            build_properties: ['compiler.c.extra_flags=-DATC_DEVELOPER_MODE=1', 'compiler.cpp.extra_flags=-DATC_DEVELOPER_MODE=1'],
            remove_local_paths: true } }, default_profile: 'dev' });
        assert.equal(f.text().endsWith('\n'), initial.endsWith('\n'));
        f.apply({ defines: { ATC_DEVELOPER_MODE: null }, makeDefault: false, removeLocalPaths: false });
        assert.deepEqual(f.data(), parse(initial));
    }
});

test('new keys and flags sharing an end position stay under their owning collection', t => {
    const f = fixture(t, basic + '    build_properties:\n      - compiler.cpp.extra_flags=-Wall # old');
    f.apply({ defines: { TEST: '1' }, removeLocalPaths: true, makeDefault: true });
    assert.equal(f.text(), basic + '    build_properties:\n      - compiler.cpp.extra_flags=-Wall -DTEST=1 # old\n' +
        '      - compiler.c.extra_flags=-DTEST=1\n    remove_local_paths: true\ndefault_profile: dev');
});

test('deletions preserve inline and standalone comments, local libraries and custom properties', t => {
    const f = fixture(t, advanced);
    f.apply({ boardOptions: { USBMode: null, PSRAM: null }, defines: { DEV: null }, makeDefault: false });
    assert.equal(f.data().default_profile, 'old');
    assert.equal(f.data().profiles.dev.fqbn, 'esp32:esp32:esp32s3');
    assert.deepEqual(f.data().profiles.dev.build_properties, ['compiler.cpp.extra_flags=-Wall  -DOTHER=2', 'build.extra_flags=-DWIFI_PASSWORD=hidden']);
    assert.ok(f.text().includes('# C\r\n'));
    assert.ok(f.text().includes('            - dir: ../local\r\n'));
    assert.ok(f.text().includes("            - 'build.extra_flags=-DWIFI_PASSWORD=hidden'\r\n"));
});

test('flow maps and sequences handle add, replace and adjacent removal while retaining surrounding data', t => {
    const f = fixture(t, '{profiles: {dev: {fqbn: esp32:esp32:esp32s3, build_properties: [compiler.cpp.extra_flags=-g, compiler.c.extra_flags=-g, vendor.custom=1]}}, custom: 5}\n');
    f.apply({ boardOptions: { PSRAM: 'opi', CPUFreq: '240' }, defines: { TEST: '1' }, makeDefault: true, removeLocalPaths: true });
    assert.equal(f.data().profiles.dev.fqbn, 'esp32:esp32:esp32s3:CPUFreq=240,PSRAM=opi');
    assert.equal(f.data().profiles.dev.remove_local_paths, true);
    f.apply({ buildProperties: { 'compiler.cpp.extra_flags': null, 'compiler.c.extra_flags': null }, makeDefault: false, removeLocalPaths: false });
    assert.deepEqual(f.data(), { profiles: { dev: { fqbn: 'esp32:esp32:esp32s3:CPUFreq=240,PSRAM=opi', build_properties: ['vendor.custom=1'] } }, custom: 5 });
    f.apply({ buildProperties: { 'compiler.S.extra_flags': '-g3' } });
    assert.ok(f.data().profiles.dev.build_properties.includes('compiler.S.extra_flags=-g3'));
});

test('sensitive values in the requested fields are redacted in diffs', t => {
    const f = fixture(t, basic + '    build_properties:\n      - compiler.cpp.extra_flags=-DAPI_KEY=secretvalue\n');
    const plan = f.apply({ defines: { API_KEY: 'nextvalue' } });
    assert.doesNotMatch(JSON.stringify(plan), /secretvalue|nextvalue/);
    assert.match(f.text(), /-DAPI_KEY=nextvalue/);
    const flags = f.preview({ buildProperties: { 'compiler.cpp.extra_flags': '-DAPI_KEY=anotherkey' } });
    assert.doesNotMatch(JSON.stringify(flags), /nextvalue|anotherkey/);
});

test('a define inside a quoted value is preserved and does not suppress the actual macro', t => {
    const f = fixture(t, basic + "    build_properties:\n      - 'compiler.cpp.extra_flags=-DTEXT=\"echo -DTEST=7 twice\" -DTEST=1'\n");
    f.apply({ defines: { TEST: '3' } });
    assert.equal(f.data().profiles.dev.build_properties[0], 'compiler.cpp.extra_flags=-DTEXT="echo -DTEST=7 twice" -DTEST=3');
});

test('conflicting defines, duplicate entries and unsupported properties never modify the file', t => {
    for (const flags of ['compiler.cpp.extra_flags=-DX=1 -DX=2', 'compiler.c.extra_flags=-UX', 'build.extra_flags=-DX=1',
        'compiler.c.extra_flags=-D X=5', 'compiler.cpp.extra_flags=-DX=1\n      - compiler.cpp.extra_flags=-DOTHER=1']) {
        const initial = basic + '    build_properties:\n      - ' + flags + '\n';
        const f = fixture(t, initial);
        assert.throws(() => f.apply({ defines: { X: '1' } }), { code: 'INVALID_PROFILE_EDIT' });
        assert.equal(f.text(), initial);
    }
    const f = fixture(t);
    for (const input of [{ buildProperties: { 'recipe.cpp.o.pattern': 'x' } },
        { defines: { X: '1' }, buildProperties: { 'compiler.c.extra_flags': '-DX=1' } },
        { buildProperties: { 'compiler.cpp.extra_flags': '@untrusted' } }, { defines: { X: '1 -DOTHER=1' } }]) {
        assert.throws(() => f.apply(input as ProfileEdits), { code: 'INVALID_ARGUMENTS' });
    }
    assert.equal(f.text(), basic);
});

test('version edits require one exact existing indexed dependency', t => {
    const original = basic + '    libraries: [Duplicate (1.0.0), {dependency: Duplicate (1.0.0)}, {dir: Local}]\n';
    const f = fixture(t, original);
    for (const name of ['Duplicate', 'Local', 'Missing']) {
        assert.throws(() => f.apply({ libraries: { [name]: '1.0.1' } }), { code: 'INVALID_PROFILE_EDIT' });
    }
    assert.throws(() => f.apply({ platforms: { 'esp32:esp32': '3.3.12' } }), { code: 'INVALID_PROFILE_EDIT' });
    assert.equal(f.text(), original);
});

test('ambiguous board versions block flag changes but do not prevent independent local path settings', t => {
    const original = basic + '    platforms: [{platform: esp32:esp32 (3.2.0)}, {platform: esp32:esp32 (3.3.12)}]\n';
    const f = fixture(t, original);
    assert.throws(() => f.preview({ defines: { DEV: '1' } }), { code: 'INVALID_PROFILE_EDIT' });
    assert.throws(() => f.preview({ boardOptions: { PSRAM: 'opi' } }), { code: 'INVALID_PROFILE_EDIT' });
    f.apply({ removeLocalPaths: true });
    assert.equal(f.text(), original + '    remove_local_paths: true\n');
});

test('a no-op leaves the original file identity intact, even with explicit false values for a different default', t => {
    const f = fixture(t, advanced);
    const noChange = { makeDefault: false, boardOptions: { PSRAM: 'disabled', Freq: null }, defines: { DEV: '0' } };
    const original = f.preview(noChange);
    assert.deepEqual(original.changes, []);
    commitProfileEdit(original, () => {});
    assert.equal(f.preview(noChange).fingerprint, original.fingerprint);
    assert.equal(f.text(), advanced);
});

test('source byte changes and file replacements invalidate previews, including identical-content replacements', t => {
    for (const next of [basic, basic + '# changed\n']) {
        const f = fixture(t);
        const edits = { removeLocalPaths: true };
        const plan = f.preview(edits);
        fs.renameSync(f.file, path.join(f.root, 'previous.yaml'));
        fs.writeFileSync(f.file, next);
        assert.notEqual(f.preview(edits).fingerprint, plan.fingerprint);
        assert.throws(() => commitProfileEdit(plan, () => {}), { code: 'PROFILE_CHANGED' });
        assert.equal(f.text(), next);
    }
});

test('the guard and file checks run again immediately before publication and clean up the temporary file', t => {
    const f = fixture(t);
    for (const changed of [false, true]) {
        let checks = 0;
        assert.throws(() => commitProfileEdit(f.preview({ removeLocalPaths: true }), () => {
            if (++checks < 2) { return; }
            if (changed) { fs.writeFileSync(f.file, '# changed during commit\n'); }
            else { throw new AiBridgeError('CANCELED', 'Canceled'); }
        }), { code: changed ? 'PROFILE_CHANGED' : 'CANCELED' });
        assert.deepEqual(fs.readdirSync(f.root), ['sketch.yaml']);
        assert.equal(f.text(), changed ? '# changed during commit\n' : basic);
    }
});

test('inactive files are only edited by explicit UI selection and are never activated', t => {
    const f = fixture(t, advanced, true);
    assert.throws(() => prepareProfileEdit(f.root, 'dev', { removeLocalPaths: true }), { code: 'INACTIVE_PROFILES' });
    f.apply({ removeLocalPaths: true });
    assert.deepEqual(fs.readdirSync(f.root), ['sketch.yaml.disabled']);
    const plan = f.preview({ removeLocalPaths: false });
    fs.writeFileSync(path.join(f.root, 'sketch.yaml'), basic);
    assert.throws(() => commitProfileEdit(plan, () => {}), { code: 'PROFILE_CHANGED' });
    assert.equal(f.data().profiles.dev.remove_local_paths, true);
});

test('missing profiles, ambiguous YAML and linked profile paths are rejected before staging', t => {
    for (const content of ['', basic.replace('dev:', 'other:'), basic.replace('dev:', 'dev: &dev'),
        basic + '    fqbn: arduino:avr:uno\n', basic.replace('esp32s3', 'esp32s3:a=1,a=2')]) {
        const f = fixture(t, content);
        assert.throws(() => f.preview({ removeLocalPaths: true }), AiBridgeError);
        assert.equal(f.text(), content);
    }
    const f = fixture(t);
    fs.linkSync(f.file, path.join(f.root, 'link.yaml'));
    assert.throws(() => f.preview({ removeLocalPaths: true }), { code: 'UNSAFE_PROFILE_PATH' });
});
