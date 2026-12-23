import * as path from 'node:path';
import { isCompilerCommand } from './compileOutput';

/** Compare logged paths as text. Relative requests match whole trailing path segments. */
export function matchesCompileFile(actual: string, requested: string): boolean {
    const windows = /^[A-Za-z]:[\\/]|^[\\/]{2}/.test(actual) || actual.includes('\\') ||
        (process.platform === 'win32' && !actual.startsWith('/'));
    const normalize = (value: string) => windows
        ? path.win32.normalize(value).replace(/\\/g, '/').toLowerCase()
        : path.posix.normalize(value.replace(/\\/g, '/'));
    const file = normalize(actual);
    const query = normalize(requested);
    const matches = (candidate: string) => candidate === query ||
        (!path.win32.isAbsolute(query) && candidate.endsWith('/' + query));
    // Arduino preprocesses the main sketch into a generated translation unit.
    return matches(file) || (/\.(?:ino|pde)\.cpp$/.test(file) && matches(file.slice(0, -4)));
}

// The CLI may quote the entire argument or just a path inside a flag. Preserve
// Windows separators while handling escaped quotes in compiler definitions.
function* argumentsOf(line: string): Generator<string> {
    let quote = '';
    let value = '';
    let start = 0;
    for (let i = 0; i < line.length; i++) {
        const character = line[i];
        if (character === '\\' && quote !== "'" && (line[i + 1] === '"' || (!quote && line[i + 1] === ' '))) {
            value += line.slice(start, i);
            start = ++i;
        } else if (character === quote || (!quote && (character === '"' || character === "'"))) {
            value += line.slice(start, i);
            start = i + 1;
            quote = quote ? '' : character;
        } else if (!quote && (character === ' ' || character === '\t')) {
            value += line.slice(start, i);
            if (value) { yield value; }
            value = '';
            start = i + 1;
        }
    }
    value += line.slice(start);
    if (value && !quote) { yield value; }
}

const pairedOptions = new Set([
    '-o', '--output', '-MF', '-MT', '-MQ', '-MJ', '-D', '-U', '-I', '-L', '-B', '-x',
    '-include', '-include-pch', '-imacros', '-isystem', '-iquote', '-idirafter', '-isysroot', '--sysroot',
    '-Xclang', '-Xassembler', '-Xpreprocessor', '-Xlinker', '-target', '--target',
]);
const otherPhases = new Set(['-E', '-S', '-M', '-MM', '-fsyntax-only']);

/** Match an explicit source operand of a logged compilation, without expanding response files. */
export function matchesCompileInvocation(line: string, requested: string): boolean {
    if (!isCompilerCommand(line)) { return false; }
    // Skip tokenizing unrelated verbose commands. Escaped spaces and quotes
    // may interrupt a filename in the log, so only check its literal prefix.
    const prefix = path.win32.basename(requested).split(/[ "]/, 1)[0];
    if (!line.toLowerCase().includes(prefix.toLowerCase())) { return false; }
    let compile = false;
    let found = false;
    let skip = true; // The first word is the compiler executable.
    for (const arg of argumentsOf(line)) {
        if (skip) { skip = false; continue; }
        if (otherPhases.has(arg)) { return false; }
        if (arg === '-c') { compile = true; continue; }
        if (pairedOptions.has(arg)) { skip = true; continue; }
        if (!arg.startsWith('-') && !arg.startsWith('@') && matchesCompileFile(arg, requested)) {
            found = true;
        }
    }
    return compile && found;
}
