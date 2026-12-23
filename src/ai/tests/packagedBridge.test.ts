import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { createAiIpcServer } from '../ipcServer';
import { createAiOperationHandler } from '../operations';
import { inspectProject } from '../projectInspection';
import { runProcess } from '../processRunner';
import { collectSensitiveValues } from '../redaction';
import { AiBridgeError, type AiDiscoveryQuery, type OperationProgress, type ProjectInspection, type SerialCaptureRequest, type SerialMonitorResult, type UploadRequest, type UploadResult, type ProfileMutationResult, type ProfileSelectionResult } from '../contracts';
import type { BacktraceDecodeResult } from '../backtrace';
import type { LibraryInstallationResult } from '../libraryInstallation';
import { installPlatformForTarget } from '../platformInstallation';
import type { SerialCaptureResult } from '../serialCapture';
import type { ResetSerialCaptureResult } from '../resetSerialCapture';
import { CompileOutputCollector } from '../compileOutput';
import { FirmwareTestHistory } from '../firmwareTestHistory';
import { FirmwareAnalyzer } from '../firmwareAnalysis';
import { CompileLogStore } from '../compileLog';
import { snapshotCompileArtifacts, collectCompileArtifacts, unavailableCompileArtifacts } from '../compileArtifacts';

async function fixture() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amw-package-'));
    const sketchPath = path.join(directory, 'Blink');
    await fs.mkdir(path.join(sketchPath, '.vscode'), { recursive: true });
    await fs.writeFile(path.join(sketchPath, 'Blink.ino'), 'void setup() {}\nvoid loop() {}\n');
    await fs.writeFile(path.join(sketchPath, '.vscode', 'arduino.json'), JSON.stringify({ board: 'arduino:avr:uno' }));
    const launcher = path.join(directory, 'standalone-launcher.cjs');
    await fs.copyFile(path.join(process.cwd(), 'build', 'aiBridge.cjs'), launcher);
    let mode: 'success' | 'failure' | 'waiting' = 'success';
    let compiles = 0;
    let activeCompile: ReturnType<typeof runProcess> | undefined;
    const queries: AiDiscoveryQuery[] = [];
    const decodes: { target: ProjectInspection; log: string }[] = [];
    const installations: { target: ProjectInspection; library: string; version: string }[] = [];
    let platformVersion: string | undefined;
    let platformInstalls = 0;
    const platformIndex = () => ({ platforms: [{ id: 'arduino:avr', indexed: true, installed_version: platformVersion,
        latest_version: '1.8.6', releases: { '1.8.6': { version: '1.8.6', name: 'Arduino AVR Boards', compatible: true } } }] });
    const captures: { target: ProjectInspection; request: SerialCaptureRequest }[] = [];
    const resets: { target: ProjectInspection; request: SerialCaptureRequest }[] = [];
    const monitors: { action: 'start' | 'stop'; request: { port: string; baudRate?: number } }[] = [];
    const profiles: { action: 'create' | 'duplicate'; target: ProjectInspection; request: { name: string; sourceProfile?: string } }[] = [];
    const selections: { target: ProjectInspection; profile: string }[] = [];
    const uploads: { target: ProjectInspection; request: UploadRequest }[] = [];
    let partialDecode = false;
    let started!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const monitor = async (action: 'start' | 'stop', request: { port: string; baudRate?: number }, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialMonitorResult> => {
        assertCurrent();
        monitors.push({ action, request });
        progress({ message: `${action === 'start' ? 'Starting' : 'Stopping'} the visible monitor.` });
        if (mode === 'waiting') {
            started();
            await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => {
                reject(new AiBridgeError('CANCELED', 'Monitor operation canceled'));
            }, { once: true }));
        }
        return { schemaVersion: 1, action, status: mode === 'failure' ? 'failed' : 'success', ...request,
            monitorState: mode === 'failure' ? 'unknown' : action === 'start' ? 'running' : 'stopped', pending: false,
            startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:00.010Z', durationMs: 10,
            ...(mode === 'failure' ? { error: { code: 'SERIAL_MONITOR_FAILED', message: 'Monitor API failed.' } } : {}),
            notes: ['The visible monitor does not provide a transcript to the assistant.'] };
    };
    const mutateProfile = async (action: 'create' | 'duplicate', target: ProjectInspection, request: { name: string; sourceProfile?: string },
        signal: AbortSignal, progress: (value: OperationProgress) => void, guard: () => void): Promise<ProfileMutationResult> => {
        guard();
        profiles.push({ action, target, request });
        progress({ message: action === 'create' ? 'Compiling before saving the build profile...' : 'Copying the existing profile...' });
        if (mode === 'waiting') {
            started();
            await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new AiBridgeError('CANCELED', 'Profile request canceled')), { once: true }));
        }
        guard();
        return { schemaVersion: 1, action, status: mode === 'failure' ? 'failed' : 'success', profileName: request.name,
            profilePath: path.join(sketchPath, 'sketch.yaml'), sourceProfile: target.resolvedProfile, fqbn: target.fqbn,
            dependencies: target.declaredDependencies, compiled: action === 'create' && mode === 'success', durationMs: 10,
            ...(mode === 'failure' ? { error: { code: 'PROFILE_EXISTS', message: 'Destination already exists.' } } : {}),
            notes: ['Existing profiles and the current selection are preserved.'] };
    };
    const compileLogs = new CompileLogStore();
    const handler = createAiOperationHandler({
        compileLogs, firmwareAnalyzer: new FirmwareAnalyzer(), firmwareHistory: new FirmwareTestHistory(),
        firmwareWritesEnabled: () => true,
        firmwareTests: async (_target, request, _signal, _progress, assertCurrent) => {
            assertCurrent();
            return {
                schemaVersion: 1, port: request.port, baudRate: request.baudRate, status: 'success',
                firmware: 'dev', build: request.build ?? 'v1', tests: ['memory', 'benchmark'],
                results: request.tests.map(({ name }) => ({ name, status: 'passed', metrics: { us: 5 }, durationMs: 7 })),
                counts: { passed: request.tests.length, skipped: 0, failed: 0 }, complete: true, durationMs: 10,
                startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), notes: [],
            };
        },
        isTrusted: () => true, activeSketchPath: () => sketchPath, isReady: () => true,
        inspect: inspectProject, cliInfo: () => ({ executable: 'simulated-arduino-cli', version: 'test' }),
        hasUnsavedSketchDocuments: () => false, revision: () => 0,
        unsavedCompileInput: () => undefined, compileRevision: () => ({ revision: 0 }),
        startMonitor: (_target, request, signal, progress, assertCurrent) => monitor('start', request, signal, progress, assertCurrent),
        stopMonitor: (_target, request, signal, progress, assertCurrent) => monitor('stop', request, signal, progress, assertCurrent),
        createProfile: (target, request, signal, progress, guard) => mutateProfile('create', target, request, signal, progress, guard),
        duplicateProfile: (target, request, signal, progress, guard) => mutateProfile('duplicate', target, request, signal, progress, guard),
        selectProfile: async (target, request, signal, progress, guard): Promise<ProfileSelectionResult> => {
            guard();
            selections.push({ target, profile: request.profile });
            progress({ message: 'Selecting the requested profile...' });
            if (mode === 'waiting') {
                started();
                await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new AiBridgeError('CANCELED', 'Profile selection canceled')), { once: true }));
            }
            const configuration = JSON.parse(await fs.readFile(target.configurationPath, 'utf8'));
            const previousProfile = configuration.compile_profile;
            const changed = previousProfile !== request.profile;
            guard();
            if (mode === 'success' && changed) {
                await fs.writeFile(target.configurationPath, JSON.stringify({ ...configuration, compile_profile: request.profile }));
            }
            return { schemaVersion: 1, action: 'select', status: mode === 'failure' ? 'failed' : 'success',
                profileName: request.profile, previousProfile,
                profilePath: path.join(sketchPath, 'sketch.yaml'), configurationPath: target.configurationPath,
                fqbn: target.fqbn, changed: mode === 'success' && changed, durationMs: 1,
                ...(mode === 'failure' ? { error: { code: 'PROFILE_WRITE_FAILED', message: 'Configuration write failed.' } } : {}), notes: [] };
        },
        discover: async kind => kind === 'cores'
            ? { platforms: [{ id: 'arduino:avr', installed_version: '1.8.6' }] }
            : kind === 'libraries' ? { installed_libraries: [] } : { kind, entries: [] },
        query: async query => {
            queries.push(query);
            if (query.kind === 'boardDetails') {
                return { fqbn: 'arduino:avr:uno', name: 'Uno', version: '1.8.6',
                    build_properties: ['compiler.c.extra_flags=', 'compiler.cpp.extra_flags='], config_options: [
                    { option: 'clock', option_label: 'Clock', values: [
                        { value: 'default', value_label: 'Default clock', selected: true },
                        { value: 'slow', value_label: 'Slow clock' },
                    ] },
                ] };
            }
            if (query.kind === 'librarySearch') {
                return { status: 'success', libraries: [{ name: 'Sensor Library', available_versions: ['2.0.0', '1.0.0'],
                    latest: { version: '2.0.0', sentence: 'Read a sensor.', architectures: ['*'] } }] };
            }
            if (query.kind === 'platformSearch') { return platformIndex(); }
            return { installed_libraries: [
                { library: { name: 'Board Library', location: 'platform', container_platform: 'arduino:avr@1.8.6',
                    examples: [path.join(directory, 'board-package', 'examples', 'BoardExample')] } },
                { library: { name: 'Sensor Library', location: 'user',
                    examples: [path.join(directory, 'libraries', 'Sensor Library', 'examples', 'ReadSensor')] } },
            ] };
        },
        decode: async (target, log, _signal, progress): Promise<BacktraceDecodeResult> => {
            decodes.push({ target, log });
            progress({ message: 'Decoding fixture addresses with the selected profile build.' });
            return {
                schemaVersion: 1, status: partialDecode ? 'partial' : 'success',
                target: { sketchPath: target.sketchPath, profile: target.resolvedProfile, fqbn: target.fqbn!, buildPath: target.buildPath },
                architecture: 'xtensa', elfPath: path.join(target.buildPath, 'Blink.ino.elf'),
                decoderPath: path.join(directory, 'toolchain', 'xtensa-esp32-elf-addr2line'),
                frames: [
                    { address: '0x40012345', functionName: 'readSensor()', file: path.join(target.sketchPath, 'Blink.ino'), line: 12 },
                    ...(partialDecode ? [{ address: '0x40054321', functionName: '??', file: '??', line: 0 }] : []),
                ],
                stdout: '0x40012345: readSensor() at Blink.ino:12\n', stderr: '', truncated: false, durationMs: 1,
                notes: partialDecode ? ['One address has no available source symbols.'] : [],
            };
        },
        install: async (target, library, version, _signal, progress, assertCurrent): Promise<LibraryInstallationResult> => {
            assertCurrent();
            installations.push({ target, library, version });
            progress({ message: 'Installing the exact library version into user libraries.' });
            return {
                schemaVersion: 1, status: 'success', outcome: 'installed', scope: 'user_libraries',
                target: { sketchPath: target.sketchPath, ...(target.resolvedProfile ? { profile: target.resolvedProfile } : {}) },
                library, version, previousVersions: [], installedVersions: [version], changesMayHaveOccurred: true,
                changes: { added: [{ name: library, version }], removed: [], complete: true },
                exitCode: 0, stdout: 'Library installed.', stderr: '', truncated: false, durationMs: 1,
                notes: ['Profile declarations and isolated profile dependencies are unchanged.'],
            };
        },
        installPlatform: (target, platform, version, signal, progress, assertCurrent) => installPlatformForTarget({
            target, platform, version, signal, progress, assertCurrent,
            query: async args => args[1] === 'search' ? platformIndex() : {
                platforms: platformVersion ? [{ id: 'arduino:avr', indexed: true, installed_version: platformVersion }] : [],
            },
            run: async (id, requestedVersion) => {
                assert.equal(id, 'arduino:avr');
                platformVersion = requestedVersion;
                platformInstalls++;
                return { exitCode: 0, signal: null, stdout: 'Platform installed.', stderr: '', output: 'Platform installed.',
                    truncated: false, canceled: false, durationMs: 1 };
            },
        }),
        capture: async (target, request, signal, progress, assertCurrent): Promise<SerialCaptureResult> => {
            assertCurrent();
            captures.push({ target, request });
            progress({ message: 'Capturing fixture serial output.' });
            if (mode === 'waiting') {
                started();
                await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => {
                    reject(new AiBridgeError('CANCELED', 'Capture canceled'));
                }, { once: true }));
            }
            return { schemaVersion: 1, request, status: 'success', stopReason: request.until ? 'matched' : 'duration',
                ...(request.until ? { matchedEvent: request.until[0] } : {}),
                output: 'Sensor: 21\n', stderr: '', receivedBytes: 11, returnedBytes: 11,
                truncated: false, stderrTruncated: false, startedAt: '2026-01-01T00:00:00.000Z',
                completedAt: '2026-01-01T00:00:10.000Z', durationMs: 10000, exitCode: null, signal: null,
                notes: ['The running firmware is not verified against this sketch.'] };
        },
        resetCapture: async (target, request, signal, progress, assertCurrent): Promise<ResetSerialCaptureResult> => {
            assertCurrent();
            resets.push({ target, request });
            progress({ message: 'Resetting once after the fixture serial reader is ready.' });
            if (mode === 'waiting') {
                started();
                await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => {
                    reject(new AiBridgeError('CANCELED', 'Reset capture canceled'));
                }, { once: true }));
            }
            const resetAt = '2026-01-01T00:00:00.000Z';
            return { schemaVersion: 1, request, status: mode === 'failure' ? 'failed' : 'success', stopReason: 'duration',
                output: 'Boot complete\n', stderr: '', receivedBytes: 14, returnedBytes: 14,
                truncated: false, stderrTruncated: false, startedAt: resetAt,
                completedAt: '2026-01-01T00:00:10.000Z', durationMs: 10000, exitCode: 0, signal: null,
                reset: { method: 'esp32-rts', status: mode === 'failure' ? 'uncertain' : 'signal_sent', startedAt: resetAt,
                    completedAt: mode === 'failure' ? null : '2026-01-01T00:00:00.200Z' },
                connection: { readyAt: resetAt, initialPort: request.port, finalPort: request.port, reconnectCount: mode === 'failure' ? 1 : 0 },
                startupOutputMayBeIncomplete: mode === 'failure',
                ...(mode === 'failure' ? { error: { code: 'RESET_UNCONFIRMED', message: 'The reset outcome is uncertain.' } } : {}),
                notes: ['Reset signaling does not establish successful firmware initialization.'] };
        },
        upload: async (target, request, signal, progress, assertCurrent): Promise<UploadResult> => {
            assertCurrent();
            uploads.push({ target, request });
            progress({ message: 'Uploading fixture firmware to the selected port.' });
            if (mode === 'waiting') {
                started();
                await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => {
                    reject(new AiBridgeError('CANCELED', 'Upload canceled'));
                }, { once: true }));
            }
            return { schemaVersion: 1, operationId: 'simulated-upload', status: mode === 'failure' ? 'failed' : 'success',
                target: { sketchPath: target.sketchPath, ...(target.resolvedProfile ? { profile: target.resolvedProfile } : {}),
                    fqbn: target.fqbn!, port: request.port, protocol: 'serial', buildPath: target.buildPath },
                build: { id: 'a'.repeat(64), compiledAt: '2026-01-01T00:00:00.000Z',
                    artifacts: [{ name: 'Blink.ino.hex', size: 16, sha256: 'b'.repeat(64) }] },
                exitCode: mode === 'failure' ? 1 : 0, stdout: 'Upload transcript.', stderr: '', truncated: false,
                durationMs: 100, cliVersion: 'test', notes: ['The currently running firmware is not verified.'],
                ...(mode === 'failure' ? { error: { code: 'UPLOAD_FAILED', message: 'Fixture upload failed.' } } : {}) };
        },
        compile: async (target, signal, progress, checkCurrent) => {
            compiles++;
            progress({ message: 'Simulated extension compiler starting.' });
            await fs.mkdir(target.buildPath, { recursive: true });
            const snapshot = await snapshotCompileArtifacts(target);
            const output = new CompileOutputCollector(target.sketchPath);
            const operationId = randomUUID();
            const log = compileLogs.begin(target.sketchPath, operationId);
            const code = mode === 'success' ? `
                require('node:fs').writeFileSync(process.argv[1], 'firmware-${compiles}');
                console.log('compiled');
                console.log('avr-g++ -c -DAPI_KEY=dummy-secret Blink.ino.cpp -o Blink.ino.cpp.o');
                console.log('verbose output\\n'.repeat(5000));
                console.log('Sketch uses 1000 bytes (10%) of program storage space. Maximum is 10000 bytes.');
                console.log('Global variables use 100 bytes (5%) of dynamic memory, leaving 1900 bytes for local variables. Maximum is 2000 bytes.');
                console.error('Blink.ino:3:2: warning: fixture warning [-Wunused-variable]');
                console.log('');
                console.log('Used library'.padEnd(20) + 'Version'.padEnd(10) + 'Path');
                console.log('Sensor Library'.padEnd(20) + '2.1.0'.padEnd(10) + '/profile cache/libraries/SensorLibrary');
                console.log('');
                console.log('Used platform'.padEnd(20) + 'Version'.padEnd(10) + 'Path');
                console.log('arduino:avr'.padEnd(20) + '1.8.6'.padEnd(10) + '/profile cache/packages/arduino/hardware/avr/1.8.6');
            ` : mode === 'failure'
                ? 'console.error("Blink.ino:5: error: fixture compile failure"); process.exitCode=2;' : 'console.log("ready"); setInterval(()=>{},1000);';
            const running = runProcess(process.execPath, ['-e', code, path.join(target.buildPath, 'Blink.ino.bin')], {
                signal, maxOutputBytes: 64 * 1024, sensitiveValues: collectSensitiveValues(target.compileArgs),
                onStdout: value => { log.append(value); output.stdout(value); if (value.includes('ready')) { started(); } },
                onStderr: value => { log.append(value); output.stderr(value); },
            });
            activeCompile = running;
            const result = await running;
            const status = result.canceled ? 'canceled' : result.exitCode === 0 ? 'success' : 'failed';
            if (status === 'success') { assert.equal(checkCurrent(), undefined); }
            return {
                schemaVersion: 1, operationId, target, compileLog: log.finish(result.linesOmitted),
                status,
                exitCode: result.exitCode, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
                durationMs: result.durationMs, truncated: result.truncated, cliVersion: 'test',
                ...output.finish({ status, linesOmitted: result.linesOmitted }),
                artifacts: status === 'success' ? await collectCompileArtifacts(target, snapshot)
                    : unavailableCompileArtifacts('Compilation did not succeed.'),
            };
        },
    });
    const sessionDirectory = path.join(directory, 'ai-bridge');
    const server = await createAiIpcServer({ sessionDirectory, sketchPath, handler, isTrusted: () => true });
    const child = spawn(process.execPath, [launcher, '--session-dir', sessionDirectory], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const replies = new Map<number, (value: any) => void>();
    const notifications: any[] = [];
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
        const frame = JSON.parse(line);
        if (typeof frame.id === 'number') { replies.get(frame.id)?.(frame); }
        else { notifications.push(frame); }
    });
    const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + '\n');
    const request = (id: number, method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`No bridge response for ${method}; stderr=${stderr}`)), 5000);
        replies.set(id, value => { clearTimeout(timeout); replies.delete(id); resolve(value); });
        send({ jsonrpc: '2.0', id, method, params });
    });
    await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'simulated-client', version: 'test' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return {
        sketchPath, request, send, notifications, startedPromise, queries, decodes, installations, captures, resets, monitors, profiles, selections, uploads, input: child.stdin,
        selectEsp32: () => fs.writeFile(path.join(sketchPath, '.vscode', 'arduino.json'), JSON.stringify({ board: 'esp32:esp32:esp32s3' })),
        addProfile: () => fs.writeFile(path.join(sketchPath, 'sketch.yaml'), 'profiles:\n  release:\n    fqbn: arduino:avr:uno\n    platforms:\n      - platform: arduino:avr (1.8.6)\n    libraries:\n      - Missing (1.0.0)\n'),
        addEsp32Profile: () => fs.writeFile(path.join(sketchPath, 'sketch.yaml'), 'profiles:\n  debug:\n    fqbn: esp32:esp32:esp32\n    platforms:\n      - platform: esp32:esp32 (3.3.2)\n'),
        mode: (value: typeof mode) => { mode = value; },
        partialDecode: (value: boolean) => { partialDecode = value; },
        compiles: () => compiles,
        platformInstalls: () => platformInstalls,
        compileResult: () => activeCompile,
        waitForExit: async () => {
            let timeout: NodeJS.Timeout | undefined;
            try {
                return await Promise.race([exited, new Promise<never>((_resolve, reject) => {
                    timeout = setTimeout(() => reject(new Error('Bridge did not exit after terminal shutdown')), 3000);
                })]);
            } finally { clearTimeout(timeout); }
        },
        close: async () => {
            child.stdin.end();
            await exited;
            await activeCompile;
            await server.dispose();
            lines.close();
            await fs.rm(directory, { recursive: true, force: true });
            assert.equal(stderr, '', 'stdio protocol must have no unexpected diagnostics');
        },
    };
}

test('packaged MCP previews, applies once and invalidates a changed build profile', async () => {
    const f = await fixture();
    try {
        await f.addProfile();
        const profilePath = path.join(f.sketchPath, 'sketch.yaml');
        const original = await fs.readFile(profilePath, 'utf8');
        const target = { sketchPath: f.sketchPath, profile: 'release' };
        const proposed = { ...target, defines: { DEV: '1' }, removeLocalPaths: true, makeDefault: true };
        const response = await f.request(2, 'tools/call', { name: 'preview_build_profile_changes', arguments: proposed });
        assert.equal(response.result.isError, false, JSON.stringify(response));
        const { applied, previewId, changes } = response.result.structuredContent;
        assert.equal(applied, false);
        assert.ok(changes.length >= 3);
        assert.equal(await fs.readFile(profilePath, 'utf8'), original);
        const update = { name: 'update_build_profile', arguments: { ...target, previewId } };
        const committed = await f.request(3, 'tools/call', update);
        assert.equal(committed.result.structuredContent.applied, true, JSON.stringify(committed));
        const changed = await fs.readFile(profilePath, 'utf8');
        assert.match(changed, /remove_local_paths: true/);
        assert.match(changed, /-DDEV=1/);
        const current = inspectProject(target, f.sketchPath);
        assert.equal(current.removeLocalPaths, true);
        assert.equal(current.defaultProfile, 'release');
        assert.equal(current.buildProperties.length, 2);
        const repeated = await f.request(4, 'tools/call', update);
        assert.equal(repeated.result.structuredContent.error.code, 'STALE_PREVIEW');
        const next = await f.request(5, 'tools/call', { name: 'preview_build_profile_changes', arguments: { ...target, removeLocalPaths: false } });
        const edited = changed + '# concurrent edit\n';
        await fs.writeFile(profilePath, edited);
        const stale = await f.request(6, 'tools/call', { name: 'update_build_profile',
            arguments: { ...target, previewId: next.result.structuredContent.previewId } });
        assert.equal(stale.result.structuredContent.error.code, 'STALE_PREVIEW');
        assert.equal(await fs.readFile(profilePath, 'utf8'), edited);
        assert.equal(f.compiles(), 0);
    } finally { await f.close(); }
});

test('packaged bridge creates and duplicates explicit build profiles and preserves backend failure details', async () => {
    const f = await fixture();
    try {
        await f.addProfile();
        const created = await f.request(2, 'tools/call', { name: 'create_build_profile', arguments: {
            sketchPath: f.sketchPath, name: 'frozen', profile: 'release',
        } });
        assert.equal(created.result.isError, false);
        assert.equal(created.result.structuredContent.profileName, 'frozen');
        assert.equal(created.result.structuredContent.compiled, true);
        assert.equal(f.profiles[0].target.resolvedProfile, 'release');
        assert.deepEqual(f.profiles[0].request, { name: 'frozen' });
        const copied = await f.request(3, 'tools/call', { name: 'duplicate_build_profile', arguments: {
            sketchPath: f.sketchPath, name: 'copy', sourceProfile: 'release',
        } });
        assert.equal(copied.result.isError, false);
        assert.equal(copied.result.structuredContent.compiled, false);
        assert.equal(copied.result.structuredContent.sourceProfile, 'release');
        assert.deepEqual(f.profiles[1].request, { name: 'copy', sourceProfile: 'release' });
        f.mode('failure');
        const failed = await f.request(4, 'tools/call', { name: 'create_build_profile', arguments: {
            sketchPath: f.sketchPath, name: 'frozen', profile: 'release',
        } });
        assert.equal(failed.result.isError, true);
        assert.equal(failed.result.structuredContent.error.code, 'PROFILE_EXISTS');
        assert.equal(f.profiles.length, 3);
        assert.equal(f.compiles(), 0, 'Profile creation owns its compile instead of dispatching compile_sketch again.');
        assert.equal(f.uploads.length, 0);
        assert.equal(f.monitors.length, 0);
    } finally { await f.close(); }
});

test('packaged bridge selects an exact profile, reports unchanged reselection, and preserves failures', async () => {
    const f = await fixture();
    try {
        await f.addProfile();
        const profilePath = path.join(f.sketchPath, 'sketch.yaml');
        const yaml = await fs.readFile(profilePath, 'utf8');
        const args = { sketchPath: f.sketchPath, profile: 'release' };
        const selected = await f.request(2, 'tools/call', { name: 'select_build_profile', arguments: args });
        assert.equal(selected.result.isError, false);
        assert.equal(selected.result.structuredContent.status, 'success');
        assert.equal(selected.result.structuredContent.profileName, 'release');
        assert.equal(selected.result.structuredContent.changed, true);
        assert.equal(f.selections[0].target.resolvedProfile, 'release');
        assert.equal(f.selections[0].profile, 'release');
        const context = await f.request(3, 'tools/call', { name: 'get_project_context', arguments: { sketchPath: f.sketchPath } });
        assert.equal(context.result.structuredContent.activeProfile, 'release');
        const unchanged = await f.request(4, 'tools/call', { name: 'select_build_profile', arguments: args });
        assert.equal(unchanged.result.isError, false);
        assert.equal(unchanged.result.structuredContent.changed, false);
        assert.equal(unchanged.result.structuredContent.previousProfile, 'release');
        f.mode('failure');
        const failed = await f.request(5, 'tools/call', { name: 'select_build_profile', arguments: args });
        assert.equal(failed.result.isError, true);
        assert.equal(failed.result.structuredContent.error.code, 'PROFILE_WRITE_FAILED');
        assert.equal(f.selections.length, 3);
        assert.equal(await fs.readFile(profilePath, 'utf8'), yaml);
        assert.equal(f.compiles(), 0);
        assert.equal(f.profiles.length, 0);
        assert.equal(f.uploads.length, 0);
        assert.equal(f.monitors.length, 0);
    } finally { await f.close(); }
});

test('packaged bridge cancels profile mutations without replaying writes', async () => {
    for (const name of ['create_build_profile', 'duplicate_build_profile', 'select_build_profile'] as const) {
        const f = await fixture();
        try {
            await f.addProfile();
            f.mode('waiting');
            const response = f.request(2, 'tools/call', { name, arguments: { sketchPath: f.sketchPath,
                ...(name === 'select_build_profile' ? { profile: 'release' } : { name: 'copy',
                    ...(name === 'create_build_profile' ? { profile: 'release' } : { sourceProfile: 'release' }) }) } });
            await f.startedPromise;
            f.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
            assert.equal((await response).error.code, -32800);
            assert.equal(f.profiles.length + f.selections.length, 1);
            const config = JSON.parse(await fs.readFile(path.join(f.sketchPath, '.vscode', 'arduino.json'), 'utf8'));
            assert.equal(config.compile_profile, undefined, 'Canceling a pending selection must not write configuration.');
            assert.equal(f.uploads.length, 0);
        } finally { await f.close(); }
    }
});

test('standalone packaged bridge reaches extension operations and reports compile completion/errors', async () => {
    const f = await fixture();
    try {
        const tools = await f.request(2, 'tools/list');
        assert.equal(tools.result.tools.length, 28);
        const context = await f.request(3, 'tools/call', { name: 'get_project_context', arguments: { sketchPath: f.sketchPath } });
        assert.equal(context.result.structuredContent.fqbn, 'arduino:avr:uno');
        const compile = await f.request(4, 'tools/call', { name: 'compile_sketch', arguments: { sketchPath: f.sketchPath }, _meta: { progressToken: 'compile-progress' } });
        assert.equal(compile.result.structuredContent.status, 'success');
        assert.equal(compile.result.structuredContent.exitCode, 0);
        assert.equal(compile.result.structuredContent.diagnostics.items[0].line, 3);
        assert.equal(compile.result.structuredContent.diagnostics.items[0].code, '-Wunused-variable');
        assert.equal(compile.result.structuredContent.memory.flash.usedBytes, 1000);
        assert.equal(compile.result.structuredContent.memory.ram.usedBytes, 100);
        assert.equal(compile.result.structuredContent.cliVersion, 'test');
        assert.equal(compile.result.structuredContent.dependencies.status, 'available');
        assert.deepEqual(compile.result.structuredContent.dependencies.libraries, [
            { name: 'Sensor Library', version: '2.1.0', path: '/profile cache/libraries/SensorLibrary' },
        ]);
        assert.deepEqual(compile.result.structuredContent.dependencies.platforms, [
            { id: 'arduino:avr', version: '1.8.6', path: '/profile cache/packages/arduino/hardware/avr/1.8.6' },
        ]);
        assert.equal(compile.result.structuredContent.artifacts.files[0].path, path.join(compile.result.structuredContent.target.buildPath, 'Blink.ino.bin'));
        assert.deepEqual(JSON.parse(compile.result.content[0].text), compile.result.structuredContent);
        const { operationId, compileLog, truncated, stdout } = compile.result.structuredContent;
        assert.ok(compileLog.complete && truncated && Buffer.byteLength(stdout) <= 2048);
        assert.doesNotMatch(stdout, /avr-g\+\+/);
        const readLog = async (id: number, operationId: string, filter: string, file?: string) =>
            (await f.request(id, 'tools/call', { name: 'get_compile_log', arguments: { sketchPath: f.sketchPath, operationId, filter, file } })).result;
        const invocation = await readLog(40, operationId, 'invocation', 'Blink.ino');
        assert.equal(invocation.isError, false);
        assert.equal(invocation.structuredContent.output.trim(), 'avr-g++ -c -DAPI_KEY=<redacted> Blink.ino.cpp -o Blink.ino.cpp.o');
        assert.doesNotMatch(JSON.stringify(invocation), /dummy-secret/);
        const warning = await readLog(41, operationId, 'warnings', 'Blink.ino');
        assert.match(warning.structuredContent.output, /fixture warning/);
        assert.equal(f.compiles(), 1);
        assert.ok(f.notifications.some(frame => frame.method === 'notifications/progress'));
        f.mode('failure');
        const failure = await f.request(5, 'tools/call', { name: 'compile_sketch', arguments: { sketchPath: f.sketchPath } });
        assert.equal(failure.result.isError, true);
        assert.equal(failure.result.structuredContent.exitCode, 2);
        assert.match(failure.result.structuredContent.stderr, /fixture compile failure/);
        assert.equal(failure.result.structuredContent.diagnostics.items[0].line, 5);
        assert.equal(failure.result.structuredContent.diagnostics.items[0].severity, 'error');
        assert.equal(failure.result.structuredContent.memory.status, 'unavailable');
        assert.equal(failure.result.structuredContent.dependencies.status, 'unavailable');
        assert.deepEqual(failure.result.structuredContent.artifacts.files, []);
        const stale = await readLog(42, operationId, 'warnings');
        assert.equal(stale.structuredContent.error.code, 'COMPILE_LOG_UNAVAILABLE');
        const errors = await readLog(43, failure.result.structuredContent.operationId, 'errors');
        assert.equal(errors.isError, false);
        assert.match(errors.structuredContent.output, /fixture compile failure/);
        f.mode('success');
        const clean = await f.request(6, 'tools/call', { name: 'compile_sketch', arguments: { sketchPath: f.sketchPath, clean: true } });
        assert.equal(clean.result.structuredContent.status, 'success');
        assert.ok(clean.result.structuredContent.target.compileArgs.includes('--clean'));
        assert.equal(f.compiles(), 3);
        assert.equal((await f.request(7, 'tools/call', { name: 'upload', arguments: { sketchPath: f.sketchPath } })).error.code, -32602);
    } finally { await f.close(); }
});

test('packaged context separates YAML default, Arduino Home selection and request target', async () => {
    const f = await fixture();
    try {
        const configPath = path.join(f.sketchPath, '.vscode', 'arduino.json');
        const config = JSON.stringify({ compile_profile: 'bench' });
        await fs.writeFile(configPath, config);
        await fs.writeFile(path.join(f.sketchPath, 'sketch.yaml'), JSON.stringify({
            default_profile: 'release',
            profiles: {
                release: { fqbn: 'arduino:avr:uno' },
                bench: { fqbn: 'arduino:avr:nano' },
                dev: { fqbn: 'esp32:esp32:esp32' },
            },
        }));
        const response = await f.request(2, 'tools/call', {
            name: 'get_project_context', arguments: { sketchPath: f.sketchPath, profile: 'dev' },
        });
        const context: ProjectInspection = response.result.structuredContent;
        assert.equal(context.defaultProfile, 'release');
        assert.equal(context.activeProfile, 'bench');
        assert.equal(context.resolvedProfile, 'dev');
        assert.equal('selectedProfile' in context, false);
        assert.equal(context.fqbn, 'esp32:esp32:esp32');
        assert.deepEqual(context.availableProfiles.map(p => [p.name, p.isDefault, p.isActive, p.isResolved]), [
            ['bench', false, true, false],
            ['dev', false, false, true],
            ['release', true, false, false],
        ]);
        const next = await f.request(3, 'tools/call', { name: 'get_project_context', arguments: { sketchPath: f.sketchPath } });
        assert.equal(next.result.structuredContent.resolvedProfile, 'bench');
        assert.equal(next.result.structuredContent.fqbn, 'arduino:avr:nano');
        assert.equal(await fs.readFile(configPath, 'utf8'), config);
        assert.equal(f.compiles(), 0);
    } finally { await f.close(); }
});

test('standalone packaged bridge returns profile context and dependency comparison without compiling', async () => {
    const f = await fixture();
    try {
        await f.addProfile();
        const argumentsValue = { sketchPath: f.sketchPath, profile: 'release' };
        const context = await f.request(2, 'tools/call', { name: 'get_project_context', arguments: argumentsValue });
        assert.equal(context.result.isError, false);
        assert.equal(context.result.structuredContent.availableProfiles[0].name, 'release');
        assert.equal(context.result.structuredContent.resolvedProfile, 'release');
        const response = await f.request(3, 'tools/call', { name: 'list_dependencies', arguments: argumentsValue });
        assert.equal(response.result.isError, false, JSON.stringify(response));
        const report = response.result.structuredContent;
        assert.equal(report.profile, 'release');
        assert.equal(report.installed.scope, 'standard_cli_installations');
        assert.equal(report.comparison.platforms[0].status, 'installed');
        assert.equal(report.comparison.libraries[0].status, 'not_found');
        assert.equal(report.buildResolved.status, 'not_reported');
        assert.equal(f.compiles(), 0);
    } finally { await f.close(); }
});

test('standalone packaged bridge returns board options, library versions and filtered examples without compiling', async () => {
    const f = await fixture();
    try {
        await f.addProfile();
        const target = { sketchPath: f.sketchPath, profile: 'release' };
        const board = await f.request(2, 'tools/call', { name: 'get_board_details', arguments: target });
        assert.equal(board.result.isError, false, JSON.stringify(board));
        assert.equal(board.result.structuredContent.profile, 'release');
        assert.equal(board.result.structuredContent.board.fqbn, 'arduino:avr:uno');
        assert.equal(board.result.structuredContent.board.options[0].defaultValue, 'default');
        assert.equal(board.result.structuredContent.board.options[0].selectedValue, 'default');
        const search = await f.request(3, 'tools/call', { name: 'search_libraries', arguments: { ...target, query: '  sensor  ', limit: 1 } });
        assert.equal(search.result.isError, false, JSON.stringify(search));
        assert.equal(search.result.structuredContent.query, 'sensor');
        assert.equal(search.result.structuredContent.profile, 'release');
        assert.equal(search.result.structuredContent.returned, 1);
        assert.equal(search.result.structuredContent.libraries[0].latestVersion, '2.0.0');
        assert.deepEqual(search.result.structuredContent.libraries[0].versions, ['1.0.0', '2.0.0']);
        const boardExamples = await f.request(4, 'tools/call', { name: 'list_examples', arguments: { ...target, source: 'board' } });
        assert.equal(boardExamples.result.isError, false, JSON.stringify(boardExamples));
        assert.deepEqual(boardExamples.result.structuredContent.examples.map((example: any) => [example.name, example.source]), [['BoardExample', 'board']]);
        const libraryExamples = await f.request(5, 'tools/call', { name: 'list_examples', arguments: { ...target, source: 'libraries', library: '  Sensor Library  ', limit: 1 } });
        assert.equal(libraryExamples.result.isError, false, JSON.stringify(libraryExamples));
        assert.equal(libraryExamples.result.structuredContent.library, 'Sensor Library');
        assert.deepEqual(libraryExamples.result.structuredContent.examples.map((example: any) => [example.name, example.source]), [['ReadSensor', 'libraries']]);
        assert.deepEqual(f.queries, [
            { kind: 'boardDetails', sketchPath: f.sketchPath, fqbn: 'arduino:avr:uno' },
            { kind: 'librarySearch', sketchPath: f.sketchPath, query: 'sensor' },
            { kind: 'examples', sketchPath: f.sketchPath, fqbn: 'arduino:avr:uno' },
            { kind: 'examples', sketchPath: f.sketchPath },
        ]);
        assert.equal(f.compiles(), 0);
    } finally { await f.close(); }
});

test('standalone packaged bridge routes ESP32 logs and profiles with decoded and unresolved frames', async () => {
    const f = await fixture();
    try {
        await f.addEsp32Profile();
        const log = 'PC : 0x40012345\r\nBacktrace: 0x40012345:0x3ffb0020 0x40054321:0x3ffb0040\n';
        const args = { sketchPath: f.sketchPath, profile: 'debug', log };
        const response = await f.request(2, 'tools/call', {
            name: 'decode_esp32_backtrace', arguments: args, _meta: { progressToken: 'decode-progress' },
        });
        assert.equal(response.error, undefined, JSON.stringify(response));
        assert.equal(response.result.isError, false);
        const decoded = response.result.structuredContent;
        assert.equal(decoded.status, 'success');
        assert.equal(decoded.target.profile, 'debug');
        assert.equal(decoded.target.fqbn, 'esp32:esp32:esp32');
        assert.equal(decoded.target.sketchPath, f.sketchPath);
        assert.equal(decoded.elfPath, path.join(decoded.target.buildPath, 'Blink.ino.elf'));
        assert.equal(decoded.architecture, 'xtensa');
        assert.deepEqual(decoded.frames, [{ address: '0x40012345', functionName: 'readSensor()', file: path.join(f.sketchPath, 'Blink.ino'), line: 12 }]);
        assert.deepEqual(JSON.parse(response.result.content[0].text), decoded);
        assert.ok(f.notifications.some(frame => frame.method === 'notifications/progress' && frame.params.progressToken === 'decode-progress'));
        assert.equal(f.decodes.length, 1);
        assert.equal(f.decodes[0].target.resolvedProfile, 'debug');
        assert.equal(f.decodes[0].log, log);

        f.partialDecode(true);
        const partial = await f.request(3, 'tools/call', { name: 'decode_esp32_backtrace', arguments: args });
        assert.equal(partial.result.isError, false, 'Unresolved addresses are useful partial results, not tool failures');
        assert.equal(partial.result.structuredContent.status, 'partial');
        assert.deepEqual(partial.result.structuredContent.frames[1], { address: '0x40054321', functionName: '??', file: '??', line: 0 });
        assert.equal(partial.result.structuredContent.notes.length, 1);
        assert.deepEqual(JSON.parse(partial.result.content[0].text), partial.result.structuredContent);

        const invalid = await f.request(4, 'tools/call', { name: 'decode_esp32_backtrace', arguments: { ...args, elfPath: path.join(f.sketchPath, 'other.elf') } });
        assert.equal(invalid.error?.code, -32602);
        assert.equal(f.decodes.length, 2, 'Caller-selected ELF paths must never reach the extension decoder');
        assert.equal(f.compiles(), 0, 'Decoding must not compile or replace the firmware build');
    } finally { await f.close(); }
});

test('standalone packaged bridge routes exact library installation, profile and progress without compiling', async () => {
    const f = await fixture();
    try {
        await f.addProfile();
        const args = { sketchPath: f.sketchPath, profile: 'release', library: 'Missing', version: '1.0.0' };
        const response = await f.request(2, 'tools/call', {
            name: 'install_library', arguments: args, _meta: { progressToken: 'install-progress' },
        });
        assert.equal(response.error, undefined, JSON.stringify(response));
        assert.equal(response.result.isError, false);
        const result = response.result.structuredContent;
        assert.equal(result.status, 'success');
        assert.equal(result.scope, 'user_libraries');
        assert.equal(result.target.profile, 'release');
        assert.equal(result.target.sketchPath, f.sketchPath);
        assert.equal(result.library, 'Missing');
        assert.equal(result.version, '1.0.0');
        assert.deepEqual(result.installedVersions, ['1.0.0']);
        assert.deepEqual(JSON.parse(response.result.content[0].text), result);
        assert.ok(f.notifications.some(frame => frame.method === 'notifications/progress' && frame.params.progressToken === 'install-progress'));
        assert.equal(f.installations.length, 1);
        assert.equal(f.installations[0].target.resolvedProfile, 'release');
        assert.equal(f.installations[0].library, 'Missing');
        assert.equal(f.installations[0].version, '1.0.0');
        const invalid = await f.request(3, 'tools/call', { name: 'install_library', arguments: { ...args, gitUrl: 'https://example.invalid/library.git' } });
        assert.equal(invalid.error?.code, -32602);
        assert.equal(f.installations.length, 1, 'Unsupported source options never reach the installer.');
        assert.equal(f.compiles(), 0);
        assert.equal(f.decodes.length, 0);
    } finally { await f.close(); }
});

test('standalone packaged bridge searches for and installs a configured platform through the operation handler', async () => {
    const f = await fixture();
    try {
        const configurationPath = path.join(f.sketchPath, '.vscode', 'arduino.json');
        await fs.writeFile(configurationPath, '{}');
        const search = await f.request(2, 'tools/call', { name: 'search_platforms', arguments: {
            sketchPath: f.sketchPath, query: '  arduino:avr  ', limit: 1,
        } });
        assert.equal(search.result.isError, false);
        assert.equal(search.result.structuredContent.fqbn, undefined);
        assert.equal(search.result.structuredContent.platforms[0].id, 'arduino:avr');
        assert.deepEqual(search.result.structuredContent.platforms[0].versions, ['1.8.6']);
        assert.deepEqual(f.queries, [{ kind: 'platformSearch', sketchPath: f.sketchPath, query: 'arduino:avr' }]);

        await f.addProfile();
        const profilePath = path.join(f.sketchPath, 'sketch.yaml');
        const profileContents = await fs.readFile(profilePath, 'utf8');
        const args = { sketchPath: f.sketchPath, profile: 'release', platform: 'arduino:avr', version: '1.8.6' };
        const installed = await f.request(3, 'tools/call', { name: 'install_platform', arguments: args,
            _meta: { progressToken: 'platform-install' } });
        assert.equal(installed.result.isError, false, JSON.stringify(installed));
        const result = installed.result.structuredContent;
        assert.equal(result.outcome, 'installed');
        assert.equal(result.scope, 'shared_platforms');
        assert.equal(result.installedVersion, '1.8.6');
        assert.deepEqual(result.target, { sketchPath: f.sketchPath, profile: 'release' });
        assert.deepEqual(JSON.parse(installed.result.content[0].text), result);
        assert.ok(f.notifications.some(frame => frame.method === 'notifications/progress' && frame.params.progressToken === 'platform-install'));
        const repeated = await f.request(4, 'tools/call', { name: 'install_platform', arguments: args });
        assert.equal(repeated.result.structuredContent.outcome, 'already_installed');
        const conflict = await f.request(5, 'tools/call', { name: 'install_platform', arguments: { ...args, version: '1.8.7' } });
        assert.equal(conflict.result.isError, true);
        assert.equal(conflict.result.structuredContent.error.code, 'PROFILE_VERSION_CONFLICT');
        assert.equal(f.platformInstalls(), 1);
        assert.equal(f.compiles(), 0);
        assert.equal(await fs.readFile(profilePath, 'utf8'), profileContents);
        assert.equal(await fs.readFile(configurationPath, 'utf8'), '{}');
    } finally { await f.close(); }
});

test('standalone packaged bridge routes profile upload and returns its exact target, build identity and progress', async () => {
    const f = await fixture();
    try {
        await f.addProfile();
        const args = { sketchPath: f.sketchPath, profile: 'release', port: 'COM7' };
        const response = await f.request(2, 'tools/call', { name: 'upload_sketch', arguments: args,
            _meta: { progressToken: 'upload-progress' } });
        assert.equal(response.error, undefined, JSON.stringify(response));
        assert.equal(response.result.isError, false);
        const upload = response.result.structuredContent;
        assert.equal(upload.status, 'success');
        assert.deepEqual(upload.target, { ...args, fqbn: 'arduino:avr:uno', protocol: 'serial', buildPath: path.join(f.sketchPath, 'build', 'build_release') });
        assert.equal(upload.build.id, 'a'.repeat(64));
        assert.equal(upload.build.artifacts[0].sha256, 'b'.repeat(64));
        assert.deepEqual(JSON.parse(response.result.content[0].text), upload);
        assert.ok(f.notifications.some(frame => frame.method === 'notifications/progress' && frame.params.progressToken === 'upload-progress'));
        assert.equal(f.uploads.length, 1);
        assert.equal(f.uploads[0].target.resolvedProfile, 'release');
        assert.deepEqual(f.uploads[0].request, { port: 'COM7' });
        assert.equal(f.compiles(), 0, 'Upload does not implicitly compile a new build.');
        const invalid = await f.request(3, 'tools/call', { name: 'upload_sketch', arguments: { ...args, inputFile: '/tmp/arbitrary.bin' } });
        assert.equal(invalid.error?.code, -32602);
        assert.equal(f.uploads.length, 1);
        f.mode('failure');
        const failed = await f.request(4, 'tools/call', { name: 'upload_sketch', arguments: args });
        assert.equal(failed.result.isError, true);
        assert.equal(failed.result.structuredContent.error.code, 'UPLOAD_FAILED');
        assert.equal(failed.result.structuredContent.build.id, 'a'.repeat(64));
    } finally { await f.close(); }
});

test('packaged bridge forwards upload cancellation without retrying or compiling', async () => {
    const f = await fixture();
    try {
        f.mode('waiting');
        const upload = f.request(2, 'tools/call', { name: 'upload_sketch', arguments: { sketchPath: f.sketchPath, port: 'COM7' } });
        await f.startedPromise;
        f.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
        assert.equal((await upload).error.code, -32800);
        assert.equal(f.uploads.length, 1);
        assert.equal(f.compiles(), 0);
    } finally { await f.close(); }
});

test('packaged bridge routes event capture, verified ELF checks and firmware discovery, tests and suites', async () => {
    const f = await fixture();
    try {
        const port = { sketchPath: f.sketchPath, port: 'COM5', baudRate: 115200 };
        const events = await f.request(2, 'tools/call', { name: 'capture_serial_output',
            arguments: { ...port, until: 'Sensor:', timeoutMs: 180000 } });
        assert.equal(events.result.structuredContent.matchedEvent, 'Sensor:');
        assert.deepEqual(f.captures[0].request.until, ['Sensor:']);
        assert.equal(f.captures[0].request.durationMs, 180000);
        assert.equal(f.captures[0].request.maxOutputBytes, 8192);
        const list = await f.request(3, 'tools/call', { name: 'list_firmware_tests', arguments: port });
        assert.deepEqual(list.result.structuredContent.tests, ['memory', 'benchmark']);
        const expected = { ...port, firmware: 'dev', build: 'v1' };
        const testRun = await f.request(4, 'tools/call', { name: 'run_firmware_test', arguments: { ...expected, name: 'memory' } });
        assert.equal(testRun.result.structuredContent.counts.passed, 1);
        const suite = await f.request(5, 'tools/call', { name: 'run_firmware_test_suite',
            arguments: { ...expected, tests: [{ name: 'benchmark', params: { iterations: 3 } }, { name: 'memory' }] } });
        assert.equal(suite.result.structuredContent.counts.passed, 2);
        const analysis = await f.request(6, 'tools/call', { name: 'analyze_firmware',
            arguments: { sketchPath: f.sketchPath, symbols: ['testRoutine'] } });
        assert.equal(analysis.result.isError, true);
        assert.match(analysis.result.structuredContent.error.message, /ESP32/);
        assert.equal(f.compiles(), 0);
    } finally { await f.close(); }
});

test('standalone packaged bridge returns serial output, explicit capture settings, timing and progress', async () => {
    const f = await fixture();
    try {
        const settings = { port: 'COM5', baudRate: 115200, durationMs: 10000, maxOutputBytes: 8192 };
        const response = await f.request(2, 'tools/call', { name: 'capture_serial_output',
            arguments: { sketchPath: f.sketchPath, ...settings }, _meta: { progressToken: 'serial-progress' } });
        assert.equal(response.error, undefined, JSON.stringify(response));
        assert.equal(response.result.isError, false);
        const capture = response.result.structuredContent;
        assert.equal(capture.status, 'success');
        assert.equal(capture.output, 'Sensor: 21\n');
        assert.equal(capture.stopReason, 'duration');
        assert.equal(capture.durationMs, 10000);
        assert.equal(capture.truncated, false);
        assert.deepEqual(capture.request, settings);
        assert.deepEqual(JSON.parse(response.result.content[0].text), capture);
        assert.ok(f.notifications.some(frame => frame.method === 'notifications/progress' && frame.params.progressToken === 'serial-progress'));
        assert.equal(f.captures.length, 1);
        assert.equal(f.captures[0].target.sketchPath, f.sketchPath);
        assert.deepEqual(f.captures[0].request, settings);
        const invalid = await f.request(3, 'tools/call', { name: 'capture_serial_output',
            arguments: { sketchPath: f.sketchPath, ...settings, profile: 'release' } });
        assert.equal(invalid.error?.code, -32602);
        assert.equal(f.captures.length, 1);
        assert.equal(f.compiles(), 0, 'Serial capture must not create a build or imply firmware provenance');
    } finally { await f.close(); }
});

test('packaged bridge returns reset outcome and startup gaps without compiling or replaying a reset', async () => {
    for (const mode of ['success', 'failure'] as const) {
        const f = await fixture();
        try {
            await f.selectEsp32();
            f.mode(mode);
            const settings = { port: 'COM8', baudRate: 115200, durationMs: 10000, maxOutputBytes: 8192 };
            const response = await f.request(2, 'tools/call', { name: 'reset_and_capture_serial',
                arguments: { sketchPath: f.sketchPath, ...settings }, _meta: { progressToken: 'reset-progress' } });
            assert.equal(response.error, undefined, JSON.stringify(response));
            assert.equal(response.result.isError, mode === 'failure');
            const capture = response.result.structuredContent;
            assert.equal(capture.status, mode === 'failure' ? 'failed' : 'success');
            assert.equal(capture.reset.status, mode === 'failure' ? 'uncertain' : 'signal_sent');
            assert.equal(capture.reset.method, 'esp32-rts');
            assert.equal(capture.connection.initialPort, 'COM8');
            assert.equal(capture.connection.finalPort, 'COM8');
            assert.equal(capture.startupOutputMayBeIncomplete, mode === 'failure');
            assert.equal(capture.output, 'Boot complete\n');
            assert.deepEqual(capture.request, settings);
            assert.deepEqual(JSON.parse(response.result.content[0].text), capture);
            assert.ok(f.notifications.some(frame => frame.method === 'notifications/progress' && frame.params.progressToken === 'reset-progress'));
            assert.equal(f.resets.length, 1);
            assert.equal(f.captures.length, 0);
            assert.equal(f.compiles(), 0);
        } finally { await f.close(); }
    }
});

test('packaged bridge restarts once then opens and stops the visible monitor with structured outcomes', async () => {
    const f = await fixture();
    try {
        await f.selectEsp32();
        const reset = await f.request(2, 'tools/call', { name: 'reset_and_capture_serial', arguments: {
            sketchPath: f.sketchPath, port: 'COM8', baudRate: 115200, durationMs: 1000, maxOutputBytes: 1024,
        } });
        assert.equal(reset.result.structuredContent.status, 'success');
        const start = await f.request(3, 'tools/call', { name: 'start_serial_monitor', arguments: {
            sketchPath: f.sketchPath, port: 'COM8', baudRate: 115200,
        }, _meta: { progressToken: 'monitor-progress' } });
        assert.equal(start.result.isError, false);
        assert.equal(start.result.structuredContent.monitorState, 'running');
        assert.equal('output' in start.result.structuredContent, false);
        assert.equal(start.result.structuredContent.pending, false);
        assert.deepEqual(JSON.parse(start.result.content[0].text), start.result.structuredContent);
        assert.ok(f.notifications.some(frame => frame.method === 'notifications/progress' && frame.params.progressToken === 'monitor-progress'));
        const stop = await f.request(4, 'tools/call', { name: 'stop_serial_monitor', arguments: { sketchPath: f.sketchPath, port: 'COM8' } });
        assert.equal(stop.result.structuredContent.monitorState, 'stopped');
        assert.deepEqual(f.monitors, [{ action: 'start', request: { port: 'COM8', baudRate: 115200 } }, { action: 'stop', request: { port: 'COM8' } }]);
        f.mode('failure');
        const failed = await f.request(5, 'tools/call', { name: 'start_serial_monitor', arguments: {
            sketchPath: f.sketchPath, port: 'COM8', baudRate: 115200,
        } });
        assert.equal(failed.result.isError, true);
        assert.equal(failed.result.structuredContent.monitorState, 'unknown');
        assert.equal(failed.result.structuredContent.error.code, 'SERIAL_MONITOR_FAILED');
        assert.equal(f.resets.length, 1, 'Monitor operations never replay reset');
        assert.equal(f.compiles(), 0);
    } finally { await f.close(); }
});

test('packaged bridge cancels pending monitor start and stop without replaying either operation', async () => {
    for (const name of ['start_serial_monitor', 'stop_serial_monitor'] as const) {
        const f = await fixture();
        try {
            f.mode('waiting');
            const response = f.request(2, 'tools/call', { name, arguments: {
                sketchPath: f.sketchPath, port: 'COM8', ...(name === 'start_serial_monitor' ? { baudRate: 115200 } : {}),
            } });
            await f.startedPromise;
            f.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
            assert.equal((await response).error.code, -32800);
            assert.equal(f.monitors.length, 1);
            assert.equal(f.resets.length, 0);
        } finally { await f.close(); }
    }
});

test('packaged bridge forwards MCP cancellation to reset and capture without retrying', async () => {
    const f = await fixture();
    try {
        await f.selectEsp32();
        f.mode('waiting');
        const capture = f.request(2, 'tools/call', { name: 'reset_and_capture_serial', arguments: {
            sketchPath: f.sketchPath, port: 'COM8', baudRate: 115200, durationMs: 10000, maxOutputBytes: 8192,
        } });
        await f.startedPromise;
        f.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
        assert.equal((await capture).error.code, -32800);
        assert.equal(f.resets.length, 1);
        assert.equal(f.captures.length, 0);
        assert.equal(f.compiles(), 0);
    } finally { await f.close(); }
});

test('packaged bridge forwards MCP cancellation to serial capture without retrying', async () => {
    const f = await fixture();
    try {
        f.mode('waiting');
        const capture = f.request(2, 'tools/call', { name: 'capture_serial_output', arguments: {
            sketchPath: f.sketchPath, port: 'COM5', baudRate: 115200, durationMs: 10000, maxOutputBytes: 8192,
        } });
        await f.startedPromise;
        f.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
        assert.equal((await capture).error.code, -32800);
        assert.equal(f.captures.length, 1);
    } finally { await f.close(); }
});

test('packaged bridge forwards MCP cancellation to an owning simulated subprocess', async () => {
    const f = await fixture();
    try {
        f.mode('waiting');
        const compile = f.request(2, 'tools/call', { name: 'compile_sketch', arguments: { sketchPath: f.sketchPath } });
        await f.startedPromise;
        f.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
        assert.equal((await compile).error.code, -32800);
    } finally { await f.close(); }
});

test('packaged bridge flushes terminal errors and exits with client stdin still open', async () => {
    const f = await fixture();
    try {
        f.mode('waiting');
        f.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'compile_sketch', arguments: { sketchPath: f.sketchPath } } });
        await f.startedPromise;
        f.input.write('x'.repeat(65537));
        assert.deepEqual(await f.waitForExit(), { code: 0, signal: null });
        assert.equal(f.input.writableEnded, false, 'the bridge must exit before the client ends stdin');
        assert.ok(f.notifications.some(frame => frame.id === null && frame.error?.code === -32600 && frame.error.message === 'Request exceeds the bridge size limit'));
        assert.equal((await f.compileResult())?.canceled, true, 'terminal shutdown must cancel the active compile');
    } finally { await f.close(); }
});
