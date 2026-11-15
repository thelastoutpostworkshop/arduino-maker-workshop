import * as fs from 'node:fs';
import * as path from 'node:path';
import { AiBridgeError } from './contracts';
import { LIBRARY_INSTALL_VERSION_PATTERN } from './toolInputs';
import { MAX_PROFILE_COMPILE_OUTPUT_BYTES, type VerifiedProfilePlatformIndex } from './profileCompilation';

const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_URLS = 32;
const MAX_ENTRIES = 50000;
const ID = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/;
const VERSION = new RegExp(LIBRARY_INSTALL_VERSION_PATTERN);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function incomplete(message: string): never { throw new AiBridgeError('INCOMPLETE_PROFILE', message); }
function canceled(signal: AbortSignal): void {
    if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Profile package-index verification was canceled.'); }
}
function identity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}
function stable(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return identity(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function usedPlatforms(output: string): { id: string; version: string }[] {
    if (Buffer.byteLength(output) > MAX_PROFILE_COMPILE_OUTPUT_BYTES) { return incomplete('Compiler output is too large for package-index verification.'); }
    let raw: unknown;
    try { raw = JSON.parse(output); } catch { return incomplete('Compiler output is not complete JSON for package-index verification.'); }
    if (!record(raw) || raw.success !== true || !record(raw.builder_result)) { return incomplete('Package-index verification requires a successful compiler result.'); }
    const used = new Map<string, string>();
    for (const platform of [raw.builder_result.board_platform, raw.builder_result.build_platform]) {
        if (!record(platform) || typeof platform.id !== 'string' || platform.id.length > 256 || !ID.test(platform.id)
            || typeof platform.version !== 'string' || platform.version.length > 64 || !VERSION.test(platform.version)) {
            return incomplete('Compiler platform identity is incomplete for package-index verification.');
        }
        if (used.has(platform.id) && used.get(platform.id) !== platform.version) { return incomplete('Compiler platform versions conflict.'); }
        if (!platform.id.startsWith('arduino:')) { used.set(platform.id, platform.version); }
    }
    return [...used].map(([id, version]) => ({ id, version }));
}

function configuredIndex(value: unknown): { url: string; basename: string } {
    if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) { return incomplete('A configured package-index URL is invalid.'); }
    let url: URL;
    try { url = new URL(value); } catch { return incomplete('A configured package-index URL is invalid.'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
        return incomplete('Configured package indexes must use HTTP(S) without embedded credentials.');
    }
    if ([...url.searchParams.keys()].some(key => /password|passwd|token|secret|api[_-]?key|auth|signature|credential/i.test(key))) {
        return incomplete('A credential-bearing package-index URL cannot be saved in a build profile.');
    }
    let basename: string;
    try { basename = decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf('/') + 1)); }
    catch { return incomplete('A configured package-index filename is invalid.'); }
    if (!basename || basename.length > 255 || basename === '.' || basename === '..'
        || /[\x00-\x1f\x7f/\\<>:"|?*]/.test(basename) || /[. ]$/.test(basename)) {
        return incomplete('A configured package-index filename cannot be resolved safely.');
    }
    url.hash = '';
    return { url: url.toString(), basename };
}

async function ordinaryRoot(dataDir: string, signal: AbortSignal): Promise<fs.BigIntStats> {
    canceled(signal);
    const stat = await fs.promises.lstat(dataDir, { bigint: true });
    const canonical = await fs.promises.realpath(dataDir);
    canceled(signal);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(dataDir, canonical) !== '') {
        return incomplete('The Arduino data directory must be an ordinary directory without symbolic links.');
    }
    return stat;
}

async function readIndex(file: string, signal: AbortSignal): Promise<unknown | undefined> {
    canceled(signal);
    let before: fs.BigIntStats;
    try { before = await fs.promises.lstat(file, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; } throw error; }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAX_INDEX_BYTES)
        || path.relative(file, await fs.promises.realpath(file)) !== '') {
        return incomplete('A cached package index must be an ordinary file without links, no larger than 16 MiB.');
    }
    canceled(signal);
    const handle = await fs.promises.open(file, 'r');
    try {
        const opened = await handle.stat({ bigint: true });
        if (!stable(before, opened) || !opened.isFile() || opened.nlink !== 1n) { return incomplete('A cached package index changed while being opened.'); }
        const buffer = Buffer.alloc(Number(opened.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            canceled(signal);
            const { bytesRead } = await handle.read(buffer, length, Math.min(buffer.length - length, 64 * 1024), length);
            if (!bytesRead) { break; }
            length += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        const current = await fs.promises.lstat(file, { bigint: true });
        canceled(signal);
        if (!stable(opened, after) || !stable(opened, current) || current.isSymbolicLink() || current.nlink !== 1n || BigInt(length) !== opened.size) {
            return incomplete('A cached package index changed while being read.');
        }
        const bytes = buffer.subarray(0, length);
        const text = bytes.toString('utf8');
        if (!Buffer.from(text).equals(bytes)) { return incomplete('A cached package index is not valid UTF-8.'); }
        try { return JSON.parse(text); } catch { return incomplete('A cached package index is not valid JSON.'); }
    } finally { await handle.close(); }
}

function matches(index: unknown, used: { id: string; version: string }[], signal: AbortSignal): Set<string> {
    if (!record(index) || !Array.isArray(index.packages) || index.packages.length > MAX_ENTRIES) {
        return incomplete('A cached package index has an invalid packages list.');
    }
    const matching = new Set<string>();
    let entries = index.packages.length;
    for (const item of index.packages) {
        canceled(signal);
        if (!record(item) || typeof item.name !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(item.name)
            || (item.platforms !== undefined && !Array.isArray(item.platforms))) {
            return incomplete('A cached package index contains malformed or excessive platform entries.');
        }
        const platforms = item.platforms ?? [];
        if (!Array.isArray(platforms) || (entries += platforms.length) > MAX_ENTRIES) { return incomplete('A cached package index contains too many platform entries.'); }
        for (const platform of platforms) {
            if (!record(platform) || typeof platform.architecture !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(platform.architecture)
                || typeof platform.version !== 'string' || platform.version.length > 64) {
                return incomplete('A cached package index contains malformed platform identity metadata.');
            }
            const id = `${item.name}:${platform.architecture}`;
            if (used.some(target => target.id === id && target.version === platform.version)) {
                if (matching.has(id)) { return incomplete('A cached package index repeats the resolved platform identity/version.'); }
                matching.add(id);
            }
        }
    }
    return matching;
}

/** Corroborate configured URLs with bounded local cache metadata; never download or derive URLs from archives. */
export async function findProfilePlatformIndexes(output: string, cliConfig: unknown, signal: AbortSignal): Promise<VerifiedProfilePlatformIndex[]> {
    canceled(signal);
    const used = usedPlatforms(output);
    if (!used.length) { return []; }
    const config = record(cliConfig) && record(cliConfig.config) ? cliConfig.config : cliConfig;
    if (!record(config) || !record(config.directories) || typeof config.directories.data !== 'string'
        || !path.isAbsolute(config.directories.data) || config.directories.data.length > 4096 || /[\x00-\x1f\x7f]/.test(config.directories.data)) {
        return incomplete('Arduino CLI did not provide a valid data directory for package-index verification.');
    }
    const rawUrls = record(config.board_manager) ? config.board_manager.additional_urls : undefined;
    if (rawUrls === undefined) { return []; }
    if (!Array.isArray(rawUrls) || rawUrls.length > MAX_URLS) { return incomplete('Configured package-index URLs must be a list of at most 32 URLs.'); }
    const byFile = new Map<string, { url: string; basename: string }>();
    for (const raw of rawUrls) {
        const candidate = configuredIndex(raw);
        const key = candidate.basename.toLowerCase();
        const previous = byFile.get(key);
        if (previous && previous.url !== candidate.url) { return incomplete('Configured package-index URLs share a cache filename, so their origin is ambiguous.'); }
        byFile.set(key, candidate);
    }
    if (!byFile.size) { return []; }
    const dataDir = path.resolve(config.directories.data);
    const evidence = new Map<string, VerifiedProfilePlatformIndex>();
    try {
        const root = await ordinaryRoot(dataDir, signal);
        for (const candidate of byFile.values()) {
            canceled(signal);
            const file = path.join(dataDir, candidate.basename);
            if (path.dirname(file) !== dataDir) { return incomplete('A cached package-index path escaped the Arduino data directory.'); }
            const index = await readIndex(file, signal);
            if (index === undefined) { continue; }
            for (const id of matches(index, used, signal)) {
                if (evidence.has(id)) { return incomplete('More than one configured package index contains the resolved platform version.'); }
                evidence.set(id, { id, version: used.find(target => target.id === id)!.version, indexUrl: candidate.url });
            }
        }
        if (!identity(root, await ordinaryRoot(dataDir, signal))) { return incomplete('The Arduino data directory changed during package-index verification.'); }
        canceled(signal);
        return [...evidence.values()];
    } catch (error) {
        canceled(signal);
        if (error instanceof AiBridgeError) { throw error; }
        throw new AiBridgeError('INCOMPLETE_PROFILE', 'Cached package-index evidence could not be read safely. No profile was saved.');
    }
}
