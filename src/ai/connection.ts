import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AI_CONNECTION_TEST_PROMPT, type AiIntegrationState, type AiSetupClient } from '../shared/messages';
import { setupAiClient, type AiClientLaunch } from './clientSetup';
import { AiBridgeError, AiToolHandler } from './contracts';
import { createAiIpcServer } from './ipcServer';

const providerId = 'arduinoMakerWorkshop.aiBridge';

export interface AiConnectionOptions {
    handler: AiToolHandler;
    ready(): boolean;
    activeSketchPath(): string | undefined;
    onStateChanged?(state: AiIntegrationState): void;
}

export interface AiConnectionController extends vscode.Disposable {
    refresh(): Promise<void>;
    getState(): AiIntegrationState;
}

/** Project files cannot grant permission to send serial test requests. */
export function firmwareWritesEnabled(): boolean {
    return vscode.workspace.getConfiguration('arduinoMakerWorkshop').inspect<boolean>('ai.allowFirmwareTests')?.globalValue === true;
}

/** Remembered opt-in controls ephemeral, trusted-window sessions. Credentials never persist. */
export function registerAiConnection(context: vscode.ExtensionContext, options: AiConnectionOptions): AiConnectionController {
    // remoteName is also set on the UI host. Only the Linux workspace host can
    // share its runtime, user configuration and private socket with WSL clients.
    const isWsl = vscode.env.remoteName === 'wsl' && process.platform === 'linux'
        && context.extension.extensionKind === vscode.ExtensionKind.Workspace;
    let session: Awaited<ReturnType<typeof createAiIpcServer>> | undefined;
    let sessionSketch: string | undefined;
    let generation = 0;
    let disposed = false;
    let nativeMcpAvailable = false;
    let setupBusy = false;
    let clientSetup: AiIntegrationState['clientSetup'];
    let enablementRevision = 0;
    let disabledLocally = false;
    let pendingPreference: { enabled: boolean; id: number } | undefined;
    let preferenceId = 0;
    let preferenceWrites = Promise.resolve();
    const directory = path.join(context.globalStorageUri.fsPath, 'ai-bridge');
    const launcherPath = path.join(directory, 'launcher.cjs');
    // Use the extension host's bundled runtime for every client; no Node executable
    // needs to be installed or discoverable on the external client's PATH.
    const launcherDefinition = (): AiClientLaunch => ({
        command: process.execPath,
        args: [launcherPath, '--session-dir', directory],
        env: { ELECTRON_RUN_AS_NODE: '1' },
    });
    const changes = new vscode.EventEmitter<void>();
    const subscriptions: vscode.Disposable[] = [changes];
    const readyMessage = 'The VS Code bridge is ready for this sketch. AI operations run without extension approval prompts.';
    let state: AiIntegrationState = { enabled: false, status: 'disabled', message: 'AI integration is disabled.', nativeMcpAvailable };
    const getState = (): AiIntegrationState => ({ ...state, isWsl, firmwareTestsEnabled: firmwareWritesEnabled(), ...(state.clientSetup ? { clientSetup: { ...state.clientSetup } } : {}) });
    const publish = ({ enabled, status, message }: Pick<AiIntegrationState, 'enabled' | 'status' | 'message'>) => {
        if (disposed) { return; }
        if (!enabled && state.enabled) {
            clientSetup = undefined;
            enablementRevision++;
        }
        state = {
            enabled, status, message, nativeMcpAvailable,
            busy: setupBusy || status === 'connecting',
            ...(enabled && status === 'ready' && clientSetup ? { clientSetup } : {}),
        };
        options.onStateChanged?.(getState());
    };
    const configuredEnabled = () => !disabledLocally && (pendingPreference?.enabled ??
        vscode.workspace.getConfiguration('arduinoMakerWorkshop').inspect<boolean>('ai.enabled')?.globalValue === true);
    const target = () => {
        const enabled = !disposed && configuredEnabled();
        if (!enabled) { return { enabled, status: 'disabled' as const, message: 'AI integration is disabled.', sketchPath: undefined }; }
        let message: string | undefined;
        const sketchPath = options.activeSketchPath();
        if (!vscode.workspace.isTrusted) {
            message = 'Trust this workspace in VS Code to connect AI assistants.';
        } else if (vscode.env.remoteName && !isWsl) {
            message = vscode.env.remoteName === 'wsl'
                ? 'Install Arduino Maker Workshop in the WSL distribution and reopen the sketch in that WSL window.'
                : 'AI integration supports local VS Code windows and WSL. Other remote hosts are unsupported.';
        } else if (!sketchPath || !path.isAbsolute(sketchPath) || !['.ino', '.pde'].some(extension => {
            try { return fs.statSync(path.join(sketchPath, path.basename(sketchPath) + extension)).isFile(); }
            catch { return false; }
        })) {
            message = 'Open an Arduino sketch folder containing its matching .ino or .pde file.';
        } else if (!options.ready()) {
            message = 'Waiting for Arduino CLI setup. Open Arduino Home to finish setup.';
        }
        return { enabled, status: 'waiting' as const, message: message ?? 'Connecting AI assistants...', sketchPath: message ? undefined : sketchPath };
    };
    let desired = target();
    let desiredKey = JSON.stringify(desired);
    let closing = Promise.resolve();
    const revoke = () => {
        const previous = session;
        session = undefined;
        sessionSketch = undefined;
        changes.fire();
        if (previous) {
            // dispose() closes sockets immediately; await cleanup before opening the replacement.
            const cleanup = previous.dispose();
            closing = Promise.allSettled([closing, cleanup]).then(() => {});
        }
    };
    let worker: Promise<void> | undefined;
    let dirty = false;
    let failedGeneration: number | undefined;
    const stillCurrent = (revision: number, sketchPath: string) => !disposed && revision === generation && target().sketchPath === sketchPath;
    const reconcile = async () => {
        while (dirty && !disposed) {
            dirty = false;
            const current = desired;
            const revision = generation;
            try {
                await closing;
                if (disposed || revision !== generation) { continue; }
                if (!current.sketchPath) { publish(current); continue; }
                if (session && sessionSketch === current.sketchPath) {
                    publish({ enabled: true, status: 'ready', message: readyMessage });
                    continue;
                }
                if (failedGeneration === revision) { continue; }
                publish({ enabled: true, status: 'connecting', message: 'Connecting AI assistants...' });
                fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
                const temporaryLauncher = path.join(directory, `launcher-${process.pid}-${Date.now()}-${revision}.tmp`);
                try {
                    fs.copyFileSync(path.join(context.extensionPath, 'build', 'aiBridge.cjs'), temporaryLauncher);
                    fs.renameSync(temporaryLauncher, launcherPath);
                } finally {
                    fs.rmSync(temporaryLauncher, { force: true });
                }
                const created = await createAiIpcServer({
                    sessionDirectory: directory, sketchPath: current.sketchPath, handler: options.handler,
                    isTrusted: () => stillCurrent(revision, current.sketchPath!),
                });
                if (!stillCurrent(revision, current.sketchPath)) {
                    await created.dispose();
                    void refresh();
                    continue;
                }
                session = created;
                sessionSketch = current.sketchPath;
                changes.fire();
                publish({ enabled: true, status: 'ready', message: readyMessage });
            } catch (error) {
                if (!disposed && revision === generation) {
                    failedGeneration = revision;
                    publish({ enabled: current.enabled, status: 'error', message: error instanceof AiBridgeError ? error.message : 'Could not start the AI bridge. Rebuild or reinstall the extension package and retry.' });
                }
            }
        }
    };
    const refresh = (): Promise<void> => {
        if (disposed) { return Promise.resolve(); }
        desired = target();
        const key = JSON.stringify(desired);
        if (key !== desiredKey) {
            desiredKey = key;
            generation++;
            failedGeneration = undefined;
        }
        if (session && sessionSketch !== desired.sketchPath) { revoke(); }
        if (!desired.sketchPath) { publish(desired); }
        dirty = true;
        if (!worker) {
            failedGeneration = undefined;
            worker = Promise.resolve().then(reconcile).finally(() => {
                worker = undefined;
                if (dirty && !disposed) { return refresh(); }
            });
        }
        return worker;
    };

    // The 1.93 baseline remains usable. MCP registration is an optional newer API.
    const api = vscode as typeof vscode & {
        lm?: { registerMcpServerDefinitionProvider?: (id: string, provider: unknown) => vscode.Disposable };
        McpStdioServerDefinition?: new (label: string, command: string, args: string[], env: Record<string, string>, version: string) => unknown;
    };
    if (typeof api.lm?.registerMcpServerDefinitionProvider === 'function' && typeof api.McpStdioServerDefinition === 'function') {
        try {
            subscriptions.push(api.lm.registerMcpServerDefinitionProvider(providerId, {
            onDidChangeMcpServerDefinitions: changes.event,
            provideMcpServerDefinitions: () => {
                if (!session || target().sketchPath !== sessionSketch) { return []; }
                const launch = launcherDefinition();
                return [new api.McpStdioServerDefinition!(
                    'Arduino Maker Workshop', launch.command, launch.args, launch.env,
                    context.extension.packageJSON.version
                )];
            },
            resolveMcpServerDefinition: (definition: unknown) => session && target().sketchPath === sessionSketch ? definition : undefined,
            }));
            nativeMcpAvailable = true;
        } catch {
            // Some older hosts expose proposed API symbols but reject registration.
            // External clients and the setup guide remain available on those hosts.
        }
    }

    const showSetup = async () => {
        const sketchPath = options.activeSketchPath();
        const launch = launcherDefinition();
        const environment = Object.entries(launch.env).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(', ');
        const codex = `[mcp_servers.arduino_maker_workshop]\ncommand = ${JSON.stringify(launch.command)}\nargs = ${JSON.stringify(launch.args)}\nenv = { ${environment} }\ntool_timeout_sec = 900\n`;
        const claude = JSON.stringify({ mcpServers: { arduino_maker_workshop: { type: 'stdio', ...launch } } }, null, 2);
        const copilot = JSON.stringify({ servers: { arduino_maker_workshop: { type: 'stdio', ...launch } } }, null, 2);
        const location = isWsl ? 'WSL' : 'local';
        const mcpCommand = isWsl ? 'MCP: Open Remote User Configuration' : 'MCP: Open User Configuration';
        const markdown = [
            '# Arduino Maker Workshop - AI connection',
            '',
            ...(isWsl ? [
                'Run your client in this WSL distribution as the same Linux user. Use the Linux configuration files below. A separate Windows client cannot connect to this bridge.',
                '',
            ] : []),
            'Sketch selected in this window (access requires AI Integration to be enabled and ready):',
            '', '```text', sketchPath ?? 'No sketch selected', '```',
            '',
            `Enable AI Integration once on the AI Integration page in Arduino Maker Workshop. VS Code remembers your choice and automatically connects trusted ${location} sketch windows after Arduino CLI is ready. Disable AI Integration to revoke access and stop future automatic connections.`,
            '',
            'AI operations run without extension approval prompts in trusted workspaces. Compilation runs installed board-package recipes, writes build files, and may download dependencies. Your AI client controls its own tool permissions.',
            '',
            'Set up each AI client once using the buttons on the AI Integration page, or run Arduino Maker Workshop: Set Up AI Client from the Command Palette. The Codex and Claude Code buttons update only the Arduino Maker Workshop entry in your user configuration. Copilot uses the extension\'s native MCP registration on supported VS Code versions.',
            '',
            '| Client | Setup method |',
            '| --- | --- |',
            isWsl ? '| Codex IDE / CLI in WSL | Set up Codex, then reload the WSL window or restart the CLI |'
                : '| Codex desktop / IDE / CLI | Set up Codex, then restart its MCP server or session |',
            '| Claude Code | Set up Claude Code, then start a new conversation |',
            '| Copilot / VS Code | Use with Copilot, then select/start Arduino Maker Workshop |',
            '',
            'The same client entry works with every connected sketch in this environment and VS Code storage profile. Session tokens are temporary and never go into client configuration.',
            '',
            'For manual setup, copy only the matching code block contents, without Markdown fence lines. Keep the generated paths, quotes and escaping intact. Preserve unrelated settings and servers. Skip manual setup if you already used the setup button.',
            '',
            'Opening this guide does not edit client settings. Reopen it with Arduino Maker Workshop: AI Setup Instructions. Keep these local settings out of version control; they contain local paths but no authentication tokens.',
            '',
            isWsl ? 'No separate Node.js installation is needed. The generated command uses the Linux runtime included with VS Code Server. Run setup again if a VS Code Server update changes the runtime path.'
                : 'No separate Node.js installation is needed. Keep the supplied command, args, and env values together. ELECTRON_RUN_AS_NODE=1 runs the AI connection without opening another VS Code window.',
            '',
            '## Manual Codex setup - paste TOML',
            '',
            isWsl ? '1. Open or create ~/.codex/config.toml in WSL for the Codex IDE extension or Linux CLI.'
                : '1. Open or create your Codex configuration file. The default location is ~/.codex/config.toml on macOS/Linux or %USERPROFILE%\\.codex\\config.toml on Windows.',
            '   If CODEX_HOME is set, use config.toml inside that folder. Automatic setup also respects this override.',
            '2. Paste the block below. If [mcp_servers.arduino_maker_workshop] already exists, update its command, args, env, and tool_timeout_sec values instead of adding a second table with the same name. Merge ELECTRON_RUN_AS_NODE into any existing env settings, keeping unrelated variables.',
            '', '```toml', codex, '```',
            '',
            isWsl ? '3. Save the file. Reload the WSL window for the IDE extension or restart the Codex CLI in WSL.'
                : '3. Save the file. In the desktop app, open Settings > MCP servers and restart Arduino Maker Workshop. Restart the IDE extension or CLI session if using those clients.',
            '',
            'The block already includes tool_timeout_sec = 900 to allow time for compilation. It is a separate configuration setting, not an argument. Do not paste this TOML block into an Arguments field.',
            '',
            '[Official OpenAI MCP setup instructions](https://learn.chatgpt.com/docs/extend/mcp#connect-an-existing-mcp-server)',
            '',
            '## Manual Claude Code setup - paste JSON',
            '',
            isWsl ? '1. Close Claude Code, then open or create ~/.claude.json in WSL.'
                : '1. Close Claude Code, then open its user configuration file in an editor. The default location is ~/.claude.json on macOS/Linux or %USERPROFILE%\\.claude.json on Windows.',
            '   If CLAUDE_CONFIG_DIR is set, use .claude.json inside that folder. Automatic setup also respects this override.',
            '2. For an empty file, paste the entire JSON block below. For an existing file, add or update only arduino_maker_workshop inside the top-level mcpServers object. Keep other settings and servers. Do not append a second JSON document or duplicate the mcpServers key.',
            '', '```json', claude, '```',
            '',
            '3. Save the file and restart Claude Code. Use /mcp to check the connection. User configuration applies across projects.',
            '',
            '[Official Claude Code MCP setup instructions](https://code.claude.com/docs/en/mcp#user-scope)',
            '',
            '## Copilot / VS Code',
            '',
            'On supported versions, enable AI Integration and select Arduino Maker Workshop in the MCP tools picker. The extension registers it automatically; no configuration needs to be pasted. VS Code controls actual server startup and its own tool permissions.',
            '',
            `For manual setup in VS Code, run **${mcpCommand}** to open mcp.json. In an empty file, paste the full block below. Otherwise add or update only arduino_maker_workshop inside the existing servers object, keeping other settings. Save, then start or restart the server using MCP: List Servers.`,
            '', '```json', copilot, '```',
            '', 'This VS Code file uses servers; the Claude Code block uses mcpServers. Use the block for your client.',
            '', '[Official VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)',
            ...(isWsl ? [] : [
                '', '## Alternative: enter Codex desktop fields individually',
                '', 'Use this only if you prefer the app form instead of pasting TOML. You do not need to complete both methods.',
                '', 'In Settings > MCP servers, add a server or edit the existing Arduino Maker Workshop entry:',
                '', '- Name: arduino_maker_workshop',
                '- Transport: STDIO (local command)',
                '', 'Command (copy this full path without surrounding quotes):',
                '', '```text', launch.command, '```',
                '', 'Environment variable: set ELECTRON_RUN_AS_NODE to 1. If the form does not offer environment variables, use the complete TOML block above instead.',
                '', 'Add the following three arguments separately, in order. Copy these raw values without quotes, commas, brackets, or args =. A path containing spaces is still one argument. Windows paths in these fields use single backslashes.',
                '',
                ...launch.args.flatMap((argument, index) => [`Argument ${index + 1}:`, '', '```text', argument, '```', '']),
                'Save and restart the server. Set tool_timeout_sec = 900 separately in its config.toml table as shown in the Codex section; it is not a fourth argument.',
            ]),
            '', '## Check the connection',
            '', 'Paste this test prompt into your AI client.',
            '', `> ${AI_CONNECTION_TEST_PROMPT}`,
            '', 'Once the assistant reports the connected sketch, ask it to compile. Compilation starts without an extension approval prompt.',
            '', '## Next time you open a sketch',
            '', `Leave AI Integration enabled. A trusted ${location} sketch window reconnects automatically after Arduino CLI is ready, including after a reload or restart. The next tool call finds the new session. An interrupted compile must be requested again.`,
            '', 'Disable AI Integration on the AI Integration page to disconnect enabled windows and stop automatic reconnection for this VS Code user profile on this computer. Closing a window still destroys its temporary session and credentials. Firmware upload requires an explicit discovered local serial port and a successful current AI compilation matching the sketch/profile. It replaces firmware and may reset the board; interrupted uploads are never automatically retried. Analyze a current ESP32 build for memory use, linked symbols and size changes. Serial capture requires an explicit port and baud rate. Choose a fixed duration and output limit or wait up to ten minutes for a literal message. Reset and capture supports selected ESP32 boards on their native USB Serial/JTAG interface; it resets once after opening capture and reports possible startup gaps. Start and stop Serial Monitor tools control the visible VS Code monitor directly without computer use; persistent monitoring does not return a transcript to the assistant. After successful reset and capture, the assistant can start that monitor when requested. Create build profile compiles the requested target and saves its generated dependency configuration under a new name; duplicate build profile copies an existing named configuration without compiling. Creating and duplicating preserve the current Home/default selections and never overwrite another profile. When the user asks to make a named profile active, use select_build_profile instead of editing configuration or computer use; it updates the Home selection without changing default_profile, compiling, or activating disabled profiles. Network/OTA upload, programmer upload, standalone reset without capture, erase, bootloader flashing and arbitrary serial writes are unavailable.',
            '', '## Change an existing build profile',
            '', 'Save the sketch and enable build profiles. Ask for a preview of board options, compiler flags, dependency versions, path removal or the YAML default. Review the proposed settings before asking to apply the preview. An explicit Arduino Home selection is preserved. Compile after applying changes to verify them.',
            '', '## Firmware tests',
            '', 'Discovery listens for a compatible developer build. Opening the port can reset a board. Sending named tests requires the separate user setting arduinoMakerWorkshop.ai.allowFirmwareTests, disabled by default. Use AI integration > Open firmware test settings. Tests can affect physical hardware. Verify the advertised firmware, build and tests before requesting a run.',
            '', '## Using another sketch or computer',
            '', 'For another sketch, open a trusted window in the same environment and keep the saved server entry. Multiple different sketches may be connected at once. Run setup again if you change computers, WSL distributions, VS Code storage profiles or installation paths. Do not distribute this document as a configuration for other users.',
            '', 'If several sketches are listed, choose the intended sketch instead of guessing. If a sketch has sessionCount greater than one, close its extra window before requesting project operations. The native VS Code provider uses the same global tools and is advertised in this window only while its session is ready.',
        ].join('\n');
        const document = await vscode.workspace.openTextDocument({ language: 'markdown', content: markdown });
        await vscode.window.showTextDocument(document, { preview: false });
    };

    const setEnabled = async (enabled: boolean) => {
        if (disposed) { return getState(); }
        const preference = { enabled, id: ++preferenceId };
        pendingPreference = preference;
        if (enabled) { disabledLocally = false; }
        // Revoke immediately, even if a preceding settings write or session creation is pending.
        if (!enabled) { void refresh(); }
        const write = preferenceWrites.then(async () => {
            if (!disposed) {
                await vscode.workspace.getConfiguration('arduinoMakerWorkshop').update('ai.enabled', enabled, vscode.ConfigurationTarget.Global);
            }
        });
        preferenceWrites = write.catch(() => {});
        let failure: AiBridgeError | undefined;
        try {
            await write;
        } catch {
            if (!enabled && pendingPreference === preference) { disabledLocally = true; }
            failure = new AiBridgeError('SETTINGS_UPDATE_FAILED', enabled
                ? 'Could not save AI Integration settings. Check that your VS Code user settings are writable and retry.'
                : 'AI integration is disconnected in this window, but its Disabled setting could not be saved. Other windows may remain enabled. Set arduinoMakerWorkshop.ai.enabled to false in VS Code user settings.');
            throw failure;
        } finally {
            if (pendingPreference === preference) { pendingPreference = undefined; }
            await refresh();
            if (failure) { publish({ ...state, message: failure.message }); }
        }
        return getState();
    };
    const requireReady = () => {
        const current = target();
        if (disposed || !session || !current.sketchPath || current.sketchPath !== sessionSketch) {
            throw new AiBridgeError('BRIDGE_DISABLED', current.enabled ? current.message : 'Enable AI Integration on the AI Integration page first.');
        }
    };
    const setupCopilot = async (): Promise<{ message: string; manual?: boolean }> => {
        let message = 'Automatic Copilot setup is unavailable in this VS Code version. Follow the manual Copilot instructions in the open setup guide.';
        if (nativeMcpAvailable) {
            try {
                await vscode.commands.executeCommand('workbench.mcp.listServer');
                return { message: 'Select Arduino Maker Workshop in the MCP server list, start it if needed, and enable its tools in Copilot. Paste the test prompt from AI Integration into Copilot Chat.' };
            } catch {
                message = 'The MCP server list could not open. Follow the manual Copilot instructions in the open setup guide.';
            }
        }
        await showSetup();
        return { message, manual: true };
    };
    const setupClient = async (requestedClient?: AiSetupClient) => {
        if (setupBusy) { return getState(); }
        let client = requestedClient;
        if (client === undefined) {
            const choice = await vscode.window.showQuickPick([
                { label: 'Codex', description: 'Update your user config.toml', client: 'codex' as const },
                { label: 'Claude Code', description: 'Update your user .claude.json', client: 'claude' as const },
                { label: 'Copilot / VS Code', description: 'Use the automatically registered MCP server', client: 'copilot' as const },
            ], { title: 'Set Up AI Client', placeHolder: 'Choose the client to configure on this computer' });
            client = choice?.client;
            if (!client || setupBusy) { return getState(); }
        }
        if (!['codex', 'claude', 'copilot'].includes(client)) {
            throw new AiBridgeError('INVALID_ARGUMENTS', 'Choose Codex, Claude Code, or Copilot.');
        }
        await refresh();
        requireReady();
        if (setupBusy) { return getState(); }
        setupBusy = true;
        const revision = enablementRevision;
        publish(state);
        try {
            let setup: NonNullable<AiIntegrationState['clientSetup']> = { client };
            let message: string;
            if (client === 'copilot') {
                const { message: nextSteps, ...setupDetails } = await setupCopilot();
                setup = { client, ...setupDetails };
                message = nextSteps;
            } else {
                const result = await setupAiClient(client, launcherDefinition());
                setup = { client, configPath: result.configPath };
                const name = client === 'codex' ? 'Codex' : 'Claude Code';
                const nextStep = client === 'claude' ? 'Start a new Claude Code session.'
                    : isWsl ? 'Reload the WSL window or restart the Codex CLI in WSL.'
                    : 'Restart the MCP server or fully quit and reopen Codex.';
                message = `${name} configuration ${result.changed ? 'saved' : 'already configured'} at ${result.configPath}. ${nextStep} Paste the test prompt from AI Integration into your client.`;
            }
            if (!disposed && state.enabled && revision === enablementRevision) {
                clientSetup = setup;
                void vscode.window.showInformationMessage(message);
            }
        } catch (error) {
            throw error instanceof AiBridgeError ? error : new AiBridgeError('CLIENT_SETUP_FAILED', 'Could not configure the AI client. Use Manual setup instructions to check its configuration.');
        } finally {
            setupBusy = false;
            publish(state);
        }
        return getState();
    };
    const register = (name: string, action: (...args: any[]) => unknown) => subscriptions.push(vscode.commands.registerCommand(`arduinoMakerWorkshop.${name}`, action));
    register('getAiIntegrationState', getState);
    register('enableAiIntegration', () => setEnabled(true));
    register('disableAiIntegration', () => setEnabled(false));
    register('setupAiClient', setupClient);
    register('showAiSetup', async () => { await showSetup(); return getState(); });
    register('copyAiConnectionTestPrompt', async () => {
        await refresh();
        requireReady();
        try { await vscode.env.clipboard.writeText(AI_CONNECTION_TEST_PROMPT); }
        catch { throw new AiBridgeError('CLIPBOARD_WRITE_FAILED', 'Could not copy the connection test prompt. Try again.'); }
        return getState();
    });
    subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('arduinoMakerWorkshop.ai.allowFirmwareTests')) { publish(state); }
        if (event.affectsConfiguration('arduinoMakerWorkshop.ai.enabled')) {
            if (!pendingPreference) { disabledLocally = false; }
            void refresh();
        }
    }));
    subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => { void refresh(); }));
    subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => { void refresh(); }));
    const controller = Object.assign(new vscode.Disposable(() => {
        disposed = true;
        generation++;
        revoke();
        subscriptions.forEach(subscription => subscription.dispose());
    }), { refresh, getState });
    void refresh();
    return controller;
}
