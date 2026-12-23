import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AiBridgeError, type AiDiscoveryQuery, type AiToolInput, type ProfileEdits, type ProjectInspection } from './contracts';
import { verifyIndexedRelease } from './libraryInstallation';
import { requireIndexedPlatformRelease } from './platformDiscovery';
import { commitProfileEdit, prepareProfileEdit, type ProfileEditPlan } from './profileEdits';
import { collectSensitiveValues, redactForAssistant } from './redaction';
import { profileEdits } from './toolInputs';

interface EditContext {
    target: ProjectInspection;
    toolchain: string;
    signal: AbortSignal;
    query(request: AiDiscoveryQuery, signal: AbortSignal): Promise<unknown>;
    assertCurrent(): void;
}

interface Validation {
    boardVersion?: string;
    selectedOptions: { option: string; value: string; label: string }[];
    notes: string[];
}

interface Preview {
    sketchPath: string;
    profile: string;
    edits: ProfileEdits;
    inputFingerprint: string;
    fileFingerprint: string;
    toolchain: string;
    validation: Validation;
}

const record = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);

function invalidMetadata(): never {
    throw new AiBridgeError('BOARD_METADATA_INCOMPLETE', 'Could not verify the complete board configuration. Check the installed board package in Arduino Home.');
}

// Use the full CLI response for the proposed FQBN. The assistant-facing board
// summary can omit values that fall outside its output budget.
function checkBoard(raw: unknown, plan: ProfileEditPlan, edits: ProfileEdits, target: ProjectInspection, result: Validation) {
    const [vendor, architecture, board, choices] = plan.fqbn.split(':');
    const platform = vendor + ':' + architecture;
    if (!record(raw) || raw.fqbn !== platform + ':' + board || raw.error || raw.success === false ||
        typeof raw.version !== 'string' || !raw.version || raw.version.length > 128 ||
        (raw.warnings !== undefined && (!Array.isArray(raw.warnings) || raw.warnings.length))) { invalidMetadata(); }
    const pin = plan.platforms.find(entry => entry.id === platform)?.version;
    if (pin && raw.version !== pin) {
        throw new AiBridgeError('BOARD_VERSION_MISMATCH', 'Board options and compiler flags require the exact profile platform version in the standard Arduino CLI installation. Check the version in Boards Manager.');
    }
    result.boardVersion = raw.version;
    const options = new Map<string, unknown[]>();
    if (raw.config_options !== undefined) {
        if (!Array.isArray(raw.config_options)) { invalidMetadata(); }
        for (const item of raw.config_options) {
            if (!record(item) || typeof item.option !== 'string' || !Array.isArray(item.values) || options.has(item.option)) { invalidMetadata(); }
            options.set(item.option, item.values);
        }
    }
    const expected = new Map<string, string | null>();
    for (const choice of choices?.split(',') ?? []) {
        const [key, value] = choice.split('=');
        if (!key || !value || expected.has(key)) { invalidMetadata(); }
        expected.set(key, value);
    }
    for (const [key, value] of Object.entries(edits.boardOptions ?? {})) {
        if (value === null) { expected.set(key, null); }
    }
    for (const [key, value] of expected) {
        const selected = options.get(key)?.filter(record).filter(option => option.selected === true);
        if (selected?.length !== 1 || typeof selected[0].value !== 'string' || (value !== null && selected[0].value !== value)) {
            throw new AiBridgeError('INVALID_BOARD_OPTION', 'The proposed option ' + key + ' is unavailable for this board. Check get_board_details.');
        }
        if (edits.boardOptions && Object.hasOwn(edits.boardOptions, key)) {
            const label = selected[0].value_label;
            if (typeof label !== 'string' || label.length > 512 || /[\x00-\x1f\x7f]/.test(label)) { invalidMetadata(); }
            result.selectedOptions.push({ option: key, value: selected[0].value, label });
            if (key === 'PartitionScheme') {
                result.notes.push('Check flash capacity and the new partition layout before uploading. ' + label);
            }
        }
    }
    const properties = new Set(Object.keys(edits.buildProperties ?? {}).filter(key => edits.buildProperties?.[key] !== null));
    if (edits.defines && Object.values(edits.defines).some(value => value !== null)) {
        properties.add('compiler.c.extra_flags');
        properties.add('compiler.cpp.extra_flags');
    }
    for (const key of properties) {
        const prefix = key + '=';
        const flags = Array.isArray(raw.build_properties)
            ? raw.build_properties.filter((line): line is string => typeof line === 'string' && line.startsWith(prefix)) : [];
        if (flags.length !== 1) {
            throw new AiBridgeError('UNSUPPORTED_BUILD_PROPERTY', 'This board does not expose ' + key + ' as a compiler property.');
        }
        if (flags[0].slice(prefix.length).trim() && !target.buildProperties.some(item => item.startsWith(prefix))) {
            throw new AiBridgeError('BUILD_PROPERTY_CONFLICT', 'The platform already supplies ' + key + '. Replacing its default flags requires manual review.');
        }
    }
}

async function validate(plan: ProfileEditPlan, edits: ProfileEdits, context: EditContext) {
    const { target, signal, assertCurrent } = context;
    const checked = async (request: AiDiscoveryQuery) => {
        assertCurrent();
        const raw = await context.query(request, signal);
        assertCurrent();
        return raw;
    };
    const result: Validation = { selectedOptions: [], notes: [] };
    const sketchPath = target.sketchPath;
    for (const [query, version] of Object.entries(edits.platforms ?? {})) {
        requireIndexedPlatformRelease(await checked({ kind: 'platformSearch', sketchPath, query }), query, version);
    }
    for (const [query, version] of Object.entries(edits.libraries ?? {})) {
        verifyIndexedRelease(await checked({ kind: 'librarySearch', sketchPath, query }), query, version);
    }
    if (edits.boardOptions || edits.defines || edits.buildProperties) {
        const raw = await checked({ kind: 'boardDetails', sketchPath, fqbn: plan.fqbn });
        checkBoard(raw, plan, edits, target, result);
    } else if (edits.platforms) {
        result.notes.push('The requested platform versions are indexed. Compile the profile to check its board configuration with the new versions.');
    }
    if (edits.removeLocalPaths) {
        result.notes.push('Compiler support is checked at build time. Precompiled libraries and literal strings can still contain paths.');
    }
    return result;
}

function stale(): never {
    throw new AiBridgeError('STALE_PREVIEW', 'This preview is unavailable or the sketch, profile or toolchain changed. Preview the changes again before saving.');
}

/** Keep only the bounded typed request and verification data, never a cached YAML file. */
export class ProfileEditor {
    private previews = new Map<string, Preview>();

    public clear() { this.previews = new Map(); }

    public async edit(input: AiToolInput, context: EditContext) {
        const { target, assertCurrent, toolchain } = context;
        const previews = this.previews;
        const profile = input.profile!;
        assertCurrent();
        const prior = input.previewId ? previews.get(input.previewId) : undefined;
        if (input.previewId && (!prior || prior.sketchPath !== target.sketchPath || prior.profile !== profile ||
            prior.inputFingerprint !== target.fingerprint || prior.toolchain !== toolchain)) { stale(); }
        const edits = prior?.edits ?? profileEdits(input);
        const plan = prepareProfileEdit(target.sketchPath, profile, edits);
        if (prior && prior.fileFingerprint !== plan.fingerprint) { stale(); }
        const validation = await validate(plan, edits, context);
        assertCurrent();
        if (previews !== this.previews || (prior && !isDeepStrictEqual(prior.validation, validation))) { stale(); }
        const secrets = collectSensitiveValues([...target.buildProperties, ...Object.values(edits.buildProperties ?? {}).filter((v): v is string => !!v)]);
        // The edit engine masks credential fields. Also hide known values appearing in other flags.
        const changes = redactForAssistant(plan.changes, secrets) as ProfileEditPlan['changes'];
        const notes = [...plan.notes, ...validation.notes];
        const response = {
            schemaVersion: 1, status: 'success', profile, changes, notes,
            boardVersion: validation.boardVersion, selectedOptions: validation.selectedOptions,
        };
        if (!changes.length) { return { ...response, applied: false, notes: [...notes, 'The requested settings already match this profile.'] }; }
        if (!prior) {
            const previewId = randomUUID();
            if (previews.size >= 16) { previews.delete(previews.keys().next().value!); }
            previews.set(previewId, {
                profile, sketchPath: target.sketchPath, edits, toolchain, validation,
                inputFingerprint: target.fingerprint, fileFingerprint: plan.fingerprint,
            });
            return { ...response, previewId, applied: false };
        }
        commitProfileEdit(plan, assertCurrent);
        // All previews in the same sketch refer to the previous YAML.
        for (const [id, entry] of previews) {
            if (entry.sketchPath === target.sketchPath) { previews.delete(id); }
        }
        return { ...response, applied: true };
    }
}
