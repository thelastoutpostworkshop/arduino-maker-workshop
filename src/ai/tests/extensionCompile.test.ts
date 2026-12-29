import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { test, type TestContext } from 'node:test';
import * as ts from 'typescript';
import { AiBridgeError, type AiDiscoveryQuery, type AiOperationResult, type FirmwareTestRequest, type OperationProgress, type ProjectInspection, type SerialCaptureRequest, type SerialMonitorStartRequest, type SerialMonitorStopRequest, type SerialMonitorResult, type UploadRequest, type UploadResult, type CreateBuildProfileRequest, type DuplicateBuildProfileRequest, type ProfileMutationResult, type SelectBuildProfileRequest, type ProfileSelectionResult } from '../contracts';
import { describeCompileInputChange, findUnsavedCompileInput, inspectProject } from '../projectInspection';
import { runProcess, type ProcessOptions, type ProcessResult } from '../processRunner';
import * as redaction from '../redaction';
import * as compileOutput from '../compileOutput';
import * as compileLog from '../compileLog';
import * as compileArtifacts from '../compileArtifacts';
import * as backtrace from '../backtrace';
import * as libraryInstallation from '../libraryInstallation';
import * as platformDiscovery from '../platformDiscovery';
import * as platformInstallation from '../platformInstallation';
import * as serialCapture from '../serialCapture';
import type * as firmwareTests from '../firmwareTests';
import * as resetSerialCapture from '../resetSerialCapture';
import * as serialResetTarget from '../serialResetTarget';
import * as toolInputs from '../toolInputs';
import * as uploadArtifacts from '../uploadArtifacts';
import * as serialMonitorControl from '../serialMonitorControl';
import * as profileManagement from '../profileManagement';
import * as profileCompilation from '../profileCompilation';
import * as profileIndexes from '../profileIndexes';
import * as profileSelection from '../profileSelection';
import * as preCompileScript from '../../preCompileScript';
import * as firmwarePathMapping from '../../firmwarePathMapping';
import { parse as parseYaml } from 'yaml';
import type { ArduinoCLIStatus, SerialMonitorAfterUpload } from '../../shared/messages';

interface TestedCli {
    arduinoCLIPath: string;
    compileOrUploadRunning: boolean;
    isProfileEditBusy(): boolean;
    compile(): Promise<string>;
    isCLIReady(): Promise<boolean>;
    getCLIStatus(): ArduinoCLIStatus;
    compileForAssistant(target: ProjectInspection, signal: AbortSignal, progress: (value: OperationProgress) => void,
        checkCurrent: () => string | undefined, compileLogs: compileLog.CompileLogStore): Promise<AiOperationResult>;
    decodeBacktraceForAssistant(target: ProjectInspection, log: string, signal: AbortSignal, progress: (value: OperationProgress) => void): Promise<backtrace.BacktraceDecodeResult>;
    discoverForAssistant(kind: 'boards' | 'ports' | 'cores' | 'libraries', signal: AbortSignal): Promise<unknown>;
    queryForAssistant(query: AiDiscoveryQuery, signal: AbortSignal): Promise<unknown>;
    installLibraryForAssistant(target: ProjectInspection, library: string, version: string, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void, onInventory: (value: unknown, outdated?: unknown) => void): Promise<libraryInstallation.LibraryInstallationResult>;
    installPlatformForAssistant(target: ProjectInspection, platform: string, version: string, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void, onInventory: (inventory?: unknown) => void): Promise<platformInstallation.PlatformInstallationResult>;
    runArduinoCommand(args: () => string[], prefix: string, cache: { caching: number; ttl: number }): Promise<string>;
    searchLibrary(): Promise<string>;
    searchCore(): Promise<string>;
    upload(): Promise<void>;
    captureSerialForAssistant(target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<serialCapture.SerialCaptureResult>;
    firmwareTestsForAssistant(target: ProjectInspection, request: FirmwareTestRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<firmwareTests.FirmwareTestResult>;
    resetAndCaptureSerialForAssistant(target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<resetSerialCapture.ResetSerialCaptureResult>;
    publishCaptureResultForAssistant(original: serialCapture.SerialCaptureResult, result: serialCapture.SerialCaptureResult | resetSerialCapture.ResetSerialCaptureResult): void;
    uploadForAssistant(target: ProjectInspection, request: UploadRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<UploadResult>;
    startSerialMonitorForAssistant(target: ProjectInspection, request: SerialMonitorStartRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialMonitorResult>;
    stopSerialMonitorForAssistant(target: ProjectInspection, request: SerialMonitorStopRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialMonitorResult>;
    createBuildProfileForAssistant(target: ProjectInspection, request: CreateBuildProfileRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileMutationResult>;
    duplicateBuildProfileForAssistant(target: ProjectInspection, request: DuplicateBuildProfileRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileMutationResult>;
    selectBuildProfileForAssistant(target: ProjectInspection, request: SelectBuildProfileRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileSelectionResult>;
}

const filename = path.resolve(__dirname, '../../../src/cli.ts');
const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;
const loadCli = vm.runInThisContext(`(function(require,module,exports){${source}\n})`, { filename }) as
    (requireModule: (id: string) => unknown, module: { exports: Record<string, unknown> }, exports: Record<string, unknown>) => void;

/** Only cli.ts is loaded through this host. No extension activation or Arduino process runs. */
function host(t: TestContext, compiler = 'process.stdout.write("compiled\\n");') {
    const fixtureRoot = fs.realpathSync.native(path.resolve(__dirname, '../..'));
    const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(fixtureRoot, 'amw-extension-compile-')));
    const sketch = path.join(temporary, 'Blink');
    fs.mkdirSync(path.join(sketch, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(sketch, 'Blink.ino'), 'void setup() {}\nvoid loop() {}\n');
    const configurationPath = path.join(sketch, '.vscode', 'arduino.json');
    const configuration = JSON.stringify({ board: 'arduino:avr:uno', output: 'build', compile_profile: 'uno' });
    fs.writeFileSync(configurationPath, configuration);
    // Node treats the first Arduino argv element as this extensionless fixture script.
    fs.writeFileSync(path.join(sketch, 'compile'), compiler);
    t.after(() => {
        assert.equal(path.dirname(temporary), fixtureRoot);
        assert.ok(path.basename(temporary).startsWith('amw-extension-compile-'));
        fs.rmSync(temporary, { recursive: true, force: true });
    });

    const statuses: { state: string; message: string }[] = [];
    const progress: OperationProgress[] = [];
    const displayed: string[] = [];
    const channel: string[] = [];
    const commands: string[][] = [];
    const calls: { executable: string; args: string[]; options: ProcessOptions }[] = [];
    const cacheDeletes: string[] = [];
    const cache = new Map<string, string>();
    const inventories: unknown[] = [];
    const outdatedInventories: unknown[] = [];
    const platformInventories: unknown[] = [];
    const captureView = {
        sessions: [] as { id: string; sketchName: string; request: SerialCaptureRequest; reset: boolean; onStop: () => void }[],
        updates: [] as { id: string; snapshot: serialCapture.SerialCaptureSnapshot }[],
        progress: [] as { id: string; message: string }[],
        completions: [] as { id: string; result: serialCapture.SerialCaptureResult | resetSerialCapture.ResetSerialCaptureResult }[],
        failures: [] as { id: string; issue: { code: string; message: string } }[],
        detached: [] as string[],
        throws: new Set<'begin' | 'update' | 'progress' | 'complete' | 'fail' | 'detachStop'>(),
    };
    const checkCaptureView = (method: Parameters<typeof captureView.throws.add>[0]) => {
        if (captureView.throws.has(method)) { throw new Error(`Capture view ${method} failed.`); }
    };
    const cancelListeners = new Set<() => void>();
    let cancellationRequested = false;
    let verboseCompile: boolean | undefined;
    let invalidations = 0;
    let saves = 0;
    let onViewText: ((text: string) => void) | undefined;
    let onPrepare: (() => void | Promise<void>) | undefined;
    let onDiscovery: (() => void) | undefined;
    let onDecode = backtrace.decodeEsp32Backtrace;
    let onCapture: typeof serialCapture.captureSerialOutput = async () => { throw new Error('Unexpected serial capture.'); };
    let onFirmwareTests: typeof firmwareTests.runFirmwareTests = async () => { throw new Error('Unexpected firmware test session.'); };
    let onResetCapture: typeof resetSerialCapture.resetAndCaptureSerial = async () => { throw new Error('Unexpected reset and capture.'); };
    let onFindSerialMonitor: typeof serialResetTarget.findSerialMonitorExecutable = async () => path.join(temporary, 'serial-monitor');
    let onSourceHash = uploadArtifacts.snapshotUploadSourceHash;
    let onProfileIndexes = profileIndexes.findProfilePlatformIndexes;
    let onStopMonitor = async (_port: string) => false;
    let onStartMonitor = async (_settings: unknown): Promise<unknown> => ({ stopMonitoring: async () => {}, onClosed: () => ({ dispose() {} }) });
    const stoppedMonitorPorts: string[] = [];
    const startedMonitorSettings: unknown[] = [];
    let processHandler: ((args: string[], options: ProcessOptions) => Promise<ProcessResult>) | undefined;
    let discovery: ProcessResult = { exitCode: 0, signal: null, stdout: '{"boards":[]}', stderr: '', output: '', truncated: false, canceled: false, durationMs: 1 };
    const workspace = {
        isTrusted: true,
        textDocuments: [] as { isDirty: boolean; uri: { scheme: string; fsPath: string } }[],
        saveAll: async () => { saves++; return true; }
    };
    const outputChannel = { append: (text: string) => channel.push(text), appendLine: (text: string) => channel.push(text + '\n'), show() {} };
    const outputView = {
        prepare: async () => { await onPrepare?.(); },
        setTitle: () => {},
        setStatus: (state: string, message: string) => statuses.push({ state, message }),
        append: (text: string) => { displayed.push(text); onViewText?.(text); },
        appendInfo: (text: string) => displayed.push(text),
        showCommand: (_executable: string, args: string[]) => commands.push(args)
    };
    const compileStatusBarItem = { text: 'idle' };
    const extension: Record<string, unknown> = {
        arduinoExtensionChannel: outputChannel,
        aiSerialCaptureView: {
            begin: (options: { sketchName: string; request: SerialCaptureRequest; reset: boolean; onStop: () => void }) => {
                const id = `capture-${captureView.sessions.length + 1}`;
                captureView.sessions.push({ id, ...options }); checkCaptureView('begin'); return id;
            },
            update: (id: string, snapshot: serialCapture.SerialCaptureSnapshot) => {
                captureView.updates.push({ id, snapshot }); checkCaptureView('update');
            },
            progress: (id: string, message: string) => { captureView.progress.push({ id, message }); checkCaptureView('progress'); },
            complete: (id: string, result: serialCapture.SerialCaptureResult | resetSerialCapture.ResetSerialCaptureResult) => {
                captureView.completions.push({ id, result }); checkCaptureView('complete');
            },
            fail: (id: string, issue: { code: string; message: string }) => { captureView.failures.push({ id, issue }); checkCaptureView('fail'); },
            detachStop: (id: string) => { captureView.detached.push(id); checkCaptureView('detachStop'); },
        },
        compileOutputView: outputView, compileStatusBarItem,
        compileStatusBarExecuting: 'compiling', compileStatusBarNotExecuting: 'idle',
        uploadStatusBarItem: { text: 'idle' }, uploadStatusBarExecuting: 'uploading', uploadStatusBarNotExecuting: 'idle',
        updateStateCompileUpload: () => { invalidations++; },
        arduinoProject: {
            getProjectPath: () => sketch, getBoard: () => 'arduino:avr:uno', getBoardConfiguration: () => '',
            getProgrammer: () => '', optimizeForDebug: () => false, useProgrammer: () => false,
            getPort: () => 'COM7', getMonitorPortSettings: () => ({ port: 'COM7', baudRate: 115200 })
        },
        arduinoYaml: { status: () => 'inactive', getProfileName: () => 'uno' }
    };
    class CLIArguments {
        getBuildPath() { return path.join(sketch, 'selected-ui-build'); }
        getUploadArguments() { return ['upload']; }
        getVerboseOption() { return verboseCompile ?? true; }
        getLibraryInstalledArguments() { return ['lib', 'list', '--json']; }
        getLibrarySearchArguments() { return ['lib', 'search', '--omit-releases-details', '--json']; }
        getBoardsListArguments() { return ['board', 'search', '--json']; }
        getCoreSearchArguments() { return ['core', 'search', '-a', '--json']; }
        getOutdatedArguments() { return ['outdated', '--json']; }
        getInstallCoreVersionArguments(platformRelease: string) { return ['core', 'install', '--run-post-install', '--run-pre-uninstall', '--', platformRelease]; }
    }
    const dependencies: Record<string, unknown> = {
        os: { ...require('node:os') },
        vscode: {
            workspace, Uri: { file: (name: string) => name }, ProgressLocation: { Notification: 15 },
            window: {
                createOutputChannel: () => outputChannel,
                showErrorMessage: () => undefined,
                showInformationMessage: () => undefined,
                withProgress: async (_options: unknown, work: (progress: unknown, token: unknown) => Promise<unknown>) => work({ report() {} }, {
                    get isCancellationRequested() { return cancellationRequested; },
                    onCancellationRequested: (listener: () => void) => {
                        cancelListeners.add(listener);
                        return { dispose: () => cancelListeners.delete(listener) };
                    }
                })
            }
        },
        './extension': extension,
        './shared/messages': { PROFILES_STATUS: { ACTIVE: 'active' } },
        '@microsoft/vscode-serial-monitor-api': { getSerialMonitorApi: async () => ({ stopMonitoringPort: async (port: string) => {
            stoppedMonitorPorts.push(port);
            return onStopMonitor(port);
        }, startMonitoringPort: (settings: unknown) => { startedMonitorSettings.push(settings); return onStartMonitor(settings); } }), Version: { latest: 1 } },
        './ArduinoProject': { COMPILE_RESULT_FILE: 'compile_result.json', VSCODE_FOLDER: '.vscode' },
        './cliArgs': { CLIArguments }, './config': { ArduinoConfiguration: class { userDirectory() { return path.join(temporary, 'Arduino'); } } },
        './firmwarePathMapping': firmwarePathMapping,
        './cliCache': { CliCache: class {
            getCacheKeyFromArguments(args: string[]) { return args.slice(0, 2).join(''); }
            get(key: string) { return cache.get(key); }
            set(key: string, value: string) { cache.set(key, value); }
            delete(key: string) { cacheDeletes.push(key); cache.delete(key); }
        } }, './debugConfiguration': {},
        './ai/contracts': { AiBridgeError }, './ai/redaction': redaction,
        './ai/compileOutput': compileOutput, './ai/compileArtifacts': compileArtifacts, './ai/compileLog': compileLog,
        './ai/projectInspection': { findUnsavedCompileInput },
        './ai/backtrace': { ...backtrace, decodeEsp32Backtrace: (options: Parameters<typeof backtrace.decodeEsp32Backtrace>[0]) => onDecode(options) },
        './ai/libraryInstallation': libraryInstallation,
        './ai/platformDiscovery': platformDiscovery,
        './ai/platformInstallation': platformInstallation,
        './ai/uploadArtifacts': { ...uploadArtifacts, snapshotUploadSourceHash: (...args: Parameters<typeof uploadArtifacts.snapshotUploadSourceHash>) => onSourceHash(...args) },
        './ai/serialMonitorControl': serialMonitorControl,
        './ai/profileManagement': profileManagement,
        './ai/profileSelection': profileSelection,
        './preCompileScript': preCompileScript,
        './ai/profileCompilation': profileCompilation,
        './ai/profileIndexes': { ...profileIndexes, findProfilePlatformIndexes: (...args: Parameters<typeof profileIndexes.findProfilePlatformIndexes>) => onProfileIndexes(...args) },
        './ai/toolInputs': toolInputs,
        './ai/serialCapture': { captureSerialOutput: (options: Parameters<typeof serialCapture.captureSerialOutput>[0]) => onCapture(options) },
        './ai/firmwareTests': { runFirmwareTests: (options: firmwareTests.FirmwareTestOptions) => onFirmwareTests(options) },
        './ai/resetSerialCapture': { resetAndCaptureSerial: (options: Parameters<typeof resetSerialCapture.resetAndCaptureSerial>[0]) => onResetCapture(options) },
        './ai/serialResetTarget': { ...serialResetTarget, findSerialMonitorExecutable: (...args: Parameters<typeof serialResetTarget.findSerialMonitorExecutable>) => onFindSerialMonitor(...args) },
        './ai/processRunner': {
            runProcess: (executable: string, args: string[], options: ProcessOptions) => {
                calls.push({ executable, args: [...args], options });
                if (args.includes('--show-properties=unexpanded') && processHandler) { return processHandler(args, options); }
                if (args[0] === 'compile' && args.includes('--dump-profile') && processHandler) { return processHandler(args, options); }
                if (args[0] === 'upload' && processHandler) { return processHandler(args, options); }
                if (['board', 'core', 'lib', 'config', 'outdated'].includes(args[0])) {
                    onDiscovery?.();
                    if (processHandler) { return processHandler(args, options); }
                    return Promise.resolve(discovery);
                }
                return runProcess(executable, args, options);
            }
        }
    };
    const module = { exports: {} as Record<string, unknown> };
    loadCli((id) => {
        if (Object.hasOwn(dependencies, id)) { return dependencies[id]; }
        if (id.startsWith('node:') || ['fs', 'path', 'os'].includes(id)) { return require(id); }
        throw new Error(`Unexpected host dependency: ${id}`);
    }, module, module.exports);
    const ArduinoCLI = module.exports.ArduinoCLI as new (context: unknown) => TestedCli;
    const cli = new ArduinoCLI({ globalStorageUri: { fsPath: path.join(temporary, 'storage') } });
    cli.arduinoCLIPath = process.execPath;
    cli.getCLIStatus().VersionString = '1.5.1';
    extension.arduinoCLI = cli;
    const compileLogs = new compileLog.CompileLogStore();
    const target = () => inspectProject({ sketchPath: sketch }, sketch);
    const compile = (signal = new AbortController().signal, selected = target(), checkCurrent: () => string | undefined = () => undefined) =>
        cli.compileForAssistant(selected, signal, (value) => progress.push(value), checkCurrent, compileLogs);
    return {
        cli, sketch, configurationPath, configuration, workspace, dependencies, statuses, progress, displayed, channel, commands, calls, cacheDeletes, inventories, outdatedInventories, platformInventories,
        compileStatusBarItem, target, compile, compileLogs, captureView,
        configureManualUpload(options: {
            mode?: SerialMonitorAfterUpload; platform?: NodeJS.Platform; port?: string; monitorPort?: string;
            profile?: { port: string; baudRate: number };
        } = {}) {
            const { mode, platform = process.platform, port = 'COM7', monitorPort = port, profile } = options;
            Object.assign(dependencies.os as object, { platform: () => platform });
            Object.assign(workspace, { getConfiguration: (section: string) => ({
                get: (key: string, fallback: string) => section === 'arduinoMakerWorkshop' && key === 'serialMonitorAfterUpload' ? mode ?? fallback : fallback,
            }) });
            Object.assign(extension.arduinoProject as object, {
                getPort: () => port, getMonitorPortSettings: () => ({ port: monitorPort, baudRate: 115200 }),
            });
            Object.assign(extension.arduinoYaml as object, {
                status: () => profile ? 'active' : 'inactive', getProfilePort: () => profile?.port, getProfileMonitorPortSettings: () => profile,
            });
            processHandler = async () => libraryProcessResult(null);
        },
        async manualCompile(active: ProjectInspection) {
            Object.assign(workspace, { getConfiguration: () => ({ get: () => '' }) });
            Object.assign(extension.arduinoProject as object, { isConfigurationRequired: () => false });
            Object.assign(extension.arduinoYaml as object, {
                status: () => 'active', getProfileName: () => active.resolvedProfile,
                getProfileRemoveLocalPaths: () => active.removeLocalPaths, getProfile: () => ({ fqbn: active.fqbn }),
            });
            Object.assign(cli, {
                cliArgs: { getCompileCommandArguments: () => active.compileArgs, getVerboseOption: () => false },
                getBuildPath: () => active.buildPath, createIntellisenseFile: () => {},
                runArduinoCommand: async (getArgs: () => string[]) => { commands.push(getArgs()); return 'compiled'; },
            });
            await cli.compile();
        },
        install: (library = 'ArduinoJson', version = '7.3.0', signal = new AbortController().signal, guard = () => {}) =>
            cli.installLibraryForAssistant(target(), library, version, signal, value => progress.push(value), guard, (value, outdated) => { inventories.push(value); outdatedInventories.push(outdated); }),
        installPlatform: (platform = 'arduino:avr', version = '1.8.6', signal = new AbortController().signal, guard = () => {}) =>
            cli.installPlatformForAssistant(target(), platform, version, signal, value => progress.push(value), guard, inventory => platformInventories.push(inventory)),
        marker: (selected = target()) => JSON.parse(fs.readFileSync(path.join(selected.buildPath, 'compile_result.json'), 'utf8')) as { result: boolean; fingerprint: string },
        invalidations: () => invalidations, saves: () => saves,
        onViewText: (callback: (text: string) => void) => { onViewText = callback; },
        onPrepare: (callback: () => void | Promise<void>) => { onPrepare = callback; },
        setVerboseCompile: (value: boolean | undefined) => { verboseCompile = value; },
        setDiscovery: (result: Partial<ProcessResult>) => { discovery = { ...discovery, ...result }; },
        onDiscovery: (callback: () => void) => { onDiscovery = callback; },
        onDecode: (callback: typeof backtrace.decodeEsp32Backtrace) => { onDecode = callback; },
        onCapture: (callback: typeof serialCapture.captureSerialOutput) => { onCapture = callback; },
        onFirmwareTests: (callback: typeof firmwareTests.runFirmwareTests) => { onFirmwareTests = callback; },
        onResetCapture: (callback: typeof resetSerialCapture.resetAndCaptureSerial) => { onResetCapture = callback; },
        onFindSerialMonitor: (callback: typeof serialResetTarget.findSerialMonitorExecutable) => { onFindSerialMonitor = callback; },
        onSourceHash: (callback: typeof uploadArtifacts.snapshotUploadSourceHash) => { onSourceHash = callback; },
        onProfileIndexes: (callback: typeof profileIndexes.findProfilePlatformIndexes) => { onProfileIndexes = callback; },
        onStopMonitor: (callback: typeof onStopMonitor) => { onStopMonitor = callback; },
        onStartMonitor: (callback: typeof onStartMonitor) => { onStartMonitor = callback; },
        stoppedMonitorPorts, startedMonitorSettings,
        createProfile: (request: CreateBuildProfileRequest = { name: 'release' }, signal = new AbortController().signal,
            selected = target(), guard = () => {}) => cli.createBuildProfileForAssistant(selected, request, signal, value => progress.push(value), guard),
        duplicateProfile: (request: DuplicateBuildProfileRequest = { name: 'copy', sourceProfile: 'uno' }, signal = new AbortController().signal,
            selected = inspectProject({ sketchPath: sketch, profile: request.sourceProfile }, sketch), guard = () => {}) =>
            cli.duplicateBuildProfileForAssistant(selected, request, signal, value => progress.push(value), guard),
        selectProfile: (request: SelectBuildProfileRequest = { profile: 'debug' }, signal = new AbortController().signal,
            selected = inspectProject({ sketchPath: sketch, profile: request.profile }, sketch), guard = () => {}) =>
            cli.selectBuildProfileForAssistant(selected, request, signal, value => progress.push(value), guard),
        startMonitor: (request: SerialMonitorStartRequest = { port: 'COM7', baudRate: 115200 }, signal = new AbortController().signal, guard = () => {}) =>
            cli.startSerialMonitorForAssistant(target(), request, signal, value => progress.push(value), guard),
        stopMonitor: (request: SerialMonitorStopRequest = { port: 'COM7' }, signal = new AbortController().signal, guard = () => {}) =>
            cli.stopSerialMonitorForAssistant(target(), request, signal, value => progress.push(value), guard),
        capture: (request: SerialCaptureRequest = serialRequest, signal = new AbortController().signal, guard = () => {}) =>
            cli.captureSerialForAssistant(target(), request, signal, value => progress.push(value), guard),
        firmware: (request: FirmwareTestRequest = firmwareRequest, signal = new AbortController().signal, guard = () => {}, selected = target()) =>
            cli.firmwareTestsForAssistant(selected, request, signal, value => progress.push(value), guard),
        resetCapture: (request: SerialCaptureRequest = serialRequest, signal = new AbortController().signal, guard = () => {}) =>
            cli.resetAndCaptureSerialForAssistant(target(), request, signal, value => progress.push(value), guard),
        assistantUpload: (request: UploadRequest = { port: 'COM7' }, signal = new AbortController().signal,
            selected = target(), guard = () => {}) =>
            cli.uploadForAssistant(selected, request, signal, value => progress.push(value), guard),
        onProcess: (callback: (args: string[], options: ProcessOptions) => Promise<ProcessResult>) => { processHandler = callback; },
        cancelUi: () => { cancellationRequested = true; for (const listener of [...cancelListeners]) { listener(); } }
    };
}

test('CLI status reports the selected executable even when a configured path is missing', async t => {
    const { cli, workspace, dependencies, sketch } = host(t);
    const settings = { installPath: sketch, executable: 'arduino-cli' };
    const configured = path.join(sketch, settings.executable);
    const system = path.join(sketch, 'bin', settings.executable);
    const bundled = path.join(sketch, 'bundled', settings.executable);
    Object.assign(workspace, {
        getConfiguration: () => ({ get: (key: keyof typeof settings) => settings[key] }),
        fs: { stat: async (file: string) => { if (file !== configured) { throw new Error('missing'); } } },
    });
    dependencies.which = async () => system;
    const version = { VersionString: '1.6.0', Date: '2026-11-10T15:30:50Z' };
    Object.assign(cli, { getBundledArduinoCliPath: async () => bundled, checkArduinoCLICommand: async () => version });
    const check = async (source: ArduinoCLIStatus['source'], executablePath: string) => {
        assert.equal(await cli.isCLIReady(), true);
        assert.equal(cli.arduinoCLIPath, executablePath);
        assert.deepEqual(cli.getCLIStatus(), { ...version, source, executablePath });
    };
    await check('configured', configured);
    settings.installPath = path.join(sketch, 'missing');
    await check('system', system);
    settings.installPath = '';
    await check('system', system);
    dependencies.which = async () => { throw new Error('not on PATH'); };
    await check('bundled', bundled);
    Object.assign(cli, { checkArduinoCLICommand: async () => { throw new Error('failed'); } });
    assert.equal(await cli.isCLIReady(), false);
    assert.equal(cli.getCLIStatus().VersionString, '');
    assert.equal(cli.getCLIStatus().source, undefined);
});

const installedUserLibrary = (name = 'ArduinoJson', version = '7.3.0') => ({ library: { name, version, location: 'user' } });
const libraryProcessResult = (value: unknown, overrides: Partial<ProcessResult> = {}): ProcessResult => ({
    exitCode: 0, signal: null, stdout: JSON.stringify(value), stderr: '', output: '',
    truncated: false, canceled: false, durationMs: 1, ...overrides,
});
const indexedLibrary = { status: 'success', libraries: [{ name: 'ArduinoJson', available_versions: ['7.3.0'], latest: { version: '7.3.0' } }] };
const avrPlatform = { id: 'arduino:avr', indexed: true, latest_version: '1.8.6', releases: { '1.8.6': { name: 'Arduino AVR Boards', version: '1.8.6', compatible: true } } };

const serialRequest: SerialCaptureRequest = { port: 'COM7', baudRate: 115200, durationMs: 1000, maxOutputBytes: 4096 };
function serialResult(status: serialCapture.SerialCaptureResult['status'] = 'success'): serialCapture.SerialCaptureResult {
    return { schemaVersion: 1, request: serialRequest, status, stopReason: status === 'success' ? 'duration' : 'canceled',
        output: 'Board ready\n', stderr: '', receivedBytes: 12, returnedBytes: 12, truncated: false, stderrTruncated: false,
        startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000,
        exitCode: null, signal: null, notes: [] };
}
const serialDiscovery = { detected_ports: [{ port: { address: serialRequest.port, protocol: 'serial' } }] };
const firmwareRequest: FirmwareTestRequest = { port: 'COM7', baudRate: 115200, timeoutMs: 30000, tests: [] };
function firmwareResult(): firmwareTests.FirmwareTestResult {
    return { schemaVersion: 1, port: 'COM7', baudRate: 115200, status: 'success', firmware: 'dev', build: 'a1', tests: ['memory'],
        results: [], counts: { passed: 0, failed: 0, skipped: 0 }, complete: true, notes: [],
        startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000 };
}

const uploadCompiler = `
    const fs = require('node:fs'), path = require('node:path');
    const output = process.argv[process.argv.indexOf('--build-path') + 1];
    fs.writeFileSync(path.join(output, 'Blink.ino.hex'), ':00000001FF\\n');
    console.log('compiled firmware');
`;

function uploadHost(t: TestContext, uploader = 'console.log("Upload finished");') {
    const fixture = host(t, uploadCompiler);
    fs.writeFileSync(path.join(fixture.sketch, 'upload'), uploader);
    fixture.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    return fixture;
}

function profileCompileOutput(target: ProjectInspection) {
    const platform = { id: 'arduino:avr', version: '1.8.6' };
    return { success: true, compiler_out: 'Profile compilation completed\n', compiler_err: '',
        profile_out: `profiles:\n  generated:\n    fqbn: ${target.fqbn}\n    platforms:\n      - platform: arduino:avr (1.8.6)\n    libraries:\n      - Sensor (1.2.3)\n`,
        builder_result: { board_platform: platform, build_platform: platform,
            used_libraries: [{ name: 'Sensor', version: '1.2.3', location: target.resolvedProfile ? 'profile' : 'user' }] } };
}

function profileHost(t: TestContext) {
    const f = host(t);
    f.onProcess(async () => libraryProcessResult(profileCompileOutput(f.target())));
    return f;
}

const sourceProfiles = '# User profile comment\r\nprofiles:\r\n  uno:\r\n    fqbn: arduino:avr:uno\r\n    platforms:\r\n      - platform: arduino:avr (1.8.6)\r\n  debug:\r\n    fqbn: arduino:avr:mega\r\n    platforms:\r\n      - platform: arduino:avr (1.8.6)\r\n    libraries:\r\n      - Sensor (1.2.3)\r\n    port: COM4\r\n    programmer: atmel_ice\r\ndefault_profile: uno\r\ncustom_note: keep this\r\n';

test('profile selection persists the requested target without CLI or hardware and preserves YAML defaults', async t => {
    const f = profileHost(t);
    const yamlPath = path.join(f.sketch, 'sketch.yaml');
    fs.writeFileSync(yamlPath, sourceProfiles);
    f.cli.arduinoCLIPath = '';
    const result = await f.selectProfile();
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.profileName, 'debug');
    assert.equal(result.previousProfile, 'uno');
    assert.equal(result.changed, true);
    assert.equal(result.fqbn, 'arduino:avr:mega');
    assert.deepEqual(JSON.parse(fs.readFileSync(f.configurationPath, 'utf8')), { ...JSON.parse(f.configuration), compile_profile: 'debug' });
    assert.equal(fs.readFileSync(yamlPath, 'utf8'), sourceProfiles);
    assert.equal(f.target().resolvedProfile, 'debug', 'Future requests without an explicit profile use the saved selection.');
    const selectedBytes = fs.readFileSync(f.configurationPath, 'utf8');
    const repeat = await f.selectProfile();
    assert.equal(repeat.status, 'success');
    assert.equal(repeat.changed, false);
    assert.equal(repeat.previousProfile, 'debug');
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), selectedBytes);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.stoppedMonitorPorts, []);
    assert.deepEqual(f.startedMonitorSettings, []);
    assert.equal(f.invalidations(), 0);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('profile selection rejects missing targets, busy operations, revoked trust and cancellation', async t => {
    const f = profileHost(t);
    fs.writeFileSync(path.join(f.sketch, 'sketch.yaml'), sourceProfiles);
    await assert.rejects(f.selectProfile({ profile: 'missing' }), { code: 'PROFILE_NOT_FOUND' });
    f.cli.compileOrUploadRunning = true;
    await assert.rejects(f.selectProfile(), { code: 'BUSY' });
    assert.equal(f.cli.compileOrUploadRunning, true);
    f.cli.compileOrUploadRunning = false;
    f.workspace.isTrusted = false;
    await assert.rejects(f.selectProfile(), { code: 'WORKSPACE_UNTRUSTED' });
    f.workspace.isTrusted = true;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.selectProfile({ profile: 'debug' }, controller.signal), { code: 'CANCELED' });
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
    assert.deepEqual(f.calls, []);
});

test('profile selection stops before saving when documents or context change', async t => {
    for (const mode of ['dirty', 'stale', 'cancel', 'trust']) {
        const f = profileHost(t);
        fs.writeFileSync(path.join(f.sketch, 'sketch.yaml'), sourceProfiles);
        const target = inspectProject({ sketchPath: f.sketch, profile: 'debug' }, f.sketch);
        const controller = new AbortController();
        let current = true;
        const result = await f.cli.selectBuildProfileForAssistant(target, { profile: 'debug' }, controller.signal, () => {
            assert.equal(f.cli.compileOrUploadRunning, true);
            if (mode === 'dirty') { f.workspace.textDocuments.push({ isDirty: true, uri: { scheme: 'file', fsPath: f.configurationPath } }); }
            if (mode === 'stale') { current = false; }
            if (mode === 'cancel') { controller.abort(); }
            if (mode === 'trust') { f.workspace.isTrusted = false; }
        }, () => { if (!current) { throw new AiBridgeError('STALE_INPUT', 'Context changed.'); } });
        assert.equal(result.status, mode === 'cancel' ? 'canceled' : 'failed', mode);
        assert.equal(result.changed, false);
        assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
        assert.equal(f.cli.compileOrUploadRunning, false);
        assert.deepEqual(f.calls, []);
    }
});

test('manual package operations also block persistent profile selection', async t => {
    const f = profileHost(t);
    fs.writeFileSync(path.join(f.sketch, 'sketch.yaml'), sourceProfiles);
    let release!: () => void;
    const finished = new Promise<void>(resolve => { release = resolve; });
    f.onProcess(async () => { await finished; return libraryProcessResult(null, { output: 'installed' }); });
    const manual = f.cli.runArduinoCommand(() => ['lib', 'install', 'Other@1.0.0'], 'Install failed', { caching: 1, ttl: 0 });
    await assert.rejects(f.selectProfile(), { code: 'BUSY' });
    release();
    await manual;
    assert.equal((await f.selectProfile()).status, 'success');
    assert.equal(f.calls.length, 1, 'Selection must not invoke Arduino CLI.');
});

test('profile creation compiles fixed JSON export arguments and preserves Home state while invalidating upload readiness', async t => {
    const f = profileHost(t);
    const target = f.target();
    await f.compile();
    assert.equal(f.marker(target).result, true);
    f.calls.length = 0;
    const invalidations = f.invalidations();
    const before = fs.readFileSync(f.configurationPath, 'utf8');
    const result = await f.createProfile();
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.compiled, true);
    assert.equal(result.profileName, 'release');
    assert.equal(result.compilation?.status, 'success');
    assert.match(result.compilation?.stdout ?? '', /Profile compilation completed/);
    assert.equal(f.calls.length, 1);
    const args = f.calls[0].args;
    assert.deepEqual(args, ['compile', '--dump-profile', '--json', ...target.compileArgs.slice(1)]);
    assert.equal(args.includes('-v'), false, 'Verbose preference must not corrupt the fixed JSON export.');
    assert.equal(f.calls[0].options.maxOutputBytes, 8 * 1024 * 1024);
    const yaml = parseYaml(fs.readFileSync(result.profilePath, 'utf8'));
    assert.deepEqual(yaml.profiles.release, { fqbn: 'arduino:avr:uno', platforms: [{ platform: 'arduino:avr (1.8.6)' }], libraries: ['Sensor (1.2.3)'] });
    assert.equal(yaml.default_profile, undefined);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), before);
    assert.equal(f.invalidations(), invalidations);
    assert.equal(f.saves(), 0);
    assert.equal(f.marker(target).result, false);
    assert.match(result.notes.join(' '), /Compile the new profile before uploading/);
    assert.deepEqual(f.stoppedMonitorPorts, []);
});

test('profile creation corroborates a standard ESP32 platform index before saving its successful export', async t => {
    const f = profileHost(t);
    fs.writeFileSync(f.configurationPath, JSON.stringify({ board: 'esp32:esp32:esp32s3', output: 'build' }));
    const before = fs.readFileSync(f.configurationPath, 'utf8');
    const target = f.target();
    const output = profileCompileOutput(target);
    output.profile_out = output.profile_out.replace('arduino:avr (1.8.6)', 'esp32:esp32 (3.3.12)');
    output.builder_result.board_platform = { id: 'esp32:esp32', version: '3.3.12' };
    output.builder_result.build_platform = { id: 'esp32:esp32', version: '3.3.12' };
    const indexUrl = 'https://example.test/package_esp32_index.json';
    const config = { directories: { data: path.join(f.sketch, 'cli-data') }, board_manager: { additional_urls: [indexUrl] } };
    let verified = 0;
    f.onProcess(async args => libraryProcessResult(args[0] === 'config' ? config : output));
    f.onProfileIndexes(async (compilerOutput, cliConfig, signal) => {
        verified++;
        assert.deepEqual(JSON.parse(compilerOutput), output);
        assert.deepEqual(cliConfig, config);
        assert.equal(signal.aborted, false);
        return [{ id: 'esp32:esp32', version: '3.3.12', indexUrl }];
    });
    const result = await f.createProfile({ name: 'release' }, new AbortController().signal, target);
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.compiled, true);
    assert.equal(verified, 1);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].args[0], 'compile');
    assert.deepEqual(f.calls[1].args, ['config', 'dump', '--json']);
    const yaml = parseYaml(fs.readFileSync(result.profilePath, 'utf8'));
    assert.deepEqual(yaml.profiles.release.platforms, [{ platform: 'esp32:esp32 (3.3.12)', platform_index_url: indexUrl }]);
    assert.equal(yaml.profiles.release.fqbn, target.fqbn);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), before);
    assert.equal(f.marker(target).result, false);
});

test('profile creation without corroborated platform index fails without writing and retains compiler logs', async t => {
    const f = profileHost(t);
    fs.writeFileSync(f.configurationPath, JSON.stringify({ board: 'esp32:esp32:esp32s3', output: 'build' }));
    const target = f.target();
    const output = profileCompileOutput(target);
    output.profile_out = output.profile_out.replace('arduino:avr (1.8.6)', 'esp32:esp32 (3.3.12)');
    output.builder_result.board_platform = { id: 'esp32:esp32', version: '3.3.12' };
    output.builder_result.build_platform = { id: 'esp32:esp32', version: '3.3.12' };
    output.compiler_err = 'Compiler warning retained\n';
    f.onProcess(async args => libraryProcessResult(args[0] === 'config' ? { directories: { data: f.sketch }, board_manager: { additional_urls: [] } } : output));
    let verified = 0;
    f.onProfileIndexes(async () => { verified++; return []; });
    const result = await f.createProfile({ name: 'release' }, new AbortController().signal, target);
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'PROFILE_INDEX_UNAVAILABLE');
    assert.equal(result.compiled, true, 'The compilation succeeded even though its profile could not be saved.');
    assert.equal(result.compilation?.status, 'success');
    assert.match(result.compilation?.stdout ?? '', /Profile compilation completed/);
    assert.match(result.compilation?.stderr ?? '', /Compiler warning retained/);
    assert.equal(verified, 1);
    assert.equal(f.calls.length, 2);
    assert.equal(fs.existsSync(path.join(f.sketch, 'sketch.yaml')), false);
    assert.equal(f.marker(target).result, false);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('profile creation honors an explicit source profile and preserves existing YAML and selected/default profiles', async t => {
    const f = profileHost(t);
    const yamlPath = path.join(f.sketch, 'sketch.yaml');
    fs.writeFileSync(yamlPath, sourceProfiles);
    const original = parseYaml(sourceProfiles);
    const target = inspectProject({ sketchPath: f.sketch, profile: 'debug' }, f.sketch);
    f.onProcess(async () => libraryProcessResult(profileCompileOutput(target)));
    const result = await f.createProfile({ name: 'frozen' }, new AbortController().signal, target);
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.sourceProfile, 'debug');
    assert.equal(f.calls[0].args[f.calls[0].args.indexOf('--profile') + 1], 'debug');
    assert.equal(f.calls[0].args.includes('--fqbn'), false);
    const text = fs.readFileSync(yamlPath, 'utf8');
    const yaml = parseYaml(text);
    assert.match(text, /^# User profile comment\r\n/);
    assert.deepEqual(yaml.profiles.uno, original.profiles.uno);
    assert.deepEqual(yaml.profiles.debug, original.profiles.debug);
    assert.equal(yaml.profiles.frozen.fqbn, 'arduino:avr:mega');
    assert.equal(yaml.profiles.frozen.port, undefined);
    assert.equal(yaml.profiles.frozen.programmer, undefined);
    assert.equal(yaml.default_profile, 'uno');
    assert.equal(yaml.custom_note, 'keep this');
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
    assert.equal(f.invalidations(), 0);
});

test('profile duplication copies explicit source fields without a compiler or port operation', async t => {
    const f = profileHost(t);
    const yamlPath = path.join(f.sketch, 'sketch.yaml');
    fs.writeFileSync(yamlPath, sourceProfiles);
    f.cli.arduinoCLIPath = '';
    const result = await f.duplicateProfile({ name: 'copy', sourceProfile: 'debug' });
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.compiled, false);
    const yaml = parseYaml(fs.readFileSync(yamlPath, 'utf8'));
    assert.deepEqual(yaml.profiles.copy, yaml.profiles.debug);
    assert.equal(yaml.profiles.copy.port, 'COM4');
    assert.equal(yaml.profiles.copy.programmer, 'atmel_ice');
    assert.equal(yaml.default_profile, 'uno');
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
    assert.equal(f.calls.length, 0);
    assert.equal(f.invalidations(), 0);
    assert.deepEqual(f.stoppedMonitorPorts, []);
});

test('profile mutation rejects collisions and invalid destinations without starting compilation', async t => {
    const f = profileHost(t);
    const yamlPath = path.join(f.sketch, 'sketch.yaml');
    fs.writeFileSync(yamlPath, sourceProfiles);
    const before = fs.readFileSync(yamlPath, 'utf8');
    assert.equal((await f.createProfile({ name: 'uno' })).status, 'failed');
    assert.equal((await f.duplicateProfile({ name: 'debug', sourceProfile: 'uno' })).status, 'failed');
    assert.equal((await f.duplicateProfile({ name: 'copy', sourceProfile: 'absent' })).status, 'failed');
    for (const name of ['../other', 'constructor', 'invalid\n']) {
        assert.throws(() => f.createProfile({ name }), { code: 'INVALID_ARGUMENTS' });
    }
    assert.equal(fs.readFileSync(yamlPath, 'utf8'), before);
    assert.equal(f.calls.length, 0);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('failed, truncated, malformed and incomplete profile exports never create sketch.yaml', async t => {
    for (const mode of ['failed', 'truncated', 'malformed', 'metadata', 'false-success']) {
        const f = profileHost(t);
        const output = profileCompileOutput(f.target());
        f.onProcess(async () => {
            if (mode === 'failed') { return libraryProcessResult({ success: false, compiler_out: 'Partial compile\n', compiler_err: 'missing header\n', error: 'Build failed' }, { exitCode: 1 }); }
            if (mode === 'truncated') { return libraryProcessResult(output, { truncated: true }); }
            if (mode === 'malformed') { return libraryProcessResult(output, { stdout: '{' }); }
            if (mode === 'metadata') { return libraryProcessResult({ ...output, builder_result: {} }); }
            return libraryProcessResult({ success: false, compiler_out: '', compiler_err: 'Build failed', error: 'Build failed' });
        });
        const result = await f.createProfile();
        assert.equal(result.status, 'failed', mode);
        assert.equal(fs.existsSync(path.join(f.sketch, 'sketch.yaml')), false, mode);
        assert.equal(f.marker().result, false);
        assert.equal(f.cli.compileOrUploadRunning, false);
        if (mode === 'failed') { assert.match(result.compilation?.stderr ?? '', /missing header/); }
    }
});

test('profile compilation cancellation waits for cleanup, saves nothing, and blocks conflicting operations', async t => {
    for (const source of ['client', 'ui']) {
        const f = profileHost(t);
        const controller = new AbortController();
        let started!: () => void, cleanup!: () => void;
        const entered = new Promise<void>(resolve => { started = resolve; });
        const cleaned = new Promise<void>(resolve => { cleanup = resolve; });
        f.onProcess(async (_args, options) => {
            started();
            await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => resolve(), { once: true }));
            await cleaned;
            return libraryProcessResult({ success: false, compiler_out: 'Partial compile\n', compiler_err: '' }, { canceled: true, exitCode: null });
        });
        const pending = f.createProfile({ name: 'release' }, controller.signal);
        await entered;
        await assert.rejects(f.createProfile({ name: 'other' }), { code: 'BUSY' });
        assert.equal((await f.compile()).status, 'busy');
        await assert.rejects(f.cli.runArduinoCommand(() => ['core', 'install', 'arduino:avr'], 'Install failed', { caching: 1, ttl: 0 }), { code: 'BUSY' });
        if (source === 'client') { controller.abort(); } else { f.cancelUi(); }
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.cli.compileOrUploadRunning, true);
        cleanup();
        const result = await pending;
        assert.equal(result.status, 'canceled');
        assert.equal(fs.existsSync(path.join(f.sketch, 'sketch.yaml')), false);
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
});

test('profile creation refuses dirty files, revoked trust, altered source hashes and concurrent configuration changes', async t => {
    for (const mode of ['dirty', 'trust', 'source', 'configuration', 'hash-unavailable', 'yaml']) {
        const f = profileHost(t);
        const target = f.target();
        const yamlPath = path.join(f.sketch, 'sketch.yaml');
        let current = true;
        if (mode === 'dirty') { f.workspace.textDocuments.push({ isDirty: true, uri: { scheme: 'file', fsPath: path.join(f.sketch, 'Blink.ino') } }); }
        if (mode === 'hash-unavailable') { f.onSourceHash(async () => undefined); }
        f.onProcess(async () => {
            if (mode === 'trust') { f.workspace.isTrusted = false; }
            if (mode === 'source') { fs.appendFileSync(path.join(f.sketch, 'Blink.ino'), '// changed\n'); }
            if (mode === 'configuration') { current = false; fs.writeFileSync(f.configurationPath, '{"board":"arduino:avr:mega"}'); }
            if (mode === 'yaml') { fs.writeFileSync(yamlPath, sourceProfiles); }
            return libraryProcessResult(profileCompileOutput(target));
        });
        const result = await f.createProfile({ name: 'release' }, new AbortController().signal, target,
            () => { if (!current) { throw new AiBridgeError('STALE_INPUT', 'Configuration changed.'); } });
        assert.equal(result.status, 'failed', mode);
        assert.equal(mode === 'yaml' ? fs.readFileSync(yamlPath, 'utf8') : fs.existsSync(yamlPath), mode === 'yaml' ? sourceProfiles : false);
        if (mode === 'dirty' || mode === 'hash-unavailable') { assert.equal(f.calls.length, 0); }
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
});

function mappingFixture(t: TestContext) {
    const f = host(t);
    const yaml = 'profiles:\n  uno:\n    fqbn: esp32:esp32:esp32\n    remove_local_paths: true\n' +
        '    build_properties:\n      - compiler.cpp.extra_flags=-DKEEP=1\n      - build.extra_flags=-DMORE=2\n';
    fs.writeFileSync(path.join(f.sketch, 'sketch.yaml'), yaml);
    const hardware = path.join(f.sketch, 'Arduino data', 'internal');
    const properties = {
        builder_result: { build_properties: [
            'runtime.hardware.path=' + hardware,
            'runtime.platform.path=' + path.join(hardware, 'esp32_3.3.12'),
            'runtime.tools.gcc.path=' + path.join(hardware, 'gcc'),
            'compiler.c.cmd={compiler.prefix}gcc', 'compiler.cpp.cmd={compiler.prefix}g++', 'compiler.S.cmd={compiler.prefix}gcc',
            'recipe.c.o.pattern={compiler.c.extra_flags}', 'recipe.cpp.o.pattern={compiler.cpp.extra_flags}',
            'recipe.S.o.pattern={compiler.S.extra_flags}', 'compiler.c.extra_flags={platform.defaults}',
        ] },
    };
    const target = f.target();
    f.onProcess(async args => {
        assert.equal(f.cli.isProfileEditBusy(), true);
        assert.equal(f.marker(target).result, false);
        assert.equal(args[args.indexOf('--profile') + 1], 'uno');
        assert.ok(args.includes('--show-properties=unexpanded'));
        assert.ok(!args.includes('--build-property'));
        assert.notEqual(args[args.indexOf('--build-path') + 1], target.buildPath);
        return libraryProcessResult(properties);
    });
    return { ...f, active: target, yaml, hardware, properties };
}

test('manual and assistant builds map paths using the selected profile and preserve compiler overrides', async t => {
    const f = mappingFixture(t);
    const result = await f.compile(undefined, f.active);
    assert.equal(result.status, 'success', result.error?.message ?? 'Expected a successful build');
    assert.equal(f.marker().result, true);
    assert.equal(f.cli.isProfileEditBusy(), false);
    assert.equal(f.calls.length, 2);
    assert.equal(fs.existsSync(f.calls[0].args[f.calls[0].args.indexOf('--build-path') + 1]), false);
    await f.manualCompile(f.active);
    assert.equal(f.commands.length, 2);
    for (const args of f.commands) {
        assert.equal(args.filter(arg => arg.startsWith('compiler.cpp.extra_flags=')).length, 1);
        assert.ok(args.includes('build.extra_flags=-DMORE=2'));
        assert.ok(args.some(arg => arg.startsWith('compiler.cpp.extra_flags=-DKEEP=1 "-ffile-prefix-map=')));
        assert.ok(args.some(arg => arg.startsWith('compiler.c.extra_flags={platform.defaults} "-ffile-prefix-map=')));
        const assembly = args.find(arg => arg.startsWith('compiler.S.extra_flags='));
        assert.ok(assembly?.includes('"-ffile-prefix-map=' + f.hardware + '=arduino"'));
        assert.ok(assembly?.includes('"-ffile-prefix-map=' + f.sketch + '=sketch"'));
        assert.ok(assembly?.includes('"-ffile-prefix-map=' + f.active.buildPath + '=build"'));
    }
    assert.equal(f.marker().result, true);
    assert.ok(!result.target.compileArgs.join(' ').includes('prefix-map'));
    assert.equal(fs.readFileSync(path.join(f.sketch, 'sketch.yaml'), 'utf8'), f.yaml);
});

test('unsupported recipes and profile changes during discovery prevent compilation and stale uploads', async t => {
    const f = mappingFixture(t);
    const changed = await f.compile(undefined, f.active, () => f.calls.length ? 'Profile changed.' : undefined);
    assert.equal(changed.error?.code, 'STALE_TARGET');
    f.properties.builder_result.build_properties.push('compiler.c.cmd=clang');
    const invalid = await f.compile(undefined, f.active);
    assert.equal(invalid.error?.code, 'PATH_MAPPING_UNSUPPORTED');
    await f.manualCompile(f.active);
    assert.equal(f.commands.length, 0);
    assert.equal(f.marker().result, false);
    assert.ok(f.displayed.some(text => text.includes('requires GCC')));
    assert.equal(f.cli.isProfileEditBusy(), false);
});

test('prefix mapping includes local library roots, handles path nesting and rejects unrepresentable arguments', t => {
    const f = mappingFixture(t);
    const opts = { properties: f.properties, sketchPath: f.active.sketchPath, buildPath: f.active.buildPath, localLibraries: ['../A Library'] };
    const args = firmwarePathMapping.mapFirmwarePaths(f.active.compileArgs, opts);
    const flags = args.find(arg => arg.startsWith('compiler.c.extra_flags='))!;
    assert.ok(flags.includes('"-ffile-prefix-map=' + path.resolve(f.sketch, '../A Library') + '=library-1"'));
    assert.ok(flags.indexOf('=sketch"') < flags.indexOf('=build"'));
    assert.throws(() => firmwarePathMapping.mapFirmwarePaths(['compile', '--build-property', 'compiler.cpp.extra_flags=-DA',
        ...f.active.compileArgs.slice(1)], opts), { code: 'AMBIGUOUS_BUILD_PROPERTIES' });
    for (const local of ['dir=invalid', '" -DOTHER', 'dir\nmalformed', '{runtime.os}']) {
        assert.throws(() => firmwarePathMapping.mapFirmwarePaths(f.active.compileArgs, { ...opts, localLibraries: [local] }),
            { code: 'INVALID_MAPPING_PATH' });
    }
});

test('profile creation rejects unsafe compile plans and configuration that profile export cannot preserve', async t => {
    const f = profileHost(t);
    const target = f.target();
    const cases = [
        { ...target, compileArgs: [...target.compileArgs, '--export-binaries'] },
        { ...target, buildProperties: ['build.extra_flags=-DVALUE=1'], compileArgs: ['compile', '--build-property', 'build.extra_flags=-DVALUE=1', ...target.compileArgs.slice(1)] },
        { ...target, compileArgs: ['compile', '--optimize-for-debug', ...target.compileArgs.slice(1)] },
        { ...target, removeLocalPaths: true },
    ];
    for (const selected of cases) {
        await assert.rejects(f.createProfile({ name: 'release' }, new AbortController().signal, selected),
            (error: unknown) => error instanceof AiBridgeError && ['INVALID_TARGET', 'UNSUPPORTED_PROFILE_BUILD'].includes(error.code));
    }
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(path.join(f.sketch, 'sketch.yaml')), false);
});

test('existing manual package operations block profile mutations until they complete', async t => {
    const f = profileHost(t);
    let release!: () => void;
    const finished = new Promise<void>(resolve => { release = resolve; });
    f.onProcess(async args => {
        if (args[0] === 'lib') { await finished; return libraryProcessResult(null, { output: 'installed' }); }
        return libraryProcessResult(profileCompileOutput(f.target()));
    });
    const manual = f.cli.runArduinoCommand(() => ['lib', 'install', 'Other@1.0.0'], 'Install failed', { caching: 1, ttl: 0 });
    await assert.rejects(f.createProfile(), { code: 'BUSY' });
    release();
    await manual;
    assert.equal((await f.createProfile()).status, 'success');
});

test('assistant upload uses a successful current AI build, reports hashes, and leaves project state unchanged', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    const target = f.target();
    const markerPath = path.join(target.buildPath, 'compile_result.json');
    const before = fs.readFileSync(markerPath, 'utf8');
    const verified = await uploadArtifacts.requireMatchingUploadBuild(target,
        { executable: process.execPath, cliVersion: '1.5.1' }, new AbortController().signal);
    f.calls.length = 0;
    let monitorStarts = 0;
    f.onStopMonitor(async () => true);
    f.onStartMonitor(async () => { monitorStarts++; return {}; });
    const result = await f.assistantUpload();
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.deepEqual(f.calls.map(call => call.args), [
        ['board', 'list', '--json'],
        ['upload', '--fqbn', 'arduino:avr:uno', '--port', 'COM7', '--protocol', 'serial',
            '--input-dir', target.buildPath, '--no-color', f.sketch],
    ]);
    assert.equal(result.build?.id, verified.buildId);
    assert.deepEqual(result.build?.artifacts, verified.record.artifacts.map(file =>
        ({ name: file.name, size: file.sizeBytes, sha256: file.sha256 })));
    assert.equal(result.build?.compiledAt, verified.compiledAt);
    assert.equal(result.target.fqbn, 'arduino:avr:uno');
    assert.equal(result.target.port, 'COM7');
    assert.equal(result.cliVersion, '1.5.1');
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /Upload finished/);
    assert.match(result.notes.join(' '), /do not prove.*currently running/);
    assert.match(result.notes.join(' '), /Serial Monitor was stopped.*remains stopped/);
    assert.deepEqual(f.stoppedMonitorPorts, ['COM7']);
    assert.equal(monitorStarts, 0);
    assert.ok(f.progress.some(value => /Uploading the verified build/.test(value.message)));
    assert.equal(f.statuses.at(-1)?.state, 'success');
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.saves(), 0);
    assert.equal(f.invalidations(), 0);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
    assert.equal(fs.readFileSync(markerPath, 'utf8'), before);
});

test('assistant upload uses an explicit nonselected profile and canonical requested port instead of saved defaults', async t => {
    const f = uploadHost(t);
    const yamlPath = path.join(f.sketch, 'sketch.yaml');
    const yaml = 'profiles:\n  uno:\n    fqbn: arduino:avr:uno\n    port: COM7\n  nano:\n    fqbn: arduino:avr:nano:cpu=atmega328old\n    port: COM4\ndefault_profile: uno\n';
    fs.writeFileSync(yamlPath, yaml);
    const target = inspectProject({ sketchPath: f.sketch, profile: 'nano' }, f.sketch);
    assert.equal((await f.compile(undefined, target)).status, 'success');
    f.calls.length = 0;
    f.setDiscovery({ stdout: JSON.stringify({ detected_ports: [{ port: { address: 'COM9', protocol: 'serial' } }] }) });
    const result = await f.assistantUpload({ port: 'com9' }, undefined, target);
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(result.target.profile, 'nano');
    assert.equal(result.target.port, 'COM9');
    assert.equal(result.target.fqbn, 'arduino:avr:nano:cpu=atmega328old');
    assert.deepEqual(f.calls.at(-1)?.args, ['upload', '--profile', 'nano', '--port', 'COM9', '--protocol', 'serial',
        '--input-dir', target.buildPath, '--no-color', f.sketch]);
    assert.deepEqual(f.stoppedMonitorPorts, ['COM9']);
    assert.equal(fs.readFileSync(yamlPath, 'utf8'), yaml);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
    assert.equal(f.saves(), 0);
    assert.equal(f.invalidations(), 0);
    assert.equal(f.calls.filter(call => call.args[0] === 'compile').length, 0);
});

test('assistant upload rejects missing, invalidated, changed and mismatched builds before port access', async t => {
    for (const change of ['missing', 'invalidated', 'artifact', 'source', 'board', 'profile', 'cli-version', 'cli-path']) {
        const f = uploadHost(t);
        if (change === 'profile') {
            fs.writeFileSync(path.join(f.sketch, 'sketch.yaml'), 'profiles:\n  uno:\n    fqbn: arduino:avr:uno\n  nano:\n    fqbn: arduino:avr:nano\n');
        }
        assert.equal((await f.compile()).status, 'success');
        let target = f.target();
        if (change === 'missing') { fs.unlinkSync(path.join(target.buildPath, 'compile_result.json')); }
        if (change === 'invalidated') {
            const callsBefore = f.calls.length;
            const stale = await f.compile(undefined, target, () => f.calls.length > callsBefore ? 'A sketch input changed.' : undefined);
            assert.equal(stale.error?.code, 'STALE_INPUT');
        }
        if (change === 'artifact') { fs.writeFileSync(path.join(target.buildPath, 'Blink.ino.hex'), 'different firmware'); }
        if (change === 'source') { fs.appendFileSync(path.join(f.sketch, 'Blink.ino'), '// changed source\n'); target = f.target(); }
        if (change === 'board') { fs.writeFileSync(f.configurationPath, JSON.stringify({ board: 'arduino:avr:nano' })); target = f.target(); }
        if (change === 'profile') {
            const other = inspectProject({ sketchPath: f.sketch, profile: 'nano' }, f.sketch);
            fs.mkdirSync(other.buildPath, { recursive: true });
            for (const name of ['Blink.ino.hex', 'compile_result.json']) {
                fs.copyFileSync(path.join(target.buildPath, name), path.join(other.buildPath, name));
            }
            target = other;
        }
        if (change === 'cli-version') { f.cli.getCLIStatus().VersionString = '9.9.9'; }
        if (change === 'cli-path') { f.cli.arduinoCLIPath = path.join(f.sketch, 'different-cli'); }
        f.calls.length = 0;
        const result = await f.assistantUpload(undefined, undefined, target);
        assert.equal(result.status, 'failed', `${change}: ${JSON.stringify(result)}`);
        assert.equal(result.error?.code, ['missing', 'invalidated'].includes(change) ? 'BUILD_REQUIRED' : 'STALE_BUILD', change);
        assert.equal(result.build, null, change);
        assert.deepEqual(f.calls, [], change);
        assert.deepEqual(f.stoppedMonitorPorts, [], change);
        assert.equal(f.cli.compileOrUploadRunning, false, change);
    }
});

test('assistant upload rejects invalid arguments, unsupported targets and unavailable discovery before serial ownership', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    await assert.rejects(f.assistantUpload({ port: '--help' }), { code: 'INVALID_ARGUMENTS' });
    for (const target of [{ ...f.target(), programmer: 'usbasp' }, { ...f.target(), protocol: 'network' }]) {
        assert.equal((await f.assistantUpload(undefined, undefined, target)).error?.code, 'UNSUPPORTED_UPLOAD_TARGET');
    }
    assert.equal(f.calls.length, 0);
    for (const discovery of [{ detected_ports: [] }, { detected_ports: [{ port: { address: 'COM70', protocol: 'serial' } }] },
        { detected_ports: [{ port: { address: 'COM7', protocol: 'network' } }] }, {}]) {
        f.setDiscovery({ stdout: JSON.stringify(discovery) });
        const result = await f.assistantUpload();
        assert.equal(result.status, 'failed');
        assert.equal(result.error?.code, 'detected_ports' in discovery ? 'SERIAL_PORT_NOT_FOUND' : 'INVALID_CLI_OUTPUT');
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
    assert.ok(f.calls.every(call => call.args[0] === 'board'));
    assert.deepEqual(f.stoppedMonitorPorts, []);
});

test('assistant upload refuses dirty files, revoked trust, and cancellation before touching the port', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    f.workspace.textDocuments.push({ isDirty: true, uri: { scheme: 'file', fsPath: path.join(f.sketch, 'Blink.ino') } });
    assert.equal((await f.assistantUpload()).error?.code, 'UNSAVED_DOCUMENTS');
    f.workspace.textDocuments.length = 0;
    f.workspace.isTrusted = false;
    assert.equal((await f.assistantUpload()).error?.code, 'WORKSPACE_UNTRUSTED');
    f.workspace.isTrusted = true;
    const controller = new AbortController();
    controller.abort();
    assert.equal((await f.assistantUpload(undefined, controller.signal)).status, 'canceled');
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.stoppedMonitorPorts, []);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('assistant upload rechecks files, trust, dirty documents and cancellation after output preparation', async t => {
    for (const change of ['artifact', 'trust', 'dirty', 'cancel']) {
        const f = uploadHost(t);
        assert.equal((await f.compile()).status, 'success');
        f.calls.length = 0;
        f.onStopMonitor(async () => true);
        f.onPrepare(() => {
            if (change === 'artifact') { fs.writeFileSync(path.join(f.target().buildPath, 'Blink.ino.hex'), 'changed'); }
            if (change === 'trust') { f.workspace.isTrusted = false; }
            if (change === 'dirty') { f.workspace.textDocuments.push({ isDirty: true, uri: { scheme: 'file', fsPath: path.join(f.sketch, 'Blink.ino') } }); }
            if (change === 'cancel') { f.cancelUi(); }
        });
        const result = await f.assistantUpload();
        assert.equal(result.status, change === 'cancel' ? 'canceled' : 'failed', change);
        assert.equal(result.error?.code, { artifact: 'STALE_BUILD', trust: 'WORKSPACE_UNTRUSTED', dirty: 'UNSAVED_DOCUMENTS', cancel: 'CANCELED' }[change], change);
        assert.ok(f.calls.every(call => call.args[0] === 'board'), change);
        assert.match(result.notes.join(' '), /Serial Monitor was stopped/, change);
        assert.equal(f.cli.compileOrUploadRunning, false, change);
    }
});

test('assistant upload reports a failed monitor stop without starting an uploader', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    f.onStopMonitor(async () => { throw new Error('Serial Monitor busy; password=private-monitor-secret'); });
    const result = await f.assistantUpload();
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'SERIAL_MONITOR_BUSY');
    assert.doesNotMatch(JSON.stringify(result), /private-monitor-secret/);
    assert.ok(f.calls.every(call => call.args[0] === 'board'));
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('assistant upload cancellation does not wait indefinitely for output panel preparation', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    let entered!: () => void;
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const prepared = new Promise<void>(resolve => { release = resolve; });
    f.onPrepare(async () => { entered(); await prepared; });
    const controller = new AbortController();
    const pending = f.assistantUpload(undefined, controller.signal);
    await preparing;
    controller.abort();
    let timeout: NodeJS.Timeout | undefined;
    let completedBeforeRelease = false;
    try {
        completedBeforeRelease = await Promise.race([
            pending.then(() => true),
            new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), 1000); }),
        ]);
    } finally {
        if (timeout) { clearTimeout(timeout); }
        release();
    }
    const result = await pending;
    assert.equal(completedBeforeRelease, true, 'cancellation must settle while output preparation is still pending');
    assert.equal(result.status, 'canceled');
    assert.ok(f.calls.every(call => call.args[0] === 'board'));
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('assistant upload waits for monitor release and cancels a delayed stop without starting or replaying firmware writes', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    let entered!: () => void;
    const stopping = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const monitorRelease = new Promise<void>(resolve => { release = resolve; });
    f.onStopMonitor(async () => { entered(); await monitorRelease; return true; });
    let starts = 0;
    f.onStartMonitor(async () => { starts++; return {}; });
    const controller = new AbortController();
    const pending = f.assistantUpload(undefined, controller.signal);
    await stopping;
    assert.equal(f.cli.compileOrUploadRunning, true);
    assert.equal((await f.compile()).status, 'busy');
    controller.abort();
    const result = await pending;
    assert.equal(result.status, 'canceled');
    assert.match(result.notes.join(' '), /Serial Monitor may have been stopped/);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(f.calls.every(call => call.args[0] === 'board'));
    assert.equal(starts, 0);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('assistant upload reports uploader failure and partial-write uncertainty without retrying', async t => {
    const f = uploadHost(t, 'console.error("Upload failed: password=private-upload-secret"); process.exitCode = 2;');
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    const result = await f.assistantUpload();
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'CLI_FAILED');
    assert.doesNotMatch(result.error?.message ?? '', /completed the upload successfully/);
    assert.equal(result.exitCode, 2);
    assert.ok(result.build);
    assert.match(result.stderr, /Upload failed/);
    assert.doesNotMatch(JSON.stringify(result) + f.displayed.join(''), /private-upload-secret/);
    assert.match(result.notes.join(' '), /partially or fully written.*not retried/);
    assert.equal(f.calls.filter(call => call.args[0] === 'upload').length, 1);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('assistant upload cancels its actual uploader from either the client or VS Code without retrying', async t => {
    for (const cancelFrom of ['client', 'vscode']) {
        const f = uploadHost(t, 'console.log("Flashing active"); setInterval(() => {}, 1000);');
        assert.equal((await f.compile()).status, 'success');
        f.calls.length = 0;
        const controller = new AbortController();
        t.after(() => controller.abort());
        f.onViewText(text => {
            if (text.includes('Flashing active')) {
                if (cancelFrom === 'client') { controller.abort(); } else { f.cancelUi(); }
            }
        });
        const result = await f.assistantUpload(undefined, controller.signal);
        assert.equal(result.status, 'canceled', `${cancelFrom}: ${JSON.stringify(result)}`);
        assert.equal(result.error?.code, 'CANCELED');
        assert.match(result.notes.join(' '), /partially or fully written.*not retried/);
        assert.equal(f.calls.filter(call => call.args[0] === 'upload').length, 1);
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
});

test('source changes during compilation never produce a usable assistant upload record', async t => {
    const f = host(t, uploadCompiler + "fs.appendFileSync(path.join(process.cwd(), 'Blink.ino'), '// changed during compilation\\n');");
    const target = f.target();
    await f.compile(undefined, target);
    const marker = JSON.parse(fs.readFileSync(path.join(target.buildPath, 'compile_result.json'), 'utf8'));
    assert.equal(marker.upload, undefined);
    f.calls.length = 0;
    const result = await f.assistantUpload();
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'BUILD_REQUIRED');
    assert.equal(result.build, null);
    assert.equal(f.calls.length, 0);
});

test('assistant upload rejects artifact changes during flashing and preserves the submitted build identity', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    f.onProcess(async args => {
        if (args[0] === 'board') { return libraryProcessResult(serialDiscovery); }
        fs.writeFileSync(path.join(f.target().buildPath, 'Blink.ino.hex'), 'different during upload');
        return libraryProcessResult(null, { stdout: 'Uploader reported success\n' });
    });
    const result = await f.assistantUpload();
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'STALE_BUILD');
    assert.match(result.error?.message ?? '', /Arduino CLI completed the upload successfully.*could not confirm the submitted build afterward/);
    assert.equal(f.statuses.at(-1)?.message, result.error?.message);
    assert.ok(result.build);
    assert.equal(result.exitCode, 0);
    assert.match(result.notes.join(' '), /partially or fully written.*not retried/);
    assert.equal(f.calls.filter(call => call.args[0] === 'upload').length, 1);
});

test('ESP32 uploads succeed when the flasher creates and rewrites reference copies', async t => {
    const names = ['Blink.ino.bin', 'Blink.ino.bootloader.bin', 'Blink.ino.partitions.bin', 'boot_app0.bin'];
    const f = host(t, `
        const fs = require('node:fs'), path = require('node:path');
        const output = process.argv[process.argv.indexOf('--build-path') + 1];
        for (const name of ${JSON.stringify(names)}) fs.writeFileSync(path.join(output, name), 'firmware for ' + name);
    `);
    fs.writeFileSync(f.configurationPath, JSON.stringify({ board: 'esp32:esp32:esp32s3' }));
    const target = f.target();
    assert.equal((await f.compile(undefined, target)).status, 'success');
    const markerPath = path.join(target.buildPath, 'compile_result.json');
    const originalMarker = fs.readFileSync(markerPath, 'utf8');
    const verified = await uploadArtifacts.requireMatchingUploadBuild(target,
        { executable: process.execPath, cliVersion: '1.5.1' }, new AbortController().signal);
    f.onProcess(async args => {
        if (args[0] === 'board') { return libraryProcessResult(serialDiscovery); }
        assert.equal(args[0], 'upload');
        for (const name of names) {
            const companion = path.join(target.buildPath, name.replace(/\.bin$/, '_flashed.bin'));
            fs.copyFileSync(path.join(target.buildPath, name), companion);
        }
        return libraryProcessResult(null, { stdout: 'Hash of data verified.\nHard resetting via RTS pin...\n' });
    });
    for (let attempt = 0; attempt < 2; attempt++) {
        f.calls.length = 0;
        const result = await f.assistantUpload(undefined, undefined, target);
        assert.equal(result.status, 'success', JSON.stringify(result.error));
        assert.equal(result.exitCode, 0);
        assert.equal(result.build?.id, verified.buildId);
        assert.deepEqual(result.build?.artifacts.map(file => file.name), [...names].sort());
        assert.equal(f.statuses.at(-1)?.state, 'success');
        assert.equal(f.calls.filter(call => call.args[0] === 'upload').length, 1);
        assert.equal(fs.readFileSync(markerPath, 'utf8'), originalMarker);
    }
});

test('assistant upload returns bounded redacted logs and visible progress from the actual process runner', async t => {
    const f = uploadHost(t, `
        process.stdout.write('password=private-output-secret\\n');
        for (let i = 0; i < 5000; i++) process.stdout.write('Writing firmware block ' + i + '\\n');
        process.stderr.write('api_key=private-error-secret\\n');
        for (let i = 0; i < 5000; i++) process.stderr.write('Checking firmware block ' + i + '\\n');
    `);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    const result = await f.assistantUpload();
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.stdout) <= 64 * 1024);
    assert.ok(Buffer.byteLength(result.stderr) <= 64 * 1024);
    assert.doesNotMatch(JSON.stringify(result) + f.displayed.join('') + f.channel.join('') + JSON.stringify(f.progress), /private-output-secret|private-error-secret/);
    for (const text of [f.displayed.join(''), f.channel.join('')]) {
        assert.match(text, /Writing firmware block 4999/);
        assert.match(text, /Checking firmware block 4999/);
    }
    assert.ok(f.progress.some(item => /Writing firmware block|password=<redacted>/.test(item.message)));
    assert.equal(f.calls.filter(call => call.args[0] === 'upload').length, 1);
});

test('assistant upload shares locks until canceled uploader termination and never restarts Serial Monitor', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    let entered!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    let aborted!: () => void;
    const stopping = new Promise<void>(resolve => { aborted = resolve; });
    let release!: () => void;
    const stopped = new Promise<void>(resolve => { release = resolve; });
    let starts = 0;
    f.onStartMonitor(async () => { starts++; return {}; });
    f.onProcess(async (args, options) => {
        if (args[0] === 'board') { return libraryProcessResult(serialDiscovery); }
        assert.equal(args[0], 'upload');
        entered();
        await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => { aborted(); resolve(); }, { once: true }));
        await stopped;
        return libraryProcessResult(null, { canceled: true, exitCode: null, stdout: '', stderr: '' });
    });
    const pending = f.assistantUpload();
    await writing;
    assert.equal((await f.compile()).status, 'busy');
    assert.equal((await f.assistantUpload()).status, 'busy');
    await assert.rejects(f.install(), { code: 'BUSY' });
    await assert.rejects(f.capture(), { code: 'BUSY' });
    await f.cli.upload();
    for (const args of [['core', 'install', 'arduino:avr'], ['lib', 'install', 'Other@1.0.0'], ['config', 'set', 'directories.user', 'elsewhere']]) {
        await assert.rejects(f.cli.runArduinoCommand(() => args, 'Operation failed', { caching: 1, ttl: 0 }), { code: 'BUSY' });
    }
    f.cancelUi();
    await stopping;
    assert.equal(f.cli.compileOrUploadRunning, true, 'lock remains held until uploader process termination');
    release();
    const result = await pending;
    assert.equal(result.status, 'canceled');
    assert.match(result.notes.join(' '), /partially or fully written.*not retried/);
    assert.equal(f.calls.filter(call => call.args[0] === 'upload').length, 1);
    assert.equal(starts, 0);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('existing manual package operations block assistant upload until completion', async t => {
    const f = uploadHost(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    let release!: () => void;
    const finished = new Promise<void>(resolve => { release = resolve; });
    f.onProcess(async args => {
        if (args[0] === 'lib') { await finished; return libraryProcessResult(null, { output: 'installed' }); }
        return libraryProcessResult(args[0] === 'board' ? serialDiscovery : null);
    });
    const manual = f.cli.runArduinoCommand(() => ['lib', 'install', 'Other@1.0.0'], 'Install failed', { caching: 1, ttl: 0 });
    assert.equal((await f.assistantUpload()).status, 'busy');
    assert.equal(f.calls.filter(call => call.args[0] === 'upload').length, 0);
    release();
    await manual;
    assert.equal((await f.assistantUpload()).status, 'success');
});

test('firmware tests share the serial lock, use the exact port and show only redacted activity', async t => {
    const f = host(t);
    const target = f.target();
    target.compileArgs.push('--build-property', 'build.extra_flags=-DAPI_KEY="known-value"');
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    f.onStopMonitor(async () => true);
    let allowed = true;
    f.onFirmwareTests(async options => {
        assert.equal(options.executable, process.execPath);
        assert.deepEqual(options.request, firmwareRequest);
        assert.deepEqual(options.sensitiveValues, ['known-value']);
        assert.deepEqual(f.stoppedMonitorPorts, ['COM7']);
        assert.equal(f.cli.compileOrUploadRunning, true);
        assert.equal((await f.compile()).status, 'busy');
        await assert.rejects(f.capture(), { code: 'BUSY' });
        await assert.rejects(f.startMonitor(), { code: 'BUSY' });
        await assert.rejects(f.install(), { code: 'BUSY' });
        await assert.rejects(f.firmware(), { code: 'BUSY' });
        await assert.rejects(f.cli.runArduinoCommand(() => ['core', 'install', 'arduino:avr'], 'install', { caching: 1, ttl: 0 }), { code: 'BUSY' });
        await f.cli.upload();
        options.progress({ message: 'Listening for a handshake.' });
        options.onLine('RX known-value password=private-value');
        options.assertCurrent();
        allowed = false;
        assert.throws(options.assertCurrent, { code: 'TESTS_DISABLED' });
        allowed = true;
        return firmwareResult();
    });
    const result = await f.firmware({ ...firmwareRequest, port: 'com7' }, new AbortController().signal, () => {
        if (!allowed) { throw new AiBridgeError('TESTS_DISABLED', 'Permission changed.'); }
    }, target);
    assert.equal(result.status, 'success');
    assert.match(result.notes.join(' '), /Serial Monitor was stopped/);
    assert.ok(f.progress.some(item => item.message === 'Listening for a handshake.'));
    assert.match(f.channel.join(''), /RX <redacted> password=<redacted>/);
    assert.doesNotMatch(JSON.stringify([f.progress, f.channel]), /known-value|private-value/);
    assert.deepEqual(f.calls.map(call => call.args), [['board', 'list', '--json']]);
    assert.deepEqual(f.startedMonitorSettings, []);
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.invalidations(), 0);
    assert.equal(f.saves(), 0);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
});

test('firmware test discovery rejects unsafe requests and ambiguous ports before taking serial ownership', async t => {
    const f = host(t);
    await assert.rejects(f.firmware({ ...firmwareRequest, tests: [{ name: 'memory' }] }), { code: 'INVALID_ARGUMENTS' });
    await assert.rejects(f.firmware(firmwareRequest, AbortSignal.abort()), { code: 'CANCELED' });
    await assert.rejects(f.firmware(firmwareRequest, new AbortController().signal, () => {
        throw new AiBridgeError('TESTS_DISABLED', 'Permission denied.');
    }), { code: 'TESTS_DISABLED' });
    f.workspace.isTrusted = false;
    await assert.rejects(f.firmware(), { code: 'WORKSPACE_UNTRUSTED' });
    f.workspace.isTrusted = true;
    f.cli.arduinoCLIPath = '';
    await assert.rejects(f.firmware(), { code: 'CLI_NOT_READY' });
    f.cli.arduinoCLIPath = process.execPath;
    assert.equal(f.calls.length, 0);
    for (const [ports, code] of [
        [[{ port: { address: 'COM70', protocol: 'serial' } }], 'SERIAL_PORT_NOT_FOUND'],
        [[{ port: { address: 'COM7', protocol: 'network' } }], 'SERIAL_PORT_NOT_FOUND'],
        [[...serialDiscovery.detected_ports, { port: { address: 'com7', protocol: 'serial' } }], 'AMBIGUOUS_SERIAL_PORT'],
    ] as const) {
        f.setDiscovery({ stdout: JSON.stringify({ detected_ports: ports }) });
        await assert.rejects(f.firmware(), { code });
    }
    assert.deepEqual(f.stoppedMonitorPorts, []);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('firmware test preparation stops on monitor errors, stale permission, cancellation or the 30-second deadline', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    f.onStopMonitor(async () => { throw new Error('token=monitor-secret'); });
    await assert.rejects(f.firmware(), (error: AiBridgeError) => error.code === 'SERIAL_MONITOR_BUSY' && !error.message.includes('monitor-secret'));
    let allowed = true;
    f.onStopMonitor(async () => { allowed = false; return true; });
    await assert.rejects(f.firmware(firmwareRequest, new AbortController().signal, () => {
        if (!allowed) { throw new AiBridgeError('TESTS_DISABLED', 'Permission changed.'); }
    }), { code: 'TESTS_DISABLED', message: /Serial Monitor was stopped/ });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let opened = false;
    f.onFirmwareTests(async () => { opened = true; return firmwareResult(); });
    for (const timeout of [false, true]) {
        let release!: (stopped: boolean) => void;
        f.onStopMonitor(() => new Promise(resolve => { release = resolve; }));
        const controller = new AbortController();
        const pending = f.firmware(firmwareRequest, controller.signal);
        await new Promise(resolve => setImmediate(resolve));
        if (timeout) { t.mock.timers.tick(30000); } else { controller.abort(); }
        await assert.rejects(pending, { code: timeout ? 'SERIAL_PREPARATION_TIMEOUT' : 'CANCELED' });
        assert.equal(f.cli.compileOrUploadRunning, false);
        release(true);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(opened, false);
    }
});

test('firmware test UI cancellation keeps exclusive access until the monitor process closes', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    const request = { ...firmwareRequest, firmware: 'dev', build: 'a1', tests: [{ name: 'memory' }], timeoutMs: 600000 };
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    f.onFirmwareTests(async options => {
        assert.deepEqual(options.request, request);
        f.cancelUi();
        assert.equal(options.signal.aborted, true);
        await cleanup;
        return { ...firmwareResult(), status: 'canceled', complete: false };
    });
    const pending = f.firmware(request);
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(f.capture(), { code: 'BUSY' });
    release();
    assert.equal((await pending).status, 'canceled');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('assistant capture verifies the physical port, waits for Serial Monitor, and leaves build and Home selections unchanged', async t => {
    const f = host(t);
    await f.compile();
    const marker = fs.readFileSync(path.join(f.target().buildPath, 'compile_result.json'), 'utf8');
    f.calls.length = 0;
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    let release!: () => void;
    const stopped = new Promise<void>(resolve => { release = resolve; });
    f.onStopMonitor(async () => { await stopped; return true; });
    let captured = false;
    f.onCapture(async options => {
        captured = true;
        options.assertCurrent();
        assert.deepEqual(options.request, serialRequest);
        assert.equal(options.executable, process.execPath);
        assert.equal(f.cli.compileOrUploadRunning, true);
        return serialResult();
    });
    const pending = f.capture();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(captured, false);
    assert.equal(f.cli.compileOrUploadRunning, true);
    assert.deepEqual(f.stoppedMonitorPorts, ['COM7']);
    assert.equal((await f.compile()).status, 'busy');
    await f.cli.upload();
    assert.equal(f.calls.length, 1, 'upload cannot start while capture owns the port');
    await assert.rejects(f.cli.runArduinoCommand(() => ['core', 'install', 'arduino:avr'], 'install', { caching: 1, ttl: 0 }), { code: 'BUSY' });
    release();
    const result = await pending;
    assert.equal(result.status, 'success');
    assert.match(result.notes.join(' '), /Serial Monitor was stopped/);
    assert.deepEqual(f.calls.map(call => call.args), [['board', 'list', '--json']]);
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(fs.readFileSync(path.join(f.target().buildPath, 'compile_result.json'), 'utf8'), marker);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
});

test('assistant capture rejects invalid, missing and network ports before touching Serial Monitor', async t => {
    const f = host(t);
    await assert.rejects(f.capture({ ...serialRequest, port: '--help' }), { code: 'INVALID_ARGUMENTS' });
    assert.equal(f.calls.length, 0);
    for (const detected of [{ detected_ports: [] }, { detected_ports: [{ port: { address: 'COM7', protocol: 'network' } }] },
        { detected_ports: [{ port: { address: 'COM70', protocol: 'serial' } }] }]) {
        f.setDiscovery({ stdout: JSON.stringify(detected) });
        await assert.rejects(f.capture(), { code: 'SERIAL_PORT_NOT_FOUND' });
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
    f.setDiscovery({ stdout: '{}' });
    await assert.rejects(f.capture(), { code: 'INVALID_CLI_OUTPUT' });
    assert.deepEqual(f.stoppedMonitorPorts, []);
});

const resetDiscovery = { detected_ports: [{ port: { address: 'COM7', protocol: 'serial',
    properties: { vid: '0x303A', pid: '0x1001', serialNumber: '' } } }] };

function resetCaptureHost(t: TestContext) {
    const f = host(t);
    fs.writeFileSync(f.configurationPath, JSON.stringify({ board: 'esp32:esp32:esp32s3' }));
    f.onProcess(async args => libraryProcessResult(args[0] === 'board' ? resetDiscovery
        : { config: { directories: { data: path.join(f.sketch, 'ArduinoData') } } }));
    return f;
}

function resetCaptureResult(request = serialRequest): resetSerialCapture.ResetSerialCaptureResult {
    return { ...serialResult(), request,
        reset: { method: 'esp32-rts', status: 'signal_sent', startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:00.200Z' },
        connection: { readyAt: '2026-01-01T00:00:00.000Z', initialPort: request.port, finalPort: request.port, reconnectCount: 0 },
        startupOutputMayBeIncomplete: false };
}

function capturePanelHost(t: TestContext, reset: boolean) {
    const f = reset ? resetCaptureHost(t) : host(t);
    if (!reset) { f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) }); }
    return { ...f, run: reset ? f.resetCapture : f.capture,
        result: () => reset ? resetCaptureResult() : serialResult(),
        engine: (callback: (options: serialCapture.SerialCaptureOptions | resetSerialCapture.ResetSerialCaptureOptions) => Promise<serialCapture.SerialCaptureResult>) => {
            f.onCapture(callback);
            f.onResetCapture(async options => await callback(options) as resetSerialCapture.ResetSerialCaptureResult);
        },
    };
}

test('capture panels receive redacted bounded previews and only the authoritative final result', async t => {
    for (const reset of [false, true]) {
        const f = capturePanelHost(t, reset);
        const initialChannel = [...f.channel];
        const initialDisplay = [...f.displayed];
        const snapshot: serialCapture.SerialCaptureSnapshot = {
            output: 'password=x\n'.repeat(372), stderr: 'api_key=y\n'.repeat(800),
            receivedBytes: 4092, returnedBytes: 4092, truncated: false, stderrTruncated: false,
            captureStartedAt: '2026-01-01T00:00:00.000Z',
        };
        f.engine(async options => {
            options.progress?.({ message: 'Listening for serial lines.' });
            options.onUpdate?.(snapshot);
            return f.result();
        });
        const original = await f.run();
        const session = f.captureView.sessions[0];
        assert.equal(session.sketchName, 'Blink');
        assert.equal(session.reset, reset);
        assert.deepEqual(session.request, serialRequest);
        const preview = f.captureView.updates[0];
        assert.equal(preview.id, session.id);
        assert.ok(Buffer.byteLength(preview.snapshot.output) <= serialRequest.maxOutputBytes);
        assert.ok(Buffer.byteLength(preview.snapshot.stderr) <= 8192);
        assert.equal(preview.snapshot.returnedBytes, Buffer.byteLength(preview.snapshot.output));
        assert.equal(preview.snapshot.truncated, true);
        assert.equal(preview.snapshot.stderrTruncated, true);
        assert.ok(!preview.snapshot.output || preview.snapshot.output.endsWith('\n'), 'The bounded preview must end on a complete line.');
        assert.ok(!preview.snapshot.stderr || preview.snapshot.stderr.endsWith('\n'), 'Bounded diagnostics must end on a complete line.');
        assert.doesNotMatch(JSON.stringify(preview), /password=x|api_key=y/);
        assert.match(preview.snapshot.output, /password=<redacted>/);
        assert.match(snapshot.output, /password=x/, 'Preview filtering must not mutate engine snapshots.');
        assert.ok(f.captureView.progress.some(event => event.id === session.id && event.message === 'Listening for serial lines.'));
        assert.doesNotMatch(JSON.stringify(f.progress), /password=|api_key=/);
        assert.deepEqual(f.displayed, initialDisplay, 'Capture must not send serial output to Arduino CLI Output.');
        assert.deepEqual(f.channel, initialChannel, 'Capture must not add serial output to the extension output channel.');
        assert.equal(f.captureView.completions.length, 0, 'Backend completion waits for the operation guard and final redaction.');
        assert.deepEqual(f.captureView.detached, [session.id]);
        const final: serialCapture.SerialCaptureResult = { ...original, status: 'failed', stopReason: 'context_changed',
            output: 'Final redacted text\n', returnedBytes: 20, error: { code: 'STALE_INPUT', message: 'Capture context changed.' } };
        f.cli.publishCaptureResultForAssistant(original, final);
        assert.equal(f.captureView.completions.length, 1);
        assert.equal(f.captureView.completions[0].id, session.id);
        assert.equal(f.captureView.completions[0].result, final);
        f.cli.publishCaptureResultForAssistant(original, original);
        assert.equal(f.captureView.completions.length, 1, 'A duplicate publication cannot restore an earlier success.');

        // Engine snapshots have already been redacted. A literal secret that also
        // occurs inside the replacement marker can expand again in the CLI guard.
        const repeatedRedaction: serialCapture.SerialCaptureSnapshot = { ...snapshot,
            output: '<redacted>\n'.repeat(372), stderr: '\u00e9<redacted>\n'.repeat(620),
        };
        f.engine(async options => { options.onUpdate?.(repeatedRedaction); return f.result(); });
        const target = f.target();
        target.compileArgs = ['--build-property', 'build.extra_flags=-DWIFI_PASSWORD="a"'];
        if (reset) {
            await f.cli.resetAndCaptureSerialForAssistant(target, serialRequest, new AbortController().signal, () => {}, () => {});
        } else {
            await f.cli.captureSerialForAssistant(target, serialRequest, new AbortController().signal, () => {}, () => {});
        }
        const expanded = f.captureView.updates.at(-1)!.snapshot;
        assert.match(expanded.output, /<red<redacted>cted>/, 'The fixture must exercise redaction expansion on an already redacted line.');
        assert.ok(Buffer.byteLength(expanded.output) <= serialRequest.maxOutputBytes);
        assert.ok(Buffer.byteLength(expanded.stderr) <= 8192);
        assert.equal(expanded.returnedBytes, Buffer.byteLength(expanded.output));
        assert.equal(expanded.truncated, true);
        assert.equal(expanded.stderrTruncated, true);
        assert.ok(!expanded.output || expanded.output.endsWith('\n'));
        assert.ok(!expanded.stderr || expanded.stderr.endsWith('\n'));
        assert.doesNotMatch(expanded.output + expanded.stderr, /\ufffd/);
    }
});

test('event capture previews retain the newest complete lines when redaction expands the transcript', async t => {
    for (const reset of [false, true]) {
        const f = capturePanelHost(t, reset);
        const output = 'oldest\n' + 'password=x\n'.repeat(350) + 'ready\n';
        f.engine(async options => {
            options.onUpdate?.({ output, stderr: '', receivedBytes: output.length, returnedBytes: output.length,
                truncated: false, stderrTruncated: false, captureStartedAt: '2026-01-01T00:00:00.000Z' });
            return f.result();
        });
        await f.run({ ...serialRequest, until: ['ready'] });
        const preview = f.captureView.updates[0].snapshot;
        assert.equal(preview.truncated, true);
        assert.match(preview.output, /^(?:password=<redacted>\n)+ready\n$/);
        assert.equal(preview.returnedBytes, Buffer.byteLength(preview.output));
        assert.ok(preview.returnedBytes <= serialRequest.maxOutputBytes);
    }
});

test('capture result publication retains its own session identity after a newer capture starts', async t => {
    const f = capturePanelHost(t, false);
    f.engine(async () => f.result());
    const first = await f.run();
    const second = await f.run();
    const [firstSession, secondSession] = f.captureView.sessions;
    assert.notEqual(firstSession.id, secondSession.id);
    f.cli.publishCaptureResultForAssistant({ ...first }, first);
    assert.equal(f.captureView.completions.length, 0, 'Unrecognized result objects cannot finalize a capture.');
    f.cli.publishCaptureResultForAssistant(first, first);
    assert.equal(f.captureView.completions[0].id, firstSession.id, 'An older result must not be attributed to the latest panel session.');
    f.cli.publishCaptureResultForAssistant(second, second);
    assert.equal(f.captureView.completions[1].id, secondSession.id);
    f.cli.publishCaptureResultForAssistant(first, first);
    f.cli.publishCaptureResultForAssistant(second, second);
    assert.equal(f.captureView.completions.length, 2);
});

test('panel Stop capture preserves partial success and owns the lock through capture cleanup', async t => {
    for (const reset of [false, true]) {
        const f = capturePanelHost(t, reset);
        const controller = new AbortController();
        let entered!: () => void, release!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        const cleanup = new Promise<void>(resolve => { release = resolve; });
        let captureSignal: AbortSignal | undefined, stopSignal: AbortSignal | undefined;
        f.engine(async options => {
            captureSignal = options.signal; stopSignal = options.stopSignal;
            options.onUpdate?.({ ...serialResult(), output: 'Touch: button 1\n' });
            entered();
            await new Promise<void>(resolve => options.stopSignal!.addEventListener('abort', () => resolve(), { once: true }));
            await cleanup;
            return { ...f.result(), output: 'Touch: button 1\n', stopReason: 'user_stop' };
        });
        const pending = f.run(serialRequest, controller.signal);
        await started;
        f.captureView.sessions[0].onStop();
        assert.equal(stopSignal?.aborted, true);
        assert.equal(captureSignal?.aborted, false);
        assert.equal(controller.signal.aborted, false);
        assert.equal(f.cli.compileOrUploadRunning, true);
        assert.equal((await f.compile()).status, 'busy');
        await assert.rejects(f.cli.runArduinoCommand(() => ['core', 'install', 'esp32:esp32'], 'install', { caching: 1, ttl: 0 }), { code: 'BUSY' });
        assert.equal(f.captureView.completions.length, 0);
        release();
        const result = await pending;
        assert.equal(result.status, 'success');
        assert.equal(result.stopReason, 'user_stop');
        assert.equal(result.output, 'Touch: button 1\n');
        assert.equal(f.cli.compileOrUploadRunning, false);
        f.cli.publishCaptureResultForAssistant(result, result);
        assert.equal(f.captureView.completions[0].result, result);
        assert.equal(f.captureView.detached.length, 1);
    }
});

test('panel Stop during preparation finishes without starting capture or replaying a reset', async t => {
    for (const reset of [false, true]) {
        const f = capturePanelHost(t, reset);
        let entered!: () => void, release!: () => void, engineCalls = 0;
        const preparing = new Promise<void>(resolve => { entered = resolve; });
        const preparation = new Promise<void>(resolve => { release = resolve; });
        f.onStopMonitor(async () => { entered(); await preparation; return true; });
        f.engine(async () => { engineCalls++; return f.result(); });
        const controller = new AbortController();
        const pending = f.run(serialRequest, controller.signal);
        await preparing;
        f.captureView.sessions[0].onStop();
        const result = await pending;
        assert.equal(result.status, 'success');
        assert.equal(result.stopReason, 'user_stop');
        assert.equal(result.output, '');
        assert.equal(controller.signal.aborted, false);
        assert.equal(engineCalls, 0);
        assert.equal(f.cli.compileOrUploadRunning, false);
        assert.match(result.notes.join(' '), /no capture or reset was started/);
        if (reset) { assert.equal((result as resetSerialCapture.ResetSerialCaptureResult).reset.status, 'not_attempted'); }
        release();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(engineCalls, 0, 'Delayed monitor completion must not restart the stopped operation.');
        f.cli.publishCaptureResultForAssistant(result, result);
        assert.equal(f.captureView.completions[0].result, result);
        assert.equal(f.captureView.detached.length, 1);
    }
});

test('canceled captures retain preview data and publish canceled final outcomes to their panel', async t => {
    for (const reset of [false, true]) {
        const f = capturePanelHost(t, reset);
        const controller = new AbortController();
        f.engine(async options => {
            options.onUpdate?.({ ...serialResult(), output: 'Partial boot text\n' });
            controller.abort();
            assert.equal(options.signal.aborted, true);
            assert.equal(options.stopSignal?.aborted, false);
            return { ...f.result(), status: 'canceled', stopReason: 'canceled', output: 'Partial boot text\n' };
        });
        const result = await f.run(serialRequest, controller.signal);
        assert.equal(result.status, 'canceled');
        assert.equal(result.stopReason, 'canceled');
        assert.equal(f.captureView.updates[0].snapshot.output, result.output);
        assert.deepEqual(f.captureView.failures, []);
        f.cli.publishCaptureResultForAssistant(result, result);
        assert.equal(f.captureView.completions[0].result.status, 'canceled');
        assert.equal(f.captureView.completions[0].result.output, 'Partial boot text\n');
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
});

test('capture failures retain the last preview and report a redacted issue without a false completion', async t => {
    for (const reset of [false, true]) {
        const f = capturePanelHost(t, reset);
        f.engine(async options => {
            options.onUpdate?.({ ...serialResult(), output: 'Last message before failure\n' });
            throw new AiBridgeError('SERIAL_CAPTURE_FAILED', 'Device failed; password=display-secret');
        });
        await assert.rejects(f.run(), { code: 'SERIAL_CAPTURE_FAILED' });
        const session = f.captureView.sessions[0];
        assert.equal(f.captureView.updates[0].snapshot.output, 'Last message before failure\n');
        assert.deepEqual(f.captureView.failures, [{ id: session.id, issue: { code: 'SERIAL_CAPTURE_FAILED',
            message: 'Device failed; password=<redacted> Serial Monitor may have been stopped on this port; use start_serial_monitor or reopen it in VS Code when needed.' } }]);
        assert.deepEqual(f.captureView.completions, []);
        assert.deepEqual(f.captureView.detached, [session.id]);
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
});

test('capture view exceptions cannot fail successful capture or replace an engine failure', async t => {
    for (const method of ['begin', 'update', 'progress', 'complete', 'detachStop', 'fail'] as const) {
        const f = capturePanelHost(t, false);
        f.captureView.throws.add(method);
        f.engine(async options => {
            options.progress?.({ message: 'Listening.' });
            options.onUpdate?.({ ...serialResult() });
            if (method === 'fail') { throw new AiBridgeError('SERIAL_CAPTURE_FAILED', 'Engine failed.'); }
            return f.result();
        });
        if (method === 'fail') {
            await assert.rejects(f.run(), error => error instanceof AiBridgeError && error.code === 'SERIAL_CAPTURE_FAILED' &&
                error.message === 'Engine failed. Serial Monitor may have been stopped on this port; use start_serial_monitor or reopen it in VS Code when needed.');
        } else {
            const result = await f.run();
            assert.equal(result.status, 'success', method);
            assert.equal(result.output, 'Board ready\n');
            assert.doesNotThrow(() => f.cli.publishCaptureResultForAssistant(result, result));
        }
        assert.equal(f.cli.compileOrUploadRunning, false, method);
    }
});

test('reset capture verifies the native ESP32 port, coordinates its monitor, and keeps the target fixed', async t => {
    const f = resetCaptureHost(t);
    const originalConfiguration = fs.readFileSync(f.configurationPath, 'utf8');
    let captured = 0;
    let monitorStopped = false;
    f.onStopMonitor(async () => { monitorStopped = true; return true; });
    f.onFindSerialMonitor(async (dataDir, signal) => {
        assert.equal(dataDir, path.join(f.sketch, 'ArduinoData'));
        assert.equal(signal.aborted, false);
        assert.equal(monitorStopped, false);
        return path.join(dataDir, 'serial-monitor');
    });
    f.onResetCapture(async options => {
        captured++;
        options.assertCurrent();
        assert.equal(monitorStopped, true);
        assert.equal(options.request.port, 'COM7');
        assert.equal(options.monitorExecutable, path.join(f.sketch, 'ArduinoData', 'serial-monitor'));
        assert.equal((await f.compile()).status, 'busy');
        await assert.rejects(f.cli.runArduinoCommand(() => ['core', 'install', 'esp32:esp32'], 'install', { caching: 1, ttl: 0 }), { code: 'BUSY' });
        assert.equal(await options.reconnectPort(options.signal), 'COM7');
        f.onProcess(async () => libraryProcessResult({ detected_ports: [{ port: { ...resetDiscovery.detected_ports[0].port, address: 'COM8' } }] }));
        assert.equal(await options.reconnectPort(options.signal), null, 'reconnection cannot migrate to another address');
        return resetCaptureResult(options.request);
    });
    const result = await f.resetCapture({ ...serialRequest, port: 'com7' });
    assert.equal(result.status, 'success');
    assert.equal(result.reset.status, 'signal_sent');
    assert.equal(captured, 1);
    assert.match(result.notes.join(' '), /Serial Monitor was stopped/);
    assert.deepEqual(f.stoppedMonitorPorts, ['COM7']);
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.invalidations(), 0);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), originalConfiguration);
});

test('reset capture rejects unsupported targets and missing monitor tools before opening or stopping ports', async t => {
    const unsupported = host(t);
    await assert.rejects(unsupported.resetCapture(), { code: 'UNSUPPORTED_RESET_TARGET' });
    assert.equal(unsupported.calls.length, 0);
    const f = resetCaptureHost(t);
    f.onProcess(async () => libraryProcessResult({ detected_ports: [{ port: { address: 'COM7', protocol: 'serial', properties: { vid: '0x10C4', pid: '0xEA60' } } }] }));
    await assert.rejects(f.resetCapture(), error => error instanceof AiBridgeError);
    assert.deepEqual(f.stoppedMonitorPorts, []);
    f.onProcess(async args => libraryProcessResult(args[0] === 'board' ? resetDiscovery : { directories: { data: path.join(f.sketch, 'ArduinoData') } }));
    f.onFindSerialMonitor(async () => { throw new AiBridgeError('SERIAL_MONITOR_NOT_FOUND', 'Monitor tool is unavailable.'); });
    await assert.rejects(f.resetCapture(), { code: 'SERIAL_MONITOR_NOT_FOUND' });
    assert.deepEqual(f.stoppedMonitorPorts, []);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('reset capture rechecks trust after helper resolution and preserves a stopped monitor on failure', async t => {
    const f = resetCaptureHost(t);
    f.onFindSerialMonitor(async () => { f.workspace.isTrusted = false; return 'serial-monitor'; });
    await assert.rejects(f.resetCapture(), { code: 'WORKSPACE_UNTRUSTED' });
    assert.deepEqual(f.stoppedMonitorPorts, []);
    assert.equal(f.cli.compileOrUploadRunning, false);
    f.workspace.isTrusted = true;
    f.onFindSerialMonitor(async () => 'serial-monitor');
    f.onStopMonitor(async () => true);
    f.onResetCapture(async () => { throw new AiBridgeError('RESET_FAILED', 'Control signal failed.'); });
    await assert.rejects(f.resetCapture(), error => error instanceof AiBridgeError && error.code === 'RESET_FAILED' && /Serial Monitor was stopped/.test(error.message));
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('reset capture rechecks device identity after asynchronous Serial Monitor preparation', async t => {
    const f = resetCaptureHost(t);
    let resetCalls = 0;
    f.onResetCapture(async () => { resetCalls++; return resetCaptureResult(); });
    f.onStopMonitor(async () => {
        f.onProcess(async () => libraryProcessResult({ detected_ports: [{ port: {
            address: 'COM7', protocol: 'serial', properties: { vid: '0x10C4', pid: '0xEA60' }
        } }] }));
        return true;
    });
    await assert.rejects(f.resetCapture(), { code: 'SERIAL_DEVICE_CHANGED' });
    assert.equal(resetCalls, 0);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('reset capture cancellation during monitor preparation never starts a reset later', async t => {
    const f = resetCaptureHost(t);
    let entered!: () => void;
    const stopping = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const stopped = new Promise<void>(resolve => { release = resolve; });
    f.onStopMonitor(async () => { entered(); await stopped; return true; });
    let resetCalls = 0;
    f.onResetCapture(async () => { resetCalls++; return resetCaptureResult(); });
    const controller = new AbortController();
    const pending = f.resetCapture(serialRequest, controller.signal);
    await stopping;
    controller.abort();
    await assert.rejects(pending, { code: 'CANCELED' });
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resetCalls, 0);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('reset capture holds the operation lock until reset cleanup finishes and retains partial evidence', async t => {
    const f = resetCaptureHost(t);
    let entered!: () => void;
    const capturing = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    f.onResetCapture(async options => {
        entered();
        await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
        await cleanup;
        return { ...resetCaptureResult(), status: 'canceled', stopReason: 'canceled', output: 'Partial boot output\n',
            reset: { ...resetCaptureResult().reset, status: 'uncertain' }, startupOutputMayBeIncomplete: true };
    });
    const pending = f.resetCapture();
    await capturing;
    f.cancelUi();
    assert.equal(f.cli.compileOrUploadRunning, true);
    release();
    const result = await pending;
    assert.equal(result.status, 'canceled');
    assert.equal(result.reset.status, 'uncertain');
    assert.equal(result.output, 'Partial boot output\n');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('lowercase COM capture coordinates with the canonical discovered Serial Monitor name', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    f.onCapture(async options => ({ ...serialResult(), request: options.request }));
    const result = await f.capture({ ...serialRequest, port: 'com7' });
    assert.equal(result.status, 'success');
    assert.deepEqual(f.stoppedMonitorPorts, ['COM7']);
});

test('assistant starts the visible Serial Monitor with canonical fixed settings and no project changes', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    f.onStopMonitor(async () => true);
    f.onStartMonitor(async () => {
        assert.equal(f.cli.compileOrUploadRunning, true);
        await assert.rejects(f.capture(), { code: 'BUSY' });
        await assert.rejects(f.install(), { code: 'BUSY' });
        return { stopMonitoring: async () => {}, onClosed: () => ({ dispose() {} }) };
    });
    const result = await f.startMonitor({ port: 'com7', baudRate: 115200 });
    assert.equal(result.status, 'success');
    assert.equal(result.monitorState, 'running');
    assert.equal(result.pending, false);
    assert.equal(result.port, 'COM7');
    assert.deepEqual(f.stoppedMonitorPorts, ['COM7']);
    assert.deepEqual(f.startedMonitorSettings, [{ port: 'COM7', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 'one', lineEnding: 'none' }]);
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
    assert.equal(f.invalidations(), 0);
    assert.equal(f.saves(), 0);
});

test('assistant stops a monitor without CLI readiness or a currently connected device', async t => {
    const f = host(t);
    f.cli.arduinoCLIPath = '';
    f.onStopMonitor(async () => true);
    const result = await f.stopMonitor({ port: 'com7' });
    assert.equal(result.status, 'success');
    assert.equal(result.monitorState, 'stopped');
    assert.equal(result.port, 'COM7');
    assert.equal(result.pending, false);
    assert.equal(f.calls.length, 0);
    assert.equal(f.startedMonitorSettings.length, 0);
    f.onStopMonitor(async () => false);
    assert.equal((await f.stopMonitor()).monitorState, 'not_running');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('assistant monitor controls reject invalid inputs, trust and missing CLI before touching ports', async t => {
    const f = host(t);
    assert.throws(() => f.startMonitor({ port: 'COM7', baudRate: 0 }), { code: 'INVALID_ARGUMENTS' });
    assert.throws(() => f.stopMonitor({ port: 'tcp://host:1234' }), { code: 'INVALID_ARGUMENTS' });
    f.workspace.isTrusted = false;
    await assert.rejects(f.stopMonitor(), { code: 'WORKSPACE_UNTRUSTED' });
    f.workspace.isTrusted = true;
    f.cli.arduinoCLIPath = '';
    await assert.rejects(f.startMonitor(), { code: 'CLI_NOT_READY' });
    assert.deepEqual(f.stoppedMonitorPorts, []);
    assert.equal(f.calls.length, 0);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('assistant monitor late start cancellation retains locks through handle-specific cleanup', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    let releaseStart!: (value: unknown) => void;
    const starting = new Promise<unknown>(resolve => { releaseStart = resolve; });
    let releaseCleanup!: () => void;
    const cleaning = new Promise<void>(resolve => { releaseCleanup = resolve; });
    let cleaned = 0;
    f.onStartMonitor(async () => { entered(); return starting; });
    const controller = new AbortController();
    const work = f.startMonitor(undefined, controller.signal);
    await ready;
    controller.abort();
    const result = await work;
    assert.equal(result.status, 'canceled');
    assert.equal(result.pending, true);
    assert.equal(result.monitorState, 'unknown');
    assert.equal(f.cli.compileOrUploadRunning, true);
    await assert.rejects(f.capture(), { code: 'BUSY' });
    await assert.rejects(f.install(), { code: 'BUSY' });
    releaseStart({ stopMonitoring: async () => { cleaned++; await cleaning; }, onClosed: () => ({ dispose() {} }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cleaned, 1);
    assert.equal(f.cli.compileOrUploadRunning, true);
    releaseCleanup();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.deepEqual(f.stoppedMonitorPorts, ['COM7']);
    assert.equal(f.startedMonitorSettings.length, 1);
});

test('assistant cancellation while releasing an existing monitor never starts a monitor later', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const stopping = new Promise<void>(resolve => { release = resolve; });
    f.onStopMonitor(async () => { entered(); await stopping; return true; });
    const work = f.startMonitor();
    await ready;
    f.cancelUi();
    const result = await work;
    assert.equal(result.status, 'canceled');
    assert.equal(result.pending, true);
    assert.equal(f.cli.compileOrUploadRunning, true);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.startedMonitorSettings.length, 0);
});

test('assistant standalone stop retains locks until an uncancelable stop settles', async t => {
    const f = host(t);
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const stopping = new Promise<void>(resolve => { release = resolve; });
    f.onStopMonitor(async () => { entered(); await stopping; return true; });
    const controller = new AbortController();
    const work = f.stopMonitor(undefined, controller.signal);
    await ready;
    controller.abort();
    assert.equal((await work).pending, true);
    assert.equal(f.cli.compileOrUploadRunning, true);
    await assert.rejects(f.startMonitor(), { code: 'BUSY' });
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.startedMonitorSettings.length, 0);
});

test('assistant successful monitor handoff survives later client cancellation', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    let stops = 0;
    f.onStartMonitor(async () => ({ stopMonitoring: async () => { stops++; }, onClosed: () => ({ dispose() {} }) }));
    const controller = new AbortController();
    const result = await f.startMonitor(undefined, controller.signal);
    controller.abort();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(result.status, 'success');
    assert.equal(stops, 0);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('manual upload holds the shared lock through Serial Monitor release and acquisition', async t => {
    const f = host(t);
    f.configureManualUpload();
    let releaseStop!: () => void;
    const stopped = new Promise<void>(resolve => { releaseStop = resolve; });
    let releaseStart!: () => void;
    const started = new Promise<void>(resolve => { releaseStart = resolve; });
    let uploaded = false;
    f.onStopMonitor(async () => { await stopped; return true; });
    f.onStartMonitor(async () => { await started; return {}; });
    f.onProcess(async () => { uploaded = true; return libraryProcessResult(null); });
    const pending = f.cli.upload();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(uploaded, false, 'upload waits until the existing monitor releases the port');
    await assert.rejects(f.capture(), { code: 'BUSY' });
    releaseStop();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(uploaded, true);
    assert.equal(f.cli.compileOrUploadRunning, true, 'lock stays held while monitor acquisition is pending');
    await assert.rejects(f.capture(), { code: 'BUSY' });
    releaseStart();
    await pending;
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('manual uploads release the macOS alias before reusing the port and start monitoring by default', async t => {
    const f = host(t);
    const port = '/dev/cu.usbmodem1101';
    const alias = '/dev/tty.usbmodem1101';
    f.configureManualUpload({ platform: 'darwin', port, monitorPort: alias });
    const monitored = new Set<string>();
    f.onStopMonitor(async name => monitored.delete(name));
    f.onStartMonitor(async settings => { monitored.add((settings as { port: string }).port); return {}; });
    f.onProcess(async () => libraryProcessResult(null, { exitCode: monitored.size ? 1 : 0 }));
    await f.cli.upload();
    await f.cli.upload();
    assert.deepEqual(f.commands, [['upload'], ['upload']]);
    assert.deepEqual(f.stoppedMonitorPorts, [port, alias, port, alias]);
    assert.deepEqual(f.startedMonitorSettings, [{ port: alias, baudRate: 115200 }, { port: alias, baudRate: 115200 }]);
    assert.equal(f.statuses.at(-1)?.state, 'success');
});

test('manual upload in never mode still stops the profile port before uploading', async t => {
    const f = host(t);
    f.configureManualUpload({ mode: 'never', profile: { port: 'COM9', baudRate: 9600 } });
    const events: string[] = [];
    f.onStopMonitor(async port => { events.push('stop ' + port); return true; });
    f.onProcess(async () => { events.push('upload'); return libraryProcessResult(null); });
    await f.cli.upload();
    assert.deepEqual(events, ['stop COM9', 'upload']);
    assert.equal(f.statuses.at(-1)?.state, 'success');
    assert.deepEqual(f.startedMonitorSettings, []);
});

test('manual upload in resume mode reopens only the monitor it stopped, leaving unrelated ports alone', async t => {
    const f = host(t);
    const port = '/dev/tty.usbmodem1101';
    const alias = '/dev/cu.usbmodem1101';
    f.configureManualUpload({ mode: 'resume', platform: 'darwin', port, monitorPort: '/dev/tty.usbmodem1102' });
    await f.cli.upload();
    assert.equal(f.statuses.at(-1)?.state, 'success');
    assert.deepEqual(f.startedMonitorSettings, []);
    f.onStopMonitor(async name => name === alias);
    await f.cli.upload();
    assert.deepEqual(f.stoppedMonitorPorts, [port, alias, port, alias]);
    assert.deepEqual(f.startedMonitorSettings, [{ port: alias, baudRate: 115200 }]);
});

test('manual upload resumes an active profile monitor with its configured baud rate', async t => {
    const f = host(t);
    const profile = { port: '/dev/cu.usbmodem1101', baudRate: 9600 };
    f.configureManualUpload({ mode: 'resume', platform: 'darwin', profile });
    f.onStopMonitor(async () => true);
    await f.cli.upload();
    assert.deepEqual(f.stoppedMonitorPorts, [profile.port]);
    assert.deepEqual(f.startedMonitorSettings, [profile]);
});

test('manual upload avoids touching either port if the profile changes during preparation', async t => {
    const f = host(t);
    f.configureManualUpload();
    f.onPrepare(() => { f.configureManualUpload({ profile: { port: 'COM9', baudRate: 9600 } }); });
    await f.cli.upload();
    assert.deepEqual(f.stoppedMonitorPorts, []);
    assert.deepEqual(f.commands, []);
    assert.equal(f.statuses.at(-1)?.state, 'failure');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('manual upload requires a successful monitor release but tolerates a failed restart', async t => {
    const f = host(t);
    f.configureManualUpload();
    f.onStopMonitor(async () => { throw new Error('Busy'); });
    await f.cli.upload();
    assert.deepEqual(f.commands, []);
    assert.match(f.displayed.join(''), /Could not stop Serial Monitor on COM7/);
    assert.equal(f.statuses.at(-1)?.state, 'failure');

    f.onStopMonitor(async () => true);
    f.onStartMonitor(async () => { throw new Error('Disconnected'); });
    await f.cli.upload();
    assert.deepEqual(f.commands, [['upload']]);
    assert.equal(f.statuses.at(-1)?.state, 'success');
    assert.match(f.channel.join(''), /Error starting serial monitor on COM7/);
});

test('failed and canceled manual uploads leave Serial Monitor stopped', async t => {
    for (const state of ['failure', 'canceled']) {
        const f = host(t);
        f.configureManualUpload({ mode: 'always' });
        f.onStopMonitor(async () => true);
        f.onProcess(async () => {
            if (state === 'canceled') { f.cancelUi(); }
            return libraryProcessResult(null, { exitCode: 1, canceled: state === 'canceled' });
        });
        await f.cli.upload();
        assert.deepEqual(f.stoppedMonitorPorts, ['COM7']);
        assert.deepEqual(f.commands, [['upload']]);
        assert.equal(f.statuses.at(-1)?.state, state);
        assert.deepEqual(f.startedMonitorSettings, []);
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
});

test('capture cancellation while waiting for Serial Monitor never opens the port later', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    let release!: () => void;
    const stopped = new Promise<void>(resolve => { release = resolve; });
    f.onStopMonitor(async () => { await stopped; return true; });
    const controller = new AbortController();
    const pending = f.capture(serialRequest, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, { code: 'CANCELED' });
    assert.equal(f.cli.compileOrUploadRunning, false);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('capture UI cancellation propagates to process cleanup before releasing the operation lock', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    let cleanup!: () => void;
    const cleaned = new Promise<void>(resolve => { cleanup = resolve; });
    f.onCapture(async options => {
        entered();
        await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
        assert.equal(f.cli.compileOrUploadRunning, true);
        await cleaned;
        return serialResult('canceled');
    });
    const pending = f.capture();
    await ready;
    f.cancelUi();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.cli.compileOrUploadRunning, true);
    cleanup();
    assert.equal((await pending).status, 'canceled');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('capture stops before opening on context changes and releases locks on monitor errors', async t => {
    const f = host(t);
    f.setDiscovery({ stdout: JSON.stringify(serialDiscovery) });
    let current = true;
    f.onDiscovery(() => { current = false; });
    await assert.rejects(f.capture(serialRequest, new AbortController().signal, () => {
        if (!current) { throw new AiBridgeError('STALE_TARGET', 'Sketch changed.'); }
    }), { code: 'STALE_TARGET' });
    assert.deepEqual(f.stoppedMonitorPorts, []);
    f.onDiscovery(() => {});
    f.onStopMonitor(async () => { throw new Error('Monitor busy'); });
    await assert.rejects(f.capture(), { code: 'SERIAL_MONITOR_BUSY' });
    assert.equal(f.cli.compileOrUploadRunning, false);
    f.workspace.isTrusted = false;
    const calls = f.calls.length;
    await assert.rejects(f.capture(), { code: 'WORKSPACE_UNTRUSTED' });
    assert.equal(f.calls.length, calls);
});

test('manual library and board managers retain full JSON indexes and cache stdout without diagnostics', async t => {
    const f = host(t);
    const entries = Array.from({ length: 14000 }, (_, index) => ({ name: `Library ${index}`, description: 'x'.repeat(700) }));
    const largeIndex = JSON.stringify({ libraries: entries }, null, 2);
    assert.ok(Buffer.byteLength(largeIndex) > 8 * 1024 * 1024);
    f.onProcess(async (args, options) => {
        assert.ok((options.maxOutputBytes ?? 0) >= Buffer.byteLength(largeIndex));
        const stdout = args[0] === 'lib' ? largeIndex : '{"platforms":[{"id":"esp32:esp32"}]}';
        return libraryProcessResult(null, { stdout, stderr: 'Index warning\n', output: `Index warning\n${stdout}` });
    });
    const libraries = await f.cli.searchLibrary();
    assert.equal(JSON.parse(libraries).libraries.length, 14000);
    assert.equal(libraries, largeIndex);
    assert.deepEqual(JSON.parse(await f.cli.searchCore()), { platforms: [{ id: 'esp32:esp32' }] });
    assert.equal(await f.cli.searchLibrary(), libraries);
    await f.cli.searchCore();
    assert.equal(f.calls.length, 2, 'complete JSON results remain reusable from the normal manager caches');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('manual JSON queries reject truncated responses instead of caching partial indexes', async t => {
    const f = host(t);
    f.onProcess(async () => libraryProcessResult(null, { stdout: '{"libraries":[]}', truncated: true }));
    await assert.rejects(f.cli.searchLibrary(), { code: 'OUTPUT_LIMIT' });
    f.onProcess(async () => libraryProcessResult({ libraries: [] }));
    assert.deepEqual(JSON.parse(await f.cli.searchLibrary()), { libraries: [] });
    assert.equal(f.calls.length, 2);
});

test('assistant platform installation checks the index, refreshes managers and invalidates the ordinary build', async t => {
    const f = host(t);
    assert.equal((await f.compile()).status, 'success');
    f.calls.length = 0;
    let installed = false;
    const coreSearch = { platforms: [{ ...avrPlatform, installed_version: '1.8.6' }] };
    const boardSearch = { platforms: [{ id: 'arduino:avr', boards: [{ fqbn: 'arduino:avr:uno' }] }] };
    const outdated = { platforms: [], libraries: [] };
    f.onProcess(async (args, options) => {
        if (args[0] === 'outdated') { return libraryProcessResult(outdated); }
        if (args[0] === 'board') { return libraryProcessResult(boardSearch); }
        if (args[1] === 'list') { return libraryProcessResult({ platforms: installed ? coreSearch.platforms : [] }); }
        if (args[1] === 'search') {
            return libraryProcessResult(args.includes('--') ? { platforms: [avrPlatform] } : coreSearch);
        }
        assert.deepEqual(args, ['core', 'install', '--run-post-install', '--run-pre-uninstall', '--', 'arduino:avr@1.8.6']);
        assert.equal(options.cwd, f.sketch);
        assert.equal(options.maxOutputBytes, 64 * 1024);
        assert.equal(f.marker().result, false);
        assert.deepEqual(f.platformInventories, [undefined]);
        installed = true;
        options.onStdout?.('Downloading Arduino AVR Boards\n');
        return libraryProcessResult(null, { stdout: 'Platform installed\n' });
    });
    const result = await f.installPlatform();
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(result.installedVersion, '1.8.6');
    assert.deepEqual(f.calls.map(call => call.args.slice(0, 2)), [
        ['core', 'search'], ['core', 'list'], ['core', 'install'], ['core', 'list'], ['core', 'search'], ['board', 'search'], ['outdated', '--json']
    ]);
    assert.deepEqual(f.cacheDeletes, ['boardsearch', 'coresearch', 'liblist', 'boardsearch', 'coresearch', 'liblist']);
    assert.deepEqual(f.platformInventories, [undefined, { platforms: coreSearch, boards: boardSearch, outdated }]);
    assert.match(f.displayed.join(''), /Downloading Arduino AVR Boards/);
    assert.ok(f.progress.some(value => value.message.includes('Downloading Arduino AVR Boards')));
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.saves(), 0);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);

    const marker = fs.readFileSync(path.join(f.target().buildPath, 'compile_result.json'), 'utf8');
    f.calls.length = 0;
    f.cacheDeletes.length = 0;
    f.platformInventories.length = 0;
    assert.equal((await f.installPlatform()).outcome, 'already_installed');
    assert.ok(f.calls.every(call => call.args[1] !== 'install'));
    assert.deepEqual(f.cacheDeletes, []);
    assert.deepEqual(f.platformInventories, []);
    assert.equal(fs.readFileSync(path.join(f.target().buildPath, 'compile_result.json'), 'utf8'), marker);
});

test('platform installation blocks package mutations through cancellation and leaves inventories invalidated', async t => {
    const f = host(t);
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    f.onProcess(async (args, options) => {
        if (args[1] === 'search') { return libraryProcessResult({ platforms: [avrPlatform] }); }
        if (args[1] === 'list') { return libraryProcessResult({ platforms: [] }); }
        assert.equal(args[1], 'install');
        started();
        await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => resolve(), { once: true }));
        return libraryProcessResult(null, { exitCode: null, stdout: '', canceled: true });
    });
    const installing = f.installPlatform();
    await entered;
    assert.equal((await f.compile()).status, 'busy');
    await assert.rejects(f.install(), { code: 'BUSY' });
    await assert.rejects(f.cli.runArduinoCommand(() => ['core', 'uninstall', 'arduino:avr'], 'Remove failed', { caching: 1, ttl: 0 }), { code: 'BUSY' });
    f.cancelUi();
    const result = await installing;
    assert.equal(result.status, 'canceled');
    assert.equal(result.changesMayHaveOccurred, true);
    assert.deepEqual(f.calls.map(call => call.args[1]), ['search', 'list', 'install']);
    assert.deepEqual(f.platformInventories, [undefined]);
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(fs.existsSync(f.target().buildPath), false);
});

test('assistant library installation uses fixed argv, refreshes inventory and invalidates the ordinary build', async t => {
    const f = host(t);
    await f.compile();
    f.calls.length = 0;
    let installed = false;
    f.onProcess(async (args, options) => {
        if (args[0] === 'outdated') { return libraryProcessResult({ libraries: [], platforms: [] }); }
        if (args[1] === 'search') { return libraryProcessResult(indexedLibrary); }
        if (args[1] === 'install') {
            assert.deepEqual(args, ['lib', 'install', '--', 'ArduinoJson@7.3.0']);
            assert.equal(options.cwd, f.sketch);
            assert.equal(options.maxOutputBytes, 64 * 1024);
            installed = true;
            options.onStdout?.('Downloaded ArduinoJson\n');
            options.onStdout?.('Downloading dependencies...\n'.repeat(10000));
            options.onStdout?.('Finished installing dependencies\n');
            return libraryProcessResult(null, { stdout: 'Library installed\n' });
        }
        assert.deepEqual(args, ['lib', 'list', '--all', '--json']);
        return libraryProcessResult({ installed_libraries: installed ? [installedUserLibrary(), { library: { name: 'SPI', version: '1.0.0', location: 'platform' } }] : [] });
    });
    const result = await f.install();
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(result.scope, 'user_libraries');
    assert.deepEqual(result.installedVersions, ['7.3.0']);
    assert.deepEqual(f.calls.map(call => call.args[1]), ['list', 'search', 'install', 'list', '--json']);
    assert.equal(f.marker().result, false);
    assert.deepEqual(f.cacheDeletes, ['liblist', 'libsearch', 'liblist', 'libsearch']);
    assert.equal(f.inventories[0], undefined);
    assert.deepEqual(f.inventories.at(-1), { installed_libraries: [installedUserLibrary()] });
    assert.deepEqual(f.outdatedInventories.at(-1), { libraries: [], platforms: [] });
    assert.ok(f.displayed.join('').includes('Downloaded ArduinoJson'));
    assert.match(f.displayed.join(''), /Finished installing dependencies/);
    assert.match(f.channel.join(''), /Finished installing dependencies/);
    assert.ok(f.progress.some(value => value.message.includes('Downloaded ArduinoJson')));
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.saves(), 0);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
});

test('already-installed user library leaves build readiness and caches unchanged', async t => {
    const f = host(t);
    await f.compile();
    f.calls.length = 0;
    const marker = fs.readFileSync(path.join(f.target().buildPath, 'compile_result.json'), 'utf8');
    f.onProcess(async args => {
        assert.equal(args[1], 'list');
        return libraryProcessResult({ installed_libraries: [installedUserLibrary()] });
    });
    const result = await f.install();
    assert.equal(result.outcome, 'already_installed');
    assert.equal(result.changesMayHaveOccurred, false);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.cacheDeletes, []);
    assert.equal(fs.readFileSync(path.join(f.target().buildPath, 'compile_result.json'), 'utf8'), marker);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('failed installation retains observed partial changes and clears caches', async t => {
    const f = host(t);
    let attempted = false;
    f.onProcess(async args => {
        if (args[1] === 'search') { return libraryProcessResult(indexedLibrary); }
        if (args[1] === 'install') {
            attempted = true;
            return libraryProcessResult(null, { exitCode: 1, stderr: 'Download failed\n', stdout: '' });
        }
        return libraryProcessResult({ installed_libraries: attempted ? [installedUserLibrary('Dependency', '1.0.0')] : [] });
    });
    const result = await f.install();
    assert.equal(result.status, 'failed');
    assert.equal(result.changesMayHaveOccurred, true);
    assert.deepEqual(result.changes.added, [{ name: 'Dependency', version: '1.0.0' }]);
    assert.equal(f.marker().result, false);
    assert.equal(f.cacheDeletes.length, 4);
    assert.equal(f.statuses.at(-1)?.state, 'failure');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('UI cancellation interrupts install, blocks concurrent operations and does not start a verification process', async t => {
    const f = host(t);
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    f.onProcess(async (args, options) => {
        if (args[1] === 'search') { return libraryProcessResult(indexedLibrary); }
        if (args[1] === 'install') {
            started();
            await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => resolve(), { once: true }));
            return libraryProcessResult(null, { exitCode: null, stdout: '', canceled: true });
        }
        return libraryProcessResult({ installed_libraries: [] });
    });
    const installing = f.install();
    await entered;
    assert.equal((await f.compile()).status, 'busy');
    await assert.rejects(f.install(), { code: 'BUSY' });
    await assert.rejects(f.cli.runArduinoCommand(() => ['lib', 'uninstall', 'ArduinoJson'], 'Remove failed', { caching: 1, ttl: 0 }), { code: 'BUSY' });
    await assert.rejects(f.cli.runArduinoCommand(() => ['config', 'set', 'directories.user', 'elsewhere'], 'Config failed', { caching: 1, ttl: 0 }), { code: 'BUSY' });
    f.cancelUi();
    const result = await installing;
    assert.equal(result.status, 'canceled');
    assert.equal(result.installedVersions, null);
    assert.equal(result.changesMayHaveOccurred, true);
    assert.deepEqual(f.calls.map(call => call.args[1]), ['list', 'search', 'install']);
    assert.deepEqual(f.inventories, [undefined]);
    assert.equal(f.cacheDeletes.length, 4);
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('existing manual package operations prevent assistant installation until completion', async t => {
    const f = host(t);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    f.onProcess(async () => { await pending; return libraryProcessResult(null, { output: 'installed' }); });
    const manual = f.cli.runArduinoCommand(() => ['lib', 'install', 'Other@1.0.0'], 'Install failed', { caching: 1, ttl: 0 });
    await assert.rejects(f.install(), { code: 'BUSY' });
    finish();
    await manual;
    f.onProcess(async () => libraryProcessResult({ installed_libraries: [installedUserLibrary()] }));
    assert.equal((await f.install()).outcome, 'already_installed');
});

test('library installation rechecks cancellation and trust after asynchronous output setup', async t => {
    for (const cancel of [false, true]) {
        const f = host(t);
        f.onProcess(async args => libraryProcessResult(args[1] === 'search' ? indexedLibrary : { installed_libraries: [] }));
        f.onPrepare(() => { if (cancel) { f.cancelUi(); } else { f.workspace.isTrusted = false; } });
        const result = await f.install();
        assert.equal(result.status, cancel ? 'canceled' : 'failed');
        assert.equal(result.error?.code, cancel ? 'CANCELED' : 'WORKSPACE_UNTRUSTED');
        assert.ok(!f.calls.some(call => call.args[1] === 'install'));
        assert.equal(f.cli.compileOrUploadRunning, false);
    }
});

test('actual extension compile returns structured success, visible progress and a target-scoped marker', async (t) => {
    const f = host(t);
    const result = await f.compile();
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(result.exitCode, 0);
    assert.equal(result.cliVersion, '1.5.1');
    assert.equal(result.stdout, 'compiled\n');
    assert.equal(result.diagnostics.status, 'available');
    assert.deepEqual(result.diagnostics.items, []);
    assert.deepEqual(result.compileLog, { complete: true, retainedBytes: 9, notes: [] });
    assert.equal(result.memory.status, 'unavailable');
    assert.equal(result.artifacts.status, 'unavailable');
    assert.equal(result.dependencies.status, 'unavailable');
    assert.match(result.operationId, /^[0-9a-f-]{36}$/);
    assert.equal(f.calls[0].executable, process.execPath);
    assert.deepEqual(f.calls[0].args, result.target.compileArgs);
    assert.equal(f.marker().result, true);
    assert.equal(f.marker().fingerprint, f.target().fingerprint);
    assert.equal(f.statuses.at(-1)?.state, 'success');
    assert.ok(f.progress.length >= 2);
    assert.equal(f.compileStatusBarItem.text, 'idle');
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.saves(), 0);
    assert.equal(f.invalidations(), 0, 'assistant completion must not invoke the legacy profile-persisting state renderer');
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
    assert.equal(fs.existsSync(path.join(f.sketch, '.vscode', 'c_cpp_properties.json')), false, 'different target must not update UI IntelliSense');
});

test('actual extension compile follows the verbose preference for every request without changing the inspected plan', async (t) => {
    const f = host(t, 'process.stdout.write(JSON.stringify(process.argv.slice(2))+"\\n");');
    const target = f.target();
    const inspectedArgs = [...target.compileArgs];
    const fingerprint = target.fingerprint;
    for (const setting of [undefined, false, true, false]) {
        f.setVerboseCompile(setting);
        const result = await f.compile(undefined, target);
        assert.equal(result.status, 'success', JSON.stringify(result));
        const expectedArgs = [...inspectedArgs];
        if (setting !== false) { expectedArgs.splice(1, 0, '-v'); }
        assert.deepEqual(f.calls.at(-1)?.args, expectedArgs);
        assert.deepEqual(f.commands.at(-1), expectedArgs);
        assert.deepEqual(result.target.compileArgs, expectedArgs);
        assert.deepEqual(JSON.parse(result.stdout), expectedArgs.slice(1));
        assert.equal(result.target.fingerprint, fingerprint);
        assert.deepEqual(target.compileArgs, inspectedArgs, 'execution options must not mutate the inspected plan');
        assert.equal(target.fingerprint, fingerprint);
    }
});

test('actual extension reports warning locations, memory and only newly produced profile artifacts', async (t) => {
    const compiler = `
        const fs = require('node:fs'), path = require('node:path');
        const output = process.argv[process.argv.indexOf('--build-path') + 1];
        const firmware = path.join(output, 'Blink.ino.bin');
        if (!fs.existsSync(firmware)) fs.writeFileSync(firmware, 'firmware');
        console.error('Blink.ino:8:3: warning: unused variable [-Wunused-variable]');
        console.log('Sketch uses 1000 bytes (10%) of program storage space. Maximum is 10000 bytes.');
        console.log('Global variables use 100 bytes (5%) of dynamic memory, leaving 1900 bytes for local variables. Maximum is 2000 bytes.');
        console.log('');
        console.log('Used library'.padEnd(20) + 'Version'.padEnd(10) + 'Path');
        console.log('Sensor Library'.padEnd(20) + '2.1.0'.padEnd(10) + path.join(process.cwd(), 'profile cache', 'SensorLibrary'));
        console.log('');
        console.log('Used platform'.padEnd(20) + 'Version'.padEnd(10) + 'Path');
        console.log('arduino:avr'.padEnd(20) + '1.8.6'.padEnd(10) + path.join(process.cwd(), 'profile cache', 'arduino', 'hardware', 'avr', '1.8.6'));
    `;
    const f = host(t, compiler);
    fs.writeFileSync(path.join(f.sketch, 'sketch.yaml'), 'profiles:\n  nano:\n    fqbn: arduino:avr:nano\n');
    const target = inspectProject({ sketchPath: f.sketch, profile: 'nano' }, f.sketch);
    fs.mkdirSync(target.buildPath, { recursive: true });
    fs.writeFileSync(path.join(target.buildPath, 'Blink.ino.elf'), 'old cached elf');
    const result = await f.compile(undefined, target);
    assert.equal(result.status, 'success');
    assert.equal(result.diagnostics.status, 'available');
    assert.deepEqual(result.diagnostics.items, [{ severity: 'warning', message: 'unused variable',
        file: path.join(f.sketch, 'Blink.ino'), line: 8, column: 3, code: '-Wunused-variable' }]);
    assert.equal(result.memory.status, 'available');
    assert.deepEqual(result.memory.flash, { usedBytes: 1000, percent: 10, maxBytes: 10000 });
    assert.deepEqual(result.memory.ram, { usedBytes: 100, percent: 5, maxBytes: 2000 });
    assert.equal(result.dependencies.status, 'available');
    assert.deepEqual(result.dependencies.libraries, [{ name: 'Sensor Library', version: '2.1.0',
        path: path.join(f.sketch, 'profile cache', 'SensorLibrary') }]);
    assert.deepEqual(result.dependencies.platforms, [{ id: 'arduino:avr', version: '1.8.6',
        path: path.join(f.sketch, 'profile cache', 'arduino', 'hardware', 'avr', '1.8.6') }]);
    assert.deepEqual(result.artifacts.files, [{ path: path.join(target.buildPath, 'Blink.ino.bin'),
        relativePath: 'Blink.ino.bin', kind: 'bin', sizeBytes: 8 }]);
    assert.match(result.artifacts.notes.join(' '), /cached/);
    assert.match(result.stdout, /Sketch uses/);
    assert.match(result.stderr, /unused variable/);
    assert.match(f.displayed.join(''), /Sketch uses/);
    assert.equal((await f.compile(undefined, target)).artifacts.status, 'unavailable', 'unchanged outputs must not be reported as freshly built');
    assert.equal(f.calls.length, 2, 'structured reports must not launch extra compiler or size commands');
    assert.ok(f.calls.every(call => !call.args.includes('--json')), 'compiler output must remain live');
});

test('actual extension reports unavailable build dependencies when nonverbose output omits them', async (t) => {
    const f = host(t);
    f.setVerboseCompile(false);
    f.cli.getCLIStatus().VersionString = '';
    const result = await f.compile();
    assert.equal(result.status, 'success');
    assert.equal(result.cliVersion, null, 'unknown CLI version must not be guessed');
    assert.equal(result.dependencies.status, 'unavailable');
    assert.deepEqual(result.dependencies.libraries, []);
    assert.deepEqual(result.dependencies.platforms, []);
    assert.equal(f.calls.length, 1, 'no inventory query may substitute installed packages for build dependencies');
    assert.ok(!f.calls[0].args.includes('-v'), 'dependency reporting must respect the verbose preference');
});

test('actual AI compilation records a matching ESP32 ELF and clears that record on invalidation', async (t) => {
    const f = host(t, `
        const fs = require('node:fs'), path = require('node:path');
        const output = process.argv[process.argv.indexOf('--build-path') + 1];
        const elf = Buffer.alloc(64);
        elf.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
        elf.writeUInt16LE(2, 16); elf.writeUInt16LE(94, 18);
        elf.writeUInt32LE(1, 20); elf.writeUInt16LE(52, 40);
        fs.writeFileSync(path.join(output, 'Blink.ino.elf'), elf);
        console.log('compiled');
    `);
    fs.writeFileSync(f.configurationPath, JSON.stringify({ board: 'esp32:esp32:esp32', output: 'build' }));
    const target = inspectProject({ sketchPath: f.sketch, clean: true }, f.sketch);
    const result = await f.compile(undefined, target);
    assert.equal(result.status, 'success');
    const marker = JSON.parse(fs.readFileSync(path.join(target.buildPath, 'compile_result.json'), 'utf8'));
    assert.ok(marker.backtrace, 'successful AI builds must persist ELF provenance for later decoding');
    assert.match(JSON.stringify(marker.backtrace), /[a-f0-9]{64}/);
    assert.equal(target.buildFingerprint, f.target().buildFingerprint, 'clean builds must match ordinary decode requests');
    const callsBefore = f.calls.length;
    const stale = await f.compile(undefined, target, () => f.calls.length > callsBefore ? 'A sketch input changed.' : undefined);
    assert.equal(stale.error?.code, 'STALE_INPUT');
    const invalid = JSON.parse(fs.readFileSync(path.join(target.buildPath, 'compile_result.json'), 'utf8'));
    assert.equal(invalid.result, false);
    assert.equal(invalid.backtrace, undefined);
});

test('actual extension decode uses fixed configuration lookup, shares the Arduino lock and cancels from VS Code', async (t) => {
    const f = host(t);
    fs.writeFileSync(f.configurationPath, JSON.stringify({ board: 'esp32:esp32:esp32', output: 'build' }));
    const dataDir = path.join(f.sketch, 'Arduino Data');
    f.setDiscovery({ stdout: JSON.stringify({ config: { directories: { data: dataDir } } }) });
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    f.onDecode(async options => {
        assert.equal(options.dataDir, dataDir);
        assert.equal(options.log, 'PC: 0x40001234');
        assert.equal(options.target.fqbn, 'esp32:esp32:esp32');
        started();
        await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
        throw new AiBridgeError('CANCELED', 'Decoded request canceled.');
    });
    const controller = new AbortController();
    t.after(() => controller.abort());
    const pending = f.cli.decodeBacktraceForAssistant(f.target(), 'PC: 0x40001234', controller.signal, () => {});
    await ready;
    assert.equal((await f.compile()).status, 'busy');
    await assert.rejects(f.cli.decodeBacktraceForAssistant(f.target(), 'PC: 0x40001234', controller.signal, () => {}), { code: 'BUSY' });
    assert.deepEqual(f.calls.map(call => call.args), [['config', 'dump', '--json']]);
    f.cancelUi();
    await assert.rejects(pending, { code: 'CANCELED' });
    assert.equal(f.cli.compileOrUploadRunning, false);
    assert.equal(f.saves(), 0);
    assert.equal(fs.existsSync(f.target().buildPath), false, 'decoding must not compile or create build output');
});

test('actual extension decoding rejects invalid CLI data and trust revocation without invoking the decoder', async (t) => {
    const f = host(t);
    f.onDecode(async () => { assert.fail('Decoder must not start.'); });
    const decode = () => f.cli.decodeBacktraceForAssistant(f.target(), 'PC: 0x40001234', new AbortController().signal, () => {});
    f.workspace.isTrusted = false;
    await assert.rejects(decode(), { code: 'WORKSPACE_UNTRUSTED' });
    assert.equal(f.calls.length, 0);
    f.workspace.isTrusted = true;
    f.setDiscovery({ stdout: '{"config":{"directories":{"data":"relative"}}}' });
    await assert.rejects(decode(), { code: 'INVALID_CLI_CONFIG' });
    assert.equal(f.cli.compileOrUploadRunning, false);
    f.setDiscovery({ stdout: JSON.stringify({ directories: { data: f.sketch } }) });
    f.onDiscovery(() => { f.workspace.isTrusted = false; });
    await assert.rejects(decode(), { code: 'WORKSPACE_UNTRUSTED' });
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('actual extension retains early redacted diagnostics after verbose log truncation', async (t) => {
    const f = host(t, `
        console.log('Blink.ino:2:9: warning: password=dummy-value');
        console.log('avr-g++ -c -DAPI_KEY=dummy-value ' + '-Iinclude '.repeat(7500) + 'Blink.ino.cpp -o Blink.ino.cpp.o');
        console.log('Using library Sensor Library at version 2.1.0 in folder: /libraries/password=dummy-value');
        process.stdout.write(('verbose line '.repeat(20) + '\\n').repeat(1200));
        console.log("Le croquis utilise 291184 octets (9%) de l'espace de stockage de programmes. Le maximum est de 3145728 octets.");
        console.log('Les variables globales utilisent 29824 octets (9%) de m\\u00e9moire dynamique, ce qui laisse 297856 octets pour les variables locales. Le maximum est de 327680 octets.');
    `);
    const result = await f.compile();
    assert.equal(result.status, 'success');
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.stdout) <= 64 * 1024);
    assert.equal(result.compileLog?.complete, true);
    assert.ok(result.compileLog!.retainedBytes > 300000);
    assert.doesNotMatch(result.stdout, /Blink.ino:2/);
    assert.equal(result.diagnostics.status, 'available');
    assert.equal(result.diagnostics.items[0].line, 2);
    assert.match(result.diagnostics.items[0].message, /password=<redacted>/);
    assert.doesNotMatch(JSON.stringify(result), /dummy-value/);
    assert.equal(result.memory.flash?.usedBytes, 291184);
    assert.equal(result.memory.ram?.usedBytes, 29824);
    assert.equal(result.memory.status, 'available');
    assert.equal(result.dependencies.status, 'partial');
    assert.equal(result.dependencies.libraries[0].version, '2.1.0');
    assert.match(result.dependencies.libraries[0].path ?? '', /<redacted>/);
    const signal = new AbortController().signal;
    const operationId = result.operationId;
    const warnings = await f.compileLogs.read(f.sketch, { operationId, filter: 'warnings' }, signal);
    assert.equal(warnings.output.trim(), 'Blink.ino:2:9: warning: password=<redacted>');
    let command = '';
    let offset: number | undefined;
    do {
        const page = await f.compileLogs.read(f.sketch, { operationId, filter: 'invocation', file: 'Blink.ino', offset }, signal);
        command += page.output;
        offset = page.nextOffset;
    } while (offset);
    assert.equal(command.trim(), 'avr-g++ -c -DAPI_KEY=<redacted> ' + '-Iinclude '.repeat(7500) + 'Blink.ino.cpp -o Blink.ino.cpp.o');
    assert.equal(f.calls.length, 1);
});

test('actual extension reports fresh artifacts when a clean compile recreates its output directory', async (t) => {
    const f = host(t, `
        const fs = require('node:fs'), path = require('node:path');
        const output = process.argv[process.argv.indexOf('--build-path') + 1];
        if (!path.resolve(output).startsWith(path.resolve(process.cwd()) + path.sep)) throw new Error('Fixture output escaped sketch');
        fs.rmSync(output, { recursive: true, force: true });
        fs.mkdirSync(output, { recursive: true });
        fs.writeFileSync(path.join(output, 'Blink.ino.elf'), 'new clean build');
        console.log('compiled');
    `);
    const target = inspectProject({ sketchPath: f.sketch, clean: true }, f.sketch);
    fs.mkdirSync(target.buildPath, { recursive: true });
    fs.writeFileSync(path.join(target.buildPath, 'Blink.ino.elf'), 'old output');
    const result = await f.compile(undefined, target);
    assert.equal(result.status, 'success');
    assert.equal(result.artifacts.status, 'available');
    assert.equal(result.artifacts.files[0].sizeBytes, 15);
    assert.equal(result.artifacts.files[0].path, path.join(target.buildPath, 'Blink.ino.elf'));
    assert.equal(f.marker(target).result, true);
});

test('actual extension withholds artifact files from failed and canceled processes', async (t) => {
    for (const mode of ['failed', 'canceled']) {
        const f = host(t, `
            const path = require('node:path');
            const output = process.argv[process.argv.indexOf('--build-path') + 1];
            require('node:fs').writeFileSync(path.join(output, 'Blink.ino.bin'), 'unfinished');
            console.log('compiler ready');
            ${mode === 'failed' ? 'process.exitCode = 1;' : 'setInterval(()=>{},1000);'}
        `);
        const controller = new AbortController();
        t.after(() => controller.abort());
        if (mode === 'canceled') { f.onViewText(text => { if (text.includes('compiler ready')) { controller.abort(); } }); }
        const result = await f.compile(controller.signal);
        assert.equal(result.status, mode);
        assert.equal(result.artifacts.status, 'unavailable');
        assert.deepEqual(result.artifacts.files, []);
        assert.equal(f.marker().result, false);
    }
});

test('actual extension compile preserves compiler errors and marks failure', async (t) => {
    const f = host(t, 'process.stdout.write("building\\n"); process.stderr.write("Blink.ino:4: error: simulated failure\\n"); process.exitCode=3;');
    const result = await f.compile();
    assert.equal(result.status, 'failed');
    assert.equal(result.exitCode, 3);
    assert.equal(result.error?.code, 'CLI_FAILED');
    assert.match(result.stderr, /simulated failure/);
    assert.equal(result.diagnostics.items[0].severity, 'error');
    assert.equal(result.diagnostics.items[0].line, 4);
    assert.equal(result.diagnostics.items[0].file, path.join(f.sketch, 'Blink.ino'));
    assert.deepEqual(result.artifacts.files, []);
    assert.equal(f.marker().result, false);
    assert.equal(f.statuses.at(-1)?.state, 'failure');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('actual extension compiles an explicit profile without persisting that selection', async (t) => {
    const f = host(t, 'process.stdout.write(JSON.stringify(process.argv.slice(2))+"\\n");');
    const yamlPath = path.join(f.sketch, 'sketch.yaml');
    const yaml = 'default_profile: uno\nprofiles:\n  uno:\n    fqbn: arduino:avr:uno\n  nano:\n    fqbn: arduino:avr:nano\n';
    fs.writeFileSync(yamlPath, yaml);
    const target = inspectProject({ sketchPath: f.sketch, profile: 'nano' }, f.sketch);
    const result = await f.compile(undefined, target);
    assert.equal(result.status, 'success');
    assert.deepEqual(JSON.parse(result.stdout), result.target.compileArgs.slice(1));
    assert.equal(target.resolvedProfile, 'nano');
    assert.equal(f.marker(target).result, true);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
    assert.equal(fs.readFileSync(yamlPath, 'utf8'), yaml);
    assert.equal(fs.existsSync(path.join(f.sketch, '.vscode', 'c_cpp_properties.json')), false);
});

test('actual extension compile coordinates busy state and request cancellation', { timeout: 10000 }, async (t) => {
    const f = host(t, 'process.stdout.write("compiler ready\\n"); setInterval(()=>{},1000);');
    const controller = new AbortController();
    t.after(() => controller.abort());
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    f.onViewText((text) => { if (text.includes('compiler ready')) { ready(); } });
    const pending = f.compile(controller.signal);
    await started;
    const busy = await f.compile();
    assert.equal(busy.status, 'busy');
    assert.equal(busy.error?.code, 'BUSY');
    assert.equal(busy.diagnostics.status, 'unavailable');
    assert.equal(busy.memory.status, 'unavailable');
    assert.equal(busy.dependencies.status, 'unavailable');
    assert.equal(busy.artifacts.status, 'unavailable');
    assert.equal(f.calls.length, 1);
    controller.abort();
    const canceled = await pending;
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.error?.code, 'CANCELED');
    assert.deepEqual(canceled.artifacts.files, []);
    assert.equal(f.marker().result, false);
    assert.equal(f.statuses.at(-1)?.state, 'canceled');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('actual extension compile accepts cancellation from its visible VS Code progress control', { timeout: 10000 }, async (t) => {
    const f = host(t, 'process.stdout.write("compiler ready\\n"); setInterval(()=>{},1000);');
    const controller = new AbortController();
    t.after(() => controller.abort());
    f.onViewText((text) => { if (text.includes('compiler ready')) { f.cancelUi(); } });
    const result = await f.compile(controller.signal);
    assert.equal(result.status, 'canceled');
    assert.equal(f.marker().result, false);
    assert.equal(f.compileStatusBarItem.text, 'idle');
});

test('actual extension rejects trust, dirty documents, forbidden argv and pre-abort before spawning', async (t) => {
    const f = host(t);
    f.workspace.isTrusted = false;
    assert.equal((await f.compile()).error?.code, 'WORKSPACE_UNTRUSTED');
    f.workspace.isTrusted = true;
    f.workspace.textDocuments.push({ isDirty: true, uri: { scheme: 'file', fsPath: path.join(f.sketch, 'Blink.ino') } });
    const dirty = await f.compile();
    assert.equal(dirty.error?.code, 'UNSAVED_DOCUMENTS');
    assert.match(dirty.error?.message ?? '', /Blink\.ino/);
    f.workspace.textDocuments = [];
    const target = f.target();
    target.compileArgs.splice(1, 0, '--upload');
    assert.equal((await f.compile(undefined, target)).error?.code, 'INVALID_TARGET');
    const controller = new AbortController(); controller.abort();
    assert.equal((await f.compile(controller.signal)).status, 'canceled');
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.target().buildPath), false);
    assert.equal(f.saves(), 0);
});

test('actual extension permits compilation with an unrelated unsaved document', async (t) => {
    const f = host(t);
    f.workspace.textDocuments.push({ isDirty: true, uri: { scheme: 'file', fsPath: path.join(f.sketch, 'README.md') } });
    assert.equal((await f.compile()).status, 'success');
    assert.equal(f.saves(), 0);
});

test('actual extension rechecks trust after asynchronous output setup', async (t) => {
    const f = host(t);
    f.onPrepare(() => { f.workspace.isTrusted = false; });
    const result = await f.compile();
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'WORKSPACE_UNTRUSTED');
    assert.equal(f.calls.length, 0);
    assert.equal(f.marker().result, false);
});

test('actual extension refuses to launch if a header is saved during build preparation', async t => {
    const f = host(t);
    const header = path.join(f.sketch, 'helper.h');
    fs.writeFileSync(header, '#pragma once\n');
    const target = f.target();
    f.onSourceHash(async (...args) => {
        const snapshot = await uploadArtifacts.snapshotUploadSourceHash(...args);
        fs.appendFileSync(header, '// saved while preparing the build\n');
        return snapshot;
    });

    const result = await f.compile(undefined, target, () => describeCompileInputChange(target, f.target()));

    assert.equal(result.status, 'invalid');
    assert.equal(result.error?.code, 'STALE_TARGET');
    assert.match(result.error?.message ?? '', /helper\.h changed.*compile again/i);
    assert.equal(result.exitCode, null);
    assert.equal(result.artifacts.status, 'unavailable');
    assert.deepEqual(f.calls, [], 'an obsolete compile must never launch');
    assert.equal(f.statuses.at(-1)?.state, 'failure');
    assert.match(f.statuses.at(-1)?.message ?? '', /helper\.h changed/);
    assert.equal(f.compileStatusBarItem.text, 'idle');
    assert.equal(f.cli.compileOrUploadRunning, false);
});

test('actual extension returns a stale build without showing success and preserves compiler diagnostics', async (t) => {
    const f = host(t, `
        require('node:fs').appendFileSync('helper.h', '// edited during compilation\\n');
        process.stdout.write(("x".repeat(200)+"\\n").repeat(1200));
        process.stdout.write("Linking finished\\n");
        process.stdout.write("Sketch uses 100 bytes (10%) of program storage space. Maximum is 1000 bytes.\\n");
        process.stderr.write("Blink.ino:2:3: warning: deprecated declaration\\n");
        process.stderr.write("password=dummy-value\\n");
    `);
    fs.writeFileSync(path.join(f.sketch, 'helper.h'), '#pragma once\n');
    const target = f.target();
    const message = 'Arduino CLI finished successfully, but the build could not be verified. The source file helper.h changed. Compile again before using the artifacts.';
    const result = await f.compile(undefined, target, () => {
        assert.equal(f.marker().result, false, 'the build must remain invalid until the final check passes');
        return describeCompileInputChange(target, f.target());
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.exitCode, 0);
    assert.equal(f.calls.length, 1);
    assert.equal(result.error?.code, 'STALE_INPUT');
    assert.equal(result.error?.message, message);
    assert.match(result.diagnostics.items[0]?.message ?? '', /deprecated declaration/);
    assert.equal(result.memory.status, 'unavailable');
    assert.equal(result.dependencies.status, 'unavailable');
    assert.equal(result.artifacts.status, 'unavailable');
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.stdout) <= 64 * 1024);
    assert.ok(Buffer.byteLength(result.stderr) <= 64 * 1024);
    for (const text of [f.displayed.join(''), f.channel.join('')]) {
        assert.match(text, /Linking finished/);
        assert.doesNotMatch(text, /dummy-value/);
    }
    assert.match(result.stderr, /password=<redacted>/);
    assert.equal(f.marker().result, false);
    assert.ok(f.statuses.every(status => status.state !== 'success'));
    assert.deepEqual(f.statuses.at(-1), { state: 'failure', message });
    assert.equal(f.displayed.at(-1), `${message}\n`);
    assert.equal(f.channel.at(-1), `${message}\n`);
    assert.equal(f.progress.at(-1)?.message, message);
});

test('actual extension shows final compiler errors after a long verbose log', async (t) => {
    const f = host(t, `
        process.stdout.write('Compiling library source...\\n'.repeat(10000));
        process.stderr.write('Blink.ino:2:3: error: missing declaration\\n');
        process.exitCode = 1;
    `);
    const result = await f.compile(undefined, undefined, () => {
        assert.equal(f.calls.length, 0, 'failed compiler exits must keep their own diagnostic');
        return undefined;
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'CLI_FAILED');
    assert.equal(result.truncated, true);
    assert.equal(result.exitCode, 1);
    assert.match(f.displayed.join(''), /Blink.ino:2:3: error: missing declaration/);
    assert.match(f.channel.join(''), /Blink.ino:2:3: error: missing declaration/);
    assert.match(f.displayed.at(-1) ?? '', /compilation failed/);
    assert.equal(f.statuses.at(-1)?.state, 'failure');
});

test('actual extension discovery uses fixed JSON argv and keeps stdout data separate from diagnostic warnings', async (t) => {
    const f = host(t);
    f.setDiscovery({ stdout: '{"boards":[{"fqbn":"arduino:avr:uno"}]}', stderr: 'a harmless warning' });
    const boards = await f.cli.discoverForAssistant('boards', new AbortController().signal) as { boards: unknown[]; warnings: string[] };
    assert.deepEqual(boards.boards, [{ fqbn: 'arduino:avr:uno' }]);
    assert.equal(boards.warnings.length, 1);
    assert.doesNotMatch(JSON.stringify(boards), /a harmless warning/);
    f.setDiscovery({ stdout: '{"detected_ports":[]}', stderr: '' });
    assert.deepEqual(await f.cli.discoverForAssistant('ports', new AbortController().signal), { detected_ports: [] });
    f.setDiscovery({ stdout: '{"platforms":[{"id":"arduino:avr","installed_version":"1.8.6"}]}' });
    assert.deepEqual(await f.cli.discoverForAssistant('cores', new AbortController().signal), { platforms: [{ id: 'arduino:avr', installed_version: '1.8.6' }] });
    f.setDiscovery({ stdout: '{"installed_libraries":[]}' });
    assert.deepEqual(await f.cli.discoverForAssistant('libraries', new AbortController().signal), { installed_libraries: [] });
    assert.deepEqual(f.calls.map((call) => call.args), [
        ['board', 'listall', '--json'], ['board', 'list', '--json'],
        ['core', 'list', '--json'], ['lib', 'list', '--all', '--json']
    ]);
    assert.ok(f.calls.every(call => call.options.maxOutputBytes === 512 * 1024));
    assert.equal(f.statuses.length, 0);
    assert.equal(fs.existsSync(f.target().buildPath), false);
});

test('actual extension discovery redacts failure messages and rejects invalid JSON, truncation and cancellation', async (t) => {
    const f = host(t);
    const rejected = (expected: string) => (error: unknown) => error instanceof AiBridgeError && error.code === expected && !error.message.includes('dummy-value');
    for (const kind of ['ports', 'cores', 'libraries'] as const) {
        f.workspace.isTrusted = true;
        f.setDiscovery({ exitCode: 4, stderr: 'password=dummy-value\n', canceled: false });
        await assert.rejects(f.cli.discoverForAssistant(kind, new AbortController().signal), rejected('CLI_FAILED'));
        f.setDiscovery({ exitCode: 0, stdout: '{invalid}', stderr: '' });
        await assert.rejects(f.cli.discoverForAssistant(kind, new AbortController().signal), rejected('INVALID_CLI_OUTPUT'));
        f.setDiscovery({ truncated: true });
        await assert.rejects(f.cli.discoverForAssistant(kind, new AbortController().signal), rejected('OUTPUT_LIMIT'));
        f.setDiscovery({ truncated: false, canceled: true });
        await assert.rejects(f.cli.discoverForAssistant(kind, new AbortController().signal), rejected('CANCELED'));
        const calls = f.calls.length;
        f.workspace.isTrusted = false;
        await assert.rejects(f.cli.discoverForAssistant(kind, new AbortController().signal), rejected('WORKSPACE_UNTRUSTED'));
        assert.equal(f.calls.length, calls);
    }
});

test('actual extension inventory rejects arbitrary operations and pre-canceled or unavailable requests without spawning', async (t) => {
    const f = host(t);
    await assert.rejects(f.cli.discoverForAssistant('install' as 'cores', new AbortController().signal), { code: 'INVALID_ARGUMENT' });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.cli.discoverForAssistant('cores', controller.signal), { code: 'CANCELED' });
    f.cli.arduinoCLIPath = '';
    await assert.rejects(f.cli.discoverForAssistant('libraries', new AbortController().signal), { code: 'CLI_NOT_READY' });
    assert.equal(f.calls.length, 0);
});

test('actual extension inventory rechecks cancellation and trust before returning results', async (t) => {
    const f = host(t);
    f.setDiscovery({ stdout: '{"platforms":[]}' });
    const controller = new AbortController();
    f.onDiscovery(() => controller.abort());
    await assert.rejects(f.cli.discoverForAssistant('cores', controller.signal), { code: 'CANCELED' });
    f.setDiscovery({ stdout: '{"installed_libraries":[]}' });
    f.onDiscovery(() => { f.workspace.isTrusted = false; });
    await assert.rejects(f.cli.discoverForAssistant('libraries', new AbortController().signal), { code: 'WORKSPACE_UNTRUSTED' });
    assert.equal(f.calls.length, 2);
});

test('assistant discovery queries use inspected targets and fixed JSON commands without changing Home', async (t) => {
    const f = host(t);
    const signal = new AbortController().signal;
    const fqbn = 'esp32:esp32:esp32:FlashSize=8M,CPUFreq=160';
    const cases: { query: AiDiscoveryQuery; output: unknown; args: string[] }[] = [
        {
            query: { kind: 'boardDetails', sketchPath: f.sketch, fqbn: 'esp32:esp32:esp32' },
            output: { fqbn: 'esp32:esp32:esp32', config_options: [{ option: 'CPUFreq', values: [{ value: '240', selected: true }] }] },
            args: ['board', 'details', '--fqbn', 'esp32:esp32:esp32', '--json']
        },
        {
            query: { kind: 'librarySearch', sketchPath: f.sketch, query: 'name:"Adafruit NeoPixel"' },
            output: { libraries: [{ name: 'Adafruit NeoPixel', latest: { version: '1.0.0' }, available_versions: ['1.0.0'] }], status: 'success' },
            args: ['lib', 'search', '--omit-releases-details', '--json', '--', 'name:"Adafruit NeoPixel"']
        },
        {
            query: { kind: 'examples', sketchPath: f.sketch, fqbn },
            output: { installed_libraries: [{ library: { name: 'SPI', location: 'platform', examples: ['SPI/Transfer'] } }] },
            args: ['lib', 'list', '--all', '--fqbn', fqbn, '--json']
        },
        {
            query: { kind: 'examples', sketchPath: f.sketch },
            output: { installed_libraries: [] },
            args: ['lib', 'list', '--all', '--json']
        }
    ];
    for (const { query, output, args } of cases) {
        f.setDiscovery({ stdout: JSON.stringify(output), stderr: '' });
        assert.deepEqual(await f.cli.queryForAssistant(query, signal), output);
        const call = f.calls.at(-1)!;
        assert.equal(call.executable, process.execPath);
        assert.deepEqual(call.args, args);
        assert.equal(call.options.cwd, f.sketch);
        assert.equal(call.options.signal, signal);
        assert.equal(call.options.maxOutputBytes, 2 * 1024 * 1024);
    }
    assert.equal(f.statuses.length, 0);
    assert.equal(f.displayed.length, 0);
    assert.equal(f.invalidations(), 0);
    assert.equal(f.saves(), 0);
    assert.equal(fs.existsSync(f.target().buildPath), false);
    assert.equal(fs.readFileSync(f.configurationPath, 'utf8'), f.configuration);
});

test('assistant library and platform searches treat option-like text and shell metacharacters as one query argument', async (t) => {
    const f = host(t);
    f.setDiscovery({ stdout: '{"libraries":[]}' });
    for (const query of ['--config-file=other.yaml', 'name:"LED Strip"; & echo value', 'a$(echo value)`echo value`']) {
        await f.cli.queryForAssistant({ kind: 'librarySearch', sketchPath: f.sketch, query }, new AbortController().signal);
        assert.deepEqual(f.calls.at(-1)?.args, ['lib', 'search', '--omit-releases-details', '--json', '--', query]);
        await f.cli.queryForAssistant({ kind: 'platformSearch', sketchPath: f.sketch, query }, new AbortController().signal);
        assert.deepEqual(f.calls.at(-1)?.args, ['core', 'search', '--all', '--json', '--', query]);
        assert.equal(f.calls.at(-1)?.options.maxOutputBytes, 16 * 1024 * 1024);
    }
});

test('assistant discovery queries reject invalid inputs and unavailable requests before spawning', async (t) => {
    const f = host(t);
    const invalid: unknown[] = [
        undefined, null,
        { kind: 'install', sketchPath: f.sketch },
        { kind: 'examples', sketchPath: 'relative/sketch' },
        { kind: 'examples', sketchPath: f.sketch + '\0' },
        { kind: 'boardDetails', sketchPath: f.sketch },
        { kind: 'boardDetails', sketchPath: f.sketch, fqbn: '   ' },
        { kind: 'examples', sketchPath: f.sketch, fqbn: 'arduino:avr:uno\n--config-file=other' },
        ...['', '  ', 'x'.repeat(257), 'led\0', 'led\r', 'led\n'].map(query => ({ kind: 'librarySearch', sketchPath: f.sketch, query }))
    ];
    for (const query of invalid) {
        await assert.rejects(f.cli.queryForAssistant(query as AiDiscoveryQuery, new AbortController().signal), { code: 'INVALID_ARGUMENT' });
    }
    const query: AiDiscoveryQuery = { kind: 'examples', sketchPath: f.sketch };
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.cli.queryForAssistant(query, controller.signal), { code: 'CANCELED' });
    f.workspace.isTrusted = false;
    await assert.rejects(f.cli.queryForAssistant(query, new AbortController().signal), { code: 'WORKSPACE_UNTRUSTED' });
    f.workspace.isTrusted = true;
    f.cli.compileOrUploadRunning = true;
    await assert.rejects(f.cli.queryForAssistant(query, new AbortController().signal), { code: 'BUSY' });
    f.cli.compileOrUploadRunning = false;
    f.cli.arduinoCLIPath = '';
    await assert.rejects(f.cli.queryForAssistant(query, new AbortController().signal), { code: 'CLI_NOT_READY' });
    assert.equal(f.calls.length, 0);
});

test('assistant discovery queries reject failed, oversized or malformed output and redact diagnostics', async (t) => {
    const f = host(t);
    const query: AiDiscoveryQuery = { kind: 'librarySearch', sketchPath: f.sketch, query: 'led' };
    f.setDiscovery({ exitCode: 3, stderr: 'token=dummy-secret' });
    await assert.rejects(f.cli.queryForAssistant(query, new AbortController().signal), (error: unknown) =>
        error instanceof AiBridgeError && error.code === 'CLI_FAILED' && !error.message.includes('dummy-secret'));
    f.setDiscovery({ exitCode: 0, stderr: '', stdout: 'not JSON' });
    await assert.rejects(f.cli.queryForAssistant(query, new AbortController().signal), { code: 'INVALID_CLI_OUTPUT' });
    f.setDiscovery({ truncated: true });
    await assert.rejects(f.cli.queryForAssistant(query, new AbortController().signal), { code: 'OUTPUT_LIMIT' });
    f.setDiscovery({ truncated: false, canceled: true });
    await assert.rejects(f.cli.queryForAssistant(query, new AbortController().signal), { code: 'CANCELED' });
});

test('assistant discovery queries recheck cancellation and trust after the CLI returns', async (t) => {
    const f = host(t);
    const query: AiDiscoveryQuery = { kind: 'examples', sketchPath: f.sketch, fqbn: 'arduino:avr:uno' };
    f.setDiscovery({ stdout: '{"installed_libraries":[]}' });
    const controller = new AbortController();
    f.onDiscovery(() => controller.abort());
    await assert.rejects(f.cli.queryForAssistant(query, controller.signal), { code: 'CANCELED' });
    f.onDiscovery(() => { f.workspace.isTrusted = false; });
    await assert.rejects(f.cli.queryForAssistant(query, new AbortController().signal), { code: 'WORKSPACE_UNTRUSTED' });
    assert.equal(f.calls.length, 2);
});

test('successful discovery with stderr diagnostics reports incomplete initialization without exposing details', async (t) => {
    const f = host(t);
    f.setDiscovery({ stdout: '{"status":"success","libraries":[],"warnings":["Existing warning"]}', stderr: 'Error initializing instance at private-location' });
    const result = await f.cli.queryForAssistant({ kind: 'librarySearch', sketchPath: f.sketch, query: 'sensor' }, new AbortController().signal) as {
        warnings: string[];
    };
    assert.equal(result.warnings.length, 2);
    assert.equal(result.warnings[0], 'Existing warning');
    assert.doesNotMatch(JSON.stringify(result), /private-location/);
    f.setDiscovery({ stdout: '{"status":"success","libraries":[],"warnings":"invalid"}' });
    await assert.rejects(f.cli.queryForAssistant({ kind: 'librarySearch', sketchPath: f.sketch, query: 'sensor' }, new AbortController().signal), { code: 'INVALID_CLI_OUTPUT' });
});
