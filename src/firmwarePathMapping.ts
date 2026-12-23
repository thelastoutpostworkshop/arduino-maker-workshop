import * as path from 'node:path';
import { AiBridgeError } from './ai/contracts';

interface MappingOptions {
    sketchPath: string;
    buildPath: string;
    userDirectory?: string;
    localLibraries: string[];
    properties: unknown;
}

function unsupported(): never {
    throw new AiBridgeError('PATH_MAPPING_UNSUPPORTED',
        'Remove local paths requires GCC recipes with compiler extra flags. Check the selected board platform or disable the option for this profile.');
}

/** Only read raw, unexpanded values so platform flags containing property references survive intact. */
function readProperties(data: unknown): Map<string, string> {
    const values = (data as { builder_result?: { build_properties?: unknown } } | undefined)?.builder_result?.build_properties;
    if (!Array.isArray(values)) { unsupported(); }
    const properties = new Map<string, string>();
    for (const entry of values) {
        const separator = typeof entry === 'string' ? entry.indexOf('=') : -1;
        if (separator <= 0) { unsupported(); }
        properties.set(entry.slice(0, separator), entry.slice(separator + 1));
    }
    return properties;
}

/** Construct a single argv copy. Never store machine-specific flags in a sketch or inspection. */
export function mapFirmwarePaths(args: readonly string[], options: MappingOptions): string[] {
    const properties = readProperties(options.properties);
    const paths = new Map<string, string>();
    const add = (directory: string, label: string) => {
        const normalized = path.normalize(directory);
        // Quotes and Arduino property references could escape the intended recipe argument.
        if (!path.isAbsolute(normalized) || path.parse(normalized).root === normalized ||
            /[\x00-\x1f\x7f"{}=]/.test(normalized)) {
            throw new AiBridgeError('INVALID_MAPPING_PATH', 'A firmware source directory cannot be represented safely in a GCC prefix map.');
        }
        paths.set(path.resolve(normalized), label);
    };
    const hardware = properties.get('runtime.hardware.path');
    const platform = properties.get('runtime.platform.path');
    if (!platform) { unsupported(); }
    // Profile platforms, tools and indexed libraries share the CLI internal cache.
    if (hardware) {
        add(hardware, 'arduino');
        if (path.basename(hardware) === 'internal') {
            add(path.join(hardware, '..', 'packages'), 'packages');
        }
    }
    add(platform, 'platform');
    if (options.userDirectory) { add(path.join(options.userDirectory, 'libraries'), 'libraries'); }
    for (const [key, value] of properties) {
        if ((key === 'compiler.path' || /^runtime\.tools\..+\.path$/.test(key)) && path.isAbsolute(value)) {
            const directory = path.resolve(value);
            if (![...paths.keys()].some(root => directory === root || directory.startsWith(root + path.sep))) {
                add(directory, 'tools');
            }
        }
    }
    options.localLibraries.forEach((dir, index) => add(path.resolve(options.sketchPath, dir), 'library-' + (index + 1)));
    add(options.sketchPath, 'sketch');
    add(options.buildPath, 'build');
    // GCC considers the last matching mapping first. Keep more specific roots last.
    const flags = [...paths].sort(([a], [b]) => a.length - b.length)
        .map(([directory, label]) => '"-ffile-prefix-map=' + directory + '=' + label + '"').join(' ');
    const result = [...args];
    for (const language of ['c', 'cpp', 'S']) {
        const recipe = properties.get('recipe.' + language + '.o.pattern');
        if (language === 'S' && !recipe) { continue; }
        const property = 'compiler.' + language + '.extra_flags';
        const compiler = properties.get('compiler.' + language + '.cmd') ?? '';
        if (!recipe?.includes('{' + property + '}') || !/(?:gcc|g\+\+)(?:\.exe)?$/.test(compiler)) { unsupported(); }
        const prefix = property + '=';
        const matches = result.map((arg, index) => arg.startsWith(prefix) && result[index - 1] === '--build-property' ? index : -1)
            .filter(index => index >= 0);
        if (matches.length > 1) {
            throw new AiBridgeError('AMBIGUOUS_BUILD_PROPERTIES', 'Combine duplicate compiler extra flag entries before enabling Remove local paths.');
        }
        const previous = matches.length ? result[matches[0]].slice(prefix.length) : properties.get(property) ?? '';
        if (/[\x00\r\n]/.test(previous) || previous.includes('<redacted>')) { unsupported(); }
        const value = prefix + (previous ? previous + ' ' : '') + flags;
        if (matches.length) { result[matches[0]] = value; }
        else { result.splice(1, 0, '--build-property', value); }
    }
    return result;
}
