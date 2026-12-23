import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { AiBridgeError, type AiIssue, type FirmwareTestRequest, type OperationProgress } from './contracts';
import { receiveLines } from './ipcServer';
import { redactForAssistant, redactText } from './redaction';
import { serialMonitorArgs, stopSerialMonitorProcess } from './serialMonitorProcess';
import { FIRMWARE_ID_PATTERN, validateFirmwareTestRequest } from './toolInputs';

const idPattern = new RegExp(FIRMWARE_ID_PATTERN);
const MAX_LINE_BYTES = 8192;
type Metrics = Record<string, string | boolean | number>;
interface Ready {
    firmware: string;
    build: string;
    boot?: string;
    tests: string[];
}
interface Outcome {
    name: string;
    status: 'passed' | 'failed' | 'skipped';
    durationMs: number;
    metrics: Metrics;
    message?: string;
}

export interface FirmwareTestResult {
    schemaVersion: 1;
    port: string;
    baudRate: number;
    status: 'success' | 'failed' | 'canceled';
    firmware?: string;
    build?: string;
    tests: string[];
    results: Outcome[];
    counts: Record<Outcome['status'], number>;
    complete: boolean;
    durationMs: number;
    startedAt: string;
    completedAt: string;
    error?: AiIssue;
    notes: string[];
}

export interface FirmwareTestOptions {
    executable: string;
    request: FirmwareTestRequest;
    signal: AbortSignal;
    sensitiveValues: readonly string[];
    assertCurrent: () => void;
    progress: (value: OperationProgress) => void;
    onLine: (text: string) => void;
}

interface Dependencies {
    spawn?: (executable: string, args: string[], options: SpawnOptions) => ChildProcess;
}

function identifier(value: unknown): value is string {
    return typeof value === 'string' && idPattern.test(value);
}

function parseReady(message: Record<string, unknown>): Ready {
    const { amw, firmware, build, boot, tests } = message;
    if (amw !== 1 || !identifier(firmware) || !identifier(build) || (boot !== undefined && !identifier(boot)) ||
        !Array.isArray(tests) || tests.length > 64 || !tests.every(identifier) || new Set(tests).size !== tests.length) {
        throw new AiBridgeError('FIRMWARE_PROTOCOL', 'Expected an AMW v1 ready announcement with valid firmware, build and test names.');
    }
    return { firmware, build, boot, tests };
}

function parseResponse(message: Record<string, unknown>, secrets: readonly string[]): Pick<Outcome, 'status' | 'metrics' | 'message'> {
    const { amw, status, metrics = {}, message: detail } = message;
    if (amw !== 1 || (status !== 'passed' && status !== 'failed' && status !== 'skipped') ||
        (detail !== undefined && (typeof detail !== 'string' || detail.length > 512)) ||
        !metrics || typeof metrics !== 'object' || Array.isArray(metrics) || Object.keys(metrics).length > 32 ||
        Object.entries(metrics).some(([key, value]) => !identifier(key) || key === 'constructor' || key === 'prototype' ||
            !(typeof value === 'boolean' || Number.isFinite(value) || (typeof value === 'string' && value.length <= 256)))) {
        throw new AiBridgeError('FIRMWARE_PROTOCOL', 'The matching test reply has an invalid status, message or metrics.');
    }
    const clean = redactForAssistant(metrics, secrets) as Metrics;
    for (const [key, value] of Object.entries(clean)) {
        if (redactText(key, secrets) !== key) { delete clean[key]; }
        else if (typeof value === 'string' && value.length > 256) { clean[key] = '<redacted>'; }
    }
    return { status, metrics: clean, ...(detail ? { message: redactText(detail, secrets).slice(0, 512) } : {}) };
}

/** One monitor and at most one outstanding command. Never reconnect or retry a write. */
export async function runFirmwareTests(options: FirmwareTestOptions, dependencies: Dependencies = {}): Promise<FirmwareTestResult> {
    const request = validateFirmwareTestRequest(options.request);
    const { signal, sensitiveValues: secrets } = options;
    const started = Date.now();
    const deadline = started + request.timeoutMs;
    const results: Outcome[] = [];
    let ready: Ready | undefined;
    let pending: { id: string; name: string; started: number } | undefined;
    let error: AiIssue | undefined;
    const guard = () => {
        options.assertCurrent();
        if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Firmware test request was canceled.'); }
        if (Date.now() >= deadline) { throw new AiBridgeError('FIRMWARE_TIMEOUT', 'Timed out waiting for the firmware handshake or a matching test reply.'); }
    };
    const log = (direction: 'TX' | 'RX', value: object) => {
        // Publish only known protocol fields. Ordinary serial logs are neither
        // forwarded nor stored, and progress never includes serial payloads.
        try { options.onLine(direction + ' ' + JSON.stringify(redactForAssistant(value, secrets))); }
        catch { /* A disposed output channel cannot affect an in-flight test. */ }
    };
    guard();
    options.progress({ message: 'Waiting for a firmware test announcement...' });
    guard();
    const cwd = mkdtempSync(path.join(tmpdir(), 'amw-firmware-tests-'));
    try {
        const child = (dependencies.spawn ?? spawn)(options.executable, serialMonitorArgs(request), {
            // A fresh directory prevents sketch.yaml from overriding monitor defaults.
            cwd, windowsHide: true, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
        });
        await new Promise<void>(resolve => {
            let stopping = false;
            let teardown: Promise<boolean> | undefined;
            const stop = (failure?: unknown) => {
                if (stopping) { return; }
                stopping = true;
                if (failure) {
                    error = failure instanceof AiBridgeError
                        ? { code: failure.code, message: redactText(failure.message, secrets).slice(0, 1024) }
                        : { code: 'FIRMWARE_TEST_FAILED', message: 'The firmware test session was interrupted.' };
                }
                teardown = stopSerialMonitorProcess(child);
            };
            const abort = () => stop(new AiBridgeError('CANCELED', 'Firmware test request was canceled.'));
            const check = () => {
                if (!stopping) { try { guard(); } catch (failure) { stop(failure); } }
            };
            const writeFailed = () => stop(new AiBridgeError('FIRMWARE_WRITE_FAILED', 'The serial monitor could not send the test request.'));
            const dispatch = () => {
                if (stopping || pending) { return; }
                try {
                    const test = request.tests[results.length];
                    const command = { amw: 1, id: randomUUID(), command: 'test', name: test.name, params: test.params ?? {} };
                    const line = JSON.stringify(command) + '\n';
                    options.progress({ message: 'Running firmware test ' + (results.length + 1) + ' of ' + request.tests.length + '...' });
                    if (!child.stdin?.writable || child.exitCode !== null || child.signalCode !== null) { writeFailed(); return; }
                    guard();
                    pending = { id: command.id, name: test.name, started: Date.now() };
                    child.stdin.write(line, failure => { if (failure) { writeFailed(); } });
                    log('TX', command);
                } catch (failure) { stop(failure); }
            };
            const receive = (line: string) => {
                if (stopping || !line.trimStart().startsWith('{')) { return; }
                let message: Record<string, unknown>;
                try { message = JSON.parse(line); } catch { return; }
                if (!Object.hasOwn(message, 'amw')) { return; }
                try {
                    if (message.type === 'ready') {
                        const announced = parseReady(message);
                        if (ready) {
                            // Unchanged periodic beacons never trigger another send.
                            if (ready.firmware !== announced.firmware || ready.build !== announced.build || ready.boot !== announced.boot ||
                                ready.tests.length !== announced.tests.length || ready.tests.some(name => !announced.tests.includes(name))) {
                                throw new AiBridgeError('FIRMWARE_CHANGED', 'The firmware identity, boot or test list changed during testing.');
                            }
                            return;
                        }
                        ready = announced;
                        log('RX', ready);
                        if (!request.tests.length) { stop(); return; }
                        if (ready.firmware !== request.firmware || ready.build !== request.build) {
                            throw new AiBridgeError('FIRMWARE_MISMATCH', 'The announced firmware or build did not match the requested identity.');
                        }
                        if (request.tests.some(test => !announced.tests.includes(test.name))) {
                            throw new AiBridgeError('FIRMWARE_TEST_UNAVAILABLE', 'The firmware did not advertise every requested test. No test was sent.');
                        }
                        // Drain complete lines already in this chunk before writing.
                        queueMicrotask(dispatch);
                        return;
                    }
                    // Ignore unrelated JSON, stale responses and echoed commands.
                    if (!pending || message.id !== pending.id || message.command === 'test') { return; }
                    guard();
                    const outcome = { name: pending.name, durationMs: Date.now() - pending.started, ...parseResponse(message, secrets) };
                    log('RX', { id: pending.id, ...outcome });
                    pending = undefined;
                    results.push({ ...outcome, name: redactText(outcome.name, secrets) });
                    if (results.length === request.tests.length) { stop(); }
                    else { queueMicrotask(dispatch); }
                } catch (failure) { stop(failure); }
            };
            const timeout = setTimeout(() => stop(new AiBridgeError('FIRMWARE_TIMEOUT', ready
                ? 'Timed out waiting for a matching test reply.' : 'Timed out waiting for the firmware test announcement.')), Math.max(0, deadline - Date.now()));
            const context = setInterval(check, 100);
            let diagnosticBytes = 0;
            signal.addEventListener('abort', abort, { once: true });
            child.stdin?.on('error', writeFailed);
            child.stdout?.on('error', stop);
            child.stderr?.on('error', stop);
            child.stderr?.on('data', (chunk: Buffer) => {
                diagnosticBytes += chunk.length;
                if (diagnosticBytes > MAX_LINE_BYTES) { stop(new AiBridgeError('SERIAL_DIAGNOSTIC_LIMIT', 'Serial monitor diagnostics exceeded 8 KiB.')); }
            });
            child.once('error', () => stop(new AiBridgeError('SERIAL_MONITOR_FAILED', 'Failed to start or control Arduino CLI monitor.')));
            child.once('close', async () => {
                clearTimeout(timeout);
                clearInterval(context);
                signal.removeEventListener('abort', abort);
                child.stdin?.destroy();
                stopping = true;
                if (!teardown) { error = { code: 'SERIAL_MONITOR_EXITED', message: 'The monitor exited before completion. The port may be unavailable or disconnected.' }; }
                else if (!await teardown) { error ??= { code: 'SERIAL_CLEANUP_FAILED', message: 'Could not confirm serial monitor process-tree termination.' }; }
                resolve();
            });
            if (child.stdout) {
                receiveLines(child.stdout, MAX_LINE_BYTES, receive,
                    () => stop(new AiBridgeError('FIRMWARE_LINE_LIMIT', 'A serial line exceeded 8 KiB.')));
            }
            check();
        });
    } finally {
        try { rmdirSync(cwd); } catch { /* Preserve any unexpected files. */ }
    }
    const counts = { passed: 0, failed: 0, skipped: 0 };
    for (const outcome of results) { counts[outcome.status]++; }
    const notes = ['Firmware identity and test outcomes are self-reported by the device.'];
    if (pending) { notes.push('The last command may have executed. No commands were retried.'); }
    if (counts.failed) { error ??= { code: 'FIRMWARE_TEST_FAILED', message: 'One or more tests reported a failure.' }; }
    if (signal.aborted) { error = { code: 'CANCELED', message: 'Firmware test request was canceled.' }; }
    const completed = Date.now();
    return {
        schemaVersion: 1, port: request.port, baudRate: request.baudRate,
        status: error?.code === 'CANCELED' ? 'canceled' : error ? 'failed' : 'success',
        ...(ready ? { firmware: redactText(ready.firmware, secrets), build: redactText(ready.build, secrets) } : {}),
        tests: ready?.tests.map(name => redactText(name, secrets)) ?? [], results, counts,
        complete: Boolean(ready) && request.tests.length === results.length,
        startedAt: new Date(started).toISOString(), completedAt: new Date(completed).toISOString(),
        durationMs: completed - started, ...(error ? { error } : {}), notes,
    };
}
