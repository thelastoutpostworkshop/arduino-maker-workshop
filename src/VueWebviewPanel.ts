import { commands, ConfigurationTarget, Disposable, Webview, WebviewPanel, window, Uri, ViewColumn, ExtensionContext, Position, Range, Selection, workspace } from "vscode";
import { getUri } from "./utilities/getUri";
import { getNonce } from "./utilities/getNonce";
import { WebviewConnectionHeartbeat } from "./webviewConnectionHeartbeat";
import { extractBacktraceAddresses, extractChipFromString, findAddr2LineBinary, findNewestElfInFolder, getChipIdFromBuildOptions, getDefaultArduinoDataDirectory, resolveEsp32Arch, runAddr2Line } from "./esp32Backtrace";
import { AiIntegrationState, ARDUINO_ERRORS, ARDUINO_MESSAGES, BacktraceDecodeFrame, BacktraceDecodeResult, ESP32_PARTITION_BUILDER_BASE_URL, PROFILES_STATUS, SketchProjectFile, WebviewToExtensionMessage } from './shared/messages';
import { activateBuildProfiles, arduinoCLI, arduinoExtensionChannel, arduinoProject, arduinoYaml, changeTheme, compile, loadArduinoConfiguration, openExample, shouldCheckForUpdates, shouldDetectPorts, updateStateCompileUpload } from "./extension";

const path = require('path');
const os = require('os');
const fs = require('fs');
const monitorAfterUploadSetting = 'arduinoMakerWorkshop.serialMonitorAfterUpload';


export class VueWebviewPanel {

    private readonly _panel: WebviewPanel;
    private _disposables: Disposable[] = [];
    private _webviewReady = false;
    private _pendingMessages: WebviewToExtensionMessage[] = [];
    public static currentPanel: VueWebviewPanel | undefined;
    private static readonly EMPTY_OUTDATED_PAYLOAD = JSON.stringify({ platforms: [], libraries: [] });
    private usbChange() {
        if (shouldDetectPorts()) {
            VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.REQUEST_BOARD_CONNECTED, errorMessage: "", payload: "" });
        }
    }
    private constructor(panel: WebviewPanel, extensionUri: Uri) {
        this._panel = panel;
        if (os.platform() === 'win32') {
            try {
                const usb = require('usb').usb;
                usb.on("attach", () => {
                    this.usbChange();
                });
                usb.on("detach", () => {
                    this.usbChange();
                });
            } catch (error: any) {
                arduinoExtensionChannel.appendLine(`USB hotplug events disabled: ${error?.message ?? error}`);
            }
        }
        // Handle messages from the Vue web application
        this._panel.webview.onDidReceiveMessage(
            (message: WebviewToExtensionMessage) => {
                switch (message.command) {
                    case ARDUINO_MESSAGES.WEBVIEW_READY:
                        this._webviewReady = true;
                        for (const pendingMessage of this._pendingMessages) {
                            void this._panel.webview.postMessage(pendingMessage);
                        }
                        this._pendingMessages = [];
                        arduinoExtensionChannel.appendLine("Arduino Web view ready");
                        this.sendMonitorAfterUpload();
                        void this.handleAiIntegrationMessage({ command: ARDUINO_MESSAGES.AI_GET_STATE, errorMessage: '', payload: '' });
                        break;
                    case ARDUINO_MESSAGES.WEBVIEW_HEARTBEAT_REQUEST:
                        // The connection heartbeat listener responds without reinitializing the view.
                        break;
                    case ARDUINO_MESSAGES.AI_GET_STATE:
                    case ARDUINO_MESSAGES.AI_OPEN_FIRMWARE_TEST_SETTINGS:
                    case ARDUINO_MESSAGES.AI_SET_ENABLED:
                    case ARDUINO_MESSAGES.AI_SETUP_CLIENT:
                    case ARDUINO_MESSAGES.AI_SHOW_SETUP:
                    case ARDUINO_MESSAGES.AI_COPY_TEST_PROMPT:
                        void this.handleAiIntegrationMessage(message);
                        break;
                    case ARDUINO_MESSAGES.CLI_CREATE_NEW_SKETCH:
                        arduinoCLI.createNewSketch(message.payload);
                        break;
                    case ARDUINO_MESSAGES.CLI_BURN_BOOTLOADER:
                        if (arduinoCLI.compileOrUploadRunning) {
                            void arduinoCLI.burnBootloader();
                            break;
                        }
                        VueWebviewPanel.sendMessage({
                            command: ARDUINO_MESSAGES.COMPILE_IN_PROGRESS,
                            errorMessage: "",
                            payload: "Burn bootloader in progress"
                        });
                        void arduinoCLI.burnBootloader().finally(() => {
                            VueWebviewPanel.sendMessage({
                                command: ARDUINO_MESSAGES.COMPILE_IN_PROGRESS,
                                errorMessage: "",
                                payload: ""
                            });
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_GENERATE_CORTEX_DEBUG_CONFIGURATION:
                        if (arduinoCLI.compileOrUploadRunning) {
                            void arduinoCLI.generateCortexDebugConfiguration();
                            break;
                        }
                        VueWebviewPanel.sendMessage({
                            command: ARDUINO_MESSAGES.COMPILE_IN_PROGRESS,
                            errorMessage: "",
                            payload: "Generating Cortex-Debug configuration"
                        });
                        void arduinoCLI.generateCortexDebugConfiguration().finally(() => {
                            VueWebviewPanel.sendMessage({
                                command: ARDUINO_MESSAGES.COMPILE_IN_PROGRESS,
                                errorMessage: "",
                                payload: ""
                            });
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_START_CORTEX_DEBUG:
                        void arduinoCLI.startGeneratedCortexDebug();
                        break;
                    case ARDUINO_MESSAGES.ARDUINO_PROJECT_STATUS:
                        const projectStatus = arduinoProject.getStatus();
                        if (projectStatus.status == ARDUINO_ERRORS.WRONG_FOLDER_NAME) {
                            arduinoExtensionChannel.appendLine(`Project status has errors`);
                        } else {
                            arduinoExtensionChannel.appendLine(`Project status is good`);
                        }
                        message.payload = projectStatus;
                        VueWebviewPanel.sendMessage(message);
                        break;
                    case ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO:
                        const projectInfo = this.createWebviewMessage(ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO);
                        if (loadArduinoConfiguration()) {
                            arduinoExtensionChannel.appendLine(`Loading project configuration`);
                            projectInfo.payload = arduinoProject.getArduinoConfiguration();
                        } else {
                            arduinoExtensionChannel.appendLine(`Not an Arduino Project`);
                            projectInfo.errorMessage = "Not an Arduino Project";
                        }
                        VueWebviewPanel.sendMessage(projectInfo);
                        break;

                    case ARDUINO_MESSAGES.CLI_BOARD_OPTIONS:
                        arduinoCLI.getBoardConfiguration().then((result) => {
                            message.payload = this.getBoardConfigurationPayload(result);
                            message.errorMessage = "";
                            VueWebviewPanel.sendMessage(message);
                        }).catch((error) => {
                            const errorText = error instanceof Error ? error.message : `${error}`;
                            arduinoExtensionChannel.appendLine(`Failed to load board configuration: ${errorText}`);
                            message.payload = "";
                            message.errorMessage = "Board not installed or board configuration unavailable";
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_OPTIONS_PROFILE:
                        arduinoCLI.getProfileBoardConfiguration(message.payload).then((result) => {
                            message.payload = this.getBoardConfigurationPayload(result);
                            VueWebviewPanel.sendMessage(message);
                        }).catch(() => {
                            message.payload = "";
                            message.errorMessage = "Board not installed"
                            VueWebviewPanel.sendMessage(message);
                        })
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_SEARCH:
                        arduinoCLI.getBoardsListAll().then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_CONNECTED:
                        arduinoCLI.getBoardConnected().then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.SET_BOARD_OPTIONS:
                        this.setConfiguration(message);
                        updateStateCompileUpload();
                        break;
                    case ARDUINO_MESSAGES.SET_BOARD:
                        this.setBoard(message);
                        arduinoProject.resetBoardConfiguration();
                        arduinoExtensionChannel.appendLine(`Current Board Configuration: ${arduinoProject.getBoardConfiguration()}`);
                        updateStateCompileUpload();
                        VueWebviewPanel.sendMessage({
                            command: ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO,
                            errorMessage: "",
                            payload: arduinoProject.getArduinoConfiguration()
                        });
                        arduinoCLI.getBoardConfiguration().then((result) => {
                            VueWebviewPanel.sendMessage({
                                command: ARDUINO_MESSAGES.CLI_BOARD_OPTIONS,
                                errorMessage: "",
                                payload: this.getBoardConfigurationPayload(result)
                            });
                        }).catch((error) => {
                            const errorText = error instanceof Error ? error.message : `${error}`;
                            arduinoExtensionChannel.appendLine(`Failed to load board configuration after board selection: ${errorText}`);
                            VueWebviewPanel.sendMessage({
                                command: ARDUINO_MESSAGES.CLI_BOARD_OPTIONS,
                                errorMessage: "Board not installed or board configuration unavailable",
                                payload: ""
                            });
                        });
                        break;
                    case ARDUINO_MESSAGES.SET_PORT:
                        this.setPort(message);
                        break;
                    case ARDUINO_MESSAGES.SET_MONITOR_PORT_SETTINGS:
                        this.setMonitorPortSettings(message);
                        break;
                    case ARDUINO_MESSAGES.OPEN_SERIAL_MONITOR_SETTINGS:
                        void commands.executeCommand('workbench.action.openSettings', `@id:${monitorAfterUploadSetting}`);
                        break;
                    case ARDUINO_MESSAGES.SET_PROGRAMMER:
                        arduinoProject.setProgrammer(message.payload);
                        break;
                    case ARDUINO_MESSAGES.SET_USE_PROGRAMMER:
                        arduinoProject.setUseProgrammer(message.payload);
                        break;
                    case ARDUINO_MESSAGES.CREATE_BUILD_PROFILE:
                        this.createBuildProfile(message);
                        break;
                    case ARDUINO_MESSAGES.DELETE_BUILD_PROFILE:
                        arduinoYaml.deleteProfile(message.payload);
                        updateStateCompileUpload();
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_LIBRARIES:
                        arduinoYaml.updateProfileLibraries(message.payload);
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_DUPLICATE:
                        arduinoYaml.duplicateProfile(message.payload);
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_PLATFORMS:
                        arduinoYaml.updateProfilePlatforms(message.payload);
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_BUILD_PROPERTIES:
                        arduinoYaml.updateProfileBuildProperties(message.payload);
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_REMOVE_LOCAL_PATHS: {
                        const saved = arduinoYaml.updateProfileRemoveLocalPaths(message.payload);
                        const errorMessage = saved ? '' : arduinoYaml.getLastError();
                        sendBuildProfiles();
                        VueWebviewPanel.sendMessage({ command: message.command, payload: message.payload, errorMessage });
                        break;
                    }
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_FQBN:
                        arduinoYaml.updateProfileFqbn(message.payload);
                        break;
                    case ARDUINO_MESSAGES.RENAME_BUILD_PROFILE_NAME:
                        arduinoYaml.renameProfile(message.payload);
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_NOTES:
                        arduinoYaml.updateProfileNotes(message.payload);
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_PROGRAMMER:
                        arduinoYaml.updateProfileProgrammer(message.payload);
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_PORT_SETTINGS:
                        arduinoYaml.updateProfilePortSettings(message.payload);
                        break;
                    case ARDUINO_MESSAGES.SET_COMPILE_PROFILE:
                        arduinoProject.setCompileProfile(message.payload);
                        break;
                    case ARDUINO_MESSAGES.GET_BUILD_PROFILES:
                        sendBuildProfiles();
                        break;
                    case ARDUINO_MESSAGES.SET_STATUS_BUILD_PROFILE:
                        if (message.payload === PROFILES_STATUS.ACTIVE) { activateBuildProfiles(); }
                        else { arduinoYaml.setProfileStatus(message.payload); }
                        break;
                    case ARDUINO_MESSAGES.SET_DEFAULT_PROFILE:
                        arduinoYaml.setDefaultProfile(message.payload);
                        break;
                    case ARDUINO_MESSAGES.SET_OPTIMIZE_FOR_DEBUG:
                        arduinoProject.setOptimizeForDebug(message.payload);
                        arduinoCLI.setBuildResult(false);
                        break;
                    case ARDUINO_MESSAGES.CLI_UPDATE_INDEX:
                        {
                            const forceRefresh = !!message.payload?.force;
                            if (!forceRefresh && !shouldCheckForUpdates()) {
                                message.payload = VueWebviewPanel.EMPTY_OUTDATED_PAYLOAD;
                                message.errorMessage = "";
                                VueWebviewPanel.sendMessage(message);
                                break;
                            }

                            arduinoCLI.getCoreUpdate()
                                .catch(() => {
                                    arduinoExtensionChannel.appendLine("Arduino index update failed.");
                                })
                                .then(() => arduinoCLI.getOutdatedBoardAndLib())
                                .then((result) => {
                                    message.payload = result;
                                    message.errorMessage = "";
                                    VueWebviewPanel.sendMessage(message);
                                })
                                .catch(() => {
                                    message.payload = VueWebviewPanel.EMPTY_OUTDATED_PAYLOAD;
                                    message.errorMessage = "";
                                    VueWebviewPanel.sendMessage(message);
                                });
                        }
                        break;
                    case ARDUINO_MESSAGES.CLI_INSTALL_CORE_VERSION:
                        const coreToUpdate = message.payload;
                        arduinoCLI.runInstallCoreVersion(coreToUpdate).then(() => {
                            message.command = ARDUINO_MESSAGES.CORE_VERSION_INSTALLED;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_INSTALL_LIBRARY:
                        const libToInstall = message.payload;
                        arduinoCLI.runInstallLibraryVersion(libToInstall).then(() => {
                            message.command = ARDUINO_MESSAGES.LIBRARY_VERSION_INSTALLED;
                            VueWebviewPanel.sendMessage(message);
                        }).catch(() => {
                            // Library installation error
                            message.payload = "";
                            message.command = ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLATION_ERROR;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_UNINSTALL_LIBRARY:
                        arduinoCLI.runUninstallLibrary(message.payload).then(() => {
                            message.command = ARDUINO_MESSAGES.LIBRARY_UNINSTALLED;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_UNINSTALL_CORE:
                        const coreToUninstall = message.payload;
                        arduinoCLI.runUninstallCoreVersion(coreToUninstall).then(() => {
                            message.command = ARDUINO_MESSAGES.CORE_UNINSTALLED;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_CORE_SEARCH:
                        arduinoCLI.searchCore().then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_LIBRARY_SEARCH:
                        arduinoCLI.searchLibrary().then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLED:
                        arduinoCLI.searchLibraryInstalled().then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_EXAMPLES:
                        arduinoCLI.searchBoardExamples().then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        }).catch((error) => {
                            message.payload = "";
                            message.errorMessage = error?.message || "Failed to get board examples";
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    // case ARDUINO_MESSAGES.CLI_OUTDATED:
                    //     arduinoCLI.getOutdatedBoardAndLib().then((result) => {
                    //         message.payload = result;
                    //         VueWebviewPanel.sendMessage(message);
                    //     });
                    //     break;
                    case ARDUINO_MESSAGES.OPEN_LIBRARY:
                        openExample(message.payload);
                        break;
                    case ARDUINO_MESSAGES.CLI_GET_CONFIG:
                        arduinoCLI.getArduinoConfig().then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_CONFIG_REMOVE_ADDITIONAL_URL:
                        arduinoCLI.removeCLIConfigAdditionalBoardURL(message.payload).then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_CONFIG_ADD_ADDITIONAL_URL:
                        arduinoCLI.addCLIConfigAdditionalBoardURL(message.payload).then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_CONFIG_SET_ADDITIONAL_URL:
                        arduinoCLI.setCLIConfigAdditionalBoardURL(message.payload).then((result) => {
                            message.payload = result;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_CONFIG_SELECT_USER_DIRECTORY:
                        this.selectUserDirectory(message);
                        break;
                    case ARDUINO_MESSAGES.GET_PARTITION_BUILDER_URL:
                        const partitionBuilderResult = this.getPartitionBuilderUrl();
                        message.payload = partitionBuilderResult.url;
                        message.errorMessage = partitionBuilderResult.error ?? "";
                        VueWebviewPanel.sendMessage(message);
                        break;
                    case ARDUINO_MESSAGES.DECODE_ESP32_BACKTRACE:
                        this.decodeEsp32Backtrace(message.payload).then((result) => {
                            message.payload = result;
                            message.errorMessage = result.error ?? "";
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.OPEN_FILE_AT_LOCATION:
                        this.openFileAtLocation(message.payload);
                        break;
                    case ARDUINO_MESSAGES.OPEN_WORKSPACE_FOLDER:
                        this.openWorkspaceFolder();
                        break;
                    case ARDUINO_MESSAGES.INSTALL_ZIP_LIBRARY:
                        arduinoCLI.installZipLibrary(message.payload).then(() => {
                            message.command = ARDUINO_MESSAGES.LIBRARY_VERSION_INSTALLED;
                            VueWebviewPanel.sendMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.SET_CONFIGURATION_REQUIRED:
                        arduinoProject.setConfigurationRequired(message.payload);
                        break;
                    case ARDUINO_MESSAGES.LOG_DEBUG:
                        arduinoExtensionChannel.appendLine(`WebView DEBUG message: ${message.payload}`)
                        break;
                    default:
                        arduinoExtensionChannel.appendLine(`Unknown command received from webview: ${message.command}`);
                }
            },
            null,
            this._disposables
        );

        this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
        this._disposables.push(workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration(monitorAfterUploadSetting)) { this.sendMonitorAfterUpload(); }
        }));
        this._disposables.push(new WebviewConnectionHeartbeat(this._panel));
        this._panel.webview.html = this._getWebviewContent(this._panel.webview, extensionUri);
    }

    private sendMonitorAfterUpload(): void {
        VueWebviewPanel.sendMessage({
            command: ARDUINO_MESSAGES.SERIAL_MONITOR_AFTER_UPLOAD,
            payload: arduinoCLI.getSerialMonitorAfterUpload(),
            errorMessage: ''
        });
    }

    private async handleAiIntegrationMessage(message: WebviewToExtensionMessage): Promise<void> {
        let errorMessage = '';
        try {
            switch (message.command) {
                case ARDUINO_MESSAGES.AI_GET_STATE:
                    break;
                case ARDUINO_MESSAGES.AI_OPEN_FIRMWARE_TEST_SETTINGS:
                    await commands.executeCommand('workbench.action.openSettings', '@id:arduinoMakerWorkshop.ai.allowFirmwareTests');
                    break;
                case ARDUINO_MESSAGES.AI_SET_ENABLED:
                    if (typeof message.payload !== 'boolean') {
                        throw new Error('Enable AI integration requires a boolean value.');
                    }
                    if (message.payload) {
                        await commands.executeCommand('arduinoMakerWorkshop.enableAiIntegration');
                    } else {
                        await commands.executeCommand('arduinoMakerWorkshop.disableAiIntegration');
                    }
                    break;
                case ARDUINO_MESSAGES.AI_SETUP_CLIENT:
                    if (!['codex', 'claude', 'copilot'].includes(message.payload)) {
                        throw new Error('Select Codex, Claude Code, or Copilot for AI setup.');
                    }
                    await commands.executeCommand('arduinoMakerWorkshop.setupAiClient', message.payload);
                    break;
                case ARDUINO_MESSAGES.AI_SHOW_SETUP:
                    await commands.executeCommand('arduinoMakerWorkshop.showAiSetup');
                    break;
                case ARDUINO_MESSAGES.AI_COPY_TEST_PROMPT:
                    await commands.executeCommand('arduinoMakerWorkshop.copyAiConnectionTestPrompt');
                    break;
                default:
                    throw new Error('This AI integration action is unavailable.');
            }
        } catch (error) {
            errorMessage = error instanceof Error ? error.message : 'The AI integration action failed.';
        }

        let state: AiIntegrationState;
        try {
            const current = await commands.executeCommand<AiIntegrationState>('arduinoMakerWorkshop.getAiIntegrationState');
            if (!current) { throw new Error('AI integration state is unavailable. Reload the VS Code window and try again.'); }
            state = current;
        } catch (error) {
            errorMessage ||= error instanceof Error ? error.message : 'AI integration state is unavailable.';
            state = { enabled: false, status: 'error', message: errorMessage, nativeMcpAvailable: false, busy: false };
        }
        // Preserve the action command so the UI can distinguish completion from an intermediate state push.
        VueWebviewPanel.sendMessage({ command: message.command, errorMessage, payload: state });
    }

    private createBuildProfile(message: WebviewToExtensionMessage) {
        let restoreActiveBuildProfile: boolean = false
        if (arduinoYaml.status() == PROFILES_STATUS.ACTIVE) {
            // When creating build profiles, the yaml file must be inactive
            restoreActiveBuildProfile = true;
            arduinoYaml.setProfileStatus(PROFILES_STATUS.INACTIVE)
        }
        compile(false, true).then((profile) => {
            if (profile) {
                arduinoYaml.createProfile(message.payload, profile);
                message.command = ARDUINO_MESSAGES.BUILD_PROFILE_CREATED;
                VueWebviewPanel.sendMessage(message);
                window.showInformationMessage(`Profile ${message.payload} created`);
            } else {
                message.command = ARDUINO_MESSAGES.BUILD_PROFILE_CREATED;
                VueWebviewPanel.sendMessage(message);
                window.showErrorMessage(`Profile ${message.payload} not created`);
            }
        }).finally(() => {
            if (restoreActiveBuildProfile) {
                arduinoYaml.setProfileStatus(PROFILES_STATUS.ACTIVE)
            }
        });
    }

    private setBoard(message: WebviewToExtensionMessage) {
        const fqbn = message.payload;
        // arduinoExtensionChannel.appendLine(`Set Board FQBN=:${fqbn}`);
        arduinoProject.setBoard(fqbn);
    }

    private setConfiguration(message: WebviewToExtensionMessage) {
        const configuration = message.payload;
        // arduinoExtensionChannel.appendLine(`New Configration=:${configuration}`);
        arduinoProject.setConfiguration(configuration);
        arduinoProject.setConfigurationRequired(true);
    }

    private setPort(message: WebviewToExtensionMessage) {
        const port = message.payload;
        // arduinoExtensionChannel.appendLine(`New Port=:${port}`);
        arduinoProject.setPort(port);
    }

    private setMonitorPortSettings(message: WebviewToExtensionMessage) {
        const monitorPortSettings = JSON.parse(message.payload);
        // arduinoExtensionChannel.appendLine(`New monitorPortSettings=:${JSON.stringify(monitorPortSettings)}`);
        arduinoProject.setMonitorPortSettings(monitorPortSettings);
    }

    private createWebviewMessage(command: string): WebviewToExtensionMessage {
        return {
            command: command,
            errorMessage: "",
            payload: ""
        };
    }

    private getBoardConfigurationPayload(result: string): string {
        try {
            const details = JSON.parse(result);
            const payload: any = {
                fqbn: details?.fqbn ?? "",
                name: details?.name ?? "",
                version: details?.version ?? "",
            };

            if (Array.isArray(details?.config_options)) {
                payload.config_options = details.config_options;
            }
            if (Array.isArray(details?.programmers)) {
                payload.programmers = details.programmers;
            }

            return JSON.stringify(payload);
        } catch (error) {
            arduinoExtensionChannel.appendLine(`Failed to compact board configuration payload: ${error}`);
            return result;
        }
    }

    private getPartitionBuilderUrl(): { url: string; error?: string } {
        const baseUrl = ESP32_PARTITION_BUILDER_BASE_URL;
        const partitionsPath = this.findPartitionsCsv();
        if (!partitionsPath) {
            return { url: baseUrl, error: "partitions.csv not found in the build output." };
        }
        arduinoExtensionChannel.appendLine(`ESP32 Partition Builder: using partitions.csv at ${partitionsPath}`);

        let csvContent = "";
        try {
            csvContent = fs.readFileSync(partitionsPath, 'utf8');
        } catch (error) {
            return { url: baseUrl, error: "Unable to read partitions.csv." };
        }

        if (!csvContent.trim()) {
            return { url: baseUrl, error: "partitions.csv is empty." };
        }

        const flashSizeMB = this.resolveFlashSizeMB(path.dirname(partitionsPath));
        if (!flashSizeMB) {
            return { url: baseUrl, error: "Flash size not found (FlashSize)." };
        }

        const encodedCsv = Buffer.from(csvContent, 'utf8').toString('base64');
        const partitionParam = `base64:${encodeURIComponent(encodedCsv)}`;
        const url = `${baseUrl}?flash=${flashSizeMB}&partitions=${partitionParam}`;
        return { url };
    }

    private findPartitionsCsv(): string | undefined {
        const buildPath = arduinoCLI.getBuildPath();
        const directPath = path.join(buildPath, "partitions.csv");
        if (fs.existsSync(directPath)) {
            return directPath;
        }

        const outputRoot = arduinoProject.getOutputPath();
        if (!fs.existsSync(outputRoot)) {
            return undefined;
        }

        const candidates: { filePath: string; mtimeMs: number }[] = [];
        const rootCandidate = path.join(outputRoot, "partitions.csv");
        if (fs.existsSync(rootCandidate)) {
            candidates.push({ filePath: rootCandidate, mtimeMs: fs.statSync(rootCandidate).mtimeMs });
        }

        try {
            const entries = fs.readdirSync(outputRoot, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory()) {
                    continue;
                }
                const candidate = path.join(outputRoot, entry.name, "partitions.csv");
                if (fs.existsSync(candidate)) {
                    candidates.push({ filePath: candidate, mtimeMs: fs.statSync(candidate).mtimeMs });
                }
            }
        } catch (error) {
            return undefined;
        }

        if (candidates.length === 0) {
            return undefined;
        }

        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return candidates[0].filePath;
    }

    private resolveFlashSizeMB(buildPath?: string): string | undefined {
        const buildOptionsFlashSize = this.getFlashSizeFromBuildOptions(buildPath);
        if (buildOptionsFlashSize) {
            return buildOptionsFlashSize;
        }

        return (
            this.getFlashSizeFromProfile() ??
            this.getFlashSizeFromProjectConfiguration()
        );
    }

    private getFlashSizeFromProfile(): string | undefined {
        if (arduinoYaml.status() !== PROFILES_STATUS.ACTIVE) {
            return undefined;
        }

        const profileName = arduinoYaml.getProfileName();
        const profile = profileName ? arduinoYaml.getProfile(profileName) : undefined;
        return this.extractFlashSize(profile?.fqbn);
    }

    private getFlashSizeFromProjectConfiguration(): string | undefined {
        return this.extractFlashSize(arduinoProject.getBoardConfiguration());
    }

    private getFlashSizeFromBuildOptions(buildPath?: string): string | undefined {
        const rootPath = buildPath ?? arduinoCLI.getBuildPath();
        const buildOptionsPath = path.join(rootPath, "build.options.json");
        if (!fs.existsSync(buildOptionsPath)) {
            return undefined;
        }

        try {
            const buildOptions = JSON.parse(fs.readFileSync(buildOptionsPath, 'utf8'));
            const candidates = [
                buildOptions["build.flash_size"],
                buildOptions["upload.flash_size"],
                buildOptions["flash_size"],
                buildOptions["build.flashSize"],
                buildOptions["upload.flashSize"],
            ];

            for (const candidate of candidates) {
                const normalized = this.normalizeFlashSize(candidate);
                if (normalized) {
                    return normalized;
                }
            }

            const fqbn = buildOptions["build.fqbn"] || buildOptions["build.fqbn_name"];
            if (typeof fqbn === "string") {
                return this.extractFlashSize(fqbn);
            }
        } catch (error) {
            return undefined;
        }

        return undefined;
    }

    private extractFlashSize(source?: string): string | undefined {
        if (!source) {
            return undefined;
        }

        const match = source.match(/FlashSize=([^,]+)/i) || source.match(/flash_size=([^,]+)/i);
        if (!match) {
            return undefined;
        }

        return this.normalizeFlashSize(match[1]);
    }

    private normalizeFlashSize(value: unknown): string | undefined {
        if (value === undefined || value === null) {
            return undefined;
        }

        if (typeof value === "number") {
            return this.formatFlashSize(value);
        }

        if (typeof value !== "string") {
            return undefined;
        }

        const trimmed = value.trim();
        if (!trimmed) {
            return undefined;
        }

        const match = trimmed.match(/(\d+(?:\.\d+)?)/);
        if (!match) {
            return undefined;
        }

        const numeric = Number.parseFloat(match[1]);
        if (!Number.isFinite(numeric)) {
            return undefined;
        }

        let mb = numeric;
        if (/gb/i.test(trimmed)) {
            mb = numeric * 1024;
        } else if (/kb/i.test(trimmed)) {
            mb = numeric / 1024;
        }

        return this.formatFlashSize(mb);
    }

    private formatFlashSize(mb: number): string | undefined {
        if (!Number.isFinite(mb) || mb <= 0) {
            return undefined;
        }

        const rounded = Math.round(mb);
        if (Math.abs(mb - rounded) < 0.0001) {
            return String(rounded);
        }

        return mb.toFixed(2).replace(/\.?0+$/, "");
    }

    private async decodeEsp32Backtrace(log: string): Promise<BacktraceDecodeResult> {
        if (!log || !log.trim()) {
            return { frames: [], error: "Paste a crash log to decode." };
        }

        const { addresses, pc } = extractBacktraceAddresses(log);
        if (addresses.length === 0 && !pc) {
            return { frames: [], error: "No backtrace addresses found in the log." };
        }

        const elfPath = this.findNewestElf();
        if (!elfPath) {
            return { frames: [], error: "No ELF file found in the build output." };
        }

        const dataDir = await this.getArduinoDataDirectory();
        if (!dataDir) {
            return { frames: [], error: "Arduino data directory not found." };
        }

        const chipId = this.resolveEsp32ChipId();
        if (!chipId) {
            return { frames: [], error: "Unable to resolve ESP32 target from the current board/profile." };
        }

        const arch = resolveEsp32Arch(chipId);
        if (!arch) {
            return { frames: [], error: "Unsupported ESP32 target for backtrace decoding." };
        }

        const addr2linePath = findAddr2LineBinary(dataDir, chipId, arch);
        if (!addr2linePath) {
            return { frames: [], error: "addr2line tool not found. Install ESP32 toolchains via the Arduino board manager." };
        }

        arduinoExtensionChannel.appendLine("ESP32 Backtrace Decoder:");
        arduinoExtensionChannel.appendLine(`Target: ${chipId} (${arch})`);
        arduinoExtensionChannel.appendLine(`ELF: ${elfPath}`);
        arduinoExtensionChannel.appendLine(`addr2line: ${addr2linePath}`);

        try {
            const decoded = await runAddr2Line({ addr2linePath, elfPath, pc, addresses });
            if (decoded.canceled || decoded.error || decoded.exitCode !== 0 || decoded.truncated) {
                throw new Error(decoded.error?.message || decoded.stderr || (decoded.truncated
                    ? "addr2line output exceeded the decoder limit."
                    : `addr2line exited with code ${decoded.exitCode}.`));
            }
            const frames = decoded.frames;
            this.logBacktraceFrames(frames);
            return { frames, elfPath, addr2linePath, arch };
        } catch (error: any) {
            const errorMessage = error?.message || "Failed to run addr2line.";
            arduinoExtensionChannel.appendLine(`ESP32 Backtrace Decoder error: ${errorMessage}`);
            return { frames: [], elfPath, addr2linePath, arch, error: errorMessage };
        }
    }

    private findNewestElf(): string | undefined {
        const buildPath = arduinoCLI.getBuildPath();
        const elfInBuild = findNewestElfInFolder(buildPath);
        if (elfInBuild) {
            return elfInBuild;
        }

        const outputRoot = arduinoProject.getOutputPath();
        return findNewestElfInFolder(outputRoot, true);
    }

    private async getArduinoDataDirectory(): Promise<string | undefined> {
        try {
            const json = await arduinoCLI.getArduinoConfig();
            const config = JSON.parse(json);
            const dataDir = config?.config?.directories?.data;
            if (dataDir && dataDir.trim().length > 0) {
                arduinoExtensionChannel.appendLine(`ESP32 Backtrace Decoder: Arduino data directory is ${dataDir}`);
                return dataDir;
            }
            return getDefaultArduinoDataDirectory();
        } catch {
            return getDefaultArduinoDataDirectory();
        }
    }

    private resolveEsp32ChipId(): string | undefined {
        const fromBuildOptions = getChipIdFromBuildOptions(arduinoCLI.getBuildPath());
        if (fromBuildOptions) {
            return fromBuildOptions;
        }

        if (arduinoYaml.status() === PROFILES_STATUS.ACTIVE) {
            const profileName = arduinoYaml.getProfileName();
            const profile = profileName ? arduinoYaml.getProfile(profileName) : undefined;
            const chip = extractChipFromString(profile?.fqbn);
            if (chip) {
                return chip;
            }
        }

        return extractChipFromString(arduinoProject.getBoard());
    }

    private logBacktraceFrames(frames: BacktraceDecodeFrame[]) {
        if (frames.length === 0) {
            arduinoExtensionChannel.appendLine("ESP32 Backtrace Decoder: no frames resolved.");
            return;
        }

        frames.forEach((frame) => {
            const location = frame.file && frame.line > 0 ? `${frame.file}:${frame.line}` : frame.file || "??";
            const address = frame.address ? `${frame.address} ` : "";
            const functionName = frame.functionName || "??";
            arduinoExtensionChannel.appendLine(`${address}${functionName} at ${location}`);
        });
    }

    private async openFileAtLocation(payload: { file?: string; line?: number; beside?: boolean }) {
        if (!payload || !payload.file || payload.file === "??") {
            window.showErrorMessage("No file path available for this frame.");
            return;
        }

        const line = payload.line && payload.line > 0 ? payload.line : 1;
        try {
            const fileUri = Uri.file(payload.file);
            const document = await workspace.openTextDocument(fileUri);
            const editor = await window.showTextDocument(document, {
                preview: true,
                viewColumn: payload.beside ? ViewColumn.Beside : undefined
            });
            const position = new Position(line - 1, 0);
            editor.selection = new Selection(position, position);
            editor.revealRange(new Range(position, position));
        } catch (error) {
            window.showErrorMessage(`Failed to open file: ${payload.file}`);
        }
    }

    private async openWorkspaceFolder() {
        const folderUris = await window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: "Open Folder"
        });

        if (folderUris && folderUris.length > 0) {
            commands.executeCommand('vscode.openFolder', folderUris[0], { forceNewWindow: false });
        }
    }

    private async selectUserDirectory(message: WebviewToExtensionMessage) {
        const folderUris = await window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: "Use as Sketchbook Folder"
        });

        if (!folderUris || folderUris.length === 0) {
            return;
        }

        let sketchbookPath = folderUris[0].fsPath;
        if (path.basename(sketchbookPath).toLowerCase() === "libraries") {
            const choice = await window.showWarningMessage(
                "Arduino CLI expects the Sketchbook folder. Libraries are installed in its libraries subfolder.",
                "Use Parent Folder",
                "Use Selected Folder",
                "Cancel"
            );

            if (choice === "Cancel" || !choice) {
                return;
            }
            if (choice === "Use Parent Folder") {
                sketchbookPath = path.dirname(sketchbookPath);
            }
        }

        try {
            const config = workspace.getConfiguration('arduinoMakerWorkshop.arduinoCLI');
            await config.update('userDirectory', sketchbookPath, ConfigurationTarget.Global);
            await arduinoCLI.setConfigUserDirectory(sketchbookPath);
            arduinoCLI.clearLibraryCache();
            message.payload = await arduinoCLI.getArduinoConfig();
            message.errorMessage = "";
            VueWebviewPanel.sendMessage(message);
            window.showInformationMessage(`Sketchbook folder set to: ${sketchbookPath}`);
        } catch (error: any) {
            message.payload = "";
            message.errorMessage = error?.message ?? `${error}`;
            VueWebviewPanel.sendMessage(message);
            window.showErrorMessage(`Failed to set Sketchbook folder: ${message.errorMessage}`);
        }
    }

    public static sendMessage(message: WebviewToExtensionMessage) {
        if (VueWebviewPanel.currentPanel) {
            if (VueWebviewPanel.currentPanel._webviewReady) {
                void VueWebviewPanel.currentPanel._panel.webview.postMessage(message);
            } else {
                VueWebviewPanel.currentPanel._pendingMessages.push(message);
            }
            // arduinoExtensionChannel.appendLine(`Message to vue app: ${message.payload}`);
        } else {
            arduinoExtensionChannel.appendLine("Attempted to send message, but the webview panel is not active.");
        }
    }

    public static restore(panel: WebviewPanel, context: ExtensionContext): void {
        VueWebviewPanel.configurePanel(panel, context);
        VueWebviewPanel.currentPanel = new VueWebviewPanel(panel, context.extensionUri);
        changeTheme(window.activeColorTheme.kind);
    }

    public static disposeCurrentPanel(): void {
        VueWebviewPanel.currentPanel?.dispose();
    }

    public static refreshActiveProject(): void {
        const projectStatus = arduinoProject.getStatus();
        VueWebviewPanel.sendMessage({
            command: ARDUINO_MESSAGES.ARDUINO_PROJECT_STATUS,
            errorMessage: "",
            payload: projectStatus
        });

        if (projectStatus.status === ARDUINO_ERRORS.NO_ERRORS) {
            VueWebviewPanel.sendMessage({
                command: ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO,
                errorMessage: "",
                payload: arduinoProject.getArduinoConfiguration()
            });
        } else {
            VueWebviewPanel.sendMessage({
                command: ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO,
                errorMessage: "Not an Arduino Project",
                payload: ""
            });
        }

        sendBuildProfiles();
    }

    public static render(context: ExtensionContext) {

        if (VueWebviewPanel.currentPanel) {
            VueWebviewPanel.currentPanel._panel.reveal(ViewColumn.One);
        } else {
            const panel = window.createWebviewPanel(
                'vueWebview',
                'Arduino Maker Workshop',
                ViewColumn.One,
                {
                    enableScripts: true,
                    retainContextWhenHidden: true,
                    localResourceRoots: [
                        Uri.joinPath(context.extensionUri, "build"),
                        Uri.joinPath(context.extensionUri, "vue_webview/dist"),
                        Uri.joinPath(context.extensionUri, "resources")

                    ],
                }
            );

            VueWebviewPanel.restore(panel, context);
        }
    }

    private static configurePanel(panel: WebviewPanel, context: ExtensionContext): void {
        panel.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                Uri.joinPath(context.extensionUri, "build"),
                Uri.joinPath(context.extensionUri, "vue_webview/dist"),
                Uri.joinPath(context.extensionUri, "resources")
            ]
        };
        panel.iconPath = Uri.file(
            path.join(context.extensionPath, 'resources', 'arduino_color.svg')
        );
    }

    public dispose() {
        VueWebviewPanel.currentPanel = undefined;

        this._panel.dispose();

        while (this._disposables.length) {
            const disposable = this._disposables.pop();
            if (disposable) {
                disposable.dispose();
            }
        }
    }

    private _getWebviewContent(webview: Webview, extensionUri: Uri) {
        const stylesUri = getUri(webview, extensionUri, ["vue_webview", "dist", "assets", "index.css"]);
        const scriptUri = getUri(webview, extensionUri, ["vue_webview", "dist", "assets", "index.js"]);

        const nonce = getNonce();

        const hmltcontent = /*html*/ `
        <!DOCTYPE html>
        <html lang="en">
          <head>
            <meta charset="UTF-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <meta http-equiv="Content-Security-Policy" content="
            default-src 'none';
            img-src ${webview.cspSource} https: data:;
            font-src ${webview.cspSource} https: data:;
            style-src ${webview.cspSource} 'unsafe-inline';
            script-src 'nonce-${nonce}';
            connect-src ${webview.cspSource} https:;
            ">
            <link rel="stylesheet"type="text/css" href="${stylesUri}">
            <title>Arduino</title>
        </head>
        <body>
            <div id="app"></div>
            <script nonce="${nonce}">
                window.cspNonce = '${nonce}';
            </script>
            <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
          </body>
        </html>
      `;
        return hmltcontent;
    }
}

export function sendBuildProfiles() {
    const message: WebviewToExtensionMessage = {
        command: ARDUINO_MESSAGES.GET_BUILD_PROFILES,
        errorMessage: "",
        payload: ""
    }
    const yaml = arduinoYaml.getYaml();
    let sketchProject: SketchProjectFile;
    if (arduinoYaml.getLastError()) {
        sketchProject = {
            error: arduinoYaml.getLastError(),
            buildProfileStatus: arduinoYaml.status()
        };
        message.payload = sketchProject;
        VueWebviewPanel.sendMessage(message);
    } else {
        if (yaml) {
            sketchProject = {
                yaml: yaml,
                error: "",
                buildProfileStatus: arduinoYaml.status()
            };
            message.payload = sketchProject;
            VueWebviewPanel.sendMessage(message);
        } else {
            sketchProject = {
                error: "",
                buildProfileStatus: arduinoYaml.status()
            };
            message.payload = sketchProject;
            VueWebviewPanel.sendMessage(message);
        }

    }
    updateStateCompileUpload();
}
