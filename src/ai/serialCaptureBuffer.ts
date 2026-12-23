import { StringDecoder } from 'node:string_decoder';
import { BoundedText } from './processRunner';
import { exceedsRedactionBudget, redactText } from './redaction';
import { serialSnapshotText } from './serialCaptureUpdates';

const MAX_EVENT_LINE_BYTES = 64 * 1024;
const LF = 10;

/** Fixed captures keep a prefix. Event waits scan whole lines and keep only a redacted tail. */
export class SerialCaptureBuffer {
    private readonly buffer: Buffer;
    private readonly tail?: BoundedText;
    private readonly secrets: readonly string[];
    private readonly suppress: boolean;
    private length = 0;
    private completeLength = 0;
    private dropping = false;
    private oversized = false;
    public received = 0;
    public omitted = false;
    public matchedEvent?: string;

    constructor(private readonly limit: number, secrets: readonly string[], private readonly until?: readonly string[]) {
        this.buffer = Buffer.alloc(until ? MAX_EVENT_LINE_BYTES : limit);
        this.secrets = until && !exceedsRedactionBudget(secrets)
            ? secrets.flatMap(value => value.split(/\r?\n/)).filter(Boolean) : secrets;
        this.suppress = exceedsRedactionBudget(this.secrets);
        // One byte of lookbehind tells us whether a whole line begins at the tail boundary.
        if (until) { this.tail = new BoundedText(limit + 1); }
    }

    public append(chunk: Buffer): 'output_limit' | 'matched' | undefined {
        if (this.matchedEvent) { return 'matched'; }
        this.received = Math.min(Number.MAX_SAFE_INTEGER, this.received + chunk.length);
        if (!this.tail || !this.until) {
            const count = Math.min(chunk.length, this.limit - this.length);
            chunk.copy(this.buffer, this.length, 0, count);
            const newline = chunk.subarray(0, count).lastIndexOf(LF);
            if (newline >= 0) { this.completeLength = this.length + newline + 1; }
            this.length += count;
            return this.received >= this.limit ? 'output_limit' : undefined;
        }
        if (this.suppress) { return; }
        let start = 0;
        while (start < chunk.length) {
            const newline = chunk.indexOf(LF, start);
            const end = newline < 0 ? chunk.length : newline + 1;
            if (!this.dropping) {
                if (this.length + end - start > this.buffer.length) {
                    this.dropping = true;
                    this.oversized = true;
                } else {
                    this.length += chunk.copy(this.buffer, this.length, start, end);
                }
            }
            if (newline < 0) { return; }
            if (!this.dropping) {
                // Redact before matching, retention or publication. A credential or
                // UTF-8 code point can span any number of incoming monitor chunks.
                const line = redactText(this.buffer.toString('utf8', 0, this.length - 1), this.secrets) + '\n';
                this.tail.append(line);
                let first = line.length;
                for (const event of this.until) {
                    const index = line.indexOf(event);
                    if (index >= 0 && index < first) {
                        first = index;
                        this.matchedEvent = event;
                    }
                }
            }
            this.length = 0;
            this.dropping = false;
            if (this.matchedEvent) { return 'matched'; }
            start = end;
        }
    }

    public get hasIncompleteLine(): boolean { return this.dropping || this.length > this.completeLength; }

    /** A disconnect or stop must never join partial lines across observation gaps. */
    public discardIncomplete(): void {
        if (this.hasIncompleteLine) {
            this.length = this.completeLength;
            this.dropping = false;
            this.omitted = true;
        }
    }

    public snapshot(final = false): { text: string; truncated: boolean } {
        if (this.tail) {
            const bytes = this.tail.retainedBytes();
            const rolled = bytes.length > this.limit;
            const start = rolled ? bytes.indexOf(LF) + 1 : 0;
            return { text: bytes.toString('utf8', start), truncated: rolled || this.omitted || this.oversized || this.suppress };
        }
        const decoded = new StringDecoder('utf8').write(this.buffer.subarray(0, final ? this.length : this.completeLength));
        if (!final) { return serialSnapshotText(decoded, this.limit, this.secrets); }
        const bytes = Buffer.from(redactText(decoded, this.secrets));
        return { text: new StringDecoder('utf8').write(bytes.subarray(0, this.limit)), truncated: bytes.length > this.limit };
    }

    public addEventNotes(notes: string[]): void {
        if (!this.tail) { return; }
        notes.push('Event matching checks complete, redacted lines. The transcript keeps the most recent whole lines that fit.');
        if (this.oversized) { notes.push('Lines exceeding 64 KiB were skipped during event matching and retention.'); }
        if (this.suppress) { notes.push('Serial text and event matching were suppressed because the redaction budget was exceeded.'); }
    }
}
