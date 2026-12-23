import { ProfileEditor } from './profileEditor';
import { StringDecoder } from 'node:string_decoder';
import { AiBridgeError, AiDiscoveryQuery, AiOperationResult, AiToolHandler, InspectionInput, OperationProgress, ProjectInspection, SerialCaptureRequest, SerialMonitorStartRequest, SerialMonitorStopRequest, SerialMonitorResult, UploadRequest, UploadResult, CreateBuildProfileRequest, DuplicateBuildProfileRequest, ProfileMutationResult, SelectBuildProfileRequest, ProfileSelectionResult } from './contracts';
import { recentCompleteLines, collectSensitiveValues, redactForAssistant, redactText } from './redaction';
import { buildDependencyReport } from './dependencies';
import { buildBoardDetails, buildLibrarySearch, buildExamples } from './discovery';
import { AI_TOOL_NAMES, firmwareTestRequest, isFirmwareTestTool, SERIAL_EVENT_DEFAULT_BYTES, validateSerialCapture, validateToolCall } from './toolInputs';
import type { FirmwareTestRequest } from './contracts';
import type { FirmwareTestResult } from './firmwareTests';
import type { FirmwareAnalyzer } from './firmwareAnalysis';
import type { FirmwareTestHistory } from './firmwareTestHistory';
import { describeCompileInputChange, displayCompileInputPath, resolveActiveSketch } from './projectInspection';
import { compilePreview, type CompileLogStore } from './compileLog';
import type { BacktraceDecodeResult } from './backtrace';
import type { LibraryInstallationResult } from './libraryInstallation';
import { buildPlatformSearch } from './platformDiscovery';
import type { PlatformInstallationResult } from './platformInstallation';
import type { SerialCaptureResult } from './serialCapture';
import type { ResetSerialCaptureResult } from './resetSerialCapture';

export interface AiOperationDependencies {
    compileLogs: CompileLogStore;
    profileEditor?: ProfileEditor;
    isProfileEditBusy?(): boolean;
    profileEdited?(): void;
    firmwareAnalyzer: Pick<FirmwareAnalyzer, 'analyze'>;
    firmwareHistory: FirmwareTestHistory;
    firmwareWritesEnabled(): boolean;
    firmwareTests(target: ProjectInspection, request: FirmwareTestRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<FirmwareTestResult>;
    isTrusted(): boolean;
    activeSketchPath(): string | undefined;
    isReady(): boolean;
    inspect(input: InspectionInput, activeSketchPath: string): ProjectInspection;
    cliInfo(): { executable: string; version: string };
    hasUnsavedSketchDocuments(sketchPath: string): boolean;
    revision(): number;
    unsavedCompileInput(target: ProjectInspection): string | undefined;
    compileRevision(): { revision: number; relativePath?: string };
    compile(target: ProjectInspection, signal: AbortSignal, progress: (value: OperationProgress) => void,
        checkCurrent: () => string | undefined): Promise<AiOperationResult>;
    decode(target: ProjectInspection, log: string, signal: AbortSignal, progress: (value: OperationProgress) => void): Promise<BacktraceDecodeResult>;
    install(target: ProjectInspection, library: string, version: string, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<LibraryInstallationResult>;
    installPlatform(target: ProjectInspection, platform: string, version: string, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<PlatformInstallationResult>;
    capture(target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialCaptureResult>;
    resetCapture(target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ResetSerialCaptureResult>;
    captureCompleted?(original: SerialCaptureResult | ResetSerialCaptureResult, final: SerialCaptureResult | ResetSerialCaptureResult): void;
    startMonitor(target: ProjectInspection, request: SerialMonitorStartRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialMonitorResult>;
    stopMonitor(target: ProjectInspection, request: SerialMonitorStopRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialMonitorResult>;
    createProfile(target: ProjectInspection, request: CreateBuildProfileRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileMutationResult>;
    duplicateProfile(target: ProjectInspection, request: DuplicateBuildProfileRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileMutationResult>;
    selectProfile(target: ProjectInspection, request: SelectBuildProfileRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileSelectionResult>;
    upload(target: ProjectInspection, request: UploadRequest, signal: AbortSignal,
        progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<UploadResult>;
    discover(kind: 'boards' | 'ports' | 'cores' | 'libraries', signal: AbortSignal): Promise<unknown>;
    query(query: AiDiscoveryQuery, signal: AbortSignal): Promise<unknown>;
}

/** Let clients track long quiet waits without forwarding any device content. */
async function withSerialProgress<T>(signal: AbortSignal, progress: (value: OperationProgress) => void, operation: () => Promise<T>): Promise<T> {
    const started = Date.now();
    const timer = setInterval(() => {
        if (signal.aborted) { return; }
        try { progress({ message: 'Serial operation in progress (' + Math.floor((Date.now() - started) / 1000) + ' seconds elapsed).' }); }
        catch { /* A progress observer cannot affect hardware operations. */ }
    }, 15000);
    try { return await operation(); } finally { clearInterval(timer); }
}

/** Authorization is enforced here, independently of any client's tool annotations. */
export function createAiOperationHandler(dependencies: AiOperationDependencies): AiToolHandler {
    const profileEditor = dependencies.profileEditor ?? new ProfileEditor();
    let compilePending = false;
    let discoveryPending = false;
    return async (name, arguments_, signal, progress) => {
        const assertAvailable = () => {
            if (!AI_TOOL_NAMES.includes(name)) {
                throw new AiBridgeError('TOOL_NOT_ALLOWED', 'This operation is not available through the AI bridge.');
            }
            if (!dependencies.isTrusted()) {
                throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace in VS Code before using the AI bridge.');
            }
            if (signal.aborted) {
                throw new AiBridgeError('CANCELED', 'The request was canceled.');
            }
        };
        assertAvailable();
        const { input } = validateToolCall(name, arguments_);
        const activePath = dependencies.activeSketchPath();
        if (!activePath) {
            throw new AiBridgeError('NO_ACTIVE_SKETCH', 'Open and select a sketch folder in this VS Code window.');
        }
        if (name === 'get_compile_log') {
            const sketchPath = resolveActiveSketch(input.sketchPath, activePath);
            const page = await dependencies.compileLogs.read(sketchPath, {
                operationId: input.operationId!, filter: input.filter!, file: input.file, limit: input.limit, offset: input.offset,
            }, signal);
            assertAvailable();
            if (dependencies.activeSketchPath() !== activePath) {
                throw new AiBridgeError('STALE_TARGET', 'The active sketch changed while reading the compiler log.');
            }
            return page;
        }
        const inspectionInput: InspectionInput = { sketchPath: input.sketchPath,
            ...(name === 'duplicate_build_profile' ? { profile: input.sourceProfile! } :
                input.profile !== undefined ? { profile: input.profile } : {}),
            ...(input.clean !== undefined ? { clean: input.clean } : {}) };
        const target = dependencies.inspect(inspectionInput, activePath);
        const sensitiveValues = collectSensitiveValues(target.compileArgs);
        if (name === 'get_project_context') {
            return redactForAssistant({ ...target, cli: dependencies.cliInfo(), ready: dependencies.isReady(),
                firmwareTestsEnabled: dependencies.firmwareWritesEnabled() }, sensitiveValues);
        }
        if (!['stop_serial_monitor', 'duplicate_build_profile', 'select_build_profile'].includes(name) && !dependencies.isReady()) {
            throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is not ready. Resolve its setup in Arduino Home and reconnect.');
        }
        if (name === 'preview_build_profile_changes' || name === 'update_build_profile') {
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            if (!target.profilePath || target.resolvedProfile !== input.profile) {
                throw new AiBridgeError('PROFILE_NOT_FOUND', 'Choose an existing named profile in the active sketch.yaml.');
            }
            if (!target.canCompile) {
                throw new AiBridgeError('INVALID_TARGET', 'Resolve the profile configuration issues before editing this profile.');
            }
            discoveryPending = true;
            try {
                const revision = dependencies.revision();
                const toolchain = JSON.stringify(dependencies.cliInfo());
                const assertCurrent = () => {
                    assertAvailable();
                    if (dependencies.isProfileEditBusy?.()) {
                        throw new AiBridgeError('BUSY', 'Wait for the current Arduino operation before editing profiles.');
                    }
                    if (dependencies.hasUnsavedSketchDocuments(target.sketchPath)) {
                        throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Save the sketch and its configuration before editing profiles.');
                    }
                    if (!dependencies.isReady() || dependencies.activeSketchPath() !== activePath ||
                        dependencies.revision() !== revision || JSON.stringify(dependencies.cliInfo()) !== toolchain ||
                        dependencies.inspect(inspectionInput, activePath).fingerprint !== target.fingerprint) {
                        throw new AiBridgeError('STALE_INPUT', 'The sketch, profile or toolchain changed while checking this edit. Preview the changes again.');
                    }
                };
                progress({ message: name === 'update_build_profile' ? 'Rechecking the preview before saving...' : 'Checking proposed profile changes...' });
                const result = await profileEditor.edit(input, { target, toolchain, signal, assertCurrent, query: dependencies.query });
                if (result.applied) {
                    try { dependencies.profileEdited?.(); }
                    catch { result.notes.push('The profile was saved. Reopen Arduino Home to refresh the displayed settings.'); }
                }
                const redacted = redactForAssistant(result, sensitiveValues) as typeof result;
                return { ...redacted, status: result.status, ...('previewId' in result ? { previewId: result.previewId } : {}) };
            } finally { discoveryPending = false; }
        }
        if (name === 'select_build_profile') {
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            if (target.resolvedProfile !== input.profile) {
                throw new AiBridgeError('PROFILE_NOT_FOUND', 'The requested named profile is unavailable. Enable build profiles in Arduino Home if sketch.yaml is disabled.');
            }
            if (!target.canCompile) {
                throw new AiBridgeError('INVALID_TARGET', 'Resolve the requested profile configuration issues before selecting it.');
            }
            discoveryPending = true;
            try {
                const revision = dependencies.revision();
                const assertCurrent = () => {
                    assertAvailable();
                    if (dependencies.hasUnsavedSketchDocuments(target.sketchPath)) {
                        throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Save sketch documents and configuration before selecting a profile.');
                    }
                    let current: ProjectInspection | undefined;
                    if (dependencies.activeSketchPath() === activePath) {
                        try { current = dependencies.inspect(inspectionInput, activePath); } catch { /* Removed or invalid configuration is stale. */ }
                    }
                    if (!current || current.fingerprint !== target.fingerprint || dependencies.revision() !== revision) {
                        throw new AiBridgeError('STALE_INPUT', 'Sketch or configuration changed before the profile was selected. Request fresh context before another operation.');
                    }
                };
                assertCurrent();
                const result = await dependencies.selectProfile(target, { profile: input.profile! }, signal, progress, assertCurrent);
                // Committing the selection intentionally changes configuration and revision.
                // The backend guards immediately before saving; preserve its committed result.
                return redactForAssistant(result, sensitiveValues);
            } finally { discoveryPending = false; }
        }
        if (name === 'create_build_profile' || name === 'duplicate_build_profile') {
            const creating = name === 'create_build_profile';
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            if (creating && !target.canCompile) {
                throw new AiBridgeError('INVALID_TARGET', 'Select a valid board or profile and resolve its context issues before creating a build profile.');
            }
            if (!creating && target.resolvedProfile !== input.sourceProfile) {
                throw new AiBridgeError('PROFILE_NOT_FOUND', 'The source profile does not exist as a profile map in sketch.yaml.');
            }
            discoveryPending = true;
            try {
                const revision = dependencies.revision();
                const toolchain = creating ? JSON.stringify(dependencies.cliInfo()) : undefined;
                const assertCurrent = () => {
                    assertAvailable();
                    if (dependencies.hasUnsavedSketchDocuments(target.sketchPath)) {
                        throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Save sketch documents and configuration before creating or duplicating a profile.');
                    }
                    if (creating && !dependencies.isReady()) {
                        throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is no longer ready to create a build profile.');
                    }
                    let current: ProjectInspection | undefined;
                    if (dependencies.activeSketchPath() === activePath) {
                        try { current = dependencies.inspect(inspectionInput, activePath); } catch { /* Removed or invalid configuration is stale. */ }
                    }
                    if (!current || current.fingerprint !== target.fingerprint || dependencies.revision() !== revision ||
                        (creating && JSON.stringify(dependencies.cliInfo()) !== toolchain)) {
                        throw new AiBridgeError('STALE_INPUT', 'Sketch or configuration changed before the profile was saved. Request fresh context before another operation.');
                    }
                };
                assertCurrent();
                const result = creating
                    ? await dependencies.createProfile(target, { name: input.name! }, signal, progress, assertCurrent)
                    : await dependencies.duplicateProfile(target, { name: input.name!, sourceProfile: input.sourceProfile! }, signal, progress, assertCurrent);
                // The backend checks the guard immediately before its commit. Writing
                // sketch.yaml intentionally changes the inspection fingerprint/revision;
                // do not misreport that committed mutation as stale or rolled back.
                return redactForAssistant(result, sensitiveValues);
            } finally { discoveryPending = false; }
        }
        if (name === 'start_serial_monitor' || name === 'stop_serial_monitor') {
            const starting = name === 'start_serial_monitor';
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            discoveryPending = true;
            try {
                const toolchain = JSON.stringify(dependencies.cliInfo());
                const assertCurrent = () => {
                    assertAvailable();
                    if (starting && !dependencies.isReady()) {
                        throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is no longer ready. Resolve its setup before controlling Serial Monitor.');
                    }
                    if (dependencies.activeSketchPath() !== activePath || (starting && JSON.stringify(dependencies.cliInfo()) !== toolchain)) {
                        throw new AiBridgeError('STALE_INPUT', 'The active sketch or toolchain changed during Serial Monitor control. Request fresh context before another operation.');
                    }
                };
                assertCurrent();
                const result = name === 'start_serial_monitor'
                    ? await dependencies.startMonitor(target, { port: input.port!, baudRate: input.baudRate! }, signal, progress, assertCurrent)
                    : await dependencies.stopMonitor(target, { port: input.port! }, signal, progress, assertCurrent);
                if (result.status === 'success') {
                    try { assertCurrent(); } catch (error) {
                        const issue = error instanceof AiBridgeError ? error : new AiBridgeError('STALE_INPUT', 'Serial Monitor context changed at completion.');
                        result.status = issue.code === 'CANCELED' ? 'canceled' : 'failed';
                        result.error = { code: issue.code, message: issue.message };
                        result.notes.push('The reported monitor state was observed before the context changed. It may still be active; cancellation does not establish that monitoring stopped.');
                    }
                }
                return redactForAssistant(result, sensitiveValues);
            } finally { discoveryPending = false; }
        }
        if (isFirmwareTestTool(name)) {
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            const request = firmwareTestRequest(name, input);
            let inspectedRevision = dependencies.revision();
            const toolchain = JSON.stringify(dependencies.cliInfo());
            const assertCurrent = () => {
                assertAvailable();
                if (request.tests.length && !dependencies.firmwareWritesEnabled()) {
                    throw new AiBridgeError('FIRMWARE_TESTS_DISABLED', 'To send test requests, enable Allow Firmware Tests in Arduino Maker Workshop user settings.');
                }
                if (!dependencies.isReady() || dependencies.activeSketchPath() !== activePath || JSON.stringify(dependencies.cliInfo()) !== toolchain) {
                    throw new AiBridgeError('STALE_INPUT', 'The sketch or Arduino CLI changed during firmware testing.');
                }
                if (inspectedRevision !== dependencies.revision()) {
                    inspectedRevision = dependencies.revision();
                    const current = dependencies.inspect(inspectionInput, activePath);
                    if (current.fqbn !== target.fqbn || current.resolvedProfile !== target.resolvedProfile) {
                        throw new AiBridgeError('STALE_INPUT', 'The board or profile changed during firmware testing.');
                    }
                }
            };
            discoveryPending = true;
            try {
                assertCurrent();
                const run = await withSerialProgress(signal, progress, () =>
                    dependencies.firmwareTests(target, request, signal, progress, assertCurrent));
                if (run.complete) { assertCurrent(); }
                const redacted = redactForAssistant(run, sensitiveValues) as FirmwareTestResult;
                redacted.status = run.status;
                redacted.results.forEach((test, index) => { test.status = run.results[index].status; });
                const comparison = dependencies.firmwareHistory.compare(target, request, redacted);
                return comparison ? { ...redacted, comparison: redactForAssistant(comparison, sensitiveValues) } : redacted;
            } finally { discoveryPending = false; }
        }
        if (name === 'capture_serial_output' || name === 'reset_and_capture_serial') {
            const resetting = name === 'reset_and_capture_serial';
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            if (resetting && !target.fqbn?.startsWith('esp32:esp32:')) {
                throw new AiBridgeError('UNSUPPORTED_RESET_TARGET', 'Select the ESP32 board for the requested native USB Serial/JTAG port before resetting and capturing.');
            }
            discoveryPending = true;
            try {
                const toolchain = JSON.stringify(dependencies.cliInfo());
                const resetFqbn = target.fqbn;
                let inspectedRevision = dependencies.revision();
                // Ordinary capture reads the running device independently of source
                // edits or board selections. Reset also pins the selected board.
                const assertCurrent = () => {
                    assertAvailable();
                    if (!dependencies.isReady()) {
                        throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is no longer ready. Resolve its setup before capturing serial output.');
                    }
                    if (dependencies.activeSketchPath() !== activePath || JSON.stringify(dependencies.cliInfo()) !== toolchain) {
                        throw new AiBridgeError('STALE_INPUT', 'The active sketch or toolchain changed during serial capture. Request fresh context before capturing again.');
                    }
                    if (resetting && dependencies.revision() !== inspectedRevision) {
                        const revision = dependencies.revision();
                        let current: ProjectInspection | undefined;
                        try { current = dependencies.inspect(inspectionInput, activePath); } catch { /* A changed or removed selection is stale. */ }
                        if (!current || current.fqbn !== resetFqbn) {
                            throw new AiBridgeError('STALE_INPUT', 'The selected board changed during reset and capture. Request fresh context before another operation.');
                        }
                        inspectedRevision = revision;
                    }
                };
                const request = validateSerialCapture(input.port, input.baudRate, input.timeoutMs ?? input.durationMs,
                    input.maxOutputBytes ?? SERIAL_EVENT_DEFAULT_BYTES, input.until);
                progress({ message: 'Checking the selected serial port...' });
                assertCurrent();
                const result = await withSerialProgress<SerialCaptureResult | ResetSerialCaptureResult>(signal, progress, () => resetting
                    ? dependencies.resetCapture(target, request, signal, progress, assertCurrent)
                    : dependencies.capture(target, request, signal, progress, assertCurrent));
                // Keep observations already received from the device if the context
                // changes at the completion boundary; they are still useful partial logs.
                if (result.status === 'success') {
                    try { assertCurrent(); } catch (error) {
                        const issue = error instanceof AiBridgeError ? error : new AiBridgeError('STALE_INPUT', 'The capture context changed. Request fresh context before capturing again.');
                        result.status = issue.code === 'CANCELED' ? 'canceled' : 'failed';
                        result.stopReason = issue.code === 'CANCELED' ? 'canceled' : 'context_changed';
                        delete result.matchedEvent;
                        result.error = { code: issue.code, message: issue.message };
                        if ('startupOutputMayBeIncomplete' in result) { result.startupOutputMayBeIncomplete = true; }
                        result.notes.push('Captured output is retained from the explicitly requested port; it does not establish which sketch or firmware is running.');
                    }
                }
                const redacted = redactForAssistant(result, sensitiveValues) as SerialCaptureResult | ResetSerialCaptureResult;
                redacted.status = result.status;
                redacted.stopReason = result.stopReason;
                const outputBytes = Buffer.from(redacted.output, 'utf8');
                if (outputBytes.length > request.maxOutputBytes) {
                    redacted.output = request.until
                        ? recentCompleteLines(outputBytes, request.maxOutputBytes)
                        : new StringDecoder('utf8').write(outputBytes.subarray(0, request.maxOutputBytes));
                    redacted.truncated = true;
                    if ('startupOutputMayBeIncomplete' in redacted) { redacted.startupOutputMayBeIncomplete = true; }
                }
                const diagnosticBytes = Buffer.from(redacted.stderr, 'utf8');
                if (diagnosticBytes.length > 8 * 1024) {
                    redacted.stderr = new StringDecoder('utf8').write(diagnosticBytes.subarray(0, 8 * 1024));
                    redacted.stderrTruncated = true;
                }
                redacted.returnedBytes = Buffer.byteLength(redacted.output, 'utf8');
                try { dependencies.captureCompleted?.(result, redacted); } catch { /* A display observer cannot change the capture outcome. */ }
                return redacted;
            } finally { discoveryPending = false; }
        }
        if (name === 'upload_sketch') {
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            if (!target.canCompile || !target.fqbn) {
                throw new AiBridgeError('INVALID_TARGET', 'Resolve project context issues and select a valid board or profile before uploading.');
            }
            discoveryPending = true;
            try {
                const revision = dependencies.revision();
                const toolchain = JSON.stringify(dependencies.cliInfo());
                const assertCurrent = () => {
                    assertAvailable();
                    if (!dependencies.isReady()) {
                        throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is no longer ready. Resolve its setup before uploading.');
                    }
                    if (dependencies.hasUnsavedSketchDocuments(target.sketchPath)) {
                        throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Save the sketch documents and compile the current target before uploading.');
                    }
                    const currentPath = dependencies.activeSketchPath();
                    let current: ProjectInspection | undefined;
                    try { current = currentPath ? dependencies.inspect(inspectionInput, currentPath) : undefined; } catch { /* Changed or removed inputs are stale. */ }
                    if (currentPath !== activePath || !current || current.fingerprint !== target.fingerprint ||
                        dependencies.revision() !== revision || JSON.stringify(dependencies.cliInfo()) !== toolchain) {
                        throw new AiBridgeError('STALE_INPUT', 'The sketch, profile or toolchain changed during upload. Request fresh context before another operation.');
                    }
                };
                progress({ message: 'Checking the matching build and selected upload port...' });
                assertCurrent();
                const result = await dependencies.upload(target, { port: input.port! }, signal, progress, assertCurrent);
                // Upload is not transactional. Retain the device operation's evidence
                // even if source, targeting, or cancellation changes at completion.
                if (result.status === 'success') {
                    try { assertCurrent(); } catch (error) {
                        const issue = error instanceof AiBridgeError ? error : new AiBridgeError('STALE_INPUT', 'The upload context changed. Request fresh context before another operation.');
                        result.status = issue.code === 'CANCELED' ? 'canceled' : 'failed';
                        result.error = { code: issue.code, message: issue.message };
                        result.notes.push('The board may already have been programmed. Completed writes are not rolled back and this operation is never automatically retried.');
                    }
                }
                const redacted = redactForAssistant(result, sensitiveValues) as UploadResult;
                // Final credential filtering can expand already bounded process logs.
                // Retain a valid UTF-8 tail within the same per-stream budget.
                for (const field of ['stdout', 'stderr'] as const) {
                    const bytes = Buffer.from(redacted[field], 'utf8');
                    if (bytes.length > 64 * 1024) {
                        let start = bytes.length - 64 * 1024;
                        while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) { start++; }
                        redacted[field] = bytes.subarray(start).toString('utf8');
                        redacted.truncated = true;
                    }
                }
                return redacted;
            } finally { discoveryPending = false; }
        }
        if (name === 'install_library' || name === 'install_platform') {
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            discoveryPending = true;
            try {
                const packageType = name === 'install_library' ? 'library' : 'board platform';
                const revision = dependencies.revision();
                const toolchain = JSON.stringify(dependencies.cliInfo());
                const assertCurrent = () => {
                    assertAvailable();
                    if (!dependencies.isReady()) {
                        throw new AiBridgeError('CLI_NOT_READY', `Arduino CLI is no longer ready. Resolve its setup before installing a ${packageType}.`);
                    }
                    if (dependencies.hasUnsavedSketchDocuments(target.sketchPath)) {
                        throw new AiBridgeError('UNSAVED_DOCUMENTS', `Save the sketch documents before installing a ${packageType}.`);
                    }
                    const currentPath = dependencies.activeSketchPath();
                    let current: ProjectInspection | undefined;
                    try { current = currentPath ? dependencies.inspect(inspectionInput, currentPath) : undefined; } catch { /* Changed or removed inputs are stale. */ }
                    if (currentPath !== activePath || !current || current.fingerprint !== target.fingerprint ||
                        dependencies.revision() !== revision || JSON.stringify(dependencies.cliInfo()) !== toolchain) {
                        throw new AiBridgeError('STALE_INPUT', `The sketch, profile or toolchain changed during ${packageType} installation. Request fresh context before another operation.`);
                    }
                };
                progress({ message: `Checking the requested ${packageType} and installation scope...` });
                assertCurrent();
                const result = name === 'install_library'
                    ? await dependencies.install(target, input.library!, input.version!, signal, progress, assertCurrent)
                    : await dependencies.installPlatform(target, input.platform!, input.version!, signal, progress, assertCurrent);
                // Installation is not transactional. Preserve any observed changes even
                // if context changes immediately after the service returns its result.
                if (result.status === 'success') {
                    try { assertCurrent(); } catch (error) {
                        const issue = error instanceof AiBridgeError ? error : new AiBridgeError('STALE_INPUT', 'The installation context changed. Request fresh context before another operation.');
                        result.status = issue.code === 'CANCELED' ? 'canceled' : 'failed';
                        result.error = { code: issue.code, message: issue.message };
                        result.notes.push('The reported installation state is retained; completed changes have not been rolled back.');
                    }
                }
                return redactForAssistant(result, sensitiveValues);
            } finally { discoveryPending = false; }
        }
        if (name === 'decode_esp32_backtrace' || name === 'analyze_firmware') {
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant operation is pending or running in this window.');
            }
            if (!target.canCompile) {
                throw new AiBridgeError('INVALID_TARGET', 'Resolve the sketch board/profile and configuration issues before inspecting the firmware.');
            }
            discoveryPending = true;
            try {
                const revision = dependencies.revision();
                const toolchain = JSON.stringify(dependencies.cliInfo());
                const assertCurrent = () => {
                    assertAvailable();
                    if (dependencies.hasUnsavedSketchDocuments(target.sketchPath)) {
                        throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Save the sketch documents and use the matching build before inspecting the firmware.');
                    }
                    const currentPath = dependencies.activeSketchPath();
                    let current: ProjectInspection | undefined;
                    try { current = currentPath ? dependencies.inspect(inspectionInput, currentPath) : undefined; } catch { /* Changed or removed inputs are stale. */ }
                    if (!current || current.fingerprint !== target.fingerprint || dependencies.revision() !== revision ||
                        JSON.stringify(dependencies.cliInfo()) !== toolchain) {
                        throw new AiBridgeError('STALE_INPUT', 'The sketch or toolchain changed during firmware inspection. Request the matching build again.');
                    }
                };
                progress({ message: 'Checking the matching ESP32 build...' });
                assertCurrent();
                const result = name === 'analyze_firmware'
                    ? await dependencies.firmwareAnalyzer.analyze({ target, signal, sensitiveValues, assertCurrent,
                        limit: input.limit ?? 20, symbols: input.symbols ?? [] })
                    : await dependencies.decode(target, input.log!, signal, progress);
                assertCurrent();
                return redactForAssistant(result, sensitiveValues);
            } finally { discoveryPending = false; }
        }
        if (name !== 'compile_sketch') {
            if (compilePending || discoveryPending) {
                throw new AiBridgeError('BUSY', 'Another assistant CLI operation is pending or running in this window.');
            }
            discoveryPending = true;
            try {
                let discovered: unknown;
                if (name === 'list_dependencies') {
                    // Inventory initialization must finish before the next query starts.
                    const cores = await dependencies.discover('cores', signal);
                    assertAvailable();
                    const libraries = await dependencies.discover('libraries', signal);
                    assertAvailable();
                    discovered = buildDependencyReport(target, cores, libraries);
                } else if (name === 'list_boards' || name === 'list_ports') {
                    discovered = await dependencies.discover(name === 'list_boards' ? 'boards' : 'ports', signal);
                } else {
                    const source = input.source ?? 'all';
                    const needsBoard = name === 'get_board_details' || (name === 'list_examples' && source !== 'libraries');
                    if (needsBoard && (!target.fqbn || target.issues.some(issue => [
                        'FQBN_REQUIRED', 'INVALID_FQBN', 'PROFILE_REQUIRED', 'PROFILE_NOT_FOUND', 'INVALID_PROFILE',
                        'INVALID_PROFILES', 'INVALID_CONFIGURATION', 'INVALID_YAML', 'INVALID_METADATA', 'METADATA_UNREADABLE',
                    ].includes(issue.code)))) {
                        throw new AiBridgeError('INVALID_TARGET', 'Select a valid board or profile before requesting board details or board examples.');
                    }
                    const query: AiDiscoveryQuery = name === 'get_board_details'
                        ? { kind: 'boardDetails', sketchPath: target.sketchPath, fqbn: target.fqbn!.split(':').slice(0, 3).join(':') }
                        : name === 'search_libraries'
                            ? { kind: 'librarySearch', sketchPath: target.sketchPath, query: input.query! }
                            : name === 'search_platforms'
                                ? { kind: 'platformSearch', sketchPath: target.sketchPath, query: input.query! }
                                : { kind: 'examples', sketchPath: target.sketchPath, ...(needsBoard ? { fqbn: target.fqbn } : {}) };
                    const raw = await dependencies.query(query, signal);
                    assertAvailable();
                    const currentPath = dependencies.activeSketchPath();
                    if (currentPath !== activePath) {
                        throw new AiBridgeError('STALE_TARGET', 'The active sketch changed during discovery. Request fresh context and retry.');
                    }
                    const current = dependencies.inspect(inspectionInput, currentPath);
                    if (current.fqbn !== target.fqbn || current.resolvedProfile !== target.resolvedProfile || current.sketchPath !== target.sketchPath) {
                        throw new AiBridgeError('STALE_TARGET', 'The board or profile changed during discovery. Request fresh context and retry.');
                    }
                    discovered = name === 'get_board_details' ? buildBoardDetails(target, raw)
                        : name === 'search_libraries' ? buildLibrarySearch(target, input.query!, input.limit ?? 20, raw)
                            : name === 'search_platforms' ? buildPlatformSearch(target, input.query!, input.limit ?? 20, raw)
                                : buildExamples(target, { source, library: input.library, limit: input.limit ?? 50 }, raw);
                }
                assertAvailable();
                return redactForAssistant(discovered, sensitiveValues);
            } finally { discoveryPending = false; }
        }
        if (!target.canCompile) {
            throw new AiBridgeError('INVALID_TARGET', 'Resolve project context issues and select a valid board or profile before compiling.');
        }
        if (compilePending || discoveryPending) {
            throw new AiBridgeError('BUSY', 'Another assistant CLI operation is pending or running in this window.');
        }
        compilePending = true;
        try {
            const initialRevision = dependencies.compileRevision().revision;
            const initialToolchain = JSON.stringify(dependencies.cliInfo());
            const unsaved = dependencies.unsavedCompileInput(target);
            if (unsaved) {
                throw new AiBridgeError('UNSAVED_DOCUMENTS', redactText(`Save ${unsaved} in VS Code before compiling.`, sensitiveValues));
            }
            const inputChange = (): string | undefined => {
                if (signal.aborted) { return 'The compile request was canceled.'; }
                if (!dependencies.isTrusted()) { return 'Workspace trust changed.'; }
                const currentPath = dependencies.activeSketchPath();
                if (currentPath !== activePath) { return 'The active sketch changed.'; }
                if (JSON.stringify(dependencies.cliInfo()) !== initialToolchain) { return 'The Arduino CLI executable or version changed.'; }
                const dirty = dependencies.unsavedCompileInput(target);
                if (dirty) { return `${dirty} has unsaved changes in VS Code.`; }
                let current: ProjectInspection;
                try {
                    current = dependencies.inspect(inspectionInput, currentPath);
                } catch {
                    return 'The sketch inputs could no longer be inspected.';
                }
                const change = describeCompileInputChange(target, current);
                if (change) { return change; }
                const revision = dependencies.compileRevision();
                if (revision.revision !== initialRevision) {
                    return revision.relativePath
                        ? `VS Code reported an input change for ${displayCompileInputPath(revision.relativePath)}.`
                        : 'VS Code reported an input change.';
                }
            };
            progress({ message: 'Preparing compilation...' });
            assertAvailable();
            const before = inputChange();
            if (before) {
                throw new AiBridgeError('STALE_TARGET', redactText(`${before} Request fresh context and compile again.`, sensitiveValues));
            }
            const result = await dependencies.compile(target, signal, progress, inputChange);
            // Redaction can expand short secrets. Bound the final preview and keep
            // generated identifiers and status enums intact for the next tool call.
            const redacted = redactForAssistant(result, sensitiveValues) as AiOperationResult;
            for (const key of ['diagnostics', 'memory', 'dependencies', 'artifacts'] as const) {
                redacted[key].status = result[key].status;
            }
            redacted.diagnostics.items.forEach((item, index) => { item.severity = result.diagnostics.items[index].severity; });
            return { ...redacted, ...compilePreview(redacted), operationId: result.operationId, status: result.status };
        } finally {
            compilePending = false;
        }
    };
}
