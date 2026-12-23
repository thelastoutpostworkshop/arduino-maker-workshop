import type { CompileArtifactReport } from './compileArtifacts';
import type { CompileDiagnostics, CompileMemory } from './compileOutput';
import type { CompileDependenciesReport } from './compileDependencies';

/** Shared, transport-independent contracts for the local assistant bridge. */
export interface AiIssue {
    code: string;
    message: string;
}

export interface DeclaredPlatformDependency {
    id: string;
    version?: string;
    indexUrl?: string;
}

export type DeclaredLibraryDependency = {
    kind: 'index';
    name: string;
    version?: string;
    transitive?: boolean;
} | {
    kind: 'local';
    directory: string;
};

export interface DeclaredDependencies {
    platforms: DeclaredPlatformDependency[];
    libraries: DeclaredLibraryDependency[];
    issues: AiIssue[];
}

export interface ProjectProfileSummary {
    name: string;
    fqbn?: string;
    isDefault: boolean;
    isActive: boolean;
    isResolved: boolean;
    dependencies: DeclaredDependencies;
    issues: AiIssue[];
}

export interface ProjectInspection {
    schemaVersion: 1;
    sketchPath: string;
    sketchName: string;
    configurationPath: string;
    profilePath?: string;
    /** Named default declared in sketch.yaml. */
    defaultProfile?: string;
    /** Saved Arduino Home selection, with the default selector expanded. */
    activeProfile?: string;
    /** Target of this request, including an explicit profile override. */
    resolvedProfile?: string;
    availableProfiles: ProjectProfileSummary[];
    availableProfilesTruncated?: boolean;
    declaredDependencies: DeclaredDependencies;
    fqbn?: string;
    port?: string;
    protocol?: string;
    programmer?: string;
    buildPath: string;
    buildProperties: string[];
    removeLocalPaths?: boolean;
    compileArgs: string[];
    fingerprint: string;
    buildFingerprint: string;
    canCompile: boolean;
    issues: AiIssue[];
}

export interface InspectionInput {
    sketchPath: string;
    profile?: string;
    clean?: boolean;
}

export type ExampleSource = 'board' | 'libraries' | 'all';

export interface SerialCaptureRequest {
    port: string;
    baudRate: number;
    durationMs: number;
    maxOutputBytes: number;
    until?: string[];
}

export interface FirmwareTestCase {
    name: string;
    params?: Record<string, string | boolean | number>;
}

export interface FirmwareTestRequest {
    port: string;
    baudRate: number;
    timeoutMs: number;
    firmware?: string;
    build?: string;
    tests: FirmwareTestCase[];
}

export interface UploadRequest {
    port: string;
}

export interface CreateBuildProfileRequest {
    name: string;
}

export interface DuplicateBuildProfileRequest {
    name: string;
    sourceProfile: string;
}

export interface ProfileMutationResult {
    schemaVersion: 1;
    action: 'create' | 'duplicate';
    status: 'success' | 'failed' | 'canceled';
    profileName: string;
    profilePath: string;
    sourceProfile?: string;
    fqbn?: string;
    dependencies: DeclaredDependencies;
    compiled: boolean;
    durationMs: number;
    compilation?: {
        status: OperationStatus;
        exitCode: number | null;
        stdout: string;
        stderr: string;
        truncated: boolean;
        durationMs: number;
    };
    error?: AiIssue;
    notes: string[];
}

export interface ProfileEdits {
    boardOptions?: Record<string, string | null>;
    defines?: Record<string, string | null>;
    buildProperties?: Record<string, string | null>;
    libraries?: Record<string, string>;
    platforms?: Record<string, string>;
    makeDefault?: boolean;
    removeLocalPaths?: boolean;
}

export interface SelectBuildProfileRequest {
    profile: string;
}

export interface ProfileSelectionResult {
    schemaVersion: 1;
    action: 'select';
    status: 'success' | 'failed' | 'canceled';
    profileName: string;
    previousProfile?: string;
    profilePath: string;
    configurationPath: string;
    fqbn?: string;
    changed: boolean;
    durationMs: number;
    error?: AiIssue;
    notes: string[];
}

export interface SerialMonitorStartRequest {
    port: string;
    baudRate: number;
}

export interface SerialMonitorStopRequest {
    port: string;
}

export interface SerialMonitorResult {
    schemaVersion: 1;
    action: 'start' | 'stop';
    status: 'success' | 'failed' | 'canceled';
    port: string;
    baudRate?: number;
    monitorState: 'running' | 'stopped' | 'not_running' | 'unknown';
    pending: boolean;
    startedAt: string;
    completedAt: string;
    durationMs: number;
    error?: AiIssue;
    notes: string[];
}

export interface UploadResult {
    schemaVersion: 1;
    operationId: string;
    status: OperationStatus;
    target: {
        sketchPath: string;
        profile?: string;
        fqbn: string;
        port: string;
        protocol: 'serial';
        buildPath: string;
    };
    build: null | {
        id: string;
        compiledAt: string;
        artifacts: { name: string; size: number; sha256: string }[];
    };
    exitCode: number | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    durationMs: number;
    cliVersion: string | null;
    error?: AiIssue;
    notes: string[];
}

export const COMPILE_LOG_FILTERS = ['errors', 'warnings', 'diagnostics', 'tail', 'invocation'] as const;
export const MAX_COMPILE_LOG_BYTES = 64 * 1024 * 1024;

export interface CompileLogRequest {
    operationId: string;
    filter: typeof COMPILE_LOG_FILTERS[number];
    file?: string;
    limit?: number;
    offset?: number;
}

export interface CompileLogSummary {
    complete: boolean;
    retainedBytes: number;
    notes: string[];
}

export interface AiToolInput extends InspectionInput, Partial<CompileLogRequest>, ProfileEdits {
    previewId?: string;
    name?: string;
    sourceProfile?: string;
    query?: string;
    source?: ExampleSource;
    library?: string;
    platform?: string;
    version?: string;
    log?: string;
    port?: string;
    baudRate?: number;
    durationMs?: number;
    maxOutputBytes?: number;
    until?: string | string[];
    timeoutMs?: number;
    firmware?: string;
    build?: string;
    tests?: FirmwareTestCase[];
    params?: FirmwareTestCase['params'];
    symbols?: string[];
}

/** Fixed CLI queries constructed from validated inputs and inspected project targets. */
export type AiDiscoveryQuery =
    | { kind: 'boardDetails'; sketchPath: string; fqbn: string }
    | { kind: 'librarySearch'; sketchPath: string; query: string }
    | { kind: 'platformSearch'; sketchPath: string; query: string }
    | { kind: 'examples'; sketchPath: string; fqbn?: string };

export type OperationStatus = 'success' | 'failed' | 'canceled' | 'busy' | 'invalid';

export interface AiOperationResult {
    schemaVersion: 1;
    operationId: string;
    status: OperationStatus;
    target: ProjectInspection;
    exitCode: number | null;
    signal?: string | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    durationMs: number;
    cliVersion: string | null;
    compileLog?: CompileLogSummary;
    diagnostics: CompileDiagnostics;
    memory: CompileMemory;
    dependencies: CompileDependenciesReport;
    artifacts: CompileArtifactReport;
    error?: AiIssue;
}

export interface OperationProgress {
    message: string;
}

export type AiToolName = 'get_project_context' | 'list_boards' | 'list_ports' | 'list_dependencies' |
    'analyze_firmware' | 'list_firmware_tests' | 'run_firmware_test' | 'run_firmware_test_suite' |
    'get_board_details' | 'search_libraries' | 'list_examples' | 'compile_sketch' | 'get_compile_log' | 'decode_esp32_backtrace' | 'install_library' |
    'search_platforms' | 'install_platform' |
    'capture_serial_output' | 'reset_and_capture_serial' | 'start_serial_monitor' | 'stop_serial_monitor' | 'upload_sketch' |
    'create_build_profile' | 'duplicate_build_profile' | 'select_build_profile' |
    'preview_build_profile_changes' | 'update_build_profile';

export type AiToolHandler = (
    name: AiToolName,
    input: AiToolInput,
    signal: AbortSignal,
    progress: (value: OperationProgress) => void
) => Promise<unknown>;

export class AiBridgeError extends Error {
    constructor(public readonly code: string, message: string) {
        super(message);
        this.name = 'AiBridgeError';
    }
}
