import { Readable, Writable } from 'node:stream';
import { AiBridgeError, AiToolName, COMPILE_LOG_FILTERS, MAX_COMPILE_LOG_BYTES } from './contracts';
import { receiveLines, validateToolCall } from './ipcServer';
import { AiSessionResolver } from './sessionDiscovery';
import { BUILD_PROFILE_NAME_PATTERN, INDEXED_VERSION_PATTERN, LIBRARY_INSTALL_NAME_PATTERN, MAX_BACKTRACE_LOG_BYTES, PLATFORM_ID_PATTERN,
    COMPILE_OPERATION_ID, MAX_COMPILE_LOG_FILE_LENGTH,
    SERIAL_CAPTURE_PORT_PATTERN, SERIAL_CAPTURE_MIN_BAUD_RATE, SERIAL_CAPTURE_MAX_BAUD_RATE,
    SERIAL_CAPTURE_MIN_DURATION_MS, SERIAL_CAPTURE_MAX_DURATION_MS,
    SERIAL_CAPTURE_MIN_OUTPUT_BYTES, SERIAL_CAPTURE_MAX_OUTPUT_BYTES } from './toolInputs';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
const MAX_LINE_BYTES = 64 * 1024;
// A result is represented both as structured JSON and as escaped text for older clients.
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_REQUESTS = 16;

const SERVER_INSTRUCTIONS = [
    'Use the Arduino Maker Workshop tools to identify open Arduino sketches in VS Code, inspect boards, build profiles, dependencies, and connected ports, and perform requested compilation, firmware uploads, or serial monitoring and capture.',
    'Call list_connected_sketches first, then pass the selected absolute sketchPath to other tools. Use the project requested by the user. Ask if the target is unclear.',
    'Use get_project_context to read the selected board or build profile.',
    'If no sketches are listed, ask the user to open a trusted local sketch and enable AI integration in VS Code.',
    'AI operations run without extension approval dialogs. Interrupted operations are never replayed.',
    'Firmware upload requires an explicit discovered local serial port and a successful current AI build matching the sketch/profile; it replaces the board firmware and may reset the board.',
    'Serial capture requires an explicit discovered port, baud rate, duration and output limit; opening a port can reset some boards.',
    'Ordinary and reset/startup capture automatically open the AI Serial Capture panel with a redacted preview.',
    'The user can press Stop capture to return collected text early for analysis with success and stopReason user_stop; existing 1-60 second and 1-64 KiB limits still apply.',
    'The assistant receives text only at completion, never through progress. Cancel/client disconnect remains canceled and may prevent delivery.',
    'Closing the panel does not stop capture; its latest result stays in memory until the next capture or VS Code reload, with Copy/Save available for finished output only.',
    'Reset and capture intentionally resets once after confirming capture is listening; it supports selected ESP32 boards on native Espressif USB Serial/JTAG ports and reports possible startup gaps.',
    'Use start_serial_monitor and stop_serial_monitor to control the visible VS Code monitor through this integration; computer use is unnecessary.',
    'For restart followed by persistent monitoring, wait for successful reset_and_capture_serial completion before start_serial_monitor, and never repeat the reset automatically.',
    'A pending monitor result means its operation or cleanup has not settled; report uncertainty without another port operation. Monitor output is visible to the user, not returned as an AI transcript.',
    'If an action is unsupported, explain the missing capability instead of falling back to computer control unless the user explicitly requested that fallback.',
    'Create build profile compiles the requested target and saves its generated dependency configuration under a new name; duplicate build profile copies an existing named configuration without compiling.',
    'Creating and duplicating preserve the current Home/default selections and never overwrite another profile.',
    'When the user asks to make a named profile active, use select_build_profile instead of editing configuration or computer use; it updates the Home selection without changing default_profile, compiling, or activating disabled profiles.',
    'Network/OTA upload, programmer upload, standalone reset without capture, erase, bootloader flashing and serial-write tools are unavailable.'
].join(' ');

type RequestId = string | number | null;

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(value: unknown): value is RequestId {
    return value === null || (typeof value === 'string' && value.length <= 128) ||
        (typeof value === 'number' && Number.isSafeInteger(value));
}

const descriptions: Record<AiToolName, string> = {
    select_build_profile: 'Select one exact existing named build profile as the active Arduino Home profile for the connected sketch. Requires active sketch.yaml, saved documents and a valid profile configuration; enable disabled build profiles in Home first. Updates only the saved compile-profile selection and refreshes Home/status display; preserves sketch.yaml, default_profile, port and board settings. Returns the selected and previous profile names, configuration paths and whether the selection changed. Does not invoke Arduino CLI, compile, install dependencies, upload, open hardware ports, create profiles or activate disabled profiles. Use this tool instead of editing configuration or computer use when the user asks to make a profile active. Creating or duplicating a profile does not select it; call this tool afterward only when selection was requested.',
    get_project_context: 'Inspect the connected Arduino sketch, available profiles and declared dependencies, resolved profile, FQBN, build arguments, toolchain and issues without changing settings or opening hardware ports.',
    list_dependencies: 'List standard Arduino CLI core/library installations and compare with the selected profile declarations. Does not inspect isolated profile caches or resolve build dependencies. CLI initialization may download indexes and built-in tools; does not explicitly install declared cores/libraries, compile or change project settings.',
    list_boards: 'List available Arduino boards using the connected VS Code toolchain. Does not select a board or install packages.',
    list_ports: 'Discover connected Arduino ports without opening a serial monitor, uploading, resetting or changing the selected port.',
    get_board_details: 'Show the requested sketch/profile board, valid option values, defaults and current choices from its standard installed platform. Does not change board settings or install platforms. CLI initialization may download indexes and built-in tools.',
    search_libraries: 'Search the Arduino library index and return bounded results with available versions. May refresh the library index; does not install libraries or change profile declarations.',
    search_platforms: 'Find board packages by name or platform identifier in the Arduino CLI configured package indexes. Returns exact identifiers, available versions and reported installed versions in a bounded result. Use the identifier and version from this result with install_platform. Does not require a selected board or install a platform.',
    install_platform: 'Install one exact board platform version found by search_platforms into the Arduino CLI shared platform installation for the connected sketch. May install required tools or replace a version used by other sketches. If a profile is selected or requested, it must declare this platform and any version pin must match. Reports the installation outcome and observed changes, including after interruption when verifiable. Does not accept index URLs, paths, version ranges, or arbitrary CLI options. Does not change sketch.yaml, isolated profile caches, or Arduino Home selections.',
    list_examples: 'List example locations from the selected board platform and/or standard installed libraries. Supports an exact library-name filter. Does not read, open, copy or run examples, install dependencies, or inspect isolated profile caches. CLI initialization may download indexes and built-in tools.',
    compile_sketch: 'Compile the connected Arduino sketch in its trusted VS Code window. Returns recognized diagnostics, flash/RAM usage, the known Arduino CLI version, reported dependencies and short stdout/stderr previews. The truncated flag describes preview loss. Check each report status and compileLog.complete independently. Use the returned operationId with get_compile_log for details. Enable Verbose Compile for dependency versions, installation paths and compiler commands. Returns new or changed artifact paths only for a successful current build. Runs board-package build tools and may download profile dependencies. Does not upload firmware or open a serial monitor.',
    get_compile_log: 'Read a redacted excerpt from the latest compile_sketch in this VS Code window without rebuilding. Use its operationId to filter diagnostics, inspect the last lines or retrieve compiler commands for one source file. Invocations require Verbose Compile and an actual compile of that file. Pages contain up to 32 KiB. If nextOffset is present, repeat the same query with offset set to nextOffset and concatenate the output strings.',
    upload_sketch: 'Upload the connected Arduino sketch to an explicit local serial port returned by list_ports, using the specified or selected profile. Requires a successful current AI compilation matching this sketch, target and toolchain, with unchanged verified build artifacts. Replaces firmware on the selected board and may reset it. Stops the VS Code Serial Monitor on that port and leaves it stopped. Returns progress, bounded logs, the upload outcome and build/artifact identity; success does not prove which firmware is currently running. Does not compile, change Home selections, use network/OTA ports or programmers, erase separately, burn bootloaders, accept arbitrary binaries/CLI arguments, or retry interrupted uploads automatically.',
    decode_esp32_backtrace: 'Decode a pasted ESP32 crash log against the selected sketch/profile\'s matching ELF from a successful current AI compilation. Returns addresses, functions, source files and line numbers when resolvable, and reports unresolved frames. The user must ensure that the ELF matches the firmware that produced the crash; do not rebuild an earlier crash and assume it matches. Uses the installed addr2line tool. Does not compile, download tools, upload firmware or open a serial port. Accepts no caller-supplied executable or ELF path.',
    install_library: 'Install one Arduino library at an exact indexed version in the connected toolchain\'s shared user libraries. Search libraries first to obtain the exact name and available version. Downloads dependencies and may replace an installed version used by other sketches. For a selected or requested profile, the library must be an indexed declaration and the version must match any pin; incomplete or conflicting declarations are rejected. Does not edit sketch.yaml or populate isolated profile caches. Does not accept URLs, Git repositories, ZIP files, paths, arbitrary CLI options, version ranges or latest. Does not install board platforms, compile, upload firmware or open a serial port.',
    capture_serial_output: 'Capture bounded UTF-8 serial text from an explicit local serial port returned by list_ports, with the firmware\'s baud rate, duration and output limit. Automatically opens the AI Serial Capture panel in VS Code with a redacted preview of complete lines, settings and status, then the final bounded transcript. The panel uses the existing capture connection; serial data is not streamed through MCP progress. The assistant receives the transcript when capture finishes. The panel Stop capture button finishes collection early with success and stopReason user_stop so the assistant can analyze collected text; time and output limits still apply. Cancel or client disconnect remains cancellation, and partial-result delivery is not guaranteed. Closing the panel does not stop capture. Only the latest capture is retained in memory until the next capture or VS Code reload; Copy and Save are available for finished output, with the user choosing the save path. Uses 8-N-1; firmware should print newline-terminated text. Returns captured output, timing, stop reason and truncation information; an unfinished final line may be omitted. The duration includes CLI startup and output may include CLI startup messages. Empty output does not establish that the port opened successfully. Stops the existing VS Code Serial Monitor on that port first and leaves it stopped. Opening a serial port can reset some boards. Other programs may keep the port busy. Does not send serial commands, intentionally reset a board, upload firmware, or verify that the running firmware matches this sketch. No profile argument is accepted.',
    reset_and_capture_serial: 'Restart the firmware once and capture bounded UTF-8 startup output from an explicit local serial port returned by list_ports. Automatically opens the AI Serial Capture panel in VS Code with a redacted preview of complete lines, settings and status, then the final bounded transcript. The panel uses the existing capture connection; serial data is not streamed through MCP progress. The assistant receives the transcript when capture finishes. The panel Stop capture button finishes collection early with success and stopReason user_stop so the assistant can analyze collected text; time and output limits still apply. Cancel or client disconnect remains cancellation, and partial-result delivery is not guaranteed. Closing the panel does not stop capture. Only the latest capture is retained in memory until the next capture or VS Code reload; Copy and Save are available for finished output, with the user choosing the save path. Requires a selected esp32:esp32 board and its native Espressif USB Serial/JTAG port (VID 303A, PID 1001); other USB serial adapters are unsupported. Confirms the serial reader is ready before one ESP32 RTS reset pulse lasting 200 ms. Uses the firmware\'s baud rate and 8-N-1. Capture duration starts with the reset and includes reconnection; port preparation is limited to 30 seconds, monitor setup to a further 10 seconds, and reconnection to 5 seconds within the capture duration. Returns reset-signal outcome, connection timing, captured text, stop reason, truncation, and possible startup gaps. USB disconnection can lose early output; successful reset signaling does not prove firmware initialization or identity. Reconnects only at the original port with matching available identity, never replays the reset. Stops VS Code Serial Monitor on that port and leaves it stopped. After successful capture finishes, call start_serial_monitor if the user asked to keep watching in VS Code. Does not compile, upload, erase, send firmware commands, or accept profile, executable, or reset-sequence arguments.',
    start_serial_monitor: 'Open and start the visible VS Code Serial Monitor on an explicit detected local serial port at the firmware baud rate, using 8-N-1 and no line ending. Uses the installed Serial Monitor extension API directly; no computer use or UI automation is needed. Stops any existing monitor on that same port before applying the requested settings. Returns the observed monitoring state, not serial text; use capture_serial_output or reset_and_capture_serial when the assistant needs to analyze output. Successful monitoring persists after this request or the AI client disconnects, until the user or stop_serial_monitor stops it, or upload/capture takes the port. May reset some boards when opening/closing the port; does not intentionally reset, compile, upload, send serial commands, install extensions, or change project selections. Requires the Serial Monitor extension to be available. A pending result means an uncancelable monitor operation or cleanup is still settling; do not retry or start another port operation.',
    stop_serial_monitor: 'Stop the visible VS Code Serial Monitor on one explicit local serial port, including after the device is unplugged. Does not invoke Arduino CLI or require current port discovery; the connected-sketch prerequisites still apply. Returns stopped or not_running when confirmed, or uncertainty if the API has not settled. Uses the installed Serial Monitor extension API directly; no computer use or UI automation is needed. Does not close other ports, terminate external terminal programs, send serial commands, change project selections, or read the monitor transcript. A pending result means the stop operation is still settling; do not retry automatically.',
    create_build_profile: 'Compile the current sketch using its selected target or an explicit existing source profile, then save a new named build profile from the successful Arduino CLI dump-profile output and resolved dependency evidence. Requires saved, unchanged sketch/configuration inputs and a valid build target; downloads required build dependencies when Arduino CLI needs them. Rejects existing destination names, unsupported or incomplete build evidence, malformed YAML, and concurrent changes. Preserves existing YAML, default profile, and Arduino Home selections; does not import Home port or programmer settings. Returns the profile name, configuration path, dependency summary, compilation outcome, and limitations. Does not upload firmware, open a serial port, accept raw YAML/paths/CLI options, overwrite a profile, or automatically retry an interrupted operation. Use duplicate_build_profile when the goal is to copy an existing configuration without compiling.',
    duplicate_build_profile: 'Copy one explicitly named profile in the connected sketch.yaml to a different new name without compiling or invoking Arduino CLI. Preserves the source configuration, including its existing port/programmer fields, and preserves unrelated YAML, default profile, and Arduino Home selections. Rejects missing sources, existing destinations, invalid names, malformed YAML, unsaved documents, and concurrent changes. Returns the new profile, path, copied dependencies, and limitations; duplication does not establish which dependencies a fresh build resolves. Does not install dependencies, upload, open a serial port, accept raw YAML/paths/options, or overwrite existing profiles. The connected-sketch prerequisites still apply.'
};

const titles: Record<AiToolName, string> = {
    get_project_context: 'Inspect Arduino Project', list_dependencies: 'List Arduino Dependencies',
    list_boards: 'List Arduino Boards', list_ports: 'List Arduino Ports', compile_sketch: 'Compile Arduino Sketch',
    get_compile_log: 'Read Arduino Compile Log',
    get_board_details: 'Inspect Arduino Board Options', search_libraries: 'Search Arduino Libraries', list_examples: 'List Arduino Examples',
    decode_esp32_backtrace: 'Decode ESP32 Crash Backtrace',
    install_library: 'Install Arduino Library',
    search_platforms: 'Search Arduino Board Platforms',
    install_platform: 'Install Arduino Board Platform',
    capture_serial_output: 'Capture Arduino Serial Output',
    reset_and_capture_serial: 'Restart ESP32 and Capture Startup Output',
    start_serial_monitor: 'Start VS Code Serial Monitor',
    stop_serial_monitor: 'Stop VS Code Serial Monitor',
    upload_sketch: 'Upload Arduino Sketch',
    create_build_profile: 'Create Arduino Build Profile',
    duplicate_build_profile: 'Duplicate Arduino Build Profile',
    select_build_profile: 'Select Arduino Build Profile',
};

const initializingTools: readonly AiToolName[] = ['compile_sketch', 'list_dependencies', 'get_board_details', 'search_libraries', 'search_platforms', 'list_examples', 'install_library', 'install_platform', 'capture_serial_output', 'reset_and_capture_serial', 'start_serial_monitor', 'upload_sketch', 'create_build_profile'];

/** The complete intentionally small MCP surface. No generic command execution is exposed. */
export function getMcpTools(): unknown[] {
    const tools: unknown[] = (Object.keys(descriptions) as AiToolName[]).map(name => ({
        name,
        description: descriptions[name],
        inputSchema: {
            type: 'object',
            properties: {
                sketchPath: { type: 'string', description: 'Absolute path of the sketch connected by the user in VS Code.', minLength: 1, maxLength: 32768 },
                ...(!['capture_serial_output', 'reset_and_capture_serial', 'start_serial_monitor', 'stop_serial_monitor', 'duplicate_build_profile', 'search_platforms', 'get_compile_log'].includes(name) ? { profile: { type: 'string', description: 'Optional existing sketch.yaml profile name.', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$' } } : {}),
                ...(name === 'select_build_profile' ? { profile: { type: 'string', description: 'Exact existing named profile to make active in Arduino Home. The default_profile selector and reserved object names are not accepted.', minLength: 1, maxLength: 64, pattern: BUILD_PROFILE_NAME_PATTERN } } : {}),
                ...(['create_build_profile', 'duplicate_build_profile'].includes(name) ? {
                    name: { type: 'string', description: 'New destination profile name. Must not already exist or use default_profile or a reserved object name.', minLength: 1, maxLength: 64, pattern: BUILD_PROFILE_NAME_PATTERN },
                    ...(name === 'duplicate_build_profile' ? {
                        sourceProfile: { type: 'string', description: 'Exact existing profile to copy; the destination must have a different name.', minLength: 1, maxLength: 64, pattern: BUILD_PROFILE_NAME_PATTERN },
                    } : {}),
                } : {}),
                ...(name === 'upload_sketch' ? {
                    port: { type: 'string', description: 'Exact local serial port returned by list_ports. Explicitly targets this upload without changing the saved port.', minLength: 1, maxLength: 256, pattern: SERIAL_CAPTURE_PORT_PATTERN },
                } : {}),
                ...(['start_serial_monitor', 'stop_serial_monitor'].includes(name) ? {
                    port: { type: 'string', description: name === 'start_serial_monitor'
                        ? 'Exact detected local serial port to monitor.' : 'Exact local serial port whose VS Code monitor should stop, even if the device is disconnected.', minLength: 1, maxLength: 256, pattern: SERIAL_CAPTURE_PORT_PATTERN },
                    ...(name === 'start_serial_monitor' ? {
                        baudRate: { type: 'integer', description: 'Baud rate configured by the running firmware.', minimum: SERIAL_CAPTURE_MIN_BAUD_RATE, maximum: SERIAL_CAPTURE_MAX_BAUD_RATE },
                    } : {}),
                } : {}),
                ...(['capture_serial_output', 'reset_and_capture_serial'].includes(name) ? {
                    port: { type: 'string', description: 'Exact local serial port returned by list_ports, such as COM5, /dev/ttyUSB0 or /dev/cu.usbmodem1101.', minLength: 1, maxLength: 256, pattern: SERIAL_CAPTURE_PORT_PATTERN },
                    baudRate: { type: 'integer', description: 'Baud rate configured by the running firmware; the installed serial monitor must support this value.', minimum: SERIAL_CAPTURE_MIN_BAUD_RATE, maximum: SERIAL_CAPTURE_MAX_BAUD_RATE },
                    durationMs: { type: 'integer', description: name === 'reset_and_capture_serial'
                        ? 'Maximum capture duration in milliseconds from reset initiation, including reconnection. Capture may stop earlier at the output limit.'
                        : 'Maximum capture duration in milliseconds, including CLI startup. Capture may stop earlier at the output limit.', minimum: SERIAL_CAPTURE_MIN_DURATION_MS, maximum: SERIAL_CAPTURE_MAX_DURATION_MS },
                    maxOutputBytes: { type: 'integer', description: 'Maximum captured UTF-8 output bytes. Reaching this limit stops capture.', minimum: SERIAL_CAPTURE_MIN_OUTPUT_BYTES, maximum: SERIAL_CAPTURE_MAX_OUTPUT_BYTES },
                } : {}),
                ...(name === 'compile_sketch' ? { clean: { type: 'boolean', description: 'Clean this sketch/profile build output before compiling.', default: false } } : {}),
                ...(name === 'get_compile_log' ? {
                    operationId: { type: 'string', description: 'Exact operationId from the latest compile_sketch result.', pattern: COMPILE_OPERATION_ID.source },
                    filter: { type: 'string', enum: COMPILE_LOG_FILTERS, description: 'Select errors, warnings, all recognized diagnostics including notes, the log tail, or compiler invocations for one source file.' },
                    file: { type: 'string', description: 'Literal filename or path suffix to match in the log. Required for invocation, optional for diagnostics, errors and warnings, and unavailable for tail.', minLength: 1, maxLength: MAX_COMPILE_LOG_FILE_LENGTH },
                    limit: { type: 'integer', description: 'Maximum number of matching lines. Tail selects the last N lines in chronological order.', minimum: 1, maximum: 100, default: 100 },
                    offset: { type: 'integer', description: 'UTF-8 byte offset from nextOffset on the previous page. Omit for the first page.', minimum: 0, maximum: MAX_COMPILE_LOG_BYTES },
                } : {}),
                ...(name === 'install_library' || name === 'install_platform' ? {
                    ...(name === 'install_library'
                        ? { library: { type: 'string', description: 'Exact Arduino library index name returned by search_libraries.', minLength: 1, maxLength: 256, pattern: LIBRARY_INSTALL_NAME_PATTERN } }
                        : { platform: { type: 'string', description: 'Exact platform identifier returned by search_platforms, such as arduino:avr.', minLength: 1, maxLength: 256, pattern: PLATFORM_ID_PATTERN } }),
                    version: { type: 'string', description: 'Exact available indexed version, such as 1.2.3. Ranges and latest are not accepted.', minLength: 1, maxLength: 64, pattern: INDEXED_VERSION_PATTERN },
                } : {}),
                ...(name === 'decode_esp32_backtrace' ? {
                    log: { type: 'string', description: 'Pasted ESP32 crash log from firmware matching the selected build. Maximum 8192 UTF-8 bytes. Include the backtrace or exception program-counter lines.', minLength: 1, maxLength: MAX_BACKTRACE_LOG_BYTES },
                } : {}),
                ...(name === 'search_libraries' || name === 'search_platforms' ? {
                    query: { type: 'string', description: name === 'search_libraries' ? 'Library name or search terms for the Arduino index.' : 'Platform identifier or name to find in the configured Arduino package indexes.', minLength: 1, maxLength: 256 },
                    limit: { type: 'integer', description: 'Maximum search results to return.', minimum: 1, maximum: 100, default: 20 },
                } : {}),
                ...(name === 'list_examples' ? {
                    source: { type: 'string', description: 'Board platform examples, installed library examples, or both. Board/all require a selected board or valid profile.', enum: ['board', 'libraries', 'all'], default: 'all' },
                    library: { type: 'string', description: 'Optional exact installed library name.', minLength: 1, maxLength: 256 },
                    limit: { type: 'integer', description: 'Maximum examples to return.', minimum: 1, maximum: 100, default: 50 },
                } : {})
            },
            required: name === 'search_libraries' || name === 'search_platforms' ? ['sketchPath', 'query']
                : name === 'get_compile_log' ? ['sketchPath', 'operationId', 'filter']
                : name === 'create_build_profile' ? ['sketchPath', 'name']
                : name === 'duplicate_build_profile' ? ['sketchPath', 'name', 'sourceProfile']
                : name === 'select_build_profile' ? ['sketchPath', 'profile']
                : name === 'upload_sketch' ? ['sketchPath', 'port']
                : name === 'start_serial_monitor' ? ['sketchPath', 'port', 'baudRate']
                : name === 'stop_serial_monitor' ? ['sketchPath', 'port']
                : ['capture_serial_output', 'reset_and_capture_serial'].includes(name) ? ['sketchPath', 'port', 'baudRate', 'durationMs', 'maxOutputBytes']
                : name === 'install_library' ? ['sketchPath', 'library', 'version']
                : name === 'install_platform' ? ['sketchPath', 'platform', 'version']
                : name === 'decode_esp32_backtrace' ? ['sketchPath', 'log'] : ['sketchPath'],
            additionalProperties: false
        },
        annotations: {
            title: titles[name],
            // Inventory queries may initialize CLI indexes and built-in tools.
            readOnlyHint: !initializingTools.includes(name) && !['stop_serial_monitor', 'duplicate_build_profile', 'select_build_profile'].includes(name),
            destructiveHint: ['compile_sketch', 'install_library', 'install_platform', 'capture_serial_output', 'reset_and_capture_serial', 'start_serial_monitor', 'stop_serial_monitor', 'upload_sketch', 'create_build_profile', 'duplicate_build_profile', 'select_build_profile'].includes(name),
            idempotentHint: !initializingTools.includes(name) && name !== 'duplicate_build_profile',
            openWorldHint: initializingTools.includes(name)
        }
    }));
    tools.unshift({
        name: 'list_connected_sketches',
        description: 'List Arduino sketches available through enabled AI integration in running VS Code windows. Call this first and use the selected sketchPath in other tools. A sessionCount above one means extra windows for that sketch must close before operating on it.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { title: 'List Connected Arduino Sketches', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    });
    return tools;
}

/** Newline-delimited JSON-RPC over stdio; input close immediately revokes pending operations. */
export async function runMcpBridge(input: Readable, output: Writable, resolver: AiSessionResolver): Promise<void> {
    const requests = new Map<string, AbortController>();
    let initialized = false;
    let initializationRequested = false;
    let closed = false;
    let queuedBytes = 0;
    let stopLines: (() => void) | undefined;
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });

    const close = () => {
        if (closed) { return; }
        closed = true;
        stopLines?.();
        for (const controller of requests.values()) { controller.abort(); }
        requests.clear();
        resolver.dispose();
        input.removeListener('end', close);
        input.removeListener('close', close);
        input.removeListener('error', close);
        output.removeListener('close', close);
        // Closing only the IPC client leaves resumed stdin keeping the launcher alive.
        input.destroy();
        // End stdout gracefully so a queued terminal error reaches the MCP client.
        // Keep its error listener so failed pipe writes cannot escape during shutdown.
        if (output.destroyed || output.writableFinished) { finish(); }
        else {
            output.once('finish', finish);
            output.once('close', finish);
            output.once('error', finish);
            try { output.end(); } catch { finish(); }
        }
    };
    const send = (value: unknown) => {
        if (closed) { return; }
        let line: string;
        try { line = JSON.stringify(value) + '\n'; } catch { close(); return; }
        const bytes = Buffer.byteLength(line);
        if (bytes > MAX_OUTPUT_BYTES || queuedBytes + bytes > MAX_OUTPUT_BYTES * 2) { close(); return; }
        queuedBytes += bytes;
        try { output.write(line, error => { queuedBytes -= bytes; if (error) { close(); } }); }
        catch { close(); }
    };
    const error = (id: RequestId, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } });
    const result = (id: RequestId, value: unknown) => send({ jsonrpc: '2.0', id, result: value });

    input.once('end', close);
    input.once('close', close);
    input.once('error', close);
    output.once('close', close);
    output.on('error', close);
    stopLines = receiveLines(input, MAX_LINE_BYTES, raw => {
        if (closed) { return; }
        let request: unknown;
        try { request = JSON.parse(raw); } catch { error(null, -32700, 'Parse error'); return; }
        if (!record(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' || request.method.length > 256 ||
            ('id' in request && !validId(request.id)) || ('params' in request && !record(request.params))) {
            error(null, -32600, 'Invalid Request');
            return;
        }
        const params = record(request.params) ? request.params : {};
        if (!('id' in request)) {
            if (request.method === 'notifications/initialized' && initializationRequested) { initialized = true; }
            if (request.method === 'notifications/cancelled' && validId(params.requestId)) { requests.get(JSON.stringify(params.requestId))?.abort(); }
            return;
        }
        const id = request.id as RequestId;
        const key = JSON.stringify(id);
        if (requests.has(key)) { error(id, -32600, 'Duplicate active request ID'); return; }
        switch (request.method) {
            case 'initialize': {
                if (initializationRequested) { error(id, -32600, 'Already initialized'); return; }
                if (typeof params.protocolVersion !== 'string' || !record(params.capabilities) || !record(params.clientInfo) ||
                    typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
                    error(id, -32602, 'Invalid initialize parameters');
                    return;
                }
                initializationRequested = true;
                const version = PROTOCOL_VERSIONS.find(value => value === params.protocolVersion) ?? PROTOCOL_VERSIONS[0];
                result(id, { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'arduino-maker-workshop-local', version: '1.0.0' }, instructions: SERVER_INSTRUCTIONS });
                return;
            }
            case 'ping': result(id, {}); return;
            case 'tools/list':
                if (!initialized) { error(id, -32002, 'Client initialization is incomplete'); return; }
                if (params.cursor !== undefined) { error(id, -32602, 'This tool list does not use pagination'); return; }
                result(id, { tools: getMcpTools() });
                return;
            case 'tools/call': break;
            default: error(id, -32601, 'Method not found'); return;
        }
        if (!initialized) { error(id, -32002, 'Client initialization is incomplete'); return; }
        if (requests.size >= MAX_REQUESTS) { error(id, -32000, 'Too many active requests'); return; }
        let call: ReturnType<typeof validateToolCall> | { name: 'list_connected_sketches' };
        try {
            if (params.name === 'list_connected_sketches') {
                if (params.arguments !== undefined && (!record(params.arguments) || Object.keys(params.arguments).length > 0)) {
                    throw new AiBridgeError('INVALID_ARGUMENTS', 'This tool accepts no arguments.');
                }
                call = { name: 'list_connected_sketches' };
            } else { call = validateToolCall(params.name, params.arguments); }
        }
        catch { error(id, -32602, 'Unknown tool or invalid arguments'); return; }
        const meta = params._meta;
        const progressToken = record(meta) ? meta.progressToken : undefined;
        if (progressToken !== undefined && (typeof progressToken !== 'string' && typeof progressToken !== 'number')) {
            error(id, -32602, 'Invalid progress token'); return;
        }
        if ((typeof progressToken === 'string' && progressToken.length > 128) || (typeof progressToken === 'number' && !Number.isFinite(progressToken))) {
            error(id, -32602, 'Invalid progress token'); return;
        }
        const controller = new AbortController();
        requests.set(key, controller);
        let progress = 0;
        void (async () => {
            if (call.name === 'list_connected_sketches') {
                const sketches = await resolver.listSketches();
                if (closed || controller.signal.aborted) { throw new AiBridgeError('CANCELED', 'The request was canceled.'); }
                return sketches;
            }
            const client = await resolver.getClient(call.input.sketchPath);
            if (closed || controller.signal.aborted) { throw new AiBridgeError('CANCELED', 'The request was canceled.'); }
            // Reconnect only before a new call. Never replay a tool after its IPC call starts.
            return client.call(call.name, call.input, controller.signal, value => {
                if (progressToken !== undefined && !controller.signal.aborted) {
                    send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ++progress, message: value.message } });
                }
            });
        })().then(value => {
            const structuredContent = record(value) ? value : { result: value };
            result(id, { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent,
                isError: typeof structuredContent.status === 'string' && !['success', 'partial'].includes(structuredContent.status) });
        }).catch(failure => {
            if (controller.signal.aborted) { error(id, -32800, 'Request canceled'); return; }
            const issue = failure instanceof AiBridgeError ? { code: failure.code, message: failure.message } : { code: 'INTERNAL_ERROR', message: 'The bridge operation failed.' };
            const structuredContent = { schemaVersion: 1, error: issue };
            result(id, { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, isError: true });
        }).finally(() => requests.delete(key));
    }, () => { error(null, -32600, 'Request exceeds the bridge size limit'); close(); });
    if (input.readableEnded || input.destroyed) { close(); }
    await completion;
}

/** Dedicated bundled entry calls this function; importing this module never starts a session. */
export async function main(args: string[] = process.argv.slice(2)): Promise<void> {
    if (args.length === 2 && args[0] === '--session-dir' && args[1]) {
        const resolver = await AiSessionResolver.createGlobal(args[1]);
        await runMcpBridge(process.stdin, process.stdout, resolver);
        return;
    }
    throw new Error('Usage: launcher.cjs --session-dir <session-directory>');
}
