import * as path from 'node:path';
import { AiBridgeError, COMPILE_LOG_FILTERS, MAX_COMPILE_LOG_BYTES, type AiToolInput, type AiToolName, type SerialCaptureRequest, type SerialMonitorStartRequest, type SerialMonitorStopRequest, type UploadRequest, type CreateBuildProfileRequest, type DuplicateBuildProfileRequest, type SelectBuildProfileRequest } from './contracts';

export const AI_TOOL_NAMES: readonly AiToolName[] = [
    'get_project_context', 'list_dependencies', 'list_boards', 'list_ports',
    'get_board_details', 'search_libraries', 'list_examples', 'compile_sketch', 'get_compile_log',
    'decode_esp32_backtrace',
    'install_library',
    'search_platforms',
    'install_platform',
    'capture_serial_output',
    'reset_and_capture_serial',
    'start_serial_monitor',
    'stop_serial_monitor',
    'upload_sketch',
    'create_build_profile',
    'duplicate_build_profile',
    'select_build_profile',
];

export const BUILD_PROFILE_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$(?![\\s\\S])';

function validProfileMutationName(value: unknown): value is string {
    return typeof value === 'string' && new RegExp(BUILD_PROFILE_NAME_PATTERN).test(value) &&
        !['__proto__', 'constructor', 'prototype'].includes(value);
}

export function validateCreateBuildProfile(name: unknown): CreateBuildProfileRequest {
    if (!validProfileMutationName(name) || name === 'default_profile') {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'A profile name must contain 1 to 64 letters, digits, dots, underscores or hyphens, begin with a letter or digit, and not use default_profile or a reserved object name.');
    }
    return { name };
}

export function validateDuplicateBuildProfile(name: unknown, sourceProfile: unknown): DuplicateBuildProfileRequest {
    const destination = validateCreateBuildProfile(name);
    if (!validProfileMutationName(sourceProfile) || name === sourceProfile) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'Duplication requires a valid source profile and a different new destination name.');
    }
    return { ...destination, sourceProfile };
}

export function validateSelectBuildProfile(profile: unknown): SelectBuildProfileRequest {
    if (!validProfileMutationName(profile) || profile === 'default_profile') {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'Selection requires an exact existing profile name, not default_profile or a reserved object name.');
    }
    return { profile };
}

export const SERIAL_CAPTURE_PORT_PATTERN = '^(?:[Cc][Oo][Mm][1-9][0-9]*|/dev/(?:tty[A-Za-z0-9._-]+|cu\\.[A-Za-z0-9._-]+|serial/(?:[A-Za-z0-9_-][A-Za-z0-9._:+-]*/)*[A-Za-z0-9_-][A-Za-z0-9._:+-]*))$(?![\\s\\S])';
export const SERIAL_CAPTURE_MIN_BAUD_RATE = 300;
export const SERIAL_CAPTURE_MAX_BAUD_RATE = 2000000;
export const SERIAL_CAPTURE_MIN_DURATION_MS = 1000;
export const SERIAL_CAPTURE_MAX_DURATION_MS = 60000;
export const SERIAL_CAPTURE_MIN_OUTPUT_BYTES = 1024;
export const SERIAL_CAPTURE_MAX_OUTPUT_BYTES = 65536;

export function validateSerialMonitorStop(port: unknown): SerialMonitorStopRequest {
    if (typeof port !== 'string' || port.length > 256 || !new RegExp(SERIAL_CAPTURE_PORT_PATTERN).test(port)) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'Serial Monitor requires an explicit local serial port.');
    }
    return { port };
}

export function validateSerialMonitorStart(port: unknown, baudRate: unknown): SerialMonitorStartRequest {
    const validated = validateSerialMonitorStop(port);
    if (typeof baudRate !== 'number' || !Number.isInteger(baudRate) || baudRate < SERIAL_CAPTURE_MIN_BAUD_RATE || baudRate > SERIAL_CAPTURE_MAX_BAUD_RATE) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'Serial Monitor requires an integer baud rate from 300 to 2000000.');
    }
    return { ...validated, baudRate };
}

/** Upload accepts a discovered local serial port, never network addresses or CLI flags. */
export function validateUploadRequest(port: unknown): UploadRequest {
    if (typeof port !== 'string' || port.length > 256 || !new RegExp(SERIAL_CAPTURE_PORT_PATTERN).test(port)) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'Firmware upload requires an explicit local serial port returned by list_ports.');
    }
    return { port };
}

/** Restrict capture to an explicit local serial address and bounded numeric settings. */
export function validateSerialCapture(port: unknown, baudRate: unknown, durationMs: unknown, maxOutputBytes: unknown): SerialCaptureRequest {
    const boundedInteger = (value: unknown, min: number, max: number): value is number =>
        typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
    if (typeof port !== 'string' || port.length > 256 || !new RegExp(SERIAL_CAPTURE_PORT_PATTERN).test(port) ||
        !boundedInteger(baudRate, SERIAL_CAPTURE_MIN_BAUD_RATE, SERIAL_CAPTURE_MAX_BAUD_RATE) ||
        !boundedInteger(durationMs, SERIAL_CAPTURE_MIN_DURATION_MS, SERIAL_CAPTURE_MAX_DURATION_MS) ||
        !boundedInteger(maxOutputBytes, SERIAL_CAPTURE_MIN_OUTPUT_BYTES, SERIAL_CAPTURE_MAX_OUTPUT_BYTES)) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'Serial capture requires a local serial port, an integer baud rate from 300 to 2000000, a duration from 1000 to 60000 ms, and an output limit from 1024 to 65536 bytes.');
    }
    return { port, baudRate, durationMs, maxOutputBytes };
}

export const MAX_BACKTRACE_LOG_BYTES = 8192;
export const LIBRARY_INSTALL_NAME_PATTERN = '^ *[A-Za-z0-9][A-Za-z0-9 _.-]*$(?![\\s\\S])';
export const INDEXED_VERSION_PATTERN = '^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$(?![\\s\\S])';
export const PLATFORM_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9][A-Za-z0-9_.-]*$(?![\\s\\S])';

function isExactIndexedVersion(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 64 && new RegExp(INDEXED_VERSION_PATTERN).test(value);
}

/** Validate one exact index dependency before either transport or CLI execution. */
export function validateLibraryInstall(library: unknown, version: unknown): { library: string; version: string } {
    if (typeof library !== 'string' || library.length > 256 ||
        !new RegExp(LIBRARY_INSTALL_NAME_PATTERN).test(library) ||
        !isExactIndexedVersion(version)) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'An exact indexed library name and version are required.');
    }
    return { library: library.trim(), version };
}

export function validatePlatformInstall(platform: unknown, version: unknown): { platform: string; version: string } {
    if (typeof platform !== 'string' || platform.length > 256 || !new RegExp(PLATFORM_ID_PATTERN).test(platform) ||
        !isExactIndexedVersion(version)) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'An exact indexed platform identifier and version are required.');
    }
    return { platform, version };
}

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validText(value: unknown, maxLength = 256): value is string {
    return typeof value === 'string' && value.length <= maxLength && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);
}

export const COMPILE_OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_COMPILE_LOG_FILE_LENGTH = 4096;

function validCompileLogQuery({ operationId, filter, file, offset }: Record<string, unknown>): boolean {
    if (typeof operationId !== 'string' || !COMPILE_OPERATION_ID.test(operationId) ||
        !COMPILE_LOG_FILTERS.some(value => value === filter)) { return false; }
    if (offset !== undefined && (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > MAX_COMPILE_LOG_BYTES)) {
        return false;
    }
    if (file === undefined) { return filter !== 'invocation'; }
    return filter !== 'tail' && validText(file, MAX_COMPILE_LOG_FILE_LENGTH) && !/[\x80-\x9f]/.test(file);
}

function validBacktraceLog(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 &&
        Buffer.byteLength(value, 'utf8') <= MAX_BACKTRACE_LOG_BYTES &&
        !/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/.test(value);
}

/** One allowlist and argument validator for both transports and operation execution. */
export function validateToolCall(name: unknown, input: unknown): { name: AiToolName; input: AiToolInput } {
    if (typeof name !== 'string' || !AI_TOOL_NAMES.includes(name as AiToolName)) {
        throw new AiBridgeError('UNKNOWN_TOOL', 'This operation is not available.');
    }
    if (!record(input) || typeof input.sketchPath !== 'string' || !path.isAbsolute(input.sketchPath) ||
        input.sketchPath.length > 32768 || /[\x00-\x1f\x7f]/.test(input.sketchPath)) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'An absolute sketchPath is required.');
    }
    const serialCapture = name === 'capture_serial_output' || name === 'reset_and_capture_serial';
    const allowed = serialCapture ? ['sketchPath', 'port', 'baudRate', 'durationMs', 'maxOutputBytes'] :
        name === 'get_compile_log' ? ['sketchPath', 'operationId', 'filter', 'file', 'limit', 'offset'] :
        name === 'create_build_profile' ? ['sketchPath', 'name', 'profile'] :
        name === 'duplicate_build_profile' ? ['sketchPath', 'name', 'sourceProfile'] :
        name === 'search_platforms' ? ['sketchPath', 'query', 'limit'] :
        name === 'start_serial_monitor' ? ['sketchPath', 'port', 'baudRate'] :
        name === 'stop_serial_monitor' ? ['sketchPath', 'port'] :
        ['sketchPath', 'profile', ...(name === 'compile_sketch' ? ['clean'] :
        name === 'upload_sketch' ? ['port'] :
        name === 'install_library' ? ['library', 'version'] :
        name === 'install_platform' ? ['platform', 'version'] :
        name === 'decode_esp32_backtrace' ? ['log'] :
        name === 'search_libraries' ? ['query', 'limit'] : name === 'list_examples' ? ['source', 'library', 'limit'] : [])];
    if (Object.keys(input).some(key => !allowed.includes(key)) ||
        (input.profile !== undefined && (typeof input.profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(input.profile))) ||
        (input.clean !== undefined && typeof input.clean !== 'boolean') ||
        (name === 'get_compile_log' && !validCompileLogQuery(input)) ||
        ((name === 'search_libraries' || name === 'search_platforms') && !validText(input.query)) ||
        (name === 'decode_esp32_backtrace' && !validBacktraceLog(input.log)) ||
        (input.library !== undefined && !validText(input.library)) ||
        (input.limit !== undefined && (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) ||
        (input.source !== undefined && !['board', 'libraries', 'all'].includes(input.source as string))) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'The operation arguments are invalid.');
    }
    const installation = name === 'install_library' ? validateLibraryInstall(input.library, input.version) :
        name === 'install_platform' ? validatePlatformInstall(input.platform, input.version) : {};
    const capture = serialCapture ? validateSerialCapture(input.port, input.baudRate, input.durationMs, input.maxOutputBytes) : {};
    const upload = name === 'upload_sketch' ? validateUploadRequest(input.port) : {};
    const monitor = name === 'start_serial_monitor' ? validateSerialMonitorStart(input.port, input.baudRate) :
        name === 'stop_serial_monitor' ? validateSerialMonitorStop(input.port) : {};
    const profileMutation = name === 'create_build_profile' ? validateCreateBuildProfile(input.name) :
        name === 'duplicate_build_profile' ? validateDuplicateBuildProfile(input.name, input.sourceProfile) :
        name === 'select_build_profile' ? validateSelectBuildProfile(input.profile) : {};
    if (name === 'create_build_profile' && input.profile !== undefined && !validProfileMutationName(input.profile)) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'The source profile name is invalid.');
    }
    return {
        name: name as AiToolName,
        input: { ...input, ...(typeof input.query === 'string' ? { query: input.query.trim() } : {}),
            ...(typeof input.library === 'string' ? { library: input.library.trim() } : {}), ...installation, ...capture, ...upload, ...monitor, ...profileMutation } as unknown as AiToolInput,
    };
}
