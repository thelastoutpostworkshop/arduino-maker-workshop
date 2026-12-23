import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { resetAndCaptureSerial, type ResetSerialCaptureOptions } from '../resetSerialCapture';
import { AiBridgeError } from '../contracts';
import type { SerialCaptureSnapshot } from '../serialCapture';

interface Behavior {
    noControls?: boolean;
    badProtocol?: boolean;
    malformed?: boolean;
    oversizedControl?: boolean;
    openFailure?: boolean;
    noOpenReply?: boolean;
    noSocket?: boolean;
    splitReplies?: boolean;
    output?: string;
    disconnect?: 'during_reset' | 'after_reset';
    silent?: boolean;
    ignoreQuit?: boolean;
    noResetReply?: boolean;
    lateOpenReply?: boolean;
    outputDuringReset?: boolean;
    delayInitialOpenReply?: boolean;
}

function fixture(t: TestContext, behavior: Behavior = {}) {
    const root = fs.realpathSync.native(os.tmpdir());
    const directory = fs.mkdtempSync(path.join(root, 'amw-reset-capture-'));
    const script = path.join(directory, 'monitor.cjs');
    const log = path.join(directory, 'commands.jsonl');
    fs.writeFileSync(script, `
        const net = require('node:net'), fs = require('node:fs'), readline = require('node:readline');
        const behavior = ${JSON.stringify(behavior)};
        const log = ${JSON.stringify(log)};
        const input = readline.createInterface({ input: process.stdin });
        let client, opened = false, resetSeen = false, released = false, disconnected = false, opens = 0;
        function send(value) {
            const text = JSON.stringify(value, null, 2) + '\\n';
            if (behavior.splitReplies) {
                const half = Math.floor(text.length / 2);
                process.stdout.write(text.slice(0, half));
                setTimeout(() => process.stdout.write(text.slice(half)), 1);
            } else process.stdout.write(text);
        }
        function reply(eventType) { send({ eventType, message: 'OK { \\" quoted' }); }
        function disconnect() {
            if (disconnected) return;
            disconnected = true;
            if (client) client.write('before disconnect\\npassword=incomplete-secret');
            setTimeout(() => {
                opened = false;
                client?.destroy();
                send({ eventType: 'port_closed', error: true, message: 'board reset' });
            }, 10);
        }
        input.on('line', line => {
            fs.appendFileSync(log, JSON.stringify(line) + '\\n');
            const [command, key, value] = line.split(' ');
            if (command === 'HELLO') {
                if (behavior.malformed) { process.stdout.write('invalid monitor response\\n'); return; }
                if (behavior.oversizedControl) { process.stdout.write('{"message":"' + 'x'.repeat(40000)); return; }
                send({ eventType: 'hello', message: 'OK', protocolVersion: behavior.badProtocol ? 7 : 1 });
            } else if (command === 'DESCRIBE') {
                const params = { baudrate: ['115200'], bits: ['8'], parity: ['none'], stop_bits: ['1'] };
                if (!behavior.noControls) { params.dtr = ['on', 'off']; params.rts = ['on', 'off']; }
                send({ eventType: 'describe', port_description: { protocol: 'serial', configuration_parameters:
                    Object.fromEntries(Object.entries(params).map(([name, values]) => [name, { value: values }])) } });
            } else if (command === 'CONFIGURE') {
                if (!(behavior.noResetReply && opened && key === 'rts' && value === 'on')) reply('configure');
                if (opened && key === 'rts' && value === 'on') {
                    resetSeen = true;
                    if (behavior.outputDuringReset) client.write(behavior.output ?? 'early boot\\n');
                    if (behavior.disconnect === 'during_reset') setTimeout(disconnect, 2);
                }
                if (opened && resetSeen && key === 'rts' && value === 'off' && !behavior.silent) {
                    released = true;
                    client.write(behavior.output ?? 'boot ready\\npassword=private-capture-secret\\n');
                }
                if (opened && released && key === 'dtr' && value === 'off' && behavior.disconnect === 'after_reset') {
                    setTimeout(disconnect, 20);
                }
            } else if (command === 'OPEN') {
                if (behavior.openFailure) { send({ eventType: 'open', error: true, message: 'port busy' }); return; }
                if (behavior.noSocket) { reply('open'); return; }
                const [host, port] = key.split(':');
                client = net.connect(Number(port), host, () => {
                    opened = true;
                    opens++;
                    if (!behavior.noOpenReply) {
                        if (behavior.lateOpenReply && opens > 1) setTimeout(() => reply('open'), 800);
                        else if (behavior.delayInitialOpenReply && opens === 1) setTimeout(() => reply('open'), 30);
                        else reply('open');
                    }
                    if (opens === 1) client.write('old buffered text before reset\\n');
                    else client.write('reconnected startup\\n');
                });
                client.on('error', () => {});
            } else if (command === 'CLOSE') {
                opened = false;
                client?.destroy();
                reply('close');
            } else if (command === 'QUIT' && !behavior.ignoreQuit) {
                reply('quit');
                input.close();
                client?.destroy();
                setTimeout(() => process.exit(0), 10);
            }
        });
        if (behavior.ignoreQuit) process.on('SIGTERM', () => {});
    `);
    const children: ReturnType<typeof spawn>[] = [];
    t.after(() => {
        for (const child of children) { if (child.exitCode === null && child.signalCode === null) { child.kill(); } }
        assert.equal(path.dirname(directory), root);
        assert.ok(path.basename(directory).startsWith('amw-reset-capture-'));
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const commands = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string) : [];
    const controller = new AbortController();
    const progress: string[] = [];
    let reconnectCalls = 0;
    const run = (overrides: Partial<ResetSerialCaptureOptions> = {}, dependencies = {}) => resetAndCaptureSerial({
        monitorExecutable: 'selected-monitor', request: { port: 'COM8', baudRate: 115200, durationMs: 1000, maxOutputBytes: 4096 },
        signal: controller.signal, assertCurrent: () => {}, progress: value => progress.push(value.message),
        reconnectPort: async () => { reconnectCalls++; return 'COM8'; }, ...overrides
    }, {
        spawn: (_executable, args, options) => {
            assert.deepEqual(args, []);
            assert.equal(options.shell, false);
            assert.equal(options.windowsHide, true);
            const child = spawn(process.execPath, [script], options);
            children.push(child);
            return child;
        },
        setupTimeoutMs: 3000, commandTimeoutMs: 1000, resetPulseMs: 50, reconnectTimeoutMs: 300, cleanupTimeoutMs: 300,
        ...dependencies
    });
    return { run, commands, controller, progress, children, reconnectCalls: () => reconnectCalls };
}

async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
        if (Date.now() >= deadline) { throw new Error('Test condition was not reached.'); }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

const eventRequest = { port: 'COM8', baudRate: 115200, durationMs: 180000, maxOutputBytes: 1024, until: ['boot ready'] };

test('a matching line during reset waits for the release acknowledgments and never reasserts RTS', async t => {
    const f = fixture(t, { outputDuringReset: true, output: 'old\n'.repeat(500) + 'boot ready\nlater\n' });
    const result = await f.run({ request: eventRequest });
    assert.equal(result.status, 'success');
    assert.equal(result.stopReason, 'matched');
    assert.equal(result.matchedEvent, 'boot ready');
    assert.equal(result.reset.status, 'signal_sent');
    assert.equal(result.connection.reconnectCount, 0);
    assert.equal(result.truncated, true);
    assert.match(result.output, /^(old\n)+boot ready\n$/);
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
    assert.deepEqual(f.commands().slice(-4), ['CONFIGURE rts off', 'CONFIGURE dtr off', 'CLOSE', 'QUIT']);
});

test('reset event waits ignore pre-reset output and finish normally on timeout', async t => {
    const f = fixture(t, { delayInitialOpenReply: true, silent: true });
    const result = await f.run({ request: { ...eventRequest, durationMs: 1000, until: ['old buffered text'] } });
    assert.equal(result.status, 'success');
    assert.equal(result.stopReason, 'timeout');
    assert.ok(!('matchedEvent' in result));
    assert.equal(result.output, '');
    assert.equal(result.reset.status, 'signal_sent');
});

test('reset event waits resume on reconnect and omit the partial credential before the gap', async t => {
    const f = fixture(t, { disconnect: 'after_reset' });
    const result = await f.run({ request: { ...eventRequest, until: ['reconnected startup'] } });
    assert.equal(result.status, 'success');
    assert.equal(result.stopReason, 'matched');
    assert.equal(result.matchedEvent, 'reconnected startup');
    assert.equal(result.connection.reconnectCount, 1);
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.match(result.output, /before disconnect\nreconnected startup\n$/);
    assert.doesNotMatch(result.output, /incomplete-secret|private-capture-secret/);
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
});

test('an event wait expiring before reconnect acknowledgment fails even when data already matched', async t => {
    const f = fixture(t, { disconnect: 'after_reset', lateOpenReply: true });
    // OPEN replies 800 ms after reconnect. The capture ends sooner even with a
    // longer reconnect allowance, while the socket has already delivered data.
    const result = await f.run({ request: { ...eventRequest, durationMs: 1000, until: ['reconnected startup'] } },
        { resetPulseMs: 400, reconnectTimeoutMs: 5000 });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'SERIAL_RECONNECT_TIMEOUT');
    assert.equal(result.connection.reconnectCount, 0);
    assert.match(result.output, /reconnected startup/);
    assert.ok(!('matchedEvent' in result));
});

test('user stop before reset capture and during setup never asserts reset', async t => {
    const before = fixture(t);
    const stopped = new AbortController();
    stopped.abort();
    const snapshots: SerialCaptureSnapshot[] = [];
    const initial = await before.run({ stopSignal: stopped.signal, onUpdate: snapshot => snapshots.push(snapshot) });
    assert.equal(initial.status, 'success');
    assert.equal(initial.stopReason, 'user_stop');
    assert.equal(initial.reset.status, 'not_attempted');
    assert.equal(before.children.length, 0);
    assert.equal(snapshots.at(-1)?.captureStartedAt, undefined);

    const setup = fixture(t, { noOpenReply: true });
    const stop = new AbortController();
    const pending = setup.run({ stopSignal: stop.signal });
    await waitFor(() => setup.commands().some(command => command.startsWith('OPEN ')));
    stop.abort();
    const result = await pending;
    assert.equal(result.status, 'success');
    assert.equal(result.stopReason, 'user_stop');
    assert.equal(result.reset.status, 'not_attempted');
    assert.equal(setup.commands().includes('CONFIGURE rts on'), false);
});

test('user stop during reset releases control lines once and preserves partial complete text without claiming reset completion', async t => {
    const f = fixture(t, { delayInitialOpenReply: true, outputDuringReset: true, output: 'early boot\npassword=unfinished' });
    const stop = new AbortController();
    const snapshots: SerialCaptureSnapshot[] = [];
    const result = await f.run({ stopSignal: stop.signal, onUpdate: snapshot => {
        snapshots.push(snapshot);
        if (snapshot.output.includes('early boot')) { stop.abort(); }
    } }, { resetPulseMs: 500 });
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.stopReason, 'user_stop');
    assert.equal(result.reset.status, 'uncertain');
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.equal(result.output, 'early boot\n');
    assert.equal(result.error, undefined);
    assert.equal(snapshots.at(-1)?.captureStartedAt, result.reset.startedAt);
    assert.ok(snapshots.some(snapshot => !snapshot.truncated));
    const commands = f.commands();
    assert.equal(commands.filter(command => command === 'CONFIGURE rts on').length, 1);
    assert.deepEqual(commands.slice(-4), ['CONFIGURE rts off', 'CONFIGURE dtr off', 'CLOSE', 'QUIT']);
});

test('reset live snapshots remain redacted and callback failure cannot interrupt user stop or cleanup', async t => {
    const f = fixture(t, { delayInitialOpenReply: true });
    const stop = new AbortController();
    const snapshots: SerialCaptureSnapshot[] = [];
    const result = await f.run({ stopSignal: stop.signal, onUpdate: snapshot => {
        snapshots.push(snapshot);
        if (snapshot.output.includes('boot ready')) { stop.abort(); }
        throw new Error('closed view');
    } });
    assert.equal(result.status, 'success');
    assert.equal(result.stopReason, 'user_stop');
    assert.equal(result.reset.status, 'signal_sent');
    assert.equal(snapshots.at(-1)?.output, result.output);
    assert.doesNotMatch(JSON.stringify(snapshots), /private-capture-secret|old buffered/);
    assert.ok(snapshots.every(snapshot => !snapshot.output || snapshot.output.endsWith('\n')));
    assert.equal(f.children[0].exitCode, 0);
});

test('user stop while reconnecting preserves the gap and does not synthesize a timeout or repeat reset', async t => {
    const f = fixture(t, { disconnect: 'after_reset' });
    const stop = new AbortController();
    const result = await f.run({ stopSignal: stop.signal, reconnectPort: async () => { stop.abort(); return null; } });
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.stopReason, 'user_stop');
    assert.equal(result.error, undefined);
    assert.match(result.output, /before disconnect/);
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
});

test('external cancellation supersedes user stop and actual reset failures remain failures', async t => {
    const f = fixture(t);
    const stop = new AbortController();
    const result = await f.run({ stopSignal: stop.signal, onUpdate: snapshot => {
        if (snapshot.output.includes('boot ready')) { stop.abort(); f.controller.abort(); }
    } });
    assert.equal(result.status, 'canceled');
    assert.equal(result.stopReason, 'canceled');
    const failed = fixture(t, { disconnect: 'during_reset' });
    const failureStop = new AbortController();
    const failure = await failed.run({ stopSignal: failureStop.signal,
        reconnectPort: async () => { failureStop.abort(); return null; } });
    assert.equal(failure.status, 'failed');
    assert.equal(failure.stopReason, 'user_stop');
    assert.equal(failure.error?.code, 'RESET_UNCERTAIN');
});

test('reset capture confirms reader readiness before one pulse and returns bounded redacted startup text', async t => {
    const f = fixture(t, { splitReplies: true });
    const result = await f.run();
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.stopReason, 'duration');
    assert.equal(result.reset.status, 'signal_sent');
    assert.ok(result.connection.readyAt);
    assert.ok(result.reset.startedAt);
    assert.ok(result.reset.completedAt);
    assert.equal(result.connection.finalPort, 'COM8');
    assert.equal(result.connection.reconnectCount, 0);
    assert.equal(result.startupOutputMayBeIncomplete, false);
    assert.match(result.output, /boot ready/);
    assert.match(result.output, /password=<redacted>/);
    assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(f.progress), /private-capture-secret|old buffered/);
    const commands = f.commands();
    const opened = commands.findIndex(command => command.startsWith('OPEN '));
    const asserted = commands.indexOf('CONFIGURE rts on');
    assert.ok(opened > commands.indexOf('CONFIGURE dtr off'));
    assert.ok(asserted > opened);
    assert.deepEqual(commands.slice(asserted, asserted + 4), ['CONFIGURE rts on', 'CONFIGURE dtr off', 'CONFIGURE rts off', 'CONFIGURE dtr off']);
    assert.equal(commands.filter(command => command === 'CONFIGURE rts on').length, 1);
    assert.equal(f.children[0].exitCode, 0);
});

test('reset capture stops at the byte limit without leaking a partial final credential', async t => {
    const f = fixture(t, { output: 'boot ok\npassword=private-output-value'.repeat(50), outputDuringReset: true });
    const result = await f.run({ request: { port: 'COM8', baudRate: 115200, durationMs: 1000, maxOutputBytes: 1024 } });
    assert.equal(result.stopReason, 'output_limit');
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'RESET_UNCERTAIN');
    assert.equal(result.truncated, true);
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.ok(result.returnedBytes <= 1024);
    assert.doesNotMatch(result.output, /private-output/);
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
});

test('reset capture never asserts reset when readiness, capabilities or control framing fail', async t => {
    for (const behavior of [{ noControls: true }, { badProtocol: true }, { malformed: true }, { oversizedControl: true },
        { openFailure: true }, { noOpenReply: true }, { noSocket: true }]) {
        const f = fixture(t, behavior);
        const result = await f.run({}, { setupTimeoutMs: 300, commandTimeoutMs: 200 });
        assert.equal(result.status, 'failed', JSON.stringify(behavior));
        assert.equal(result.reset.status, 'not_attempted');
        assert.equal(result.reset.startedAt, null);
        assert.equal(f.commands().includes('CONFIGURE rts on'), false);
        assert.ok(f.children[0].exitCode !== null || f.children[0].signalCode !== null, 'The helper must terminate even if graceful protocol cleanup is unavailable.');
    }
});

test('reset capture releases an asserted reset on cancellation and stops its owned monitor', async t => {
    const f = fixture(t, { silent: true });
    const pending = f.run({}, { resetPulseMs: 500 });
    await waitFor(() => f.commands().includes('CONFIGURE rts on'));
    f.controller.abort();
    const result = await pending;
    assert.equal(result.status, 'canceled');
    assert.equal(result.reset.status, 'uncertain');
    const commands = f.commands();
    const remaining = commands.slice(commands.indexOf('CONFIGURE rts on') + 1);
    assert.ok(remaining.includes('CONFIGURE rts off'));
    assert.deepEqual(remaining.slice(-4), ['CONFIGURE rts off', 'CONFIGURE dtr off', 'CLOSE', 'QUIT']);
    assert.equal(f.children[0].exitCode, 0);
});

test('reset capture marks output incomplete when canceled after a confirmed reset signal', async t => {
    const f = fixture(t, { output: 'boot still starting\n' });
    const pending = f.run();
    await waitFor(() => f.progress.some(message => message.startsWith('Reset signal sent.')));
    // Allow the independently delivered data socket to receive the mock startup line.
    await new Promise(resolve => setTimeout(resolve, 20));
    f.controller.abort();
    const result = await pending;
    assert.equal(result.status, 'canceled');
    assert.equal(result.reset.status, 'signal_sent');
    assert.equal(result.connection.reconnectCount, 0);
    assert.equal(result.truncated, false);
    assert.equal(result.error, undefined);
    assert.match(result.output, /boot still starting/);
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.equal(f.children[0].exitCode, 0);
});

test('reset capture reconnects after reset without replaying the pulse and reports the capture gap', async t => {
    const f = fixture(t, { disconnect: 'after_reset' });
    const result = await f.run();
    assert.equal(result.status, 'success', JSON.stringify(result.error));
    assert.equal(result.reset.status, 'signal_sent');
    assert.equal(result.connection.finalPort, 'COM8');
    assert.equal(result.connection.reconnectCount, 1);
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.match(result.output, /reconnected startup/);
    assert.doesNotMatch(result.output, /incomplete-secret/);
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
    assert.equal(f.reconnectCalls(), 1);
});

test('reset capture does not claim a completed signal when the port disconnects during the pulse', async t => {
    const f = fixture(t, { disconnect: 'during_reset' });
    const result = await f.run();
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'RESET_UNCERTAIN');
    assert.equal(result.reset.status, 'uncertain');
    assert.equal(result.reset.completedAt, null);
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.match(result.output, /reconnected startup/);
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
});

test('reset capture bounds reconnect attempts and preserves partial output if the board does not return', async t => {
    const f = fixture(t, { disconnect: 'after_reset' });
    let aborted = false;
    const result = await f.run({ reconnectPort: signal => new Promise(resolve => {
        signal.addEventListener('abort', () => { aborted = true; resolve(null); }, { once: true });
    }) });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'SERIAL_RECONNECT_TIMEOUT');
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.match(result.output, /before disconnect/);
    assert.equal(aborted, true);
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
});

test('reset capture preserves ambiguous target errors from reconnection discovery', async t => {
    const f = fixture(t, { disconnect: 'after_reset' });
    const result = await f.run({ reconnectPort: async () => { throw new AiBridgeError('SERIAL_DEVICE_CHANGED', 'Port metadata changed.'); } });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'SERIAL_DEVICE_CHANGED');
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
});

test('reset capture rejects a different reconnect address before opening another port', async t => {
    const f = fixture(t, { disconnect: 'after_reset' });
    const result = await f.run({ reconnectPort: async () => 'COM9' });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'SERIAL_DEVICE_CHANGED');
    assert.equal(result.connection.finalPort, 'COM8');
    assert.equal(result.connection.reconnectCount, 0);
    assert.equal(f.commands().filter(command => command.startsWith('OPEN ')).length, 1);
});

test('reset capture cannot report success when its capture duration expires while disconnected', async t => {
    const f = fixture(t, { disconnect: 'after_reset' });
    const result = await f.run({ reconnectPort: async () => null }, { reconnectTimeoutMs: 5000 });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'SERIAL_RECONNECT_TIMEOUT');
    assert.equal(result.connection.reconnectCount, 0);
    assert.equal(result.startupOutputMayBeIncomplete, true);
});

test('reset capture bounds reconnection OPEN acknowledgement within the reconnect deadline', async t => {
    const f = fixture(t, { disconnect: 'after_reset', lateOpenReply: true });
    const result = await f.run();
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'SERIAL_RECONNECT_TIMEOUT');
    assert.equal(result.connection.reconnectCount, 0);
    assert.equal(f.commands().filter(command => command === 'CONFIGURE rts on').length, 1);
});

test('reset capture cannot succeed if the duration expires while reset acknowledgement is missing', async t => {
    const f = fixture(t, { noResetReply: true, silent: true });
    const result = await f.run({}, { commandTimeoutMs: 3000 });
    assert.equal(result.status, 'failed');
    assert.equal(result.stopReason, 'duration');
    assert.equal(result.error?.code, 'RESET_UNCERTAIN');
    assert.equal(result.reset.status, 'uncertain');
    assert.equal(result.startupOutputMayBeIncomplete, true);
    assert.ok(f.commands().includes('CONFIGURE rts off'));
    assert.ok(f.commands().slice(f.commands().indexOf('CONFIGURE rts on') + 1).includes('CONFIGURE dtr off'));
});

test('reset capture stops on changed context and force-stops a helper that ignores quit', async t => {
    const f = fixture(t, { ignoreQuit: true, silent: true });
    let changed = false;
    const pending = f.run({ assertCurrent: () => { if (changed) { throw new AiBridgeError('STALE_INPUT', 'Target changed.'); } } }, { cleanupTimeoutMs: 100 });
    // Isolate the periodic capture guard from synchronous reset-command guards.
    // Otherwise either guard can observe the change first, with different stop reasons.
    await waitFor(() => f.progress.some(message => message.startsWith('Reset signal sent.')));
    changed = true;
    const result = await pending;
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'STALE_INPUT');
    assert.equal(result.stopReason, 'context_changed');
    assert.equal(result.reset.status, 'signal_sent');
    assert.ok(f.commands().includes('QUIT'));
    assert.ok(f.children[0].exitCode !== null || f.children[0].signalCode !== null);
});

test('reset capture does not launch a monitor for an already canceled request', async t => {
    const f = fixture(t);
    f.controller.abort();
    const result = await f.run();
    assert.equal(result.status, 'canceled');
    assert.equal(result.reset.status, 'not_attempted');
    assert.equal(f.children.length, 0);
});
