import { setImmediate } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { AiBridgeError, MAX_COMPILE_LOG_BYTES, type CompileLogRequest, type CompileLogSummary } from './contracts';
import { matchesCompileFile, matchesCompileInvocation } from './compileLogFiles';
import { parseCompileDiagnostic } from './compileOutput';
import { BoundedText } from './processRunner';

export const COMPILE_LINE_BYTES = 1024 * 1024;
const PAGE_BYTES = 32 * 1024;
const PREVIEW_BYTES = 2048;
const LF = 10;

/** Keep the CLI's longer internal tail for IntelliSense, independent of the MCP preview. */
export function compilePreview(result: { stdout: string; stderr: string; truncated: boolean }) {
    const tail = (text: string) => {
        const bytes = Buffer.from(text);
        let start = Math.max(0, bytes.length - PREVIEW_BYTES);
        while ((bytes[start] & 0xc0) === 0x80) { start++; }
        return bytes.toString('utf8', start);
    };
    const stdout = tail(result.stdout);
    const stderr = tail(result.stderr);
    return { stdout, stderr, truncated: result.truncated || stdout !== result.stdout || stderr !== result.stderr };
}

interface CompileLog {
    sketchPath: string;
    operationId: string;
    finished?: { bytes: Buffer; summary: CompileLogSummary };
}

function matches(line: string, sketchPath: string, query: CompileLogRequest): boolean {
    const text = stripVTControlCharacters(line).trim();
    if (query.filter === 'invocation') { return matchesCompileInvocation(text, query.file!); }
    const diagnostic = parseCompileDiagnostic(text, sketchPath);
    if (!diagnostic || (query.file && (!diagnostic.file || !matchesCompileFile(diagnostic.file, query.file)))) { return false; }
    return query.filter === 'diagnostics' || (query.filter === 'errors' && diagnostic.severity === 'error') ||
        (query.filter === 'warnings' && diagnostic.severity === 'warning');
}

/** One window's latest assistant compile. Only already-redacted process lines enter the cache. */
export class CompileLogStore {
    private current?: CompileLog;

    public constructor(private readonly capacity = MAX_COMPILE_LOG_BYTES) {}

    public clear(): void { this.current = undefined; }

    public begin(sketchPath: string, operationId: string) {
        const log: CompileLog = { sketchPath, operationId };
        this.current = log;
        // One byte of lookbehind distinguishes a whole first retained line from a fragment.
        const buffer = new BoundedText(this.capacity + 1);
        return {
            append(line: string) {
                // runProcess flushes each stream's unterminated final line separately.
                buffer.append(line.endsWith('\n') ? line : line + '\n');
            },
            finish: (linesOmitted = false): CompileLogSummary => {
                const notes: string[] = [];
                let bytes = buffer.retainedBytes();
                if (bytes.length > this.capacity) {
                    const newline = bytes.indexOf(LF);
                    bytes = bytes.subarray(newline < 0 ? bytes.length : newline + 1);
                    notes.push('The local log reached its byte limit. Only the most recent whole lines are retained.');
                }
                if (linesOmitted) { notes.push('Some lines were omitted because they were oversized or exceeded redaction limits.'); }
                const summary = { complete: notes.length === 0, retainedBytes: bytes.length, notes };
                log.finished = { bytes, summary };
                return summary;
            },
        };
    }

    public async read(sketchPath: string, query: CompileLogRequest, signal: AbortSignal) {
        const log = this.current;
        const unavailable = () => new AiBridgeError('COMPILE_LOG_UNAVAILABLE',
            'Use the operationId of the latest finished compile_sketch in this connected sketch window.');
        if (!log?.finished || log.operationId !== query.operationId || log.sketchPath !== sketchPath) { throw unavailable(); }
        const { bytes, summary } = log.finished;
        const limit = query.limit ?? 100;
        const offset = query.offset ?? 0;
        if (offset > bytes.length || (bytes[offset] & 0xc0) === 0x80) {
            throw new AiBridgeError('INVALID_ARGUMENTS', 'Use the nextOffset returned for this log query.');
        }
        // Re-evaluate the entire line when continuing an oversized compiler command.
        let start = offset ? bytes.lastIndexOf(LF, offset - 1) + 1 : 0;
        if (query.filter === 'tail') {
            let tail = bytes.length;
            for (let i = 0; i < limit && tail; i++) {
                tail = tail < 2 ? 0 : bytes.lastIndexOf(LF, tail - 2) + 1;
            }
            start = Math.max(start, tail);
        }
        const parts: Buffer[] = [];
        let returnedBytes = 0;
        let nextOffset: number | undefined;
        let checkpoint = start;
        let scanned = 0;
        while (start < bytes.length) {
            if (start - checkpoint >= 256 * 1024 || scanned++ >= 2048) {
                await setImmediate();
                checkpoint = start;
                scanned = 0;
                if (this.current !== log) { throw unavailable(); }
            }
            if (signal.aborted) { throw new AiBridgeError('CANCELED', 'The log request was canceled.'); }
            const end = bytes.indexOf(LF, start) + 1;
            const from = Math.max(start, offset);
            const include = query.filter === 'tail' || matches(bytes.toString('utf8', start, end - 1), sketchPath, query);
            start = end;
            if (!include) { continue; }
            // Prefer whole lines. A single long match can span several UTF-8-safe pages.
            if (parts.length >= limit || (parts.length && returnedBytes + end - from > PAGE_BYTES)) {
                nextOffset = from;
                break;
            }
            let to = Math.min(end, from + PAGE_BYTES);
            while (to < end && (bytes[to] & 0xc0) === 0x80) { to--; }
            parts.push(bytes.subarray(from, to));
            returnedBytes += to - from;
            if (to < end) { nextOffset = to; break; }
        }
        return {
            schemaVersion: 1, operationId: log.operationId, filter: query.filter, compileLog: summary,
            output: Buffer.concat(parts, returnedBytes).toString('utf8'), returnedBytes,
            ...(nextOffset !== undefined ? { nextOffset } : {}),
            ...(!returnedBytes && query.filter === 'invocation' ? {
                note: 'No matching compiler invocation was found. Enable Verbose Compile before building. Cached sources may require a clean compile.',
            } : {}),
        };
    }
}
