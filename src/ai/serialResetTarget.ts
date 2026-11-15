import * as fs from 'node:fs';
import * as path from 'node:path';
import { AiBridgeError } from './contracts';
import { SERIAL_CAPTURE_PORT_PATTERN } from './toolInputs';

export interface ResetPortIdentity {
    address: string;
    /** Lowercase four-digit hexadecimal USB identifiers, without a 0x prefix. */
    vid: string;
    pid: string;
    serialNumber?: string;
}

const PORT_PATTERN = new RegExp(SERIAL_CAPTURE_PORT_PATTERN);
const MAX_DISCOVERED_PORTS = 256;
const MAX_VERSION_ENTRIES = 256;
const VERSION_PATTERN = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validAddress(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 256 && PORT_PATTERN.test(value);
}

function sameAddress(left: string, right: string): boolean {
    return /^COM[1-9][0-9]*$/i.test(left) ? left.toUpperCase() === right.toUpperCase() : left === right;
}

function invalidDiscovery(): never {
    throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Serial port discovery returned an invalid or oversized port list.');
}

function matchingPorts(discovery: unknown, address: string): Record<string, unknown>[] {
    if (!isRecord(discovery) || discovery.error || discovery.success === false
        || !Array.isArray(discovery.detected_ports) || discovery.detected_ports.length > MAX_DISCOVERED_PORTS) {
        return invalidDiscovery();
    }
    const matches: Record<string, unknown>[] = [];
    for (const entry of discovery.detected_ports) {
        if (!isRecord(entry) || !isRecord(entry.port) || typeof entry.port.address !== 'string' || typeof entry.port.protocol !== 'string') {
            return invalidDiscovery();
        }
        if (entry.port.protocol === 'serial' && !validAddress(entry.port.address)) { return invalidDiscovery(); }
        if (sameAddress(address, entry.port.address)) { matches.push(entry.port); }
    }
    if (matches.length > 1) {
        throw new AiBridgeError('AMBIGUOUS_SERIAL_PORT', 'The requested serial address appears more than once. Refresh port discovery before resetting.');
    }
    return matches;
}

function usbId(value: unknown): string | undefined {
    return typeof value === 'string' && /^(?:0x)?[0-9a-f]{4}$/i.test(value) ? value.replace(/^0x/i, '').toLowerCase() : undefined;
}

function identity(port: Record<string, unknown>): ResetPortIdentity {
    if (port.protocol !== 'serial' || !validAddress(port.address)) {
        throw new AiBridgeError('UNSUPPORTED_RESET_TARGET', 'Reset and capture requires a detected local serial port.');
    }
    const properties = port.properties;
    if (properties !== undefined && !isRecord(properties)) { return invalidDiscovery(); }
    const vid = usbId(properties?.vid);
    const pid = usbId(properties?.pid);
    if (vid !== '303a' || pid !== '1001') {
        throw new AiBridgeError('UNSUPPORTED_RESET_TARGET', 'Reset and capture currently supports native Espressif USB Serial/JTAG ports (VID 303A, PID 1001) only.');
    }
    const serial = properties?.serialNumber;
    if (serial !== undefined && (typeof serial !== 'string' || Buffer.byteLength(serial, 'utf8') > 256 || /[\x00-\x1f\x7f]/.test(serial))) {
        return invalidDiscovery();
    }
    return { address: port.address, vid, pid, ...(serial ? { serialNumber: serial } : {}) };
}

/** Select the explicit address; USB identifiers identify the interface type, not its firmware. */
export function identifyResetPort(discovery: unknown, requestedPort: string): ResetPortIdentity {
    if (!validAddress(requestedPort)) {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'Reset and capture requires an explicit local serial port returned by list_ports.');
    }
    const [port] = matchingPorts(discovery, requestedPort);
    if (!port) { throw new AiBridgeError('SERIAL_PORT_NOT_FOUND', 'The requested serial port is not connected. List ports again before resetting.'); }
    return identity(port);
}

/** Never migrate to another address or repeat a reset while reconnecting. */
export function findResetReconnectPort(discovery: unknown, original: ResetPortIdentity): string | null {
    if (!validAddress(original.address) || usbId(original.vid) !== '303a' || usbId(original.pid) !== '1001') {
        throw new AiBridgeError('INVALID_ARGUMENTS', 'The original reset port identity is invalid.');
    }
    const [port] = matchingPorts(discovery, original.address);
    if (!port) { return null; }
    let current: ResetPortIdentity;
    try { current = identity(port); } catch (error) {
        if (error instanceof AiBridgeError && error.code === 'UNSUPPORTED_RESET_TARGET') {
            throw new AiBridgeError('SERIAL_DEVICE_CHANGED', 'The device at the original serial address changed after reset. Capture stopped without resetting again.');
        }
        throw error;
    }
    if (original.serialNumber !== undefined && current.serialNumber !== original.serialNumber) {
        throw new AiBridgeError('SERIAL_DEVICE_CHANGED', 'The serial device identity changed after reset. Capture stopped without resetting again.');
    }
    return current.address;
}

function canceled(signal: AbortSignal): void {
    if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Serial monitor discovery was canceled.'); }
}

function samePath(left: string, right: string): boolean { return path.relative(left, right) === ''; }

async function ordinaryPath(filePath: string, directory: boolean, signal: AbortSignal): Promise<fs.BigIntStats> {
    canceled(signal);
    const before = await fs.promises.lstat(filePath, { bigint: true });
    if (before.isSymbolicLink() || (directory ? !before.isDirectory() : !before.isFile())
        || !samePath(filePath, await fs.promises.realpath(filePath))) {
        throw new AiBridgeError('SERIAL_MONITOR_INVALID', 'The installed serial monitor path must contain ordinary directories and an ordinary executable, without links.');
    }
    const after = await fs.promises.lstat(filePath, { bigint: true });
    if (after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs
        || (directory ? !after.isDirectory() : !after.isFile())) {
        throw new AiBridgeError('SERIAL_MONITOR_INVALID', 'The installed serial monitor path changed while being resolved.');
    }
    canceled(signal);
    return after;
}

/** Resolve only the already-installed Arduino builtin helper; never search PATH or download tools. */
export async function findSerialMonitorExecutable(dataDir: string, signal: AbortSignal, platform: NodeJS.Platform = process.platform): Promise<string> {
    canceled(signal);
    if (!['win32', 'darwin', 'linux'].includes(platform)) {
        throw new AiBridgeError('UNSUPPORTED_HOST', 'Reset and capture supports Windows, macOS, and Linux hosts.');
    }
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || Buffer.byteLength(dataDir, 'utf8') > 4096 || /[\x00-\x1f\x7f]/.test(dataDir)) {
        throw new AiBridgeError('SERIAL_MONITOR_INVALID', 'Arduino CLI did not report a valid absolute data directory.');
    }
    const directories = [path.resolve(dataDir)];
    for (const component of ['packages', 'builtin', 'tools', 'serial-monitor']) {
        directories.push(path.join(directories[directories.length - 1], component));
    }
    try {
        const inspected: { name: string; stat: fs.BigIntStats }[] = [];
        for (const name of directories) { inspected.push({ name, stat: await ordinaryPath(name, true, signal) }); }
        const versions: { name: string; parts: number[] }[] = [];
        const toolsPath = directories[directories.length - 1];
        const directory = await fs.promises.opendir(toolsPath);
        try {
            let entry: fs.Dirent | null;
            let count = 0;
            while ((entry = await directory.read()) !== null) {
                canceled(signal);
                if (++count > MAX_VERSION_ENTRIES) {
                    throw new AiBridgeError('SERIAL_MONITOR_LIMIT', 'The installed serial monitor directory contains too many entries.');
                }
                if (VERSION_PATTERN.test(entry.name)) { versions.push({ name: entry.name, parts: entry.name.split('.').map(Number) }); }
            }
        } finally { await directory.close(); }
        versions.sort((left, right) => right.parts[0] - left.parts[0] || right.parts[1] - left.parts[1] || right.parts[2] - left.parts[2]);
        if (!versions.length) {
            throw new AiBridgeError('SERIAL_MONITOR_UNAVAILABLE', 'The Arduino builtin serial-monitor helper is not installed. Complete Arduino CLI setup before reset and capture.');
        }
        const versionPath = path.join(toolsPath, versions[0].name);
        inspected.push({ name: versionPath, stat: await ordinaryPath(versionPath, true, signal) });
        const executable = path.join(versionPath, platform === 'win32' ? 'serial-monitor.exe' : 'serial-monitor');
        await ordinaryPath(executable, false, signal);
        for (const { name, stat } of inspected) {
            const current = await ordinaryPath(name, true, signal);
            if (current.dev !== stat.dev || current.ino !== stat.ino || current.birthtimeNs !== stat.birthtimeNs) {
                throw new AiBridgeError('SERIAL_MONITOR_INVALID', 'The installed serial monitor path changed while being resolved.');
            }
        }
        canceled(signal);
        return executable;
    } catch (error) {
        canceled(signal);
        if (error instanceof AiBridgeError) { throw error; }
        throw new AiBridgeError('SERIAL_MONITOR_UNAVAILABLE', 'The installed Arduino builtin serial-monitor helper is unavailable. Complete Arduino CLI setup before reset and capture.');
    }
}
