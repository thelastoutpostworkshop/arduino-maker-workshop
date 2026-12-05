import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { AiBridgeError, type ProjectInspection } from './contracts';
import { isAiSourceFile } from './projectInspection';

const MAX_PATH_BYTES = 4096;
const MAX_MARKER_BYTES = 128 * 1024;
// Leave room for the existing ESP32 decoder record in its 64 KiB marker budget.
const MAX_RECORD_BYTES = 32 * 1024;
const MAX_ARTIFACTS = 64;
const MAX_BUILD_ENTRIES = 4096;
const MAX_ARTIFACT_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_ARTIFACT_BYTES = 256 * 1024 * 1024;
const MAX_SOURCE_ENTRIES = 20000;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const MARKER_NAME = 'compile_result.json';
const IMAGE_EXTENSIONS = new Set(['.bin', '.hex', '.uf2']);
const ARTIFACT_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, '.eep', '.elf']);
const SUPPORT_METADATA = new Set(['build.options.json', 'partitions.csv']);
const EXCLUDED_DIRECTORIES = new Set(['.git', '.vscode', 'node_modules']);
const SHA256 = /^[a-f0-9]{64}$/;

interface FileStamp {
    identity: string;
    sizeBytes: number;
    mtimeNs: string;
    ctimeNs: string;
}

interface BuildScope {
    sketchPath: string;
    buildPath: string;
    sketchIdentity: string;
    buildIdentity: string;
}

export interface UploadToolchain {
    executable: string;
    cliVersion: string | null;
}

export interface UploadArtifact extends FileStamp {
    name: string;
    sha256: string;
}

export interface UploadBuildRecord extends BuildScope {
    schemaVersion: 1;
    buildFingerprint: string;
    sourceHash: string;
    fqbn: string;
    profile?: string;
    toolchain: UploadToolchain;
    artifacts: UploadArtifact[];
}

export interface MatchingUploadBuild {
    record: UploadBuildRecord;
    buildId: string;
    markerHash: string;
    compiledAt: string;
}

function canceled(signal?: AbortSignal): void {
    if (signal?.aborted) { throw new AiBridgeError('CANCELED', 'Firmware build verification was canceled.'); }
}

function within(root: string, candidate: string): boolean {
    const relative = path.relative(root, candidate);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function samePath(left: string, right: string): boolean { return path.relative(left, right) === ''; }

function validPath(value: unknown): value is string {
    return typeof value === 'string' && path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value)
        && Buffer.byteLength(value, 'utf8') <= MAX_PATH_BYTES;
}

function boundedText(value: unknown, bytes: number): value is string {
    return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= bytes
        && !/[\x00-\x1f\x7f]/.test(value);
}

function identity(stat: fs.BigIntStats): string { return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`; }

function stamp(stat: fs.BigIntStats): FileStamp {
    return { identity: identity(stat), sizeBytes: Number(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) };
}

function sameStamp(left: FileStamp, right: FileStamp): boolean {
    return left.identity === right.identity && left.sizeBytes === right.sizeBytes
        && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function ordinaryDirectory(directory: string): Promise<fs.BigIntStats> {
    if (!validPath(directory)) { throw new Error('Invalid directory.'); }
    const before = await fs.promises.lstat(directory, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink() || !samePath(directory, await fs.promises.realpath(directory))) {
        throw new Error('Directory is linked or changed scope.');
    }
    const after = await fs.promises.lstat(directory, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink() || !sameStamp(stamp(before), stamp(after))) { throw new Error('Directory changed.'); }
    return after;
}

async function ordinaryFile(filePath: string): Promise<fs.BigIntStats> {
    if (!validPath(filePath)) { throw new Error('Invalid file path.'); }
    const stat = await fs.promises.lstat(filePath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || !samePath(filePath, await fs.promises.realpath(filePath))) {
        throw new Error('File is linked or changed scope.');
    }
    return stat;
}

async function inspectScope(target: ProjectInspection): Promise<BuildScope> {
    if (!validPath(target.sketchPath) || !validPath(target.buildPath)
        || !within(target.sketchPath, target.buildPath) || samePath(target.sketchPath, target.buildPath)) {
        throw new AiBridgeError('INVALID_BUILD_PATH', 'The firmware build output must be inside the selected sketch.');
    }
    const sketch = await ordinaryDirectory(target.sketchPath);
    const build = await ordinaryDirectory(target.buildPath);
    let current = target.buildPath;
    while (!samePath(current, target.sketchPath)) {
        current = path.dirname(current);
        await ordinaryDirectory(current);
    }
    if (identity(sketch) !== identity(await ordinaryDirectory(target.sketchPath))) { throw new Error('Sketch changed.'); }
    return { sketchPath: target.sketchPath, buildPath: target.buildPath,
        sketchIdentity: identity(sketch), buildIdentity: identity(build) };
}

function sameScope(before: BuildScope, after: BuildScope): boolean {
    return samePath(before.sketchPath, after.sketchPath) && samePath(before.buildPath, after.buildPath)
        && before.sketchIdentity === after.sketchIdentity && before.buildIdentity === after.buildIdentity;
}

/** Keep memory fixed and verify the opened handle and path after reading. */
async function hashFile(filePath: string, maxBytes: number, signal?: AbortSignal): Promise<UploadArtifact> {
    canceled(signal);
    const before = await ordinaryFile(filePath);
    if (before.size < 0n || before.size > BigInt(maxBytes)) { throw new Error('File exceeds the verification size limit.'); }
    const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || !sameStamp(stamp(before), stamp(opened))) { throw new Error('File changed while opening.'); }
        const buffer = Buffer.alloc(64 * 1024);
        const hash = createHash('sha256');
        let offset = 0;
        while (offset < Number(opened.size)) {
            canceled(signal);
            const read = await handle.read(buffer, 0, Math.min(buffer.length, Number(opened.size) - offset), offset);
            if (!read.bytesRead) { throw new Error('File ended unexpectedly.'); }
            hash.update(buffer.subarray(0, read.bytesRead));
            offset += read.bytesRead;
        }
        if (!sameStamp(stamp(before), stamp(await handle.stat({ bigint: true })))
            || !sameStamp(stamp(before), stamp(await ordinaryFile(filePath)))) { throw new Error('File changed while reading.'); }
        canceled(signal);
        return { ...stamp(before), name: path.basename(filePath), sha256: hash.digest('hex') };
    } finally { await handle.close(); }
}

function artifactName(name: string): boolean {
    return ARTIFACT_EXTENSIONS.has(path.extname(name).toLowerCase()) || SUPPORT_METADATA.has(name.toLowerCase());
}

function esp32FlashReference(target: ProjectInspection, name: string): boolean {
    return target.fqbn?.startsWith('esp32:esp32:') === true && name.endsWith('_flashed.bin')
        && name !== `${target.sketchName}.bin`;
}

async function artifactNames(target: ProjectInspection, signal?: AbortSignal): Promise<string[]> {
    const names: string[] = [];
    const directory = await fs.promises.opendir(target.buildPath);
    try {
        let entry: fs.Dirent | null;
        let visited = 0;
        while ((entry = await directory.read()) !== null) {
            canceled(signal);
            if (++visited > MAX_BUILD_ENTRIES) { throw new Error('Build output exceeds the directory entry limit.'); }
            if (!artifactName(entry.name)) { continue; }
            names.push(entry.name);
        }
    } finally { await directory.close(); }
    // ESP32's flasher saves these upload-time reference copies for fast reflashing.
    // A reference is not submitted firmware, but its corresponding real .bin must
    // remain in the manifest. Do not ignore orphan references or arbitrary binaries.
    const candidates = new Set(names);
    const references = new Set<string>();
    let referenceBytes = 0;
    for (const name of [...names].sort((left, right) => left.length - right.length)) {
        if (!esp32FlashReference(target, name)) { continue; }
        const original = `${name.slice(0, -'_flashed.bin'.length)}.bin`;
        if (!candidates.has(original) || references.has(original)) { continue; }
        canceled(signal);
        const metadata = await ordinaryFile(path.join(target.buildPath, name));
        referenceBytes += Number(metadata.size);
        if (metadata.size < 0n || metadata.size > BigInt(MAX_ARTIFACT_BYTES) || referenceBytes > MAX_TOTAL_ARTIFACT_BYTES) {
            throw new Error('Flash reference exceeds the verification size limit.');
        }
        references.add(name);
    }
    const artifacts = names.filter(name => !references.has(name));
    if (artifacts.length > MAX_ARTIFACTS) { throw new Error('Build output exceeds the artifact count limit.'); }
    return artifacts.sort();
}

async function inspectArtifacts(target: ProjectInspection, signal?: AbortSignal): Promise<UploadArtifact[]> {
    const names = await artifactNames(target, signal);
    const artifacts: UploadArtifact[] = [];
    let bytes = 0;
    for (const name of names) {
        const artifact = await hashFile(path.join(target.buildPath, name), Math.min(MAX_ARTIFACT_BYTES, MAX_TOTAL_ARTIFACT_BYTES - bytes), signal);
        bytes += artifact.sizeBytes;
        artifacts.push(artifact);
    }
    if (!artifacts.some(file => file.name.toLowerCase().startsWith(`${target.sketchName.toLowerCase()}.`)
        && !esp32FlashReference(target, file.name)
        && IMAGE_EXTENSIONS.has(path.extname(file.name).toLowerCase()) && file.sizeBytes > 0)) {
        throw new Error('No supported sketch firmware image is available.');
    }
    await verifyArtifactStamps(target, artifacts, signal);
    return artifacts;
}

async function verifyArtifactStamps(target: ProjectInspection, artifacts: UploadArtifact[], signal?: AbortSignal): Promise<void> {
    if (JSON.stringify(artifacts.map(file => file.name)) !== JSON.stringify(await artifactNames(target, signal))) { throw new Error('Artifact set changed.'); }
    for (const artifact of artifacts) {
        canceled(signal);
        if (!sameStamp(artifact, stamp(await ordinaryFile(path.join(target.buildPath, artifact.name))))) { throw new Error('Artifact changed.'); }
    }
}

/** Hash source content as well as the inspection fingerprint, including same-size edits with restored mtime. */
async function sourceHash(target: ProjectInspection, signal?: AbortSignal): Promise<string> {
    const buildRoot = target.resolvedProfile ? path.dirname(target.buildPath) : target.buildPath;
    const pending = [target.sketchPath];
    const directories: { path: string; stamp: FileStamp }[] = [];
    const files: { path: string; artifact: UploadArtifact }[] = [];
    let visited = 0;
    let bytes = 0;
    while (pending.length) {
        canceled(signal);
        const directoryPath = pending.pop()!;
        const directoryStamp = stamp(await ordinaryDirectory(directoryPath));
        directories.push({ path: directoryPath, stamp: directoryStamp });
        const directory = await fs.promises.opendir(directoryPath);
        try {
            let entry: fs.Dirent | null;
            while ((entry = await directory.read()) !== null) {
                canceled(signal);
                if (++visited > MAX_SOURCE_ENTRIES) { throw new Error('Source tree exceeds its verification entry limit.'); }
                const filePath = path.join(directoryPath, entry.name);
                if (EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase()) || within(buildRoot, filePath)) { continue; }
                const metadata = await fs.promises.lstat(filePath, { bigint: true });
                if (metadata.isSymbolicLink()) { throw new Error('Source links cannot be verified.'); }
                if (metadata.isDirectory()) { pending.push(filePath); }
                else if (metadata.isFile() && (isAiSourceFile(entry.name)
                    || (samePath(directoryPath, target.sketchPath) && entry.name.toLowerCase() === 'partitions.csv'))) {
                    const artifact = await hashFile(filePath, MAX_SOURCE_BYTES - bytes, signal);
                    bytes += artifact.sizeBytes;
                    files.push({ path: filePath, artifact });
                }
            }
        } finally { await directory.close(); }
    }
    for (const directory of directories) {
        if (!sameStamp(directory.stamp, stamp(await ordinaryDirectory(directory.path)))) { throw new Error('Source directory changed.'); }
    }
    files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    const hash = createHash('sha256');
    for (const file of files) {
        canceled(signal);
        if (!sameStamp(file.artifact, stamp(await ordinaryFile(file.path)))) { throw new Error('Source file changed.'); }
        hash.update(JSON.stringify([path.relative(target.sketchPath, file.path).split(path.sep).join('/'), file.artifact.sizeBytes, file.artifact.sha256]));
    }
    return hash.digest('hex');
}

function validToolchain(value: unknown): value is UploadToolchain {
    return isRecord(value) && boundedText(value.executable, MAX_PATH_BYTES)
        && (value.cliVersion === null || boundedText(value.cliVersion, 256));
}

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

/** Capture before compilation so content-only edits during a build cannot be attributed to its firmware. */
export async function snapshotUploadSourceHash(target: ProjectInspection, signal?: AbortSignal): Promise<string | undefined> {
    canceled(signal);
    try {
        if (!validPath(target.sketchPath) || !validPath(target.buildPath) || !within(target.sketchPath, target.buildPath)
            || samePath(target.sketchPath, target.buildPath)) { return undefined; }
        return await sourceHash(target, signal);
    } catch {
        canceled(signal);
        return undefined;
    }
}

/** Invoke only after a successful, current assistant compilation. Missing provenance must not fail compilation. */
export async function createUploadBuildRecord(target: ProjectInspection, toolchain: UploadToolchain, signal?: AbortSignal, expectedSourceHash?: string): Promise<UploadBuildRecord | undefined> {
    canceled(signal);
    try {
        if (!target.canCompile || !boundedText(target.fqbn, 4096) || !SHA256.test(target.buildFingerprint)
            || !boundedText(target.sketchName, 256) || path.basename(target.sketchName) !== target.sketchName || !validToolchain(toolchain)) { return undefined; }
        const scope = await inspectScope(target);
        const artifacts = await inspectArtifacts(target, signal);
        const sources = await sourceHash(target, signal);
        await verifyArtifactStamps(target, artifacts, signal);
        if ((expectedSourceHash !== undefined && expectedSourceHash !== sources) || !sameScope(scope, await inspectScope(target))) { return undefined; }
        canceled(signal);
        const record: UploadBuildRecord = { schemaVersion: 1, ...scope, buildFingerprint: target.buildFingerprint, sourceHash: sources, fqbn: target.fqbn,
            ...(target.resolvedProfile ? { profile: target.resolvedProfile } : {}),
            toolchain: { executable: toolchain.executable, cliVersion: toolchain.cliVersion }, artifacts };
        return Buffer.byteLength(JSON.stringify(record), 'utf8') <= MAX_RECORD_BYTES ? record : undefined;
    } catch {
        canceled(signal);
        return undefined;
    }
}

function readRecord(value: unknown): UploadBuildRecord | undefined {
    if (!isRecord(value) || Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_RECORD_BYTES
        || value.schemaVersion !== 1 || !validPath(value.sketchPath) || !validPath(value.buildPath)
        || !boundedText(value.sketchIdentity, 128) || !boundedText(value.buildIdentity, 128)
        || typeof value.buildFingerprint !== 'string' || !SHA256.test(value.buildFingerprint)
        || typeof value.sourceHash !== 'string' || !SHA256.test(value.sourceHash) || !boundedText(value.fqbn, 4096)
        || (value.profile !== undefined && (typeof value.profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value.profile)))
        || !validToolchain(value.toolchain) || !Array.isArray(value.artifacts) || !value.artifacts.length || value.artifacts.length > MAX_ARTIFACTS) { return undefined; }
    const artifacts: UploadArtifact[] = [];
    let bytes = 0;
    for (const artifact of value.artifacts) {
        if (!isRecord(artifact) || !boundedText(artifact.name, 256) || path.basename(artifact.name) !== artifact.name
            || artifact.name.includes('/') || artifact.name.includes('\\') || !artifactName(artifact.name)
            || !boundedText(artifact.identity, 128) || typeof artifact.mtimeNs !== 'string' || !/^-?[0-9]{1,30}$/.test(artifact.mtimeNs)
            || typeof artifact.ctimeNs !== 'string' || !/^-?[0-9]{1,30}$/.test(artifact.ctimeNs)
            || typeof artifact.sha256 !== 'string' || !SHA256.test(artifact.sha256)
            || typeof artifact.sizeBytes !== 'number' || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0 || artifact.sizeBytes > MAX_ARTIFACT_BYTES) { return undefined; }
        bytes += artifact.sizeBytes;
        if (bytes > MAX_TOTAL_ARTIFACT_BYTES || artifacts.some(file => file.name === artifact.name)) { return undefined; }
        artifacts.push({ name: artifact.name, identity: artifact.identity, sizeBytes: artifact.sizeBytes,
            mtimeNs: artifact.mtimeNs, ctimeNs: artifact.ctimeNs, sha256: artifact.sha256 });
    }
    return { schemaVersion: 1, sketchPath: value.sketchPath, buildPath: value.buildPath,
        sketchIdentity: value.sketchIdentity, buildIdentity: value.buildIdentity,
        buildFingerprint: value.buildFingerprint, sourceHash: value.sourceHash, fqbn: value.fqbn,
        ...(value.profile === undefined ? {} : { profile: value.profile }),
        toolchain: { executable: value.toolchain.executable, cliVersion: value.toolchain.cliVersion }, artifacts };
}

async function readMarker(filePath: string, signal: AbortSignal): Promise<Buffer> {
    canceled(signal);
    const before = await ordinaryFile(filePath);
    if (before.size <= 0n || before.size > BigInt(MAX_MARKER_BYTES)) { throw new Error('Build marker exceeds its size limit.'); }
    const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        if (!sameStamp(stamp(before), stamp(await handle.stat({ bigint: true })))) { throw new Error('Build marker changed.'); }
        const data = Buffer.alloc(Number(before.size));
        let offset = 0;
        while (offset < data.length) {
            canceled(signal);
            const read = await handle.read(data, offset, data.length - offset, offset);
            if (!read.bytesRead) { throw new Error('Build marker ended unexpectedly.'); }
            offset += read.bytesRead;
        }
        if (!sameStamp(stamp(before), stamp(await handle.stat({ bigint: true })))
            || !sameStamp(stamp(before), stamp(await ordinaryFile(filePath)))) { throw new Error('Build marker changed.'); }
        return data;
    } finally { await handle.close(); }
}

/** Verify a manifest and every recorded byte without substituting another sketch/profile build. */
export async function requireMatchingUploadBuild(target: ProjectInspection, toolchain: UploadToolchain, signal: AbortSignal): Promise<MatchingUploadBuild> {
    canceled(signal);
    let raw: Buffer;
    let marker: unknown;
    let scope: BuildScope;
    try {
        scope = await inspectScope(target);
        raw = await readMarker(path.join(target.buildPath, MARKER_NAME), signal);
        marker = JSON.parse(raw.toString('utf8'));
    } catch (error) {
        canceled(signal);
        if (error instanceof AiBridgeError) { throw error; }
        throw new AiBridgeError('BUILD_REQUIRED', 'Compile this sketch and profile through the assistant first; its successful firmware build record is unavailable.');
    }
    const record = isRecord(marker) && marker.result === true ? readRecord(marker.upload) : undefined;
    const compiledAt = isRecord(marker) && typeof marker.completedAt === 'string' ? marker.completedAt : '';
    if (!record || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(compiledAt)
        || !Number.isFinite(Date.parse(compiledAt)) || new Date(compiledAt).toISOString() !== compiledAt) {
        throw new AiBridgeError('BUILD_REQUIRED', 'A successful current AI compilation with a supported .bin, .hex, or .uf2 firmware image is required before upload.');
    }
    if (record.buildFingerprint !== target.buildFingerprint || record.fqbn !== target.fqbn || record.profile !== target.resolvedProfile
        || !sameScope(record, scope) || record.toolchain.executable !== toolchain.executable || record.toolchain.cliVersion !== toolchain.cliVersion) {
        throw new AiBridgeError('STALE_BUILD', 'The firmware build does not match the current sketch, profile, or Arduino CLI. Compile the selected target through the assistant again.');
    }
    try {
        const artifacts = await inspectArtifacts(target, signal);
        const sources = await sourceHash(target, signal);
        await verifyArtifactStamps(target, artifacts, signal);
        const sameArtifacts = artifacts.length === record.artifacts.length && artifacts.every((file, index) => {
            const saved = record.artifacts[index];
            return saved.name === file.name && saved.sha256 === file.sha256 && sameStamp(saved, file);
        });
        if (!sameArtifacts || sources !== record.sourceHash || !sameScope(scope, await inspectScope(target))
            || !(await readMarker(path.join(target.buildPath, MARKER_NAME), signal)).equals(raw)) { throw new Error('Build changed.'); }
    } catch {
        canceled(signal);
        throw new AiBridgeError('STALE_BUILD', 'The firmware artifacts, source files, or build record changed after compilation. Compile the selected target through the assistant again.');
    }
    canceled(signal);
    return { record, buildId: createHash('sha256').update(JSON.stringify(record)).digest('hex'),
        markerHash: createHash('sha256').update(raw).digest('hex'), compiledAt };
}
