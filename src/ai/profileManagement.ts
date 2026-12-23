import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isScalar, parseDocument, stringify, visit, type Document, type YAMLMap } from 'yaml';
import { AiBridgeError, type DeclaredDependencies } from './contracts';
import { inspectDeclaredDependencies } from './profileDependencies';

export const MAX_PROFILE_YAML_BYTES = 256 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RESERVED_NAMES = new Set(['__proto__', 'prototype', 'constructor']);

export interface ProfileMutationPlan {
    readonly profilePath: string;
    readonly profileName: string;
    readonly sourceProfile?: string;
}

export interface SavedProfileMutation {
    profilePath: string;
    profileName: string;
    sourceProfile?: string;
    fqbn: string;
    dependencies: DeclaredDependencies;
    notes: string[];
}

interface ParsedProfileYaml {
    document: Document;
    data: Record<string, unknown>;
    profiles?: YAMLMap;
}

interface Snapshot extends ParsedProfileYaml {
    root: string;
    profilePath: string;
    rootStat: fs.BigIntStats;
    bytes: Buffer;
    text: string;
    stat?: fs.BigIntStats;
    source?: Record<string, unknown>;
}

const snapshots = new WeakMap<ProfileMutationPlan, Snapshot>();
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function validName(value: string, destination = true): void {
    if (typeof value !== 'string' || !NAME.test(value) || RESERVED_NAMES.has(value) || (destination && value === 'default_profile')
        || (destination && process.platform === 'win32' && value.endsWith('.'))) {
        throw new AiBridgeError('INVALID_PROFILE_NAME', 'Profile names must contain 1 to 64 letters, numbers, dots, underscores, or hyphens, begin with a letter or number, and not use a reserved name.');
    }
}

function sameIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function sameFile(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return sameIdentity(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function ordinaryRoot(root: string): fs.BigIntStats {
    const stat = fs.lstatSync(root, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(root, fs.realpathSync.native(root)) !== '') {
        throw new AiBridgeError('UNSAFE_PROFILE_PATH', 'The sketch directory must be an ordinary directory without symbolic links.');
    }
    return stat;
}

function profileFile(profilePath: string): { bytes: Buffer; stat?: fs.BigIntStats } {
    let stat: fs.BigIntStats;
    try { stat = fs.lstatSync(profilePath, { bigint: true }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return { bytes: Buffer.alloc(0) }; }
        throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(MAX_PROFILE_YAML_BYTES)
        || path.relative(profilePath, fs.realpathSync.native(profilePath)) !== '') {
        throw new AiBridgeError('UNSAFE_PROFILE_PATH', 'sketch.yaml must be an ordinary file without links, no larger than 256 KiB.');
    }
    const fd = fs.openSync(profilePath, 'r');
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!sameFile(stat, opened) || opened.nlink !== 1n) { throw new AiBridgeError('PROFILE_CHANGED', 'sketch.yaml changed while being read.'); }
        const buffer = Buffer.alloc(MAX_PROFILE_YAML_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
            if (!count) { break; }
            length += count;
        }
        const bytes = buffer.subarray(0, length);
        const after = fs.fstatSync(fd, { bigint: true });
        const current = fs.lstatSync(profilePath, { bigint: true });
        if (bytes.length > MAX_PROFILE_YAML_BYTES || !sameFile(opened, after) || !sameFile(opened, current)
            || current.isSymbolicLink() || current.nlink !== 1n) {
            throw new AiBridgeError('PROFILE_CHANGED', 'sketch.yaml changed while being read.');
        }
        return { bytes, stat: opened };
    } finally { fs.closeSync(fd); }
}

function assertNoDisabledProfile(root: string): void {
    try { fs.lstatSync(path.join(root, 'sketch.yaml.disabled')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return; } throw error; }
    throw new AiBridgeError('INACTIVE_PROFILES', 'An inactive sketch.yaml.disabled already exists. Enable its profiles in Arduino Home before creating another profile.');
}

function parseYaml(text: string): ParsedProfileYaml {
    const document = parseDocument(text, { keepSourceTokens: true, uniqueKeys: true, strict: true });
    if (document.errors.length || document.warnings.length) {
        throw new AiBridgeError('INVALID_PROFILE_YAML', 'sketch.yaml must contain one valid YAML document with unique keys.');
    }
    let nodes = 0;
    visit(document, (_key, node, ancestry) => {
        if (++nodes > 20000 || ancestry.length > 64) {
            throw new AiBridgeError('PROFILE_TOO_LARGE', 'The profile YAML structure is too large or deeply nested.');
        }
        if (isAlias(node) || (record(node) && (node.anchor || node.tag))) {
            throw new AiBridgeError('UNSUPPORTED_PROFILE_YAML', 'Profile editing does not support YAML aliases, anchors, or explicit tags.');
        }
        if (isMap(node)) {
            for (const pair of node.items) {
                if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.value === '<<') {
                    throw new AiBridgeError('UNSUPPORTED_PROFILE_YAML', 'Profile editing requires string mapping keys and does not support YAML merges.');
                }
            }
        }
    });
    const empty = document.contents === null || (isScalar(document.contents) && document.contents.value === null
        && document.contents.range?.[0] === document.contents.range?.[1]);
    if (!empty && !isMap(document.contents)) {
        throw new AiBridgeError('INVALID_PROFILE_YAML', 'sketch.yaml must contain a mapping.');
    }
    const data = empty ? {} : document.toJS({ maxAliasCount: 0 }) as Record<string, unknown>;
    const profiles = isMap(document.contents) ? document.get('profiles', true) : undefined;
    if (profiles !== undefined && !isMap(profiles)) {
        throw new AiBridgeError('INVALID_PROFILE_YAML', 'The profiles field in sketch.yaml must be a mapping.');
    }
    return { document, data, ...(isMap(profiles) ? { profiles } : {}) };
}

function assertStillInactive(root: string): void {
    try { fs.lstatSync(path.join(root, 'sketch.yaml')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return; } throw error; }
    throw new AiBridgeError('PROFILE_CHANGED', 'Active profiles now exist. Refresh the profiles before editing.');
}

/** Read exact bytes and identities shared by create, duplicate, preview and update. */
function readProfileSnapshot(sketchPath: string, inactive = false): Snapshot {
    if (typeof sketchPath !== 'string' || !path.isAbsolute(sketchPath) || /[\x00-\x1f\x7f]/.test(sketchPath)) {
        throw new AiBridgeError('UNSAFE_PROFILE_PATH', 'Profile editing requires an absolute sketch directory.');
    }
    const root = path.resolve(sketchPath);
    try {
        const rootStat = ordinaryRoot(root);
        if (inactive) { assertStillInactive(root); }
        const profilePath = path.join(root, inactive ? 'sketch.yaml.disabled' : 'sketch.yaml');
        const { bytes, stat } = profileFile(profilePath);
        if (!stat && !inactive) { assertNoDisabledProfile(root); }
        const text = bytes.toString('utf8');
        if (!Buffer.from(text, 'utf8').equals(bytes) || text.includes('\0')) {
            throw new AiBridgeError('INVALID_PROFILE_YAML', 'sketch.yaml must contain valid UTF-8 text.');
        }
        return { root, rootStat, profilePath, bytes, text, stat, ...parseYaml(text) };
    } catch (error) {
        if (error instanceof AiBridgeError) { throw error; }
        throw new AiBridgeError('PROFILE_UNREADABLE', 'The sketch profile configuration could not be read safely.');
    }
}

/** Preparation performs no writes, and captures bytes plus identities for the final commit check. */
export function prepareProfileMutation(sketchPath: string, profileName: string, sourceProfile?: string): ProfileMutationPlan {
    validName(profileName);
    if (sourceProfile !== undefined) { validName(sourceProfile, false); }
    const snapshot = readProfileSnapshot(sketchPath);
    if (snapshot.profiles?.has(profileName)) { throw new AiBridgeError('PROFILE_EXISTS', `Profile "${profileName}" already exists. Choose a new name.`); }
    if (process.platform === 'win32' && snapshot.profiles?.items.some(pair => isScalar(pair.key) && typeof pair.key.value === 'string'
        && pair.key.value.replace(/\.+$/, '').toLowerCase() === profileName.toLowerCase())) {
        throw new AiBridgeError('PROFILE_EXISTS', 'An existing profile uses the same Windows build-directory name. Choose a name that differs by more than letter case or trailing dots.');
    }
    const sourceNode = sourceProfile === undefined ? undefined : snapshot.profiles?.get(sourceProfile, true);
    const source = isMap(sourceNode) ? sourceNode.toJSON() : undefined;
    if (sourceProfile !== undefined && !record(source)) {
        throw new AiBridgeError('PROFILE_NOT_FOUND', `Source profile "${sourceProfile}" is missing or is not a profile mapping.`);
    }
    const plan = Object.freeze({ profilePath: snapshot.profilePath, profileName, ...(sourceProfile ? { sourceProfile } : {}) });
    snapshots.set(plan, { ...snapshot, ...(source ? { source } : {}) });
    return plan;
}

function canonicalFqbn(value: unknown): string {
    if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) {
        throw new AiBridgeError('INVALID_GENERATED_PROFILE', 'The profile must contain a valid board FQBN.');
    }
    const parts = value.split(':');
    if ((parts.length !== 3 && parts.length !== 4) || parts.slice(0, 3).some(part => !/^[A-Za-z0-9_.-]+$/.test(part))) {
        throw new AiBridgeError('INVALID_GENERATED_PROFILE', 'The profile board FQBN is malformed.');
    }
    const options = new Map<string, string>();
    if (parts.length === 4) {
        for (const option of parts[3].split(',')) {
            const pair = /^([A-Za-z0-9_.-]+)=([A-Za-z0-9_.+-]+)$/.exec(option);
            if (!pair || options.has(pair[1])) { throw new AiBridgeError('INVALID_GENERATED_PROFILE', 'Profile board options must be valid and have unique names.'); }
            options.set(pair[1], pair[2]);
        }
    }
    return `${parts.slice(0, 3).join(':')}${options.size ? ':' + [...options].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join(',') : ''}`;
}

function generatedProfile(value: unknown, expectedFqbn: string | undefined): { profile: Record<string, unknown>; notes: string[] } {
    if (!record(value) || !expectedFqbn || canonicalFqbn(value.fqbn) !== canonicalFqbn(expectedFqbn)) {
        throw new AiBridgeError('PROFILE_TARGET_MISMATCH', 'The generated profile does not match the compiled board configuration.');
    }
    const buildFields = new Set(['fqbn', 'platforms', 'libraries']);
    const runtimeFields = new Set(['port', 'port_config', 'programmer']);
    if (Object.keys(value).some(key => !buildFields.has(key) && !runtimeFields.has(key))) {
        throw new AiBridgeError('UNSUPPORTED_GENERATED_PROFILE', 'The compiler profile contains settings that cannot be preserved by this build-profile operation.');
    }
    const profile: Record<string, unknown> = Object.fromEntries(Object.entries(value).filter(([key]) => buildFields.has(key)));
    const dependencies = inspectDeclaredDependencies(profile);
    if (dependencies.issues.length || !dependencies.platforms.length || dependencies.platforms.some(item => !item.version || !VERSION.test(item.version))
        || dependencies.libraries.some(item => item.kind === 'local' || !item.version || !VERSION.test(item.version))) {
        throw new AiBridgeError('INCOMPLETE_PROFILE_DEPENDENCIES', 'The compiler profile must include exact board-platform and indexed-library versions. Local or unversioned dependencies cannot be saved as a resolved build profile.');
    }
    const platformIds = new Set<string>();
    for (const entry of profile.platforms as unknown[]) {
        if (!record(entry) || Object.keys(entry).some(key => !['platform', 'platform_index_url'].includes(key))) {
            throw new AiBridgeError('UNSUPPORTED_PROFILE_DEPENDENCY', 'The compiler profile contains an unsupported platform declaration.');
        }
        if (entry.platform_index_url !== undefined) {
            let url: URL;
            try { url = new URL(String(entry.platform_index_url)); } catch { throw new AiBridgeError('UNSUPPORTED_PROFILE_DEPENDENCY', 'A platform index URL is invalid.'); }
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[\x00-\x20\x7f]/.test(String(entry.platform_index_url))) {
                throw new AiBridgeError('UNSUPPORTED_PROFILE_DEPENDENCY', 'Platform index URLs must be HTTP(S) URLs without embedded credentials.');
            }
        }
    }
    for (const item of dependencies.platforms) {
        if (platformIds.has(item.id)) { throw new AiBridgeError('INCOMPLETE_PROFILE_DEPENDENCIES', 'The compiler profile contains duplicate platform declarations.'); }
        platformIds.add(item.id);
    }
    if (!platformIds.has(expectedFqbn.split(':').slice(0, 2).join(':'))) {
        throw new AiBridgeError('INCOMPLETE_PROFILE_DEPENDENCIES', 'The compiler profile is missing its selected board platform.');
    }
    const libraries = new Set<string>();
    for (const entry of (profile.libraries ?? []) as unknown[]) {
        if (record(entry) && Object.keys(entry).some(key => key !== 'dependency')) {
            throw new AiBridgeError('UNSUPPORTED_PROFILE_DEPENDENCY', 'The compiler profile contains an unsupported library declaration.');
        }
    }
    for (const item of dependencies.libraries) {
        if (item.kind !== 'index') { continue; }
        if (libraries.has(item.name)) { throw new AiBridgeError('INCOMPLETE_PROFILE_DEPENDENCIES', 'The compiler profile contains duplicate library declarations.'); }
        libraries.add(item.name);
    }
    return { profile, notes: Object.keys(value).some(key => runtimeFields.has(key))
        ? ['Runtime port, monitor, and programmer settings were omitted; the new profile contains compiler build settings only.'] : [] };
}

function insertProfile(snapshot: Snapshot, name: string, profile: Record<string, unknown>): string {
    const eol = snapshot.text.includes('\r\n') ? '\r\n' : '\n';
    const block = (value: unknown, indent = '') => stringify(value, { lineWidth: 0 }).trimEnd().split('\n').map(line => indent + line).join(eol) + eol;
    const flowEntry = (value: unknown) => stringify(value, { collectionStyle: 'flow', lineWidth: 0 }).trim().slice(1, -1).trim();
    const splice = (offset: number, insertion: string) => snapshot.text.slice(0, offset) + insertion + snapshot.text.slice(offset);
    const appendBlock = (offset: number, insertion: string) => splice(offset, (offset > 0 && snapshot.text[offset - 1] !== '\n' ? eol : '') + insertion);
    if (snapshot.profiles) {
        const map = snapshot.profiles;
        if (map.flow) { return splice(map.range![0] + 1, ' ' + flowEntry({ [name]: profile }) + (map.items.length ? ',' : '')); }
        const offset = map.range![0];
        const indent = snapshot.text.slice(snapshot.text.lastIndexOf('\n', offset - 1) + 1, offset);
        if (!/^ +$/.test(indent) || indent.length > 32) { throw new AiBridgeError('UNSUPPORTED_PROFILE_YAML', 'The existing profile indentation cannot be extended safely.'); }
        return appendBlock(map.range![1], block({ [name]: profile }, indent));
    }
    const root = snapshot.document.contents;
    if (isMap(root) && root.flow) { return splice(root.range![0] + 1, ' ' + flowEntry({ profiles: { [name]: profile } }) + (root.items.length ? ',' : '')); }
    return appendBlock(isMap(root) ? root.range![1] : snapshot.document.range?.[1] ?? snapshot.text.length,
        block({ profiles: { [name]: profile } }));
}

function unchanged(snapshot: Snapshot): void {
    if (!sameIdentity(snapshot.rootStat, ordinaryRoot(snapshot.root))) { throw new AiBridgeError('PROFILE_CHANGED', 'The sketch directory changed before the profile could be saved.'); }
    if (path.basename(snapshot.profilePath) === 'sketch.yaml.disabled') { assertStillInactive(snapshot.root); }
    const current = profileFile(snapshot.profilePath);
    if (!snapshot.stat) { assertNoDisabledProfile(snapshot.root); }
    if (Boolean(current.stat) !== Boolean(snapshot.stat) || (current.stat && snapshot.stat && !sameFile(current.stat, snapshot.stat)) || !current.bytes.equals(snapshot.bytes)) {
        throw new AiBridgeError('PROFILE_CHANGED', 'sketch.yaml changed before the profile could be saved. Request fresh context and try again.');
    }
}

/** Commit only this prepared change; never rewrite or normalize the existing YAML document. */
export function commitProfileMutation(plan: ProfileMutationPlan, options: {
    generatedProfile?: unknown;
    expectedFqbn?: string;
    assertCurrent: () => void;
}): SavedProfileMutation {
    const snapshot = snapshots.get(plan);
    if (!snapshot) { throw new AiBridgeError('INVALID_PROFILE_PLAN', 'The profile change was not prepared or was already saved.'); }
    options.assertCurrent();
    let profile: Record<string, unknown>;
    let notes: string[];
    if (snapshot.source) {
        if (options.generatedProfile !== undefined) { throw new AiBridgeError('INVALID_PROFILE_PLAN', 'A duplicate operation cannot replace its source configuration.'); }
        canonicalFqbn(snapshot.source.fqbn);
        profile = snapshot.source;
        notes = ['The source profile was copied without compiling. Its declared dependency versions and local paths were preserved, not newly verified.'];
    } else {
        ({ profile, notes } = generatedProfile(options.generatedProfile, options.expectedFqbn));
    }
    const updated = insertProfile(snapshot, plan.profileName, profile);
    const expected = { ...snapshot.data, profiles: { ...(record(snapshot.data.profiles) ? snapshot.data.profiles : {}), [plan.profileName]: profile } };
    publish(snapshot, validatedBytes(updated, expected), options.assertCurrent, notes);
    snapshots.delete(plan);
    return { profilePath: plan.profilePath, profileName: plan.profileName, ...(plan.sourceProfile ? { sourceProfile: plan.sourceProfile } : {}),
        fqbn: profile.fqbn as string, dependencies: inspectDeclaredDependencies(profile), notes };
}

/** Keep raw YAML private to the edit engine. The preview binds a single existing file and its exact replacement. */
export function openProfileForEdit(sketchPath: string, profile: string, inactive: boolean) {
    validName(profile);
    const snapshot = readProfileSnapshot(sketchPath, inactive);
    const map = snapshot.profiles?.get(profile, true);
    const root = snapshot.document.contents;
    const source = record(snapshot.data.profiles) ? snapshot.data.profiles[profile] : undefined;
    if (!snapshot.stat || !isMap(root) || !isMap(map) || !record(source)) {
        throw new AiBridgeError('PROFILE_NOT_FOUND', 'Select an existing named profile to edit.');
    }
    canonicalFqbn(source.fqbn);
    const { rootStat, stat } = snapshot;
    const identity = [snapshot.profilePath, profile, rootStat.dev, rootStat.ino, rootStat.birthtimeNs,
        stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].map(String);
    return {
        root, map, text: snapshot.text, source, data: snapshot.data,
        prepare(updated: string) {
            canonicalFqbn(source.fqbn);
            const bytes = validatedBytes(updated, snapshot.data);
            const fingerprint = createHash('sha256').update(JSON.stringify(identity)).update(snapshot.bytes).update(bytes).digest('hex');
            return {
                fingerprint,
                commit(assertCurrent: () => void) {
                    assertCurrent();
                    publish(snapshot, bytes, assertCurrent, []);
                },
            };
        },
    };
}

function validatedBytes(updated: string, expected: Record<string, unknown>): Buffer {
    const bytes = Buffer.from(updated, 'utf8');
    if (bytes.length > MAX_PROFILE_YAML_BYTES) { throw new AiBridgeError('PROFILE_TOO_LARGE', 'The updated sketch.yaml would exceed 256 KiB.'); }
    const parsed = parseYaml(updated);
    if (!isDeepStrictEqual(parsed.data, expected)) { throw new AiBridgeError('INVALID_PROFILE_EDIT', 'This change cannot be made without affecting unrelated YAML values.'); }
    return bytes;
}

function publish(snapshot: Snapshot, bytes: Buffer, assertCurrent: () => void, notes: string[]): void {
    unchanged(snapshot);
    if (bytes.equals(snapshot.bytes)) { return; }
    const temporary = path.join(snapshot.root, `.sketch.yaml.ai-profile-${randomUUID()}.tmp`);
    let owned: fs.BigIntStats | undefined;
    try {
        const mode = snapshot.stat ? Number(snapshot.stat.mode & 0o777n) : 0o600;
        const fd = fs.openSync(temporary, 'wx', mode);
        try {
            owned = fs.fstatSync(fd, { bigint: true });
            fs.writeFileSync(fd, bytes);
            fs.fchmodSync(fd, mode);
            fs.fsyncSync(fd);
            owned = fs.fstatSync(fd, { bigint: true });
        } finally { fs.closeSync(fd); }
        // Keep the final context/content checks and publication synchronous.
        assertCurrent();
        unchanged(snapshot);
        const staged = profileFile(temporary);
        if (!staged.stat || !sameFile(owned, staged.stat) || !staged.bytes.equals(bytes)) {
            throw new AiBridgeError('PROFILE_CHANGED', 'The staged profile changed before it could be saved.');
        }
        if (snapshot.stat) { fs.renameSync(temporary, snapshot.profilePath); }
        else {
            fs.linkSync(temporary, snapshot.profilePath);
            try { fs.unlinkSync(temporary); }
            catch { notes.push('The profile was saved, but cleanup of its temporary file could not be confirmed.'); }
        }
    } catch (error) {
        if (error instanceof AiBridgeError) { throw error; }
        throw new AiBridgeError('PROFILE_WRITE_FAILED', 'The profile could not be saved; no replacement will be retried automatically.');
    } finally {
        if (owned) {
            try {
                const current = fs.lstatSync(temporary, { bigint: true });
                if (sameIdentity(owned, current) && current.isFile() && !current.isSymbolicLink()) { fs.unlinkSync(temporary); }
            } catch { /* The published temporary is absent, or no longer ours. */ }
        }
    }
}
