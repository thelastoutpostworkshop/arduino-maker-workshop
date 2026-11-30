import { AiBridgeError, type AiIssue, type OperationProgress, type ProjectInspection } from './contracts';
import {
    getIndexedPlatformSearchArguments, readInstalledPlatforms, requireIndexedPlatformRelease, type InstalledPlatformMetadata,
} from './platformDiscovery';
import type { ProcessResult } from './processRunner';
import { validatePlatformInstall } from './toolInputs';

const MAX_CHANGES = 100;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_REPORT_BYTES = 256 * 1024;

type PlatformVersion = Pick<InstalledPlatformMetadata, 'id' | 'version'>;

export interface PlatformInstallationResult {
    schemaVersion: 1;
    status: 'success' | 'failed' | 'canceled';
    outcome: 'installed' | 'already_installed' | 'unverified';
    scope: 'shared_platforms';
    target: { sketchPath: string; profile?: string };
    platform: string;
    version: string;
    previousVersion: string | null;
    installedVersion: string | null;
    changesMayHaveOccurred: boolean;
    changes: { added: PlatformVersion[]; removed: PlatformVersion[]; complete: boolean };
    exitCode: number | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    durationMs: number;
    error?: AiIssue;
    notes: string[];
}

export interface PlatformInstallationOptions {
    target: ProjectInspection;
    platform: string;
    version: string;
    signal: AbortSignal;
    progress(value: OperationProgress): void;
    assertCurrent(): void;
    query(args: string[], signal: AbortSignal): Promise<unknown>;
    run(platform: string, version: string, signal: AbortSignal): Promise<ProcessResult>;
    onMutationStarted?(): void;
}

function profileNotes(target: ProjectInspection, platform: string, version: string): string[] {
    if (target.declaredDependencies.issues.length || target.issues.some(issue => [
        'INVALID_YAML', 'INVALID_PROFILES', 'PROFILE_REQUIRED', 'PROFILE_NOT_FOUND', 'INVALID_PROFILE',
        'INVALID_METADATA', 'METADATA_UNREADABLE', 'INVALID_CONFIGURATION',
    ].includes(issue.code))) {
        throw new AiBridgeError('INVALID_PROFILE', 'Resolve the project profile and dependency declarations before installing a board platform.');
    }
    if (!target.resolvedProfile) { return []; }
    const declarations = target.declaredDependencies.platforms.filter(dependency => dependency.id === platform);
    if (!declarations.length) {
        throw new AiBridgeError('PROFILE_PLATFORM_NOT_DECLARED', 'The selected profile does not declare the requested platform.');
    }
    if (declarations.some(dependency => dependency.version !== undefined && dependency.version !== version)) {
        throw new AiBridgeError('PROFILE_VERSION_CONFLICT', 'The requested version conflicts with the selected profile dependency declaration. Request its declared version or edit the profile first.');
    }
    return [
        'This installs a shared board platform using the configured package indexes. Profile-specific index URLs and isolated dependencies are not used or changed. Compile the profile to prepare its own dependencies.',
        ...(declarations.some(dependency => dependency.version === undefined)
            ? ['This installation does not add a version pin. The profile may resolve a different version when compiled.'] : []),
    ];
}

function installedVersion(inventory: InstalledPlatformMetadata[], platform: string): string | null {
    const matches = inventory.filter(item => item.id === platform);
    if (matches.length === 0) { return null; }
    if (matches.length !== 1 || !matches[0].version || matches[0].indexed === false) {
        throw new AiBridgeError('PLATFORM_INSTALLATION_AMBIGUOUS', 'The shared inventory does not identify one indexed installed release for this platform. Resolve its installation in Boards Manager first.');
    }
    return matches[0].version;
}

function inventoryChanges(before: InstalledPlatformMetadata[], after: InstalledPlatformMetadata[]): PlatformInstallationResult['changes'] {
    const inventory = (entries: InstalledPlatformMetadata[]) => new Map(entries.map(({ id, version }) => [JSON.stringify([id, version]), { id, version }]));
    const previous = inventory(before);
    const current = inventory(after);
    const added = [...current].filter(([id]) => !previous.has(id)).map(([, entry]) => entry);
    const removed = [...previous].filter(([id]) => !current.has(id)).map(([, entry]) => entry);
    return { added: added.slice(0, MAX_CHANGES), removed: removed.slice(0, MAX_CHANGES), complete: added.length <= MAX_CHANGES && removed.length <= MAX_CHANGES };
}

function limitOutput(value: string): { value: string; truncated: boolean } {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length <= MAX_OUTPUT_BYTES) { return { value, truncated: false }; }
    let start = bytes.length - MAX_OUTPUT_BYTES;
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) { start++; }
    return { value: bytes.subarray(start).toString('utf8'), truncated: true };
}

function boundResult(result: PlatformInstallationResult): PlatformInstallationResult {
    while (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_REPORT_BYTES) {
        result.truncated = true;
        const { added, removed } = result.changes;
        if (added.length || removed.length) {
            const longer = added.length >= removed.length ? added : removed;
            longer.length = Math.floor(longer.length / 2);
            result.changes.complete = false;
        } else if (result.stdout.length || result.stderr.length) {
            const stream = result.stdout.length >= result.stderr.length ? 'stdout' : 'stderr';
            const text = result[stream];
            // Avoid starting the retained tail halfway through a Unicode surrogate pair.
            const midpoint = Math.ceil(text.length / 2);
            const tail = text.charCodeAt(midpoint);
            result[stream] = text.slice(midpoint + Number(tail >= 0xdc00 && tail <= 0xdfff));
        } else {
            throw new AiBridgeError('PLATFORM_RESULT_LIMIT', 'The result exceeded its output limit. Shared board platforms may have changed.');
        }
    }
    return result;
}

function failure(error: unknown, fallback: string): AiIssue {
    return error instanceof AiBridgeError ? { code: error.code.slice(0, 128), message: error.message.slice(0, 2048) }
        : { code: fallback, message: 'Board-platform installation could not be completed or verified. Inspect Arduino CLI Output for details.' };
}

/** Install one exact configured index release in the standard shared Arduino CLI scope. */
export async function installPlatformForTarget(options: PlatformInstallationOptions): Promise<PlatformInstallationResult> {
    const started = Date.now();
    const { platform, version } = validatePlatformInstall(options.platform, options.version);
    const notes = [
        'Board platforms are shared by sketches using this Arduino CLI configuration. Installing the requested version may replace a version other sketches use or download required tool dependencies.',
        ...profileNotes(options.target, platform, version),
    ];
    const guard = () => {
        if (options.signal.aborted) { throw new AiBridgeError('CANCELED', 'Board-platform installation was canceled.'); }
        options.assertCurrent();
    };
    const query = async (args: string[]) => {
        guard();
        const value = await options.query(args, options.signal);
        guard();
        return value;
    };
    guard();
    options.progress({ message: `Checking ${platform} ${version} in the configured package indexes...` });
    requireIndexedPlatformRelease(await query(getIndexedPlatformSearchArguments(platform)), platform, version);
    options.progress({ message: `Checking the shared installation of ${platform}...` });
    const inventoryArguments = ['core', 'list', '--json'];
    const before = readInstalledPlatforms(await query(inventoryArguments));
    const previousVersion = installedVersion(before, platform);
    const result: PlatformInstallationResult = {
        schemaVersion: 1, status: 'success', outcome: 'already_installed', scope: 'shared_platforms',
        target: { sketchPath: options.target.sketchPath, ...(options.target.resolvedProfile ? { profile: options.target.resolvedProfile } : {}) },
        platform, version, previousVersion, installedVersion: previousVersion, changesMayHaveOccurred: false,
        changes: { added: [], removed: [], complete: true }, exitCode: null, stdout: '', stderr: '', truncated: false,
        durationMs: Date.now() - started, notes,
    };
    if (previousVersion === version) {
        options.progress({ message: `${platform} ${version} is already installed in the shared Arduino CLI board platforms.` });
        return result;
    }
    options.progress({ message: `Installing ${platform} ${version} in the shared Arduino CLI board platforms...` });
    guard();
    options.onMutationStarted?.();
    guard();
    result.outcome = 'unverified';
    result.changesMayHaveOccurred = true;
    result.installedVersion = null;
    result.changes.complete = false;
    result.notes.push('Failed or canceled installations may leave changed packages or downloaded files. No automatic retry or rollback is performed.');
    try {
        const process = await options.run(platform, version, options.signal);
        const stdout = limitOutput(process.stdout);
        const stderr = limitOutput(process.stderr);
        result.stdout = stdout.value;
        result.stderr = stderr.value;
        result.truncated = process.truncated || stdout.truncated || stderr.truncated;
        result.exitCode = process.exitCode;
        if (process.canceled || options.signal.aborted) {
            result.status = 'canceled';
            result.error = { code: 'CANCELED', message: 'Board-platform installation was canceled. Shared packages may have changed before cancellation.' };
        } else if (process.error || process.exitCode !== 0) {
            result.status = 'failed';
            result.error = process.error ? { code: process.error.code.slice(0, 128), message: process.error.message.slice(0, 2048) }
                : { code: 'PLATFORM_INSTALL_FAILED', message: `Arduino CLI board-platform installation exited with code ${process.exitCode}.` };
        }
    } catch (error) {
        result.error = failure(error, 'PLATFORM_INSTALL_FAILED');
        result.status = options.signal.aborted || result.error.code === 'CANCELED' ? 'canceled' : 'failed';
    }
    try {
        guard();
        if (result.status === 'canceled') { throw new AiBridgeError('CANCELED', 'Board-platform verification has been canceled.'); }
        options.progress({ message: 'Verifying the shared Arduino CLI board-platform inventory...' });
        const after = readInstalledPlatforms(await query(inventoryArguments));
        result.changes = inventoryChanges(before, after);
        result.truncated ||= !result.changes.complete;
        result.installedVersion = installedVersion(after, platform);
        if (result.status === 'success') {
            if (result.installedVersion === version) { result.outcome = 'installed'; }
            else {
                result.status = 'failed';
                result.error = { code: 'PLATFORM_INSTALL_NOT_VERIFIED', message: 'Arduino CLI finished, but the exact requested shared board-platform version could not be verified.' };
            }
        }
    } catch (error) {
        const issue = failure(error, 'PLATFORM_INSTALL_NOT_VERIFIED');
        if (result.status === 'success') {
            result.status = options.signal.aborted || issue.code === 'CANCELED' ? 'canceled' : 'failed';
            result.error = issue;
        }
        result.notes.push('The final shared board-platform inventory could not be verified. Inspect Boards Manager before deciding whether to retry.');
    }
    result.durationMs = Date.now() - started;
    return boundResult(result);
}
