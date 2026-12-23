import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createBacktraceBuildRecord, readFirmwareBuild } from '../backtrace';
import { collectCompileArtifacts, snapshotCompileArtifacts } from '../compileArtifacts';
import { FirmwareAnalyzer } from '../firmwareAnalysis';
import { inspectProject } from '../projectInspection';

// A complete ELF32 section and symbol table, including an assembly label without
// a function type, an undefined reference and a non-file-backed RAM section.
function makeElf(machine = 94, bss = 128) {
    const elf = Buffer.alloc(2048);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]).copy(elf);
    elf.writeUInt16LE(2, 16);
    elf.writeUInt16LE(machine, 18);
    elf.writeUInt32LE(1, 20);
    elf.writeUInt32LE(64, 32);
    elf.writeUInt16LE(52, 40);
    elf.writeUInt16LE(40, 46);
    elf.writeUInt16LE(9, 48);
    elf.writeUInt16LE(8, 50);
    let names = 1;
    function section(index: number, name: string, type: number, flags: number, address: number, offset: number,
        size: number, link = 0, entry = 0) {
        [names, type, flags, address, offset, size, link, 0, 0, entry]
            .forEach((value, i) => elf.writeUInt32LE(value, 64 + 40 * index + i * 4));
        names += elf.write(name, 1280 + names) + 1;
    }
    section(1, '.flash.text', 1, 6, 0x4000, 512, 128);
    section(2, '.iram0.text', 1, 6, 0x5000, 640, 32);
    section(3, '.dram0.data', 1, 3, 0x6000, 672, 16);
    section(4, '.dram0.bss', 8, 3, 0x7000, 688, bss);
    section(5, '.debug_str', 1, 0, 0, 688, 64);
    section(6, '.symtab', 2, 0, 0, 768, 8 * 16, 7, 16);
    section(7, '.strtab', 3, 0, 0, 1024, 256);
    section(8, '.shstrtab', 3, 0, 0, 1280, 256);
    names = 1;
    function symbol(index: number, name: string, address: number, size: number, type: number, section: number) {
        const offset = 768 + index * 16;
        elf.writeUInt32LE(names, offset);
        names += elf.write(name, 1024 + names) + 1;
        elf.writeUInt32LE(address, offset + 4);
        elf.writeUInt32LE(size, offset + 8);
        elf[offset + 12] = type;
        elf.writeUInt16LE(section, offset + 14);
    }
    symbol(1, '_Z4loopv', 0x4000, 32, 2, 1);
    symbol(2, 'small', 0x5000, 8, 2, 2);
    symbol(3, 'buffer', 0x7000, 64, 1, 4);
    symbol(4, 'asmLabel', 0x4020, 0, 0, 1);
    symbol(5, 'absent', 0, 0, 0, 0);
    symbol(6, 'tinyGlobal', 0x6000, 4, 1, 3);
    symbol(7, 'constValue', 0x4040, 32, 1, 1);
    elf.write('/home/person/sketch/main.cpp', 688);
    elf.write('https://example.org/sketch', 512);
    return elf;
}

const linkerMap = [
    'Discarded input sections',
    '.flash.text 0x4000 0x80',
    ' .text.loop 0x4000 0x80 /sdk/discarded.a(foo.o)',
    'Linker script and memory map',
    '.flash.text 0x4000 0x80',
    ' .text.loop 0x4000 0x20 /sdk/libFoo.a(foo.o)',
    ' .text.duplicate 0x4000 0x20 /sdk/duplicate.a(foo.o)',
    ' .text.more',
    '        0x4020 0x10 C:\\Users\\private\\libraries\\Wire\\Wire.cpp.o',
    ' .text.bad 0x4050 0x50 /sdk/overflow.a(foo.o)',
    '.iram0.text',
    '        0x5000 0x20',
    ' .iram 0x5000 0x8 /sdk/libFoo.a(foo.o)',
    '.dram0.data 0x6000 0x20',
    ' .data 0x6000 0x8 /sdk/mismatched.a(foo.o)',
    '.dram0.bss 0x7000 0x80',
    ' .bss 0x7000 0x80 /sdk/uninitialized.a(foo.o)',
].join('\r\n');

function fixture(t: TestContext, machine = 94) {
    const parent = fs.realpathSync.native(os.tmpdir());
    const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'amw-analysis-')));
    t.after(() => {
        assert.equal(path.dirname(temporary), parent);
        assert.ok(path.basename(temporary).startsWith('amw-analysis-'));
        fs.rmSync(temporary, { recursive: true, force: true });
    });
    const sketchPath = path.join(temporary, 'Sketch');
    const board = machine === 243 ? 'esp32:esp32:esp32c3' : 'esp32:esp32:esp32';
    fs.mkdirSync(path.join(sketchPath, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(sketchPath, 'Sketch.ino'), 'void setup() {}\nvoid loop() {}\n');
    fs.writeFileSync(path.join(sketchPath, '.vscode', 'arduino.json'), JSON.stringify({ board }));
    const target = inspectProject({ sketchPath }, sketchPath);
    fs.mkdirSync(target.buildPath, { recursive: true });
    const elfPath = path.join(target.buildPath, 'Sketch.ino.elf');
    const mapPath = path.join(target.buildPath, 'Sketch.ino.map');
    async function save(elf = makeElf(machine), freshMap = true, selected = target) {
        // Use the same freshness checks as an assistant compile. Size changes
        // keep the fixture deterministic on filesystems with coarse timestamps.
        fs.writeFileSync(mapPath, freshMap ? 'old map' : linkerMap);
        const snapshot = await snapshotCompileArtifacts(selected);
        fs.writeFileSync(elfPath, elf);
        if (freshMap) { fs.writeFileSync(mapPath, linkerMap); }
        const backtrace = await createBacktraceBuildRecord(selected, await collectCompileArtifacts(selected, snapshot));
        assert.ok(backtrace);
        assert.equal(!!backtrace.map, freshMap);
        fs.writeFileSync(path.join(target.buildPath, 'compile_result.json'), JSON.stringify({ result: true, backtrace }));
    }
    const analyzer = new FirmwareAnalyzer();
    const signal = new AbortController().signal;
    const analyze = (overrides: Partial<Parameters<FirmwareAnalyzer['analyze']>[0]> = {}) =>
        analyzer.analyze({ target, signal, sensitiveValues: [], symbols: [], limit: 20, assertCurrent: () => {}, ...overrides });
    return { analyzer, analyze, save, signal, target, elfPath, mapPath };
}

test('ranks ESP32 symbols, counts IRAM and DRAM, and attributes only matching flash contributions', async t => {
    const f = fixture(t);
    await f.save();
    const result = await f.analyze({ symbols: ['_Z4loopv', 'loop', 'asmLabel', 'absent', 'missing'] });
    assert.equal(result.status, 'success');
    assert.equal(result.architecture, 'xtensa');
    assert.deepEqual(result.sizes, { elfBytes: 2048, flashBytes: 176, iramBytes: 32, dramBytes: 144 });
    assert.deepEqual(result.largestFunctions, [
        { name: '_Z4loopv', section: '.flash.text', sizeBytes: 32 }, { name: 'small', section: '.iram0.text', sizeBytes: 8 },
    ]);
    assert.deepEqual(result.largestVariables.map(item => item.name), ['buffer', 'tinyGlobal']);
    assert.deepEqual(result.symbols.map(item => item.linked), [true, false, true, false, false]);
    assert.deepEqual(result.flashByLibrary, {
        status: 'estimated', items: [{ name: 'libFoo.a', flashBytes: 40 }, { name: 'Wire', flashBytes: 16 }], unattributedBytes: 120,
    });
    assert.deepEqual(result.embeddedPaths, { inLoadableSections: false, inDebugOrMetadata: true });
    assert.doesNotMatch(JSON.stringify(result), /person|private|example\.org/);
    const top = await f.analyze({ limit: 1 });
    for (const list of [top.largestFunctions, top.largestVariables, top.sections, top.flashByLibrary.items]) {
        assert.equal(list.length, 1);
    }
    assert.equal(top.largestFunctions[0].name, '_Z4loopv');
});

test('checks RISC-V builds, reports embedded path risk, and redacts sensitive names without returning paths', async t => {
    const f = fixture(t, 243);
    const elf = makeElf(243);
    elf.write('C:\\Users\\private\\work\\Sketch.ino', 512);
    await f.save(elf);
    const result = await f.analyze({ sensitiveValues: ['small', 'libFoo'], symbols: ['small', '/private/file'] });
    assert.equal(result.architecture, 'riscv');
    assert.deepEqual(result.embeddedPaths, { inLoadableSections: true, inDebugOrMetadata: true });
    assert.doesNotMatch(JSON.stringify(result), /small|libFoo|private|person/);
    assert.equal(result.symbols[0].linked, true);
});

test('stripped ELF and missing or changed map degrade independently without inferring absent symbols', async t => {
    const f = fixture(t);
    const stripped = makeElf();
    stripped.writeUInt32LE(1, 64 + 40 * 6 + 4);
    await f.save(stripped);
    const result = await f.analyze({ symbols: ['asmLabel'] });
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.symbols, [{ name: 'asmLabel', linked: null }]);
    assert.equal(result.flashByLibrary.status, 'estimated');
    await f.save(makeElf(), false);
    assert.equal((await f.analyze()).flashByLibrary.status, 'unavailable');
    await f.save();
    const read = await readFirmwareBuild(f.target, f.signal);
    fs.appendFileSync(f.mapPath, 'changed');
    await assert.rejects(read.assertUnchanged(), { code: 'STALE_BUILD' });
    const changed = await f.analyze();
    assert.equal(changed.status, 'partial');
    assert.equal(changed.flashByLibrary.status, 'unavailable');
    assert.equal(changed.largestFunctions[0].name, '_Z4loopv');
});

test('compares distinct analyzed builds for the same sketch, profile and board, preserving repeated reads', async t => {
    const f = fixture(t);
    await f.save();
    const first = await f.analyze();
    assert.equal(first.comparison, null);
    await f.save(makeElf(94, 256));
    const next = await f.analyze();
    assert.equal(next.comparison?.previous.elfSha256, first.elfSha256);
    assert.deepEqual(next.comparison?.delta, { elfBytes: 0, flashBytes: 0, iramBytes: 0, dramBytes: 128 });
    assert.deepEqual((await f.analyze()).comparison, next.comparison);
    await f.save(makeElf(94, 192));
    assert.equal((await f.analyze()).comparison?.delta.dramBytes, -64);
    for (const target of [{ ...f.target, resolvedProfile: 'debug' }, { ...f.target, fqbn: 'esp32:esp32:esp32s3' }]) {
        await f.save(makeElf(), true, target);
        assert.equal((await f.analyze({ target })).comparison, null);
    }
    f.analyzer.clear();
    await f.save();
    assert.equal((await f.analyze()).comparison, null);
});

test('refuses malformed sections, out-of-bounds symbol names, stale ELF and non-ESP32 selections', async t => {
    const f = fixture(t);
    const malformed = makeElf();
    malformed.writeUInt32LE(2020, 32);
    await f.save(malformed);
    await assert.rejects(f.analyze(), { code: 'INVALID_ELF' });
    const overlap = makeElf();
    overlap.writeUInt32LE(64, 64 + 40 + 16);
    await f.save(overlap);
    await assert.rejects(f.analyze(), { code: 'INVALID_ELF' });
    const badName = makeElf();
    badName.writeUInt32LE(256, 768 + 16);
    await f.save(badName);
    await assert.rejects(f.analyze(), { code: 'INVALID_ELF' });
    await f.save();
    fs.appendFileSync(f.elfPath, 'changed');
    await assert.rejects(f.analyze(), { code: 'STALE_BUILD' });
    await assert.rejects(f.analyze({ target: { ...f.target, fqbn: 'arduino:avr:uno' } }), { code: 'UNSUPPORTED_TARGET' });
});

test('canceled, stale and disposed operations cannot publish a comparison baseline', async t => {
    const f = fixture(t);
    await f.save();
    await assert.rejects(f.analyze({ signal: AbortSignal.abort() }), { code: 'CANCELED' });
    const pending = f.analyze();
    f.analyzer.clear();
    await assert.rejects(pending, { code: 'STALE_TARGET' });
    let calls = 0;
    await assert.rejects(f.analyze({ assertCurrent: () => {
        if (++calls === 2) { throw new Error('Selection changed'); }
    } }), /Selection changed/);
    await f.save(makeElf(94, 192));
    assert.equal((await f.analyze()).comparison, null);
});
