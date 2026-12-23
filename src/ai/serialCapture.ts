import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { type OperationProgress, type SerialCaptureRequest } from './contracts';
import { redactText } from './redaction';
import { validateSerialCapture } from './toolInputs';
import { serialCaptureUpdates } from './serialCaptureUpdates';
import { SerialCaptureBuffer } from './serialCaptureBuffer';
import { serialMonitorArgs, stopSerialMonitorProcess } from './serialMonitorProcess';

export type SerialCaptureStopReason = 'duration' | 'output_limit' | 'matched' | 'timeout' | 'user_stop' | 'canceled' | 'process_exit' | 'context_changed';

export interface SerialCaptureSnapshot {
    output: string;
    stderr: string;
    receivedBytes: number;
    returnedBytes: number;
    truncated: boolean;
    stderrTruncated: boolean;
    captureStartedAt?: string;
}

export interface SerialCaptureResult {
    schemaVersion: 1;
    request: SerialCaptureRequest;
    status: 'success' | 'failed' | 'canceled';
    stopReason: SerialCaptureStopReason;
    matchedEvent?: string;
    output: string;
    stderr: string;
    receivedBytes: number;
    returnedBytes: number;
    truncated: boolean;
    stderrTruncated: boolean;
    startedAt: string;
    completedAt: string;
    durationMs: number;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    error?: { code: string; message: string };
    notes: string[];
}

export interface SerialCaptureOptions {
    executable: string;
    request: SerialCaptureRequest;
    signal: AbortSignal;
    stopSignal?: AbortSignal;
    onUpdate?: (snapshot: SerialCaptureSnapshot) => void;
    sensitiveValues?: readonly string[];
    assertCurrent: () => void;
    progress?: (value: OperationProgress) => void;
}

interface SerialCaptureDependencies {
    spawn?: (executable: string, args: string[], options: SpawnOptions) => ChildProcess;
}

const STDERR_LIMIT = 8 * 1024;
const CONTEXT_CHECK_MS = 100;

/**
 * Read one bounded serial transcript. CLI monitor ends on stdin EOF, so its pipe
 * stays open without ever receiving bytes. Every return waits for process close.
 * The quiet CLI has no readiness event: the deadline includes startup and no
 * result claims that silent firmware was successfully connected.
 */
export async function captureSerialOutput(
    options: SerialCaptureOptions,
    dependencies: SerialCaptureDependencies = {}
): Promise<SerialCaptureResult> {
    const request = validateSerialCapture(options.request.port, options.request.baudRate, options.request.durationMs, options.request.maxOutputBytes, options.request.until);
    const startedAt = Date.now();
    const secrets = options.sensitiveValues ?? [];
    const stdout = new SerialCaptureBuffer(request.maxOutputBytes, secrets, request.until);
    const stderr = new SerialCaptureBuffer(STDERR_LIMIT, secrets);
    let stopReason: SerialCaptureStopReason | undefined;
    let error: SerialCaptureResult['error'];
    let outputLimited = false;
    let stderrLimited = false;
    let captureStartedAt: string | undefined;
    const updates = serialCaptureUpdates(options.onUpdate, () => {
        const output = stdout.snapshot();
        const diagnostic = stderr.snapshot();
        return { output: output.text, stderr: diagnostic.text, receivedBytes: stdout.received,
            returnedBytes: Buffer.byteLength(output.text),
            truncated: outputLimited || output.truncated || stdout.omitted || (stopReason === 'process_exit' && stdout.hasIncompleteLine),
            stderrTruncated: stderrLimited || diagnostic.truncated || stderr.omitted || (stopReason === 'process_exit' && stderr.hasIncompleteLine),
            ...(captureStartedAt ? { captureStartedAt } : {}) };
    });

    const result = (exitCode: number | null, signal: NodeJS.Signals | null): SerialCaptureResult => {
        // A bounded stop can split a credential across OS chunks. Discard its
        // unfinished final line before applying the common credential redactor.
        if (request.until || stopReason !== 'process_exit' || outputLimited) { stdout.discardIncomplete(); }
        if (stopReason !== 'process_exit' || stderrLimited) { stderr.discardIncomplete(); }
        updates.flush();
        if (options.signal.aborted && (stopReason === 'user_stop' || stopReason === 'matched' || stopReason === 'timeout')) {
            stopReason = 'canceled';
        }
        const completedAt = Date.now();
        const reason = stopReason ?? 'process_exit';
        const output = stdout.snapshot(true);
        const diagnostic = stderr.snapshot(true);
        const notes = [
            'Capture timing includes Arduino CLI startup and shutdown; the CLI does not report when the port becomes ready.',
            'Opening a serial port may reset the board. No serial commands were sent, and this capture does not verify which firmware is running.'
        ];
        stdout.addEventNotes(notes);
        if (!stdout.received) { notes.push('No serial data was received. A silent capture does not confirm that the port opened successfully.'); }
        if (stdout.omitted || stderr.omitted) { notes.push('An unfinished final line was omitted to avoid returning a partial credential.'); }
        return {
            schemaVersion: 1, request, status: reason === 'canceled' ? 'canceled' : error || reason === 'context_changed' || reason === 'process_exit' ? 'failed' : 'success',
            stopReason: reason, output: output.text, stderr: diagnostic.text,
            ...(reason === 'matched' ? { matchedEvent: stdout.matchedEvent } : {}),
            receivedBytes: stdout.received, returnedBytes: Buffer.byteLength(output.text, 'utf8'),
            truncated: outputLimited || stdout.omitted || output.truncated,
            stderrTruncated: stderrLimited || stderr.omitted || diagnostic.truncated,
            startedAt: new Date(startedAt).toISOString(), completedAt: new Date(completedAt).toISOString(),
            durationMs: completedAt - startedAt, exitCode, signal,
            ...(error ? { error: { code: error.code, message: redactText(error.message, secrets) } } : {}), notes
        };
    };

    if (options.signal.aborted) {
        stopReason = 'canceled';
        return result(null, null);
    }
    if (options.stopSignal?.aborted) { stopReason = 'user_stop'; return result(null, null); }
    try {
        options.assertCurrent();
        options.progress?.({ message: `Capturing serial output from ${request.port} at ${request.baudRate} baud.` });
    } catch (failure) {
        stopReason = 'context_changed';
        error = {
            code: failure instanceof Error && 'code' in failure ? String(failure.code) : 'CONTEXT_CHANGED',
            message: failure instanceof Error ? failure.message : String(failure)
        };
        return result(null, null);
    }
    if (options.signal.aborted) {
        stopReason = 'canceled';
        return result(null, null);
    }
    if (options.stopSignal?.aborted) { stopReason = 'user_stop'; return result(null, null); }

    return new Promise((resolve) => {
        let child: ChildProcess;
        let captureCwd: string | undefined;
        let closed = false;
        let deadline: NodeJS.Timeout | undefined;
        let contextTimer: NodeJS.Timeout | undefined;
        let treeKillCompleted: Promise<boolean> | undefined;
        const cleanup = () => {
            options.signal.removeEventListener('abort', onAbort);
            options.stopSignal?.removeEventListener('abort', onStop);
            if (deadline) { clearTimeout(deadline); }
            if (contextTimer) { clearInterval(contextTimer); }
        };
        const removeWorkingDirectory = () => {
            // Only remove the empty directory created for this invocation. Never
            // recursively delete an externally selected directory or its files.
            if (captureCwd) { try { rmdirSync(captureCwd); } catch { /* Preserve anything unexpectedly created there. */ } }
        };
        const stop = (reason: SerialCaptureStopReason) => {
            if (reason === 'canceled' && stopReason === 'user_stop') { stopReason = 'canceled'; }
            if (closed || stopReason) { return; }
            if (reason === 'user_stop' && (child.exitCode !== null || child.signalCode !== null)) {
                stopReason = 'process_exit';
                error ??= { code: 'SERIAL_MONITOR_EXITED', message: 'Serial monitor exited before the requested capture ended. The port may be unavailable, busy, or disconnected.' };
                return;
            }
            stopReason = reason;
            // Keep stdin open until teardown. Closing it first can let the CLI
            // parent exit before Windows taskkill has located monitor children.
            treeKillCompleted = stopSerialMonitorProcess(child);
        };
        const onAbort = () => stop('canceled');
        const onStop = () => stop('user_stop');
        const checkContext = () => {
            if (closed || stopReason) { return; }
            try { options.assertCurrent(); } catch (failure) {
                error = {
                    code: failure instanceof Error && 'code' in failure ? String(failure.code) : 'CONTEXT_CHANGED',
                    message: failure instanceof Error ? failure.message : String(failure)
                };
                stop('context_changed');
            }
        };

        try {
            captureCwd = mkdtempSync(path.join(tmpdir(), 'amw-serial-capture-'));
            captureStartedAt = new Date().toISOString();
            updates.schedule();
            child = (dependencies.spawn ?? spawn)(options.executable, serialMonitorArgs(request), {
                // Do not inherit sketch.yaml defaults or initialize its profile.
                cwd: captureCwd, windowsHide: true, shell: false,
                detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
            });
        } catch (failure) {
            error = { code: 'SPAWN_FAILED', message: failure instanceof Error ? failure.message : String(failure) };
            cleanup();
            removeWorkingDirectory();
            resolve(result(null, null));
            return;
        }
        child.stdin?.on('error', () => { /* Closing the child also closes its unused input pipe. */ });
        child.stdout?.on('data', (chunk: Buffer) => {
            if (stopReason) { return; }
            const reason = stdout.append(chunk);
            updates.schedule();
            if (reason === 'output_limit') { outputLimited = true; }
            if (reason) { stop(reason); }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            if (stopReason) { return; }
            stderr.append(chunk);
            updates.schedule();
            if (stderr.received >= STDERR_LIMIT) {
                stderrLimited = true;
                if (!stopReason) {
                    error = { code: 'SERIAL_DIAGNOSTIC_LIMIT', message: 'Serial monitor diagnostics exceeded the bounded output limit.' };
                    stop('output_limit');
                }
            }
        });
        child.on('error', (failure: NodeJS.ErrnoException) => {
            error ??= { code: failure.code || 'SPAWN_FAILED', message: failure.message };
        });
        child.on('close', async (code, signal) => {
            closed = true;
            child.stdin?.destroy();
            if (!stopReason) {
                stopReason = 'process_exit';
                error ??= { code: 'SERIAL_MONITOR_EXITED', message: 'Serial monitor exited before the requested capture ended. The port may be unavailable, busy, or disconnected.' };
            }
            if (await treeKillCompleted === false) {
                error ??= { code: 'SERIAL_CLEANUP_FAILED', message: 'Could not confirm serial monitor process-tree termination.' };
            }
            cleanup();
            removeWorkingDirectory();
            resolve(result(child.pid ? code : null, signal));
        });
        options.signal.addEventListener('abort', onAbort, { once: true });
        options.stopSignal?.addEventListener('abort', onStop, { once: true });
        contextTimer = setInterval(checkContext, CONTEXT_CHECK_MS);
        contextTimer.unref();
        deadline = setTimeout(() => stop(request.until ? 'timeout' : 'duration'), Math.max(0, request.durationMs - (Date.now() - startedAt)));
        if (options.signal.aborted) { onAbort(); }
        else if (options.stopSignal?.aborted) { onStop(); }
    });
}
