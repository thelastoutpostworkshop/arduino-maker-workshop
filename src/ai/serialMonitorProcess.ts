import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';

/** Both capture and firmware tests use the same fixed CLI serial settings. */
export function serialMonitorArgs({ port, baudRate }: { port: string; baudRate: number }): string[] {
    return ['monitor', '--port', port, '--protocol', 'serial',
        '--config', 'baudrate=' + baudRate + ',bits=8,parity=none,stop_bits=1', '--quiet', '--no-color'];
}

/** Stop the CLI and its monitor descendants. The caller also waits for child.close. */
export async function stopSerialMonitorProcess(child: ChildProcess): Promise<boolean> {
    const pid = child.pid;
    if (!pid || !Number.isSafeInteger(pid) || pid <= 0) { return true; }
    // Keep stdin open until teardown so the parent still exists when taskkill
    // enumerates descendants. Only the system binary and owned PID are used.
    if (process.platform === 'win32') {
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        const stopped = await new Promise<boolean>(resolve => {
            try {
                const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
                    windowsHide: true, stdio: 'ignore', shell: false, timeout: 5000,
                });
                killer.once('error', () => resolve(false));
                killer.once('close', code => resolve(code === 0));
            } catch { resolve(false); }
        });
        if (!stopped && child.exitCode === null && child.signalCode === null) { child.kill(); }
        return stopped;
    }

    // POSIX callers spawn a detached process group. Even if the CLI exits
    // immediately, a descendant may ignore TERM or still own an output pipe.
    const killGroup = () => {
        try { process.kill(-pid, 'SIGKILL'); }
        catch { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); } }
    };
    const fallback = setTimeout(killGroup, 1500);
    fallback.unref();
    child.once('close', () => { clearTimeout(fallback); killGroup(); });
    try { process.kill(-pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    return true;
}
