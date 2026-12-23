import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { SerialCaptureRequest } from './ai/contracts';
import type { SerialCaptureResult, SerialCaptureSnapshot } from './ai/serialCapture';
import type { ResetSerialCaptureResult } from './ai/resetSerialCapture';
import { AI_SERIAL_CAPTURE_MESSAGES as M, type AiSerialCaptureViewMessage, type AiSerialCaptureViewState } from './shared/messages';

const OUTPUT_LIMIT = 64 * 1024;
const STDERR_LIMIT = 8 * 1024;
const UPDATE_INTERVAL_MS = 100;

function bounded(value: string, limit: number): string {
    return new StringDecoder('utf8').write(Buffer.from(value, 'utf8').subarray(0, limit));
}
function count(value: number): number { return Number.isFinite(value) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, value)) : 0; }

/** One retained, sanitized capture. This view never opens or writes to a serial port. */
export class AiSerialCaptureView implements vscode.WebviewViewProvider, vscode.Disposable {
    public static readonly viewType = 'arduinoMakerWorkshop.aiSerialCapture';
    private view: vscode.WebviewView | undefined;
    private ready = false;
    private disposed = false;
    private state: AiSerialCaptureViewState | undefined;
    private stop: (() => void) | undefined;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private subscriptions: vscode.Disposable[] = [];

    constructor(_context: vscode.ExtensionContext) {}

    public begin(options: { sketchName: string; request: SerialCaptureRequest; reset: boolean; onStop: () => void }): string {
        const sessionId = randomUUID();
        if (this.disposed) { return sessionId; }
        this.stop = options.onStop;
        this.state = {
            sessionId, sketchName: bounded(options.sketchName, 512), port: bounded(options.request.port, 512),
            baudRate: options.request.baudRate, durationLimitMs: options.request.durationMs,
            outputLimitBytes: Math.min(OUTPUT_LIMIT, Math.max(1, options.request.maxOutputBytes)), reset: options.reset,
            waitingForEvent: Boolean(options.request.until),
            phase: 'preparing', startedAt: new Date().toISOString(), message: 'Preparing capture...',
            output: '', stderr: '', receivedBytes: 0, returnedBytes: 0, truncated: false, stderrTruncated: false,
            startupOutputMayBeIncomplete: false, reconnectCount: 0, notes: [], canStop: true, completed: false, actionMessage: '',
        };
        this.publish();
        void this.show();
        return sessionId;
    }

    public update(id: string, snapshot: SerialCaptureSnapshot): void {
        if (!this.current(id) || this.state!.completed) { return; }
        const state = this.state!;
        const output = bounded(snapshot.output, state.outputLimitBytes);
        const stderr = bounded(snapshot.stderr, STDERR_LIMIT);
        Object.assign(state, {
            output, stderr, receivedBytes: count(snapshot.receivedBytes), returnedBytes: Buffer.byteLength(output),
            truncated: snapshot.truncated || output !== snapshot.output,
            stderrTruncated: snapshot.stderrTruncated || stderr !== snapshot.stderr,
        });
        if (snapshot.captureStartedAt && Number.isFinite(Date.parse(snapshot.captureStartedAt))) {
            state.captureStartedAt = snapshot.captureStartedAt;
            if (state.phase === 'preparing') { state.phase = 'capturing'; }
        }
        if (this.view && this.ready && !this.timer) {
            this.timer = setTimeout(() => { this.timer = undefined; this.publish(); }, UPDATE_INTERVAL_MS);
        }
    }

    public progress(id: string, message: string): void {
        if (!this.current(id) || this.state!.completed) { return; }
        this.state!.message = bounded(message, 2048);
        this.publish();
    }

    public detachStop(id: string): void {
        if (!this.current(id) || this.state!.completed) { return; }
        this.stop = undefined;
        this.state!.canStop = false;
        this.state!.phase = 'finishing';
        this.state!.message = 'Finishing capture...';
        this.publish();
    }

    public complete(id: string, result: SerialCaptureResult | ResetSerialCaptureResult): void {
        if (!this.current(id)) { return; }
        this.update(id, result);
        const state = this.state!;
        this.stop = undefined;
        state.canStop = false;
        state.completed = true;
        state.phase = result.status === 'success' && result.stopReason === 'user_stop' ? 'stopped' : result.status;
        state.stopReason = result.stopReason;
        state.elapsedMs = count(result.durationMs);
        const messages: Partial<Record<SerialCaptureResult['stopReason'], string>> = {
            matched: 'Captured the requested serial event.', timeout: 'No requested event matched before the timeout.',
            output_limit: 'Capture finished at the output limit.', user_stop: 'Capture stopped by you.',
        };
        state.message = result.error?.message ?? (result.status === 'canceled' ? 'Capture canceled.'
            : result.status === 'failed' ? 'Capture ended with an error.' : messages[result.stopReason] ?? 'Capture finished.');
        state.message = bounded(state.message, 2048);
        state.notes = result.notes.slice(0, 16).map(note => bounded(note, 2048));
        if ('startupOutputMayBeIncomplete' in result) {
            state.startupOutputMayBeIncomplete = result.startupOutputMayBeIncomplete;
            state.resetOutcome = result.reset.status;
            state.reconnectCount = count(result.connection.reconnectCount);
            state.port = bounded(result.connection.finalPort, 512);
        }
        this.publish();
    }

    public fail(id: string, issue: { code: string; message: string }): void {
        if (!this.current(id) || this.state!.completed) { return; }
        this.stop = undefined;
        Object.assign(this.state!, { canStop: false, completed: true, phase: issue.code === 'CANCELED' ? 'canceled' : 'failed',
            elapsedMs: Date.now() - Date.parse(this.state!.startedAt), message: bounded(issue.message, 2048),
            notes: ['Any text shown was retained from this capture.'] });
        this.publish();
    }

    public async show(): Promise<void> {
        if (this.disposed) { return; }
        try {
            await vscode.commands.executeCommand('workbench.view.extension.aiSerialCapture');
            await vscode.commands.executeCommand(`${AiSerialCaptureView.viewType}.focus`);
            if (!this.disposed) { this.view?.show?.(false); }
        } catch { /* A hidden/unavailable panel must never fail or stop capture. */ }
    }

    public resolveWebviewView(view: vscode.WebviewView): void {
        if (this.disposed) { return; }
        this.clearView();
        this.view = view;
        view.webview.options = { enableScripts: true, localResourceRoots: [] };
        view.webview.html = this.html();
        this.subscriptions.push(view.onDidDispose(() => { if (this.view === view) { this.clearView(); } }));
        this.subscriptions.push(view.webview.onDidReceiveMessage(message => {
            if (this.view !== view || !message || typeof message !== 'object') { return; }
            if (message.command === M.READY) { this.ready = true; this.publish(); return; }
            if (typeof message.sessionId !== 'string' || !this.current(message.sessionId)) { return; }
            if (message.command === M.STOP && this.state!.canStop && this.stop) {
                const stop = this.stop;
                this.stop = undefined;
                this.state!.canStop = false;
                this.state!.phase = 'stopping';
                this.state!.message = 'Stopping capture...';
                this.publish();
                try { stop(); } catch { this.state!.message = 'Could not request a stop. Use the capture cancel control in VS Code.'; this.publish(); }
            } else if ((message.command === M.COPY || message.command === M.SAVE) && this.state!.completed) {
                // Snapshot the click before an asynchronous clipboard operation or save dialog.
                void this.exportTranscript(message.sessionId, this.state!.output, message.command === M.SAVE);
            }
        }));
    }

    private current(id: string): boolean { return !this.disposed && this.state?.sessionId === id; }

    private async exportTranscript(id: string, transcript: string, save: boolean): Promise<void> {
        try {
            if (save) {
                const uri = await vscode.window.showSaveDialog({ title: 'Save serial capture', saveLabel: 'Save transcript', filters: { 'Text files': ['txt'] } });
                if (!uri) { return; }
                await vscode.workspace.fs.writeFile(uri, Buffer.from(transcript, 'utf8'));
            } else { await vscode.env.clipboard.writeText(transcript); }
            if (this.current(id)) { this.state!.actionMessage = save ? 'Transcript saved.' : 'Transcript copied.'; this.publish(); }
        } catch {
            if (this.current(id)) { this.state!.actionMessage = save ? 'Could not save the transcript.' : 'Could not copy the transcript.'; this.publish(); }
        }
    }

    private publish(): void {
        if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
        if (this.disposed || !this.view || !this.ready) { return; }
        const message: AiSerialCaptureViewMessage = { command: M.STATE, payload: this.state ? { ...this.state, notes: [...this.state.notes] } : null };
        try { void Promise.resolve(this.view.webview.postMessage(message)).catch(() => undefined); } catch { /* Display is optional. */ }
    }

    private clearView(): void {
        if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
        this.view = undefined;
        this.ready = false;
        for (const item of this.subscriptions.splice(0)) { item.dispose(); }
    }

    public dispose(): void { this.disposed = true; this.clearView(); this.stop = undefined; this.state = undefined; }

    private html(): string {
        const nonce = randomUUID().replace(/-/g, '');
        return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>AI Serial Capture</title>
<style nonce="${nonce}">
body { margin:0; color:var(--vscode-foreground); background:var(--vscode-panel-background); font-family:var(--vscode-font-family); font-size:var(--vscode-font-size); }
main { display:flex; flex-direction:column; height:100vh; min-height:180px; box-sizing:border-box; padding:12px 16px; gap:10px; }
header,.toolbar,.metrics { display:flex; align-items:center; flex-wrap:wrap; gap:8px 16px; }
h1 { font-size:14px; font-weight:600; margin:0; } .subtle { color:var(--vscode-descriptionForeground); } #target { overflow-wrap:anywhere; }
.toolbar { justify-content:space-between; } .actions { display:flex; gap:8px; flex-wrap:wrap; }
button { border:1px solid transparent; border-radius:3px; padding:5px 10px; cursor:pointer; color:var(--vscode-button-foreground); background:var(--vscode-button-background); font:inherit; }
button:hover:enabled { background:var(--vscode-button-hoverBackground); } button:disabled { opacity:.45; cursor:default; }
button.secondary { color:var(--vscode-button-secondaryForeground); background:var(--vscode-button-secondaryBackground); }
button:focus-visible { outline:1px solid var(--vscode-focusBorder); outline-offset:2px; }
#phase { border-radius:3px; padding:2px 7px; background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); font-size:11px; }
#status { overflow-wrap:anywhere; } .warning { color:var(--vscode-editorWarning-foreground); } .error { color:var(--vscode-errorForeground); }
#transcript { flex:1; min-height:75px; overflow:auto; border:1px solid var(--vscode-panel-border); border-radius:3px; padding:10px; }
pre { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; font-family:var(--vscode-editor-font-family); font-size:var(--vscode-editor-font-size); line-height:1.45; tab-size:4; }
#empty { padding:24px 8px; text-align:center; color:var(--vscode-descriptionForeground); } #details { max-height:30vh; overflow:auto; }
summary { cursor:pointer; } #capture-metadata { white-space:pre-line; margin-top:8px; } #diagnostics { margin-top:8px; } #notes { margin:8px 0 0; padding-left:20px; }
[hidden] { display:none!important; } #action-message { min-height:1em; }
</style></head><body><main>
<header><h1>AI Serial Capture</h1><span id="phase" hidden></span><span id="target" class="subtle"></span></header>
<div class="toolbar"><div class="actions"><button id="stop" disabled>Stop capture</button><button id="copy" class="secondary" disabled>Copy transcript</button><button id="save" class="secondary" disabled>Save transcript</button></div><button id="auto-scroll" class="secondary" aria-pressed="true">Auto-scroll: On</button></div>
<div id="metrics" class="metrics subtle" hidden><span id="elapsed"></span><span id="limits"></span><span id="bytes"></span></div>
<div id="status" role="status">Ask your assistant to capture serial output or restart and capture your board.</div>
<div id="notice" class="warning" hidden></div>
<div id="transcript" tabindex="0" aria-label="Captured serial text"><div id="empty">Captured messages will appear here. Closing this panel does not stop a capture.</div><pre id="output"></pre></div>
<details id="details" hidden><summary>Capture details</summary><div id="capture-metadata" class="subtle"></div><pre id="diagnostics"></pre><ul id="notes"></ul></details>
<div id="action-message" class="subtle" role="status"></div>
</main><script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const commands = ${JSON.stringify(M)};
const el = id => document.getElementById(id);
let current = null;
let autoScroll = vscode.getState()?.autoScroll !== false;
function scrollLabel() { el('auto-scroll').textContent = 'Auto-scroll: ' + (autoScroll ? 'On' : 'Off'); el('auto-scroll').setAttribute('aria-pressed', String(autoScroll)); }
function elapsed() {
  if (!current) return;
  const milliseconds = current.completed ? current.elapsedMs : Date.now() - Date.parse(current.captureStartedAt || current.startedAt);
  el('elapsed').textContent = (current.completed ? 'Elapsed ' : current.captureStartedAt ? 'Capturing ' : 'Preparing ') + (Math.max(0, milliseconds || 0) / 1000).toFixed(1) + ' s';
}
function render(state) {
  current = state;
  el('phase').hidden = !state; el('metrics').hidden = !state;
  if (!state) { el('stop').disabled = el('copy').disabled = el('save').disabled = true; return; }
  const labels = { preparing:'Preparing', capturing:'Capturing', stopping:'Stopping', finishing:'Finishing', success:'Finished', stopped:'Stopped', failed:'Failed', canceled:'Canceled' };
  el('phase').textContent = labels[state.phase] || '';
  el('target').textContent = state.sketchName + ' / ' + state.port + ' / ' + state.baudRate + ' baud';
  el('status').textContent = state.message; el('status').className = state.phase === 'failed' ? 'error' : '';
  el('stop').disabled = !state.canStop; el('copy').disabled = el('save').disabled = !state.completed;
  el('limits').textContent = state.waitingForEvent
    ? 'Event timeout ' + (state.durationLimitMs / 1000) + ' s / rolling transcript ' + state.outputLimitBytes + ' bytes'
    : 'Capture limits: ' + (state.durationLimitMs / 1000) + ' s / ' + state.outputLimitBytes + ' bytes';
  el('bytes').textContent = 'Received ' + state.receivedBytes + ' bytes / transcript ' + state.returnedBytes + ' bytes';
  el('output').textContent = state.output;
  el('empty').hidden = !!state.output;
  el('empty').textContent = state.completed ? 'No serial text was retained.' : 'Waiting for complete serial messages...';
  const notices = [];
  if (state.truncated) notices.push('Some serial text was omitted or the output limit was reached.');
  if (state.startupOutputMayBeIncomplete || state.reconnectCount) notices.push('Startup messages may be missing' + (state.reconnectCount ? ' after reconnection.' : '.'));
  if (state.stderrTruncated) notices.push('Some capture diagnostics were omitted.');
  el('notice').textContent = notices.join(' '); el('notice').hidden = !notices.length;
  el('diagnostics').textContent = state.stderr;
  const reasons = { matched:'Serial event matched.', timeout:'Event timed out.', duration:'Capture duration reached.', output_limit:'Output limit reached.', user_stop:'Stopped by you.', canceled:'Capture canceled.', process_exit:'Serial connection ended.', context_changed:'Sketch or configuration changed.' };
  const resets = { not_attempted:'Reset was not attempted.', signal_sent:'Reset signal sent. This does not verify firmware startup.', uncertain:'Reset may have occurred; its outcome is uncertain.' };
  const metadata = [];
  if (state.stopReason) metadata.push(reasons[state.stopReason] || 'Capture ended.');
  if (state.resetOutcome) { metadata.push(resets[state.resetOutcome]); metadata.push('Reconnections: ' + state.reconnectCount + '.'); }
  el('capture-metadata').textContent = metadata.join('\\n');
  el('notes').replaceChildren();
  state.notes.forEach(note => { const item = document.createElement('li'); item.textContent = note; el('notes').appendChild(item); });
  el('details').hidden = !state.stderr && !state.notes.length && !metadata.length;
  el('action-message').textContent = state.actionMessage;
  elapsed(); if (autoScroll) el('transcript').scrollTop = el('transcript').scrollHeight;
}
function request(command) { if (current) vscode.postMessage({ command, sessionId: current.sessionId }); }
el('stop').addEventListener('click', () => { if (current?.canStop) { el('stop').disabled = true; request(commands.STOP); } });
el('copy').addEventListener('click', () => { if (current?.completed) request(commands.COPY); });
el('save').addEventListener('click', () => { if (current?.completed) request(commands.SAVE); });
el('auto-scroll').addEventListener('click', () => { autoScroll = !autoScroll; vscode.setState({ autoScroll }); scrollLabel(); if (autoScroll) el('transcript').scrollTop = el('transcript').scrollHeight; });
window.addEventListener('message', event => { if (event.data?.command === commands.STATE) render(event.data.payload); });
scrollLabel(); setInterval(elapsed, 250); vscode.postMessage({ command: commands.READY });
</script></body></html>`;
    }
}
