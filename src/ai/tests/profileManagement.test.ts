import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from 'yaml';
import { AiBridgeError } from '../contracts';
import { commitProfileMutation, MAX_PROFILE_YAML_BYTES, prepareProfileMutation } from '../profileManagement';

const profile = { fqbn: 'arduino:avr:uno', platforms: [{ platform: 'arduino:avr (1.8.6)' }], libraries: ['ArduinoJson (7.3.0)'] };

function fixture(t: TestContext, text?: string | Buffer) {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'amw-profile-yaml-'));
    const file = path.join(root, 'sketch.yaml');
    if (text !== undefined) { fs.writeFileSync(file, text); }
    t.after(() => {
        assert.equal(path.dirname(root), parent);
        assert.ok(path.basename(root).startsWith('amw-profile-yaml-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    return { root, file, text: () => fs.readFileSync(file, 'utf8'),
        files: () => fs.readdirSync(root),
        create: (name = 'saved', value: unknown = profile, expectedFqbn = profile.fqbn, guard = () => {}) =>
            commitProfileMutation(prepareProfileMutation(root, name), { generatedProfile: value, expectedFqbn, assertCurrent: guard }) };
}

function assertOnlyInsertion(before: string, after: string) {
    let prefix = 0;
    while (prefix < before.length && before[prefix] === after[prefix]) { prefix++; }
    assert.equal(after.slice(prefix + after.length - before.length), before.slice(prefix), 'Original bytes must remain unchanged around one insertion.');
}

test('profile creation saves exact dependency pins without UI runtime settings or a default selection', t => {
    const f = fixture(t);
    const result = f.create('saved', { ...profile, port: 'COM9', port_config: { baudrate: '9600' }, programmer: 'usbasp' });
    assert.equal(result.profileName, 'saved');
    assert.equal(result.profilePath, f.file);
    assert.equal(result.dependencies.platforms[0].version, '1.8.6');
    assert.deepEqual(parse(f.text()), { profiles: { saved: profile } });
    assert.match(result.notes[0], /omitted/);
    assert.deepEqual(f.files(), ['sketch.yaml']);
    assert.equal(fs.lstatSync(f.file).nlink, 1);
});

test('profile insertion preserves all original bytes, comments, defaults and line endings', t => {
    const original = '# board setup\r\nprofiles:\r\n    current: # keep this comment\r\n        fqbn: arduino:avr:uno\r\n        port: COM8\r\n\r\n# selected elsewhere\r\ndefault_profile: current\r\ncustom: "unchanged"\r\n';
    const f = fixture(t, original);
    f.create();
    assertOnlyInsertion(original, f.text());
    assert.doesNotMatch(f.text().replace(/\r\n/g, ''), /\n/);
    assert.equal(parse(f.text()).default_profile, 'current');
    assert.deepEqual(parse(f.text()).profiles.current, { fqbn: 'arduino:avr:uno', port: 'COM8' });
});

test('profile insertion handles flow maps, absent profiles, comments and document terminators', t => {
    for (const original of [
        'profiles: {} # keep\nother: 1\n',
        'profiles: {old: {fqbn: arduino:avr:uno},} # keep\ndefault_profile: old\n',
        '{profiles: {old: {fqbn: arduino:avr:uno}}, default_profile: old}\n',
        '{ custom: yes }\n', '# header\ncustom: yes', '# header only\n',
        '---\n# header\n...\n', 'custom: yes\n...\n', '',
    ]) {
        const f = fixture(t, original);
        f.create();
        assertOnlyInsertion(original, f.text());
        assert.deepEqual(parse(f.text()).profiles.saved, profile);
    }
});

test('duplicate preserves source runtime and local dependency settings without compiling or copying a default', t => {
    const original = '# retain formatting\nprofiles:\n  source:\n    fqbn: arduino:avr:uno\n    platforms: [{platform: arduino:avr}]\n    libraries:\n      - dir: ../local\n    port: COM8\n    programmer: usbasp\n    port_config: {baudrate: "115200"}\n    custom: {message: "a\\nb", enabled: true}\ndefault_profile: source\n';
    const f = fixture(t, original);
    const result = commitProfileMutation(prepareProfileMutation(f.root, 'copy', 'source'), { assertCurrent() {} });
    const data = parse(f.text());
    assert.deepEqual(data.profiles.copy, data.profiles.source);
    assert.equal(data.default_profile, 'source');
    assert.equal(result.sourceProfile, 'source');
    assert.match(result.notes[0], /without compiling/);
    assert.deepEqual(result.dependencies.libraries, [{ kind: 'local', directory: '../local' }]);
    assertOnlyInsertion(original, f.text());
});

test('profile creation compares board options semantically and rejects mismatched or duplicate options', t => {
    const f = fixture(t);
    const fqbn = 'esp32:esp32:esp32s3:USBMode=hwcdc,PSRAM=opi';
    const value = { fqbn: 'esp32:esp32:esp32s3:PSRAM=opi,USBMode=hwcdc', platforms: [{ platform: 'esp32:esp32 (3.3.12)' }] };
    f.create('first', value, fqbn);
    assert.throws(() => f.create('mismatch', value, fqbn.replace('opi', 'disabled')), { code: 'PROFILE_TARGET_MISMATCH' });
    assert.throws(() => f.create('duplicate', { ...value, fqbn: fqbn + ',PSRAM=opi' }, fqbn), { code: 'INVALID_GENERATED_PROFILE' });
    assert.deepEqual(Object.keys(parse(f.text()).profiles), ['first']);
});

test('creation rejects missing, local, conflicting and unsupported dependency evidence without writing', t => {
    const invalid: unknown[] = [
        { fqbn: profile.fqbn }, { ...profile, platforms: [{ platform: 'arduino:avr' }] },
        { ...profile, platforms: [{ platform: 'other:avr (1.0.0)' }] },
        { ...profile, libraries: ['ArduinoJson'] }, { ...profile, libraries: [{ dir: '../local' }] },
        { ...profile, libraries: ['ArduinoJson (latest)'] },
        { ...profile, libraries: ['ArduinoJson (7.3.0)', 'ArduinoJson (7.2.0)'] },
        { ...profile, platforms: [...profile.platforms, ...profile.platforms] },
        { ...profile, platforms: [{ platform: 'arduino:avr (1.8.6)', platform_index_url: 'https://user:secret@example.test/index.json' }] },
        { ...profile, platforms: [{ platform: 'arduino:avr (1.8.6)', platform_index_url: 'file:///local/index.json' }] },
        { ...profile, libraries: [{ dependency: 'ArduinoJson (7.3.0)', extra: true }] },
        { ...profile, build_properties: { 'build.extra_flags': '-DDEBUG' } },
    ];
    for (const value of invalid) {
        const f = fixture(t, '# keep\n');
        assert.throws(() => f.create('saved', value), AiBridgeError);
        assert.equal(f.text(), '# keep\n');
        assert.deepEqual(f.files(), ['sketch.yaml']);
    }
});

test('profile names and source/destination collisions are rejected before mutation', t => {
    const f = fixture(t, 'profiles:\n  taken:\n    fqbn: arduino:avr:uno\n');
    for (const name of ['constructor', 'prototype', '__proto__', 'default_profile', '../escape', 'two words', 'a\n', '', 'a'.repeat(65)]) {
        assert.throws(() => prepareProfileMutation(f.root, name), { code: 'INVALID_PROFILE_NAME' });
    }
    assert.throws(() => prepareProfileMutation(f.root, 'taken'), { code: 'PROFILE_EXISTS' });
    assert.throws(() => prepareProfileMutation(f.root, 'new', 'absent'), { code: 'PROFILE_NOT_FOUND' });
    const saved = f.create('123');
    assert.equal(saved.profileName, '123');
    assert.ok(Object.hasOwn(parse(f.text()).profiles, '123'));
});

test('profile editing rejects ambiguous YAML, links, invalid UTF-8 and oversized files', t => {
    for (const text of ['profiles: []\n', 'profiles: null\n', 'profiles: {}\nprofiles: {}\n',
        'profiles: &profiles {}\n', 'profiles: { source: {fqbn: x}, source: {fqbn: y} }\n',
        'profiles: {}\n---\nother: yes\n', 'profiles: !!map {}\n', 'profiles: { <<: {} }\n',
        'profiles: { 1: {} }\n', 'null\n', Buffer.from([0xc3, 0x28]), 'x'.repeat(MAX_PROFILE_YAML_BYTES + 1)]) {
        const f = fixture(t, text);
        assert.throws(() => prepareProfileMutation(f.root, 'saved'), AiBridgeError);
    }
    const f = fixture(t, 'profiles: {}\n');
    fs.linkSync(f.file, path.join(f.root, 'linked.yaml'));
    assert.throws(() => prepareProfileMutation(f.root, 'saved'), { code: 'UNSAFE_PROFILE_PATH' });
});

test('Windows profile destinations cannot alias existing build directories', { skip: process.platform !== 'win32' }, t => {
    const original = 'profiles:\n  existing:\n    fqbn: arduino:avr:uno\n  dotted.:\n    fqbn: arduino:avr:uno\n';
    const f = fixture(t, original);
    assert.throws(() => prepareProfileMutation(f.root, 'EXISTING'), { code: 'PROFILE_EXISTS' });
    assert.throws(() => prepareProfileMutation(f.root, 'DOTTED'), { code: 'PROFILE_EXISTS' });
    assert.throws(() => prepareProfileMutation(f.root, 'new.'), { code: 'INVALID_PROFILE_NAME' });
    const result = commitProfileMutation(prepareProfileMutation(f.root, 'safe', 'dotted.'), { assertCurrent() {} });
    assert.equal(result.sourceProfile, 'dotted.');
    assert.deepEqual(parse(f.text()).profiles.safe, parse(f.text()).profiles['dotted.']);
    assertOnlyInsertion(original, f.text());
});

test('profile editing rejects a linked sketch root', t => {
    const f = fixture(t);
    const target = path.join(f.root, 'actual');
    const linked = path.join(f.root, 'linked');
    fs.mkdirSync(target);
    fs.symlinkSync(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => prepareProfileMutation(linked, 'saved'), { code: 'UNSAFE_PROFILE_PATH' });
});

test('profile commit rejects concurrent edits, replacement, dirty context and a newly created destination', t => {
    for (const change of ['edit', 'replace', 'new'] as const) {
        const f = fixture(t, change === 'new' ? undefined : '# before\n');
        const plan = prepareProfileMutation(f.root, 'saved');
        if (change === 'replace') { fs.renameSync(f.file, path.join(f.root, 'original.yaml')); }
        fs.writeFileSync(f.file, '# concurrent edit\n');
        assert.throws(() => commitProfileMutation(plan, { generatedProfile: profile, expectedFqbn: profile.fqbn, assertCurrent() {} }), { code: 'PROFILE_CHANGED' });
        assert.equal(f.text(), '# concurrent edit\n');
        assert.ok(f.files().every(name => !name.endsWith('.tmp')));
    }
    const f = fixture(t, '# original\n');
    const plan = prepareProfileMutation(f.root, 'saved');
    assert.throws(() => commitProfileMutation(plan, { generatedProfile: profile, expectedFqbn: profile.fqbn,
        assertCurrent: () => { throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Dirty YAML'); } }), { code: 'UNSAVED_DOCUMENTS' });
    assert.equal(f.text(), '# original\n');
});

test('profile commit rechecks after staging and removes its owned temporary on rejection', t => {
    const f = fixture(t, '# initial\n');
    let checks = 0;
    assert.throws(() => f.create('saved', profile, profile.fqbn, () => {
        checks++;
        if (checks === 2) { fs.writeFileSync(f.file, '# user edit during preparation\n'); }
    }), { code: 'PROFILE_CHANGED' });
    assert.equal(checks, 2);
    assert.equal(f.text(), '# user edit during preparation\n');
    assert.deepEqual(f.files(), ['sketch.yaml']);
});

test('inactive profiles are never replaced by a second active configuration, including late changes', t => {
    const f = fixture(t);
    const plan = prepareProfileMutation(f.root, 'saved');
    fs.writeFileSync(path.join(f.root, 'sketch.yaml.disabled'), 'profiles: {}\n');
    assert.throws(() => prepareProfileMutation(f.root, 'saved'), { code: 'INACTIVE_PROFILES' });
    assert.throws(() => commitProfileMutation(plan, { generatedProfile: profile, expectedFqbn: profile.fqbn, assertCurrent() {} }), { code: 'INACTIVE_PROFILES' });
    assert.deepEqual(f.files(), ['sketch.yaml.disabled']);
});

test('a committed plan cannot be reused and cancellation immediately before publication preserves the original', t => {
    const f = fixture(t, 'profiles: {}\n');
    const plan = prepareProfileMutation(f.root, 'first');
    commitProfileMutation(plan, { generatedProfile: profile, expectedFqbn: profile.fqbn, assertCurrent() {} });
    assert.throws(() => commitProfileMutation(plan, { generatedProfile: profile, expectedFqbn: profile.fqbn, assertCurrent() {} }), { code: 'INVALID_PROFILE_PLAN' });
    const before = f.text();
    let checks = 0;
    assert.throws(() => f.create('second', profile, profile.fqbn, () => {
        if (++checks === 2) { throw new AiBridgeError('CANCELED', 'Canceled'); }
    }), { code: 'CANCELED' });
    assert.equal(f.text(), before);
    assert.deepEqual(f.files(), ['sketch.yaml']);
});
