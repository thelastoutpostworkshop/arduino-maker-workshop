import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { AiBridgeError, type OperationProgress, type SerialCaptureRequest } from './contracts';
import { redactText } from './redaction';
import { validateSerialCapture } from './toolInputs';
import type { SerialCaptureResult, SerialCaptureSnapshot, SerialCaptureStopReason } from './serialCapture';
import { serialCaptureUpdates, serialSnapshotText } from './serialCaptureUpdates';

export interface ResetSerialCaptureResult extends SerialCaptureResult {
    reset: { method: 'esp32-rts'; status: 'not_attempted' | 'signal_sent' | 'uncertain'; startedAt: string | null; completedAt: string | null };
    connection: { readyAt: string | null; initialPort: string; finalPort: string; reconnectCount: number };
    startupOutputMayBeIncomplete: boolean;
}

export interface ResetSerialCaptureOptions {
    monitorExecutable: string;
    request: SerialCaptureRequest;
    signal: AbortSignal;
    stopSignal?: AbortSignal;
    onUpdate?: (snapshot: SerialCaptureSnapshot) => void;
    assertCurrent: () => void;
    progress?: (value: OperationProgress) => void;
    sensitiveValues?: readonly string[];
    reconnectPort: (signal: AbortSignal) => Promise<string | null>;
}

interface Dependencies {
    spawn?: (executable: string, args: string[], options: SpawnOptions) => ChildProcess;
    setupTimeoutMs?: number;
    commandTimeoutMs?: number;
    resetPulseMs?: number;
    reconnectTimeoutMs?: number;
    cleanupTimeoutMs?: number;
}

const CONTROL_OBJECT_LIMIT = 32 * 1024;
const CONTROL_TOTAL_LIMIT = 256 * 1024;
const STDERR_LIMIT = 8 * 1024;

interface PendingCommand {
    event: string;
    resolve: (message: Record<string, unknown>) => void;
    reject: (error: Error) => void;
}

class Prefix {
    private readonly buffer: Buffer;
    private length = 0;
    private completeLength = 0;
    received = 0;
    omitted = false;
    constructor(readonly limit: number) { this.buffer = Buffer.alloc(limit); }
    append(bytes: Buffer): void {
        this.received = Math.min(Number.MAX_SAFE_INTEGER, this.received + bytes.length);
        const count = Math.min(bytes.length, this.limit - this.length);
        bytes.copy(this.buffer, this.length, 0, count);
        const newline = bytes.subarray(0, count).lastIndexOf(10);
        if (newline >= 0) { this.completeLength = this.length + newline + 1; }
        this.length += count;
    }
    discardIncomplete(): void {
        if (this.length && this.buffer[this.length - 1] !== 10) {
            this.length = this.completeLength;
            this.omitted = true;
        }
    }
    text(): string { return new StringDecoder('utf8').write(this.buffer.subarray(0, this.length)); }
    completeText(): string { return new StringDecoder('utf8').write(this.buffer.subarray(0, this.completeLength)); }
}

/** The monitor writes concatenated, pretty-printed JSON objects, not JSON lines. */
class ControlObjects {
    private readonly decoder = new StringDecoder('utf8');
    private buffer = '';
    private scan = 0;
    private depth = 0;
    private quoted = false;
    private escaped = false;
    private received = 0;
    constructor(private readonly accept: (value: Record<string, unknown>) => void) {}
    push(chunk: Buffer): void {
        this.received += chunk.length;
        if (this.received > CONTROL_TOTAL_LIMIT) { throw new Error('Serial monitor control output exceeded its limit.'); }
        this.buffer += this.decoder.write(chunk);
        while (this.scan < this.buffer.length) {
            const char = this.buffer[this.scan++];
            if (!this.depth) {
                if (/\s/.test(char)) { this.buffer = this.buffer.slice(this.scan); this.scan = 0; continue; }
                if (char !== '{') { throw new Error('Serial monitor returned malformed control output.'); }
                this.depth = 1;
            } else if (this.quoted) {
                if (this.escaped) { this.escaped = false; }
                else if (char === '\\') { this.escaped = true; }
                else if (char === '"') { this.quoted = false; }
            } else if (char === '"') { this.quoted = true; }
            else if (char === '{' || char === '[') { this.depth++; }
            else if (char === '}' || char === ']') { this.depth--; }
            if (!this.depth) {
                const raw = this.buffer.slice(0, this.scan);
                if (Buffer.byteLength(raw) > CONTROL_OBJECT_LIMIT) { throw new Error('Serial monitor control response exceeded its limit.'); }
                const value: unknown = JSON.parse(raw);
                if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Invalid serial monitor response.'); }
                this.buffer = this.buffer.slice(this.scan);
                this.scan = 0;
                this.accept(value as Record<string, unknown>);
            }
        }
        if (Buffer.byteLength(this.buffer) > CONTROL_OBJECT_LIMIT) { throw new Error('Serial monitor control response exceeded its limit.'); }
    }
}

function issue(error: unknown, code = 'SERIAL_MONITOR_FAILED'): { code: string; message: string } {
    return { code: error instanceof AiBridgeError ? error.code : code, message: error instanceof Error ? error.message : String(error) };
}

function boundedText(text: string, limit: number, secrets: readonly string[]): { text: string; shortened: boolean } {
    const bytes = Buffer.from(redactText(text, secrets));
    return { text: new StringDecoder('utf8').write(bytes.subarray(0, limit)), shortened: bytes.length > limit };
}

/** Opens the reader before one reset pulse. Only helper commands are written; the serial data socket is read-only. */
export async function resetAndCaptureSerial(options: ResetSerialCaptureOptions, dependencies: Dependencies = {}): Promise<ResetSerialCaptureResult> {
    const request = validateSerialCapture(options.request.port, options.request.baudRate, options.request.durationMs, options.request.maxOutputBytes);
    const started = Date.now();
    const secrets = options.sensitiveValues ?? [];
    const output = new Prefix(request.maxOutputBytes);
    const stderr = new Prefix(STDERR_LIMIT);
    const reset: ResetSerialCaptureResult['reset'] = { method: 'esp32-rts', status: 'not_attempted', startedAt: null, completedAt: null };
    const connection: ResetSerialCaptureResult['connection'] = { readyAt: null, initialPort: request.port, finalPort: request.port, reconnectCount: 0 };
    const controller = new AbortController();
    let error: SerialCaptureResult['error'];
    let stopReason: SerialCaptureStopReason | undefined;
    let gap = false;
    let outputLimited = false;
    let stderrLimited = false;
    const updates = serialCaptureUpdates(options.onUpdate, () => {
        const text = serialSnapshotText(output.completeText(), request.maxOutputBytes, secrets);
        const diagnostic = serialSnapshotText(stderr.completeText(), STDERR_LIMIT, secrets);
        return { output: text.text, stderr: diagnostic.text, receivedBytes: output.received,
            returnedBytes: Buffer.byteLength(text.text), truncated: outputLimited || output.omitted || text.truncated,
            stderrTruncated: stderrLimited || stderr.omitted || diagnostic.truncated,
            ...(reset.startedAt ? { captureStartedAt: reset.startedAt } : {}) };
    });
    let child: ChildProcess | undefined;
    let childClosed = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let server: net.Server | undefined;
    let socket: net.Socket | undefined;
    let accepting: { resolve: (socket: net.Socket) => void; reject: (error: Error) => void } | undefined;
    let pending: PendingCommand | undefined;
    const responses: PendingCommand[] = [];
    let closingIntentionally = false;
    let disconnected = false;
    let disconnects = 0;
    let resetting = false;
    let mightBeAsserted = false;
    let captureEnd = 0;
    let reconnectTask: Promise<void> | undefined;
    let setupTimer: ReturnType<typeof setTimeout> | undefined;
    let captureTimer: ReturnType<typeof setTimeout> | undefined;
    let contextTimer: ReturnType<typeof setInterval> | undefined;
    let finishWait!: () => void;
    const stopped = new Promise<void>(resolve => { finishWait = resolve; });
    let closeWait!: () => void;
    const closed = new Promise<void>(resolve => { closeWait = resolve; });

    const finish = (reason: SerialCaptureStopReason, failure?: SerialCaptureResult['error']) => {
        if (reason === 'canceled' && stopReason === 'user_stop') { stopReason = 'canceled'; }
        if (stopReason) { return; }
        stopReason = reason;
        error ??= failure;
        if (reason !== 'canceled' && reason !== 'user_stop' && reset.status === 'uncertain') {
            error ??= { code: 'RESET_UNCERTAIN', message: 'Capture ended before the complete reset control sequence could be confirmed. Reset may have occurred; it was not repeated.' };
        }
        if (reason !== 'canceled' && reason !== 'user_stop' && reset.startedAt && disconnected) {
            error ??= { code: 'SERIAL_RECONNECT_TIMEOUT', message: 'Capture ended while the serial connection was unavailable. Startup output is incomplete.' };
        }
        controller.abort();
        finishWait();
    };
    const abortError = () => new AiBridgeError('CANCELED', 'Reset and serial capture stopped.');
    const check = () => {
        if (controller.signal.aborted) { throw abortError(); }
        options.assertCurrent();
    };
    const onAbort = () => finish('canceled');
    const onStop = () => finish('user_stop');
    const bounded = <T>(work: Promise<T>, milliseconds: number, timeoutCode: string, signal = controller.signal): Promise<T> => new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const clean = () => { if (timer) { clearTimeout(timer); } signal.removeEventListener('abort', abort); };
        const abort = () => { clean(); reject(abortError()); };
        timer = setTimeout(() => { clean(); reject(new AiBridgeError(timeoutCode, 'Serial monitor did not complete the operation before its deadline.')); }, Math.max(1, milliseconds));
        signal.addEventListener('abort', abort, { once: true });
        work.then(value => { clean(); resolve(value); }, failure => { clean(); reject(failure); });
        if (signal.aborted) { abort(); }
    });
    const delay = (milliseconds: number, signal = controller.signal): Promise<void> => new Promise((resolve, reject) => {
        const clean = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
        const abort = () => { clean(); reject(abortError()); };
        const timer = setTimeout(() => { clean(); resolve(); }, milliseconds);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) { abort(); }
    });
    const command = async (text: string, event: string, timeout = dependencies.commandTimeoutMs ?? 3000,
        signal = controller.signal, cleanup = false): Promise<Record<string, unknown>> => {
        if (cleanup) { if (signal.aborted) { throw abortError(); } } else { check(); }
        if (pending) { throw new AiBridgeError('SERIAL_MONITOR_PROTOCOL', 'Overlapping serial monitor commands are not supported.'); }
        if (responses.length >= 8) { throw new AiBridgeError('SERIAL_MONITOR_PROTOCOL', 'Too many unanswered serial monitor commands.'); }
        let slot!: PendingCommand;
        const response = new Promise<Record<string, unknown>>((resolve, reject) => { slot = { event, resolve, reject }; pending = slot; });
        responses.push(slot);
        try {
            if (!child?.stdin?.writable || childClosed) { throw new Error('Serial monitor input is unavailable.'); }
            child.stdin.write(`${text}\n`, failure => { if (failure) { slot.reject(failure); } });
            return await bounded(response, timeout, 'SERIAL_MONITOR_TIMEOUT', signal);
        } finally { if (pending === slot) { pending = undefined; } }
    };
    const configure = (name: string, value: string, signal = controller.signal, timeout = dependencies.commandTimeoutMs ?? 3000) =>
        command(`CONFIGURE ${name} ${value}`, 'configure', timeout, signal);
    const disconnectError = () => new AiBridgeError('SERIAL_PORT_DISCONNECTED', 'The serial connection closed during reset or capture.');
    const startReconnect = () => {
        if (!stopReason && !resetting && reset.startedAt && !reconnectTask) {
            reconnectTask = reconnect().catch(failure => {
                if (!stopReason) { finish('process_exit', issue(failure, 'SERIAL_RECONNECT_FAILED')); }
            }).finally(() => { reconnectTask = undefined; });
        }
    };
    const disconnectedPort = () => {
        if (closingIntentionally) { disconnected = true; return; }
        if (disconnected) { return; }
        disconnected = true;
        disconnects++;
        gap = true;
        output.discardIncomplete();
        updates.schedule();
        pending?.reject(disconnectError());
        accepting?.reject(disconnectError());
        socket?.destroy();
        if (!stopReason) {
            if (!reset.startedAt) { finish('process_exit', issue(disconnectError())); }
            else { startReconnect(); }
        }
    };
    const objects = new ControlObjects(message => {
        if (message.eventType === 'port_closed') { disconnectedPort(); return; }
        const current = responses[0];
        if (!current || (message.eventType !== current.event && message.eventType !== 'command_error')) {
            if (!stopReason) { finish('process_exit', { code: 'SERIAL_MONITOR_PROTOCOL', message: 'Serial monitor returned an unexpected control response.' }); }
            return;
        }
        responses.shift();
        if (message.error === true || message.eventType === 'command_error') {
            current.reject(new AiBridgeError('SERIAL_MONITOR_ERROR', typeof message.message === 'string' ? message.message.slice(0, 1024) : 'Serial monitor rejected the command.'));
        } else { current.resolve(message); }
    });

    const openPort = async (port: string, signal = controller.signal, timeout = dependencies.commandTimeoutMs ?? 3000) => {
        check();
        validateSerialCapture(port, request.baudRate, request.durationMs, request.maxOutputBytes);
        disconnected = false;
        const accepted = new Promise<net.Socket>((resolve, reject) => { accepting = { resolve, reject }; });
        const address = server?.address();
        if (!address || typeof address === 'string') { throw new Error('Serial capture listener is unavailable.'); }
        try {
            await Promise.all([
                command(`OPEN 127.0.0.1:${address.port} ${port}`, 'open', timeout, signal),
                bounded(accepted, timeout, 'SERIAL_READY_TIMEOUT', signal)
            ]);
            if (disconnected || !socket || socket.destroyed) { throw disconnectError(); }
            connection.finalPort = port;
            connection.readyAt ??= new Date().toISOString();
        } finally { accepting = undefined; }
    };

    async function reconnect(): Promise<void> {
        options.progress?.({ message: 'Waiting for the original serial connection to return; reset will not be repeated...' });
        const remaining = Math.min(dependencies.reconnectTimeoutMs ?? 5000, captureEnd - Date.now());
        if (remaining <= 0) { return; }
        const reconnectEnd = Date.now() + remaining;
        const remainingTime = () => Math.max(1, reconnectEnd - Date.now());
        const reconnectController = new AbortController();
        const abortReconnect = () => reconnectController.abort();
        controller.signal.addEventListener('abort', abortReconnect, { once: true });
        const deadline = setTimeout(abortReconnect, remaining);
        try {
            while (!stopReason) {
                check();
                const candidate = await bounded(options.reconnectPort(reconnectController.signal), remainingTime(), 'SERIAL_RECONNECT_TIMEOUT', reconnectController.signal);
                if (candidate) {
                    const originalAddress = /^COM\d+$/i.test(request.port)
                        ? candidate.toUpperCase() === request.port.toUpperCase()
                        : candidate === request.port;
                    if (!originalAddress) {
                        throw new AiBridgeError('SERIAL_DEVICE_CHANGED', 'Reconnection returned a different serial address; capture will not move to another port.');
                    }
                    // TCP closure can arrive before the helper finishes closing its serial handle.
                    // A CLOSE acknowledgement (or the known already-closed reply) settles that race.
                    closingIntentionally = true;
                    try {
                        await command('CLOSE', 'close', remainingTime(), reconnectController.signal);
                    } catch (failure) {
                        if (!(failure instanceof AiBridgeError && failure.code === 'SERIAL_MONITOR_ERROR' && failure.message === 'port already closed')) { throw failure; }
                    } finally {
                        socket?.destroy();
                        socket = undefined;
                        closingIntentionally = false;
                    }
                    // While closed these update initial modem states only; they never replay the reset.
                    await configure('rts', 'off', reconnectController.signal, remainingTime());
                    await configure('dtr', 'off', reconnectController.signal, remainingTime());
                    await openPort(candidate, reconnectController.signal, remainingTime());
                    mightBeAsserted = false;
                    connection.reconnectCount++;
                    options.progress?.({ message: 'Serial capture resumed; startup output may be incomplete.' });
                    return;
                }
                await delay(100, reconnectController.signal);
            }
        } catch (failure) {
            if (!stopReason && (reconnectController.signal.aborted ||
                failure instanceof AiBridgeError && ['SERIAL_MONITOR_TIMEOUT', 'SERIAL_READY_TIMEOUT'].includes(failure.code))) {
                throw new AiBridgeError('SERIAL_RECONNECT_TIMEOUT', 'The original serial connection did not return within the capture deadline. Startup output may be incomplete.');
            }
            throw failure;
        } finally {
            clearTimeout(deadline);
            controller.signal.removeEventListener('abort', abortReconnect);
            // A bounded command can time out just before the sibling deadline.
            // Always release any outstanding discovery work on the same signal.
            reconnectController.abort();
        }
    }

    options.signal.addEventListener('abort', onAbort, { once: true });
    options.stopSignal?.addEventListener('abort', onStop, { once: true });
    try {
        if (options.signal.aborted) { onAbort(); }
        else if (options.stopSignal?.aborted) { onStop(); }
        check();
        setupTimer = setTimeout(() => finish('process_exit', { code: 'SERIAL_READY_TIMEOUT', message: 'Serial capture was not ready before the setup deadline; reset was not requested.' }), dependencies.setupTimeoutMs ?? 10000);
        contextTimer = setInterval(() => {
            if (stopReason) { return; }
            try { options.assertCurrent(); } catch (failure) { finish('context_changed', issue(failure, 'CONTEXT_CHANGED')); }
        }, 100);
        server = net.createServer(client => {
            if (!accepting || stopReason || client.remoteAddress !== '127.0.0.1') { client.destroy(); return; }
            socket = client;
            client.setNoDelay(true);
            client.on('data', (chunk: Buffer) => {
                if (stopReason || !reset.startedAt || client !== socket) { return; }
                output.append(chunk);
                updates.schedule();
                if (output.received >= request.maxOutputBytes) { outputLimited = true; finish('output_limit'); }
            });
            client.on('error', () => { if (client === socket) { disconnectedPort(); } });
            client.on('close', () => { if (client === socket) { disconnectedPort(); } });
            accepting.resolve(client);
            accepting = undefined;
        });
        server.maxConnections = 1;
        await bounded(new Promise<void>((resolve, reject) => {
            server!.once('error', reject);
            server!.listen(0, '127.0.0.1', () => {
                server!.removeListener('error', reject);
                if (stopReason) { server!.close(); }
                resolve();
            });
        }), dependencies.setupTimeoutMs ?? 10000, 'SERIAL_READY_TIMEOUT');
        server.on('error', failure => finish('process_exit', issue(failure)));
        child = (dependencies.spawn ?? spawn)(options.monitorExecutable, [], { cwd: tmpdir(), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin?.on('error', failure => { if (!stopReason) { finish('process_exit', issue(failure)); } });
        child.stdout?.on('data', (chunk: Buffer) => {
            try { objects.push(chunk); } catch (failure) { finish('process_exit', issue(failure, 'SERIAL_MONITOR_PROTOCOL')); }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr.append(chunk);
            updates.schedule();
            if (stderr.received >= STDERR_LIMIT && !stopReason) {
                stderrLimited = true;
                finish('output_limit', { code: 'SERIAL_DIAGNOSTIC_LIMIT', message: 'Serial monitor diagnostics exceeded the output limit.' });
            }
        });
        child.once('error', failure => finish('process_exit', issue(failure, 'SPAWN_FAILED')));
        child.once('close', (code, signal) => {
            childClosed = true;
            exitCode = code;
            exitSignal = signal;
            closeWait();
            if (!stopReason) { finish('process_exit', { code: 'SERIAL_MONITOR_EXITED', message: 'Serial monitor exited before capture completed.' }); }
        });
        const hello = await command('HELLO 1 "Arduino Maker Workshop"', 'hello');
        if (hello.protocolVersion !== 1) { throw new AiBridgeError('SERIAL_MONITOR_PROTOCOL', 'Serial monitor protocol version is unsupported.'); }
        const description = await command('DESCRIBE', 'describe');
        const descriptor = description.port_description as { protocol?: unknown; configuration_parameters?: Record<string, { value?: unknown }> } | undefined;
        const settings = { baudrate: String(request.baudRate), bits: '8', parity: 'none', stop_bits: '1', dtr: 'off', rts: 'off' };
        if (descriptor?.protocol !== 'serial' || Object.entries(settings).some(([key, value]) => {
            const values = descriptor.configuration_parameters?.[key]?.value;
            return !Array.isArray(values) || !values.includes(value) || (['dtr', 'rts'].includes(key) && !values.includes('on'));
        })) { throw new AiBridgeError('UNSUPPORTED_SERIAL_MONITOR', 'Installed serial monitor does not support the requested baud rate, 8-N-1, and RTS/DTR controls.'); }
        for (const [name, value] of Object.entries(settings)) { await configure(name, value); }
        await openPort(request.port);
        check();
        clearTimeout(setupTimer);
        setupTimer = undefined;
        options.progress?.({ message: 'Serial reader is ready. Sending one ESP32 reset pulse...' });
        check();
        reset.startedAt = new Date().toISOString();
        updates.schedule();
        reset.status = 'uncertain';
        captureEnd = Date.now() + request.durationMs;
        captureTimer = setTimeout(() => finish('duration'), request.durationMs);
        resetting = true;
        const beforeDisconnects = disconnects;
        try {
            mightBeAsserted = true;
            await configure('rts', 'on');
            await configure('dtr', 'off');
            await delay(dependencies.resetPulseMs ?? 200);
            await configure('rts', 'off');
            await configure('dtr', 'off');
            if (disconnected || beforeDisconnects !== disconnects) { throw disconnectError(); }
            mightBeAsserted = false;
            reset.status = 'signal_sent';
            reset.completedAt = new Date().toISOString();
            options.progress?.({ message: 'Reset signal sent. Capturing startup output...' });
        } catch (failure) {
            if (!stopReason && disconnected) {
                error = { code: 'RESET_UNCERTAIN', message: 'The port disconnected during the reset sequence. The reset may have occurred, but its complete control sequence could not be confirmed.' };
            } else { throw failure; }
        } finally { resetting = false; }
        if (disconnected) { startReconnect(); }
        await stopped;
    } catch (failure) {
        if (!stopReason) { finish('process_exit', issue(failure, reset.startedAt ? 'RESET_FAILED' : 'SERIAL_MONITOR_FAILED')); }
    } finally {
        if (!stopReason) { finish('process_exit', { code: 'SERIAL_MONITOR_FAILED', message: 'Serial capture stopped unexpectedly.' }); }
        if (setupTimer) { clearTimeout(setupTimer); }
        if (captureTimer) { clearTimeout(captureTimer); }
        if (contextTimer) { clearInterval(contextTimer); }
        pending?.reject(abortError());
        accepting?.reject(abortError());
        await reconnectTask;
        // Releasing an asserted line is cleanup, never another reset assertion.
        // Consume any late reply to the interrupted command before its release replies.
        if (child?.stdin?.writable && !childClosed) {
            const cleanupController = new AbortController();
            const cleanupTimeout = dependencies.cleanupTimeoutMs ?? 1500;
            const deadline = setTimeout(() => cleanupController.abort(), cleanupTimeout);
            try {
                if (mightBeAsserted) {
                    const beforeDisconnects = disconnects;
                    // Queue both fixed release commands before waiting: a missing reply to
                    // interrupted RTS-on must not prevent the Windows DTR workaround.
                    let rtsReply!: PendingCommand;
                    let dtrReply!: PendingCommand;
                    const released = Promise.all([
                        new Promise<Record<string, unknown>>((resolve, reject) => { rtsReply = { event: 'configure', resolve, reject }; }),
                        new Promise<Record<string, unknown>>((resolve, reject) => { dtrReply = { event: 'configure', resolve, reject }; })
                    ]);
                    responses.push(rtsReply, dtrReply);
                    try {
                        child.stdin.write('CONFIGURE rts off\nCONFIGURE dtr off\n', failure => {
                            if (failure) { rtsReply.reject(failure); dtrReply.reject(failure); }
                        });
                    } catch (failure) {
                        const error = failure instanceof Error ? failure : new Error(String(failure));
                        rtsReply.reject(error);
                        dtrReply.reject(error);
                    }
                    await bounded(released, cleanupTimeout, 'RESET_RELEASE_UNCERTAIN', cleanupController.signal);
                    if (disconnected || beforeDisconnects !== disconnects) { throw disconnectError(); }
                    mightBeAsserted = false;
                }
                closingIntentionally = true;
                try { await command('CLOSE', 'close', cleanupTimeout, cleanupController.signal, true); }
                catch (failure) {
                    if (!(failure instanceof AiBridgeError && failure.code === 'SERIAL_MONITOR_ERROR' && failure.message === 'port already closed')) { throw failure; }
                }
                await command('QUIT', 'quit', cleanupTimeout, cleanupController.signal, true);
            } catch {
                if (mightBeAsserted) {
                    error ??= { code: 'RESET_RELEASE_UNCERTAIN', message: 'Reset may have occurred, but release of the reset control line could not be confirmed.' };
                }
            } finally { clearTimeout(deadline); }
        }
        socket?.destroy();
        if (server) { try { server.close(); } catch { /* Setup may have failed before listen completed. */ } }
        if (child?.pid && !childClosed) {
            const waitClose = (milliseconds: number) => new Promise<boolean>(resolve => {
                const timer = setTimeout(() => resolve(false), milliseconds);
                closed.then(() => { clearTimeout(timer); resolve(true); });
            });
            if (!await waitClose(dependencies.cleanupTimeoutMs ?? 1500)) {
                try { child.kill('SIGKILL'); } catch { /* Failure is reported if closure cannot be confirmed. */ }
                if (!await waitClose(dependencies.cleanupTimeoutMs ?? 1500)) {
                    error ??= { code: 'SERIAL_CLEANUP_FAILED', message: 'Could not confirm that the owned serial monitor stopped and released the port.' };
                }
            }
        }
    }
    options.signal.removeEventListener('abort', onAbort);
    options.stopSignal?.removeEventListener('abort', onStop);
    output.discardIncomplete();
    stderr.discardIncomplete();
    updates.flush();
    if (stopReason === 'user_stop' && options.signal.aborted) { stopReason = 'canceled'; }
    const text = boundedText(output.text(), request.maxOutputBytes, secrets);
    const diagnostic = boundedText(stderr.text(), STDERR_LIMIT, secrets);
    const truncated = outputLimited || output.omitted || text.shortened;
    const notes = [
        'Capture duration starts before the reset pulse and includes reconnection; elapsed time also includes setup and cleanup.',
        'A signal_sent reset means the serial control commands were acknowledged, not that firmware boot or runtime behavior was verified.',
        'No serial data commands were sent. Opening or closing a serial port can itself affect some boards.',
        'A matching serial address and USB metadata do not prove physical board identity or identify the running firmware.'
    ];
    if (gap) { notes.push('The serial connection was interrupted; startup messages may be missing. Reset was not repeated.'); }
    if (output.omitted || stderr.omitted) { notes.push('An unfinished line was omitted to avoid returning a partial credential.'); }
    if (!output.received) { notes.push('No serial text was captured. Silence does not establish successful firmware startup.'); }
    if (reset.status === 'uncertain') { notes.push('Reset may already have occurred; this operation was not retried.'); }
    return {
        schemaVersion: 1, request, status: stopReason === 'canceled' ? 'canceled' : error ? 'failed' : 'success',
        stopReason: stopReason!, output: text.text, stderr: diagnostic.text, receivedBytes: output.received,
        returnedBytes: Buffer.byteLength(text.text), truncated, stderrTruncated: stderrLimited || stderr.omitted || diagnostic.shortened,
        startedAt: new Date(started).toISOString(), completedAt: new Date().toISOString(), durationMs: Date.now() - started,
        exitCode, signal: exitSignal, ...(error ? { error: { code: error.code, message: redactText(error.message, secrets) } } : {}), notes,
        reset, connection, startupOutputMayBeIncomplete: stopReason === 'canceled' || stopReason === 'user_stop' || gap || truncated || Boolean(error) || reset.status !== 'signal_sent'
    };
}
