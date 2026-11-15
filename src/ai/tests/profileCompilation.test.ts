import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { AiBridgeError, type ProjectInspection } from '../contracts';
import { MAX_PROFILE_COMPILE_OUTPUT_BYTES, MAX_PROFILE_DUMP_BYTES, parseProfileCompilation, readProfileCompilationOutput } from '../profileCompilation';

const platform = { id: 'arduino:avr', version: '1.8.6' };
const indexUrl = 'https://example.com/package_boards_index.json';

function target(overrides: Partial<ProjectInspection> = {}): ProjectInspection {
    return { schemaVersion: 1, sketchPath: '/sketch', sketchName: 'sketch', configurationPath: '/sketch/.vscode/arduino.json',
        availableProfiles: [], declaredDependencies: { platforms: [], libraries: [], issues: [] }, fqbn: 'arduino:avr:uno',
        buildPath: '/sketch/build', buildProperties: [], compileArgs: [], fingerprint: 'target', buildFingerprint: 'build',
        canCompile: true, issues: [], ...overrides };
}

function output(profile: Record<string, unknown> = {}, builder: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({ success: true, compiler_out: 'Compiled successfully\n', compiler_err: '',
        builder_result: { board_platform: platform, build_platform: platform, ...builder },
        profile_out: stringify({ profiles: { uno: { fqbn: 'arduino:avr:uno', platforms: [{ platform: 'arduino:avr (1.8.6)' }], ...profile } } }),
        ...overrides });
}

function code(expected: string) {
    return (error: unknown) => error instanceof AiBridgeError && error.code === expected;
}

test('reads compiler JSON and accepts omitted empty used_libraries', () => {
    const result = parseProfileCompilation(output(), target());
    assert.equal(result.success, true);
    assert.equal(result.stdout, 'Compiled successfully\n');
    assert.equal(result.stderr, '');
    assert.deepEqual(result.profile, { fqbn: 'arduino:avr:uno', platforms: [{ platform: 'arduino:avr (1.8.6)' }] });
    assert.match(result.notes.join(' '), /do not prove/);
});

test('validates resolved indexed and platform bundled libraries without duplicating platform library pins', () => {
    const result = parseProfileCompilation(output({ libraries: ['Adafruit NeoPixel (1.15.1)'] }, { used_libraries: [
        { name: 'Adafruit NeoPixel', version: '1.15.1', location: 'user' },
        { name: 'Wire', version: '1.0.0', location: 'platform', container_platform: 'arduino:avr@1.8.6' },
    ] }), target());
    assert.deepEqual(result.profile?.libraries, ['Adafruit NeoPixel (1.15.1)']);
});

test('compares board option maps independent of order and supports plus in values', () => {
    const requested = target({ fqbn: 'arduino:avr:uno:clock=16+8,cpu=fast' });
    assert.equal(parseProfileCompilation(output({ fqbn: 'arduino:avr:uno:cpu=fast,clock=16+8' }), requested).success, true);
    for (const fqbn of ['arduino:avr:nano', 'arduino:avr:uno:cpu=fast,cpu=slow', 'arduino:avr:uno:cpu=wrong', 'arduino:avr:uno:']) {
        assert.throws(() => parseProfileCompilation(output({ fqbn }), requested), code('INCOMPLETE_PROFILE'));
    }
});

test('completes omitted profile-cache direct and transitive pins from actual compiler usage', () => {
    const requested = target({ resolvedProfile: 'stable', declaredDependencies: { platforms: [{ id: 'arduino:avr', version: '1.8.6' }],
        libraries: [{ kind: 'index', name: 'Display', version: '2.0.0' }], issues: [] } });
    const result = parseProfileCompilation(output({}, { used_libraries: [
        { name: 'Display', version: '2.0.0', location: 'profile' },
        { name: 'Bus', version: '1.0.0', location: 'profile' },
    ] }), requested);
    assert.deepEqual(result.profile?.libraries, ['Display (2.0.0)', 'Bus (1.0.0)']);
    assert.match(result.notes.join(' '), /completed using dependency identities/);
});

test('completes an omitted same-version inherited platform using compiler metadata', () => {
    const result = parseProfileCompilation(output({}, { build_platform: { id: 'vendor:avr', version: '1.8.6', package_url: indexUrl } }), target());
    assert.deepEqual(result.profile?.platforms, [
        { platform: 'arduino:avr (1.8.6)' }, { platform: 'vendor:avr (1.8.6)', platform_index_url: indexUrl },
    ]);
});

test('uses matching source profile URL only to corroborate a compiler reported platform identity and version', () => {
    const requested = target({ resolvedProfile: 'stable', declaredDependencies: {
        platforms: [{ id: 'vendor:avr', version: '1.8.6', indexUrl }], libraries: [], issues: [],
    } });
    const result = parseProfileCompilation(output({}, { build_platform: { id: 'vendor:avr', version: '1.8.6' } }), requested);
    assert.deepEqual((result.profile?.platforms as unknown[])[1], { platform: 'vendor:avr (1.8.6)', platform_index_url: indexUrl });
    const complete = parseProfileCompilation(output({ platforms: [{ platform: 'arduino:avr (1.8.6)' }, { platform: 'vendor:avr (1.8.6)' }] },
        { build_platform: { id: 'vendor:avr', version: '1.8.6' } }), requested);
    assert.deepEqual(complete.profile?.platforms, result.profile?.platforms);
});

test('corroborates missing third-party URLs with verified configured indexes matching exact used versions', () => {
    const json = output({ fqbn: 'esp32:esp32:esp32s3', platforms: [{ platform: 'esp32:esp32 (3.3.12)' }] }, {
        board_platform: { id: 'esp32:esp32', version: '3.3.12' }, build_platform: { id: 'esp32:esp32', version: '3.3.12' },
        used_libraries: [{ name: 'Wire', version: '3.3.12', location: 'platform', container_platform: 'esp32:esp32@3.3.12' }],
    });
    const requested = target({ fqbn: 'esp32:esp32:esp32s3' });
    const evidence = { id: 'esp32:esp32', version: '3.3.12', indexUrl };
    const result = parseProfileCompilation(json, requested, [evidence]);
    assert.deepEqual(result.profile?.platforms, [{ platform: 'esp32:esp32 (3.3.12)', platform_index_url: indexUrl }]);
    assert.match(result.notes.join(' '), /locally cached package indexes/);
    for (const indexes of [[], [{ ...evidence, version: '3.3.11' }], [{ ...evidence, id: 'vendor:avr' }]]) {
        assert.throws(() => parseProfileCompilation(json, requested, indexes), code('PROFILE_INDEX_UNAVAILABLE'));
    }
    for (const indexes of [[evidence, { ...evidence, indexUrl: 'https://other.example/index.json' }],
        [{ ...evidence, indexUrl: 'file:///package.json' }], [{ ...evidence, indexUrl: '' }]]) {
        assert.throws(() => parseProfileCompilation(json, requested, indexes), code('INCOMPLETE_PROFILE'));
    }
});

test('rejects configured index evidence conflicting with compiler or source profile URLs', () => {
    const evidence = { id: 'vendor:avr', version: '1.8.6', indexUrl: 'https://other.example/index.json' };
    assert.throws(() => parseProfileCompilation(output({}, { build_platform: { id: evidence.id, version: evidence.version, package_url: indexUrl } }),
        target(), [evidence]), code('INCOMPLETE_PROFILE'));
    const requested = target({ resolvedProfile: 'stable', declaredDependencies: {
        platforms: [{ id: evidence.id, version: evidence.version, indexUrl }], libraries: [], issues: [],
    } });
    assert.throws(() => parseProfileCompilation(output({}, { build_platform: { id: evidence.id, version: evidence.version } }),
        requested, [evidence]), code('INCOMPLETE_PROFILE'));
});

test('rejects incomplete, inconsistent, or unsupported platform evidence', () => {
    for (const builder of [
        { board_platform: null }, { build_platform: null }, { board_platform: { ...platform, version: '' } },
        { build_platform: { ...platform, version: '1.8.5' } },
        { build_platform: { id: 'vendor:avr', version: '1.8.6', package_url: 'file:///package.json' } },
        { build_platform: { id: 'vendor:avr', version: '1.8.6', package_url: 'https://user:secret@example.com/index.json' } },
    ]) { assert.throws(() => parseProfileCompilation(output({}, builder), target()), code('INCOMPLETE_PROFILE')); }
    assert.throws(() => parseProfileCompilation(output({}, { build_platform: { id: 'vendor:avr', version: '1.8.6' } }), target()),
        code('PROFILE_INDEX_UNAVAILABLE'));
    for (const platforms of [
        [{ platform: 'arduino:avr (1.8.5)' }], [{ platform: 'arduino:avr' }],
        [{ platform: 'arduino:samd (1.8.6)' }], [{ platform: 'arduino:avr (1.8.6)', platform_index_url: indexUrl }],
        [{ platform: 'arduino:avr (1.8.6)' }, { platform: 'arduino:avr (1.8.6)' }],
    ]) { assert.throws(() => parseProfileCompilation(output({ platforms }), target()), code('INCOMPLETE_PROFILE')); }
});

test('rejects compiler platform evidence conflicting with declared source pins or URLs', () => {
    for (const declared of [
        { id: 'arduino:avr', version: '1.8.5' },
        { id: 'arduino:avr', version: '1.8.6', indexUrl: 'https://other.example/index.json' },
    ]) {
        const requested = target({ resolvedProfile: 'stable', declaredDependencies: { platforms: [declared], libraries: [], issues: [] } });
        assert.throws(() => parseProfileCompilation(output({}, { board_platform: { ...platform, package_url: indexUrl },
            build_platform: { ...platform, package_url: indexUrl } }), requested), code('INCOMPLETE_PROFILE'));
    }
});

test('rejects missing or mismatched indexed pins and unknown library origins', () => {
    for (const libraries of [[], ['Display (1.0.0)'], ['Other (2.0.0)'], ['Display'], [{ dir: '../Display' }],
        ['Display (2.0.0)', 'Display (2.0.0)']]) {
        assert.throws(() => parseProfileCompilation(output({ libraries }, { used_libraries: [
            { name: 'Display', version: '2.0.0', location: 'user' },
        ] }), target()), code('INCOMPLETE_PROFILE'));
    }
    for (const library of [
        { name: 'Display', version: '2.0.0', location: 'unmanaged' },
        { name: 'Display', version: '2.0.0', location: 'ide' },
        { name: 'Display', location: 'user' }, { name: 'Display', version: '2.0.0' },
        { name: 'Wire', location: 'platform', container_platform: 'arduino:avr@1.8.5' },
        { name: 'Wire', location: 'ref-platform' },
    ]) { assert.throws(() => parseProfileCompilation(output({}, { used_libraries: [library] }), target()), code('INCOMPLETE_PROFILE')); }
});

test('does not infer indexed origin from ambiguous source-profile metadata', () => {
    const builder = { used_libraries: [{ name: 'Display', version: '2.0.0', location: 'profile' }] };
    assert.throws(() => parseProfileCompilation(output({}, builder), target()), code('INCOMPLETE_PROFILE'));
    for (const libraries of [
        [{ kind: 'local' as const, directory: '../Display' }],
        [{ kind: 'index' as const, name: 'Display', version: '1.0.0' }],
    ]) {
        const requested = target({ resolvedProfile: 'stable', declaredDependencies: { platforms: [], libraries, issues: [] } });
        assert.throws(() => parseProfileCompilation(output({}, builder), requested), code('INCOMPLETE_PROFILE'));
    }
    const requested = target({ resolvedProfile: 'stable', declaredDependencies: {
        platforms: [], libraries: [], issues: [{ code: 'UNSUPPORTED_DEPENDENCY', message: 'Unsupported dependency' }],
    } });
    assert.throws(() => parseProfileCompilation(output({}, builder), requested), code('INCOMPLETE_PROFILE'));
});

test('retains failed compilation logs without accepting a profile or inventing dependencies', () => {
    const result = parseProfileCompilation(output({}, {}, { success: false, error: 'Build failed', compiler_err: 'sketch.ino:2: error: expected ;', profile_out: undefined }), target());
    assert.equal(result.success, false);
    assert.equal(result.error, 'Build failed');
    assert.equal(result.stderr, 'sketch.ino:2: error: expected ;');
    assert.equal(result.profile, undefined);
});

test('compiler logs remain available when successful compilation has rejected profile evidence', () => {
    const json = output({}, {}, { profile_out: undefined, compiler_err: 'Warning from the compiler' });
    const logs = readProfileCompilationOutput(json);
    assert.equal(logs.success, true);
    assert.equal(logs.stdout, 'Compiled successfully\n');
    assert.equal(logs.stderr, 'Warning from the compiler');
    assert.equal(logs.profile, undefined);
    assert.throws(() => parseProfileCompilation(json, target()), code('INCOMPLETE_PROFILE'));
});

test('rejects malformed JSON, missing fields, excessive output, and contradictory success', () => {
    for (const invalid of ['not JSON', '{}', '[]', '{"success":true,"compiler_out":[]}', output({}, {}, { compiler_err: null })]) {
        assert.throws(() => parseProfileCompilation(invalid, target()), code('INVALID_CLI_OUTPUT'));
    }
    assert.throws(() => parseProfileCompilation(' '.repeat(MAX_PROFILE_COMPILE_OUTPUT_BYTES + 1), target()), code('PROFILE_OUTPUT_LIMIT'));
    assert.throws(() => parseProfileCompilation(output({}, {}, { error: 'Build failed' }), target()), code('INCOMPLETE_PROFILE'));
    assert.throws(() => parseProfileCompilation(output({}, {}, { builder_result: null }), target()), code('INCOMPLETE_PROFILE'));
});

test('rejects unsafe, oversized, incomplete, or ambiguous generated YAML', () => {
    for (const profile_out of [undefined, '', ' '.repeat(MAX_PROFILE_DUMP_BYTES + 1),
        'profiles: { uno: { fqbn: arduino:avr:uno }, uno: {} }',
        'profiles: { uno: &board { fqbn: arduino:avr:uno }, copy: *board }',
        'profiles: { uno: !custom { fqbn: arduino:avr:uno } }',
        'profiles: {}', 'profiles: { one: {}, two: {} }', 'profiles: { uno: {} }\n---\nprofiles: {}',
        'profiles: { uno: { fqbn: arduino:avr:uno } }\ndefault_profile: uno',
    ]) { assert.throws(() => parseProfileCompilation(output({}, {}, { profile_out }), target()), code('INCOMPLETE_PROFILE')); }
    assert.throws(() => parseProfileCompilation(output({ build_properties: ['compiler.extra_flags=-DTEST'] }), target()), code('INCOMPLETE_PROFILE'));
    assert.throws(() => parseProfileCompilation(output({ port: 'COM8' }), target()), code('INCOMPLETE_PROFILE'));
});
