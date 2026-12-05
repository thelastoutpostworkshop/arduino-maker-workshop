import { StringDecoder } from 'node:string_decoder';
import { redactText } from './redaction';
import type { SerialCaptureSnapshot } from './serialCapture';

/** Only complete, redacted lines may leave the capture while it is running. */
export function serialSnapshotText(text: string, limit: number, secrets: readonly string[]): { text: string; truncated: boolean } {
    if (secrets.length > 32 || secrets.reduce((total, value) => total + value.length, 0) > 4096) {
        return { text: '', truncated: true };
    }
    // A known secret can itself span lines. Hold an unfinished literal rather than
    // exposing its first line while the rest is still arriving.
    let heldAt = text.length;
    for (const secret of secrets) {
        if (!secret.includes('\n')) { continue; }
        const start = Math.max(0, text.length - secret.length + 1);
        for (let offset = text.indexOf(secret[0], start); offset >= 0; offset = text.indexOf(secret[0], offset + 1)) {
            if (secret.startsWith(text.slice(offset))) { heldAt = Math.min(heldAt, offset); break; }
        }
    }
    if (heldAt < text.length) { text = text.slice(0, text.lastIndexOf('\n', heldAt - 1) + 1); }
    const bytes = Buffer.from(redactText(text, secrets), 'utf8');
    let decoded = new StringDecoder('utf8').write(bytes.subarray(0, limit));
    const complete = decoded.lastIndexOf('\n') + 1;
    const truncated = bytes.length > limit || complete !== decoded.length;
    decoded = decoded.slice(0, complete);
    return { text: decoded, truncated };
}

/** One pending callback at most; data handlers only schedule, never rescan prefixes. */
export function serialCaptureUpdates(callback: ((snapshot: SerialCaptureSnapshot) => void) | undefined,
    snapshot: () => SerialCaptureSnapshot): { schedule: () => void; flush: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const publish = () => {
        timer = undefined;
        if (!callback) { return; }
        try { callback(snapshot()); } catch { /* A disposed or failing view cannot interrupt capture cleanup. */ }
    };
    return {
        schedule: () => {
            if (!callback || finished || timer) { return; }
            timer = setTimeout(publish, 100);
            timer.unref();
        },
        flush: () => {
            if (finished) { return; }
            finished = true;
            if (timer) { clearTimeout(timer); }
            publish();
        }
    };
}
