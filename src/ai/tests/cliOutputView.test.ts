import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { test } from 'node:test';
import * as ts from 'typescript';

interface Message { command: string; payload?: any }
interface TestedView {
    append(text: string): void;
    appendInfo(text: string): void;
    setStatus(state: string, text: string): void;
    setTitle(text: string): void;
    showCommand(command: string, args: string[]): void;
    clear(): void;
    dispose(): void;
    resolveWebviewView(view: unknown, context: unknown, token: unknown): void;
}

const filename = path.resolve(__dirname, '../../../src/cliOutputView.ts');
const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

async function host() {
    const ansi = await import('ansi_up');
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const module = { exports: {} as { CliOutputView: new (context: unknown) => TestedView } };
    const load = vm.runInNewContext(`(function(require,module,exports){${source}\n})`, {
        Buffer,
        setTimeout: (callback: () => void) => { const id = nextTimer++; timers.set(id, callback); return id; },
        clearTimeout: (id: number) => timers.delete(id)
    }, { filename });
    load((id: string) => id === 'ansi_up' ? ansi : { commands: { executeCommand: async () => undefined } }, module, module.exports);
    const view = new module.exports.CliOutputView({});
    function connect() {
        const messages: Message[] = [];
        let receive = (_message: Message) => {};
        let dispose = () => {};
        let deliver = (_message: Message) => {};
        const webview = {
            html: '', options: {},
            postMessage: (message: Message) => { messages.push(message); deliver(message); return Promise.resolve(true); },
            onDidReceiveMessage: (listener: typeof receive) => { receive = listener; }
        };
        view.resolveWebviewView({ webview, onDidDispose: (listener: () => void) => { dispose = listener; } }, {}, {});
        const page = dom(webview.html, message => receive(message));
        deliver = page.receive;
        page.load();
        return { messages, page, dispose };
    }
    return {
        view, connect, timers,
        flush: () => { for (const callback of [...timers.values()]) { callback(); } }
    };
}

/** Executes the actual embedded script with just the DOM operations the view uses. */
function dom(html: string, send: (message: Message) => void) {
    const elements = new Map<string, Element>();
    class Element {
        children: Element[] = [];
        parent?: Element;
        dataset: Record<string, string> = {};
        className = '';
        hidden = false;
        value = '';
        disabled = false;
        scrollTop = 0;
        attributes: Record<string, string> = {};
        events = new Map<string, () => void>();
        private html = '';
        private literalText = false;
        constructor(readonly id = '', readonly fragment = false) {}
        get firstElementChild() { return this.children[0]; }
        get scrollHeight(): number {
            if (this.id === 'output-wrapper') {
                return (elements.get('output')?.children.filter(child => !child.hidden).length ?? 0) * 20;
            }
            return this.children.length * 20;
        }
        set innerHTML(value: string) { this.html = value; this.literalText = false; this.children = []; }
        get innerHTML() { return this.html; }
        get textContent() {
            if (this.literalText) { return this.html; }
            return this.html.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|#39|#x27|nbsp);/g,
                entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&nbsp;': ' ' }[entity]!));
        }
        set textContent(value: string) { this.html = value; this.literalText = true; }
        appendChild(child: Element) {
            if (child.fragment) {
                for (const item of child.children) { this.appendChild(item); }
            } else {
                child.parent = this;
                this.children.push(child);
            }
        }
        remove() {
            if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
        }
        querySelectorAll(_selector: string) { return this.children.filter(child => child.className === 'line'); }
        setAttribute(name: string, value: string) { this.attributes[name] = value; }
        addEventListener(name: string, callback: () => void) { this.events.set(name, callback); }
    }
    for (const id of ['output', 'status', 'title', 'command', 'output-wrapper', 'filter-input', 'clear-filter', 'clear-output', 'toggle-autoscroll', 'history-notice']) {
        elements.set(id, new Element(id));
    }
    elements.get('history-notice')!.hidden = true;
    const events = new Map<string, (event?: unknown) => void>();
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    vm.runInNewContext(script, {
        acquireVsCodeApi: () => ({ postMessage: send }),
        window: { addEventListener: (name: string, callback: (event?: unknown) => void) => events.set(name, callback) },
        document: {
            getElementById: (id: string) => elements.get(id),
            createElement: () => new Element(),
            createDocumentFragment: () => new Element('', true)
        }
    });
    return {
        get: (id: string) => elements.get(id)!,
        lines: () => elements.get('output')!.children,
        text: () => elements.get('output')!.children.map(line => line.textContent).join('\n'),
        load: () => events.get('load')?.(),
        receive: (message: Message) => events.get('message')?.({ data: message }),
        click: (id: string) => elements.get(id)!.events.get('click')?.(),
        filter: (text: string) => { const input = elements.get('filter-input')!; input.value = text; input.events.get('input')?.(); }
    };
}

test('CLI output continuously retains latest lines, batches updates and replays the same bounded view', async () => {
    const h = await host();
    const first = h.connect();
    h.view.setTitle('Compiling sketch');
    h.view.showCommand('arduino-cli', ['compile', '--auth=secret']);
    for (let i = 0; i < 12000; i++) {
        h.view.append(`compiler line ${i}: ${'x'.repeat(180)}\n`);
    }
    assert.equal(h.timers.size, 1);
    assert.equal(first.messages.filter(message => message.command === 'append').length, 0);
    h.flush();
    assert.equal(first.messages.filter(message => message.command === 'append').length, 1);
    assert.ok(first.page.lines().length <= 2000);
    assert.ok(Buffer.byteLength(first.page.lines().map(line => line.innerHTML).join('')) <= 256 * 1024);
    assert.match(first.page.text().slice(-250), /compiler line 11999:/);
    assert.ok(!first.page.text().includes('compiler line 0:'), 'old output rolls out of view');
    assert.equal(first.page.get('history-notice').hidden, false);
    h.view.append('final compiler diagnostic\n');
    h.view.setStatus('failure', 'Compilation failed.');
    assert.equal(h.timers.size, 0);
    assert.match(first.page.text().slice(-100), /final compiler diagnostic$/);
    assert.equal(first.messages.at(-1)?.command, 'status');
    const retained = first.page.text();
    first.dispose();
    const second = h.connect();
    assert.equal(second.page.text(), retained);
    assert.equal(second.page.get('title').textContent, 'Compiling sketch');
    assert.equal(second.page.get('status').textContent, 'Compilation failed.');
    assert.match(second.page.get('command').textContent, /<redacted>/);
    assert.doesNotMatch(second.page.get('command').textContent, /secret/);
    h.view.dispose();
});

test('CLI output bounds many tiny lines while hidden and cancels stale flushes on clear or disposal', async () => {
    const h = await host();
    for (let i = 0; i < 12000; i++) { h.view.append(`${i}\n`); }
    assert.equal(h.timers.size, 0);
    const first = h.connect();
    assert.equal(first.page.lines().length, 2000);
    assert.equal(first.page.lines().at(-1)?.textContent, '11999');
    h.view.append('stale\n');
    assert.equal(h.timers.size, 1);
    first.page.click('clear-output');
    h.flush();
    assert.equal(first.page.text(), '');
    assert.equal(first.page.get('history-notice').hidden, true);
    h.view.append('after clear\n');
    first.dispose();
    assert.equal(h.timers.size, 0);
    for (let i = 0; i < 3000; i++) { h.view.append(`hidden ${i}\n`); }
    const second = h.connect();
    assert.equal(second.page.lines().length, 2000);
    assert.match(second.page.text().slice(-100), /hidden 2999$/);
    assert.ok(!/stale|after clear/.test(second.page.text()), 'cleared and rolled-out entries stay removed');
    h.view.append('pending disposal\n');
    h.view.dispose();
    assert.equal(h.timers.size, 0);
});

test('CLI output handles oversized Unicode and HTML-like writes without broken characters or injected markup', async () => {
    const h = await host();
    const connection = h.connect();
    h.view.append('\u{1F680}'.repeat(200000) + '<script>latest & final</script>\n');
    h.flush();
    assert.ok(Buffer.byteLength(connection.page.lines().map(line => line.innerHTML).join('')) <= 256 * 1024);
    assert.ok(connection.page.lines().length <= 2000);
    const visible = connection.page.lines().map(line => line.textContent).join('');
    assert.match(visible.slice(-100), /<script>latest & final<\/script>$/);
    assert.ok(!visible.includes('\uFFFD'), 'UTF-8 truncation preserves code points');
    assert.ok(connection.page.lines().every(line => !line.innerHTML.includes('<script>')));
    h.view.append(('\u001b[31m<red>\u001b[0m\n').repeat(3000) + 'latest plain text\n');
    h.flush();
    assert.match(connection.page.text().slice(-100), /latest plain text$/);
    assert.ok(connection.page.lines().length <= 2000);
    assert.ok(connection.page.lines().every(line => (line.innerHTML.match(/<span\b/g)?.length ?? 0) === (line.innerHTML.match(/<\/span>/g)?.length ?? 0)));
    h.view.dispose();
});

test('CLI output filtering and paused scrolling survive history eviction', async () => {
    const h = await host();
    const { page } = h.connect();
    for (let i = 0; i < 2000; i++) { h.view.append(`line ${i}\n`); }
    h.flush();
    page.click('toggle-autoscroll');
    page.get('output-wrapper').scrollTop = 10000;
    for (let i = 2000; i < 2100; i++) { h.view.append(`line ${i}\n`); }
    h.flush();
    assert.equal(page.get('output-wrapper').scrollTop, 8000);
    assert.equal(page.get('toggle-autoscroll').attributes['aria-pressed'], 'false');
    page.filter('latest failure');
    h.view.append('latest failure details\n');
    h.flush();
    assert.equal(page.lines().filter(line => !line.hidden).length, 1);
    assert.equal(page.lines().at(-1)?.textContent, 'latest failure details');
    page.click('clear-filter');
    assert.ok(page.lines().every(line => !line.hidden));
    page.click('toggle-autoscroll');
    assert.equal(page.get('output-wrapper').scrollTop, page.get('output-wrapper').scrollHeight);
    h.view.dispose();
});

test('CLI output recovers from an unfinished ANSI sequence instead of retaining it indefinitely', async () => {
    const h = await host();
    const { page } = h.connect();
    h.view.append('\u001b[');
    for (let i = 0; i < 140; i++) { h.view.append('1'.repeat(1024)); }
    h.view.append('latest compile progress\n');
    h.flush();
    assert.match(page.text().slice(-100), /latest compile progress$/);
    h.view.dispose();
});
