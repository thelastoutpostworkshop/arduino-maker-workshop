import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiBridgeError, type ProjectInspection } from '../contracts';
import { buildPlatformSearch, getIndexedPlatformSearchArguments } from '../platformDiscovery';
import { installPlatformForTarget, type PlatformInstallationOptions } from '../platformInstallation';
import type { ProcessResult } from '../processRunner';

const platform = 'arduino:avr';
const version = '1.2.3';

function target(): ProjectInspection {
    return {
        schemaVersion: 1, sketchPath: '/sketch', sketchName: 'sketch', configurationPath: '/sketch/.vscode/arduino.json',
        fqbn: 'arduino:avr:uno', buildPath: '/sketch/build', buildProperties: [], compileArgs: [], fingerprint: 'test', buildFingerprint: 'test',
        canCompile: true, issues: [], availableProfiles: [], declaredDependencies: { platforms: [], libraries: [], issues: [] },
    };
}

function indexed(id = platform, versions = ['1.1.0', version]) {
    const releases = Object.fromEntries(versions.map(version => [version, { version, name: 'Arduino AVR Boards', compatible: true, missing_metadata: true }]));
    return { id, indexed: true, latest_version: versions.at(-1) ?? '', releases };
}

function installed(id = platform, version = '1.2.3', indexed = true) {
    return { id, installed_version: version, indexed };
}

function processResult(overrides: Partial<ProcessResult> = {}): ProcessResult {
    return { exitCode: 0, signal: null, stdout: 'Installed Arduino AVR Boards\n', stderr: '', output: '',
        truncated: false, canceled: false, durationMs: 10, ...overrides };
}

const code = (expected: string) => (error: unknown) => error instanceof AiBridgeError && error.code === expected;

test('platform search returns exact indexed releases without exposing raw index fields', () => {
    const sketch = { ...target(), resolvedProfile: 'release' };
    const result = buildPlatformSearch(sketch, 'avr', 10, { platforms: [
        { ...indexed('manual:avr'), indexed: false },
        indexed('vendor:avr', ['1.2.3+vendor.1']),
        { ...indexed(platform, [version, '1.2.3-arduino.5']), installed_version: '1.1.0', website: 'https://private.example' },
    ] });
    assert.equal(result.profile, 'release');
    assert.equal(result.scope, 'platform_index');
    assert.equal(result.complete, true);
    assert.equal(result.total, 2);
    assert.equal(result.returned, 2);
    assert.deepEqual(result.platforms.map(entry => entry.id), [platform, 'vendor:avr']);
    const [entry] = result.platforms;
    assert.deepEqual(entry.versions, [version, '1.2.3-arduino.5']);
    assert.equal(entry.latestVersion, '1.2.3-arduino.5');
    assert.equal(entry.installedVersion, '1.1.0');
    assert.equal(entry.name, 'Arduino AVR Boards');
    assert.doesNotMatch(JSON.stringify(result), /private|manual:avr|missing_metadata/);
});

test('platform search separates complete empty results from warnings and bounds count, versions, and result bytes', () => {
    const clean = buildPlatformSearch(target(), 'missing', 20, { platforms: [] });
    assert.equal(clean.complete, true);
    assert.equal(clean.returned, 0);
    const incomplete = buildPlatformSearch(target(), 'missing', 20, { platforms: [], warnings: ['could not read a private path'] });
    assert.equal(incomplete.complete, false);
    assert.equal(incomplete.issues[0].code, 'CLI_DISCOVERY_INCOMPLETE');
    assert.doesNotMatch(JSON.stringify(incomplete), /private/);
    const five = Array.from({ length: 5 }, (_, index) => indexed(`vendor:arch${index}`));
    const limited = buildPlatformSearch(target(), 'arch', 2, { platforms: five });
    assert.equal(limited.truncated, true);
    assert.equal(limited.total, 5);
    assert.equal(limited.returned, 2);
    const versions = Array.from({ length: 220 }, (_, index) => `1.0.${index}-build-${'a'.repeat(42)}`);
    const large = Array.from({ length: 100 }, (_, index) => indexed(`vendor:arch${index}`, versions));
    const bounded = buildPlatformSearch(target(), 'arch', 100, { platforms: large });
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.platforms[0].versionsTruncated, true);
    assert.equal(bounded.platforms[0].versions.length, 200);
    assert.ok(bounded.returned < bounded.total);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 256 * 1024);
});

test('platform search binds the query as data and rejects malformed CLI data', () => {
    assert.deepEqual(getIndexedPlatformSearchArguments('  --config-file=probe  '),
        ['core', 'search', '--all', '--json', '--', '--config-file=probe']);
    assert.throws(() => getIndexedPlatformSearchArguments('bad\nquery'), code('INVALID_ARGUMENT'));
    assert.throws(() => buildPlatformSearch(target(), 'avr', 101, { platforms: [] }), code('INVALID_ARGUMENT'));
    for (const raw of [null, { platforms: {} }, { platforms: [indexed(), indexed()] },
        { platforms: [{ ...indexed(), releases: { [version]: { version: '2.0.0' } } }] }]) {
        assert.throws(() => buildPlatformSearch(target(), 'avr', 20, raw), code('INVALID_CLI_OUTPUT'));
    }
});

function fixture(overrides: Partial<PlatformInstallationOptions> = {}) {
    const calls: string[][] = [];
    const progress: string[] = [];
    const controller = new AbortController();
    let lists = 0;
    let mutationCount = 0;
    const options: PlatformInstallationOptions = {
        target: target(), platform, version, signal: controller.signal,
        progress: value => { progress.push(value.message); }, assertCurrent: () => {},
        query: async args => {
            calls.push(args);
            if (args[1] === 'search') { return { platforms: [indexed()] }; }
            return { platforms: lists++ === 0 ? [] : [installed()] };
        },
        run: async (id, requested, signal) => {
            assert.equal(signal, controller.signal);
            calls.push(['install', id, requested]);
            return processResult();
        },
        onMutationStarted: () => { mutationCount++; }, ...overrides,
    };
    return { controller, options, calls, progress, mutationCount: () => mutationCount, run: () => installPlatformForTarget(options) };
}

test('platform installation uses the indexed ID and verifies the resulting shared version', async () => {
    const f = fixture();
    const result = await f.run();
    assert.deepEqual(f.calls, [
        ['core', 'search', '--all', '--json', '--', platform], ['core', 'list', '--json'],
        ['install', platform, version], ['core', 'list', '--json'],
    ]);
    assert.equal(f.mutationCount(), 1);
    assert.equal(f.progress.length, 4);
    assert.equal(result.status, 'success');
    assert.equal(result.scope, 'shared_platforms');
    assert.equal(result.outcome, 'installed');
    assert.equal(result.previousVersion, null);
    assert.equal(result.installedVersion, version);
    assert.deepEqual(result.changes, { added: [{ id: platform, version }], removed: [], complete: true });
});

test('a repeated exact indexed platform install avoids restarting the installer', async () => {
    const f = fixture({ query: async args => ({ platforms: args[1] === 'search' ? [indexed()] : [installed()] }) });
    const result = await f.run();
    assert.equal(result.outcome, 'already_installed');
    assert.equal(result.previousVersion, version);
    assert.equal(result.installedVersion, version);
    assert.equal(result.changesMayHaveOccurred, false);
    assert.equal(f.mutationCount(), 0);
    assert.deepEqual(f.calls, []);
});

test('missing, incompatible, local-only, or incomplete index evidence cannot start installation', async () => {
    const cases = [
        [{ platforms: [indexed('arduino:other')] }, 'PLATFORM_NOT_FOUND'],
        [{ platforms: [indexed(platform, ['1.2.3+other'])] }, 'PLATFORM_VERSION_NOT_FOUND'],
        [{ platforms: [{ ...indexed(), indexed: false }] }, 'PLATFORM_NOT_FOUND'],
        [{ platforms: [{ ...indexed(), releases: { [version]: { version, compatible: false } } }] }, 'PLATFORM_VERSION_INCOMPATIBLE'],
        [{ platforms: [], warnings: ['Unable to read packages from a private path'] }, 'PLATFORM_METADATA_INCOMPLETE'],
    ] as const;
    for (const [raw, failure] of cases) {
        const f = fixture({ query: async args => { assert.equal(args[1], 'search'); return raw; } });
        await assert.rejects(f.run(), code(failure));
        assert.equal(f.mutationCount(), 0);
        assert.deepEqual(f.calls, []);
    }
});

test('preflight rejects an ambiguous installed match or incomplete shared inventory', async () => {
    const inventories = [
        [{ platforms: [installed(), installed(platform, '1.2.4')] }, 'PLATFORM_INSTALLATION_AMBIGUOUS'],
        [{ platforms: [installed(platform, '', false)] }, 'PLATFORM_INSTALLATION_AMBIGUOUS'],
        [{ platforms: [installed(platform, version, false)] }, 'PLATFORM_INSTALLATION_AMBIGUOUS'],
        [{ platforms: [], warnings: ['Unable to read installed cores'] }, 'PLATFORM_METADATA_INCOMPLETE'],
    ] as const;
    for (const [inventory, expected] of inventories) {
        const f = fixture({ query: async args => args[1] === 'search' ? { platforms: [indexed()] } : inventory });
        await assert.rejects(f.run(), code(expected));
        assert.equal(f.mutationCount(), 0);
    }
});

test('profile platform installation respects declarations without applying a profile URL to the shared CLI request', async () => {
    const sketch = target();
    sketch.resolvedProfile = 'release';
    sketch.declaredDependencies.platforms = [{ id: platform, version, indexUrl: 'https://profile.example/index.json' }];
    const original = JSON.stringify(sketch);
    const f = fixture({ target: sketch });
    const result = await f.run();
    assert.equal(result.target.profile, 'release');
    assert.equal(result.scope, 'shared_platforms');
    assert.match(result.notes.join(' '), /Profile-specific index URLs and isolated dependencies/);
    assert.doesNotMatch(JSON.stringify(f.calls), /profile\.example|--profile/);
    assert.equal(JSON.stringify(sketch), original);

    sketch.declaredDependencies.platforms = [{ id: platform }];
    const unpinned = await fixture({ target: sketch }).run();
    assert.match(unpinned.notes.join(' '), /does not add a version pin/);
});

test('profile conflicts reject before invoking any CLI operation', async () => {
    const cases = [
        [{ id: platform, version: '1.2.3+different' }, 'PROFILE_VERSION_CONFLICT'],
        [{ id: 'arduino:other' }, 'PROFILE_PLATFORM_NOT_DECLARED'],
    ] as const;
    for (const [declaration, expected] of cases) {
        const sketch = target();
        sketch.resolvedProfile = 'release';
        sketch.declaredDependencies.platforms = [declaration];
        const f = fixture({ target: sketch });
        await assert.rejects(f.run(), code(expected));
        assert.equal(f.mutationCount(), 0);
        assert.deepEqual(f.calls, []);
    }
});

test('an installation failure reports observed package changes and preserves the CLI failure', async () => {
    let lists = 0;
    const f = fixture({
        query: async args => args[1] === 'search' ? { platforms: [indexed()] }
            : { platforms: lists++ === 0 ? [installed(platform, '1.1.0')] : [installed(), installed('arduino:dependency')] },
        run: async () => processResult({ exitCode: 7, stderr: 'Download failed\n' }),
    });
    const result = await f.run();
    assert.equal(result.status, 'failed');
    assert.equal(result.outcome, 'unverified');
    assert.equal(result.previousVersion, '1.1.0');
    assert.equal(result.installedVersion, version);
    assert.equal(result.error?.code, 'PLATFORM_INSTALL_FAILED');
    assert.deepEqual(result.changes, {
        added: [{ id: platform, version }, { id: 'arduino:dependency', version }],
        removed: [{ id: platform, version: '1.1.0' }], complete: true,
    });
    assert.match(result.notes.join(' '), /No automatic retry or rollback/);
});

test('a successful CLI exit without the requested version is an installation verification failure', async () => {
    const f = fixture({ query: async args => ({ platforms: args[1] === 'search' ? [indexed()] : [] }) });
    const result = await f.run();
    assert.equal(result.status, 'failed');
    assert.equal(result.outcome, 'unverified');
    assert.equal(result.installedVersion, null);
    assert.equal(result.error?.code, 'PLATFORM_INSTALL_NOT_VERIFIED');
});

test('cancellation during mutation reports an unknown final state without a second CLI request', async () => {
    const f = fixture({ run: async () => {
        f.controller.abort();
        return processResult({ canceled: true, exitCode: null });
    } });
    const result = await f.run();
    assert.equal(result.status, 'canceled');
    assert.equal(result.installedVersion, null);
    assert.equal(result.changes.complete, false);
    assert.equal(result.changesMayHaveOccurred, true);
    assert.deepEqual(f.calls.map(([, operation]) => operation), ['search', 'list']);
});

test('platform installation bounds logs and the list of changed packages', async () => {
    let lists = 0;
    const f = fixture({
        query: async args => args[1] === 'search' ? { platforms: [indexed()] }
            : { platforms: lists++ === 0 ? [] : [installed(), ...Array.from({ length: 150 }, (_, index) => installed(`dep:core${index}`))] },
        run: async () => processResult({ stdout: `old ${'é'.repeat(65536)}\nrecent`, stderr: `${'\x00'.repeat(65536)}\nlast error` }),
    });
    const result = await f.run();
    assert.equal(result.status, 'success');
    assert.equal(result.truncated, true);
    assert.equal(result.changes.complete, false);
    assert.ok(result.changes.added.length <= 100);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 256 * 1024);
    assert.match(result.stdout, /recent$/);
    assert.match(result.stderr, /last error$/);
    assert.doesNotMatch(result.stdout, /old|\ufffd/);
});
