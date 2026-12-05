import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isMap, isScalar, parseDocument } from 'yaml';
import { AiBridgeError, type ProjectInspection } from './contracts';
import { validateSelectBuildProfile } from './toolInputs';

const MAX_CONFIGURATION_BYTES = 1024 * 1024;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
interface FileSnapshot { bytes: Buffer; stat?: fs.BigIntStats; }

export interface ProfileSelectionChange {
    configurationPath: string;
    profilePath: string;
    profileName: string;
    previousProfile?: string;
    changed: boolean;
}

function identity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}
function stable(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return identity(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}
function changed(): never { throw new AiBridgeError('PROFILE_SELECTION_CHANGED', 'The sketch configuration changed before the profile selection could be saved. Request fresh context and try again.'); }

function ordinaryDirectory(directory: string, allowMissing = false): fs.BigIntStats | undefined {
    let stat: fs.BigIntStats;
    try { stat = fs.lstatSync(directory, { bigint: true }); }
    catch (error) { if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; } throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(directory, fs.realpathSync.native(directory)) !== '') {
        throw new AiBridgeError('UNSAFE_PROFILE_PATH', 'Profile selection requires ordinary sketch and .vscode directories without links.');
    }
    return stat;
}

function readOrdinary(file: string): FileSnapshot {
    let before: fs.BigIntStats;
    try { before = fs.lstatSync(file, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return { bytes: Buffer.alloc(0) }; } throw error; }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAX_CONFIGURATION_BYTES)
        || path.relative(file, fs.realpathSync.native(file)) !== '') {
        throw new AiBridgeError('UNSAFE_PROFILE_PATH', 'Profile configuration must be an ordinary file without links, no larger than 1 MiB.');
    }
    const fd = fs.openSync(file, 'r');
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!stable(before, opened) || opened.nlink !== 1n) { return changed(); }
        const buffer = Buffer.alloc(Number(opened.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
            if (!count) { break; }
            length += count;
        }
        const after = fs.fstatSync(fd, { bigint: true });
        const current = fs.lstatSync(file, { bigint: true });
        if (!stable(opened, after) || !stable(opened, current) || current.isSymbolicLink() || current.nlink !== 1n || BigInt(length) !== opened.size) { return changed(); }
        const bytes = buffer.subarray(0, length);
        if (!Buffer.from(bytes.toString('utf8')).equals(bytes)) { throw new AiBridgeError('INVALID_CONFIGURATION', 'Profile configuration must contain valid UTF-8 text.'); }
        return { bytes, stat: opened };
    } finally { fs.closeSync(fd); }
}

function verifyFile(file: string, expected: FileSnapshot): void {
    const current = readOrdinary(file);
    if (Boolean(expected.stat) !== Boolean(current.stat) || (expected.stat && current.stat && !stable(expected.stat, current.stat)) || !current.bytes.equals(expected.bytes)) { changed(); }
}

function configurationChange(original: FileSnapshot, profile: string): { text: string; previousProfile?: string; changed: boolean } {
    if (!original.stat) { return { text: JSON.stringify({ compile_profile: profile }, null, 2) + '\n', changed: true }; }
    const text = original.bytes.toString('utf8');
    let data: unknown;
    try { data = JSON.parse(text); } catch { throw new AiBridgeError('INVALID_CONFIGURATION', 'arduino.json must contain valid JSON before selecting a profile.'); }
    if (!record(data) || (data.compile_profile !== undefined && typeof data.compile_profile !== 'string')) {
        throw new AiBridgeError('INVALID_CONFIGURATION', 'arduino.json must be an object with a string compile_profile when present.');
    }
    // JSON.parse checks JSON syntax; this AST supplies value ranges and rejects duplicate keys.
    const document = parseDocument(text, { uniqueKeys: true, strict: true });
    if (document.errors.length || document.warnings.length || !isMap(document.contents)) {
        throw new AiBridgeError('INVALID_CONFIGURATION', 'arduino.json must contain unique JSON object keys.');
    }
    const previousProfile = typeof data.compile_profile === 'string' ? data.compile_profile : undefined;
    if (previousProfile === profile) { return { text, previousProfile, changed: false }; }
    const value = document.get('compile_profile', true);
    let updated: string;
    if (isScalar(value) && value.range) {
        updated = text.slice(0, value.range[0]) + JSON.stringify(profile) + text.slice(value.range[1]);
    } else {
        const offset = document.contents.range![0] + 1;
        const multiline = /\r?\n/.test(text);
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? '  ';
        const entry = `${multiline ? eol + indent : ''}"compile_profile": ${JSON.stringify(profile)}${document.contents.items.length ? ',' : ''}`;
        updated = text.slice(0, offset) + entry + text.slice(offset);
    }
    if (!isDeepStrictEqual(JSON.parse(updated), { ...data, compile_profile: profile })) {
        throw new AiBridgeError('INVALID_CONFIGURATION_EDIT', 'The profile cannot be selected without changing unrelated configuration values.');
    }
    return { text: updated, ...(previousProfile !== undefined ? { previousProfile } : {}), changed: true };
}

/** Select one existing active profile without changing sketch.yaml or unrelated Arduino settings. */
export function selectBuildProfile(target: ProjectInspection, profile: string, assertCurrent: () => void): ProfileSelectionChange {
    validateSelectBuildProfile(profile);
    if (target.resolvedProfile !== profile) { throw new AiBridgeError('PROFILE_NOT_FOUND', 'The requested profile was not resolved from the active sketch.yaml.'); }
    if (typeof target.sketchPath !== 'string' || !path.isAbsolute(target.sketchPath) || /[\x00-\x1f\x7f]/.test(target.sketchPath)) {
        throw new AiBridgeError('UNSAFE_PROFILE_PATH', 'Profile selection requires an absolute sketch directory.');
    }
    const root = path.resolve(target.sketchPath);
    const directory = path.join(root, '.vscode');
    const configurationPath = path.join(directory, 'arduino.json');
    const profilePath = path.join(root, 'sketch.yaml');
    if (typeof target.configurationPath !== 'string' || path.relative(configurationPath, target.configurationPath) !== ''
        || !target.profilePath || path.relative(profilePath, target.profilePath) !== '') {
        throw new AiBridgeError('UNSAFE_PROFILE_PATH', 'Profile selection is limited to this sketch\'s sketch.yaml and .vscode/arduino.json.');
    }
    assertCurrent();
    let createdDirectory: fs.BigIntStats | undefined;
    let temporary: string | undefined;
    let owned: fs.BigIntStats | undefined;
    let published = false;
    try {
        const rootStat = ordinaryDirectory(root)!;
        let directoryStat = ordinaryDirectory(directory, true);
        const yaml = readOrdinary(profilePath);
        if (!yaml.stat) { throw new AiBridgeError('PROFILE_NOT_FOUND', 'The active sketch.yaml no longer exists. Enable the intended profiles before selecting one.'); }
        const yamlDocument = parseDocument(yaml.bytes.toString('utf8'), { uniqueKeys: true, strict: true });
        if (yamlDocument.errors.length || yamlDocument.warnings.length) { throw new AiBridgeError('INVALID_PROFILE_YAML', 'sketch.yaml is invalid or contains duplicate keys.'); }
        const data: unknown = yamlDocument.toJS({ maxAliasCount: 50 });
        if (!record(data) || !record(data.profiles) || !Object.hasOwn(data.profiles, profile) || !record(data.profiles[profile])) {
            throw new AiBridgeError('PROFILE_NOT_FOUND', 'The requested profile does not exist in the active sketch.yaml.');
        }
        const configuration = readOrdinary(configurationPath);
        const change = configurationChange(configuration, profile);
        const result: ProfileSelectionChange = { configurationPath, profilePath, profileName: profile,
            ...(change.previousProfile !== undefined ? { previousProfile: change.previousProfile } : {}), changed: change.changed };
        const verify = () => {
            if (!identity(rootStat, ordinaryDirectory(root)!)) { changed(); }
            const currentDirectory = ordinaryDirectory(directory, true);
            if (Boolean(directoryStat) !== Boolean(currentDirectory) || (directoryStat && currentDirectory && !identity(directoryStat, currentDirectory))) { changed(); }
            verifyFile(profilePath, yaml);
            verifyFile(configurationPath, configuration);
        };
        if (!change.changed) { assertCurrent(); verify(); return result; }
        const bytes = Buffer.from(change.text, 'utf8');
        if (bytes.length > MAX_CONFIGURATION_BYTES) { throw new AiBridgeError('CONFIGURATION_TOO_LARGE', 'The updated arduino.json would exceed 1 MiB.'); }
        if (!directoryStat) {
            // Create only this single directory, never a recursive path inferred from user input.
            fs.mkdirSync(directory);
            createdDirectory = directoryStat = ordinaryDirectory(directory)!;
        }
        temporary = path.join(directory, `.arduino.json.ai-selection-${randomUUID()}.tmp`);
        const mode = configuration.stat ? Number(configuration.stat.mode & 0o777n) : 0o600;
        const fd = fs.openSync(temporary, 'wx', mode);
        try {
            owned = fs.fstatSync(fd, { bigint: true });
            fs.writeFileSync(fd, bytes);
            fs.fchmodSync(fd, mode);
            fs.fsyncSync(fd);
            owned = fs.fstatSync(fd, { bigint: true });
        } finally { fs.closeSync(fd); }
        // No await separates the final guard/snapshot checks from publication.
        assertCurrent();
        verify();
        const staged = readOrdinary(temporary);
        if (!staged.stat || !stable(owned, staged.stat) || !staged.bytes.equals(bytes)) { changed(); }
        if (configuration.stat) { fs.renameSync(temporary, configurationPath); }
        else { fs.linkSync(temporary, configurationPath); }
        published = true;
        return result;
    } catch (error) {
        if (error instanceof AiBridgeError) { throw error; }
        throw new AiBridgeError('PROFILE_SELECTION_FAILED', 'The requested profile could not be selected safely. The operation will not be retried automatically.');
    } finally {
        if (temporary && owned) {
            try {
                const current = fs.lstatSync(temporary, { bigint: true });
                if (identity(owned, current) && current.isFile() && !current.isSymbolicLink()) { fs.unlinkSync(temporary); }
            } catch { /* Never remove a replacement temporary or turn a committed selection into a failure. */ }
        }
        if (createdDirectory && !published) {
            try {
                const current = ordinaryDirectory(directory);
                if (current && identity(createdDirectory, current)) { fs.rmdirSync(directory); }
            } catch { /* Leave a directory that another operation populated or replaced. */ }
        }
    }
}
