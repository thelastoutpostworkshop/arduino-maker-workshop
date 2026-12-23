import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { CompileLogStore, compilePreview } from '../compileLog';
import type { CompileLogRequest } from '../contracts';

const operationId = '9eb432b3-d5d8-401d-80b6-d3382cfdbbff';
const signal = new AbortController().signal;
const root = '/home/sketch';

function fixture(lines: string[], capacity?: number, omitted = false) {
    const logs = new CompileLogStore(capacity);
    const writer = logs.begin(root, operationId);
    for (const line of lines) { writer.append(line); }
    const summary = writer.finish(omitted);
    const read = (filter: CompileLogRequest['filter'], options: Partial<CompileLogRequest> = {}) =>
        logs.read(root, { operationId, filter, ...options }, signal);
    return { logs, summary, read };
}

test('queries distinguish errors, warnings, notes and literal source paths beyond the summary limit', async () => {
    const errors = ['src/driver.c:9:2: fatal error: missing header', 'avr-ld: cannot find -lbad', 'Error during build: exit status 1'];
    const warning = '\x1b[33msrc/driver.c:2: warning: deprecated [-Wdeprecated]\x1b[0m';
    const note = 'src/driver.c:8: note: declared here';
    const noise = Array.from({ length: 125 }, (_, i) => 'other/driver.c:' + (i + 1) + ': warning: ignored\n');
    const { read } = fixture([...noise, 'verbose error: not a diagnostic\n', warning + '\r\n', note + '\n', ...errors]);
    assert.equal((await read('errors')).output, errors.join('\n') + '\n');
    assert.equal((await read('warnings', { file: 'src/driver.c' })).output, warning + '\r\n');
    assert.equal((await read('diagnostics', { file: 'src/driver.c' })).output, warning + '\r\n' + note + '\n' + errors[0] + '\n');
    assert.equal((await read('errors', { file: 'driver.c' })).output, errors[0] + '\n');
    assert.equal((await read('warnings', { file: 'driver.*' })).output, '');
    const first = await read('warnings');
    assert.equal(first.output, noise.slice(0, 100).join(''));
    assert.ok(first.nextOffset);
    const last = await read('warnings', { offset: first.nextOffset });
    assert.equal(last.output, noise.slice(100).join('') + warning + '\r\n');
    assert.equal(last.nextOffset, undefined);
});

test('tail returns only the requested final lines in order, including blanks and separate final streams', async () => {
    const lines = Array.from({ length: 150 }, (_, i) => 'original ' + i + '\n');
    const { read } = fixture([...lines, '\n', 'final out', 'final err']);
    assert.equal((await read('tail')).output, lines.slice(-97).join('') + '\nfinal out\nfinal err\n');
    assert.equal((await read('tail', { limit: 1 })).output, 'final err\n');
    assert.equal((await read('tail', { limit: 3 })).output, '\nfinal out\nfinal err\n');
    assert.equal((await fixture([]).read('tail')).output, '');
    assert.match((await read('invocation', { file: 'unused.c' })).note!, /Verbose Compile/);
});

test('paging reassembles UTF-8 compiler commands and the selected tail without splitting characters', async () => {
    const command = 'avr-g++ -c -DNAME="' + '\u00e9\u4e2d\ud83d\ude00'.repeat(13500) + '" "src/hello world.cpp" -o hello.o\n';
    const { read } = fixture(['skip\n', 'gcc -c skip.c\n', 'start\n', command, 'end\n']);
    for (const filter of ['invocation', 'tail'] as const) {
        let offset = 0;
        let output = '';
        for (;;) {
            const page = await read(filter, { file: filter === 'tail' ? undefined : 'hello world.cpp', limit: 3, offset });
            assert.ok(page.returnedBytes <= 32 * 1024);
            assert.equal(page.returnedBytes, Buffer.byteLength(page.output));
            assert.doesNotMatch(page.output, /\ufffd/);
            output += page.output;
            if (page.nextOffset === undefined) { break; }
            assert.ok(page.nextOffset > offset);
            offset = page.nextOffset;
        }
        assert.equal(output, filter === 'tail' ? 'start\n' + command + 'end\n' : command);
    }
    await assert.rejects(read('tail', { offset: 500000 }), { code: 'INVALID_ARGUMENTS' });
    await assert.rejects(fixture(['\u00e9\n']).read('tail', { offset: 1 }), { code: 'INVALID_ARGUMENTS' });
});

test('retention limits discard whole oldest lines and report actual omissions separately from paging', async () => {
    const exact = fixture(['123\n', '456\n'], 8);
    assert.deepEqual(exact.summary, { complete: true, retainedBytes: 8, notes: [] });
    const overflow = fixture(['old\n', '123\n', '456\n'], 8);
    assert.equal(overflow.summary.complete, false);
    assert.equal((await overflow.read('tail')).output, '123\n456\n');
    const split = fixture(['message not an error: example\n', 'ok\n'], 18);
    assert.equal((await split.read('tail')).output, 'ok\n');
    assert.equal((await split.read('errors')).output, '');
    const omitted = fixture(['ok\n'], 8, true);
    assert.equal(omitted.summary.complete, false);
    assert.match(omitted.summary.notes.join(' '), /oversized/);
});

test('logs cannot cross sketches, operations, pending compiles, or a cleared window', async () => {
    const { read, logs } = fixture(['first\n']);
    const missing = { code: 'COMPILE_LOG_UNAVAILABLE' };
    await assert.rejects(logs.read('/other', { operationId, filter: 'tail' }, signal), missing);
    await assert.rejects(read('tail', { operationId: 'other' }), missing);
    const next = logs.begin(root, 'second');
    next.append('second\n');
    await assert.rejects(read('tail'), missing);
    await assert.rejects(read('tail', { operationId: 'second' }), missing);
    logs.clear();
    next.finish();
    await assert.rejects(read('tail', { operationId: 'second' }), missing);
});

test('large scans yield to cancellation and cache invalidation', async () => {
    const { logs, read } = fixture(['filler\n'.repeat(5000)]);
    const controller = new AbortController();
    const pending = logs.read(root, { operationId, filter: 'errors' }, controller.signal);
    controller.abort();
    await assert.rejects(pending, { code: 'CANCELED' });
    const invalidated = read('warnings');
    logs.clear();
    await assert.rejects(invalidated, { code: 'COMPILE_LOG_UNAVAILABLE' });
});

test('the default compile reply has compact UTF-8 tails even below the internal CLI limit', () => {
    const result = compilePreview({ stdout: '\u4e2d'.repeat(2000), stderr: 'x'.repeat(5000) + 'last error',
        truncated: false });
    assert.equal(result.stdout, '\u4e2d'.repeat(682));
    assert.equal(result.stderr.length, 2048);
    assert.ok(result.stderr.endsWith('last error'));
    assert.equal(result.truncated, true);
});
