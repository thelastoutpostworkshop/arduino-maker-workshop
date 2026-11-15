import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import type { Port, SerialMonitorApi, MonitorPortSettings } from '@microsoft/vscode-serial-monitor-api';
import { AiBridgeError } from '../contracts';
import { controlSerialMonitor, type SerialMonitorControlOptions } from '../serialMonitorControl';

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function fixture() {
    const controller = new AbortController();
    const starts: MonitorPortSettings[] = [];
    const stops: string[] = [];
    const background: string[] = [];
    let cleanupCalls = 0;
    let disposalCalls = 0;
    const handle: Port = {
        stopMonitoring: async () => { cleanupCalls++; },
        onClosed: () => ({ dispose: () => { disposalCalls++; } })
    };
    const api = {
        startMonitoringPort: async (settings: MonitorPortSettings) => { starts.push(settings); return handle; },
        stopMonitoringPort: async (port: string) => { stops.push(port); return false; }
    } as unknown as SerialMonitorApi;
    const options: SerialMonitorControlOptions = {
        action: 'start', request: { port: 'com8', baudRate: 115200 }, signal: controller.signal,
        getApi: async () => api, assertCurrent() {}, progress() {},
        discover: async () => ({ detected_ports: [{ port: { address: 'COM8', protocol: 'serial' } }] }),
        backgroundError: message => background.push(message), sensitiveValues: ['hidden-value']
    };
    return { controller, starts, stops, background, handle, api, options,
        cleanupCalls: () => cleanupCalls, disposalCalls: () => disposalCalls };
}

test('visible monitor start uses fixed settings and transfers ownership without retaining client listeners', async () => {
    const f = fixture();
    const task = controlSerialMonitor(f.options);
    const result = await task.result;
    await task.settled;
    assert.equal(result.status, 'success');
    assert.equal(result.monitorState, 'running');
    assert.equal(result.pending, false);
    assert.deepEqual(f.starts, [{ port: 'COM8', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 'one', lineEnding: 'none' }]);
    assert.deepEqual(f.stops, ['COM8']);
    assert.equal(f.disposalCalls(), 1);
    assert.equal(getEventListeners(f.controller.signal, 'abort').length, 0);
    f.controller.abort();
    assert.equal(f.cleanupCalls(), 0);
});

test('visible monitor stop needs no discovery and distinguishes an inactive port', async () => {
    const f = fixture();
    f.options.discover = async () => { throw new Error('Unexpected discovery'); };
    const task = controlSerialMonitor({ ...f.options, action: 'stop', request: { port: 'com8' } });
    const result = await task.result;
    await task.settled;
    assert.equal(result.status, 'success');
    assert.equal(result.monitorState, 'not_running');
    assert.equal(result.baudRate, undefined);
    assert.deepEqual(f.stops, ['COM8']);
    assert.deepEqual(f.starts, []);
});

test('visible monitor rejects unavailable API and invalid discovery before touching any monitor', async () => {
    const cases: [unknown, string][] = [
        [{}, 'INVALID_CLI_OUTPUT'],
        [{ detected_ports: [{ port: { address: 'COM8' } }] }, 'INVALID_CLI_OUTPUT'],
        [{ detected_ports: [] }, 'SERIAL_PORT_NOT_FOUND'],
        [{ detected_ports: [{ port: { address: 'COM8', protocol: 'network' } }] }, 'SERIAL_PORT_NOT_FOUND'],
        [{ detected_ports: [{ port: { address: 'COM8', protocol: 'serial' } }, { port: { address: 'com8', protocol: 'serial' } }] }, 'AMBIGUOUS_SERIAL_PORT']
    ];
    for (const [discovery, code] of cases) {
        const f = fixture();
        f.options.discover = async () => discovery;
        const task = controlSerialMonitor(f.options);
        const result = await task.result;
        await task.settled;
        assert.equal(result.error?.code, code);
        assert.equal(result.pending, false);
        assert.deepEqual(f.stops, []);
        assert.deepEqual(f.starts, []);
    }
    const f = fixture();
    f.options.getApi = async () => undefined;
    const task = controlSerialMonitor(f.options);
    assert.equal((await task.result).error?.code, 'SERIAL_MONITOR_UNAVAILABLE');
    await task.settled;
    assert.deepEqual(f.stops, []);
});

test('visible monitor failures are redacted and a failed stop never proceeds to start', async () => {
    const f = fixture();
    f.api.stopMonitoringPort = async () => { throw new Error('Could not stop: hidden-value'); };
    const task = controlSerialMonitor(f.options);
    const result = await task.result;
    await task.settled;
    assert.equal(result.status, 'failed');
    assert.equal(result.monitorState, 'unknown');
    assert.doesNotMatch(JSON.stringify(result), /hidden-value/);
    assert.deepEqual(f.starts, []);
});

test('visible monitor timeout returns pending and later closes only its own returned handle', async () => {
    const f = fixture();
    const opened = deferred<Port>();
    const cleaning = deferred<void>();
    let cleanupStarted = false;
    let checks = 0;
    f.options.assertCurrent = () => { checks++; };
    f.api.startMonitoringPort = async () => opened.promise;
    f.handle.stopMonitoring = async () => { cleanupStarted = true; await cleaning.promise; };
    const task = controlSerialMonitor(f.options, { timeoutMs: 30, contextPollMs: 5 });
    let settled = false;
    void task.settled.then(() => { settled = true; });
    const result = await task.result;
    assert.equal(result.error?.code, 'SERIAL_MONITOR_TIMEOUT');
    assert.equal(result.pending, true);
    assert.equal(result.monitorState, 'unknown');
    assert.equal(getEventListeners(f.controller.signal, 'abort').length, 0);
    const checksAtTimeout = checks;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(checks, checksAtTimeout, 'No context polling should survive the bounded request result.');
    assert.equal(settled, false);
    opened.resolve(f.handle);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cleanupStarted, true);
    assert.equal(settled, false);
    cleaning.resolve();
    await task.settled;
    assert.equal(settled, true);
    assert.deepEqual(f.stops, ['COM8']);
});

test('visible monitor context revocation compensates a late start and preserves partial uncertainty', async () => {
    const f = fixture();
    const started = deferred<void>();
    const opened = deferred<Port>();
    let trusted = true;
    f.options.assertCurrent = () => { if (!trusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust changed.'); } };
    f.api.startMonitoringPort = async () => { started.resolve(); return opened.promise; };
    const task = controlSerialMonitor(f.options, { contextPollMs: 5 });
    await started.promise;
    trusted = false;
    const result = await task.result;
    assert.equal(result.error?.code, 'WORKSPACE_UNTRUSTED');
    assert.equal(result.pending, true);
    opened.resolve(f.handle);
    await task.settled;
    assert.equal(f.cleanupCalls(), 1);
    assert.equal(f.disposalCalls(), 1);
});

test('visible monitor reports late cleanup failure without retrying or exposing secrets', async () => {
    const f = fixture();
    const started = deferred<void>();
    const opened = deferred<Port>();
    let cleanupAttempts = 0;
    f.api.startMonitoringPort = async () => { started.resolve(); return opened.promise; };
    f.handle.stopMonitoring = async () => { cleanupAttempts++; throw new Error('Cannot close hidden-value'); };
    const task = controlSerialMonitor(f.options);
    await started.promise;
    f.controller.abort();
    assert.equal((await task.result).pending, true);
    opened.resolve(f.handle);
    await task.settled;
    assert.equal(cleanupAttempts, 1);
    assert.equal(f.background.length, 1);
    assert.doesNotMatch(f.background[0], /hidden-value/);
    assert.match(f.background[0], /Could not confirm cleanup/);
});

test('visible monitor refuses a closed handle and cleans it up before reporting completion', async () => {
    const f = fixture();
    f.handle.onClosed = listener => { listener(); return { dispose() {} }; };
    const task = controlSerialMonitor(f.options);
    const result = await task.result;
    await task.settled;
    assert.equal(result.error?.code, 'SERIAL_MONITOR_CLOSED');
    assert.equal(result.monitorState, 'stopped');
    assert.equal(f.cleanupCalls(), 1);
    assert.equal(result.pending, false);
});

test('visible monitor abort during API readiness never invokes a late monitor action', async () => {
    const f = fixture();
    const ready = deferred<SerialMonitorApi>();
    f.options.getApi = () => ready.promise;
    const task = controlSerialMonitor(f.options);
    f.controller.abort();
    assert.equal((await task.result).status, 'canceled');
    await task.settled;
    ready.resolve(f.api);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.starts, []);
    assert.deepEqual(f.stops, []);
});
