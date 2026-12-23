import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { test, type TestContext } from 'node:test';
import { AiBridgeError, type FirmwareTestRequest } from '../contracts';
import { runFirmwareTests, type FirmwareTestOptions } from '../firmwareTests';

const ready = { amw: 1, type: 'ready', firmware: 'controller', build: 'dev-1', boot: 'A', tests: ['draw', 'touch', 'memory'] };
const discovery: FirmwareTestRequest = { port: 'COM7', baudRate: 115200, timeoutMs: 5000, tests: [] };
const request: FirmwareTestRequest = { ...discovery, firmware: ready.firmware, build: ready.build, tests: [{ name: 'draw' }] };

/** Replace only the process executable. No serial port is opened by these tests. */
function fixture(t: TestContext, script: string, overrides: Partial<FirmwareTestOptions> = {}) {
    const writes: string[] = [];
    const lines: string[] = [];
    const progress: string[] = [];
    let spawned = 0;
    let cwd: string | undefined;
    const result = runFirmwareTests({
        request, executable: process.execPath, sensitiveValues: [], signal: new AbortController().signal,
        assertCurrent: () => {}, onLine: line => lines.push(line), progress: value => progress.push(value.message),
        ...overrides,
    }, {
        spawn(executable, args, options) {
            spawned++;
            assert.equal(executable, process.execPath);
            assert.deepEqual(args, ['monitor', '--port', 'COM7', '--protocol', 'serial', '--config',
                'baudrate=115200,bits=8,parity=none,stop_bits=1', '--quiet', '--no-color']);
            assert.equal(options.shell, false);
            assert.equal(options.windowsHide, true);
            assert.equal(options.detached, process.platform !== 'win32');
            assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
            cwd = String(options.cwd);
            assert.deepEqual(fs.readdirSync(cwd), []);
            const child = spawn(process.execPath, ['-e', [
                'const ready = ' + JSON.stringify(ready) + ';',
                'const send = value => console.log(JSON.stringify(value));',
                'const input = require("node:readline").createInterface({input:process.stdin});',
                'const onTest = work => input.on("line", line => work(JSON.parse(line)));',
                'setInterval(() => {}, 1000);',
                script,
            ].join('\n')], options);
            const input = child.stdin!;
            const write = input.write;
            t.mock.method(input, 'write', function (...values: unknown[]) {
                writes.push(String(values[0]));
                return Reflect.apply(write, input, values);
            });
            t.after(() => { if (child.exitCode === null && child.signalCode === null) { child.kill(); } });
            return child;
        },
    });
    t.after(() => { if (cwd) { assert.equal(fs.existsSync(cwd), false); } });
    return { result, writes, lines, progress, spawned: () => spawned };
}

test('passive discovery accepts a split announcement among unrelated logs without writing', async t => {
    const f = fixture(t, 'console.log("noise"); console.log("{invalid}"); send({type:"ready"});' +
        'const line = JSON.stringify(ready); process.stdout.write(line.slice(0, 30)); setTimeout(()=>console.log(line.slice(30)), 10);',
    { request: discovery });
    const result = await f.result;
    assert.equal(result.status, 'success');
    assert.equal(result.complete, true);
    assert.equal(result.firmware, ready.firmware);
    assert.equal(result.build, ready.build);
    assert.deepEqual(result.tests, ready.tests);
    assert.deepEqual(result.results, []);
    assert.deepEqual(f.writes, []);
    assert.equal(f.lines.length, 1);
    assert.doesNotMatch(JSON.stringify([result, f.lines, f.progress]), /noise|invalid/);
});

test('a suite uses one connection, serializes commands, and accepts only matching replies', async t => {
    const f = fixture(t, [
        'let previous, pending = false;',
        'onTest(cmd => {',
        '  if (pending) process.exit(13);',
        '  pending = true;',
        '  send(ready); send(cmd); send({amw:1,id:"old",status:"passed"});',
        '  if (previous) send(previous);',
        '  setTimeout(() => {',
        '    pending = false;',
        '    const status = { draw:"passed", touch:"failed", memory:"skipped" }[cmd.name];',
        '    previous = { amw:1,id:cmd.id,status,metrics:{speed:42,ok:true},message:"done" }; send(previous);',
        '  }, 15);',
        '}); send(ready); send(ready);',
    ].join('\n'), { request: { ...request, tests: [{ name: 'draw' }, { name: 'touch', params: { x: 240, y: 136 } }, { name: 'memory' }] } });
    const result = await f.result;
    assert.equal(f.spawned(), 1);
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'FIRMWARE_TEST_FAILED');
    assert.equal(result.complete, true);
    assert.deepEqual(result.counts, { passed: 1, failed: 1, skipped: 1 });
    assert.deepEqual(result.results.map(item => item.name), ready.tests);
    assert.deepEqual(result.results[0].metrics, { speed: 42, ok: true });
    assert.equal(f.writes.length, 3);
    const ids = new Set<string>();
    for (const [index, line] of f.writes.entries()) {
        assert.ok(line.endsWith('\n'));
        const command = JSON.parse(line);
        assert.match(command.id, /^[a-f0-9-]{36}$/);
        ids.add(command.id);
        assert.deepEqual(command, { amw: 1, id: command.id, command: 'test', name: ready.tests[index],
            params: index === 1 ? { x: 240, y: 136 } : {} });
    }
    assert.equal(ids.size, 3);
    assert.equal(f.lines.filter(line => line.startsWith('TX ')).length, 3);
});

test('all test names and identity fields must match before the first command', async t => {
    for (const [announcement, code] of [
        [{ ...ready, amw: 2 }, 'FIRMWARE_PROTOCOL'],
        [{ ...ready, tests: ['draw', 'draw'] }, 'FIRMWARE_PROTOCOL'],
        [{ ...ready, tests: ['draw', 'bad\nname'] }, 'FIRMWARE_PROTOCOL'],
        [{ ...ready, firmware: 'other' }, 'FIRMWARE_MISMATCH'],
        [{ ...ready, build: 'other' }, 'FIRMWARE_MISMATCH'],
        [{ ...ready, tests: ['draw'] }, 'FIRMWARE_TEST_UNAVAILABLE'],
    ] as const) {
        const f = fixture(t, 'send(' + JSON.stringify(announcement) + ');',
            { request: { ...request, tests: [{ name: 'draw' }, { name: 'touch' }] } });
        assert.equal((await f.result).error?.code, code);
        assert.deepEqual(f.writes, []);
    }
});

test('a stale or invalid request is rejected before starting a monitor', async t => {
    for (const invalid of [{ ...request, firmware: undefined }, { ...request, port: 'tcp://remote' },
        { ...request, tests: [{ name: 'draw', params: { x: '\nreset' } }] }]) {
        const f = fixture(t, 'send(ready);', { request: invalid });
        await assert.rejects(f.result, { code: 'INVALID_ARGUMENTS' });
        assert.equal(f.spawned(), 0);
    }
    const f = fixture(t, 'send(ready);', { assertCurrent: () => { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Test'); } });
    await assert.rejects(f.result, { code: 'WORKSPACE_UNTRUSTED' });
    assert.equal(f.spawned(), 0);
});

test('the write guard runs after progress callbacks and before each command', async t => {
    let allowed = true;
    const f = fixture(t, 'onTest(cmd => send({amw:1,id:cmd.id,status:"passed"})); send(ready);', {
        request: { ...request, tests: [{ name: 'draw' }, { name: 'touch' }] },
        progress: ({ message }) => { if (message.includes('2 of 2')) { allowed = false; } },
        assertCurrent: () => { if (!allowed) { throw new AiBridgeError('WRITES_DISABLED', 'Writes disabled.'); } },
    });
    const result = await f.result;
    assert.equal(result.error?.code, 'WRITES_DISABLED');
    assert.equal(result.complete, false);
    assert.equal(result.counts.passed, 1);
    assert.equal(f.writes.length, 1);
});

test('a changed boot, disconnection or invalid reply never causes a retry or next command', async t => {
    for (const [action, code] of [
        ['send({...ready,boot:"B"})', 'FIRMWARE_CHANGED'],
        ['process.exit(0)', 'SERIAL_MONITOR_EXITED'],
        ['send({amw:1,id:cmd.id,status:"unknown"})', 'FIRMWARE_PROTOCOL'],
        ['send({amw:1,id:cmd.id,status:"passed",metrics:{value:{nested:1}}})', 'FIRMWARE_PROTOCOL'],
        ['send({amw:1,id:cmd.id,status:"passed",metrics:Object.fromEntries(Array.from({length:33},(_,i)=>["m"+i,1]))})', 'FIRMWARE_PROTOCOL'],
        ['process.stdout.write("x".repeat(8193))', 'FIRMWARE_LINE_LIMIT'],
        ['process.stderr.write("x".repeat(8193))', 'SERIAL_DIAGNOSTIC_LIMIT'],
    ]) {
        const f = fixture(t, 'onTest(cmd => { ' + action + '; }); send(ready);', {
            request: { ...request, tests: [{ name: 'touch' }, { name: 'draw' }] },
        });
        const result = await f.result;
        assert.equal(result.error?.code, code);
        assert.equal(result.complete, false);
        assert.match(result.notes.join(' '), /may have executed/);
        assert.equal(f.spawned(), 1);
        assert.equal(f.writes.length, 1);
    }
});

test('timeout applies during discovery and to the entire suite, including periodic beacons', async t => {
    for (const startup of [true, false]) {
        const f = fixture(t, startup ? '' : 'send(ready);setInterval(()=>send(ready), 15);',
            { request: { ...request, timeoutMs: 1000 } });
        const result = await f.result;
        assert.equal(result.error?.code, 'FIRMWARE_TIMEOUT');
        assert.equal(result.complete, false);
        assert.equal(f.writes.length, startup ? 0 : 1);
    }
});

test('cancellation after a command reports an uncertain result and keeps the connection closed', async t => {
    const controller = new AbortController();
    const f = fixture(t, 'send(ready);', {
        signal: controller.signal,
        onLine: line => { if (line.startsWith('TX ')) { controller.abort(); } },
    });
    const result = await f.result;
    assert.equal(result.status, 'canceled');
    assert.match(result.notes.join(' '), /may have executed/);
    assert.equal(f.writes.length, 1);
});

test('redaction covers visible commands, outcomes and returned data without altering wire parameters', async t => {
    const f = fixture(t, [
        'console.log("private console");',
        'onTest(cmd => send({amw:1,id:cmd.id,status:"passed",metrics:{token:"private token",value:"known-secret"},',
        '  message:"api_key=sensitive known-secret",extra:"private extra"}));',
        'send(ready);',
    ].join('\n'), {
        sensitiveValues: ['known-secret'],
        request: { ...request, timeoutMs: 600000, tests: [{ name: 'draw', params: { password: 'private param', label: 'known-secret' } }] },
    });
    const result = await f.result;
    assert.equal(result.status, 'success');
    assert.match(f.writes[0], /private param/);
    assert.match(result.results[0].message!, /<redacted>/);
    assert.doesNotMatch(JSON.stringify([result, f.lines, f.progress]), /known-secret|sensitive|private/);
});
