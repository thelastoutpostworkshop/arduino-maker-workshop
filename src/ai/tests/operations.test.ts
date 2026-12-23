import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AiBridgeError, AiDiscoveryQuery, AiOperationResult, AiToolInput, AiToolName, ProjectInspection, SerialCaptureRequest, SerialMonitorResult, UploadRequest, UploadResult, ProfileMutationResult, ProfileSelectionResult } from '../contracts';
import { AiOperationDependencies, createAiOperationHandler } from '../operations';
import type { FirmwareTestResult } from '../firmwareTests';
import { FirmwareTestHistory } from '../firmwareTestHistory';
import { FirmwareAnalyzer } from '../firmwareAnalysis';
import { CompileLogStore } from '../compileLog';
import { collectSensitiveValues, redactForAssistant, redactText } from '../redaction';
import type { BacktraceDecodeResult } from '../backtrace';
import type { LibraryInstallationResult } from '../libraryInstallation';
import type { SerialCaptureResult } from '../serialCapture';
import type { ResetSerialCaptureResult } from '../resetSerialCapture';

function fixture(overrides: Partial<AiOperationDependencies> = {}) {
    const target: ProjectInspection = {
        schemaVersion: 1, sketchPath: '/sketch', sketchName: 'sketch', configurationPath: '/sketch/.vscode/arduino.json',
        fqbn: 'arduino:avr:uno', buildPath: '/sketch/build', buildProperties: ['build.extra_flags=-DWIFI_PASSWORD="private password"'],
        compileArgs: ['compile', '--build-property', 'build.extra_flags=-DWIFI_PASSWORD="private password"'], fingerprint: 'initial', buildFingerprint: 'initial', canCompile: true, issues: [],
        availableProfiles: [], declaredDependencies: { platforms: [], libraries: [], issues: [] },
    };
    let compiles = 0;
    let invalidated = 0;
    const result = (): AiOperationResult => ({
        schemaVersion: 1, operationId: 'operation-1', status: 'success', target, exitCode: 0,
        stdout: 'value private password', stderr: '', truncated: false, durationMs: 1, cliVersion: 'test',
        dependencies: { status: 'available', libraries: [{ name: 'Sensor', version: '1.0.0', path: '/libraries/private password' }],
            platforms: [{ id: 'arduino:avr', version: '1.8.6', path: '/arduino/avr' }], notes: [] },
        diagnostics: { status: 'available', items: [{ severity: 'warning', message: 'value private password', file: '/sketch/sketch.ino', line: 4 }], notes: [] },
        memory: { status: 'available', flash: { usedBytes: 100, maxBytes: 1000, percent: 10 }, ram: { usedBytes: 20, maxBytes: 200, percent: 10 }, notes: [] },
        artifacts: { status: 'available', files: [{ path: '/sketch/build/sketch.ino.elf', relativePath: 'sketch.ino.elf', kind: 'elf', sizeBytes: 42 }], notes: [] },
    });
    const dependencies: AiOperationDependencies = {
        compileLogs: new CompileLogStore(),
        firmwareAnalyzer: new FirmwareAnalyzer(), firmwareHistory: new FirmwareTestHistory(),
        firmwareWritesEnabled: () => false,
        firmwareTests: async () => { throw new Error('Unexpected hardware test.'); },
        isTrusted: () => true, activeSketchPath: () => '/sketch', isReady: () => true,
        inspect: () => target, cliInfo: () => ({ executable: '/tools/arduino-cli', version: 'test' }),
        hasUnsavedSketchDocuments: () => false, revision: () => 0,
        unsavedCompileInput: () => undefined, compileRevision: () => ({ revision: 0 }),
        compile: async (_target, _signal, _progress, checkCurrent) => {
            compiles++;
            const message = checkCurrent();
            if (!message) { return result(); }
            invalidated++;
            return { ...result(), status: 'failed', error: { code: 'STALE_INPUT', message } };
        },
        decode: async () => { throw new Error('Unexpected decoder invocation.'); },
        install: async () => { throw new Error('Unexpected library installation.'); },
        installPlatform: async () => { throw new Error('Unexpected platform installation.'); },
        capture: async () => { throw new Error('Unexpected serial capture.'); },
        resetCapture: async () => { throw new Error('Unexpected reset and capture.'); },
        startMonitor: async () => { throw new Error('Unexpected monitor start.'); },
        stopMonitor: async () => { throw new Error('Unexpected monitor stop.'); },
        createProfile: async () => { throw new Error('Unexpected profile creation.'); },
        duplicateProfile: async () => { throw new Error('Unexpected profile duplication.'); },
        selectProfile: async () => { throw new Error('Unexpected profile selection.'); },
        upload: async () => { throw new Error('Unexpected firmware upload.'); },
        discover: async () => ({ boards: [], password: 'hidden' }),
        query: async () => ({ installed_libraries: [] }),
        ...overrides,
    };
    return { target, dependencies, handler: createAiOperationHandler(dependencies), compiles: () => compiles, invalidated: () => invalidated };
}

function call(f: ReturnType<typeof fixture>, tool: Parameters<typeof f.handler>[0] = 'compile_sketch', signal = new AbortController().signal) {
    return f.handler(tool, { sketchPath: '/sketch' }, signal, () => {});
}

const testPort = { sketchPath: '/sketch', port: 'COM7', baudRate: 115200 };
const testInput = { ...testPort, firmware: 'demo', build: 'one', name: 'touch', params: { x: 12, y: 34 } };
function runHardware(f: ReturnType<typeof fixture>, args: AiToolInput = testInput) {
    return f.handler('run_firmware_test', args, new AbortController().signal, () => {});
}

test('test requests require explicit global consent and the guard checks it again before every write', async () => {
    let allowed = false, started = 0;
    const f = fixture({
        firmwareWritesEnabled: () => allowed,
        firmwareTests: async (_target, _request, _signal, _progress, guard) => {
            started++;
            guard();
            await assert.rejects(call(f), code('BUSY'));
            allowed = false;
            guard();
            throw new Error('Lost permission before writing');
        },
    });
    await assert.rejects(runHardware(f), code('FIRMWARE_TESTS_DISABLED'));
    assert.equal(started, 0);
    allowed = true;
    await assert.rejects(runHardware(f), code('FIRMWARE_TESTS_DISABLED'));
    assert.equal(started, 1);
    await call(f);
    assert.equal(f.compiles(), 1);
    await assert.rejects(runHardware(fixture({ isTrusted: () => false })), code('WORKSPACE_UNTRUSTED'));
});

test('a board change during a suite invalidates the next write', async () => {
    let revision = 0;
    const f = fixture({ revision: () => revision, firmwareWritesEnabled: () => true,
        firmwareTests: async (_target, _request, _signal, _progress, guard) => {
            revision++;
            guard();
            throw new Error('Changed board should stop the suite');
        } });
    f.dependencies.inspect = () => ({ ...f.target, fqbn: revision ? 'esp32:esp32:esp32' : f.target.fqbn });
    await assert.rejects(runHardware(f), code('STALE_INPUT'));
});

test('passive discovery needs no write permission and firmware results redact sensitive fields', async () => {
    const f = fixture({ firmwareTests: async (_target, request, _signal, _progress, guard) => {
        guard();
        assert.deepEqual(request, { port: 'COM7', baudRate: 115200, timeoutMs: 30000, tests: [] });
        return { schemaVersion: 1, status: 'success', port: request.port, baudRate: request.baudRate,
            firmware: 'demo', build: 'one', tests: ['touch'], results: [], counts: { passed: 0, failed: 0, skipped: 0 },
            complete: true, startedAt: '', completedAt: '', durationMs: 1, notes: ['private password'] };
    } });
    const result = await f.handler('list_firmware_tests', testPort, new AbortController().signal, () => {}) as FirmwareTestResult;
    assert.deepEqual(result.tests, ['touch']);
    assert.doesNotMatch(JSON.stringify(result), /private password/);
});

test('only matching completed runs on distinct builds become hardware regression baselines', async () => {
    let value = 12, complete = true;
    const f = fixture({ firmwareWritesEnabled: () => true, firmwareTests: async (_target, request) => ({
        schemaVersion: 1, status: 'success', port: request.port, baudRate: request.baudRate,
        firmware: request.firmware, build: request.build, tests: ['touch'],
        results: [{ name: 'touch', status: 'passed', metrics: { elapsed_us: value, label: 'value' }, durationMs: 1 }],
        counts: { passed: 1, failed: 0, skipped: 0 }, complete, startedAt: '', completedAt: '', durationMs: 1, notes: [],
    }) });
    const run = async (build: string, params = testInput.params) => {
        const result = await runHardware(f, { ...testInput, build, params }) as { comparison?: ReturnType<FirmwareTestHistory['compare']> };
        return result.comparison;
    };
    assert.equal(await run('a'), undefined);
    complete = false;
    value = 111;
    assert.equal(await run('interrupted'), undefined);
    complete = true;
    value = 9;
    assert.equal(await run('b', { x: 13, y: 34 }), undefined);
    const comparison = await run('b', { y: 34, x: 12 });
    assert.equal(comparison?.previousBuild, 'a');
    assert.deepEqual(comparison?.tests[0].changes, [{ metric: 'elapsed_us', previous: 12, current: 9, delta: -3 }]);
    assert.deepEqual(await run('b'), comparison);
    f.dependencies.firmwareHistory.clear();
    assert.equal(await run('c'), undefined);
});

test('analysis blocks unsaved documents and rejects changes before returning results', async () => {
    const f = fixture({ hasUnsavedSketchDocuments: () => true });
    await assert.rejects(call(f, 'analyze_firmware'), code('UNSAVED_DOCUMENTS'));
    let revision = 1;
    const stale = fixture({ revision: () => revision, firmwareAnalyzer: { analyze: async options => {
        assert.equal(options.limit, 20);
        assert.deepEqual(options.symbols, []);
        revision++;
        options.assertCurrent();
        throw new Error('A changed build should be rejected');
    } } });
    await assert.rejects(call(stale, 'analyze_firmware'), code('STALE_INPUT'));
});

function profileResult(action: 'create' | 'duplicate', name = 'release'): ProfileMutationResult {
    return { schemaVersion: 1, action, status: 'success', profileName: name, profilePath: '/sketch/sketch.yaml',
        fqbn: 'arduino:avr:uno', dependencies: { platforms: [{ id: 'arduino:avr', version: '1.8.6' }], libraries: [], issues: [] },
        compiled: action === 'create', durationMs: 10, notes: ['value private password'] };
}

function selectionResult(): ProfileSelectionResult {
    return { schemaVersion: 1, action: 'select', status: 'success', profileName: 'release', previousProfile: 'debug',
        profilePath: '/sketch/sketch.yaml', configurationPath: '/sketch/.vscode/arduino.json', fqbn: 'arduino:avr:uno',
        changed: true, durationMs: 1, notes: ['value private password'] };
}

test('profile edits reject dirty, busy, untrusted and stale contexts before touching the file', async () => {
    const input = { sketchPath: '/sketch', profile: 'dev', makeDefault: true };
    let busy = true, dirty = false, trusted = true, revision = 1;
    const f = fixture({ isProfileEditBusy: () => busy, isTrusted: () => trusted, revision: () => revision,
        hasUnsavedSketchDocuments: () => dirty });
    f.target.resolvedProfile = 'dev';
    f.target.profilePath = '/sketch/sketch.yaml';
    const preview = (progress = () => {}) => f.handler('preview_build_profile_changes', input, new AbortController().signal, progress);
    await assert.rejects(preview(), code('BUSY'));
    busy = false;
    dirty = true;
    await assert.rejects(preview(), code('UNSAVED_DOCUMENTS'));
    dirty = false;
    await assert.rejects(preview(() => { revision++; }), code('STALE_INPUT'));
    trusted = false;
    await assert.rejects(preview(), code('WORKSPACE_UNTRUSTED'));
    trusted = true;
    await assert.rejects(f.handler('update_build_profile', {
        sketchPath: input.sketchPath, profile: input.profile, previewId: '12345678-1234-1234-1234-123456789012',
    }, new AbortController().signal, () => {}), code('STALE_PREVIEW'));
    await call(f, 'list_ports');
    assert.equal(f.compiles(), 0);
});

test('profile selection routes the exact requested profile without CLI and preserves its committed result', async () => {
    let revision = 0, selections = 0;
    const inspected: (string | undefined)[] = [];
    const controller = new AbortController();
    const f = fixture({ isReady: () => false, revision: () => revision,
        cliInfo: () => { throw new Error('Selection must not consult the CLI.'); },
        selectProfile: async (target, request, _signal, progress, guard) => {
            selections++;
            assert.equal(target.resolvedProfile, 'release');
            assert.deepEqual(request, { profile: 'release' });
            guard();
            progress({ message: 'Selecting the profile...' });
            revision++;
            f.target.fingerprint = 'selected';
            controller.abort();
            return selectionResult();
        } });
    f.target.selectedProfile = 'debug';
    f.dependencies.inspect = input => { inspected.push(input.profile); return { ...f.target, resolvedProfile: input.profile }; };
    const result = await f.handler('select_build_profile', { sketchPath: '/sketch', profile: 'release' }, controller.signal, () => {}) as ProfileSelectionResult;
    assert.equal(result.status, 'success');
    assert.equal(result.changed, true);
    assert.equal(result.previousProfile, 'debug');
    assert.equal(selections, 1);
    assert.ok(inspected.every(profile => profile === 'release'));
    assert.doesNotMatch(JSON.stringify(result), /private password/);
    assert.equal(f.compiles(), 0);
    assert.equal(f.invalidated(), 0);
});

test('profile selection rejects missing or unusable profiles and unsaved documents before dispatch', async () => {
    const input = { sketchPath: '/sketch', profile: 'release' };
    const missing = fixture();
    await assert.rejects(missing.handler('select_build_profile', input, new AbortController().signal, () => {}), code('PROFILE_NOT_FOUND'));
    const invalid = fixture(); invalid.target.resolvedProfile = 'release'; invalid.target.canCompile = false;
    await assert.rejects(invalid.handler('select_build_profile', input, new AbortController().signal, () => {}), code('INVALID_TARGET'));
    const dirty = fixture({ hasUnsavedSketchDocuments: () => true }); dirty.target.resolvedProfile = 'release';
    await assert.rejects(dirty.handler('select_build_profile', input, new AbortController().signal, () => {}), code('UNSAVED_DOCUMENTS'));
});

test('profile selection guards context before commit and releases its shared lock after rejection', async () => {
    for (const change of ['trust', 'sketch', 'dirty', 'revision', 'fingerprint', 'cancel']) {
        let trusted = true, active = '/sketch', dirty = false, revision = 0;
        const controller = new AbortController();
        const f = fixture({ isTrusted: () => trusted, activeSketchPath: () => active, hasUnsavedSketchDocuments: () => dirty,
            revision: () => revision, selectProfile: async (_target, _request, _signal, _progress, guard) => {
                if (change === 'trust') { trusted = false; }
                if (change === 'sketch') { active = '/other'; }
                if (change === 'dirty') { dirty = true; }
                if (change === 'revision') { revision++; }
                if (change === 'fingerprint') { f.target.fingerprint = 'changed'; }
                if (change === 'cancel') { controller.abort(); }
                guard();
                throw new Error('Changed context must not commit.');
            } });
        f.target.resolvedProfile = 'release';
        f.dependencies.inspect = () => ({ ...f.target });
        await assert.rejects(f.handler('select_build_profile', { sketchPath: '/sketch', profile: 'release' }, controller.signal, () => {}),
            code(change === 'trust' ? 'WORKSPACE_UNTRUSTED' : change === 'dirty' ? 'UNSAVED_DOCUMENTS' : change === 'cancel' ? 'CANCELED' : 'STALE_INPUT'));
        trusted = true; active = '/sketch'; dirty = false;
        await call(f, 'list_ports');
    }
});

test('profile selection excludes competing operations until its commit completes', async () => {
    let finish!: () => void;
    const f = fixture({ selectProfile: async (_target, _request, _signal, _progress, guard) => {
        await new Promise<void>(resolve => { finish = resolve; });
        guard();
        return selectionResult();
    } });
    f.target.resolvedProfile = 'release';
    const input = { sketchPath: '/sketch', profile: 'release' };
    const pending = f.handler('select_build_profile', input, new AbortController().signal, () => {});
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    await assert.rejects(f.handler('select_build_profile', input, new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('duplicate_build_profile', { sketchPath: '/sketch', name: 'copy', sourceProfile: 'release' }, new AbortController().signal, () => {}), code('BUSY'));
    finish();
    assert.equal((await pending as ProfileSelectionResult).status, 'success');
    await call(f, 'list_ports');
});

test('profile creation routes the explicit source and preserves a committed result after its own YAML change', async () => {
    let revision = 0, creates = 0;
    const seenProfiles: (string | undefined)[] = [];
    const controller = new AbortController();
    const f = fixture({ revision: () => revision, createProfile: async (target, request, _signal, progress, guard) => {
        creates++;
        assert.equal(target.resolvedProfile, 'debug');
        assert.deepEqual(request, { name: 'release' });
        guard();
        progress({ message: 'Saving profile...' });
        // An intentional YAML write changes the inspection and revision. Cancellation
        // at this completion boundary cannot undo the already saved profile.
        revision++;
        f.target.fingerprint = 'saved';
        controller.abort();
        return profileResult('create');
    } });
    f.target.resolvedProfile = 'debug';
    f.dependencies.inspect = input => { seenProfiles.push(input.profile); return { ...f.target }; };
    const result = await f.handler('create_build_profile', { sketchPath: '/sketch', name: 'release', profile: 'debug' },
        controller.signal, () => {}) as ProfileMutationResult;
    assert.equal(result.status, 'success');
    assert.equal(result.compiled, true);
    assert.equal(creates, 1);
    assert.ok(seenProfiles.every(profile => profile === 'debug'));
    assert.doesNotMatch(JSON.stringify(result), /private password/);
    assert.equal(f.invalidated(), 0);
});

test('profile duplication inspects its explicit source without compiling or requiring CLI readiness', async () => {
    const selected: (string | undefined)[] = [];
    const f = fixture({ isReady: () => false, duplicateProfile: async (target, request, _signal, _progress, guard) => {
        guard();
        assert.equal(target.resolvedProfile, 'source');
        assert.deepEqual(request, { name: 'copy', sourceProfile: 'source' });
        return { ...profileResult('duplicate', 'copy'), sourceProfile: 'source' };
    } });
    f.target.canCompile = false;
    f.target.selectedProfile = 'missing-selection';
    f.dependencies.inspect = input => { selected.push(input.profile); return { ...f.target, resolvedProfile: input.profile }; };
    const result = await f.handler('duplicate_build_profile', { sketchPath: '/sketch', name: 'copy', sourceProfile: 'source' },
        new AbortController().signal, () => {}) as ProfileMutationResult;
    assert.equal(result.status, 'success');
    assert.equal(result.compiled, false);
    assert.equal(result.sourceProfile, 'source');
    assert.ok(selected.every(profile => profile === 'source'));
    assert.equal(f.compiles(), 0);
    assert.equal(f.invalidated(), 0);
});

test('profile mutation rejects unavailable targets and unsaved documents before invoking the backend', async () => {
    const input = { sketchPath: '/sketch', name: 'release' };
    const dirty = fixture({ hasUnsavedSketchDocuments: () => true });
    await assert.rejects(dirty.handler('create_build_profile', input, new AbortController().signal, () => {}), code('UNSAVED_DOCUMENTS'));
    const invalid = fixture(); invalid.target.canCompile = false;
    await assert.rejects(invalid.handler('create_build_profile', input, new AbortController().signal, () => {}), code('INVALID_TARGET'));
    await assert.rejects(invalid.handler('duplicate_build_profile', { ...input, sourceProfile: 'absent' },
        new AbortController().signal, () => {}), code('PROFILE_NOT_FOUND'));
    const unavailable = fixture({ isReady: () => false });
    await assert.rejects(unavailable.handler('create_build_profile', input, new AbortController().signal, () => {}), code('CLI_NOT_READY'));
});

test('profile mutation guards reject context changes before saving and release their operation lock', async () => {
    for (const change of ['trust', 'sketch', 'toolchain', 'dirty', 'revision', 'fingerprint', 'cancel']) {
        let trusted = true, active = '/sketch', version = '1', dirty = false, revision = 0;
        const controller = new AbortController();
        const f = fixture({ isTrusted: () => trusted, activeSketchPath: () => active, hasUnsavedSketchDocuments: () => dirty,
            revision: () => revision, cliInfo: () => ({ executable: '/cli', version }), createProfile: async (_target, _request, _signal, _progress, guard) => {
                if (change === 'trust') { trusted = false; }
                if (change === 'sketch') { active = '/other'; }
                if (change === 'toolchain') { version = '2'; }
                if (change === 'dirty') { dirty = true; }
                if (change === 'revision') { revision++; }
                if (change === 'fingerprint') { f.target.fingerprint = 'changed'; }
                if (change === 'cancel') { controller.abort(); }
                guard();
                throw new Error('A changed context must not reach the save.');
            } });
        f.dependencies.inspect = () => ({ ...f.target });
        await assert.rejects(f.handler('create_build_profile', { sketchPath: '/sketch', name: 'release' }, controller.signal, () => {}),
            code(change === 'trust' ? 'WORKSPACE_UNTRUSTED' : change === 'dirty' ? 'UNSAVED_DOCUMENTS' : change === 'cancel' ? 'CANCELED' : 'STALE_INPUT'));
        trusted = true; active = '/sketch'; dirty = false;
        await call(f, 'list_ports');
    }
});

test('profile creation holds the shared operation guard and preserves failed compilation diagnostics', async () => {
    let finish!: () => void;
    const f = fixture({ createProfile: async () => {
        await new Promise<void>(resolve => { finish = resolve; });
        return { ...profileResult('create'), status: 'failed', compiled: false,
            error: { code: 'COMPILE_FAILED', message: 'Build failed private password' },
            compilation: { status: 'failed', exitCode: 1, stdout: 'value private password', stderr: 'Compiler error', truncated: false, durationMs: 5 } };
    } });
    const pending = f.handler('create_build_profile', { sketchPath: '/sketch', name: 'release' }, new AbortController().signal, () => {});
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    await assert.rejects(f.handler('duplicate_build_profile', { sketchPath: '/sketch', name: 'copy', sourceProfile: 'source' },
        new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('select_build_profile', { sketchPath: '/sketch', profile: 'source' },
        new AbortController().signal, () => {}), code('BUSY'));
    finish();
    const result = await pending as ProfileMutationResult;
    assert.equal(result.status, 'failed');
    assert.equal(result.compilation?.exitCode, 1);
    assert.equal(result.compilation?.stderr, 'Compiler error');
    assert.doesNotMatch(JSON.stringify(result), /private password/);
    await call(f, 'list_ports');
});

function monitored(action: 'start' | 'stop', port = 'COM8'): SerialMonitorResult {
    return { schemaVersion: 1, action, status: 'success', port, ...(action === 'start' ? { baudRate: 115200 } : {}),
        monitorState: action === 'start' ? 'running' : 'stopped', pending: false,
        startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:00.010Z', durationMs: 10,
        notes: ['value private password'] };
}

test('Serial Monitor tools route explicit settings without requiring a board or modifying builds', async () => {
    let revision = 0, starts = 0, stops = 0;
    const f = fixture({ revision: () => revision, hasUnsavedSketchDocuments: () => true,
        startMonitor: async (target, request, _signal, progress, assertCurrent) => {
            assert.equal(target, f.target);
            assert.deepEqual(request, { port: 'COM8', baudRate: 115200 });
            revision++;
            assertCurrent();
            starts++;
            progress({ message: 'Starting visible monitor' });
            return monitored('start');
        }, stopMonitor: async (_target, request, _signal, _progress, assertCurrent) => {
            assert.deepEqual(request, { port: 'COM8' });
            assertCurrent();
            stops++;
            return monitored('stop');
        }, discover: async () => assert.fail('Monitor backend owns discovery; stop does not require it.') });
    f.target.fqbn = undefined;
    f.target.canCompile = false;
    const progress: string[] = [];
    const start = await f.handler('start_serial_monitor', { sketchPath: '/sketch', port: 'COM8', baudRate: 115200 },
        new AbortController().signal, value => progress.push(value.message)) as SerialMonitorResult;
    const stop = await f.handler('stop_serial_monitor', { sketchPath: '/sketch', port: 'COM8' },
        new AbortController().signal, () => {}) as SerialMonitorResult;
    assert.equal(start.monitorState, 'running');
    assert.equal(stop.monitorState, 'stopped');
    assert.deepEqual(start.notes, ['value <redacted>']);
    assert.deepEqual(progress, ['Starting visible monitor']);
    assert.equal(starts, 1); assert.equal(stops, 1);
    assert.equal(f.compiles(), 0); assert.equal(f.invalidated(), 0);
});

test('Serial Monitor stop does not require CLI readiness while start does', async () => {
    const f = fixture({ isReady: () => false, stopMonitor: async (_target, request, _signal, _progress, guard) => {
        guard(); return { ...monitored('stop', request.port), monitorState: 'not_running' };
    } });
    const result = await f.handler('stop_serial_monitor', { sketchPath: '/sketch', port: 'COM8' },
        new AbortController().signal, () => {}) as SerialMonitorResult;
    assert.equal(result.monitorState, 'not_running');
    await assert.rejects(f.handler('start_serial_monitor', { sketchPath: '/sketch', port: 'COM8', baudRate: 115200 },
        new AbortController().signal, () => {}), code('CLI_NOT_READY'));
});

test('Serial Monitor completion preserves observed state when trust, context or cancellation changes', async () => {
    for (const change of ['trust', 'sketch', 'toolchain', 'cancel']) {
        let trusted = true, active = '/sketch', version = '1';
        const controller = new AbortController();
        const f = fixture({ isTrusted: () => trusted, activeSketchPath: () => active,
            cliInfo: () => ({ executable: '/tools/cli', version }), startMonitor: async () => {
                if (change === 'trust') { trusted = false; }
                if (change === 'sketch') { active = '/other'; }
                if (change === 'toolchain') { version = '2'; }
                if (change === 'cancel') { controller.abort(); }
                return monitored('start');
            } });
        const result = await f.handler('start_serial_monitor', { sketchPath: '/sketch', port: 'COM8', baudRate: 115200 },
            controller.signal, () => {}) as SerialMonitorResult;
        assert.equal(result.status, change === 'cancel' ? 'canceled' : 'failed');
        assert.equal(result.monitorState, 'running');
        assert.equal(result.pending, false);
        assert.match(result.notes.join(' '), /may still be active/);
        assert.doesNotMatch(JSON.stringify(result), /private password/);
    }
});

test('Serial Monitor operations preserve shared locking, pending uncertainty and backend failures', async () => {
    let finish!: () => void, starts = 0;
    const f = fixture({ startMonitor: async () => {
        starts++;
        await new Promise<void>(resolve => { finish = resolve; });
        return { ...monitored('start'), status: 'canceled', monitorState: 'unknown', pending: true,
            error: { code: 'CANCELED', message: 'Monitor start is still settling.' } };
    } });
    const input = { sketchPath: '/sketch', port: 'COM8', baudRate: 115200 };
    const pending = f.handler('start_serial_monitor', input, new AbortController().signal, () => {});
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    await assert.rejects(f.handler('stop_serial_monitor', { sketchPath: '/sketch', port: 'COM8' }, new AbortController().signal, () => {}), code('BUSY'));
    finish();
    const result = await pending as SerialMonitorResult;
    assert.equal(result.pending, true); assert.equal(result.monitorState, 'unknown'); assert.equal(starts, 1);
    // The backend retains its independent shared port lock until its late API work settles.
    f.dependencies.startMonitor = async () => { throw new AiBridgeError('BUSY', 'Late monitor operation is pending.'); };
    await assert.rejects(f.handler('start_serial_monitor', input, new AbortController().signal, () => {}), code('BUSY'));
    f.dependencies.startMonitor = async () => { throw new AiBridgeError('SERIAL_MONITOR_UNAVAILABLE', 'Serial Monitor is unavailable.'); };
    await assert.rejects(f.handler('start_serial_monitor', input, new AbortController().signal, () => {}), code('SERIAL_MONITOR_UNAVAILABLE'));
    await call(f, 'list_ports');
});

function code(expected: string) {
    return (error: unknown) => error instanceof AiBridgeError && error.code === expected;
}

test('context is observational and redacts internal compile properties and arguments', async () => {
    const f = fixture({ isReady: () => false, compile: async () => { throw new Error('must not execute'); } });
    const context = await call(f, 'get_project_context') as { ready: boolean };
    assert.equal(context.ready, false);
    assert.ok(!JSON.stringify(context).includes('private password'));
    assert.ok(JSON.stringify(context).includes('<redacted>'));
    assert.equal(f.compiles(), 0);
});

test('backend allowlist, trust, readiness, scope and pre-cancellation reject before execution', async () => {
    await assert.rejects(call(fixture(), 'upload' as never), code('TOOL_NOT_ALLOWED'));
    await assert.rejects(call(fixture({ isTrusted: () => false }), 'get_project_context'), code('WORKSPACE_UNTRUSTED'));
    await assert.rejects(call(fixture({ isReady: () => false })), code('CLI_NOT_READY'));
    await assert.rejects(call(fixture({ activeSketchPath: () => undefined })), code('NO_ACTIVE_SKETCH'));
    const abort = new AbortController(); abort.abort();
    await assert.rejects(call(fixture(), 'compile_sketch', abort.signal), code('CANCELED'));
});

test('discovery returns sanitized structured data without starting compilation', async () => {
    const f = fixture();
    assert.deepEqual(await call(f, 'list_ports'), { boards: [], password: '<redacted>' });
    assert.equal(f.compiles(), 0);
});

test('dependency inventory uses fixed queries, selected declarations and no compilation', async () => {
    const queried: string[] = [];
    const f = fixture({
        discover: async (kind) => {
            queried.push(kind);
            return kind === 'cores' ? { platforms: [{ id: 'arduino:avr', installed_version: '1.8.6' }] }
                : { installed_libraries: [{ library: { name: 'ArduinoJson', version: '7.3.0', properties: { secret: 'hidden' } } }] };
        },
    });
    f.target.resolvedProfile = 'release';
    f.target.declaredDependencies.libraries = [{ kind: 'index', name: 'ArduinoJson', version: '7.3.0' }];
    const inspect = f.dependencies.inspect;
    f.dependencies.inspect = (input, activePath) => {
        assert.equal(input.profile, 'release');
        return inspect(input, activePath);
    };
    const report = await f.handler('list_dependencies', { sketchPath: '/sketch', profile: 'release' }, new AbortController().signal, () => {}) as {
        profile: string; comparison: { libraries: { status: string }[] }; buildResolved: { status: string };
    };
    assert.deepEqual(queried, ['cores', 'libraries']);
    assert.equal(report.profile, 'release');
    assert.equal(report.comparison.libraries[0].status, 'installed');
    assert.equal(report.buildResolved.status, 'not_reported');
    assert.doesNotMatch(JSON.stringify(report), /hidden|properties/);
    assert.equal(f.compiles(), 0);
});

test('dependency inventory is available before a compilable board is selected', async () => {
    const f = fixture({ discover: async kind => kind === 'cores' ? { platforms: [] } : { installed_libraries: [] } });
    f.target.canCompile = false;
    f.target.issues = [{ code: 'BOARD_REQUIRED', message: 'Select a board.' }];
    const report = await call(f, 'list_dependencies') as { installed: { complete: boolean }; declared: unknown };
    assert.equal(report.installed.complete, true);
    assert.deepEqual(report.declared, { platforms: [], libraries: [], issues: [] });
    assert.equal(f.compiles(), 0);
});

test('dependency inventory enforces readiness, trust and pre-cancellation before queries', async () => {
    const noQueries = async () => { assert.fail('Inventory must not run'); };
    await assert.rejects(call(fixture({ discover: noQueries, isReady: () => false }), 'list_dependencies'), code('CLI_NOT_READY'));
    await assert.rejects(call(fixture({ discover: noQueries, isTrusted: () => false }), 'list_dependencies'), code('WORKSPACE_UNTRUSTED'));
    const abort = new AbortController(); abort.abort();
    await assert.rejects(call(fixture({ discover: noQueries }), 'list_dependencies', abort.signal), code('CANCELED'));
});

test('dependency queries stop on cancellation or trust revocation at either stage', async () => {
    for (const stopAt of ['cores', 'libraries']) {
        for (const failure of ['CANCELED', 'WORKSPACE_UNTRUSTED']) {
            const abort = new AbortController();
            let trusted = true;
            const queries: string[] = [];
            const f = fixture({
                isTrusted: () => trusted,
                discover: async kind => {
                    queries.push(kind);
                    if (kind === stopAt) {
                        if (failure === 'CANCELED') { abort.abort(); } else { trusted = false; }
                    }
                    return kind === 'cores' ? { platforms: [] } : { installed_libraries: [] };
                },
            });
            await assert.rejects(call(f, 'list_dependencies', abort.signal), code(failure));
            assert.deepEqual(queries, stopAt === 'cores' ? ['cores'] : ['cores', 'libraries']);
            assert.equal(f.compiles(), 0);
        }
    }
});

test('dependency discovery errors and invalid inventory never become a complete report', async () => {
    const queries: string[] = [];
    const f = fixture({ discover: async kind => { queries.push(kind); throw new AiBridgeError('CLI_FAILED', 'Inventory failed.'); } });
    await assert.rejects(call(f, 'list_dependencies'), code('CLI_FAILED'));
    assert.deepEqual(queries, ['cores']);
    await assert.rejects(call(fixture(), 'list_dependencies'), code('INVALID_CLI_OUTPUT'));
});

test('dependency declarations and available profile metadata share credential redaction', async () => {
    const f = fixture({ discover: async kind => kind === 'cores' ? { platforms: [] } : { installed_libraries: [] } });
    f.target.declaredDependencies.platforms = [{ id: 'vendor:core', indexUrl: 'https://example.invalid/index.json?token=hidden' }];
    f.target.availableProfiles = [{ name: 'release', isDefault: true, isSelected: true, issues: [], dependencies: f.target.declaredDependencies }];
    for (const name of ['get_project_context', 'list_dependencies'] as const) {
        const result = JSON.stringify(await call(f, name));
        assert.doesNotMatch(result, /hidden|private password/);
        assert.match(result, /<redacted>/);
    }
});

function discoveryResponse(query: AiDiscoveryQuery): unknown {
    if (query.kind === 'boardDetails') {
        return { name: 'Test board', fqbn: query.fqbn, config_options: [
            { option: 'speed', option_label: 'Speed', values: [
                { value: 'slow', value_label: 'Slow', selected: true }, { value: 'fast', value_label: 'Fast' },
            ] },
        ], build_properties: ['password=do-not-export'] };
    }
    if (query.kind === 'librarySearch') { return { status: 'success', libraries: [] }; }
    return { installed_libraries: [] };
}

test('discovery uses the requested profile, base board defaults, scoped examples and normalized search', async () => {
    const queries: AiDiscoveryQuery[] = [];
    const inspected: AiToolInput[] = [];
    const f = fixture({ query: async query => { queries.push(query); return discoveryResponse(query); } });
    f.target.fqbn = 'vendor:arch:board:speed=fast';
    f.target.resolvedProfile = 'release';
    f.target.selectedProfile = 'release';
    f.target.canCompile = false; // Discovery does not need a compilable output directory or dependency set.
    f.dependencies.inspect = input => { inspected.push(input); return f.target; };
    const input = { sketchPath: '/sketch', profile: 'release' };
    const board = await f.handler('get_board_details', input, new AbortController().signal, () => {}) as {
        profile: string; board: { options: { defaultValue: string; selectedValue: string }[] };
    };
    assert.equal(board.profile, 'release');
    assert.equal(board.board.options[0].defaultValue, 'slow');
    assert.equal(board.board.options[0].selectedValue, 'fast');
    assert.doesNotMatch(JSON.stringify(board), /do-not-export|build_properties/);
    await f.handler('list_examples', { ...input, source: 'all', library: ' Wire ', limit: 3 }, new AbortController().signal, () => {});
    await f.handler('list_examples', { ...input, source: 'libraries' }, new AbortController().signal, () => {});
    await f.handler('search_libraries', { ...input, query: ' sensor ', limit: 2 }, new AbortController().signal, () => {});
    assert.deepEqual(queries, [
        { kind: 'boardDetails', sketchPath: '/sketch', fqbn: 'vendor:arch:board' },
        { kind: 'examples', sketchPath: '/sketch', fqbn: 'vendor:arch:board:speed=fast' },
        { kind: 'examples', sketchPath: '/sketch' },
        { kind: 'librarySearch', sketchPath: '/sketch', query: 'sensor' },
    ]);
    assert.ok(inspected.every(value => JSON.stringify(value) === JSON.stringify(input)), 'Only inspection fields reach the project reader');
    assert.equal(f.target.fqbn, 'vendor:arch:board:speed=fast');
    assert.equal(f.compiles(), 0);
});

test('library discovery remains available without a board while board discovery rejects unresolved targets', async () => {
    let queries = 0;
    const f = fixture({ query: async query => { queries++; return discoveryResponse(query); } });
    f.target.fqbn = undefined;
    f.target.canCompile = false;
    f.target.issues = [{ code: 'FQBN_REQUIRED', message: 'Select a board.' }];
    await f.handler('search_libraries', { sketchPath: '/sketch', query: 'sensor' }, new AbortController().signal, () => {});
    await f.handler('list_examples', { sketchPath: '/sketch', source: 'libraries' }, new AbortController().signal, () => {});
    assert.equal(queries, 2);
    await assert.rejects(call(f, 'get_board_details'), code('INVALID_TARGET'));
    await assert.rejects(call(f, 'list_examples'), code('INVALID_TARGET'));
    f.target.fqbn = 'vendor:arch:board';
    f.target.issues = [{ code: 'PROFILE_NOT_FOUND', message: 'No selected profile.' }];
    await assert.rejects(call(f, 'get_board_details'), code('INVALID_TARGET'));
    assert.equal(queries, 2);
});

const discoveryCalls: { name: AiToolName; input: AiToolInput }[] = [
    { name: 'get_board_details', input: { sketchPath: '/sketch' } },
    { name: 'search_libraries', input: { sketchPath: '/sketch', query: 'sensor' } },
    { name: 'list_examples', input: { sketchPath: '/sketch' } },
];

test('new discovery validates arguments and rejects unavailable sessions before querying', async () => {
    const noQueries = async () => { assert.fail('Discovery must not run'); };
    const f = fixture({ query: noQueries });
    await assert.rejects(f.handler('search_libraries', { sketchPath: '/sketch', query: ' ' }, new AbortController().signal, () => {}), code('INVALID_ARGUMENTS'));
    await assert.rejects(f.handler('list_examples', { sketchPath: '/sketch', limit: 101 }, new AbortController().signal, () => {}), code('INVALID_ARGUMENTS'));
    for (const { name, input } of discoveryCalls) {
        for (const [overrides, expected] of [
            [{ isReady: () => false }, 'CLI_NOT_READY'], [{ isTrusted: () => false }, 'WORKSPACE_UNTRUSTED'],
        ] as const) {
            const unavailable = fixture({ ...overrides, query: noQueries });
            await assert.rejects(unavailable.handler(name, input, new AbortController().signal, () => {}), code(expected));
        }
        const abort = new AbortController(); abort.abort();
        await assert.rejects(f.handler(name, input, abort.signal, () => {}), code('CANCELED'));
    }
});

test('new discovery rejects cancellation, revoked trust and changed sketch/target after a query', async () => {
    for (const { name, input } of discoveryCalls) {
        for (const expected of ['CANCELED', 'WORKSPACE_UNTRUSTED', 'STALE_TARGET', 'changed-board']) {
            const abort = new AbortController(); let trusted = true; let active = '/sketch';
            const f = fixture({ isTrusted: () => trusted, activeSketchPath: () => active,
                query: async query => {
                    if (expected === 'CANCELED') { abort.abort(); }
                    if (expected === 'WORKSPACE_UNTRUSTED') { trusted = false; }
                    if (expected === 'STALE_TARGET') { active = '/other-sketch'; }
                    if (expected === 'changed-board') { f.target.fqbn = 'vendor:arch:changed'; }
                    return discoveryResponse(query);
                } });
            f.dependencies.inspect = () => ({ ...f.target });
            await assert.rejects(f.handler(name, input, abort.signal, () => {}), code(expected === 'changed-board' ? 'STALE_TARGET' : expected));
        }
    }
});

test('discovery serializes window CLI operations and releases its lock on errors', async () => {
    let finish!: () => void;
    const f = fixture({ query: async query => {
        await new Promise<void>(resolve => { finish = resolve; });
        return discoveryResponse(query);
    } });
    const pending = call(f, 'get_board_details');
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_dependencies'), code('BUSY'));
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    await assert.rejects(call(f, 'list_examples'), code('BUSY'));
    await call(f, 'get_project_context');
    finish(); await pending;
    f.dependencies.query = async () => { throw new AiBridgeError('CLI_FAILED', 'Discovery failed.'); };
    await assert.rejects(call(f, 'get_board_details'), code('CLI_FAILED'));
    await call(f);
    assert.equal(f.compiles(), 1);
});

test('compilation prevents assistant discovery in the same window without interrupting the build', async () => {
    let finish!: () => void;
    const f = fixture();
    const compile = f.dependencies.compile;
    f.dependencies.compile = async (...args) => { await new Promise<void>(resolve => { finish = resolve; }); return compile(...args); };
    const pending = call(f);
    for (const { name, input } of discoveryCalls) {
        await assert.rejects(f.handler(name, input, new AbortController().signal, () => {}), code('BUSY'));
    }
    finish(); await pending;
    assert.equal(f.compiles(), 1);
});

test('all new discovery reports redact known project credentials after normalization', async () => {
    const f = fixture({ query: async query => {
        if (query.kind === 'boardDetails') { return { name: 'private password', fqbn: query.fqbn }; }
        if (query.kind === 'librarySearch') {
            return { status: 'success', libraries: [{ name: 'Example', available_versions: ['1.0'],
                latest: { version: '1.0', sentence: 'private password' } }] };
        }
        return { installed_libraries: [{ library: { name: 'Example', location: 'user', examples: ['/private password/Example'] } }] };
    } });
    for (const { name, input } of discoveryCalls) {
        const result = JSON.stringify(await f.handler(name, input, new AbortController().signal, () => {}));
        assert.doesNotMatch(result, /private password/);
        assert.match(result, /<redacted>/);
    }
});

test('normal and clean compilation start automatically and return redacted completion', async () => {
    for (const clean of [false, true]) {
        const f = fixture();
        const inspect = f.dependencies.inspect;
        f.dependencies.inspect = (input, activePath) => {
            assert.equal(input.clean, clean);
            return inspect(input, activePath);
        };
        const compiling = f.handler('compile_sketch', { sketchPath: '/sketch', clean }, new AbortController().signal, () => {});
        assert.equal(f.compiles(), 1, 'compilation must start without waiting for approval');
        const result = await compiling as AiOperationResult;
        assert.equal(result.status, 'success');
        assert.equal(result.exitCode, 0);
        assert.equal(result.memory.status, 'available');
        assert.equal(result.artifacts.files.length, 1);
        assert.equal(result.diagnostics.items[0].message, 'value <redacted>');
        assert.equal(result.dependencies.libraries[0].path, '/libraries/<redacted>');
        assert.ok(!JSON.stringify(result).includes('private password'));
    }
});

test('short credentials cannot expand the preview past its limit or corrupt compile identifiers and statuses', async () => {
    const f = fixture();
    const operationId = '9eb432b3-d5d8-401d-80b6-d3382cfdbbff';
    f.target.compileArgs.push('--build-property', 'build.extra_flags=-DAPI_KEY=e');
    const compile = f.dependencies.compile;
    f.dependencies.compile = async (...args) => ({ ...await compile(...args), operationId, stdout: 'e'.repeat(1000) });
    const result = await call(f) as AiOperationResult;
    assert.equal(result.operationId, operationId);
    assert.equal(result.status, 'success');
    assert.equal(result.diagnostics.status, 'available');
    assert.equal(result.memory.status, 'available');
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.stdout) <= 2048);
});

test('compile log pages require the same trusted sketch and bypass CLI and source inspection', async () => {
    const sketchPath = fs.realpathSync.native(process.cwd());
    const operationId = '9eb432b3-d5d8-401d-80b6-d3382cfdbbff';
    let active = sketchPath;
    let trusted = true;
    const f = fixture({
        isTrusted: () => trusted, activeSketchPath: () => active, isReady: () => false,
        inspect: () => assert.fail('No reinspection needed for saved output.'),
        cliInfo: () => assert.fail('No CLI lookup needed.'),
    });
    const writer = f.dependencies.compileLogs.begin(sketchPath, operationId);
    writer.append('verbose\n'.repeat(4000) + 'src/main.cpp:3: error: missing header\n');
    writer.finish();
    const read = () => f.handler('get_compile_log', { sketchPath, operationId, filter: 'errors' }, new AbortController().signal, () => {});
    assert.equal((await read() as { output: string }).output, 'src/main.cpp:3: error: missing header\n');
    const revoked = read();
    trusted = false;
    await assert.rejects(revoked, code('WORKSPACE_UNTRUSTED'));
    await assert.rejects(read(), code('WORKSPACE_UNTRUSTED'));
    trusted = true;
    const changed = read();
    active = path.dirname(sketchPath);
    await assert.rejects(changed, code('STALE_TARGET'));
    await assert.rejects(read(), code('OUT_OF_SCOPE'));
    assert.equal(f.compiles(), 0);
});

test('dirty and invalid targets never execute', async () => {
    const dirty = fixture({ unsavedCompileInput: () => 'helper.h' });
    await assert.rejects(call(dirty), error => error instanceof AiBridgeError && error.code === 'UNSAVED_DOCUMENTS' && error.message.includes('helper.h'));
    const invalid = fixture(); invalid.target.canCompile = false;
    await assert.rejects(call(invalid), code('INVALID_TARGET'));
    assert.equal(dirty.compiles() + invalid.compiles(), 0);
});

test('target and executable changes during preflight invalidate the request', async () => {
    const changed = fixture();
    // Return immutable inspection snapshots as the real inspector does.
    const original = { ...changed.target };
    changed.target.fqbn = 'arduino:avr:mega';
    changed.target.buildFingerprint = 'changed';
    let inspections = 0;
    changed.dependencies.inspect = () => ++inspections === 1 ? original : changed.target;
    await assert.rejects(call(changed), code('STALE_TARGET'));
    const executable = fixture();
    let toolchainReads = 0;
    executable.dependencies.cliInfo = () => ({ executable: ++toolchainReads === 1 ? '/tools' : '/other', version: 'test' });
    await assert.rejects(call(executable), code('STALE_TARGET'));
    assert.equal(changed.compiles() + executable.compiles(), 0);
});

test('cancellation and lost trust during preflight cannot start compilation', async () => {
    const abort = new AbortController();
    const canceled = fixture();
    await assert.rejects(canceled.handler('compile_sketch', { sketchPath: '/sketch' }, abort.signal, () => abort.abort()), code('CANCELED'));
    let trusted = true;
    const revoked = fixture({ isTrusted: () => trusted });
    await assert.rejects(revoked.handler('compile_sketch', { sketchPath: '/sketch' }, new AbortController().signal, () => { trusted = false; }), code('WORKSPACE_UNTRUSTED'));
    assert.equal(canceled.compiles() + revoked.compiles(), 0);
});

test('concurrent compiles are rejected while compilation is running and lock is released', async () => {
    let finish!: () => void;
    const f = fixture();
    const compile = f.dependencies.compile;
    f.dependencies.compile = async (...args) => {
        await new Promise<void>(resolve => { finish = resolve; });
        return compile(...args);
    };
    const pending = call(f);
    await assert.rejects(call(f), code('BUSY'));
    finish();
    assert.equal((await pending as AiOperationResult).status, 'success');
    f.dependencies.compile = async () => { throw new Error('compiler failed'); };
    await assert.rejects(call(f), /compiler failed/);
    f.dependencies.compile = compile;
    assert.equal((await call(f) as AiOperationResult).status, 'success');
});

test('compile ignores unrelated edits and project setting changes outside the build', async () => {
    let revision = 0;
    let port = 'COM3';
    const f = fixture({ revision: () => revision, hasUnsavedSketchDocuments: () => true });
    f.dependencies.inspect = () => ({ ...f.target, port, fingerprint: port });
    const compile = f.dependencies.compile;
    f.dependencies.compile = async (...args) => { port = 'COM4'; revision++; return compile(...args); };
    assert.equal((await call(f) as AiOperationResult).status, 'success');
});

test('compile reports a source event, invalid metadata or a newly dirty input', async () => {
    let revision = 0;
    const f = fixture({ compileRevision: () => ({ revision, relativePath: 'helper.h' }) });
    const compile = f.dependencies.compile;
    f.dependencies.compile = async (...args) => { revision++; return compile(...args); };
    const result = await call(f) as AiOperationResult;
    assert.equal(result.error?.code, 'STALE_INPUT');
    assert.match(result.error?.message ?? '', /VS Code reported an input change for .*helper\.h/);
    assert.equal(f.invalidated(), 1);
    const missing = fixture();
    let compiled = false;
    const run = missing.dependencies.compile;
    missing.dependencies.compile = async (...args) => { compiled = true; return run(...args); };
    missing.dependencies.inspect = () => { if (compiled) { throw new Error('removed'); } return missing.target; };
    assert.equal((await call(missing) as AiOperationResult).status, 'failed');
    assert.equal(missing.invalidated(), 1);
    let dirty = false;
    const unsaved = fixture({ unsavedCompileInput: () => dirty ? 'helper.h' : undefined });
    const originalCompile = unsaved.dependencies.compile;
    unsaved.dependencies.compile = async (...args) => { dirty = true; return originalCompile(...args); };
    const unsavedResult = await call(unsaved) as AiOperationResult;
    assert.equal(unsavedResult.error?.code, 'STALE_INPUT');
    assert.match(unsavedResult.error?.message ?? '', /helper\.h.*unsaved changes/);
});

function decoded(target: ProjectInspection): BacktraceDecodeResult {
    return { schemaVersion: 1, status: 'success', target: { sketchPath: target.sketchPath, fqbn: target.fqbn!,
        buildPath: target.buildPath, ...(target.resolvedProfile ? { profile: target.resolvedProfile } : {}) },
        architecture: 'xtensa', elfPath: '/sketch/build/sketch.ino.elf', decoderPath: '/tools/addr2line',
        frames: [{ address: '0x40001234', functionName: 'private password', file: '/sketch/sketch.ino', line: 7 }],
        stdout: 'private password', stderr: '', truncated: false, durationMs: 1, notes: [] };
}

const serialRequest: SerialCaptureRequest = { port: 'COM3', baudRate: 115200, durationMs: 1000, maxOutputBytes: 4096 };
const serialInput = { sketchPath: '/sketch', ...serialRequest };

function captured(request: SerialCaptureRequest = serialRequest): SerialCaptureResult {
    const output = 'Booted with private password\n';
    return {
        schemaVersion: 1, request, status: 'success', stopReason: 'duration', output, stderr: 'private password',
        receivedBytes: Buffer.byteLength(output), returnedBytes: Buffer.byteLength(output), truncated: false, stderrTruncated: false,
        startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:01.000Z',
        durationMs: 1000, exitCode: null, signal: 'SIGTERM', notes: ['private password'],
    };
}

test('long event waits report elapsed time without disclosing serial messages and stop reporting on completion', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 });
    const updates: string[] = [];
    const f = fixture({ capture: async (_target, request) => {
        t.mock.timers.tick(15000);
        return { ...captured(request), stopReason: 'timeout' };
    } });
    const result = await f.handler('capture_serial_output', { ...testPort, until: 'private event', timeoutMs: 180000 },
        new AbortController().signal, value => updates.push(value.message)) as SerialCaptureResult;
    assert.equal(result.stopReason, 'timeout');
    assert.match(updates.at(-1)!, /15 seconds elapsed/);
    assert.doesNotMatch(updates.join(' '), /private/);
    const count = updates.length;
    t.mock.timers.tick(30000);
    assert.equal(updates.length, count);
});

function resetCaptured(request: SerialCaptureRequest = serialRequest): ResetSerialCaptureResult {
    return { ...captured(request),
        reset: { method: 'esp32-rts', status: 'signal_sent', startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:00.200Z' },
        connection: { readyAt: '2025-12-31T23:59:59.999Z', initialPort: request.port, finalPort: request.port, reconnectCount: 0 },
        startupOutputMayBeIncomplete: false,
    };
}

test('capture completion observers receive the original identity and exact final guarded redacted bounded result', async () => {
    for (const tool of ['capture_serial_output', 'reset_and_capture_serial'] as const) {
        for (const outcome of ['success', 'context_changed', 'canceled', 'redaction_expands']) {
            const original = tool === 'reset_and_capture_serial' ? resetCaptured() : captured();
            if (outcome === 'redaction_expands') {
                original.output = 'x'.repeat(serialRequest.maxOutputBytes);
                original.stderr = 'x\u00e9\n'.repeat(2048);
            }
            let active: string | undefined = '/sketch';
            const controller = new AbortController();
            const observed: { original: SerialCaptureResult; final: SerialCaptureResult }[] = [];
            const complete = async () => {
                if (outcome === 'context_changed') { active = undefined; }
                if (outcome === 'canceled') { controller.abort(); }
                return original;
            };
            const f = fixture({ activeSketchPath: () => active,
                capture: complete, resetCapture: async () => await complete() as ResetSerialCaptureResult,
                captureCompleted: (raw, final) => { observed.push({ original: raw, final }); },
            });
            f.target.fqbn = 'esp32:esp32:esp32s3';
            if (outcome === 'redaction_expands') { f.target.compileArgs = ['--build-property', 'build.extra_flags=-DWIFI_PASSWORD="x"']; }
            const result = await f.handler(tool, serialInput, controller.signal, () => {}) as SerialCaptureResult;
            assert.equal(observed.length, 1);
            assert.equal(observed[0].original, original);
            assert.equal(observed[0].final, result);
            assert.notEqual(result, original);
            assert.equal(result.status, outcome === 'context_changed' ? 'failed' : outcome === 'canceled' ? 'canceled' : 'success');
            assert.equal(result.stopReason, outcome === 'context_changed' ? 'context_changed' : outcome === 'canceled' ? 'canceled' : 'duration');
            assert.equal(result.returnedBytes, Buffer.byteLength(result.output));
            assert.ok(result.returnedBytes <= serialRequest.maxOutputBytes);
            assert.equal(result.truncated, outcome === 'redaction_expands');
            assert.ok(Buffer.byteLength(result.stderr, 'utf8') <= 8192);
            assert.equal(result.stderrTruncated, outcome === 'redaction_expands');
            assert.doesNotMatch(result.stderr, /\ufffd/);
            if (outcome === 'redaction_expands') { assert.match(result.stderr, /<redacted>\u00e9/); }
            assert.ok(result.output.includes('<redacted>'));
            assert.doesNotMatch(result.output, /private password/);
            if (tool === 'reset_and_capture_serial') {
                assert.equal((result as ResetSerialCaptureResult).startupOutputMayBeIncomplete, outcome !== 'success');
            }
        }
    }
});

test('throwing capture completion observers preserve results and release the operation lock', async () => {
    for (const tool of ['capture_serial_output', 'reset_and_capture_serial'] as const) {
        let observations = 0;
        const f = fixture({ capture: async () => captured(), resetCapture: async () => resetCaptured(),
            captureCompleted: () => { observations++; throw new Error('Capture panel is unavailable.'); },
        });
        f.target.fqbn = 'esp32:esp32:esp32s3';
        const result = await f.handler(tool, serialInput, new AbortController().signal, () => {}) as SerialCaptureResult;
        assert.equal(observations, 1);
        assert.equal(result.status, 'success');
        assert.equal(result.stopReason, 'duration');
        assert.equal(result.output, 'Booted with <redacted>\n');
        assert.equal(result.error, undefined);
        await call(f, 'list_ports');
    }
});

test('reset and capture routes one explicit action without compilation and preserves redacted reset evidence', async () => {
    let resets = 0;
    const messages: string[] = [];
    const f = fixture({ hasUnsavedSketchDocuments: () => true, resetCapture: async (target, request, _signal, progress, assertCurrent) => {
        resets++;
        assert.equal(target.fqbn, 'esp32:esp32:esp32s3');
        assert.deepEqual(request, serialRequest);
        assertCurrent();
        progress({ message: 'Serial reader ready; resetting once.' });
        return resetCaptured(request);
    } });
    f.target.fqbn = 'esp32:esp32:esp32s3';
    f.target.canCompile = false;
    const result = await f.handler('reset_and_capture_serial', serialInput, new AbortController().signal,
        value => messages.push(value.message)) as ResetSerialCaptureResult;
    assert.equal(result.status, 'success');
    assert.equal(result.output, 'Booted with <redacted>\n');
    assert.deepEqual(result.reset, resetCaptured().reset);
    assert.deepEqual(result.connection, resetCaptured().connection);
    assert.equal(result.startupOutputMayBeIncomplete, false);
    assert.ok(messages.includes('Serial reader ready; resetting once.'));
    assert.equal(resets, 1);
    assert.equal(f.compiles(), 0);
    assert.equal(f.invalidated(), 0);
});

test('reset and capture rejects missing or unsupported board selections before hardware access', async () => {
    for (const fqbn of [undefined, 'arduino:avr:uno', 'esp32:other:esp32s3']) {
        const f = fixture({ resetCapture: async () => assert.fail('Unsupported target must not be reset.') });
        f.target.fqbn = fqbn;
        await assert.rejects(f.handler('reset_and_capture_serial', serialInput, new AbortController().signal, () => {}), code('UNSUPPORTED_RESET_TARGET'));
    }
});

test('reset guards allow source edits but reject changed board selections without repeatedly scanning sources', async () => {
    let revision = 0, inspections = 0;
    const f = fixture({ revision: () => revision, resetCapture: async (_target, request, _signal, _progress, assertCurrent) => {
        for (let i = 0; i < 100; i++) { assertCurrent(); }
        assert.equal(inspections, 1);
        revision++;
        f.target.fingerprint = 'edited-source';
        assertCurrent();
        assert.equal(inspections, 2);
        for (let i = 0; i < 100; i++) { assertCurrent(); }
        assert.equal(inspections, 2);
        revision++;
        f.target.fqbn = 'esp32:esp32:esp32c3';
        assert.throws(assertCurrent, code('STALE_INPUT'));
        return resetCaptured(request);
    } });
    f.target.fqbn = 'esp32:esp32:esp32s3';
    f.dependencies.inspect = () => { inspections++; return f.target; };
    const result = await f.handler('reset_and_capture_serial', serialInput, new AbortController().signal, () => {}) as ResetSerialCaptureResult;
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'STALE_INPUT');
    assert.equal(result.reset.status, 'signal_sent');
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.equal(result.output, 'Booted with <redacted>\n');
});

test('reset and capture preserves observations and reset outcome when context is lost at completion', async () => {
    for (const change of ['toolchain', 'active', 'trust', 'readiness', 'cancellation']) {
        let trusted = true, ready = true, version = 'initial';
        let active: string | undefined = '/sketch';
        const controller = new AbortController();
        const f = fixture({ isTrusted: () => trusted, isReady: () => ready, activeSketchPath: () => active,
            cliInfo: () => ({ executable: '/tools/cli', version }), resetCapture: async (_target, request) => {
                if (change === 'toolchain') { version = 'changed'; }
                if (change === 'active') { active = undefined; }
                if (change === 'trust') { trusted = false; }
                if (change === 'readiness') { ready = false; }
                if (change === 'cancellation') { controller.abort(); }
                return resetCaptured(request);
            } });
        f.target.fqbn = 'esp32:esp32:esp32s3';
        const result = await f.handler('reset_and_capture_serial', serialInput, controller.signal, () => {}) as ResetSerialCaptureResult;
        assert.equal(result.status, change === 'cancellation' ? 'canceled' : 'failed');
        assert.equal(result.reset.status, 'signal_sent');
        assert.equal(result.connection.readyAt, resetCaptured().connection.readyAt);
        assert.equal(result.output, 'Booted with <redacted>\n');
        assert.equal(result.startupOutputMayBeIncomplete, true);
        assert.equal(f.invalidated(), 0);
    }
});

test('reset and capture keeps the window lock until cleanup finishes and does not replay the reset', async () => {
    let finish!: () => void;
    let resets = 0;
    const controller = new AbortController();
    const f = fixture({ resetCapture: async (_target, request) => {
        resets++;
        await new Promise<void>(resolve => { finish = resolve; });
        return resetCaptured(request);
    } });
    f.target.fqbn = 'esp32:esp32:esp32s3';
    const pending = f.handler('reset_and_capture_serial', serialInput, controller.signal, () => {});
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    await assert.rejects(f.handler('capture_serial_output', serialInput, new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('reset_and_capture_serial', serialInput, new AbortController().signal, () => {}), code('BUSY'));
    controller.abort();
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    finish();
    const canceled = await pending as ResetSerialCaptureResult;
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.reset.status, 'signal_sent');
    assert.equal(resets, 1);
    await call(f, 'list_ports');
    f.dependencies.resetCapture = async () => { throw new AiBridgeError('SERIAL_PORT_BUSY', 'The port is busy.'); };
    await assert.rejects(f.handler('reset_and_capture_serial', serialInput, new AbortController().signal, () => {}), code('SERIAL_PORT_BUSY'));
    await call(f, 'list_ports');
});

test('reset and capture flags incomplete startup text if final redaction expands beyond its output limit', async () => {
    const f = fixture({ resetCapture: async (_target, request) => ({ ...resetCaptured(request), output: 'x'.repeat(request.maxOutputBytes) }) });
    f.target.fqbn = 'esp32:esp32:esp32s3';
    f.target.compileArgs = ['--build-property', 'build.extra_flags=-DWIFI_PASSWORD="x"'];
    const result = await f.handler('reset_and_capture_serial', serialInput, new AbortController().signal, () => {}) as ResetSerialCaptureResult;
    assert.equal(result.truncated, true);
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.ok(result.returnedBytes <= serialRequest.maxOutputBytes);
    assert.equal(result.returnedBytes, Buffer.byteLength(result.output));
    assert.doesNotMatch(result.output, /x/);
});

test('serial capture routes explicit settings without compilation and redacts device observations', async () => {
    let captures = 0, inspections = 0;
    const messages: string[] = [];
    const f = fixture({ capture: async (target, request, signal, progress, assertCurrent) => {
        captures++;
        assert.equal(target, f.target);
        assert.deepEqual(request, serialRequest);
        assert.equal(signal.aborted, false);
        for (let index = 0; index < 100; index++) { assertCurrent(); }
        progress({ message: 'Capturing serial output.' });
        return captured(request);
    } });
    f.dependencies.inspect = input => { inspections++; assert.deepEqual(input, { sketchPath: '/sketch' }); return f.target; };
    const result = await f.handler('capture_serial_output', serialInput, new AbortController().signal,
        value => messages.push(value.message)) as SerialCaptureResult;
    assert.equal(result.status, 'success');
    assert.equal(result.output, 'Booted with <redacted>\n');
    assert.equal(result.stderr, '<redacted>');
    assert.deepEqual(result.notes, ['<redacted>']);
    assert.equal(result.returnedBytes, Buffer.byteLength(result.output));
    assert.equal(result.receivedBytes, Buffer.byteLength(captured().output));
    assert.ok(messages.includes('Capturing serial output.'));
    assert.equal(captures, 1);
    assert.equal(inspections, 1, 'Repeated capture guards must not scan the sketch sources.');
    assert.equal(f.compiles(), 0);
    assert.equal(f.invalidated(), 0);
});

test('serial capture allows unconfigured boards, unsaved edits and selected target changes', async () => {
    let revision = 0;
    const f = fixture({ hasUnsavedSketchDocuments: () => true, revision: () => revision,
        capture: async (_target, request, _signal, _progress, assertCurrent) => {
            revision++;
            f.target.fingerprint = 'edited';
            f.target.fqbn = 'other:board:model';
            f.target.selectedProfile = 'another-profile';
            assertCurrent();
            return captured(request);
        } });
    f.target.canCompile = false;
    f.target.fqbn = undefined;
    f.target.issues = [{ code: 'FQBN_REQUIRED', message: 'Select a board before compiling.' }];
    const result = await f.handler('capture_serial_output', serialInput, new AbortController().signal, () => {}) as SerialCaptureResult;
    assert.equal(result.status, 'success');
    assert.equal(f.compiles(), 0);
    assert.equal(f.invalidated(), 0);
});

test('serial capture keeps the output limit after credential redaction expands the transcript', async () => {
    const f = fixture({ capture: async (_target, request) => ({ ...captured(request), output: 'x'.repeat(request.maxOutputBytes) }) });
    f.target.compileArgs = ['--build-property', 'build.extra_flags=-DWIFI_PASSWORD="x"'];
    const result = await f.handler('capture_serial_output', serialInput, new AbortController().signal, () => {}) as SerialCaptureResult;
    assert.equal(result.truncated, true);
    assert.ok(result.returnedBytes <= serialRequest.maxOutputBytes);
    assert.equal(result.returnedBytes, Buffer.byteLength(result.output));
    assert.doesNotMatch(result.output, /x/);
});

test('serial capture rejects untrusted, unavailable or canceled sessions before opening a port', async () => {
    for (const [overrides, expected] of [
        [{ isTrusted: () => false }, 'WORKSPACE_UNTRUSTED'], [{ isReady: () => false }, 'CLI_NOT_READY'],
        [{ activeSketchPath: () => undefined }, 'NO_ACTIVE_SKETCH'],
    ] as [Partial<AiOperationDependencies>, string][]) {
        const f = fixture({ ...overrides, capture: async () => assert.fail('The port must not open.') });
        await assert.rejects(f.handler('capture_serial_output', serialInput, new AbortController().signal, () => {}), code(expected));
    }
    const controller = new AbortController(); controller.abort();
    await assert.rejects(fixture().handler('capture_serial_output', serialInput, controller.signal, () => {}), code('CANCELED'));
});

test('serial capture validates all explicit limits and rejects profile or extra arguments before execution', async () => {
    const f = fixture({ capture: async () => assert.fail('Invalid arguments must not reach capture.') });
    const inputs: unknown[] = [
        { ...serialInput, port: '' }, { ...serialInput, baudRate: 0 }, { ...serialInput, durationMs: 0 },
        { ...serialInput, maxOutputBytes: 0 }, { ...serialInput, baudRate: 115200.5 },
        { ...serialInput, profile: 'debug' }, { ...serialInput, clean: true }, { ...serialInput, write: 'command' },
    ];
    for (const field of ['port', 'baudRate', 'durationMs', 'maxOutputBytes']) {
        const missing: Record<string, unknown> = { ...serialInput };
        delete missing[field]; inputs.push(missing);
    }
    for (const input of inputs) {
        await assert.rejects(f.handler('capture_serial_output', input as AiToolInput, new AbortController().signal, () => {}), code('INVALID_ARGUMENTS'));
    }
});

test('serial capture holds the window lock through cancellation and releases it after completion or failure', async () => {
    let finish!: () => void;
    const controller = new AbortController();
    const f = fixture({ capture: async (_target, request) => {
        await new Promise<void>(resolve => { finish = resolve; });
        return captured(request);
    } });
    const pending = f.handler('capture_serial_output', serialInput, controller.signal, () => {});
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    await assert.rejects(f.handler('install_library', { sketchPath: '/sketch', library: 'Sensor Library', version: '2.0.0' }, new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('decode_esp32_backtrace', { sketchPath: '/sketch', log: 'PC: 0x40001234' }, new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('capture_serial_output', serialInput, new AbortController().signal, () => {}), code('BUSY'));
    await call(f, 'get_project_context');
    controller.abort();
    await assert.rejects(call(f, 'list_ports'), code('BUSY'), 'Keep the lock until capture has actually released the port.');
    finish();
    const canceled = await pending as SerialCaptureResult;
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.stopReason, 'canceled');
    assert.equal(canceled.error?.code, 'CANCELED');
    assert.equal(canceled.output, 'Booted with <redacted>\n');
    await call(f, 'list_ports');
    f.dependencies.capture = async () => { throw new AiBridgeError('PORT_BUSY', 'The port is busy.'); };
    await assert.rejects(f.handler('capture_serial_output', serialInput, new AbortController().signal, () => {}), code('PORT_BUSY'));
    assert.equal((await call(f) as AiOperationResult).status, 'success');
});

test('serial capture cannot overlap another assistant compile or discovery', async () => {
    for (const operation of ['compile_sketch', 'list_ports'] as const) {
        let finish!: () => void;
        const f = fixture();
        const compile = f.dependencies.compile;
        f.dependencies.compile = async (...args) => { await new Promise<void>(resolve => { finish = resolve; }); return compile(...args); };
        f.dependencies.discover = async () => { await new Promise<void>(resolve => { finish = resolve; }); return {}; };
        const pending = call(f, operation);
        await assert.rejects(f.handler('capture_serial_output', serialInput, new AbortController().signal, () => {}), code('BUSY'));
        finish(); await pending;
    }
});

test('serial capture checks context before opening the port after asynchronous preparation', async () => {
    for (const change of ['toolchain', 'active', 'trust', 'readiness', 'cancellation']) {
        let trusted = true, ready = true, version = 'initial', active = '/sketch', openings = 0;
        const controller = new AbortController();
        const f = fixture({ isTrusted: () => trusted, isReady: () => ready, activeSketchPath: () => active,
            cliInfo: () => ({ executable: '/tools/cli', version }) });
        f.dependencies.capture = async (_target, request, _signal, _progress, assertCurrent) => {
            await Promise.resolve();
            if (change === 'toolchain') { version = 'changed'; }
            if (change === 'active') { active = '/another-sketch'; }
            if (change === 'trust') { trusted = false; }
            if (change === 'readiness') { ready = false; }
            if (change === 'cancellation') { controller.abort(); }
            assertCurrent();
            openings++;
            return captured(request);
        };
        const expected = change === 'trust' ? 'WORKSPACE_UNTRUSTED' : change === 'readiness' ? 'CLI_NOT_READY'
            : change === 'cancellation' ? 'CANCELED' : 'STALE_INPUT';
        await assert.rejects(f.handler('capture_serial_output', serialInput, controller.signal, () => {}), code(expected));
        assert.equal(openings, 0);
    }
});

test('serial capture retains received observations when completion detects lost context', async () => {
    for (const change of ['toolchain', 'active', 'trust', 'readiness', 'cancellation']) {
        let trusted = true, ready = true, version = 'initial';
        let active: string | undefined = '/sketch';
        const controller = new AbortController();
        const f = fixture({ isTrusted: () => trusted, isReady: () => ready, activeSketchPath: () => active,
            cliInfo: () => ({ executable: '/tools/cli', version }), capture: async (_target, request) => {
                if (change === 'toolchain') { version = 'changed'; }
                if (change === 'active') { active = undefined; }
                if (change === 'trust') { trusted = false; }
                if (change === 'readiness') { ready = false; }
                if (change === 'cancellation') { controller.abort(); }
                return captured(request);
            } });
        const result = await f.handler('capture_serial_output', serialInput, controller.signal, () => {}) as SerialCaptureResult;
        const expected = change === 'trust' ? 'WORKSPACE_UNTRUSTED' : change === 'readiness' ? 'CLI_NOT_READY'
            : change === 'cancellation' ? 'CANCELED' : 'STALE_INPUT';
        assert.equal(result.status, change === 'cancellation' ? 'canceled' : 'failed');
        assert.equal(result.stopReason, change === 'cancellation' ? 'canceled' : 'context_changed');
        assert.equal(result.error?.code, expected);
        assert.equal(result.output, 'Booted with <redacted>\n');
        assert.equal(result.receivedBytes, captured().receivedBytes);
        assert.equal(result.durationMs, 1000);
        assert.match(result.notes.at(-1)!, /does not establish which sketch or firmware/);
        assert.equal(f.invalidated(), 0);
    }
});

function uploaded(target: ProjectInspection, request: UploadRequest): UploadResult {
    return {
        schemaVersion: 1, operationId: 'upload-1', status: 'success',
        target: { sketchPath: target.sketchPath, ...(target.resolvedProfile ? { profile: target.resolvedProfile } : {}),
            fqbn: target.fqbn!, port: request.port, protocol: 'serial', buildPath: target.buildPath },
        build: { id: 'a'.repeat(64), compiledAt: '2026-01-01T00:00:00.000Z',
            artifacts: [{ name: 'sketch.ino.hex', size: 100, sha256: 'b'.repeat(64) }] },
        exitCode: 0, stdout: 'uploaded private password', stderr: '', truncated: false,
        durationMs: 100, cliVersion: 'test', notes: ['private password'],
    };
}

const uploadInput = { sketchPath: '/sketch', port: 'COM7' };

test('upload routes explicit target and profile without compiling and redacts retained build evidence', async () => {
    let uploads = 0;
    const f = fixture({ upload: async (target, request, _signal, progress, assertCurrent) => {
        uploads++;
        assert.equal(target.resolvedProfile, 'release');
        assert.deepEqual(request, { port: 'COM7' });
        assertCurrent();
        progress({ message: 'Uploading the verified build.' });
        return uploaded(target, request);
    } });
    f.target.resolvedProfile = 'release';
    f.target.port = 'COM3';
    const inspections: unknown[] = [], messages: string[] = [];
    f.dependencies.inspect = input => { inspections.push(input); return f.target; };
    const result = await f.handler('upload_sketch', { ...uploadInput, profile: 'release' }, new AbortController().signal,
        value => messages.push(value.message)) as UploadResult;
    assert.equal(result.status, 'success');
    assert.equal(result.target.profile, 'release');
    assert.equal(result.target.port, 'COM7');
    assert.equal(f.target.port, 'COM3', 'Explicit upload targeting never rewrites saved selection.');
    assert.equal(result.build?.id, 'a'.repeat(64));
    assert.equal(result.stdout, 'uploaded <redacted>');
    assert.deepEqual(result.notes, ['<redacted>']);
    assert.ok(inspections.every(input => JSON.stringify(input) === JSON.stringify({ sketchPath: '/sketch', profile: 'release' })));
    assert.ok(messages.includes('Uploading the verified build.'));
    assert.equal(uploads, 1);
    assert.equal(f.compiles(), 0);
    assert.equal(f.invalidated(), 0);
});

test('upload retains bounded valid UTF-8 transcript tails after redaction expands short credentials', async () => {
    const f = fixture({ upload: async (target, request) => ({ ...uploaded(target, request),
        stdout: 'x'.repeat(65520) + 'final upload\n', stderr: 'x\u00e9'.repeat(21840) + '\u00e9\n' }) });
    f.target.compileArgs = ['--build-property', 'build.extra_flags=-DWIFI_PASSWORD="x"'];
    const result = await f.handler('upload_sketch', uploadInput, new AbortController().signal, () => {}) as UploadResult;
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.stdout) <= 64 * 1024);
    assert.ok(Buffer.byteLength(result.stderr) <= 64 * 1024);
    assert.ok(result.stdout.endsWith('final upload\n'));
    assert.ok(result.stderr.endsWith('\u00e9\n'));
    assert.doesNotMatch(result.stdout + result.stderr, /x|\uFFFD/);
});

test('upload rejects invalid targets, unsaved source, lost trust, readiness and pre-cancellation', async () => {
    for (const [overrides, expected] of [
        [{ isTrusted: () => false }, 'WORKSPACE_UNTRUSTED'], [{ isReady: () => false }, 'CLI_NOT_READY'],
        [{ hasUnsavedSketchDocuments: () => true }, 'UNSAVED_DOCUMENTS'],
    ] as [Partial<AiOperationDependencies>, string][]) {
        const f = fixture({ ...overrides, upload: async () => assert.fail('Preflight must reject before flashing.') });
        await assert.rejects(f.handler('upload_sketch', uploadInput, new AbortController().signal, () => {}), code(expected));
    }
    const f = fixture();
    f.target.canCompile = false;
    await assert.rejects(f.handler('upload_sketch', uploadInput, new AbortController().signal, () => {}), code('INVALID_TARGET'));
    f.target.canCompile = true; f.target.fqbn = undefined;
    await assert.rejects(f.handler('upload_sketch', uploadInput, new AbortController().signal, () => {}), code('INVALID_TARGET'));
    const controller = new AbortController(); controller.abort();
    await assert.rejects(f.handler('upload_sketch', uploadInput, controller.signal, () => {}), code('CANCELED'));
});

test('upload rejects omitted or unsafe ports and unsupported options before reaching the uploader', async () => {
    const f = fixture({ upload: async () => assert.fail('Invalid upload requests must not reach hardware.') });
    for (const override of [
        ...[undefined, null, 7, '', 'COM0', ' COM7', 'COM7\n', '/dev/serial/../ttyUSB0', '192.168.1.2', '--port'].map(port => ({ port })),
        { clean: true }, { inputFile: '/tmp/firmware.bin' }, { buildPath: '/tmp' }, { args: ['--erase'] },
        { executable: 'shell' }, { programmer: 'usbasp' }, { protocol: 'network' }, { reset: true },
    ]) {
        await assert.rejects(f.handler('upload_sketch', { ...uploadInput, ...override } as AiToolInput,
            new AbortController().signal, () => {}), code('INVALID_ARGUMENTS'));
    }
});

test('upload holds the operation lock through cancellation and retains completed write evidence', async () => {
    let finish!: () => void;
    const controller = new AbortController();
    const f = fixture({ upload: async (target, request) => {
        await new Promise<void>(resolve => { finish = resolve; });
        return uploaded(target, request);
    } });
    const pending = f.handler('upload_sketch', uploadInput, controller.signal, () => {});
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    await assert.rejects(f.handler('capture_serial_output', serialInput, new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('install_library', installationInput, new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('decode_esp32_backtrace', { sketchPath: '/sketch', log: 'PC: 0x40001234' }, new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('upload_sketch', uploadInput, new AbortController().signal, () => {}), code('BUSY'));
    await call(f, 'get_project_context');
    controller.abort(); finish();
    const result = await pending as UploadResult;
    assert.equal(result.status, 'canceled');
    assert.equal(result.error?.code, 'CANCELED');
    assert.equal(result.exitCode, 0);
    assert.equal(result.build?.id, 'a'.repeat(64), 'Completed writes and their build identity remain observable.');
    assert.ok(result.notes.some(note => /may already have been programmed/.test(note)));
    assert.equal(f.invalidated(), 0, 'Cancellation does not destroy the verified build.');
    f.dependencies.upload = async () => { throw new AiBridgeError('STALE_BUILD', 'Compile again.'); };
    await assert.rejects(f.handler('upload_sketch', uploadInput, new AbortController().signal, () => {}), code('STALE_BUILD'));
    assert.equal((await call(f) as AiOperationResult).status, 'success', 'Failures release the operation lock.');
});

test('upload guard detects changes across asynchronous preflight before device mutation', async () => {
    for (const change of ['source', 'profile', 'toolchain', 'active', 'trust', 'dirty', 'readiness', 'cancellation']) {
        let revision = 0, trusted = true, dirty = false, ready = true, version = 'initial', active = '/sketch', mutations = 0;
        const controller = new AbortController();
        const f = fixture({ revision: () => revision, isTrusted: () => trusted, hasUnsavedSketchDocuments: () => dirty,
            cliInfo: () => ({ executable: '/tools/cli', version }), activeSketchPath: () => active, isReady: () => ready });
        f.dependencies.inspect = () => ({ ...f.target });
        f.dependencies.upload = async (target, request, _signal, _progress, assertCurrent) => {
            await Promise.resolve();
            if (change === 'source') { revision++; }
            if (change === 'profile') { f.target.fingerprint = 'changed'; }
            if (change === 'toolchain') { version = 'changed'; }
            if (change === 'active') { active = '/other-sketch'; }
            if (change === 'trust') { trusted = false; }
            if (change === 'dirty') { dirty = true; }
            if (change === 'readiness') { ready = false; }
            if (change === 'cancellation') { controller.abort(); }
            assertCurrent(); mutations++;
            return uploaded(target, request);
        };
        const expected = change === 'trust' ? 'WORKSPACE_UNTRUSTED' : change === 'dirty' ? 'UNSAVED_DOCUMENTS'
            : change === 'readiness' ? 'CLI_NOT_READY' : change === 'cancellation' ? 'CANCELED' : 'STALE_INPUT';
        await assert.rejects(f.handler('upload_sketch', uploadInput, controller.signal, () => {}), code(expected));
        assert.equal(mutations, 0);
    }
});

test('upload completion preserves build and process evidence if the source changes', async () => {
    let revision = 0;
    const f = fixture({ revision: () => revision, upload: async (target, request) => {
        revision++;
        return uploaded(target, request);
    } });
    const result = await f.handler('upload_sketch', uploadInput, new AbortController().signal, () => {}) as UploadResult;
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'STALE_INPUT');
    assert.equal(result.exitCode, 0);
    assert.equal(result.build?.artifacts[0].sha256, 'b'.repeat(64));
    assert.match(result.stdout, /uploaded/);
});

test('upload waits for existing compilation or serial capture instead of racing it', async () => {
    for (const operation of ['compile_sketch', 'capture_serial_output'] as const) {
        let finish!: () => void;
        const f = fixture();
        const compile = f.dependencies.compile;
        f.dependencies.compile = async (...args) => { await new Promise<void>(resolve => { finish = resolve; }); return compile(...args); };
        f.dependencies.capture = async (_target, request) => {
            await new Promise<void>(resolve => { finish = resolve; }); return captured(request);
        };
        const pending = f.handler(operation, operation === 'compile_sketch' ? { sketchPath: '/sketch' } : serialInput,
            new AbortController().signal, () => {});
        await assert.rejects(f.handler('upload_sketch', uploadInput, new AbortController().signal, () => {}), code('BUSY'));
        finish(); await pending;
    }
});

function installed(target: ProjectInspection): LibraryInstallationResult {
    return {
        schemaVersion: 1, status: 'success', outcome: 'installed', scope: 'user_libraries',
        target: { sketchPath: target.sketchPath, ...(target.resolvedProfile ? { profile: target.resolvedProfile } : {}) },
        library: 'Sensor Library', version: '2.0.0', previousVersions: ['1.0.0'], installedVersions: ['2.0.0'],
        changesMayHaveOccurred: true,
        changes: { added: [{ name: 'Sensor Library', version: '2.0.0' }], removed: [{ name: 'Sensor Library', version: '1.0.0' }], complete: true },
        exitCode: 0, stdout: 'private password', stderr: '', truncated: false, durationMs: 1, notes: ['private password'],
    };
}

const installationInput = { sketchPath: '/sketch', library: 'Sensor Library', version: '2.0.0' };

test('installation routes exact package, version and profile and redacts structured completion', async () => {
    let installs = 0;
    const f = fixture({ install: async (target, library, version, _signal, progress, assertCurrent) => {
        installs++;
        assert.equal(library, 'Sensor Library');
        assert.equal(version, '2.0.0');
        assert.equal(target.resolvedProfile, 'release');
        assertCurrent();
        progress({ message: 'Installing the requested indexed library.' });
        return installed(target);
    } });
    f.target.resolvedProfile = 'release';
    const inspected: unknown[] = [];
    f.dependencies.inspect = input => { inspected.push(input); return f.target; };
    const messages: string[] = [];
    const result = await f.handler('install_library', { ...installationInput, profile: 'release' }, new AbortController().signal,
        value => messages.push(value.message)) as LibraryInstallationResult;
    assert.equal(result.status, 'success');
    assert.equal(result.target.profile, 'release');
    assert.equal(result.scope, 'user_libraries');
    assert.deepEqual(result.installedVersions, ['2.0.0']);
    assert.equal(result.stdout, '<redacted>');
    assert.deepEqual(result.notes, ['<redacted>']);
    assert.ok(inspected.every(input => JSON.stringify(input) === JSON.stringify({ sketchPath: '/sketch', profile: 'release' })));
    assert.ok(messages.includes('Installing the requested indexed library.'));
    assert.equal(installs, 1);
    assert.equal(f.compiles(), 0);
});

test('installation does not require a board but enforces readiness, trust, dirty files and cancellation', async () => {
    const f = fixture({ install: async target => installed(target) });
    f.target.fqbn = undefined;
    f.target.canCompile = false;
    f.target.issues = [{ code: 'FQBN_REQUIRED', message: 'Select a board before compiling.' }];
    assert.equal((await f.handler('install_library', installationInput, new AbortController().signal, () => {}) as LibraryInstallationResult).status, 'success');
    for (const [overrides, expected] of [
        [{ isTrusted: () => false }, 'WORKSPACE_UNTRUSTED'], [{ isReady: () => false }, 'CLI_NOT_READY'],
        [{ hasUnsavedSketchDocuments: () => true }, 'UNSAVED_DOCUMENTS'],
    ] as [Partial<AiOperationDependencies>, string][]) {
        const blocked = fixture({ ...overrides, install: async () => assert.fail('Installation must not execute.') });
        await assert.rejects(blocked.handler('install_library', installationInput, new AbortController().signal, () => {}), code(expected));
    }
    const controller = new AbortController(); controller.abort();
    await assert.rejects(f.handler('install_library', installationInput, controller.signal, () => {}), code('CANCELED'));
});

test('installation holds the shared operation lock until cancellation or failure completes', async () => {
    let finish!: () => void;
    const controller = new AbortController();
    const f = fixture({ install: async target => {
        await new Promise<void>(resolve => { finish = resolve; });
        return installed(target);
    } });
    const pending = f.handler('install_library', installationInput, controller.signal, () => {});
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_ports'), code('BUSY'));
    await assert.rejects(f.handler('decode_esp32_backtrace', { sketchPath: '/sketch', log: 'PC: 0x40001234' }, new AbortController().signal, () => {}), code('BUSY'));
    await assert.rejects(f.handler('install_library', installationInput, new AbortController().signal, () => {}), code('BUSY'));
    await call(f, 'get_project_context');
    controller.abort(); finish();
    const canceled = await pending as LibraryInstallationResult;
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.error?.code, 'CANCELED');
    assert.deepEqual(canceled.installedVersions, ['2.0.0'], 'Cancellation cannot erase observed installed files.');
    f.dependencies.install = async () => { throw new AiBridgeError('LIBRARY_NOT_FOUND', 'No indexed package matched.'); };
    await assert.rejects(f.handler('install_library', installationInput, new AbortController().signal, () => {}), code('LIBRARY_NOT_FOUND'));
    assert.equal((await call(f) as AiOperationResult).status, 'success');

    const compile = f.dependencies.compile;
    f.dependencies.compile = async (...args) => { await new Promise<void>(resolve => { finish = resolve; }); return compile(...args); };
    const compiling = call(f);
    await assert.rejects(f.handler('install_library', installationInput, new AbortController().signal, () => {}), code('BUSY'));
    finish(); await compiling;
});

test('installation guard rejects context changes at asynchronous preflight boundaries before mutation', async () => {
    for (const change of ['source', 'profile', 'toolchain', 'active', 'trust', 'dirty', 'readiness', 'cancellation']) {
        let revision = 0, trusted = true, dirty = false, ready = true, version = 'initial', active = '/sketch', mutations = 0;
        const controller = new AbortController();
        const f = fixture({ revision: () => revision, isTrusted: () => trusted, hasUnsavedSketchDocuments: () => dirty,
            cliInfo: () => ({ executable: '/tools/cli', version }), activeSketchPath: () => active, isReady: () => ready });
        f.dependencies.inspect = () => ({ ...f.target });
        f.dependencies.install = async (target, _library, _version, _signal, _progress, assertCurrent) => {
            await Promise.resolve();
            if (change === 'source') { revision++; }
            if (change === 'profile') { f.target.fingerprint = 'changed'; }
            if (change === 'toolchain') { version = 'changed'; }
            if (change === 'active') { active = '/other-sketch'; }
            if (change === 'trust') { trusted = false; }
            if (change === 'dirty') { dirty = true; }
            if (change === 'readiness') { ready = false; }
            if (change === 'cancellation') { controller.abort(); }
            assertCurrent();
            mutations++;
            return installed(target);
        };
        const expected = change === 'trust' ? 'WORKSPACE_UNTRUSTED' : change === 'dirty' ? 'UNSAVED_DOCUMENTS'
            : change === 'readiness' ? 'CLI_NOT_READY' : change === 'cancellation' ? 'CANCELED' : 'STALE_INPUT';
        await assert.rejects(f.handler('install_library', installationInput, controller.signal, () => {}), code(expected));
        assert.equal(mutations, 0);
    }
});

test('installation completion preserves mutation facts when source, trust or saved documents change', async () => {
    for (const change of ['source', 'trust', 'dirty']) {
        let revision = 0, trusted = true, dirty = false;
        const f = fixture({ revision: () => revision, isTrusted: () => trusted, hasUnsavedSketchDocuments: () => dirty });
        f.dependencies.install = async target => {
            if (change === 'source') { revision++; }
            if (change === 'trust') { trusted = false; }
            if (change === 'dirty') { dirty = true; }
            return installed(target);
        };
        const result = await f.handler('install_library', installationInput, new AbortController().signal, () => {}) as LibraryInstallationResult;
        assert.equal(result.status, 'failed');
        assert.equal(result.error?.code, change === 'trust' ? 'WORKSPACE_UNTRUSTED' : change === 'dirty' ? 'UNSAVED_DOCUMENTS' : 'STALE_INPUT');
        assert.equal(result.outcome, 'installed');
        assert.equal(result.changesMayHaveOccurred, true);
        assert.deepEqual(result.changes.added, [{ name: 'Sensor Library', version: '2.0.0' }]);
        assert.deepEqual(result.installedVersions, ['2.0.0']);
        assert.match(result.notes.at(-1)!, /not been rolled back/);
        assert.equal(f.compiles(), 0);
    }
});

test('decoding uses the requested profile without compilation and redacts returned frame details', async () => {
    let decodedLog: string | undefined;
    const f = fixture({ decode: async (target, log) => { decodedLog = log; return decoded(target); } });
    f.target.resolvedProfile = 'debug';
    f.dependencies.inspect = input => { assert.equal(input.profile, 'debug'); return f.target; };
    const result = await f.handler('decode_esp32_backtrace', { sketchPath: '/sketch', profile: 'debug', log: 'PC: 0x40001234' }, new AbortController().signal, () => {}) as BacktraceDecodeResult;
    assert.equal(decodedLog, 'PC: 0x40001234');
    assert.equal(result.target.profile, 'debug');
    assert.equal(result.frames[0].functionName, '<redacted>');
    assert.equal(result.stdout, '<redacted>');
    assert.equal(f.compiles(), 0);
});

test('decoding shares the window operation lock and releases it after cancellation or failure', async () => {
    let finish!: () => void;
    const controller = new AbortController();
    const f = fixture({ decode: async (target) => {
        await new Promise<void>(resolve => { finish = resolve; });
        return decoded(target);
    } });
    const input = { sketchPath: '/sketch', log: 'PC: 0x40001234' };
    const pending = f.handler('decode_esp32_backtrace', input, controller.signal, () => {});
    await assert.rejects(call(f), code('BUSY'));
    await assert.rejects(call(f, 'list_dependencies'), code('BUSY'));
    await assert.rejects(f.handler('decode_esp32_backtrace', input, new AbortController().signal, () => {}), code('BUSY'));
    controller.abort(); finish();
    await assert.rejects(pending, code('CANCELED'));
    f.dependencies.decode = async () => { throw new AiBridgeError('BUILD_REQUIRED', 'A matching build is required.'); };
    await assert.rejects(f.handler('decode_esp32_backtrace', input, new AbortController().signal, () => {}), code('BUILD_REQUIRED'));
    assert.equal((await call(f) as AiOperationResult).status, 'success');
});

test('decoding rejects trust, readiness, dirty files and invalid context before tool execution', async () => {
    for (const [overrides, expected] of [
        [{ isTrusted: () => false }, 'WORKSPACE_UNTRUSTED'],
        [{ isReady: () => false }, 'CLI_NOT_READY'],
        [{ hasUnsavedSketchDocuments: () => true }, 'UNSAVED_DOCUMENTS'],
    ] as [Partial<AiOperationDependencies>, string][]) {
        const f = fixture({ ...overrides, decode: async () => assert.fail('Decoder must not execute.') });
        await assert.rejects(f.handler('decode_esp32_backtrace', { sketchPath: '/sketch', log: 'PC: 0x40001234' }, new AbortController().signal, () => {}), code(expected));
    }
    const invalid = fixture(); invalid.target.canCompile = false;
    await assert.rejects(invalid.handler('decode_esp32_backtrace', { sketchPath: '/sketch', log: 'PC: 0x40001234' }, new AbortController().signal, () => {}), code('INVALID_TARGET'));
});

test('decoding withholds frames when source, target, toolchain, trust or saved documents change', async () => {
    for (const change of ['source', 'profile', 'toolchain', 'trust', 'dirty']) {
        let revision = 0, trusted = true, dirty = false, version = 'initial';
        const f = fixture({ revision: () => revision, isTrusted: () => trusted, hasUnsavedSketchDocuments: () => dirty,
            cliInfo: () => ({ executable: '/tools/cli', version }) });
        f.dependencies.inspect = () => ({ ...f.target });
        f.dependencies.decode = async target => {
            if (change === 'source') { revision++; }
            if (change === 'profile') { f.target.fingerprint = 'changed'; }
            if (change === 'toolchain') { version = 'changed'; }
            if (change === 'trust') { trusted = false; }
            if (change === 'dirty') { dirty = true; }
            return decoded(target);
        };
        await assert.rejects(f.handler('decode_esp32_backtrace', { sketchPath: '/sketch', log: 'PC: 0x40001234' }, new AbortController().signal, () => {}),
            code(change === 'trust' ? 'WORKSPACE_UNTRUSTED' : change === 'dirty' ? 'UNSAVED_DOCUMENTS' : 'STALE_INPUT'));
        assert.equal(f.invalidated(), 0, 'a read-only decoding request must not rewrite build results');
    }
});

test('credential redaction handles quoted flags, nested fields and known values', () => {
    const flags = ['--upload-field', 'password=one', 'build.extra_flags=-DAPI_KEY="two words"', '--auth=three'];
    const values = collectSensitiveValues(flags);
    assert.deepEqual(values, ['two words', 'three', 'one']);
    assert.equal(redactText('one two words three', values), '<redacted> <redacted> <redacted>');
    assert.deepEqual(redactForAssistant({ nested: { access_token: 'hidden', flags } }, values), {
        nested: { access_token: '<redacted>', flags: ['--upload-field', 'password=<redacted>', 'build.extra_flags=-DAPI_KEY="<redacted>"', '--auth=<redacted>'] },
    });
});

test('verbose compiler definitions redact escaped string values before the log is retained', () => {
    for (const delimiter of ['\\"', '\\\\\\"']) {
        const command = 'avr-g++ -c "-DWIFI_PASSWORD=' + delimiter + 'secret phrase' + delimiter + '" main.cpp';
        assert.deepEqual(collectSensitiveValues([command]), ['secret phrase']);
        assert.equal(redactText(command), command.replace('secret phrase', '<redacted>'));
    }
});

test('generic token URL redaction preserves surrounding JSON delimiters and escapes', () => {
    const encoded = JSON.stringify({ url: 'https://example.invalid/?token=dummy', note: 'safe' });
    const parsed = JSON.parse(redactText(encoded));
    assert.equal(parsed.url, 'https://example.invalid/?token=<redacted>');
    assert.equal(parsed.note, 'safe');
    const escaped = JSON.stringify({ url: 'https://example.invalid/?token=dummy"quoted' });
    assert.doesNotThrow(() => JSON.parse(redactText(escaped)));
});

test('credential scanner handles long near-miss keys and preserves quoted JSON values', () => {
    const nearMiss = 'auth'.repeat(128 * 1024);
    assert.equal(redactText(nearMiss), nearMiss);
    assert.equal(redactText(nearMiss + '!'), nearMiss + '!');
    assert.deepEqual(JSON.parse(redactText('{"password":"hidden","api_key":"also hidden","safe":1}')), {
        password: '<redacted>', api_key: '<redacted>', safe: 1,
    });
    assert.equal(redactText('abc', ['a', 'b', 'c']), '<redacted><redacted><redacted>');
    assert.match(redactText('private', Array.from({ length: 33 }, (_, index) => `secret${index}`)), /Output omitted/);
});
