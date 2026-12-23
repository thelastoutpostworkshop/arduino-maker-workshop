import { setImmediate } from 'node:timers/promises';
import { readFirmwareBuild, type BacktraceBuildRecord } from './backtrace';
import { AiBridgeError, type ProjectInspection } from './contracts';
import { redactText } from './redaction';

const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const SHT_NOBITS = 8;
const SHF_ALLOC = 2;
const MAX_SECTIONS = 1024;
const MAX_SYMBOLS = 500000;
const MAX_TARGETS = 16;

interface Section {
    name: string;
    type: number;
    flags: number;
    address: number;
    offset: number;
    size: number;
    link: number;
    entrySize: number;
}

interface Sizes {
    elfBytes: number;
    flashBytes: number;
    iramBytes: number | null;
    dramBytes: number | null;
}

interface Snapshot { elfSha256: string; sizes: Sizes }
interface RankedSymbol { name: string; section: string; sizeBytes: number }

export interface FirmwareAnalysisResult extends Snapshot {
    schemaVersion: 1;
    status: 'success' | 'partial';
    target: { fqbn: string; profile?: string };
    architecture: BacktraceBuildRecord['elf']['architecture'];
    sections: { name: string; sizeBytes: number; fileBacked: boolean }[];
    largestFunctions: RankedSymbol[];
    largestVariables: RankedSymbol[];
    symbols: { name: string; linked: boolean | null }[];
    flashByLibrary: {
        status: 'estimated' | 'unavailable';
        items: { name: string; flashBytes: number }[];
        unattributedBytes: number;
    };
    embeddedPaths: { inLoadableSections: boolean; inDebugOrMetadata: boolean };
    comparison: { previous: Snapshot; delta: Sizes } | null;
    notes: string[];
}

interface AnalysisOptions {
    target: ProjectInspection;
    signal: AbortSignal;
    sensitiveValues: readonly string[];
    limit: number;
    symbols: string[];
    assertCurrent(): void;
}

function invalidElf(): never {
    throw new AiBridgeError('INVALID_ELF', 'The ESP32 ELF has unsupported or malformed section or symbol tables.');
}

async function checkpoint(signal: AbortSignal) {
    await setImmediate();
    if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Firmware analysis was canceled.'); }
}

function contents(elf: Buffer, section: Section) {
    return elf.subarray(section.offset, section.offset + section.size);
}

/** A symbol may point into the middle of a string. Bound each search even for corrupt offsets. */
function readName(strings: Buffer, offset: number, maxBytes: number): string | undefined {
    if (offset >= strings.length) { invalidElf(); }
    const end = strings.subarray(offset, offset + maxBytes + 1).indexOf(0);
    if (end < 0) {
        if (offset + maxBytes >= strings.length) { invalidElf(); }
        return;
    }
    return strings.toString('utf8', offset, offset + end);
}

/** The shared build verifier has already required an ELF32 little-endian Xtensa or RISC-V executable. */
function sectionTable(elf: Buffer): Section[] {
    const start = elf.readUInt32LE(32);
    const count = elf.readUInt16LE(48);
    const namesIndex = elf.readUInt16LE(50);
    if (start < 52 || elf.readUInt16LE(46) !== 40 || !count || count > MAX_SECTIONS || start + count * 40 > elf.length) {
        invalidElf();
    }
    const sections: Section[] = [];
    for (let i = 0; i < count; i++) {
        const header = start + 40 * i;
        const section = {
            name: '', type: elf.readUInt32LE(header + 4), flags: elf.readUInt32LE(header + 8),
            address: elf.readUInt32LE(header + 12), offset: elf.readUInt32LE(header + 16), size: elf.readUInt32LE(header + 20),
            link: elf.readUInt32LE(header + 24), entrySize: elf.readUInt32LE(header + 36),
        };
        if (section.address + section.size > 0x100000000 ||
            (section.type !== SHT_NOBITS && section.offset + section.size > elf.length)) { invalidElf(); }
        sections.push(section);
    }
    // Disjoint ranges keep subsequent scans linear in the verified file size.
    let end = 52;
    const stored = sections.filter(s => s.size && s.type !== SHT_NOBITS).sort((a, b) => a.offset - b.offset);
    for (const section of stored) {
        if (section.offset < end || (section.offset < start + count * 40 && section.offset + section.size > start)) { invalidElf(); }
        end = section.offset + section.size;
    }
    if (sections[namesIndex]?.type !== SHT_STRTAB) { invalidElf(); }
    const strings = contents(elf, sections[namesIndex]);
    for (let i = 0; i < count; i++) {
        sections[i].name = readName(strings, elf.readUInt32LE(start + i * 40), 256) ?? invalidElf();
    }
    return sections;
}

function measure(allocated: Section[], elfBytes: number): Sizes {
    const total = (items: Section[]) => items.reduce((sum, item) => sum + item.size, 0);
    const region = (pattern: RegExp) => {
        const parts = allocated.filter(s => pattern.test(s.name) && !s.name.endsWith('.dummy'));
        return parts.length ? total(parts) : null;
    };
    return {
        elfBytes, flashBytes: total(allocated.filter(s => s.type !== SHT_NOBITS)),
        iramBytes: region(/^\.iram\d*(?:\.|$)/),
        dramBytes: region(/^\.(?:dram\d*|noinit|data|bss)(?:\.|$)/),
    };
}

function rank(list: RankedSymbol[], item: RankedSymbol, limit: number) {
    if (list.length >= limit && item.sizeBytes <= list[list.length - 1].sizeBytes) { return; }
    const at = list.findIndex(other => other.sizeBytes < item.sizeBytes);
    list.splice(at < 0 ? list.length : at, 0, item);
    if (list.length > limit) { list.pop(); }
}

async function readSymbols(elf: Buffer, sections: Section[], { symbols, signal, limit }: AnalysisOptions) {
    const tables = sections.filter(s => s.type === SHT_SYMTAB);
    const largestFunctions: RankedSymbol[] = [];
    const largestVariables: RankedSymbol[] = [];
    const requested = new Set(symbols);
    const found = new Set<string>();
    const entries = tables.reduce((sum, table) => sum + table.size / 16, 0);
    const available = entries > 1 && entries <= MAX_SYMBOLS;
    if (available) {
        for (const table of tables) {
            if (table.entrySize !== 16 || table.size % 16 || sections[table.link]?.type !== SHT_STRTAB) { invalidElf(); }
            const strings = contents(elf, sections[table.link]);
            for (let i = 0; i < table.size; i += 16) {
                if (i % 65536 === 0) { await checkpoint(signal); }
                const offset = table.offset + i;
                const sectionIndex = elf.readUInt16LE(offset + 14);
                const kind = elf[offset + 12] & 15;
                // A global assembly label can be STT_NOTYPE and have no size.
                // Undefined references, source file records and debug symbols do not establish linkage.
                if (!sectionIndex || sectionIndex >= 0xff00 || kind > 2) { continue; }
                const section = sections[sectionIndex];
                if (!section) { invalidElf(); }
                if (!(section.flags & SHF_ALLOC)) { continue; }
                const address = elf.readUInt32LE(offset + 4);
                const sizeBytes = elf.readUInt32LE(offset + 8);
                if (address < section.address || address + sizeBytes > section.address + section.size) { continue; }
                const name = readName(strings, elf.readUInt32LE(offset), 2048);
                if (name && requested.has(name)) { found.add(name); }
                if (name === '' || !sizeBytes || !kind) { continue; }
                const symbol = { name: name ?? '<long symbol>', section: section.name, sizeBytes };
                if (kind === 2) { rank(largestFunctions, symbol, limit); }
                // Read-only constants in flash are not static RAM consumers.
                else if ((section.flags & 1) && !section.name.startsWith('.flash.')) { rank(largestVariables, symbol, limit); }
            }
        }
    }
    return { available, largestFunctions, largestVariables, symbols: symbols.map(name => ({ name, linked: available ? found.has(name) : null })) };
}

/** Scan printable path signatures only. Never return matching strings or whole binary contents. */
async function detectPaths(elf: Buffer, sections: Section[], { target, signal }: AnalysisOptions) {
    const result = { inLoadableSections: false, inDebugOrMetadata: false };
    const sketch = Buffer.from(target.sketchPath);
    for (const section of sections) {
        if (!section.size || section.type === SHT_NOBITS) { continue; }
        const key = section.flags & SHF_ALLOC ? 'inLoadableSections' : 'inDebugOrMetadata';
        const bytes = contents(elf, section);
        for (let i = 0; !result[key] && i < bytes.length; i += 512 * 1024) {
            if (i) { await checkpoint(signal); }
            const chunk = bytes.subarray(i, i + 512 * 1024 + Math.max(64, sketch.length));
            result[key] = chunk.includes(sketch) ||
                /(?:[A-Za-z]:[\\/](?![\\/])|\/(?:Users|home|tmp|private|opt|var|build)\/)[\x20-\x7e]{4}/.test(chunk.toString('latin1'));
        }
    }
    return result;
}

function libraryName(source: string): string | undefined {
    // Group loose Arduino objects by library folder and static archives by basename.
    const file = source.replace(/\\/g, '/');
    const archive = /(?:^|\/)([^/()]{1,192}\.a)\([^(]*\)$/.exec(file);
    if (archive) { return archive[1]; }
    if (!/\.o(?:bj)?$/.test(file)) { return; }
    return /(?:^|\/)libraries\/([^/]{1,192})\//.exec(file)?.[1];
}

/** Attribute GNU ld input rows only within an output section matching the verified ELF. */
async function readMap(map: Buffer | undefined, allocated: Section[], sizes: Sizes, { signal, limit }: AnalysisOptions):
    Promise<FirmwareAnalysisResult['flashByLibrary']> {
    const unknown = { status: 'unavailable' as const, items: [], unattributedBytes: sizes.flashBytes };
    if (!map) { return unknown; }
    const outputs = new Map(allocated.filter(s => s.type !== SHT_NOBITS).map(s => [s.name, s]));
    const totals = new Map<string, number>();
    let pending = '';
    let current: Section | undefined;
    let lastEnd = 0;
    let rows = 0;
    let reading = false;
    let attributed = 0;
    for (let offset = 0; offset < map.length;) {
        if (++rows > 750000) { return unknown; }
        if (rows % 4096 === 0) { await checkpoint(signal); }
        const newline = map.indexOf(10, offset);
        const end = newline < 0 ? map.length : newline;
        const line = end - offset > 16384 ? '' : map.toString('utf8', offset, end).trimEnd();
        offset = end + 1;
        if (line === 'Linker script and memory map') { reading = true; continue; }
        if (!reading || !line) { continue; }
        if (line.startsWith('OUTPUT(') || line === 'Cross Reference Table') { break; }
        if (line[0] === '.') {
            current = undefined;
            pending = line.split(/\s/, 1)[0];
            if (line === pending) { continue; }
        }
        if (!pending && !current) { continue; }
        const row = /^\s*(?:\.\S+\s+)?0x([0-9a-f]+)\s+0x([0-9a-f]+)(?:\s+(.+))?$/i.exec(line);
        if (!row) { pending = ''; continue; }
        const address = parseInt(row[1], 16);
        const size = parseInt(row[2], 16);
        if (pending) {
            const section = outputs.get(pending);
            if (section && section.address === address && section.size === size) {
                current = section;
                outputs.delete(pending);
                lastEnd = address;
            }
            pending = '';
        } else if (current && size && row[3] && address >= lastEnd && address + size <= current.address + current.size) {
            const name = libraryName(row[3]);
            if (!name) { continue; }
            lastEnd = address + size;
            totals.set(name, (totals.get(name) ?? 0) + size);
            if (totals.size > 2048) { return unknown; }
            attributed += size;
        }
    }
    if (!attributed) { return unknown; }
    const items = [...totals].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name, flashBytes]) => ({ name, flashBytes }));
    return { status: 'estimated', items, unattributedBytes: sizes.flashBytes - attributed };
}

function difference(current: Sizes, previous: Sizes): Sizes {
    const subtract = (a: number | null, b: number | null) => a === null || b === null ? null : a - b;
    return { elfBytes: current.elfBytes - previous.elfBytes, flashBytes: current.flashBytes - previous.flashBytes,
        iramBytes: subtract(current.iramBytes, previous.iramBytes), dramBytes: subtract(current.dramBytes, previous.dramBytes) };
}

/** Per-window summaries only. Repeating a query on the same ELF preserves its comparison. */
export class FirmwareAnalyzer {
    private history = new Map<string, { current: Snapshot; previous?: Snapshot }>();

    public clear(): void { this.history = new Map(); }

    public async analyze(options: AnalysisOptions): Promise<FirmwareAnalysisResult> {
        const { target, signal, assertCurrent, sensitiveValues, limit } = options;
        assertCurrent();
        const history = this.history;
        const build = await readFirmwareBuild(target, signal);
        const { elf, record } = build;
        const table = sectionTable(elf);
        const allocated = table.filter(s => (s.flags & SHF_ALLOC) && s.size).sort((a, b) => b.size - a.size);
        if (!allocated.length) { invalidElf(); }
        const sizes = measure(allocated, elf.length);
        const symbols = await readSymbols(elf, table, options);
        const embeddedPaths = await detectPaths(elf, table, options);
        const flashByLibrary = await readMap(build.map, allocated, sizes, options);
        const notes = [
            'Flash estimates file-backed allocated sections, including initialized RAM. IRAM and DRAM use section names. These estimates exclude image padding and runtime heap or stack usage.',
            'Symbol checks use exact ELF names. Optimization, inlining or stripping can remove names. Embedded path checks use common signatures and can miss paths or flag unrelated strings.',
        ];
        if (!symbols.available) { notes.push('No supported static symbol table with 2 to 500000 entries was available.'); }
        if (flashByLibrary.status === 'unavailable') { notes.push('No usable matching linker map was recorded. Try a clean assistant build.'); }
        else { notes.push('Library estimates group recognized map rows by archive or Arduino library name. Unattributed bytes include other objects and alignment.'); }
        const safeName = (value: string) => {
            if (/[\x00-\x1f\x7f/\\]/.test(value)) { return '<omitted>'; }
            const text = redactText(value, sensitiveValues);
            return text.length > 512 ? text.slice(0, 509) + '...' : text;
        };
        const display = (item: RankedSymbol) => ({ ...item, name: safeName(item.name), section: safeName(item.section) });
        const sections = allocated.slice(0, limit).map(s => ({ name: safeName(s.name), sizeBytes: s.size, fileBacked: s.type !== SHT_NOBITS }));
        flashByLibrary.items = flashByLibrary.items.map(item => ({ ...item, name: safeName(item.name) }));

        await build.assertUnchanged();
        assertCurrent();
        if (history !== this.history) { throw new AiBridgeError('STALE_TARGET', 'The analysis session ended.'); }
        const key = JSON.stringify([record.sketchPath, record.sketchIdentity, record.profile, record.fqbn]);
        const last = history.get(key);
        const elfSha256 = record.elf.sha256;
        const previous = last?.current.elfSha256 === elfSha256 ? last.previous : last?.current;
        history.delete(key);
        if (history.size >= MAX_TARGETS) { history.delete(history.keys().next().value!); }
        history.set(key, { current: { elfSha256, sizes: { ...sizes } }, previous });
        return {
            schemaVersion: 1, status: symbols.available && flashByLibrary.status === 'estimated' && sizes.iramBytes !== null && sizes.dramBytes !== null ? 'success' : 'partial',
            target: { fqbn: safeName(record.fqbn), ...(record.profile ? { profile: safeName(record.profile) } : {}) },
            architecture: record.elf.architecture, elfSha256, sizes, sections, embeddedPaths, flashByLibrary,
            largestFunctions: symbols.largestFunctions.map(display), largestVariables: symbols.largestVariables.map(display),
            symbols: symbols.symbols.map(item => ({ ...item, name: safeName(item.name) })),
            comparison: previous ? { previous: { ...previous, sizes: { ...previous.sizes } }, delta: difference(sizes, previous.sizes) } : null, notes,
        };
    }
}
