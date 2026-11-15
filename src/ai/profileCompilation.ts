import { isAlias, parseDocument, visit } from 'yaml';
import { AiBridgeError, type ProjectInspection } from './contracts';
import { LIBRARY_INSTALL_VERSION_PATTERN } from './toolInputs';

export const MAX_PROFILE_COMPILE_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MAX_PROFILE_DUMP_BYTES = 256 * 1024;

export interface ProfileCompilation {
    success: boolean;
    profile?: Record<string, unknown>;
    stdout: string;
    stderr: string;
    error?: string;
    notes: string[];
}

export interface VerifiedProfilePlatformIndex {
    id: string;
    version: string;
    indexUrl: string;
}

type RecordValue = Record<string, unknown>;
const VERSION = new RegExp(LIBRARY_INSTALL_VERSION_PATTERN);
const PLATFORM_ID = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/;
const LIBRARY_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
const MAX_DEPENDENCIES = 256;

function record(value: unknown): value is RecordValue {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function incomplete(message: string): never {
    throw new AiBridgeError('INCOMPLETE_PROFILE', message);
}

function exactVersion(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 64 && VERSION.test(value);
}

function entries(value: unknown, label: string): unknown[] {
    if (value === undefined) { return []; }
    if (!Array.isArray(value) || value.length > MAX_DEPENDENCIES) {
        return incomplete('The compiler reported invalid or excessive ' + label + '.');
    }
    return value;
}

function pin(value: unknown, platform: boolean): { name: string; version: string } {
    if (typeof value !== 'string' || value.length > 512) { return incomplete('The generated profile contains an invalid dependency pin.'); }
    const match = /^(.*?) \(([^()]+)\)$/.exec(value);
    if (!match || !(platform ? PLATFORM_ID : LIBRARY_NAME).test(match[1]) || !exactVersion(match[2])) {
        return incomplete('The generated profile contains an unpinned or unsupported dependency.');
    }
    return { name: match[1], version: match[2] };
}

function fqbnKey(value: unknown): string {
    if (typeof value !== 'string' || value.length > 4096) { return incomplete('The generated profile has no valid board configuration.'); }
    const segments = value.split(':');
    if (segments.length < 3 || segments.length > 4 || segments.slice(0, 3).some(part => !/^[A-Za-z0-9_.-]+$/.test(part))) {
        return incomplete('The generated profile has no valid board configuration.');
    }
    const options = segments[3]?.split(',') ?? [];
    const names = new Set<string>();
    for (const option of options) {
        const match = /^([A-Za-z0-9_.-]+)=([A-Za-z0-9_.+-]+)$/.exec(option);
        if (!match || names.has(match[1])) { return incomplete('The generated profile contains invalid or repeated board options.'); }
        names.add(match[1]);
    }
    return segments.slice(0, 3).join(':') + (options.length ? ':' + options.sort().join(',') : '');
}

function indexUrl(value: unknown): string | undefined {
    if (value === undefined || value === '') { return undefined; }
    if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) {
        return incomplete('The compiler reported an invalid platform index URL.');
    }
    try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) { throw new Error(); }
    } catch { return incomplete('The compiler reported an unsupported platform index URL.'); }
    return value;
}

function profileFromYaml(value: unknown): RecordValue {
    if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > MAX_PROFILE_DUMP_BYTES) {
        return incomplete('Arduino CLI did not return a complete bounded profile dump.');
    }
    const document = parseDocument(value, { uniqueKeys: true, strict: true });
    if (document.errors.length || document.warnings.length) { return incomplete('Arduino CLI returned an invalid profile dump.'); }
    let unsupported = false;
    visit(document, (_key, node) => {
        if (isAlias(node) || node && typeof node === 'object' && 'tag' in node && node.tag) { unsupported = true; }
    });
    if (unsupported) { return incomplete('Aliases and tags in a compiler profile dump are unsupported.'); }
    let yaml: unknown;
    try { yaml = document.toJS({ maxAliasCount: 0 }); } catch { return incomplete('Arduino CLI returned an invalid profile dump.'); }
    if (!record(yaml) || Object.keys(yaml).length !== 1 || !record(yaml.profiles)) { return incomplete('The compiler profile dump must contain one profiles mapping.'); }
    const profiles = Object.values(yaml.profiles);
    if (profiles.length !== 1 || !record(profiles[0])) { return incomplete('The compiler profile dump must contain exactly one profile.'); }
    const profile = profiles[0];
    if (Object.keys(profile).some(key => !['fqbn', 'platforms', 'libraries'].includes(key))) {
        return incomplete('The generated profile includes unsupported settings that cannot be reproduced by this tool.');
    }
    return profile;
}

function readProfileCompilationEnvelope(output: string): { raw: RecordValue; result: ProfileCompilation } {
    if (Buffer.byteLength(output) > MAX_PROFILE_COMPILE_OUTPUT_BYTES) {
        throw new AiBridgeError('PROFILE_OUTPUT_LIMIT', 'Compiler profile output exceeded its limit.');
    }
    let raw: unknown;
    try { raw = JSON.parse(output); } catch { throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Arduino CLI did not return a complete JSON compile result.'); }
    if (!record(raw) || typeof raw.success !== 'boolean' || typeof raw.compiler_out !== 'string' || typeof raw.compiler_err !== 'string'
        || raw.error !== undefined && typeof raw.error !== 'string') {
        throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Arduino CLI returned an unsupported compile result.');
    }
    const result: ProfileCompilation = { success: raw.success, stdout: raw.compiler_out, stderr: raw.compiler_err,
        ...(typeof raw.error === 'string' ? { error: raw.error } : {}), notes: [] };
    return { raw, result };
}

/** Extract compiler logs before validating dependency evidence, so a refused profile still reports the build output. */
export function readProfileCompilationOutput(output: string): ProfileCompilation {
    return readProfileCompilationEnvelope(output).result;
}

/** Read one successful compile's dump and resolved usage; never substitute installed-package inventory. */
export function parseProfileCompilation(output: string, target: ProjectInspection,
    verifiedIndexes: readonly VerifiedProfilePlatformIndex[] = []): ProfileCompilation {
    const { raw, result } = readProfileCompilationEnvelope(output);
    if (!raw.success) { return result; }
    if (raw.error) { return incomplete('Arduino CLI reported conflicting compile success and failure information.'); }
    const profile = profileFromYaml(raw.profile_out);
    if (fqbnKey(profile.fqbn) !== fqbnKey(target.fqbn)) { return incomplete('The compiler profile does not match the requested board configuration.'); }
    const builder = raw.builder_result;
    if (!record(builder)) { return incomplete('Arduino CLI omitted resolved build dependency evidence.'); }

    let usedVerifiedIndex = false;
    const usedPlatforms = new Map<string, { version: string; url?: string }>();
    for (const platform of [builder.board_platform, builder.build_platform]) {
        if (!record(platform) || typeof platform.id !== 'string' || !PLATFORM_ID.test(platform.id) || !exactVersion(platform.version)) {
            return incomplete('Arduino CLI omitted a resolved board or build platform identity/version.');
        }
        let url = indexUrl(platform.package_url);
        const declared = target.declaredDependencies.platforms.filter(item => item.id === platform.id);
        if (declared.some(item => item.version && item.version !== platform.version)) { return incomplete('A resolved platform version conflicts with the source profile.'); }
        const declaredUrls = [...new Set(declared.map(item => indexUrl(item.indexUrl)).filter((item): item is string => Boolean(item)))];
        if (declaredUrls.length > 1 || url && declaredUrls.some(item => item !== url)) { return incomplete('Platform index URL evidence conflicts with the source profile.'); }
        url ??= declaredUrls[0];
        const verifiedUrls = [...new Set(verifiedIndexes.filter(item => item.id === platform.id && item.version === platform.version)
            .map(item => indexUrl(item.indexUrl)))];
        if (verifiedUrls.some(item => item === undefined) || verifiedUrls.length > 1 || url && verifiedUrls.some(item => item !== url)) {
            return incomplete('Configured platform index evidence is ambiguous or conflicts with the compiler or source profile.');
        }
        if (!url && verifiedUrls[0]) { url = verifiedUrls[0]; usedVerifiedIndex = true; }
        if (!url && !platform.id.startsWith('arduino:')) {
            throw new AiBridgeError('PROFILE_INDEX_UNAVAILABLE', 'The resolved third-party platform has no confirmed package index URL.');
        }
        const previous = usedPlatforms.get(platform.id);
        if (previous && (previous.version !== platform.version || previous.url !== url)) { return incomplete('Compiler platform dependency evidence is inconsistent.'); }
        usedPlatforms.set(platform.id, { version: platform.version, ...(url ? { url } : {}) });
    }
    if (!usedPlatforms.has(String(profile.fqbn).split(':').slice(0, 2).join(':'))) { return incomplete('The compiler did not report the selected board platform.'); }
    let supplemented = false;
    const declaredPlatforms = new Map<string, RecordValue>();
    for (const item of entries(profile.platforms, 'platform dependencies')) {
        if (!record(item) || Object.keys(item).some(key => !['platform', 'platform_index_url'].includes(key))) { return incomplete('The profile platform entry is invalid.'); }
        const dependency = pin(item.platform, true);
        const used = usedPlatforms.get(dependency.name);
        const dumpedUrl = indexUrl(item.platform_index_url);
        if (!used || used.version !== dependency.version || declaredPlatforms.has(dependency.name)
            || dumpedUrl !== undefined && dumpedUrl !== used.url) {
            return incomplete('Generated platform pins or URLs do not match the resolved build.');
        }
        if (!dumpedUrl && used.url) {
            item.platform_index_url = used.url;
            supplemented = true;
        }
        declaredPlatforms.set(dependency.name, item);
    }
    for (const [name, used] of usedPlatforms) {
        if (!declaredPlatforms.has(name)) {
            declaredPlatforms.set(name, { platform: name + ' (' + used.version + ')', ...(used.url ? { platform_index_url: used.url } : {}) });
            supplemented = true;
        }
    }
    profile.platforms = [...declaredPlatforms.values()];

    const usedLibraries = new Map<string, { version: string; profile: boolean }>();
    for (const item of entries(builder.used_libraries, 'used libraries')) {
        if (!record(item) || typeof item.name !== 'string' || !LIBRARY_NAME.test(item.name) || item.name.length > 256) {
            return incomplete('Arduino CLI reported incomplete library identity evidence.');
        }
        if (item.location === 'platform' || item.location === 'ref-platform') {
            if (typeof item.container_platform !== 'string' || ![...usedPlatforms].some(([name, used]) => item.container_platform === name + '@' + used.version)) {
                return incomplete('A bundled library has no matching resolved platform identity.');
            }
            continue;
        }
        if (!['user', 'profile'].includes(String(item.location)) || !exactVersion(item.version)) {
            return incomplete('Local, unmanaged, unversioned, or unknown-origin libraries cannot be saved as indexed dependency pins.');
        }
        if (item.location === 'profile') {
            if (!target.resolvedProfile || target.declaredDependencies.issues.length || target.declaredDependencies.libraries.some(library => library.kind === 'local')) {
                return incomplete('Profile-cache library origin cannot be confirmed from this source profile.');
            }
            if (target.declaredDependencies.libraries.some(library => library.kind === 'index' && library.name === item.name && library.version && library.version !== item.version)) {
                return incomplete('A resolved library version conflicts with the source profile.');
            }
        }
        if (usedLibraries.has(item.name)) { return incomplete('The compiler reported duplicate or conflicting library identities.'); }
        usedLibraries.set(item.name, { version: item.version, profile: item.location === 'profile' });
    }
    const declaredLibraries = new Map<string, string>();
    for (const item of entries(profile.libraries, 'library dependencies')) {
        if (record(item)) { return incomplete('Local directory library references cannot be converted into reproducible indexed dependencies.'); }
        const dependency = pin(item, false);
        const used = usedLibraries.get(dependency.name);
        if (!used || used.version !== dependency.version || declaredLibraries.has(dependency.name)) {
            return incomplete('Generated library pins do not match the resolved build.');
        }
        declaredLibraries.set(dependency.name, item as string);
    }
    for (const [name, used] of usedLibraries) {
        if (!declaredLibraries.has(name)) {
            if (!used.profile) { return incomplete('The generated profile omitted a used library dependency.'); }
            declaredLibraries.set(name, name + ' (' + used.version + ')');
            supplemented = true;
        }
    }
    if (declaredLibraries.size) { profile.libraries = [...declaredLibraries.values()]; }
    else { delete profile.libraries; }
    if (supplemented) { result.notes.push('The profile dump was completed using dependency identities and versions reported by this compiler invocation.'); }
    if (usedVerifiedIndex) { result.notes.push('Missing platform index URLs were verified against configured, locally cached package indexes containing the exact used platform version.'); }
    result.notes.push('Recorded versions do not prove that installed library files are unmodified or guarantee bit-for-bit reproduction.');
    result.profile = profile;
    return result;
}
