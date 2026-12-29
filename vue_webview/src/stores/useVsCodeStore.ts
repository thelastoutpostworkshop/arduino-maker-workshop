import { defineStore } from 'pinia';
import { ARDUINO_MESSAGES, ArduinoProjectConfiguration, BacktraceDecodeResult, BoardConfiguration, WebviewToExtensionMessage, PlatformsList, CorePlatforms, Libsearch, Liblist, BoardConnected, ArduinoProjectStatus, Outdated, ArduinoConfig, LibraryInformation, THEME_COLOR, SketchProjectFile, PROFILES_STATUS, ESP32_PARTITION_BUILDER_BASE_URL } from '@shared/messages';
import { vscode } from '@/utilities/vscode';
import * as yaml from 'yaml';
import { AI_CONNECTION_TEST_PROMPT, type AiIntegrationState, type AiSetupClient, type SerialMonitorAfterUpload } from '@shared/messages';

async function loadMockData(
    mockFile: string,
    jsonToString: boolean = true,
    yamlFormat: boolean = false
): Promise<any> {
    try {
        const response = await fetch(`/mock/${mockFile}`);
        if (!response.ok) {
            throw new Error(`Failed to fetch ${mockFile}: ${response.statusText}`);
        }

        const content = await response.text();

        if (yamlFormat) {
            const parsedYaml = yaml.parse(content);
            return parsedYaml;
        }

        // Default: treat it as JSON
        const parsedJson = JSON.parse(content);
        return jsonToString ? JSON.stringify(parsedJson) : parsedJson;
    } catch (error) {
        console.error('Error loading mock data:', error);
        return '';
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export const useVsCodeStore = defineStore('vsCode', {
    state: () => ({
        projectInfo: null as ArduinoProjectConfiguration | null,
        projectStatus: null as ArduinoProjectStatus | null,
        boardOptions: null as BoardConfiguration | null,
        profileBoardOptions: null as BoardConfiguration | null,
        profileBoardOptionsError:"" as string,
        profileBoardOptionsName: "" as string,
        boards: null as PlatformsList | null,
        boardConnected: null as BoardConnected | null,
        serialMonitorAfterUpload: null as SerialMonitorAfterUpload | null,
        platform: null as CorePlatforms | null,
        libraries: null as Libsearch | null,
        librariesInstalled: null as Liblist | null,
        boardExamples: null as Liblist | null,
        boardExamplesError: "" as string,
        boardExamplesBoard: "" as string,
        libariesInformation: null as LibraryInformation[] | null,
        additionalBoardURLs: null as string | null,
        outdated: null as Outdated | null,
        cliConfig: null as ArduinoConfig | null,
        boardUpdating: "",
        libraryUpdating: "",
        profileUpdating: "",
        pathRemovalPending: "",
        pathRemovalError: null as { profile: string; message: string } | null,
        compileInProgress: "",
        currentTheme: null as string | null,
        sketchProject: null as SketchProjectFile | null,
        partitionBuilderUrl: "" as string,
        partitionBuilderError: "" as string,
        backtraceDecodeResult: null as BacktraceDecodeResult | null,
        backtraceDecodeError: "" as string,
        aiIntegration: null as AiIntegrationState | null,
        aiActionPending: false,
        aiTestPromptCopied: false,
        aiIntegrationError: '',
    }),
    actions: {
        refreshBoardExamples() {
            this.boardExamples = null;
            this.boardExamplesError = "";
            const canRequest = !!this.projectInfo?.board
                || this.sketchProject?.buildProfileStatus === PROFILES_STATUS.ACTIVE;
            if (canRequest) {
                this.sendMessage({ command: ARDUINO_MESSAGES.CLI_BOARD_EXAMPLES, errorMessage: "", payload: "" });
            }
        },
        changeTheme(theme: THEME_COLOR) {
            switch (theme as THEME_COLOR) {
                case THEME_COLOR.dark:
                    this.currentTheme = 'vs_dark';
                    break;
                case THEME_COLOR.light:
                    this.currentTheme = 'vs_light';
                    break;
                case THEME_COLOR.highContrast:
                    this.currentTheme = 'vs_highContrast';
                    break;
            }
        },
        async mockMessage(message: WebviewToExtensionMessage) {
            if (import.meta.env.DEV) {
                await sleep(1000);  // Simulate delay
                switch (message.command) {
                    case ARDUINO_MESSAGES.WEBVIEW_READY:
                        this.handleMessage({ command: ARDUINO_MESSAGES.SERIAL_MONITOR_AFTER_UPLOAD, payload: 'always', errorMessage: '' });
                        break;
                    case ARDUINO_MESSAGES.AI_GET_STATE:
                    case ARDUINO_MESSAGES.AI_OPEN_FIRMWARE_TEST_SETTINGS:
                    case ARDUINO_MESSAGES.AI_SET_ENABLED:
                    case ARDUINO_MESSAGES.AI_SETUP_CLIENT:
                    case ARDUINO_MESSAGES.AI_SHOW_SETUP:
                    case ARDUINO_MESSAGES.AI_COPY_TEST_PROMPT: {
                        const enabled = message.command === ARDUINO_MESSAGES.AI_SET_ENABLED
                            ? message.payload === true : this.aiIntegration?.enabled ?? false;
                        let clientSetup = enabled ? this.aiIntegration?.clientSetup : undefined;
                        let description = enabled
                            ? 'Development preview. The local bridge is simulated.'
                            : 'Enable AI integration to make trusted local sketches available to assistants.';
                        let errorMessage = '';
                        if (message.command === ARDUINO_MESSAGES.AI_SETUP_CLIENT) {
                            const client: AiSetupClient = message.payload === 'claude' || message.payload === 'copilot'
                                ? message.payload : 'codex';
                            const configPath = client === 'codex' ? '~/.codex/config.toml'
                                : client === 'claude' ? '~/.claude.json' : undefined;
                            clientSetup = { client, configPath };
                        } else if (message.command === ARDUINO_MESSAGES.AI_SHOW_SETUP) {
                            description = 'Development preview. The installed extension opens the manual setup instructions.';
                        } else if (message.command === ARDUINO_MESSAGES.AI_COPY_TEST_PROMPT) {
                            try { await navigator.clipboard.writeText(AI_CONNECTION_TEST_PROMPT); }
                            catch { errorMessage = 'Could not copy the test prompt. Check clipboard access and try again.'; }
                        }
                        this.handleMessage({
                            command: message.command, errorMessage,
                            payload: {
                                enabled, status: enabled ? 'ready' : 'disabled', message: description, isWsl: this.aiIntegration?.isWsl,
                                nativeMcpAvailable: true, busy: false, firmwareTestsEnabled: false, clientSetup,
                            } satisfies AiIntegrationState
                        });
                        break;
                    }
                    case ARDUINO_MESSAGES.CLI_CORE_SEARCH:
                        loadMockData('coresearch.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_CONFIG_ADD_ADDITIONAL_URL:
                    case ARDUINO_MESSAGES.CLI_CONFIG_REMOVE_ADDITIONAL_URL:
                    case ARDUINO_MESSAGES.CLI_CONFIG_SELECT_USER_DIRECTORY:
                    case ARDUINO_MESSAGES.CLI_GET_CONFIG:
                        loadMockData('config.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_LIBRARY_SEARCH:
                        loadMockData('library_search.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLED:
                        loadMockData('libinstalled.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_EXAMPLES:
                        loadMockData('board_examples.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_OPTIONS:
                        loadMockData('board_options_avr.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_OPTIONS_PROFILE:
                        loadMockData('profile_board_options.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        // message.payload = ""
                        // message.errorMessage = "Board not installed";
                        // this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO:
                        loadMockData('arduino_configuration.json', false).then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.ARDUINO_PROJECT_STATUS:
                        loadMockData('project_status.json', false).then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_SEARCH:
                        loadMockData('board_search.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_BOARD_CONNECTED:
                        loadMockData('board_connected.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.CLI_UPDATE_INDEX:
                        loadMockData('outdated.json').then((mockPayload) => {
                            message.payload = mockPayload;
                            this.handleMessage(message);
                        });
                        break;
                    case ARDUINO_MESSAGES.GET_BUILD_PROFILES:
                        loadMockData('sketch-local-libraries.yaml', false, true).then((mockPayload) => {
                            const sketchProject: SketchProjectFile = {
                                yaml: mockPayload,
                                error: "",
                                buildProfileStatus: PROFILES_STATUS.NOT_AVAILABLE
                            }
                            message.payload = sketchProject;
                            this.handleMessage(message);
                        });
                        // message.payload="";
                        // this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_REMOVE_LOCAL_PATHS: {
                        const profile = this.sketchProject?.yaml?.profiles[message.payload.profile_name];
                        if (!profile) { message.errorMessage = 'The selected profile is unavailable.'; }
                        else if (message.payload.remove_local_paths) { profile.remove_local_paths = true; }
                        else { delete profile.remove_local_paths; }
                        this.handleMessage(message);
                        break;
                    }
                    case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_DUPLICATE:
                        loadMockData('sketch-updated.yaml', false, true).then((mockPayload) => {
                            const sketchProject: SketchProjectFile = {
                                yaml: mockPayload,
                                error: "",
                                buildProfileStatus: PROFILES_STATUS.ACTIVE
                            }
                            message.payload = sketchProject;
                            message.command = ARDUINO_MESSAGES.GET_BUILD_PROFILES
                            this.handleMessage(message);
                        });
                        // message.payload="";
                        // this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.CLI_UNINSTALL_CORE:
                        message.command = ARDUINO_MESSAGES.CORE_UNINSTALLED;
                        this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.CLI_INSTALL_CORE_VERSION:
                        message.command = ARDUINO_MESSAGES.CORE_VERSION_INSTALLED;
                        this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.INSTALL_ZIP_LIBRARY:
                        message.command = ARDUINO_MESSAGES.LIBRARY_VERSION_INSTALLED;
                        this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.CLI_INSTALL_LIBRARY:
                        message.command = ARDUINO_MESSAGES.LIBRARY_VERSION_INSTALLED;
                        this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.CLI_UNINSTALL_LIBRARY:
                        message.command = ARDUINO_MESSAGES.LIBRARY_UNINSTALLED;
                        this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.CHANGE_THEME_COLOR:
                        this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.GET_PARTITION_BUILDER_URL:
                        message.payload = `${ESP32_PARTITION_BUILDER_BASE_URL}?flash=4&partitions=base64:IyBOYW1lLCBUeXBlLCBTdWJUeXBlLCBPZmZzZXQsIFNpemUsIEZsYWdzCm52cyxkYXRhLG52cywweDkwMDAsMHg1MDAwLApvdGFkYXRhLGRhdGEsb3RhLDB4ZTAwMCwweDIwMDAsCmFwcDAsYXBwLG90YV8wLDB4MTAwMDAsMHgxNDAwMDAsCmFwcDEsYXBwLG90YV8xLDB4MTUwMDAwLDB4MTQwMDAwLApzcGlmZnMsZGF0YSxzcGlmZnMsMHgyOTAwMDAsMHgxNzAwMDAs`;
                        message.errorMessage = "";
                        this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.DECODE_ESP32_BACKTRACE:
                        message.payload = {
                            frames: [
                                {
                                    address: "0x400d10ec",
                                    functionName: "panic_abort",
                                    file: "C:\\path\\to\\main.cpp",
                                    line: 42
                                }
                            ],
                            elfPath: "C:\\path\\to\\build\\sketch.elf",
                            addr2linePath: "C:\\path\\to\\xtensa-esp32-elf-addr2line.exe",
                            arch: "xtensa"
                        };
                        message.errorMessage = "";
                        this.handleMessage(message);
                        break;
                    case ARDUINO_MESSAGES.OPEN_WORKSPACE_FOLDER:
                        break;
                    default:
                        break;
                }
            }
        },
        sendMessage(message: WebviewToExtensionMessage) {
            switch (message.command) {
                case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_REMOVE_LOCAL_PATHS:
                    if (this.pathRemovalPending) { return; }
                    this.pathRemovalPending = message.payload.profile_name;
                    this.pathRemovalError = null;
                    try { vscode.postMessage(message); }
                    catch {
                        this.pathRemovalError = { profile: this.pathRemovalPending, message: 'Could not contact the extension.' };
                        this.pathRemovalPending = '';
                    }
                    break;
                case ARDUINO_MESSAGES.AI_OPEN_FIRMWARE_TEST_SETTINGS:
                case ARDUINO_MESSAGES.AI_SET_ENABLED:
                case ARDUINO_MESSAGES.AI_SETUP_CLIENT:
                case ARDUINO_MESSAGES.AI_SHOW_SETUP:
                case ARDUINO_MESSAGES.AI_COPY_TEST_PROMPT:
                    if (this.aiActionPending || this.aiIntegration?.busy) { return; }
                    this.aiActionPending = true;
                    this.aiTestPromptCopied = false;
                    this.aiIntegrationError = '';
                    try { vscode.postMessage(message); }
                    catch (error) {
                        this.aiActionPending = false;
                        this.aiIntegrationError = error instanceof Error ? error.message : 'Could not contact the extension. Try again.';
                    }
                    break;
                case ARDUINO_MESSAGES.ARDUINO_PROJECT_STATUS:
                    if (this.projectStatus === null) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_CORE_SEARCH:
                    if (!this.platform) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_GET_CONFIG:
                    if (!this.cliConfig) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_BOARD_CONNECTED:
                    if (!this.boardConnected) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_BOARD_SEARCH:
                    if (this.boards === null) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_LIBRARY_SEARCH:
                    if (!this.libraries) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLED:
                    if (!this.librariesInstalled) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_BOARD_OPTIONS:
                    if (!this.boardOptions) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_UPDATE_INDEX:
                    if (message.payload?.force || !this.outdated) {
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.SET_PROGRAMMER:
                    if (this.projectInfo) {
                        this.projectInfo.programmer = message.payload;
                        vscode.postMessage(message);
                    }
                    break;
                case ARDUINO_MESSAGES.SET_USE_PROGRAMMER:
                    if (this.projectInfo) {
                        this.projectInfo.useProgrammer = message.payload;
                        vscode.postMessage(message);
                    }
                    break;
                default:
                    vscode.postMessage(message);
                    break;
            }
        },
        handleMessage(message: WebviewToExtensionMessage) {
            switch (message.command) {
                case ARDUINO_MESSAGES.SERIAL_MONITOR_AFTER_UPLOAD:
                    this.serialMonitorAfterUpload = message.payload;
                    break;
                case ARDUINO_MESSAGES.AI_GET_STATE:
                    this.aiIntegration = message.payload;
                    if (this.aiIntegration?.status !== 'ready') { this.aiTestPromptCopied = false; }
                    if (message.errorMessage) { this.aiIntegrationError = message.errorMessage; }
                    break;
                case ARDUINO_MESSAGES.AI_OPEN_FIRMWARE_TEST_SETTINGS:
                case ARDUINO_MESSAGES.AI_SET_ENABLED:
                case ARDUINO_MESSAGES.AI_SETUP_CLIENT:
                case ARDUINO_MESSAGES.AI_SHOW_SETUP:
                case ARDUINO_MESSAGES.AI_COPY_TEST_PROMPT:
                    this.aiIntegration = message.payload;
                    this.aiActionPending = false;
                    this.aiTestPromptCopied = message.command === ARDUINO_MESSAGES.AI_COPY_TEST_PROMPT && !message.errorMessage;
                    this.aiIntegrationError = message.errorMessage || '';
                    break;
                case ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO:
                    const previousBoard = this.projectInfo?.board ?? "";
                    const previousCompileProfile = this.projectInfo?.compile_profile ?? "";
                    this.projectInfo = message.errorMessage ? null : message.payload;
                    const nextBoard = this.projectInfo?.board ?? "";
                    const nextCompileProfile = this.projectInfo?.compile_profile ?? "";
                    if (previousBoard !== nextBoard) {
                        this.boardExamplesBoard = nextBoard;
                        this.boardOptions = null;
                    }
                    if (previousBoard !== nextBoard || previousCompileProfile !== nextCompileProfile) {
                        this.refreshBoardExamples();
                    }
                    const boardOptionsMatchProject = this.boardOptions?.fqbn === this.projectInfo?.board && !!this.boardOptions?.name;
                    if (this.projectInfo?.board && !boardOptionsMatchProject) {
                        this.sendMessage({ command: ARDUINO_MESSAGES.CLI_BOARD_OPTIONS, errorMessage: "", payload: this.projectInfo.board });
                    }
                    break;
                case ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_REMOVE_LOCAL_PATHS:
                    this.pathRemovalPending = '';
                    this.pathRemovalError = message.errorMessage
                        ? { profile: message.payload.profile_name, message: message.errorMessage } : null;
                    break;
                case ARDUINO_MESSAGES.GET_BUILD_PROFILES:
                    const previousProfileStatus = this.sketchProject?.buildProfileStatus;
                    this.sketchProject = message.payload;
                    const nextProfileStatus = this.sketchProject?.buildProfileStatus;
                    if (previousProfileStatus !== nextProfileStatus) {
                        this.refreshBoardExamples();
                    }
                    break;
                case ARDUINO_MESSAGES.ARDUINO_PROJECT_STATUS:
                    this.projectStatus = message.payload;
                    break;
                case ARDUINO_MESSAGES.COMPILE_IN_PROGRESS:
                    console.log(`COMPILE_IN_PROGRESS=${message.payload}`);
                    this.compileInProgress = message.payload;
                    break;
                case ARDUINO_MESSAGES.CLI_BOARD_OPTIONS_PROFILE:
                    if (!message.errorMessage) {
                        this.profileBoardOptions = JSON.parse(message.payload);
                        if (this.boardOptions?.config_options) {
                            this.boardOptions?.config_options.forEach((configOption) => {
                                configOption.values.forEach((value) => {
                                    if (value.selected === undefined) {
                                        value.selected = false;
                                    }
                                });
                            });
                        }
                    } else {
                        this.profileBoardOptions = null;
                        this.profileBoardOptionsError = "Install the board to change the board options"
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_BOARD_OPTIONS:
                    // A board lookup can finish after the main sketch was removed.
                    if (!this.projectInfo?.board) { break; }
                    if (message.errorMessage) {
                        this.boardOptions = null;
                        console.log(message.errorMessage);
                        break;
                    }
                    try {
                        this.boardOptions = JSON.parse(message.payload);
                        if (this.boardOptions?.config_options) {
                            this.boardOptions?.config_options.forEach((configOption) => {
                                configOption.values.forEach((value) => {
                                    if (value.selected === undefined) {
                                        value.selected = false;
                                    }
                                });
                            });
                            let configuration = this.boardOptions?.config_options
                                .map((configOption) => {
                                    const selectedValue = configOption.values.find(value => value.selected);
                                    if (selectedValue) {
                                        return `${configOption.option}=${selectedValue.value}`;
                                    }
                                    return null;
                                })
                                .filter((optionString) => optionString !== null) // Remove any null values from the array
                                .join(",");
                            if (!this.projectInfo.configurationRequired || this.projectInfo.configuration !== configuration) {
                                this.sendMessage({ command: ARDUINO_MESSAGES.SET_BOARD_OPTIONS, errorMessage: "", payload: configuration });
                            }
                        } else if (this.projectInfo.configurationRequired) {
                            this.sendMessage({ command: ARDUINO_MESSAGES.SET_CONFIGURATION_REQUIRED, errorMessage: "", payload: false });
                        }
                    } catch (error) {
                        this.boardOptions = null;
                        console.log("Failed to parse Board Configuration information.");
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_BOARD_SEARCH:
                    try {
                        this.boards = JSON.parse(message.payload);
                    } catch (error) {
                        console.log("Failed to parse Board search information: " + error);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_GET_CONFIG:
                    try {
                        this.cliConfig = JSON.parse(message.payload);
                    } catch (error) {
                        console.log("Failed to parse CLI Configuration: " + error);
                    }
                    break;
                case ARDUINO_MESSAGES.REQUEST_BOARD_CONNECTED:
                    this.boardConnected = null;
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_BOARD_CONNECTED, errorMessage: "", payload: "" });
                    break;
                case ARDUINO_MESSAGES.CLI_BOARD_CONNECTED:
                    try {
                        this.boardConnected = JSON.parse(message.payload);
                    } catch (error) {
                        console.log("Failed to parse Board Connected information: " + error);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_CORE_SEARCH:
                    try {
                        this.platform = JSON.parse(message.payload);
                    } catch (error) {
                        console.log("Failed to parse core search response: " + error);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_LIBRARY_SEARCH:
                    try {
                        this.libraries = JSON.parse(message.payload);
                    } catch (error) {
                        console.log("Failed to parse library search response: " + error);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLED:
                    try {
                        this.librariesInstalled = JSON.parse(message.payload);
                    } catch (error) {
                        console.log("Failed to parse library search response: " + error);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_BOARD_EXAMPLES:
                    if (message.errorMessage) {
                        this.boardExamples = null;
                        this.boardExamplesError = message.errorMessage;
                        break;
                    }
                    try {
                        this.boardExamples = JSON.parse(message.payload);
                        this.boardExamplesError = "";
                    } catch (error) {
                        this.boardExamples = null;
                        this.boardExamplesError = "Failed to parse board examples response";
                        console.log("Failed to parse board examples response: " + error);
                    }
                    break;
                case ARDUINO_MESSAGES.LIBRARY_UNINSTALLED:
                case ARDUINO_MESSAGES.LIBRARY_VERSION_INSTALLED:
                    this.libraryUpdating = "";
                    this.librariesInstalled = null;
                    this.libraries = null;
                    this.libariesInformation = null;
                    this.outdated = null;
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_LIBRARY_SEARCH, errorMessage: "", payload: "" });
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLED, errorMessage: "", payload: "" });
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_UPDATE_INDEX, errorMessage: "", payload: "" });
                    break;
                case ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLATION_ERROR:
                    this.libraryUpdating = "";
                    break;
                case ARDUINO_MESSAGES.BUILD_PROFILE_CREATED:
                    this.profileUpdating = "";
                    break;
                case ARDUINO_MESSAGES.CORE_UNINSTALLED:
                case ARDUINO_MESSAGES.CORE_VERSION_INSTALLED:
                    this.boardUpdating = "";
                    this.platform = null;
                    this.outdated = null;
                    this.boards = null;
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_CORE_SEARCH, errorMessage: "", payload: "" });
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_UPDATE_INDEX, errorMessage: "", payload: "" });
                    break;
                case ARDUINO_MESSAGES.CLI_UPDATE_INDEX:
                    try {
                        this.outdated = JSON.parse(message.payload);
                    } catch (error) {
                        console.log("Failed to parse outdated response: " + error);
                    }
                    break;
                case ARDUINO_MESSAGES.CLI_CONFIG_ADD_ADDITIONAL_URL:
                case ARDUINO_MESSAGES.CLI_CONFIG_REMOVE_ADDITIONAL_URL:
                case ARDUINO_MESSAGES.CLI_CONFIG_SET_ADDITIONAL_URL:
                    this.cliConfig = null;
                    this.platform = null;
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_GET_CONFIG, errorMessage: "", payload: "" });
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_CORE_SEARCH, errorMessage: "", payload: "" });
                    break;
                case ARDUINO_MESSAGES.CLI_CONFIG_SELECT_USER_DIRECTORY:
                    if (message.errorMessage) {
                        console.log("Failed to update Sketchbook folder: " + message.errorMessage);
                        break;
                    }
                    try {
                        this.cliConfig = JSON.parse(message.payload);
                    } catch (error) {
                        this.cliConfig = null;
                        console.log("Failed to parse CLI Configuration: " + error);
                    }
                    this.librariesInstalled = null;
                    this.libariesInformation = null;
                    this.outdated = null;
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLED, errorMessage: "", payload: "" });
                    this.sendMessage({ command: ARDUINO_MESSAGES.CLI_UPDATE_INDEX, errorMessage: "", payload: { force: true } });
                    break;
                case ARDUINO_MESSAGES.CHANGE_THEME_COLOR:
                    this.changeTheme(message.payload);
                    break;
                case ARDUINO_MESSAGES.GET_PARTITION_BUILDER_URL:
                    if (message.errorMessage) {
                        this.partitionBuilderUrl = "";
                        this.partitionBuilderError = message.errorMessage;
                    } else {
                        this.partitionBuilderUrl = message.payload || "";
                        this.partitionBuilderError = "";
                    }
                    break;
                case ARDUINO_MESSAGES.DECODE_ESP32_BACKTRACE:
                    if (message.errorMessage) {
                        this.backtraceDecodeResult = null;
                        this.backtraceDecodeError = message.errorMessage;
                    } else {
                        this.backtraceDecodeResult = message.payload || null;
                        this.backtraceDecodeError = message.payload?.error || "";
                    }
                    break;
                default:
                    console.warn('Unknown command received:', message.command);
            }
        },
    },
});
