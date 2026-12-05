import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { AiBridgeError, type ProjectInspection } from '../contracts';
import { inspectProject } from '../projectInspection';
import { createUploadBuildRecord, requireMatchingUploadBuild, snapshotUploadSourceHash, type UploadToolchain } from '../uploadArtifacts';

const requestSignal = () => new AbortController().signal;
const compiledAt = '2026-11-15T12:30:00.000Z';

function fixture(t: TestContext, profiles = false, fqbn = 'arduino:avr:uno', sketchName = 'MySketch') {
    const parent = fs.realpathSync.native(os.tmpdir());
    const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'amw-upload-artifacts-')));
    const sketch = path.join(temporary, sketchName);
    const configuration = path.join(sketch, '.vscode', 'arduino.json');
    fs.mkdirSync(path.dirname(configuration), { recursive: true });
    fs.writeFileSync(path.join(sketch, `${sketchName}.ino`), 'void setup() {}\nvoid loop() {}\n');
    fs.writeFileSync(configuration, JSON.stringify({ board: fqbn }));
    if (profiles) {
        fs.writeFileSync(path.join(sketch, 'sketch.yaml'), 'default_profile: release\nprofiles:\n  release:\n    fqbn: arduino:avr:uno\n  debug:\n    fqbn: arduino:avr:nano\n');
    }
    const inspect = (profile?: string, clean?: boolean) => inspectProject({ sketchPath: sketch,
        ...(profile ? { profile } : {}), ...(clean ? { clean } : {}) }, sketch);
    const target = inspect();
    fs.mkdirSync(target.buildPath, { recursive: true });
    const toolchain: UploadToolchain = { executable: path.join(temporary, 'arduino-cli.exe'), cliVersion: '1.5.1' };
    const markerPath = path.join(target.buildPath, 'compile_result.json');
    function write(name: string, data: string | Buffer = 'fixture firmware', selected = target) {
        const filePath = path.join(selected.buildPath, name);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, data);
        return filePath;
    }
    const image = write(`${sketchName}.ino.hex`);
    async function save(selected: ProjectInspection = target) {
        const upload = await createUploadBuildRecord(selected, toolchain, requestSignal());
        assert.ok(upload, 'A supported ordinary fixture build should produce upload provenance.');
        write('compile_result.json', JSON.stringify({ result: true, fingerprint: selected.fingerprint, completedAt: compiledAt, upload }), selected);
        return upload;
    }
    t.after(() => {
        assert.equal(path.dirname(temporary), parent);
        assert.ok(path.basename(temporary).startsWith('amw-upload-artifacts-'));
        fs.rmSync(temporary, { recursive: true, force: true });
    });
    return { temporary, sketch, configuration, target, image, markerPath, toolchain, inspect, write, save,
        verify: (selected = target, selectedToolchain = toolchain, signal = requestSignal()) => requireMatchingUploadBuild(selected, selectedToolchain, signal) };
}

function code(expected: string) { return (error: unknown) => error instanceof AiBridgeError && error.code === expected; }

test('records upload artifacts, support metadata and source identity from a successful build', async (t) => {
    const f = fixture(t);
    for (const name of ['MySketch.ino.bin', 'MySketch.uf2', 'MySketch.ino.eep', 'MySketch.ino.elf', 'bootloader.bin', 'partitions.bin', 'boot_app0.bin']) { f.write(name); }
    f.write('partitions.csv', 'partition data');
    f.write('build.options.json', JSON.stringify({ fqbn: f.target.fqbn }));
    f.write('sketch/MySketch.ino.cpp.o', 'object file');
    f.write('MySketch.ino.map', 'map output');
    const record = await f.save();
    assert.equal(record.fqbn, 'arduino:avr:uno');
    assert.equal(record.buildFingerprint, f.target.buildFingerprint);
    assert.match(record.sourceHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(record.toolchain, f.toolchain);
    assert.equal(record.artifacts.length, 10);
    assert.deepEqual(record.artifacts.map(file => file.name), [...record.artifacts.map(file => file.name)].sort());
    assert.ok(record.artifacts.every(file => file.sizeBytes > 0 && /^[a-f0-9]{64}$/.test(file.sha256)));
    const result = await f.verify();
    assert.deepEqual(result.record, record);
    assert.equal(result.compiledAt, compiledAt);
    assert.match(result.buildId, /^[a-f0-9]{64}$/);
    assert.equal(result.markerHash, createHash('sha256').update(fs.readFileSync(f.markerPath)).digest('hex'));
    assert.equal((await f.verify()).buildId, result.buildId);
});

test('keeps unchanged cached firmware eligible after a successful current compilation', async (t) => {
    const f = fixture(t);
    const before = fs.statSync(f.image, { bigint: true });
    await f.save();
    const after = fs.statSync(f.image, { bigint: true });
    assert.equal(before.mtimeNs, after.mtimeNs);
    const result = await f.verify();
    assert.equal(result.record.artifacts[0].name, 'MySketch.ino.hex');
});

test('ESP32 fast-reflash reference creation and rewrites preserve the verified build', async (t) => {
    const f = fixture(t, false, 'esp32:esp32:esp32s3');
    fs.unlinkSync(f.image);
    const binaries = ['MySketch.ino.bin', 'MySketch.ino.bootloader.bin', 'MySketch.ino.partitions.bin', 'boot_app0.bin'];
    for (const name of binaries) { f.write(name, `firmware: ${name}`); }
    const original = await f.save();
    const before = await f.verify();
    for (const name of binaries) {
        f.write(`${name.slice(0, -4)}_flashed.bin`, `previous upload: ${name}`);
    }
    const first = await f.verify();
    assert.equal(first.buildId, before.buildId);
    assert.equal(first.markerHash, before.markerHash);
    for (const name of binaries) {
        f.write(`${name.slice(0, -4)}_flashed.bin`, fs.readFileSync(path.join(f.target.buildPath, name)));
    }
    assert.equal((await f.verify()).buildId, before.buildId);
    // The next compilation also excludes references left by earlier uploads.
    const rebuilt = await f.save();
    assert.deepEqual(rebuilt.artifacts, original.artifacts);
    assert.deepEqual(rebuilt.artifacts.map(file => file.name), [...binaries].sort());
    assert.equal((await f.verify()).buildId, before.buildId);
});

test('ESP32 references do not hide changed firmware or additional unrelated binaries', async (t) => {
    for (const mutation of ['changed', 'additional', 'orphan', 'reference-of-reference']) {
        const f = fixture(t, false, 'esp32:esp32:esp32s3');
        f.write('MySketch.ino.bin');
        await f.save();
        f.write('MySketch.ino_flashed.bin');
        if (mutation === 'changed') { f.write('MySketch.ino.bin', 'different firmware'); }
        if (mutation === 'additional') { f.write('unexpected.bin'); }
        if (mutation === 'orphan') { f.write('unexpected_flashed.bin'); }
        if (mutation === 'reference-of-reference') { f.write('MySketch.ino_flashed_flashed.bin'); }
        await assert.rejects(f.verify(), code('STALE_BUILD'), mutation);
    }
});

test('fast-reflash reference exclusions apply only to the ESP32 platform', async (t) => {
    const f = fixture(t);
    f.write('MySketch.ino.bin');
    await f.save();
    f.write('MySketch.ino_flashed.bin');
    await assert.rejects(f.verify(), code('STALE_BUILD'));
    const record = await f.save();
    assert.ok(record.artifacts.some(file => file.name === 'MySketch.ino_flashed.bin'));
});

test('ESP32 reference files alone cannot qualify as firmware', async (t) => {
    const f = fixture(t, false, 'esp32:esp32:esp32s3');
    fs.unlinkSync(f.image);
    f.write('MySketch.ino_flashed.bin');
    f.write('MySketch.ino.bootloader_flashed.bin');
    f.write('MySketch.ino.partitions_flashed.bin');
    f.write('boot_app0_flashed.bin');
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
});

test('a sketch name ending in _flashed retains its actual primary firmware', async (t) => {
    const f = fixture(t, false, 'esp32:esp32:esp32s3', 'sensor_flashed');
    fs.unlinkSync(f.image);
    f.write('sensor.bin');
    f.write('sensor_flashed.bin');
    f.write('sensor_flashed_flashed.bin');
    const record = await f.save();
    assert.deepEqual(record.artifacts.map(file => file.name), ['sensor.bin', 'sensor_flashed.bin']);
    await f.verify();
});

test('ESP32 reference files must remain ordinary bounded files', async (t) => {
    for (const mutation of ['linked', 'oversized']) {
        const f = fixture(t, false, 'esp32:esp32:esp32s3');
        f.write('MySketch.ino.bin');
        await f.save();
        const reference = path.join(f.target.buildPath, 'MySketch.ino_flashed.bin');
        if (mutation === 'linked') {
            const outside = path.join(f.temporary, 'outside');
            fs.mkdirSync(outside);
            fs.symlinkSync(outside, reference, 'junction');
        } else {
            f.write(path.basename(reference));
            fs.truncateSync(reference, 128 * 1024 * 1024 + 1);
        }
        await assert.rejects(f.verify(), code('STALE_BUILD'), mutation);
        assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined, mutation);
    }
});

test('uses only the requested profile and permits equivalent clean or implicit profile requests', async (t) => {
    const f = fixture(t, true);
    const compiled = f.inspect('release', true);
    await f.save(compiled);
    assert.equal((await f.verify(f.inspect())).record.profile, 'release');
    const other = f.inspect('debug');
    f.write('MySketch.ino.hex', 'other firmware', other);
    await assert.rejects(f.verify(other), code('BUILD_REQUIRED'));
    assert.equal((await f.verify(f.inspect())).record.profile, 'release');
});

test('ignores Home selection and explicit port changes that do not affect build inputs', async (t) => {
    const f = fixture(t, true);
    await f.save(f.inspect('release'));
    fs.writeFileSync(f.configuration, JSON.stringify({ board: 'arduino:avr:uno', compile_profile: 'debug', port: 'COM8' }));
    assert.equal((await f.verify(f.inspect('release'))).record.profile, 'release');
});

test('requires a true successful marker with provenance and a valid completion timestamp', async (t) => {
    const f = fixture(t);
    await assert.rejects(f.verify(), code('BUILD_REQUIRED'));
    const upload = await f.save();
    const invalid = [
        { result: false, completedAt: compiledAt, upload },
        { result: true, completedAt: compiledAt },
        { result: true, fingerprint: f.target.fingerprint },
        { result: true, upload, completedAt: '2026-02-30T12:30:00.000Z' },
        { result: true, upload, completedAt: 123 },
        { result: true, upload, completedAt: 'not a date' },
        { result: true, upload: { ...upload, schemaVersion: 2 }, completedAt: compiledAt },
    ];
    for (const marker of invalid) {
        f.write('compile_result.json', JSON.stringify(marker));
        await assert.rejects(f.verify(), code('BUILD_REQUIRED'));
    }
    f.write('compile_result.json', '{incomplete json');
    await assert.rejects(f.verify(), code('BUILD_REQUIRED'));
});

test('rejects source, FQBN, profile and toolchain changes', async (t) => {
    const f = fixture(t);
    await f.save();
    for (const target of [
        { ...f.target, buildFingerprint: '0'.repeat(64) },
        { ...f.target, fqbn: 'arduino:avr:nano' },
        { ...f.target, resolvedProfile: 'other' },
    ]) { await assert.rejects(f.verify(target), code('STALE_BUILD')); }
    await assert.rejects(f.verify(f.target, { ...f.toolchain, cliVersion: '1.6.0' }), code('STALE_BUILD'));
    await assert.rejects(f.verify(f.target, { ...f.toolchain, executable: `${f.toolchain.executable}-other` }), code('STALE_BUILD'));
    fs.appendFileSync(path.join(f.sketch, 'MySketch.ino'), '// changed source\n');
    await assert.rejects(f.verify(f.inspect()), code('STALE_BUILD'));
});

test('hashes source contents so restoring size and modification time cannot reuse an old build', async (t) => {
    const f = fixture(t);
    const source = path.join(f.sketch, 'MySketch.ino');
    await f.save();
    const stamp = fs.statSync(source);
    const contents = fs.readFileSync(source, 'utf8');
    fs.writeFileSync(source, contents.replace('setup', 'other'));
    fs.utimesSync(source, stamp.atime, stamp.mtime);
    // Use the original inspection to ensure that content verification, independently of fingerprint metadata, catches it.
    await assert.rejects(f.verify(), code('STALE_BUILD'));
});

test('rejects content changes between the precompile source snapshot and successful build recording', async (t) => {
    const f = fixture(t);
    const before = await snapshotUploadSourceHash(f.target);
    assert.ok(before);
    assert.ok(await createUploadBuildRecord(f.target, f.toolchain, requestSignal(), before));
    fs.appendFileSync(path.join(f.sketch, 'MySketch.ino'), '// changed during compilation');
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain, requestSignal(), before), undefined);
});

test('tracks the source partition table even when source metadata alone is unchanged', async (t) => {
    const f = fixture(t);
    const partitions = path.join(f.sketch, 'partitions.csv');
    fs.writeFileSync(partitions, 'app,app,factory,0x10000,1M,\n');
    await f.save();
    const before = await snapshotUploadSourceHash(f.target);
    assert.ok(before);
    assert.equal(f.inspect().buildFingerprint, f.target.buildFingerprint);
    fs.writeFileSync(partitions, 'app,app,factory,0x20000,1M,\n');
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain, requestSignal(), before), undefined);
    await assert.rejects(f.verify(), code('STALE_BUILD'));
});

test('tracks nested sources while excluding build caches and editor or version-control directories', async (t) => {
    const f = fixture(t, true);
    const source = path.join(f.sketch, 'src', 'sensor.cpp');
    fs.mkdirSync(path.dirname(source));
    fs.writeFileSync(source, 'int sensor = 1;');
    const inspected = f.inspect();
    await f.save(inspected);
    f.write('sketch/MySketch.ino.cpp', 'generated source');
    fs.mkdirSync(path.join(f.sketch, '.git'));
    fs.writeFileSync(path.join(f.sketch, '.git', 'cache.cpp'), 'ignored');
    fs.writeFileSync(path.join(f.sketch, '.vscode', 'scratch.cpp'), 'ignored');
    f.write('MySketch.ino.hex', 'different profile image', f.inspect('debug'));
    await f.verify(inspected);
    fs.writeFileSync(source, 'int sensor = 2;');
    await assert.rejects(f.verify(inspected), code('STALE_BUILD'));
});

test('rejects changed, missing or additional firmware and support metadata after compilation', async (t) => {
    for (const mutation of ['change', 'delete', 'additional', 'metadata']) {
        const f = fixture(t);
        f.write('build.options.json', '{}');
        await f.save();
        if (mutation === 'change') { fs.writeFileSync(f.image, 'replaced firmware'); }
        if (mutation === 'delete') { fs.unlinkSync(f.image); }
        if (mutation === 'additional') { f.write('bootloader.bin', 'unexpected support image'); }
        if (mutation === 'metadata') { f.write('build.options.json', '{"changed":true}'); }
        await assert.rejects(f.verify(), code('STALE_BUILD'));
    }
});

test('compares firmware hashes independently from saved metadata stamps', async (t) => {
    const f = fixture(t);
    const original = await f.save();
    f.write('MySketch.ino.hex', 'changed firmware');
    const current = await createUploadBuildRecord(f.target, f.toolchain);
    assert.ok(current);
    current.artifacts[0].sha256 = original.artifacts[0].sha256;
    f.write('compile_result.json', JSON.stringify({ result: true, completedAt: compiledAt, upload: current }));
    await assert.rejects(f.verify(), code('STALE_BUILD'));
});

test('rejects replaced build directories even when artifacts and marker are moved intact', async (t) => {
    const f = fixture(t);
    await f.save();
    const old = `${f.target.buildPath}-old`;
    fs.renameSync(f.target.buildPath, old);
    fs.mkdirSync(f.target.buildPath);
    fs.renameSync(path.join(old, path.basename(f.image)), f.image);
    fs.renameSync(path.join(old, path.basename(f.markerPath)), f.markerPath);
    await assert.rejects(f.verify(), code('STALE_BUILD'));
});

test('rejects linked build directories, artifact candidates and successful markers', async (t) => {
    const f = fixture(t);
    await f.save();
    const outside = path.join(f.temporary, 'outside');
    fs.mkdirSync(outside);
    fs.renameSync(f.image, path.join(outside, path.basename(f.image)));
    fs.symlinkSync(outside, f.image, 'junction');
    await assert.rejects(f.verify(), code('STALE_BUILD'));
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    fs.unlinkSync(f.image);
    fs.renameSync(path.join(outside, path.basename(f.image)), f.image);
    fs.unlinkSync(f.markerPath);
    fs.symlinkSync(outside, f.markerPath, 'junction');
    await assert.rejects(f.verify(), code('BUILD_REQUIRED'));
    fs.unlinkSync(f.markerPath);
    fs.renameSync(f.target.buildPath, `${f.target.buildPath}-old`);
    fs.symlinkSync(outside, f.target.buildPath, 'junction');
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    await assert.rejects(f.verify(), code('BUILD_REQUIRED'));
});

test('rejects source links without following them', async (t) => {
    const f = fixture(t);
    await f.save();
    const outside = path.join(f.temporary, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(f.sketch, 'linked'), 'junction');
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    await assert.rejects(f.verify(), code('STALE_BUILD'));
});

test('does not manufacture provenance for missing, empty or unsupported firmware', async (t) => {
    const f = fixture(t);
    fs.unlinkSync(f.image);
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    f.write('MySketch.ino.elf');
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    f.write('OtherSketch.ino.bin');
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    f.write('MySketch.ino.hex', '');
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    f.write('MySketch.uf2', 'valid firmware');
    assert.ok(await createUploadBuildRecord(f.target, f.toolchain));
});

test('rejects output outside the sketch and invalid inspected targets', async (t) => {
    const f = fixture(t);
    await f.save();
    for (const buildPath of [f.temporary, f.sketch, path.join(f.sketch, 'x'.repeat(5000))]) {
        const target = { ...f.target, buildPath };
        assert.equal(await createUploadBuildRecord(target, f.toolchain), undefined);
        await assert.rejects(f.verify(target), code('INVALID_BUILD_PATH'));
    }
    assert.equal(await createUploadBuildRecord({ ...f.target, canCompile: false }, f.toolchain), undefined);
    assert.equal(await createUploadBuildRecord({ ...f.target, sketchName: '../escape' }, f.toolchain), undefined);
});

test('bounds marker size, artifact count and individual artifact bytes', async (t) => {
    const f = fixture(t);
    await f.save();
    f.write('compile_result.json', ' '.repeat(128 * 1024 + 1));
    await assert.rejects(f.verify(), code('BUILD_REQUIRED'));
    for (let index = 0; index < 64; index++) { f.write(`extra-${index}.bin`, 'x'); }
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    for (let index = 0; index < 64; index++) { fs.unlinkSync(path.join(f.target.buildPath, `extra-${index}.bin`)); }
    fs.truncateSync(f.image, 128 * 1024 * 1024 + 1);
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
});

test('bounds source hashing and serialized provenance independently from artifact count', async (t) => {
    const f = fixture(t);
    const source = path.join(f.sketch, 'MySketch.ino');
    fs.truncateSync(source, 64 * 1024 * 1024 + 1);
    assert.equal(await snapshotUploadSourceHash(f.target), undefined);
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
    fs.writeFileSync(source, 'void setup() {}\nvoid loop() {}\n');
    const upload = await f.save(f.inspect());
    f.write('compile_result.json', JSON.stringify({ result: true, completedAt: compiledAt,
        upload: { ...upload, unexpected: 'x'.repeat(32 * 1024) } }));
    await assert.rejects(f.verify(f.inspect()), code('BUILD_REQUIRED'));
});

test('rejects malformed manifest filenames, duplicate files and invalid hashes', async (t) => {
    const f = fixture(t);
    const upload = await f.save();
    const file = upload.artifacts[0];
    const mutations = [
        { ...upload, artifacts: [{ ...file, name: '../outside.bin' }] },
        { ...upload, artifacts: [{ ...file, name: '..\\outside.bin' }] },
        { ...upload, artifacts: [{ ...file, name: 'script.exe' }] },
        { ...upload, artifacts: [{ ...file, sha256: 'not a hash' }] },
        { ...upload, artifacts: [{ ...file, sizeBytes: -1 }] },
        { ...upload, artifacts: [file, file] },
        { ...upload, sourceHash: 'not a hash' },
    ];
    for (const changed of mutations) {
        f.write('compile_result.json', JSON.stringify({ result: true, completedAt: compiledAt, upload: changed }));
        await assert.rejects(f.verify(), code('BUILD_REQUIRED'));
    }
});

test('honors cancellation before and during artifact hashing', async (t) => {
    const f = fixture(t);
    await f.save();
    const already = new AbortController();
    already.abort();
    await assert.rejects(snapshotUploadSourceHash(f.target, already.signal), code('CANCELED'));
    await assert.rejects(createUploadBuildRecord(f.target, f.toolchain, already.signal), code('CANCELED'));
    await assert.rejects(f.verify(f.target, f.toolchain, already.signal), code('CANCELED'));
    const pending = new AbortController();
    const original = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof original>) => {
        const handle = await original(...args);
        if (String(args[0]) === f.image) { pending.abort(); }
        return handle;
    });
    await assert.rejects(f.verify(f.target, f.toolchain, pending.signal), code('CANCELED'));
});

test('withholds provenance when firmware changes while its contents are being read', async (t) => {
    const f = fixture(t);
    const original = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof original>) => {
        const handle = await original(...args);
        if (String(args[0]) === f.image) { fs.appendFileSync(f.image, 'modified during read'); }
        return handle;
    });
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
});

test('rejects a build marker replaced during artifact verification', async (t) => {
    const f = fixture(t);
    await f.save();
    const original = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof original>) => {
        const handle = await original(...args);
        if (String(args[0]) === f.image) { fs.writeFileSync(f.markerPath, JSON.stringify({ result: false })); }
        return handle;
    });
    await assert.rejects(f.verify(), code('STALE_BUILD'));
});

test('rechecks artifacts after source hashing to catch concurrent firmware changes', async (t) => {
    const f = fixture(t);
    await f.save();
    const original = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof original>) => {
        const handle = await original(...args);
        if (String(args[0]) === path.join(f.sketch, 'MySketch.ino')) { fs.appendFileSync(f.image, 'changed while hashing source'); }
        return handle;
    });
    await assert.rejects(f.verify(), code('STALE_BUILD'));
    assert.equal(await createUploadBuildRecord(f.target, f.toolchain), undefined);
});
