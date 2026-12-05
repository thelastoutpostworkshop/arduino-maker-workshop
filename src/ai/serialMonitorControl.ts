import type { MonitorPortSettings, SerialMonitorApi, Port } from '@microsoft/vscode-serial-monitor-api';
import { AiBridgeError, type OperationProgress, type SerialMonitorResult, type SerialMonitorStartRequest, type SerialMonitorStopRequest } from './contracts';
import { redactText } from './redaction';
import { validateSerialMonitorStart, validateSerialMonitorStop } from './toolInputs';

interface CommonOptions {
    signal: AbortSignal;
    assertCurrent(): void;
    getApi(): Promise<SerialMonitorApi | undefined>;
    discover(signal: AbortSignal): Promise<unknown>;
    progress(value: OperationProgress): void;
    sensitiveValues?: readonly string[];
    backgroundError?(message: string): void;
}

export type SerialMonitorControlOptions = CommonOptions & (
    { action: 'start'; request: SerialMonitorStartRequest } |
    { action: 'stop'; request: SerialMonitorStopRequest }
);

/** The result is bounded, while settlement includes uncancelable API calls and late-start cleanup. */
export interface SerialMonitorControl {
    result: Promise<SerialMonitorResult>;
    settled: Promise<void>;
}

function detectedPort(value: unknown, requested: string): string {
    const discovery = value as { error?: unknown; success?: unknown; detected_ports?: { port?: { address?: unknown; protocol?: unknown } }[] } | null;
    const ports = discovery?.detected_ports;
    if (!discovery || discovery.error || discovery.success === false || !Array.isArray(ports) || ports.length > 256) {
        throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Port discovery did not return a valid serial port list.');
    }
    const same = (address: string) => /^COM[1-9][0-9]*$/i.test(requested)
        ? address.toUpperCase() === requested.toUpperCase() : address === requested;
    const matching: string[] = [];
    for (const entry of ports) {
        if (!entry?.port || typeof entry.port.address !== 'string' || typeof entry.port.protocol !== 'string') {
            throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Port discovery returned malformed port information.');
        }
        if (same(entry.port.address)) {
            if (entry.port.protocol !== 'serial') {
                throw new AiBridgeError('SERIAL_PORT_NOT_FOUND', 'The requested address is not a connected local serial port.');
            }
            matching.push(validateSerialMonitorStop(entry.port.address).port);
        }
    }
    if (matching.length > 1) { throw new AiBridgeError('AMBIGUOUS_SERIAL_PORT', 'Port discovery returned the requested serial address more than once.'); }
    if (!matching.length) { throw new AiBridgeError('SERIAL_PORT_NOT_FOUND', 'The requested serial port is not connected. List ports again before starting Serial Monitor.'); }
    return matching[0];
}

export function controlSerialMonitor(options: SerialMonitorControlOptions, timing: { timeoutMs?: number; contextPollMs?: number } = {}): SerialMonitorControl {
    const request = options.action === 'start'
        ? validateSerialMonitorStart(options.request.port, options.request.baudRate)
        : validateSerialMonitorStop(options.request.port);
    const started = Date.now();
    const controller = new AbortController();
    let failure: AiBridgeError | undefined;
    let port = /^COM[1-9][0-9]*$/i.test(request.port) ? request.port.toUpperCase() : request.port;
    let monitorState: SerialMonitorResult['monitorState'] = 'unknown';
    let finished = false;
    let settled = false;
    let transferred = false;
    let opened: Port | undefined;
    let closingSubscription: { dispose(): void } | undefined;
    const notes: string[] = [];
    let resolveResult!: (value: SerialMonitorResult) => void;
    const result = new Promise<SerialMonitorResult>(resolve => { resolveResult = resolve; });
    const sanitize = (message: string) => redactText(message, options.sensitiveValues ?? []).slice(0, 2048);
    const finish = () => {
        if (finished) { return; }
        finished = true;
        clearTimeout(deadline);
        clearInterval(context);
        options.signal.removeEventListener('abort', cancel);
        const resultNotes = [...notes];
        if (!settled) {
            resultNotes.push('Serial Monitor is still completing the request. Other Arduino operations in this window remain blocked until it settles. Cleanup will attempt to close any monitor opened by a canceled or timed-out start when its API returns.');
        }
        if (options.action === 'start') {
            resultNotes.push('Serial Monitor displays output in VS Code; this result does not capture its text or verify the running firmware. Opening or closing a serial port can reset some boards.');
            if (transferred) { resultNotes.push('Serial Monitor remains open after this request. Stop it with stop_serial_monitor or in VS Code when finished.'); }
        }
        resolveResult({ schemaVersion: 1, action: options.action, status: failure ? failure.code === 'CANCELED' ? 'canceled' : 'failed' : 'success',
            port, ...(options.action === 'start' ? { baudRate: options.request.baudRate } : {}), monitorState, pending: !settled,
            startedAt: new Date(started).toISOString(), completedAt: new Date().toISOString(), durationMs: Date.now() - started,
            ...(failure ? { error: { code: failure.code, message: sanitize(failure.message) } } : {}), notes: resultNotes });
    };
    const fail = (error: unknown, code = 'SERIAL_MONITOR_FAILED') => {
        failure ??= error instanceof AiBridgeError ? error : new AiBridgeError(code, error instanceof Error ? error.message : String(error));
        controller.abort();
    };
    const check = () => {
        if (failure) { throw failure; }
        if (options.signal.aborted) { throw new AiBridgeError('CANCELED', 'Serial Monitor request was canceled.'); }
        options.assertCurrent();
    };
    const cancel = () => {
        if (transferred || finished) { return; }
        fail(new AiBridgeError('CANCELED', 'Serial Monitor request was canceled.'));
        finish();
    };
    const abortablePreparation = <T>(work: Promise<T>) => new Promise<T>((resolve, reject) => {
        const abort = () => { controller.signal.removeEventListener('abort', abort); reject(failure ?? new AiBridgeError('CANCELED', 'Serial Monitor preparation was canceled.')); };
        controller.signal.addEventListener('abort', abort, { once: true });
        work.then(value => { controller.signal.removeEventListener('abort', abort); resolve(value); },
            error => { controller.signal.removeEventListener('abort', abort); reject(error); });
        if (controller.signal.aborted) { abort(); }
    });
    options.signal.addEventListener('abort', cancel, { once: true });
    const deadline = setTimeout(() => {
        if (finished) { return; }
        fail(new AiBridgeError('SERIAL_MONITOR_TIMEOUT', 'Serial Monitor did not finish this request within 30 seconds.'));
        finish();
    }, timing.timeoutMs ?? 30000);
    const context = setInterval(() => {
        if (finished) { return; }
        try { check(); } catch (error) { fail(error); finish(); }
    }, timing.contextPollMs ?? 100);

    const settlement = (async () => {
        try {
            check();
            const api = await abortablePreparation(options.getApi());
            check();
            if (!api) { throw new AiBridgeError('SERIAL_MONITOR_UNAVAILABLE', 'The Microsoft Serial Monitor extension is unavailable. Install or enable it in VS Code before starting or stopping its monitor.'); }
            if (options.action === 'start') {
                options.progress({ message: 'Checking the requested serial port...' });
                port = detectedPort(await options.discover(controller.signal), request.port);
                check();
            }
            options.progress({ message: options.action === 'start' ? 'Preparing the visible Serial Monitor...' : 'Stopping the requested Serial Monitor...' });
            check();
            // These API calls have no cancellation parameter. Keep settlement pending
            // until each finishes, even if the bounded result was already returned.
            const wasMonitoring = await api.stopMonitoringPort(port);
            monitorState = wasMonitoring ? 'stopped' : 'not_running';
            if (options.action === 'start' && wasMonitoring) { notes.push('The existing monitor on this port was stopped to apply the requested settings.'); }
            check();
            if (options.action === 'start') {
                options.progress({ message: 'Opening Serial Monitor in VS Code...' });
                check();
                monitorState = 'unknown';
                opened = await api.startMonitoringPort({ port, baudRate: options.request.baudRate,
                    dataBits: 8, parity: 'none', stopBits: 'one', lineEnding: 'none' } as MonitorPortSettings);
                if (!opened || typeof opened.stopMonitoring !== 'function' || typeof opened.onClosed !== 'function') {
                    throw new AiBridgeError('SERIAL_MONITOR_INVALID', 'Serial Monitor did not return a usable port handle. Its current state is unknown.');
                }
                let closed = false;
                closingSubscription = opened.onClosed(() => { closed = true; monitorState = 'stopped'; });
                check();
                if (closed) { throw new AiBridgeError('SERIAL_MONITOR_CLOSED', 'Serial Monitor closed before the start request completed.'); }
                monitorState = 'running';
                transferred = true;
            }
        } catch (error) {
            fail(error);
            if (opened && !transferred && typeof opened.stopMonitoring === 'function') {
                monitorState = 'unknown';
                try { await opened.stopMonitoring(); monitorState = 'stopped'; }
                catch (cleanupError) {
                    const message = `Could not confirm cleanup of the opened Serial Monitor: ${sanitize(cleanupError instanceof Error ? cleanupError.message : String(cleanupError))}`;
                    notes.push(message);
                    options.backgroundError?.(message);
                }
            }
        } finally {
            settled = true;
            clearTimeout(deadline);
            clearInterval(context);
            options.signal.removeEventListener('abort', cancel);
            closingSubscription?.dispose();
            finish();
        }
    })();
    return { result, settled: settlement };
}
