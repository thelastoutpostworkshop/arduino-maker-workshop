import { AiBridgeError, type AiIssue, type ProjectInspection } from './contracts';
import { INDEXED_VERSION_PATTERN, PLATFORM_ID_PATTERN } from './toolInputs';

const MAX_METADATA_ENTRIES = 20000;
const MAX_RETURNED_VERSIONS = 200;
const MAX_REPORT_BYTES = 256 * 1024;
const platformIdPattern = new RegExp(PLATFORM_ID_PATTERN);
const versionPattern = new RegExp(INDEXED_VERSION_PATTERN);

interface IndexedRelease {
    version: string;
    name?: string;
    compatible?: boolean;
}

interface IndexedPlatform {
    id: string;
    latestVersion?: string;
    installedVersion?: string;
    releases: IndexedRelease[];
}

interface PlatformSearchEntry {
    id: string;
    name?: string;
    latestVersion?: string;
    installedVersion?: string;
    versions: string[];
    versionsTruncated?: true;
}

export interface PlatformSearchReport {
    schemaVersion: 1;
    sketchPath: string;
    sketchName: string;
    profile?: string;
    fqbn?: string;
    scope: 'platform_index';
    query: string;
    complete: boolean;
    truncated: boolean;
    issues: AiIssue[];
    total: number;
    returned: number;
    platforms: PlatformSearchEntry[];
}

export interface InstalledPlatformMetadata {
    id: string;
    version?: string;
    indexed?: boolean;
}

function invalidOutput(): never {
    throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Arduino CLI returned invalid or oversized board-platform metadata.');
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { return invalidOutput(); }
    return value as Record<string, unknown>;
}

function text(value: unknown, maximum: number): string | undefined {
    if (value === undefined || value === '') { return undefined; }
    if (typeof value !== 'string' || value.length > maximum || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) { return invalidOutput(); }
    return value;
}

function flag(value: unknown): boolean | undefined {
    if (value !== undefined && typeof value !== 'boolean') { return invalidOutput(); }
    return value;
}

function metadata(raw: unknown): { entries: Record<string, unknown>[]; complete: boolean } {
    const data = record(raw);
    if (!Array.isArray(data.platforms) || data.platforms.length > MAX_METADATA_ENTRIES) { return invalidOutput(); }
    const warnings = data.warnings === undefined ? [] : data.warnings;
    if (!Array.isArray(warnings) || warnings.length > MAX_METADATA_ENTRIES ||
        warnings.some(warning => typeof warning !== 'string' || warning.length > 8192)) { return invalidOutput(); }
    return { entries: data.platforms.map(record), complete: warnings.length === 0 };
}

function indexedPlatforms(raw: unknown): { platforms: IndexedPlatform[]; complete: boolean } {
    const { entries, complete } = metadata(raw);
    const names = new Set<string>();
    const platforms: IndexedPlatform[] = [];
    for (const entry of entries) {
        if (!flag(entry.indexed)) { continue; }
        const id = text(entry.id, 256);
        if (!id || !platformIdPattern.test(id) || names.has(id)) { return invalidOutput(); }
        names.add(id);
        const releases = Object.entries(record(entry.releases));
        if (releases.length > MAX_METADATA_ENTRIES) { return invalidOutput(); }
        const indexed: IndexedRelease[] = [];
        for (const [version, rawRelease] of releases) {
            const release = record(rawRelease);
            if (version.length > 64 || !versionPattern.test(version) || text(release.version, 64) !== version) { return invalidOutput(); }
            const name = text(release.name, 512);
            const compatible = flag(release.compatible);
            indexed.push({ version, name, compatible });
        }
        if (!indexed.length) { continue; }
        const latest = text(entry.latest_version, 128);
        const latestVersion = indexed.find(release => release.version === latest)?.version;
        platforms.push({ id, latestVersion, installedVersion: text(entry.installed_version, 128), releases: indexed });
    }
    return { platforms, complete };
}

export function getIndexedPlatformSearchArguments(query: string): string[] {
    if (typeof query !== 'string' || !query.trim() || query.length > 256 || /[\x00-\x1f\x7f]/.test(query)) {
        throw new AiBridgeError('INVALID_ARGUMENT', 'Platform search requires a query of 1 to 256 characters without control characters.');
    }
    return ['core', 'search', '--all', '--json', '--', query.trim()];
}

/** Return only configured indexed releases, never manual platforms or index source details. */
export function buildPlatformSearch(target: ProjectInspection, query: string, limit: number, raw: unknown): PlatformSearchReport {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new AiBridgeError('INVALID_ARGUMENT', 'limit must be an integer from 1 to 100.');
    }
    const { platforms, complete } = indexedPlatforms(raw);
    const report: PlatformSearchReport = {
        schemaVersion: 1, sketchPath: target.sketchPath, sketchName: target.sketchName,
        ...(target.resolvedProfile ? { profile: target.resolvedProfile } : {}),
        ...(target.fqbn ? { fqbn: target.fqbn } : {}),
        scope: 'platform_index', query, complete, truncated: false,
        issues: complete ? [] : [{ code: 'CLI_DISCOVERY_INCOMPLETE', message: 'Arduino CLI reported warnings; the platform index results may be incomplete.' }],
        total: platforms.length, returned: 0, platforms: [],
    };
    const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
    // Leave space for the final count, separators, and truncation issue.
    let budget = MAX_REPORT_BYTES - Buffer.byteLength(JSON.stringify(report), 'utf8') - 512;
    for (const platform of platforms.sort((left, right) => compare(left.id, right.id)).slice(0, limit)) {
        const { id, installedVersion, latestVersion, releases } = platform;
        const name = releases.find(release => release.version === latestVersion)?.name ?? releases.find(release => release.name)?.name;
        const versions = releases.map(release => release.version).sort(compare);
        const versionsTruncated = versions.length > MAX_RETURNED_VERSIONS;
        const entry: PlatformSearchEntry = {
            id, name, latestVersion, installedVersion, versions: versions.slice(0, MAX_RETURNED_VERSIONS),
            ...(versionsTruncated ? { versionsTruncated: true } : {}),
        };
        budget -= Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
        if (budget < 0) { break; }
        report.platforms.push(entry);
        report.truncated ||= versionsTruncated;
    }
    report.returned = report.platforms.length;
    report.truncated ||= report.returned < report.total;
    if (report.truncated) {
        report.complete = false;
        report.issues.push({ code: 'DISCOVERY_TRUNCATED', message: 'Some platform index data was omitted to keep the response within its limits.' });
    }
    return report;
}

export function requireIndexedPlatformRelease(raw: unknown, platform: string, version: string): void {
    const { platforms, complete } = indexedPlatforms(raw);
    if (!complete) {
        throw new AiBridgeError('PLATFORM_METADATA_INCOMPLETE', 'Arduino CLI reported warnings while reading the configured platform indexes. Resolve the index issues in Boards Manager before installing.');
    }
    const match = platforms.find(entry => entry.id === platform);
    if (!match) {
        throw new AiBridgeError('PLATFORM_NOT_FOUND', 'The exact platform identifier was not found in the configured Arduino package indexes. Search for an indexed platform first.');
    }
    const release = match.releases.find(entry => entry.version === version);
    if (!release) {
        throw new AiBridgeError('PLATFORM_VERSION_NOT_FOUND', 'The requested platform version was not found in the configured Arduino package indexes. Search for an available version first.');
    }
    if (release.compatible === false) {
        throw new AiBridgeError('PLATFORM_VERSION_INCOMPATIBLE', 'Arduino CLI marks the requested platform version as incompatible with this computer.');
    }
}

export function readInstalledPlatforms(raw: unknown): InstalledPlatformMetadata[] {
    const { entries, complete } = metadata(raw);
    if (!complete) {
        throw new AiBridgeError('PLATFORM_METADATA_INCOMPLETE', 'Arduino CLI reported warnings while inspecting shared board platforms. Resolve the inventory issues in Boards Manager before installing.');
    }
    return entries.map(entry => {
        const id = text(entry.id, 256);
        if (!id) { return invalidOutput(); }
        return { id, version: text(entry.installed_version, 128), indexed: flag(entry.indexed) };
    });
}
