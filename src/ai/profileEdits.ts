import { isMap, isPair, isScalar, isSeq, stringify, type YAMLMap, type YAMLSeq } from 'yaml';
import { AiBridgeError, type ProfileEdits } from './contracts';
import { inspectDeclaredDependencies } from './profileDependencies';
import { openProfileForEdit } from './profileManagement';
import { redactForAssistant } from './redaction';
import { profileEdits } from './toolInputs';

type Value = string | boolean | null;
type Change = { field: string; before: Value; after: Value };
export interface ProfileEditPlan {
    profile: string;
    fqbn: string;
    changes: Change[];
    notes: string[];
    platforms: { id: string; version?: string }[];
    libraries: { name: string; version?: string }[];
    fingerprint: string;
}

const commits = new WeakMap<ProfileEditPlan, (guard: () => void) => void>();
const entries = <T>(values?: Record<string, T>) => Object.entries(values ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);

function invalid(message: string): never {
    throw new AiBridgeError('INVALID_PROFILE_EDIT', message);
}
function unsupported(): never {
    throw new AiBridgeError('UNSUPPORTED_PROFILE_YAML', 'This YAML layout cannot be edited while preserving comments and formatting. Use single-line field values and ordinary lists.');
}

/** Splice only touched tokens. Reparse and check the entire resulting document before accepting the preview. */
class YamlEdits {
    private patches: { start: number; end: number; replacement: string }[] = [];
    private removed = new Map<YAMLMap | YAMLSeq, Set<number>>();
    private eol: string;

    constructor(private readonly text: string, private readonly indent: number) {
        this.eol = text.includes('\r\n') ? '\r\n' : '\n';
    }

    replace(node: unknown, value: string | boolean, flow: boolean | undefined) {
        if (!isScalar(node) || !node.range) { unsupported(); }
        if (node.value === value) { return; }
        const [start, end] = node.range;
        if (/[\r\n]/.test(this.text.slice(start, end))) { unsupported(); }
        let replacement = stringify(value, { lineWidth: 0 }).trimEnd();
        if (typeof value === 'string') {
            if (node.type === 'QUOTE_SINGLE') { replacement = "'" + value.replace(/'/g, "''") + "'"; }
            else if (node.type === 'QUOTE_DOUBLE' || (flow && /[\[\]{},]/.test(value))) { replacement = JSON.stringify(value); }
        }
        this.patches.push({ start, end, replacement });
    }

    append(collection: YAMLMap | YAMLSeq, fields: Record<string, unknown> | string[]) {
        if (!Object.keys(fields).length) { return; }
        if (collection.flow) {
            const content = stringify(fields, { collectionStyle: 'flow', lineWidth: 0 }).trim().slice(1, -1).trim();
            const kept = collection.items.filter((_, index) => !this.removed.get(collection)?.has(index));
            const last = kept.at(-1);
            if (isSeq(collection) && isScalar(last) && last.range) {
                const start = last.range[1];
                this.patches.push({ start, end: start, replacement: ', ' + content });
            } else {
                const start = collection.range![0] + 1;
                this.patches.push({ start, end: start, replacement: content + (kept.length ? ', ' : '') });
            }
        } else {
            const { indent } = collection.srcToken as { indent: number };
            const content = stringify(fields, { lineWidth: 0, indent: this.indent }).trimEnd()
                .split('\n').map(line => ' '.repeat(indent) + line).join(this.eol);
            const start = collection.range![1];
            const replacement = this.text[start - 1] === '\n' ? content + this.eol : this.eol + content;
            this.patches.push({ start, end: start, replacement });
        }
    }

    remove(collection: YAMLMap | YAMLSeq, index: number) {
        const indexes = this.removed.get(collection) ?? new Set<number>();
        indexes.add(index);
        this.removed.set(collection, indexes);
    }

    private drop(collection: YAMLMap | YAMLSeq, index: number, removed: Set<number>) {
        const item = collection.items[index];
        const first = isPair(item) ? item.key : item;
        const last = isPair(item) ? item.value : item;
        if (!isScalar(first) || !first.range || (!isScalar(last) && !isSeq(last)) || !last.range) { unsupported(); }
        let start = first.range[0];
        let end = last.range[1];
        // An emptied block list has its own item removals. Only remove its header here.
        if (isSeq(last) && !last.flow) {
            const colon = /^[ \t]*:/.exec(this.text.slice(first.range[1]));
            if (!colon) { unsupported(); }
            end = first.range[1] + colon[0].length;
        }
        if (/[\r\n]/.test(this.text.slice(start, end))) { unsupported(); }
        if (collection.flow) {
            const token = collection.srcToken;
            if (token?.type !== 'flow-collection') { unsupported(); }
            // Drop the preceding comma unless all earlier entries are also gone.
            const hasPrevious = collection.items.slice(0, index).some((_, i) => !removed.has(i));
            const comma = token.items[hasPrevious ? index : index + 1]?.start.find(piece => piece.type === 'comma');
            if (comma) {
                if (hasPrevious) { start = comma.offset; } else { end = comma.offset + 1; }
                if (/[\r\n]/.test(this.text.slice(start, end))) { unsupported(); }
            }
            this.patches.push({ start, end, replacement: '' });
        } else {
            const lineStart = this.text.lastIndexOf('\n', start - 1) + 1;
            const prefix = this.text.slice(lineStart, start);
            const indent = isPair(item) ? /^(?:\ufeff)? *$/.exec(prefix)?.[0] : /^( *)-[ \t]+$/.exec(prefix)?.[1];
            if (indent === undefined) { unsupported(); }
            const suffix = /^[ \t]*(?:(?=#)|\r?\n|$)/.exec(this.text.slice(end));
            if (!suffix) { unsupported(); }
            end += suffix[0].length;
            const replacement = this.text[end] === '#' ? indent : indent.startsWith('\ufeff') ? '\ufeff' : '';
            this.patches.push({ start: lineStart, end, replacement });
        }
    }

    render() {
        for (const [collection, indexes] of this.removed) {
            for (const index of indexes) { this.drop(collection, index, indexes); }
        }
        let position = 0;
        let updated = '';
        for (const { start, end, replacement } of this.patches.sort((a, b) => a.start - b.start || a.end - b.end)) {
            if (start < position) { unsupported(); }
            updated += this.text.slice(position, start) + replacement;
            position = end;
        }
        return updated + this.text.slice(position);
    }
}

type Target = ReturnType<typeof openProfileForEdit>;
type Report = (field: string, before: Value, after: Value) => void;

function editBoard({ source, map }: Target, yaml: YamlEdits, edits: ProfileEdits, report: Report) {
    const [vendor, architecture, board, settings] = (source.fqbn as string).split(':');
    const options = new Map<string, string>();
    for (const pair of settings?.split(',') ?? []) {
        const [key, value] = pair.split('=');
        options.set(key, value);
    }
    for (const [key, value] of entries(edits.boardOptions)) {
        report('boardOptions.' + key, options.get(key) ?? null, value);
        if (value === null) { options.delete(key); } else { options.set(key, value); }
    }
    const fqbn = [vendor, architecture, board].join(':') + (options.size ? ':' + [...options].map(pair => pair.join('=')).join(',') : '');
    yaml.replace(map.get('fqbn', true), fqbn, map.flow);
    source.fqbn = fqbn;
    return fqbn;
}

/** Rows are matched by declared name. Keep project-local entries, transitive markers and index URLs intact. */
function editPins({ source, map }: Target, yaml: YamlEdits, edits: ProfileEdits, report: Report) {
    const deps = inspectDeclaredDependencies(source);
    if (deps.issues.length) {
        invalid('Resolve invalid or incomplete dependency declarations before changing versions, board options or compiler flags.');
    }
    const boardPlatform = (source.fqbn as string).split(':').slice(0, 2).join(':');
    if (deps.platforms.filter(item => item.id === boardPlatform).length > 1) {
        invalid('This profile declares its board platform more than once. Resolve duplicate pins first.');
    }
    for (const kind of ['libraries', 'platforms'] as const) {
        const rows = source[kind] as (string | Record<string, string>)[];
        const list = map.get(kind, true);
        for (const [name, version] of entries(edits[kind])) {
            const matching = deps[kind].map((dep, index) => ({ dep, index })).filter(({ dep }) =>
                'id' in dep ? dep.id === name : dep.kind === 'index' && dep.name === name);
            if (matching.length !== 1 || !isSeq(list)) { invalid('Version changes require one existing indexed declaration for each requested dependency.'); }
            const { dep, index } = matching[0];
            const before = 'version' in dep ? dep.version : undefined;
            if (before === version) { continue; }
            const key = kind === 'platforms' ? 'platform' : 'dependency';
            const node = list.items[index];
            const row = rows[index];
            const value = typeof row === 'string' ? row : row[key];
            const replacement = before ? value.replace(/\(([^()]*)\)(\s*)$/, '(' + version + ')$2') : value.trimEnd() + ' (' + version + ')';
            yaml.replace(isMap(node) ? node.get(key, true) : node, replacement, isMap(node) ? node.flow : list.flow);
            if (typeof row === 'string') { rows[index] = replacement; } else { row[key] = replacement; }
            report(kind + '.' + name, before ?? null, version);
        }
    }
}

/** Retain whitespace and unrelated flags. Never edit a -D inside another quoted argument. */
function changeDefines(raw: string, defines: NonNullable<ProfileEdits['defines']>, checkOnly = false) {
    const previous = new Map<string, string>();
    const pending = new Map(entries(defines));
    const conflict = () => invalid('A requested define conflicts with existing compiler flags. Resolve duplicate, quoted or indirect definitions in the profile first.');
    let position = 0;
    let result = '';
    while (position < raw.length) {
        const start = position;
        let quote = '';
        while (position < raw.length) {
            const ch = raw[position++];
            if (ch === '\\') { position++; }
            else if (quote) { if (ch === quote) { quote = ''; } }
            else if (ch === '"' || ch === "'") { quote = ch; }
            else if (/\s/.test(ch)) { position--; break; }
        }
        if (quote || position > raw.length) { conflict(); }
        const token = raw.slice(start, position);
        const separator = position;
        while (position < raw.length && /\s/.test(raw[position])) { position++; }
        const match = /^-([DU])([A-Za-z_][A-Za-z_0-9]*)(?:=(.*))?$/.exec(token);
        if (token === '-D' || token === '-U' || /^["']-[DU]/.test(token)) { conflict(); }
        if (!match || !Object.hasOwn(defines, match[2])) {
            result += raw.slice(start, position);
            continue;
        }
        const [, op, key, oldValue = '1'] = match;
        if (checkOnly || op !== 'D' || previous.has(key)) { conflict(); }
        previous.set(key, oldValue);
        pending.delete(key);
        const value = defines[key];
        if (value !== null) {
            result += (oldValue === value ? token : '-D' + key + '=' + value) + raw.slice(separator, position);
        }
    }
    for (const [key, value] of pending) {
        if (value !== null) { result = (result ? result.trimEnd() + ' ' : '') + '-D' + key + '=' + value; }
    }
    return { previous, value: result.trimEnd() || null };
}

function editFlags({ source, map }: Target, yaml: YamlEdits, edits: ProfileEdits, report: Report, additions: Record<string, unknown>) {
    if (!edits.defines && !edits.buildProperties) { return; }
    const list = map.get('build_properties', true);
    const raw = source.build_properties ?? [];
    if (!Array.isArray(raw) || (list && !isSeq(list))) { invalid('Profile build_properties must be a list of single-line strings.'); }
    const flags = new Map<string, { index: number; value: string }>();
    const changed = new Map(entries(edits.buildProperties));
    const languages = ['compiler.c.extra_flags', 'compiler.cpp.extra_flags'];
    raw.forEach((row, index) => {
        if (typeof row !== 'string' || /[\0\r\n]/.test(row)) { invalid('Profile build_properties must be a list of single-line strings.'); }
        const separator = row.indexOf('=');
        if (separator <= 0) { invalid('Build properties must use name=value syntax.'); }
        const key = row.slice(0, separator).trim();
        const value = row.slice(separator + 1).trim();
        if (changed.has(key) || (edits.defines && languages.includes(key))) {
            if (flags.has(key)) { invalid('The profile contains duplicate entries for a requested compiler property.'); }
            flags.set(key, { index, value });
        } else if (edits.defines && key === 'build.extra_flags') {
            changeDefines(value, edits.defines, true);
        }
    });
    for (const [name, value] of changed) {
        report('buildProperties.' + name, flags.get(name)?.value ?? null, value);
    }
    if (edits.defines) {
        const defines = edits.defines;
        const [c, cpp] = languages.map(key => {
            const existing = flags.get(key)?.value;
            const { previous, value } = changeDefines(existing ?? '', defines);
            if (value || previous.size) { changed.set(key, value); }
            return previous;
        });
        for (const [name, value] of entries(defines)) {
            const field = 'defines.' + name;
            if (c.get(name) === cpp.get(name)) { report(field, c.get(name) ?? null, value); }
            else {
                report(field + ' (C)', c.get(name) ?? null, value);
                report(field + ' (C++)', cpp.get(name) ?? null, value);
            }
        }
    }
    const added: string[] = [];
    const removed = new Set<number>();
    for (const [key, value] of changed) {
        const existing = flags.get(key);
        if ((existing?.value ?? null) === value) { continue; }
        if (!existing) { added.push(key + '=' + value); }
        else if (value === null) { removed.add(existing.index); }
        else if (isSeq(list)) {
            const row = raw[existing.index] as string;
            const replacement = row.slice(0, row.indexOf('=') + 1) + value;
            yaml.replace(list.items[existing.index], replacement, list.flow);
            raw[existing.index] = replacement;
        }
    }
    const updated = raw.filter((_, index) => !removed.has(index)).concat(added);
    if (isSeq(list)) {
        if (updated.length || !list.flow) {
            for (const index of removed) { yaml.remove(list, index); }
        }
        yaml.append(list, added);
        if (!updated.length && removed.size) {
            yaml.remove(map, map.items.findIndex(pair => isScalar(pair.key) && pair.key.value === 'build_properties'));
            delete source.build_properties;
        }
    } else if (added.length) {
        additions.build_properties = added;
    }
    if (updated.length) { source.build_properties = updated; }
}

function editSetting(yaml: YamlEdits, map: YAMLMap, source: Record<string, unknown>, key: string,
    value: string | boolean | null, additions: Record<string, unknown>) {
    if (value === null) {
        if (map.has(key)) {
            yaml.remove(map, map.items.findIndex(pair => isScalar(pair.key) && pair.key.value === key));
            delete source[key];
        }
    } else {
        if (map.has(key)) { yaml.replace(map.get(key, true), value, map.flow); }
        else { additions[key] = value; }
        source[key] = value;
    }
}

export function prepareProfileEdit(sketchPath: string, profile: string, input: ProfileEdits,
    options: { inactive?: boolean } = {}): ProfileEditPlan {
    const edits = profileEdits(input);
    const target = openProfileForEdit(sketchPath, profile, options.inactive === true);
    const { map, source, root, data } = target;
    const column = (node: YAMLMap) => (node.srcToken as { indent: number }).indent;
    const profiles = root.get('profiles', true);
    const indent = isMap(profiles) ? column(map) - column(profiles) : 0;
    const yaml = new YamlEdits(target.text, indent > 0 && indent <= 8 ? indent : 2);
    const changes: Change[] = [];
    const notes: string[] = [];
    const report: Report = (field, before, after) => {
        if (before === after) { return; }
        const clean = (value: Value) => value === null ? null : (redactForAssistant({ [field]: value }) as Record<string, Value>)[field];
        changes.push({ field, before: clean(before), after: clean(after) });
    };
    const fqbn = edits.boardOptions ? editBoard(target, yaml, edits, report) : source.fqbn as string;
    if (edits.libraries || edits.platforms || edits.boardOptions || edits.defines || edits.buildProperties) {
        editPins(target, yaml, edits, report);
    }
    const fields: Record<string, unknown> = {};
    editFlags(target, yaml, edits, report, fields);
    if (edits.removeLocalPaths !== undefined) {
        const before = source.remove_local_paths;
        if (before !== undefined && typeof before !== 'boolean') { invalid('The profile remove_local_paths setting must be a boolean.'); }
        const after = edits.removeLocalPaths ? true : null;
        report('removeLocalPaths', before ?? null, after);
        editSetting(yaml, map, source, 'remove_local_paths', after, fields);
    }
    yaml.append(map, fields);
    if (edits.makeDefault !== undefined) {
        const before = data.default_profile;
        if (before !== undefined && typeof before !== 'string') { invalid('The default_profile setting must be a profile name.'); }
        if (edits.makeDefault || before === profile) {
            const after = edits.makeDefault ? profile : null;
            report('default_profile', before ?? null, after);
            const additions: Record<string, unknown> = {};
            editSetting(yaml, root, data, 'default_profile', after, additions);
            yaml.append(root, additions);
        } else { notes.push('The selected profile is not the YAML default. The default was left unchanged.'); }
    }
    const { fingerprint, commit } = target.prepare(yaml.render());
    const deps = inspectDeclaredDependencies(source);
    const plan: ProfileEditPlan = Object.freeze({
        profile, fqbn, changes, notes, fingerprint,
        platforms: deps.platforms.map(({ id, version }) => ({ id, version })),
        libraries: deps.libraries.flatMap(dep => dep.kind === 'index' ? [{ name: dep.name, version: dep.version }] : []),
    });
    commits.set(plan, commit);
    return plan;
}

export function commitProfileEdit(plan: ProfileEditPlan, assertCurrent: () => void): void {
    const commit = commits.get(plan);
    if (!commit) { throw new AiBridgeError('INVALID_PROFILE_PLAN', 'The change was not prepared or has already been applied.'); }
    commits.delete(plan);
    commit(assertCurrent);
}
