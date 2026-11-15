import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AiBridgeError } from '../contracts';
import { findResetReconnectPort, findSerialMonitorExecutable, identifyResetPort } from '../serialResetTarget';

function port(address = 'COM8', properties: Record<string, unknown> = { vid: '0x303A', pid: '0x1001', serialNumber: '' }, protocol = 'serial') {
    return { port: { address, properties, protocol } };
}

const discovery = (...ports: ReturnType<typeof port>[]) => ({ detected_ports: ports });
const code = (expected: string) => (error: unknown) => error instanceof AiBridgeError && error.code === expected;
const signal = () => new AbortController().signal;

function fixture(t: TestContext) {
    const parent = fs.realpathSync.native(os.tmpdir());
    const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'amw-reset-target-')));
    const toolsPath = path.join(dataDir, 'packages', 'builtin', 'tools', 'serial-monitor');
    fs.mkdirSync(toolsPath, { recursive: true });
    t.after(() => {
        assert.equal(path.dirname(dataDir), parent);
        assert.ok(path.basename(dataDir).startsWith('amw-reset-target-'));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const install = (version = '0.15.0', platform: NodeJS.Platform = process.platform) => {
        const folder = path.join(toolsPath, version);
        fs.mkdirSync(folder, { recursive: true });
        const executable = path.join(folder, platform === 'win32' ? 'serial-monitor.exe' : 'serial-monitor');
        fs.writeFileSync(executable, 'fixture executable');
        return executable;
    };
    return { dataDir, toolsPath, install };
}

test('reset target selects the explicit native Espressif port and normalizes USB identity', () => {
    const selected = identifyResetPort(discovery(port('COM8'), port('COM9')), 'com8');
    assert.deepEqual(selected, { address: 'COM8', vid: '303a', pid: '1001' });
    assert.deepEqual(identifyResetPort(discovery(port('/dev/ttyACM0', { vid: '303a', pid: '1001', serialNumber: 'board-42' })), '/dev/ttyACM0'),
        { address: '/dev/ttyACM0', vid: '303a', pid: '1001', serialNumber: 'board-42' });
    assert.throws(() => identifyResetPort(discovery(port('/dev/ttyACM0')), '/dev/ttyacm0'), code('SERIAL_PORT_NOT_FOUND'));
});

test('reset target rejects missing ports, nonserial interfaces, unsupported USB IDs and duplicate addresses', () => {
    assert.throws(() => identifyResetPort(discovery(port('COM9')), 'COM8'), code('SERIAL_PORT_NOT_FOUND'));
    assert.throws(() => identifyResetPort(discovery(port('COM8', {}, 'network')), 'COM8'), code('UNSUPPORTED_RESET_TARGET'));
    for (const properties of [{}, { vid: '0x303A', pid: '0x0002' }, { vid: '0x10C4', pid: '0xEA60' }, { vid: 12346, pid: 4097 }]) {
        assert.throws(() => identifyResetPort(discovery(port('COM8', properties)), 'COM8'), code('UNSUPPORTED_RESET_TARGET'));
    }
    assert.throws(() => identifyResetPort(discovery(port('COM8'), port('com8')), 'COM8'), code('AMBIGUOUS_SERIAL_PORT'));
});

test('reset target rejects malformed requests and discovery without acting on partial data', () => {
    for (const address of ['COM0', 'COM8\n', '--port', 'tcp://host:1234', 'COM8 extra', '/dev/../ttyACM0']) {
        assert.throws(() => identifyResetPort(discovery(port()), address), code('INVALID_ARGUMENTS'));
    }
    for (const input of [null, {}, { detected_ports: {} }, { detected_ports: [null] },
        { detected_ports: [port('COM8\n')] }, { detected_ports: [{ port: { address: 8, protocol: 'serial' } }] },
        { ...discovery(port()), error: 'discovery failed' }, { ...discovery(port()), success: false },
        discovery(...Array.from({ length: 257 }, () => port())),
        discovery(port('COM8', { vid: '303a', pid: '1001', serialNumber: 'a\nb' })),
        discovery(port('COM8', { vid: '303a', pid: '1001', serialNumber: 123 }))]) {
        assert.throws(() => identifyResetPort(input, 'COM8'), code('INVALID_CLI_OUTPUT'));
    }
});

test('reset reconnect stays at the original port and requires previously known serial identity', () => {
    const original = identifyResetPort(discovery(port('COM8', { vid: '303a', pid: '1001', serialNumber: 'board-42' })), 'COM8');
    assert.equal(findResetReconnectPort(discovery(), original), null);
    assert.equal(findResetReconnectPort(discovery(port('COM9', { vid: '303a', pid: '1001', serialNumber: 'board-42' })), original), null);
    assert.equal(findResetReconnectPort(discovery(port('com8', { vid: '0x303A', pid: '0x1001', serialNumber: 'board-42' })), original), 'com8');
    for (const properties of [{ vid: '303a', pid: '1001', serialNumber: 'different-board' },
        { vid: '303a', pid: '1001' }, { vid: '10c4', pid: 'ea60', serialNumber: 'board-42' }]) {
        assert.throws(() => findResetReconnectPort(discovery(port('COM8', properties)), original), code('SERIAL_DEVICE_CHANGED'));
    }
    assert.throws(() => findResetReconnectPort(discovery(port(), port()), original), code('AMBIGUOUS_SERIAL_PORT'));
});

test('reset reconnect with no serial number uses only the original address and matching USB identifiers', () => {
    const original = identifyResetPort(discovery(port()), 'COM8');
    assert.equal(findResetReconnectPort(discovery(port('COM9')), original), null);
    assert.equal(findResetReconnectPort(discovery(port(), port('COM9')), original), 'COM8');
    assert.throws(() => findResetReconnectPort(discovery(port('COM8', {}, 'network')), original), code('SERIAL_DEVICE_CHANGED'));
    assert.throws(() => findResetReconnectPort(discovery(port()), { ...original, address: 'COM8\n' }), code('INVALID_ARGUMENTS'));
});

test('serial monitor resolution chooses newest numeric stable version and the host executable name', async t => {
    const f = fixture(t);
    f.install('0.9.0');
    f.install('0.10.4');
    const selected = f.install('1.0.0');
    f.install('1.1.0-beta.1');
    f.install('01.2.0');
    f.install('notes');
    assert.equal(await findSerialMonitorExecutable(f.dataDir, signal()), selected);
    const linux = f.install('1.0.0', 'linux');
    assert.equal(await findSerialMonitorExecutable(f.dataDir, signal(), 'linux'), linux);
    assert.equal(await findSerialMonitorExecutable(f.dataDir, signal(), 'darwin'), linux);
});

test('serial monitor resolution does not search other tools or fall back from an incomplete newest version', async t => {
    const f = fixture(t);
    const previous = f.install('0.14.0');
    const newest = path.join(f.toolsPath, '0.15.0');
    fs.mkdirSync(newest);
    await assert.rejects(findSerialMonitorExecutable(f.dataDir, signal()), code('SERIAL_MONITOR_UNAVAILABLE'));
    fs.rmdirSync(newest);
    assert.equal(await findSerialMonitorExecutable(f.dataDir, signal()), previous);
    fs.renameSync(path.join(f.toolsPath, '0.14.0'), path.join(f.toolsPath, 'archive'));
    await assert.rejects(findSerialMonitorExecutable(f.dataDir, signal()), code('SERIAL_MONITOR_UNAVAILABLE'));
});

test('serial monitor resolution rejects linked helper directories and executable paths', async t => {
    for (const location of ['root', 'packages', 'version', 'executable']) {
        const f = fixture(t);
        const executable = f.install();
        const original = location === 'root' ? f.dataDir : location === 'packages' ? path.join(f.dataDir, 'packages')
            : location === 'version' ? path.dirname(executable) : executable;
        // Keep all moved fixture contents inside the verified temporary root.
        if (location === 'root') {
            const linked = path.join(f.dataDir, 'linked-data');
            fs.symlinkSync(f.dataDir, linked, 'junction');
            await assert.rejects(findSerialMonitorExecutable(linked, signal()), code('SERIAL_MONITOR_INVALID'));
        } else if (location === 'executable') {
            fs.unlinkSync(original);
            const other = path.join(f.dataDir, 'not-an-executable');
            fs.mkdirSync(other);
            fs.symlinkSync(other, original, 'junction');
            await assert.rejects(findSerialMonitorExecutable(f.dataDir, signal()), code('SERIAL_MONITOR_INVALID'));
        } else {
            const moved = path.join(f.dataDir, `moved-${location}`);
            fs.renameSync(original, moved);
            fs.symlinkSync(moved, original, 'junction');
            await assert.rejects(findSerialMonitorExecutable(f.dataDir, signal()), code('SERIAL_MONITOR_INVALID'));
        }
    }
});

test('serial monitor resolution bounds scanning and reports cancellation, missing tools and invalid roots', async t => {
    const f = fixture(t);
    await assert.rejects(findSerialMonitorExecutable(f.dataDir, signal()), code('SERIAL_MONITOR_UNAVAILABLE'));
    await assert.rejects(findSerialMonitorExecutable(path.join(f.dataDir, 'missing'), signal()), code('SERIAL_MONITOR_UNAVAILABLE'));
    await assert.rejects(findSerialMonitorExecutable('relative/path', signal()), code('SERIAL_MONITOR_INVALID'));
    await assert.rejects(findSerialMonitorExecutable(f.dataDir, signal(), 'aix'), code('UNSUPPORTED_HOST'));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(findSerialMonitorExecutable(f.dataDir, controller.signal), code('CANCELED'));
    f.install();
    for (let i = 0; i < 256; i++) { fs.writeFileSync(path.join(f.toolsPath, `unused-${i}`), ''); }
    await assert.rejects(findSerialMonitorExecutable(f.dataDir, signal()), code('SERIAL_MONITOR_LIMIT'));
});
