import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProfileEditor } from '../profileEditor';
import { inspectProject } from '../projectInspection';
import type { AiDiscoveryQuery, ProfileEdits } from '../contracts';

const yaml = [
    'profiles:', '  dev:', '    fqbn: esp32:esp32:esp32s3:CPUFreq=160',
    '    platforms:', '      - platform: esp32:esp32 (3.2.0)',
    '    libraries:', '      - ArduinoJson (7.3.0)',
    '    build_properties:', '      - compiler.cpp.extra_flags=-DKEEP=1 # comment', '',
].join('\n');

function fixture(t: TestContext) {
    const parent = fs.realpathSync.native(os.tmpdir());
    const sketchPath = fs.mkdtempSync(path.join(parent, 'amw-profile-editor-'));
    t.after(() => {
        assert.equal(path.dirname(sketchPath), parent);
        fs.rmSync(sketchPath, { force: true, recursive: true });
    });
    fs.mkdirSync(path.join(sketchPath, '.vscode'));
    fs.writeFileSync(path.join(sketchPath, '.vscode', 'arduino.json'), '{}');
    fs.writeFileSync(path.join(sketchPath, path.basename(sketchPath) + '.ino'), 'void setup() {}\nvoid loop() {}\n');
    const file = path.join(sketchPath, 'sketch.yaml');
    fs.writeFileSync(file, yaml);
    const base = { sketchPath, profile: 'dev' };
    const editor = new ProfileEditor();
    const calls: AiDiscoveryQuery[] = [];
    const settings = { label: 'Huge APP (3MB No OTA)', version: '3.2.0', selected: true, available: true,
        flags: ['compiler.c.extra_flags=', 'compiler.cpp.extra_flags=', 'compiler.S.extra_flags='] };
    const context = {
        target: inspectProject(base, sketchPath), toolchain: 'cli', signal: new AbortController().signal,
        assertCurrent: () => {},
        query: async (request: AiDiscoveryQuery) => {
            calls.push(request);
            if (request.kind === 'boardDetails') {
                return {
                    fqbn: 'esp32:esp32:esp32s3', version: settings.version, build_properties: settings.flags,
                    config_options: [
                        { option: 'CPUFreq', values: [{ value: '160', value_label: '160 MHz', selected: true }] },
                        { option: 'PartitionScheme', values: [{ value: 'huge_app', value_label: settings.label, selected: settings.selected }] },
                    ],
                };
            }
            if (request.kind === 'librarySearch') {
                return { status: 'success', libraries: [{ name: 'ArduinoJson', available_versions: settings.available ? ['7.4.3'] : ['7.3.0'] }] };
            }
            return { platforms: [{ id: 'esp32:esp32', indexed: true, latest_version: '3.3.12',
                releases: { '3.3.12': { version: '3.3.12', name: 'ESP32', compatible: settings.available } } }] };
        },
    };
    return {
        context, editor, calls, settings, file, read: () => fs.readFileSync(file, 'utf8'),
        preview: (edits: ProfileEdits) => editor.edit({ ...base, ...edits }, context),
        apply: (previewId: string) => editor.edit({ ...base, previewId }, context),
    };
}

test('profile previews report selected board labels and revalidate the full FQBN and exact pins before saving', async t => {
    const f = fixture(t);
    f.settings.version = '3.3.12';
    const result = await f.preview({
        libraries: { ArduinoJson: '7.4.3' }, platforms: { 'esp32:esp32': '3.3.12' },
        boardOptions: { PartitionScheme: 'huge_app' }, defines: { DEV: '1' },
        buildProperties: { 'compiler.S.extra_flags': '-DASM=1' },
    });
    assert.ok('previewId' in result && result.previewId);
    assert.equal(result.selectedOptions[0].label, f.settings.label);
    assert.match(result.notes.join(' '), /No OTA/);
    assert.equal(f.read(), yaml);
    const applied = await f.apply(result.previewId);
    assert.ok(applied.applied);
    assert.deepEqual(applied.changes, result.changes);
    assert.deepEqual(f.calls.slice(0, 3), [
        { kind: 'platformSearch', query: 'esp32:esp32', sketchPath: f.context.target.sketchPath },
        { kind: 'librarySearch', query: 'ArduinoJson', sketchPath: f.context.target.sketchPath },
        { kind: 'boardDetails', fqbn: 'esp32:esp32:esp32s3:CPUFreq=160,PartitionScheme=huge_app', sketchPath: f.context.target.sketchPath },
    ]);
    assert.deepEqual(f.calls.slice(3), f.calls.slice(0, 3));
    assert.match(f.read(), /-DKEEP=1 -DDEV=1 # comment/);
    assert.match(f.read(), /ArduinoJson \(7\.4\.3\)/);
    assert.match(f.read(), /esp32:esp32 \(3\.3\.12\)/);
    await assert.rejects(f.apply(result.previewId), { code: 'STALE_PREVIEW' });
});

test('missing options, mismatched board versions and incompatible or missing dependencies prevent writes', async t => {
    const f = fixture(t);
    await assert.rejects(f.preview({ boardOptions: { Invalid: '1' } }), { code: 'INVALID_BOARD_OPTION' });
    f.settings.selected = false;
    await assert.rejects(f.preview({ boardOptions: { PartitionScheme: 'huge_app' } }), { code: 'INVALID_BOARD_OPTION' });
    f.settings.version = '3.1.0';
    await assert.rejects(f.preview({ defines: { DEV: '1' } }), { code: 'BOARD_VERSION_MISMATCH' });
    f.settings.available = false;
    await assert.rejects(f.preview({ libraries: { ArduinoJson: '7.4.3' } }), { code: 'LIBRARY_VERSION_NOT_FOUND' });
    await assert.rejects(f.preview({ platforms: { 'esp32:esp32': '3.3.12' } }), { code: 'PLATFORM_VERSION_INCOMPATIBLE' });
    assert.equal(f.read(), yaml);
});

test('unsupported properties and platform-provided extra flags cannot be silently replaced', async t => {
    const f = fixture(t);
    f.settings.flags = ['compiler.cpp.extra_flags='];
    await assert.rejects(f.preview({ defines: { DEV: '1' } }), { code: 'UNSUPPORTED_BUILD_PROPERTY' });
    f.settings.flags.push('compiler.c.extra_flags=-DPLATFORM');
    await assert.rejects(f.preview({ defines: { DEV: '1' } }), { code: 'BUILD_PROPERTY_CONFLICT' });
    assert.equal(f.read(), yaml);
});

test('changes in installed metadata, file identity, toolchain or session invalidate a preview', async t => {
    const f = fixture(t);
    for (const change of [() => { f.settings.label += ' changed'; },
        () => { fs.renameSync(f.file, f.file + '.old'); fs.writeFileSync(f.file, yaml); },
        () => { f.context.toolchain = 'other'; }, () => f.editor.clear()]) {
        const preview = await f.preview({ boardOptions: { PartitionScheme: 'huge_app' } });
        assert.ok('previewId' in preview && preview.previewId);
        change();
        await assert.rejects(f.apply(preview.previewId), { code: 'STALE_PREVIEW' });
        assert.equal(f.read(), yaml);
    }
});

test('previews omit credentials and no-op requests do not produce a write token', async t => {
    const f = fixture(t);
    const changed = await f.preview({ defines: { SECRET_KEY: 'secretValue' } });
    assert.doesNotMatch(JSON.stringify(changed), /secretValue/);
    const unchanged = await f.preview({ makeDefault: false });
    assert.deepEqual(unchanged.changes, []);
    assert.equal('previewId' in unchanged, false);
    assert.equal(f.read(), yaml);
});
