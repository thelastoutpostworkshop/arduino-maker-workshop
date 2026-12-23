import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { test } from 'node:test';
import * as ts from 'typescript';
import { AI_SERIAL_CAPTURE_MESSAGES as M, type AiSerialCaptureViewState } from '../../shared/messages';
import type { AiSerialCaptureView } from '../../aiSerialCaptureView';
import type { SerialCaptureResult, SerialCaptureSnapshot } from '../serialCapture';

const filename = path.join(process.cwd(), 'src/aiSerialCaptureView.ts');
const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;
const request = { port: 'COM8', baudRate: 115200, durationMs: 10000, maxOutputBytes: 16384 };
function snapshot(output: string, overrides: Partial<SerialCaptureSnapshot> = {}): SerialCaptureSnapshot {
    return { output, stderr: '', receivedBytes: Buffer.byteLength(output), returnedBytes: Buffer.byteLength(output),
        truncated: false, stderrTruncated: false, captureStartedAt: new Date().toISOString(), ...overrides };
}
function result(output: string, overrides: Partial<SerialCaptureResult> = {}): SerialCaptureResult {
    return { schemaVersion: 1, request, status: 'success', stopReason: 'duration', ...snapshot(output),
        startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), durationMs: 10000,
        exitCode: 0, signal: null, notes: [], ...overrides };
}

function host() {
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const commands: string[] = [];
    const clipboard: string[] = [];
    const saved: { uri: unknown; text: string }[] = [];
    let saveDialog: () => Promise<unknown> = async () => ({ path: '/chosen/capture.txt' });
    const module = { exports: {} as { AiSerialCaptureView: new (context: unknown) => AiSerialCaptureView } };
    const vscode = {
        commands: { executeCommand: async (command: string) => { commands.push(command); } },
        env: { clipboard: { writeText: async (text: string) => { clipboard.push(text); } } },
        window: { showSaveDialog: async () => saveDialog() },
        workspace: { fs: { writeFile: async (uri: unknown, bytes: Buffer) => { saved.push({ uri, text: bytes.toString('utf8') }); } } },
    };
    const load = vm.runInNewContext(`(function(require,module,exports){${source}\n})`, {
        Buffer, setTimeout: (callback: () => void) => { const id = nextTimer++; timers.set(id, callback); return id; },
        clearTimeout: (id: number) => timers.delete(id),
    }, { filename });
    load((id: string) => {
        if (id === 'vscode') { return vscode; }
        if (id === 'node:crypto') { return { randomUUID }; }
        if (id === 'node:string_decoder') { return { StringDecoder }; }
        if (id === './shared/messages') { return { AI_SERIAL_CAPTURE_MESSAGES: M }; }
        throw new Error(`Unexpected dependency ${id}`);
    }, module, module.exports);
    const view = new module.exports.AiSerialCaptureView({});
    function connect() {
        const messages: { command: string; payload: AiSerialCaptureViewState | null }[] = [];
        let receive: (message: unknown) => void = () => {};
        let dispose = () => {};
        let deliver: (message: unknown) => void = () => {};
        const webview = {
            html: '', options: {},
            postMessage: (message: typeof messages[number]) => { messages.push(message); deliver(message); return Promise.resolve(true); },
            onDidReceiveMessage: (listener: typeof receive) => { receive = listener; return { dispose: () => {} }; },
        };
        view.resolveWebviewView({ webview, show: () => {}, onDidDispose: (listener: () => void) => { dispose = listener; return { dispose: () => {} }; } } as never);
        const page = dom(webview.html, message => receive(message));
        deliver = page.receive;
        page.load();
        return { messages, page, dispose, receive, html: webview.html, webview,
            state: () => messages.at(-1)?.payload };
    }
    return { view, connect, clipboard, saved, commands, timers,
        setSaveDialog: (callback: typeof saveDialog) => { saveDialog = callback; },
        flush: () => { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } },
    };
}

/** Runs the real embedded renderer; transcript rendering must never use innerHTML. */
function dom(html: string, send: (message: unknown) => void) {
    class Element {
        textContent = '';
        hidden = false;
        disabled = false;
        className = '';
        scrollTop = 0;
        scrollHeight = 500;
        children: Element[] = [];
        attributes: Record<string, string> = {};
        events = new Map<string, () => void>();
        set innerHTML(_value: string) { throw new Error('Untrusted text was rendered as HTML'); }
        setAttribute(name: string, value: string) { this.attributes[name] = value; }
        addEventListener(name: string, callback: () => void) { this.events.set(name, callback); }
        replaceChildren() { this.children = []; }
        appendChild(child: Element) { this.children.push(child); }
    }
    const ids = [...html.matchAll(/id="([^"]+)"/g)].map(match => match[1]);
    const elements = new Map(ids.map(id => [id, new Element()]));
    const events = new Map<string, (event: unknown) => void>();
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    let preference: { autoScroll?: boolean } = {};
    return {
        load: () => {
            vm.runInNewContext(script, {
                acquireVsCodeApi: () => ({ postMessage: send, getState: () => preference, setState: (state: typeof preference) => { preference = state; } }),
                setInterval: () => 0,
                window: { addEventListener: (name: string, callback: (event: unknown) => void) => events.set(name, callback) },
                document: { getElementById: (id: string) => elements.get(id), createElement: () => new Element() },
            });
        },
        get: (id: string) => elements.get(id)!,
        click: (id: string) => elements.get(id)!.events.get('click')?.(),
        receive: (message: unknown) => events.get('message')?.({ data: message }),
    };
}

test('panel has an idle state, safe CSP, and dedicated panel contributions', () => {
    const h = host();
    const page = h.connect();
    assert.equal(page.state(), null);
    assert.equal(page.page.get('stop').disabled, true);
    assert.equal(page.page.get('copy').disabled, true);
    assert.match(page.html, /default-src 'none'/);
    assert.match(page.html, /script-src 'nonce-[a-f0-9]+'/);
    assert.doesNotMatch(page.html, /unsafe-inline|innerHTML/);
    const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
    assert.ok(manifest.contributes.viewsContainers.panel.some((item: { id: string }) => item.id === 'aiSerialCapture'));
    assert.equal(manifest.contributes.views.aiSerialCapture[0].id, 'arduinoMakerWorkshop.aiSerialCapture');
    assert.ok(manifest.contributes.commands.some((item: { command: string }) => item.command === 'arduinoMakerWorkshop.showAiSerialCapture'));
    h.view.dispose();
});

test('live capture renders exact plain text and separate diagnostics with bounded batched updates', () => {
    const h = host();
    const page = h.connect();
    const id = h.view.begin({ sketchName: '<img src=x onerror=alert(1)>', request, reset: false, onStop: () => {} });
    h.view.update(id, snapshot('first\n'));
    h.view.update(id, snapshot('<script>alert(1)</script>\r\nsecond\n', { stderr: '<b>diagnostic</b>' }));
    assert.equal(h.timers.size, 1);
    assert.equal(page.page.get('output').textContent, '');
    h.flush();
    assert.equal(page.page.get('output').textContent, '<script>alert(1)</script>\r\nsecond\n');
    assert.equal(page.page.get('diagnostics').textContent, '<b>diagnostic</b>');
    assert.match(page.page.get('target').textContent, /<img src=x onerror=alert\(1\)>/);
    assert.equal(page.page.get('phase').textContent, 'Capturing');
    assert.equal(page.page.get('copy').disabled, true);
    assert.equal(page.page.get('save').disabled, true);
    assert.equal(page.page.get('transcript').scrollTop, 500);
    page.page.click('auto-scroll');
    page.page.get('transcript').scrollTop = 17;
    h.view.update(id, snapshot('third\n'));
    h.flush();
    assert.equal(page.page.get('transcript').scrollTop, 17);
    h.view.dispose();
});

test('event waits display rolling limits and distinguish a match from a timeout', () => {
    const h = host();
    const page = h.connect();
    const options = { sketchName: 'Current sketch', request: { ...request, durationMs: 180000, until: ['online'] }, reset: false, onStop: () => {} };
    const id = h.view.begin(options);
    assert.match(page.page.get('limits').textContent, /Event timeout 180 s .*rolling transcript 16384 bytes/);
    h.view.complete(id, result('online\n', { stopReason: 'matched', matchedEvent: 'online' }));
    assert.match(page.page.get('status').textContent, /requested serial event/);
    assert.match(page.page.get('capture-metadata').textContent, /Serial event matched/);
    const next = h.view.begin(options);
    h.view.complete(next, result('', { stopReason: 'timeout' }));
    assert.match(page.page.get('status').textContent, /No requested event matched/);
    assert.match(page.page.get('capture-metadata').textContent, /Event timed out/);
    h.view.dispose();
});

test('closing and reopening retains latest capture and never requests stop', () => {
    const h = host();
    let stops = 0;
    const page = h.connect();
    const id = h.view.begin({ sketchName: 'Current sketch', request, reset: true, onStop: () => { stops++; } });
    h.view.update(id, snapshot('before close\n'));
    page.dispose();
    assert.equal(h.timers.size, 0);
    h.view.update(id, snapshot('before close\nwhile closed\n'));
    const reopened = h.connect();
    assert.equal(reopened.page.get('output').textContent, 'before close\nwhile closed\n');
    assert.equal(stops, 0);
    page.receive({ command: M.STOP, sessionId: id });
    assert.equal(stops, 0, 'disposed webview messages are ignored');
    h.view.dispose();
    assert.equal(stops, 0);
});

test('Stop is invoked once and stale session actions cannot affect a replacement capture', async () => {
    const h = host();
    const page = h.connect();
    let stops = 0;
    const first = h.view.begin({ sketchName: 'Sketch', request, reset: false, onStop: () => { stops++; } });
    page.page.click('stop');
    page.receive({ command: M.STOP, sessionId: first });
    assert.equal(stops, 1);
    assert.equal(page.page.get('stop').disabled, true);
    assert.equal(page.page.get('phase').textContent, 'Stopping');
    h.view.complete(first, result('first\n', { stopReason: 'user_stop' }));
    assert.equal(page.page.get('phase').textContent, 'Stopped');
    assert.equal(page.page.get('status').textContent, 'Capture stopped by you.');
    assert.equal(page.page.get('capture-metadata').textContent, 'Stopped by you.');
    const second = h.view.begin({ sketchName: 'Sketch', request, reset: false, onStop: () => { stops++; } });
    for (const command of [M.STOP, M.COPY, M.SAVE]) { page.receive({ command, sessionId: first }); }
    h.view.update(first, snapshot('stale text\n'));
    h.view.complete(first, result('stale final\n'));
    await Promise.resolve();
    assert.equal(stops, 1);
    assert.equal(page.state()?.sessionId, second);
    assert.equal(page.page.get('output').textContent, '');
    assert.equal(h.clipboard.length, 0);
    assert.equal(h.saved.length, 0);
    h.view.detachStop(second);
    page.receive({ command: M.STOP, sessionId: second });
    assert.equal(stops, 1);
    assert.equal(page.page.get('phase').textContent, 'Finishing');
    h.view.dispose();
});

test('authoritative completion replaces live output and Copy/Save export only exact transcript', async () => {
    const h = host();
    const page = h.connect();
    const id = h.view.begin({ sketchName: 'Sketch', request, reset: false, onStop: () => {} });
    h.view.update(id, snapshot('live preview\n'));
    const text = 'token=<redacted>\r\nactual transcript\n';
    h.view.complete(id, result(text, { stderr: 'diagnostic\n', truncated: true, notes: ['Some messages omitted.'] }));
    h.view.detachStop(id);
    assert.equal(page.page.get('output').textContent, text);
    assert.equal(page.page.get('phase').textContent, 'Finished');
    assert.equal(page.page.get('capture-metadata').textContent, 'Capture duration reached.');
    assert.equal(page.page.get('notice').hidden, false);
    assert.equal(page.page.get('stop').disabled, true);
    assert.equal(page.page.get('copy').disabled, false);
    page.page.click('copy');
    page.page.click('save');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.clipboard, [text]);
    assert.deepEqual(h.saved, [{ uri: { path: '/chosen/capture.txt' }, text }]);
    assert.ok(!h.saved[0].text.includes('diagnostic'));
    h.view.dispose();
});

test('Save dialog retains the transcript clicked even if a new capture starts before choosing a path', async () => {
    const h = host();
    const page = h.connect();
    let resolveDialog: (uri: unknown) => void = () => {};
    h.setSaveDialog(() => new Promise(resolve => { resolveDialog = resolve; }));
    const first = h.view.begin({ sketchName: 'Sketch', request, reset: false, onStop: () => {} });
    h.view.complete(first, result('clicked transcript\n'));
    page.page.click('save');
    h.view.begin({ sketchName: 'Sketch', request, reset: false, onStop: () => {} });
    resolveDialog({ path: '/chosen/previous.txt' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.saved, [{ uri: { path: '/chosen/previous.txt' }, text: 'clicked transcript\n' }]);
    assert.equal(page.state()?.actionMessage, '');
    assert.equal(page.page.get('output').textContent, '');
    h.view.dispose();
});

test('cancellation and preparation failure retain output without claiming delivery to the assistant', () => {
    const h = host();
    const page = h.connect();
    const id = h.view.begin({ sketchName: 'Sketch', request, reset: false, onStop: () => {} });
    h.view.update(id, snapshot('retained\n'));
    h.view.fail(id, { code: 'CANCELED', message: 'Capture was canceled.' });
    h.view.detachStop(id);
    assert.equal(page.page.get('phase').textContent, 'Canceled');
    assert.equal(page.page.get('output').textContent, 'retained\n');
    assert.equal(page.page.get('copy').disabled, false);
    assert.doesNotMatch(JSON.stringify(page.state()), /assistant received|AI received/i);
    const next = h.view.begin({ sketchName: 'Sketch', request, reset: false, onStop: () => {} });
    h.view.fail(next, { code: 'SERIAL_PORT_NOT_FOUND', message: 'The requested port is not connected.' });
    assert.equal(page.page.get('phase').textContent, 'Failed');
    assert.equal(page.page.get('output').textContent, '');
    assert.equal(page.page.get('status').textContent, 'The requested port is not connected.');
    h.view.dispose();
});

test('oversized updates are bounded and final reset gaps are visible without altering transcript', () => {
    const h = host();
    const page = h.connect();
    const id = h.view.begin({ sketchName: 'Sketch', request: { ...request, maxOutputBytes: 1024 }, reset: true, onStop: () => {} });
    h.view.update(id, snapshot('x'.repeat(8192), { stderr: 'd'.repeat(16384) }));
    h.flush();
    assert.equal(Buffer.byteLength(page.state()!.output), 1024);
    assert.equal(Buffer.byteLength(page.state()!.stderr), 8192);
    assert.equal(page.state()?.truncated, true);
    h.view.complete(id, { ...result('boot\n'), startupOutputMayBeIncomplete: true,
        reset: { method: 'esp32-rts', status: 'signal_sent', startedAt: null, completedAt: null },
        connection: { readyAt: null, initialPort: 'COM8', finalPort: 'COM9', reconnectCount: 1 } });
    assert.match(page.page.get('notice').textContent, /after reconnection/);
    assert.match(page.page.get('target').textContent, /COM9/);
    assert.equal(page.page.get('output').textContent, 'boot\n');
    assert.equal(page.page.get('capture-metadata').textContent, 'Capture duration reached.\nReset signal sent. This does not verify firmware startup.\nReconnections: 1.');
    h.view.dispose();
});

test('canceling Save does not change completed capture results', async () => {
    const h = host();
    const page = h.connect();
    const id = h.view.begin({ sketchName: 'Sketch', request, reset: false, onStop: () => {} });
    h.view.complete(id, result('text\n'));
    h.setSaveDialog(async () => undefined);
    page.page.click('save');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.saved.length, 0);
    assert.equal(page.page.get('phase').textContent, 'Finished');
    assert.equal(page.page.get('output').textContent, 'text\n');
    h.view.dispose();
});
