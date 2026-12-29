import { commands, debug, OutputChannel, Uri, window, workspace, ExtensionContext, ProgressLocation } from "vscode";
import { arduinoCLI, arduinoExtensionChannel, arduinoProject, arduinoYaml, compileOutputView, aiSerialCaptureView, compileStatusBarExecuting, compileStatusBarItem, compileStatusBarNotExecuting, loadArduinoConfiguration, shouldCheckForUpdates, updateStateCompileUpload, uploadStatusBarExecuting, uploadStatusBarItem, uploadStatusBarNotExecuting } from "./extension";
import { ArduinoCLISource, ArduinoCLIStatus, BuildOptions, CompileResult, PROFILES_STATUS, type SerialMonitorAfterUpload } from "./shared/messages";
import { getSerialMonitorApi, MonitorPortSettings, SerialMonitorApi, Version } from "@microsoft/vscode-serial-monitor-api";
import { COMPILE_RESULT_FILE, VSCODE_FOLDER } from "./ArduinoProject";
import { CLIArguments } from "./cliArgs";
import { ArduinoConfiguration } from "./config";
import { CliCache } from "./cliCache";
import { ArduinoDebugInfo, createCortexDebugConfiguration, findCortexDebugConfiguration, mergeCortexDebugConfiguration } from "./debugConfiguration";
import type { CliOutputView } from "./cliOutputView";
import { PreCompileScriptCancelledError, runPreCompileScript } from "./preCompileScript";
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { runProcess, type ProcessResult } from './ai/processRunner';
import { AiBridgeError, type AiDiscoveryQuery, type AiOperationResult, type FirmwareTestRequest, type OperationProgress, type ProjectInspection, type SerialCaptureRequest, type SerialMonitorStartRequest, type SerialMonitorStopRequest, type SerialMonitorResult, type UploadRequest, type UploadResult, type CreateBuildProfileRequest, type DuplicateBuildProfileRequest, type ProfileMutationResult, type SelectBuildProfileRequest, type ProfileSelectionResult } from './ai/contracts';
import { collectSensitiveValues, recentCompleteLines, redactText, redactForAssistant } from './ai/redaction';
import { CompileOutputCollector, unavailableCompileOutput } from './ai/compileOutput';
import { COMPILE_LINE_BYTES, type CompileLogStore } from './ai/compileLog';
import { snapshotCompileArtifacts, collectCompileArtifacts, unavailableCompileArtifacts, type CompileArtifactSnapshot } from './ai/compileArtifacts';
import { createBacktraceBuildRecord, decodeEsp32Backtrace, type BacktraceBuildRecord, type BacktraceDecodeResult } from './ai/backtrace';
import { installLibraryForTarget, type LibraryInstallationResult } from './ai/libraryInstallation';
import { getIndexedPlatformSearchArguments } from './ai/platformDiscovery';
import { installPlatformForTarget, type PlatformInstallationResult } from './ai/platformInstallation';
import { captureSerialOutput, type SerialCaptureResult, type SerialCaptureSnapshot } from './ai/serialCapture';
import { runFirmwareTests, type FirmwareTestResult } from './ai/firmwareTests';
import { resetAndCaptureSerial, type ResetSerialCaptureResult } from './ai/resetSerialCapture';
import { findResetReconnectPort, findSerialMonitorExecutable, identifyResetPort } from './ai/serialResetTarget';
import { validateFirmwareTestRequest, validateSerialCapture, validateUploadRequest, validateSerialMonitorStart, validateSerialMonitorStop, validateCreateBuildProfile, validateDuplicateBuildProfile, validateSelectBuildProfile, validatePlatformInstall } from './ai/toolInputs';
import { createUploadBuildRecord, requireMatchingUploadBuild, snapshotUploadSourceHash, type UploadBuildRecord } from './ai/uploadArtifacts';
import { controlSerialMonitor, detectedPort as detectedSerialPort } from './ai/serialMonitorControl';
import { prepareProfileMutation, commitProfileMutation } from './ai/profileManagement';
import { parseProfileCompilation, readProfileCompilationOutput } from './ai/profileCompilation';
import { findProfilePlatformIndexes } from './ai/profileIndexes';
import { selectBuildProfile } from './ai/profileSelection';
import { findUnsavedCompileInput } from './ai/projectInspection';
import { mapFirmwarePaths } from './firmwarePathMapping';

const CPP_PROPERTIES: string = "c_cpp_properties.json";

const path = require('path');
const os = require('os');
const fs = require('fs');

const BOARD_CACHE_TTL = 60 // 1 hour
const LIBRARY_INDEX_TTL = 30 // 30 minutes
const PLATFORM_SEARCH_OUTPUT_BYTES = 16 * 1024 * 1024;
const MANAGER_JSON_OUTPUT_BYTES = 64 * 1024 * 1024;
const NETWORK_TIMEOUT_OVERRIDE_STATE_KEY = 'arduinoMakerWorkshop.networkConnectionTimeoutOverrideApplied';

enum CacheState {
	YES,
	NO
}

interface CacheSettings {
	caching: CacheState,
	ttl: number
}

export interface AssistantPlatformInventory {
	platforms?: unknown;
	boards?: unknown;
	outdated?: unknown;
}

export class ArduinoCLI {
	public arduinoCLIPath: string = "";
	public compileOrUploadRunning: boolean = false;
	private assistantPackageInstallRunning = false;
	private assistantSerialCaptureRunning = false;
	private readonly assistantCaptureViews = new WeakMap<SerialCaptureResult, string>();
	private assistantUploadRunning = false;
	private assistantProfileMutationRunning = false;
	private packageOperations = 0;
	private serialMonitorAPI: SerialMonitorApi | undefined = undefined;
	private readonly serialMonitorReady: Promise<void>;
	private arduinoCLIChannel: OutputChannel;
	private cliArgs = new CLIArguments();
	private _lastCLIError: string = "";
	private cliStatus: ArduinoCLIStatus = { VersionString: "", Date: "" };
	private cliCheckId = 0;
	private arduinoConfig = new ArduinoConfiguration();
	private cliCache: CliCache;

	constructor(private context: ExtensionContext) {
		this.arduinoCLIChannel = window.createOutputChannel('Arduino CLI');
		const cacheDirectory = path.join(context.globalStorageUri.fsPath, 'arduino-cli-cache');
		this.cliCache = new CliCache(cacheDirectory);
		arduinoExtensionChannel.appendLine(`arduino-cli cache created: ${cacheDirectory}`)

		this.serialMonitorReady = getSerialMonitorApi(Version.latest, context)
			.then((api) => {
				this.serialMonitorAPI = api;
			})
			.catch((error) => {
				const message = `Serial Monitor extension unavailable: ${error?.message ?? error}`;
				arduinoExtensionChannel.appendLine(message);
			});
	}

	public lastCLIError(): string {
		return this._lastCLIError;
	}

	public getCLIStatus(): ArduinoCLIStatus {
		return this.cliStatus;
	}

	public getBuildPath(): string {
		return this.cliArgs.getBuildPath();
	}

	public isProfileEditBusy(): boolean {
		return this.compileOrUploadRunning || this.packageOperations > 0;
	}

	// Determine if the arduino-cli is ready to be used
	public async isCLIReady(): Promise<boolean> {
		// A settings change can start a second check while the first CLI is still responding.
		const checkId = ++this.cliCheckId;
		const selected = await this.resolveArduinoCli();
		if (checkId !== this.cliCheckId) { return false; }
		this.arduinoCLIPath = selected.executablePath;
		this.cliStatus = { VersionString: "", Date: "" };
		if (!this.arduinoCLIPath) { return false; }
		try {
			const version = await this.checkArduinoCLICommand();
			if (checkId !== this.cliCheckId) { return false; }
			this.cliStatus = { ...version, ...selected };
			this._lastCLIError = "";
			return true;
		} catch (error) {
			if (checkId === this.cliCheckId) { this._lastCLIError = "Cannot get CLI version"; }
			return false;
		}
	}

	private async checkArduinoCLICommand(): Promise<ArduinoCLIStatus> {
		const result = await this.runArduinoCommand(
			() => this.cliArgs.getVersionArguments(),
			"CLI: Failed to get Arduino CLI version information", { caching: CacheState.NO, ttl: 0 }
		);
		if (shouldCheckForUpdates()) {
			this.getCoreUpdate().catch(() => {
				arduinoExtensionChannel.appendLine("Automatic board/library update check failed.");
			});
		} else {
			arduinoExtensionChannel.appendLine("Automatic board/library update checks are disabled.");
		}
		return (JSON.parse(result));
	}

	// Verify the arduino config
	public async isConfigReady(): Promise<boolean> {
		const isVerified = await this.arduinoConfig.verify();
		if (!isVerified) {
			this._lastCLIError = "Problem with the Arduino Config file";
			return false;
		}
		await this.syncNetworkConnectionTimeoutSetting();
		return true;
	}

	// #region arduino-cli config related commands
	//
	// Get the current configuration
	public async getArduinoConfig(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getConfigDumpArgs(),
			"CLI: Failed to get arduino configuration information", { caching: CacheState.NO, ttl: 0 }
		);
	}

	// Remove additionnal board URL
	public async removeCLIConfigAdditionalBoardURL(URL: string): Promise<string> {
		// Invalidate caches 
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getBoardsListArguments()));
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getCoreSearchArguments()));
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigRemoveAdditionalBoardURLArgs(URL),
			"CLI: Failed to delete additional Board URL", { caching: CacheState.NO, ttl: 0 }, false, false
		);
	}

	// Add additionnal board URL
	public async addCLIConfigAdditionalBoardURL(URL: string): Promise<string> {
		// Invalidate caches
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getBoardsListArguments()));
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getCoreSearchArguments()));
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigAddAdditionalBoardURLArgs(URL),
			"CLI: Failed to add additional Board URL", { caching: CacheState.NO, ttl: 0 }, false, false
		);
	}

	// Change additionnal board URL
	public async setCLIConfigAdditionalBoardURL(URL: string): Promise<string> {
		// Invalidate caches
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getBoardsListArguments()));
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getCoreSearchArguments()));
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigSetAdditionalBoardURLArgs(URL),
			"CLI: Failed to set additional Board URL", { caching: CacheState.NO, ttl: 0 }, false, false
		);
	}

	// Create and initialize a new arduino configuration file
	public async initArduinoConfiguration(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getConfigInitArgs(),
			"CLI: Failed to create arduino config file", { caching: CacheState.NO, ttl: 0 },
			true, false
		);
	}

	// Set directory used to stage downloaded archives during Boards/Library Manager installations.
	public async setConfigDownloadDirectory(downloadPath: string): Promise<string> {
		// Invalidate cache
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigSetDowloadDirectory(downloadPath),
			"CLI: Failed to set download directory setting", { caching: CacheState.NO, ttl: 0 },
			false, false
		);
	}

	// Set directory used to store Boards/Library Manager index files and Boards Manager platform installations.
	public async setConfigDataDirectory(configPath: string): Promise<string> {
		// Invalidate cache
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigSetDataDirectory(configPath),
			"CLI: Failed to set data directory setting", { caching: CacheState.NO, ttl: 0 },
			false, false
		);
	}

	// Set the equivalent of the Arduino IDE's "sketchbook" directory. Library Manager installations are made to the libraries subdirectory of the user director
	public async setConfigUserDirectory(arduinoDir: string): Promise<string> {
		// Invalidate cache
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigSetUserDirectory(arduinoDir),
			"CLI: Failed to set user directory setting", { caching: CacheState.NO, ttl: 0 },
			false, false
		);
	}

	public async setConfigNetworkConnectionTimeout(timeout: string): Promise<string> {
		// Invalidate cache
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigSetNetworkConnectionTimeout(timeout),
			"CLI: Failed to set network connection timeout setting", { caching: CacheState.NO, ttl: 0 },
			false, false
		);
	}

	public async deleteConfigNetworkConnectionTimeout(): Promise<string> {
		// Invalidate cache
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigDeleteNetworkConnectionTimeout(),
			"CLI: Failed to delete network connection timeout setting", { caching: CacheState.NO, ttl: 0 },
			false, false
		);
	}

	public async syncNetworkConnectionTimeoutSetting(): Promise<void> {
		const extConfig = workspace.getConfiguration('arduinoMakerWorkshop.arduinoCLI');
		const enabled = extConfig.get<boolean>('networkConnectionTimeoutEnabled', false);
		const timeout = (extConfig.get<string>('networkConnectionTimeoutValue', '600s') || '600s').trim() || '600s';

		try {
			if (enabled) {
				await this.setConfigNetworkConnectionTimeout(timeout);
				await this.context.globalState.update(NETWORK_TIMEOUT_OVERRIDE_STATE_KEY, true);
				arduinoExtensionChannel.appendLine(`Arduino CLI network connection timeout override set to ${timeout}`);
				return;
			}

			const overrideApplied = this.context.globalState.get<boolean>(NETWORK_TIMEOUT_OVERRIDE_STATE_KEY, false);
			if (overrideApplied) {
				await this.deleteConfigNetworkConnectionTimeout();
				await this.context.globalState.update(NETWORK_TIMEOUT_OVERRIDE_STATE_KEY, false);
				arduinoExtensionChannel.appendLine("Arduino CLI network connection timeout override removed; using Arduino CLI default.");
			}
		} catch (error: any) {
			const action = enabled ? `set to ${timeout}` : "remove";
			const message = `Failed to ${action} Arduino CLI network connection timeout override.`;
			arduinoExtensionChannel.appendLine(`${message} ${error?.message ?? error ?? ""}`.trim());
			window.showErrorMessage(message);
		}
	}

	// Set the equivalent of the Arduino IDE's "sketchbook" directory. Library Manager installations are made to the libraries subdirectory of the user director
	public async getConfigUserDirectory(): Promise<string> {

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigGetUserDirectory(),
			"CLI: Failed to get user directory setting", { caching: CacheState.NO, ttl: 0 },
			true, false
		);
	}

	// Enable the use of the --git-url and --zip-file flags with arduino-cli lib install
	public async setConfigLibrary(enable: boolean): Promise<string> {
		// Invalidate cache
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getConfigDumpArgs()));

		return this.runArduinoCommand(
			() => this.cliArgs.getConfigSetLibrarySetting(enable),
			"CLI: Failed to set library setting", { caching: CacheState.NO, ttl: 0 },
			false, false
		);
	}
	// #endregion

	// #region arduino-cli outdated related commands
	//
	// Get cores and libraries that can be upgraded
	public async getOutdatedBoardAndLib(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getOutdatedArguments(),
			"CLI: Failed to get outdated Board and Libraries information", { caching: CacheState.NO, ttl: 0 }
		);
	}
	// #endregion

	// #region arduino-cli library related commands
	//

	// Install a library version
	public async runInstallLibraryVersion(library: string): Promise<string> {
		// Invalidate cache for libraries commands 
		this.clearLibraryCache();

		return this.runArduinoCommand(
			() => this.cliArgs.getInstallLibraryVersionArguments(library),
			"CLI: Failed to install library", { caching: CacheState.NO, ttl: 0 }, true, true
		);
	}

	// Uninstall a library version
	public async runUninstallLibrary(version: string): Promise<string> {
		// Invalidate cache for libraries commands 
		this.clearLibraryCache();

		return this.runArduinoCommand(
			() => this.cliArgs.getUninstallLibraryArguments(version),
			"CLI: Failed to remove library", { caching: CacheState.NO, ttl: 0 }, true, true
		);
	}

	// Invalidate cache for libraries 
	public clearLibraryCache() {
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getLibraryInstalledArguments()));
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getLibrarySearchArguments()));
	}

	public clearCache() {
		this.cliCache.clear();
	}

	// Get the list of libraries installed
	public async searchLibraryInstalled(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getLibraryInstalledArguments(),
			"CLI: Failed to get library installed", { caching: CacheState.YES, ttl: LIBRARY_INDEX_TTL }
		);
	}

	// Get board-related examples from platform libraries
	public async searchBoardExamples(): Promise<string> {
		if (!loadArduinoConfiguration()) {
			window.showErrorMessage(`Unable to load Project Configuration`);
			throw new Error("Unable to load Project Configuration");
		}
		const fqbn = this.getBoardFqbnForExamples();
		if (!fqbn) {
			window.showErrorMessage(`Select a board or activate a profile first`);
			throw new Error("Board not selected");
		}
		const result = await this.runArduinoCommand(
			() => this.cliArgs.getBoardExamplesArguments(fqbn),
			"CLI: Failed to get board examples", { caching: CacheState.NO, ttl: LIBRARY_INDEX_TTL }
		);
		return this.filterBoardExamples(result);
	}

	// Get all the libraries avalaible in the Arduino registry
	public async searchLibrary(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getLibrarySearchArguments(),
			"CLI: Failed to get library available", { caching: CacheState.YES, ttl: LIBRARY_INDEX_TTL }
		);
	}
	// #endregion

	// #region arduino-cli boards/Core related commands
	//

	// Installs cores and corresponding tool dependencies.
	public async runInstallCoreVersion(board_id: string): Promise<string> {
		this.clearBoardCache();

		return this.runArduinoCommand(
			() => this.cliArgs.getInstallCoreVersionArguments(board_id),
			"CLI: Failed to install board", { caching: CacheState.NO, ttl: 0 }, true, true
		);
	}

	// Uninstalls cores and corresponding tool dependencies if no longer used.
	public async runUninstallCoreVersion(version: string): Promise<string> {
		this.clearBoardCache();

		return this.runArduinoCommand(
			() => this.cliArgs.getUninstallCoreArguments(version),
			"CLI: Failed to remove board", { caching: CacheState.NO, ttl: 0 }, true, true
		);
	}

	private clearBoardCache(): void {
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getBoardsListArguments()));
		this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getCoreSearchArguments()));
	}

	// Get all the cores avalaible in the Arduino registry
	public async searchCore(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getCoreSearchArguments(),
			"CLI: Failed to get boards available", { caching: CacheState.YES, ttl: BOARD_CACHE_TTL }
		);
	}

	// Updates the index of cores to the latest version.
	public async getCoreUpdate(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getCoreUpdateArguments(),
			"CLI: Failed to get board update information", { caching: CacheState.YES, ttl: BOARD_CACHE_TTL }
		);
	}

	// Get all boards in the Boards Manager
	public async getBoardsListAll(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getBoardsListArguments(),
			"CLI: Failed to get boards list ", { caching: CacheState.YES, ttl: BOARD_CACHE_TTL }
		);
	}

	// Detects and displays a list of boards connected to the current computer
	public async getBoardConnected(): Promise<string> {
		return this.runArduinoCommand(
			() => this.cliArgs.getBoardConnectedArguments(),
			"CLI: Failed to get Boards ", { caching: CacheState.NO, ttl: 0 }
		);
	}
	// #endregion

	/** Fixed queries without UI prompts. CLI initialization can update its indexes/built-in tools. */
	public async discoverForAssistant(kind: 'boards' | 'ports' | 'cores' | 'libraries', signal: AbortSignal): Promise<unknown> {
		if (kind !== 'boards' && kind !== 'ports' && kind !== 'cores' && kind !== 'libraries') {
			throw new AiBridgeError('INVALID_ARGUMENT', 'This discovery operation is not supported.');
		}
		const args = {
			boards: ['board', 'listall', '--json'],
			ports: ['board', 'list', '--json'],
			cores: ['core', 'list', '--json'],
			libraries: ['lib', 'list', '--all', '--json']
		}[kind];
		return this.runAssistantDiscovery(args, signal);
	}

	/** Query the inspected sketch without loading or changing the Home selection. */
	public async queryForAssistant(query: AiDiscoveryQuery, signal: AbortSignal): Promise<unknown> {
		if (this.compileOrUploadRunning) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		if (!query || typeof query !== 'object' || typeof query.sketchPath !== 'string' ||
			!path.isAbsolute(query.sketchPath) || /[\x00-\x1f\x7f]/.test(query.sketchPath)) {
			throw new AiBridgeError('INVALID_ARGUMENT', 'Discovery requires an absolute sketch directory.');
		}
		const requireFqbn = (fqbn: unknown): string => {
			if (typeof fqbn !== 'string' || !fqbn.trim() || fqbn.length > 4096 || /[\x00-\x1f\x7f]/.test(fqbn)) {
				throw new AiBridgeError('INVALID_ARGUMENT', 'Discovery requires a valid board FQBN.');
			}
			return fqbn;
		};
		let args: string[];
		switch (query.kind) {
			case 'boardDetails':
				args = ['board', 'details', '--fqbn', requireFqbn(query.fqbn), '--json'];
				break;
			case 'librarySearch':
				if (typeof query.query !== 'string' || !query.query.trim() || query.query.length > 256 || /[\x00-\x1f\x7f]/.test(query.query)) {
					throw new AiBridgeError('INVALID_ARGUMENT', 'Library search requires a query of 1 to 256 characters without control characters.');
				}
				// Keep available_versions and latest metadata. "--" makes the query data even when it begins with a dash.
				args = ['lib', 'search', '--omit-releases-details', '--json', '--', query.query];
				break;
			case 'platformSearch':
				if (this.packageOperations > 0) { throw new AiBridgeError('BUSY', 'Another Arduino package operation is running in this window.'); }
				return this.runAssistantDiscovery(getIndexedPlatformSearchArguments(query.query), signal, query.sketchPath, PLATFORM_SEARCH_OUTPUT_BYTES);
			case 'examples':
				args = ['lib', 'list', '--all', ...(query.fqbn === undefined ? [] : ['--fqbn', requireFqbn(query.fqbn)]), '--json'];
				break;
			default:
				throw new AiBridgeError('INVALID_ARGUMENT', 'This discovery operation is not supported.');
		}
		return this.runAssistantDiscovery(args, signal, query.sketchPath, 2 * 1024 * 1024);
	}

	private async runAssistantDiscovery(args: string[], signal: AbortSignal, cwd?: string, maxOutputBytes = 512 * 1024): Promise<unknown> {
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before using Arduino CLI.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'The request was canceled.'); }
		if (!this.arduinoCLIPath) { throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is not ready.'); }
		const result = await runProcess(this.arduinoCLIPath, args, { signal, maxOutputBytes, ...(cwd ? { cwd } : {}) });
		if (result.canceled || signal.aborted) { throw new AiBridgeError('CANCELED', 'Discovery was canceled.'); }
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before using Arduino CLI.'); }
		if (result.error || result.exitCode !== 0) {
			const message = redactText(result.error?.message ?? `Arduino discovery exited with code ${result.exitCode}: ${result.stderr}`);
			throw new AiBridgeError(result.error?.code ?? 'CLI_FAILED', message.slice(0, 2048));
		}
		if (result.truncated) { throw new AiBridgeError('OUTPUT_LIMIT', 'Discovery output exceeded the bounded output or line limit. Narrow the search or inspect the result in Arduino Home.'); }
		try {
			const data: unknown = JSON.parse(result.stdout);
			if (result.stderr.trim()) {
				if (!data || typeof data !== 'object' || Array.isArray(data)) { throw new Error('Invalid discovery object'); }
				const object = data as Record<string, unknown>;
				if (object.warnings !== undefined && !Array.isArray(object.warnings)) { throw new Error('Invalid discovery warnings'); }
				// A successful exit can still accompany failed CLI initialization. Keep
				// results explicitly incomplete without exposing raw diagnostic paths.
				return { ...object, warnings: [...((object.warnings as unknown[] | undefined) ?? []), 'Arduino CLI reported diagnostics while preparing discovery.'] };
			}
			return data;
		} catch { throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Arduino CLI discovery did not return valid JSON.'); }
	}

	public async selectBuildProfileForAssistant(target: ProjectInspection, request: SelectBuildProfileRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileSelectionResult> {
		const started = Date.now();
		const { profile } = validateSelectBuildProfile(request.profile);
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before selecting a build profile.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Profile selection was canceled.'); }
		if (this.compileOrUploadRunning || this.packageOperations > 0) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		if (target.resolvedProfile !== profile || !target.profilePath) {
			throw new AiBridgeError('PROFILE_NOT_FOUND', 'Choose an existing named profile in active sketch.yaml. If profiles are disabled, enable them in Arduino Home first.');
		}
		if (!target.canCompile) { throw new AiBridgeError('INVALID_TARGET', 'Resolve the sketch and profile configuration issues before selecting this profile.'); }
		const guard = () => {
			if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Profile selection was canceled.'); }
			if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed before the profile was selected.'); }
			if (workspace.textDocuments.some(document => {
				const relative = path.relative(target.sketchPath, document.uri.fsPath);
				return document.isDirty && document.uri.scheme === 'file' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
			})) { throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Save the sketch and configuration before selecting a profile.'); }
			assertCurrent();
		};
		this.compileOrUploadRunning = true;
		this.assistantProfileMutationRunning = true;
		try {
			guard();
			progress({ message: `Selecting build profile ${profile} in Arduino Home...` });
			const saved = selectBuildProfile(target, profile, guard);
			return { schemaVersion: 1, action: 'select', status: 'success', ...saved, fqbn: target.fqbn,
				durationMs: Date.now() - started, notes: ['The active profile selection is saved. Profile definitions and the YAML default are unchanged; no compilation or upload was performed.'] };
		} catch (error) {
			const issue = error instanceof AiBridgeError ? error : new AiBridgeError('PROFILE_SELECTION_FAILED', error instanceof Error ? error.message : String(error));
			return { schemaVersion: 1, action: 'select', status: issue.code === 'CANCELED' ? 'canceled' : 'failed', profileName: profile,
				profilePath: path.join(target.sketchPath, 'sketch.yaml'), configurationPath: target.configurationPath, changed: false,
				durationMs: Date.now() - started, error: { code: issue.code, message: redactText(issue.message, collectSensitiveValues(target.compileArgs)) },
				notes: ['The requested profile selection was not saved.'] };
		} finally {
			this.assistantProfileMutationRunning = false;
			this.compileOrUploadRunning = false;
		}
	}

	public createBuildProfileForAssistant(target: ProjectInspection, request: CreateBuildProfileRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileMutationResult> {
		return this.runProfileMutationForAssistant('create', target, validateCreateBuildProfile(request.name), signal, progress, assertCurrent);
	}

	public duplicateBuildProfileForAssistant(target: ProjectInspection, request: DuplicateBuildProfileRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileMutationResult> {
		return this.runProfileMutationForAssistant('duplicate', target, validateDuplicateBuildProfile(request.name, request.sourceProfile), signal, progress, assertCurrent);
	}

	private async runProfileMutationForAssistant(action: 'create' | 'duplicate', target: ProjectInspection,
		request: CreateBuildProfileRequest | DuplicateBuildProfileRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ProfileMutationResult> {
		const started = Date.now();
		const sourceProfile = action === 'duplicate' ? (request as DuplicateBuildProfileRequest).sourceProfile : target.resolvedProfile;
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before adding a build profile.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Profile creation was canceled.'); }
		if (this.compileOrUploadRunning || this.packageOperations > 0) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		if (action === 'create') {
			if (!this.arduinoCLIPath) { throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is not ready.'); }
			if (!target.canCompile || !this.isAssistantCompilePlan(target)) { throw new AiBridgeError('INVALID_TARGET', 'Select a valid board or existing profile before creating a build profile.'); }
			if (target.buildProperties.length || target.removeLocalPaths || target.compileArgs.includes('--optimize-for-debug')) {
				throw new AiBridgeError('UNSUPPORTED_PROFILE_BUILD', 'Arduino CLI profile export does not preserve build-property overrides, path mapping or debug optimization. Remove these overrides before creating a profile, or duplicate an existing profile to preserve its configuration.');
			}
		}
		this.compileOrUploadRunning = true;
		this.assistantProfileMutationRunning = true;
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		let interruption: AiBridgeError | undefined;
		let contextTimer: ReturnType<typeof setInterval> | undefined;
		const deadline = setTimeout(() => {
			interruption = new AiBridgeError('PROFILE_TIMEOUT', 'Profile creation exceeded its ten-minute time limit.');
			controller.abort();
		}, 10 * 60 * 1000);
		const sensitiveValues = collectSensitiveValues(target.compileArgs);
		const guard = () => {
			if (interruption) { throw interruption; }
			if (controller.signal.aborted || signal.aborted) { throw new AiBridgeError('CANCELED', 'Profile creation was canceled.'); }
			if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed while preparing the profile.'); }
			if (workspace.textDocuments.some(document => {
				const relative = path.relative(target.sketchPath, document.uri.fsPath);
				return document.isDirty && document.uri.scheme === 'file' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
			})) { throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Save the sketch documents before adding a profile. Other files will not be saved.'); }
			assertCurrent();
		};
		const abortable = <T>(work: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
			const canceled = () => { controller.signal.removeEventListener('abort', canceled); reject(interruption ?? new AiBridgeError('CANCELED', 'Profile creation was canceled.')); };
			controller.signal.addEventListener('abort', canceled, { once: true });
			work.then(value => { controller.signal.removeEventListener('abort', canceled); resolve(value); }, error => { controller.signal.removeEventListener('abort', canceled); reject(error); });
			if (controller.signal.aborted) { canceled(); }
		});
		const boundedLog = (text: string) => new StringDecoder('utf8').write(Buffer.from(redactText(text, sensitiveValues)).subarray(0, 64 * 1024));
		let compilation: ProfileMutationResult['compilation'];
		let compiled = false;
		let committed: ProfileMutationResult | undefined;
		try {
			guard();
			const plan = prepareProfileMutation(target.sketchPath, request.name, action === 'duplicate' ? sourceProfile : undefined);
			if (action === 'duplicate') {
				const saved = commitProfileMutation(plan, { assertCurrent: guard });
				return { schemaVersion: 1, action, status: 'success', ...saved, compiled: false, durationMs: Date.now() - started };
			}
			const args = [...target.compileArgs];
			args.splice(1, 0, '--dump-profile', '--json');
			const title = `Creating build profile ${request.name} - Requested by AI assistant`;
			contextTimer = setInterval(() => {
				try { guard(); } catch (error) {
					interruption ??= error instanceof AiBridgeError ? error : new AiBridgeError('STALE_INPUT', 'Profile inputs changed during compilation.');
					controller.abort();
				}
			}, 100);
			// The export recompiles into this output directory; an earlier upload record
			// must not survive replacement artifacts or the subsequent sketch.yaml edit.
			this.writeAssistantBuildResult(target, false);
			await abortable(Promise.resolve(compileOutputView?.prepare(title)));
			guard();
			compileOutputView?.setStatus('info', 'Compiling to resolve profile dependencies...');
			compileOutputView?.showCommand(this.arduinoCLIPath, args.map(arg => redactText(arg, sensitiveValues)));
			compileOutputView?.appendInfo('Arduino CLI buffers compiler output while exporting the profile. Logs appear when compilation finishes.\n');
			const result = await window.withProgress({ location: ProgressLocation.Notification, title, cancellable: true }, async (_progress, token) => {
				const cancellation = token.onCancellationRequested(abort);
				compileStatusBarItem.text = compileStatusBarExecuting;
				try {
					if (signal.aborted || token.isCancellationRequested) { controller.abort(); }
					guard();
					const before = await snapshotUploadSourceHash(target, controller.signal);
					if (!before) { throw new AiBridgeError('SOURCE_VALIDATION_UNAVAILABLE', 'Sketch sources could not be verified before profile creation. Check linked files and sketch size.'); }
					guard();
					progress({ message: 'Compiling the selected target and exporting its resolved build profile...' });
					guard();
					const execution = await runProcess(this.arduinoCLIPath, args, { cwd: target.sketchPath, signal: controller.signal, sensitiveValues, maxOutputBytes: 8 * 1024 * 1024 });
					const status = execution.canceled ? 'canceled' : execution.error || execution.exitCode !== 0 ? 'failed' : 'success';
					compilation = { status, exitCode: execution.exitCode, stdout: '', stderr: boundedLog(execution.stderr), truncated: execution.truncated, durationMs: execution.durationMs };
					let parsed: ReturnType<typeof parseProfileCompilation> | undefined;
					if (!execution.truncated) {
						try {
							parsed = readProfileCompilationOutput(execution.stdout);
							compilation.stdout = boundedLog(parsed.stdout);
							compilation.stderr = boundedLog([parsed.stderr, execution.stderr].filter(Boolean).join('\n'));
							compilation.truncated ||= Buffer.byteLength(parsed.stdout) > 64 * 1024 || Buffer.byteLength(parsed.stderr) + Buffer.byteLength(execution.stderr) > 64 * 1024;
							compiled = status === 'success' && parsed.success;
							if (!parsed.success) { compilation.status = 'failed'; }
						} catch (error) {
							if (status === 'success') { throw error; }
						}
					}
					compileOutputView?.append(compilation.stdout + compilation.stderr);
					this.arduinoCLIChannel.append(compilation.stdout + compilation.stderr);
					guard();
					if (status !== 'success') { throw new AiBridgeError(execution.error?.code ?? 'CLI_FAILED', execution.error?.message ?? parsed?.error ?? `Arduino CLI exited with code ${execution.exitCode}; no profile was saved.`); }
					if (execution.truncated) { throw new AiBridgeError('PROFILE_OUTPUT_LIMIT', 'Compiler export exceeded the output limit. No profile was saved.'); }
					try { parsed = parseProfileCompilation(execution.stdout, target); }
					catch (error) {
						if (!(error instanceof AiBridgeError) || error.code !== 'PROFILE_INDEX_UNAVAILABLE') { throw error; }
						progress({ message: 'Checking configured package indexes for the compiled platform versions...' });
						const config = await this.runAssistantDiscovery(['config', 'dump', '--json'], controller.signal);
						guard();
						const verifiedIndexes = await findProfilePlatformIndexes(execution.stdout, config, controller.signal);
						guard();
						parsed = parseProfileCompilation(execution.stdout, target, verifiedIndexes);
					}
					if (!parsed?.success || !parsed.profile) { throw new AiBridgeError('PROFILE_EXPORT_FAILED', parsed?.error ?? 'Arduino CLI did not return a successful, complete profile export.'); }
					const after = await snapshotUploadSourceHash(target, controller.signal);
					guard();
					if (before !== after) { throw new AiBridgeError('STALE_INPUT', 'Sketch sources changed during profile compilation. No profile was saved.'); }
					const saved = commitProfileMutation(plan, { generatedProfile: parsed.profile, expectedFqbn: target.fqbn, assertCurrent: guard });
					committed = { schemaVersion: 1 as const, action, status: 'success' as const, ...saved, ...(sourceProfile ? { sourceProfile } : {}),
						compiled: true, compilation, durationMs: Date.now() - started,
						notes: [...saved.notes, ...parsed.notes, 'Compile the new profile before uploading it. Creating this profile changed sketch metadata and does not create an upload-ready build.'] };
					clearTimeout(deadline);
					if (contextTimer) { clearInterval(contextTimer); }
					return committed;
				} finally { cancellation.dispose(); }
			});
			compileOutputView?.setStatus('success', `Build profile ${request.name} created.`);
			return result;
		} catch (error) {
			if (committed) { committed.notes.push('The profile was saved; the completion display could not be refreshed.'); return committed; }
			const issue = interruption ?? (error instanceof AiBridgeError ? error : new AiBridgeError('PROFILE_FAILED', error instanceof Error ? error.message : String(error)));
			const status = issue.code === 'CANCELED' ? 'canceled' : 'failed';
			if (action === 'create') { compileOutputView?.setStatus(status === 'canceled' ? 'canceled' : 'failure', redactText(issue.message, sensitiveValues)); }
			return { schemaVersion: 1, action, status, profileName: request.name, profilePath: path.join(target.sketchPath, 'sketch.yaml'),
				...(sourceProfile ? { sourceProfile } : {}), dependencies: { platforms: [], libraries: [], issues: [] }, compiled,
				...(compilation ? { compilation } : {}), durationMs: Date.now() - started,
				error: { code: issue.code, message: boundedLog(issue.message) }, notes: ['No new profile was saved. Existing profile configuration was preserved.'] };
		} finally {
			clearTimeout(deadline);
			if (contextTimer) { clearInterval(contextTimer); }
			signal.removeEventListener('abort', abort);
			compileStatusBarItem.text = compileStatusBarNotExecuting;
			this.assistantProfileMutationRunning = false;
			this.compileOrUploadRunning = false;
		}
	}

	public startSerialMonitorForAssistant(target: ProjectInspection, request: SerialMonitorStartRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialMonitorResult> {
		return this.runSerialMonitorForAssistant('start', target, validateSerialMonitorStart(request.port, request.baudRate), signal, progress, assertCurrent);
	}

	public stopSerialMonitorForAssistant(target: ProjectInspection, request: SerialMonitorStopRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialMonitorResult> {
		return this.runSerialMonitorForAssistant('stop', target, validateSerialMonitorStop(request.port), signal, progress, assertCurrent);
	}

	private async runSerialMonitorForAssistant(action: 'start' | 'stop', target: ProjectInspection,
		request: SerialMonitorStartRequest | SerialMonitorStopRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialMonitorResult> {
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before controlling Serial Monitor.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Serial Monitor request was canceled.'); }
		if (action === 'start' && !this.arduinoCLIPath) { throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is not ready.'); }
		if (this.compileOrUploadRunning || this.packageOperations > 0) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		assertCurrent();
		this.compileOrUploadRunning = true;
		this.assistantSerialCaptureRunning = true;
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		let deferredRelease = false;
		const release = () => {
			this.assistantSerialCaptureRunning = false;
			this.compileOrUploadRunning = false;
		};
		try {
			return await window.withProgress({ location: ProgressLocation.Notification,
				title: `${action === 'start' ? 'Starting' : 'Stopping'} Serial Monitor on ${request.port} - Requested by AI assistant`, cancellable: true }, async (_progress, token) => {
				const cancellation = token.onCancellationRequested(abort);
				try {
					if (signal.aborted || token.isCancellationRequested) { controller.abort(); }
					const shared = { signal: controller.signal, assertCurrent: () => {
						if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed during Serial Monitor control.'); }
						assertCurrent();
					}, getApi: async () => { await this.serialMonitorReady; return this.serialMonitorAPI; },
						discover: (discoverySignal: AbortSignal) => this.runAssistantDiscovery(['board', 'list', '--json'], discoverySignal),
						progress, sensitiveValues: collectSensitiveValues(target.compileArgs),
						backgroundError: (message: string) => arduinoExtensionChannel.appendLine(message) };
					const control = action === 'start'
						? controlSerialMonitor({ ...shared, action, request: request as SerialMonitorStartRequest })
						: controlSerialMonitor({ ...shared, action, request });
					// The result can return on cancellation while the external API is still
					// opening/stopping a port. Keep every shared lock until late cleanup ends.
					deferredRelease = true;
					const settled = control.settled.then(release, error => {
						arduinoExtensionChannel.appendLine(`Serial Monitor request settlement failed: ${redactText(String(error))}`);
						release();
					});
					const result = await control.result;
					if (!result.pending) { await settled; }
					return result;
				} finally { cancellation.dispose(); }
			});
		} finally {
			signal.removeEventListener('abort', abort);
			if (!deferredRelease) { release(); }
		}
	}

	/** Serial Monitor has no cancellation parameter. A late API reply must never open a new session. */
	private async stopMonitorForSerialOperation(port: string, signal: AbortSignal, guard: () => void, onRequest: () => void): Promise<boolean> {
		const abortable = <T>(operation: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
			const canceled = () => reject(new AiBridgeError('CANCELED', 'Serial Monitor coordination was canceled.'));
			signal.addEventListener('abort', canceled, { once: true });
			operation.then(value => { signal.removeEventListener('abort', canceled); resolve(value); },
				error => { signal.removeEventListener('abort', canceled); reject(error); });
			if (signal.aborted) { signal.removeEventListener('abort', canceled); canceled(); }
		});
		await abortable(this.serialMonitorReady);
		guard();
		if (!this.serialMonitorAPI) { return false; }
		onRequest();
		try { return await abortable(this.serialMonitorAPI.stopMonitoringPort(port)); }
		catch (error) {
			guard();
			throw new AiBridgeError('SERIAL_MONITOR_BUSY', `Could not stop Serial Monitor on the requested port: ${redactText(error instanceof Error ? error.message : String(error))}`);
		}
	}

	/** Acquire one verified local port for a passive handshake or a guarded sequence of named tests. */
	public async firmwareTestsForAssistant(target: ProjectInspection, request: FirmwareTestRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<FirmwareTestResult> {
		const validated = validateFirmwareTestRequest(request);
		const executable = this.arduinoCLIPath;
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before accessing firmware tests.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Firmware test request was canceled.'); }
		if (!executable) { throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is not ready.'); }
		if (this.compileOrUploadRunning || this.packageOperations > 0) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		assertCurrent();
		const sensitiveValues = collectSensitiveValues(target.compileArgs);
		const title = redactText(`${validated.tests.length ? 'Running' : 'Listing'} firmware tests on ${validated.port} at ${validated.baudRate} baud - Requested by AI assistant`, sensitiveValues);
		const onLine = (text: string) => {
			try { this.arduinoCLIChannel.appendLine(redactText(text, sensitiveValues)); }
			catch { /* A closed output channel must not affect the device session. */ }
		};
		this.compileOrUploadRunning = true;
		this.assistantSerialCaptureRunning = true;
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		let preparationError: AiBridgeError | undefined;
		let monitorStopRequested = false;
		let monitorStopped = false;
		const preparationTimer = setTimeout(() => {
			preparationError = new AiBridgeError('SERIAL_PREPARATION_TIMEOUT', 'Serial port discovery or Serial Monitor coordination timed out.');
			controller.abort();
		}, 30000);
		const guard = () => {
			if (preparationError) { throw preparationError; }
			if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed during firmware testing.'); }
			if (controller.signal.aborted) { throw new AiBridgeError('CANCELED', 'Firmware test request was canceled.'); }
			if (executable !== this.arduinoCLIPath) { throw new AiBridgeError('STALE_INPUT', 'Arduino CLI changed during firmware testing.'); }
			assertCurrent();
		};
		try {
			return await window.withProgress({ location: ProgressLocation.Notification, title, cancellable: true }, async (notification, token) => {
				const cancellation = token.onCancellationRequested(abort);
				const report = (value: OperationProgress) => {
					notification.report(value);
					progress(value);
				};
				try {
					if (signal.aborted || token.isCancellationRequested) { abort(); }
					guard();
					report({ message: 'Checking the requested serial port...' });
					const discovered = await this.runAssistantDiscovery(['board', 'list', '--json'], controller.signal);
					guard();
					const port = detectedSerialPort(discovered, validated.port);
					monitorStopped = await this.stopMonitorForSerialOperation(port, controller.signal, guard, () => { monitorStopRequested = true; });
					guard();
					clearTimeout(preparationTimer);
					try { this.arduinoCLIChannel.show(true); } catch { /* Output is optional. */ }
					onLine(title);
					const result = await runFirmwareTests({ executable, request: { ...validated, port }, signal: controller.signal,
						assertCurrent: guard, progress: report, onLine, sensitiveValues });
					if (monitorStopped) { result.notes.push('Serial Monitor was stopped on this port. Use start_serial_monitor or reopen it in VS Code when needed.'); }
					onLine(`Firmware test request ${result.status}. ${result.counts.passed} passed, ${result.counts.failed} failed, ${result.counts.skipped} skipped.`);
					return result;
				} finally { cancellation.dispose(); }
			});
		} catch (error) {
			const issue = preparationError ?? error;
			const message = redactText(issue instanceof Error ? issue.message : String(issue), sensitiveValues);
			const note = monitorStopRequested ? ` Serial Monitor ${monitorStopped ? 'was' : 'may have been'} stopped on this port. Reopen it in VS Code when needed.` : '';
			throw new AiBridgeError(issue instanceof AiBridgeError ? issue.code : 'FIRMWARE_TEST_FAILED', message + note);
		} finally {
			clearTimeout(preparationTimer);
			signal.removeEventListener('abort', abort);
			this.assistantSerialCaptureRunning = false;
			this.compileOrUploadRunning = false;
		}
	}

	/** Publish only the final transcript returned by the operation handler. */
	public publishCaptureResultForAssistant(original: SerialCaptureResult, result: SerialCaptureResult | ResetSerialCaptureResult): void {
		const sessionId = this.assistantCaptureViews.get(original);
		if (!sessionId) { return; }
		this.assistantCaptureViews.delete(original);
		try { aiSerialCaptureView?.complete(sessionId, result); } catch { /* Display failure cannot change a capture result. */ }
	}

	/** Temporarily owns the requested physical serial port; never writes to it. */
	public async captureSerialForAssistant(target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialCaptureResult> {
		return this.runSerialCaptureForAssistant(false, target, request, signal, progress, assertCurrent);
	}

	/** Listen first, then apply one supported ESP32 reset and capture startup text. */
	public async resetAndCaptureSerialForAssistant(target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ResetSerialCaptureResult> {
		return this.runSerialCaptureForAssistant(true, target, request, signal, progress, assertCurrent);
	}

	private runSerialCaptureForAssistant(reset: true, target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<ResetSerialCaptureResult>;
	private runSerialCaptureForAssistant(reset: false, target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialCaptureResult>;
	private async runSerialCaptureForAssistant(reset: boolean, target: ProjectInspection, request: SerialCaptureRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<SerialCaptureResult> {
		const started = Date.now();
		const validated = validateSerialCapture(request.port, request.baudRate, request.durationMs, request.maxOutputBytes, request.until);
		if (reset && !target.fqbn?.startsWith('esp32:esp32:')) {
			throw new AiBridgeError('UNSUPPORTED_RESET_TARGET', 'Select an ESP32 board or profile before requesting reset and capture.');
		}
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before capturing serial output.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Serial capture was canceled.'); }
		if (!this.arduinoCLIPath) { throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is not ready.'); }
		if (this.compileOrUploadRunning || this.packageOperations > 0) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		assertCurrent();
		this.compileOrUploadRunning = true;
		this.assistantSerialCaptureRunning = true;
		const controller = new AbortController();
		const stopController = new AbortController();
		let userStopped = false;
		let captureStarted = false;
		let canceledByRequest = false;
		let sessionId: string | undefined;
		const sensitiveValues = collectSensitiveValues(target.compileArgs);
		const observe = (work: () => void) => { try { work(); } catch { /* Display errors cannot interrupt capture. */ } };
		const captureProgress = (value: OperationProgress) => {
			if (sessionId) { observe(() => aiSerialCaptureView?.progress(sessionId!, redactText(value.message, sensitiveValues))); }
			progress(value);
		};
		const updateCapture = (snapshot: SerialCaptureSnapshot) => {
			if (!sessionId) { return; }
			observe(() => {
				const preview = redactForAssistant(snapshot, sensitiveValues) as SerialCaptureSnapshot;
				const completeLines = (text: string, limit: number) => {
					const bounded = new StringDecoder('utf8').write(Buffer.from(text, 'utf8').subarray(0, limit));
					return bounded.slice(0, bounded.lastIndexOf('\n') + 1);
				};
				const output = validated.until
					? recentCompleteLines(Buffer.from(preview.output, 'utf8'), validated.maxOutputBytes)
					: completeLines(preview.output, validated.maxOutputBytes);
				const diagnostic = completeLines(preview.stderr, 8 * 1024);
				preview.truncated ||= output !== preview.output;
				preview.stderrTruncated ||= diagnostic !== preview.stderr;
				preview.output = output;
				preview.stderr = diagnostic;
				preview.returnedBytes = Buffer.byteLength(preview.output);
				aiSerialCaptureView?.update(sessionId!, preview);
			});
		};
		const rememberResult = (result: SerialCaptureResult): SerialCaptureResult => {
			if (sessionId) { this.assistantCaptureViews.set(result, sessionId); }
			return result;
		};
		const abort = () => { canceledByRequest = true; controller.abort(); };
		signal.addEventListener('abort', abort, { once: true });
		let preparationError: AiBridgeError | undefined;
		let monitorStopped = false;
		let monitorStopRequested = false;
		const preparationTimer = setTimeout(() => {
			preparationError = new AiBridgeError('SERIAL_PREPARATION_TIMEOUT', 'Serial port discovery or Serial Monitor coordination timed out.');
			controller.abort();
		}, 30000);
		const guard = () => {
			if (preparationError) { throw preparationError; }
			if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed during serial capture.'); }
			if (controller.signal.aborted) { throw new AiBridgeError('CANCELED', 'Serial capture was canceled.'); }
			assertCurrent();
		};
		try {
			observe(() => {
				sessionId = aiSerialCaptureView?.begin({ sketchName: target.sketchName, request: validated, reset, onStop: () => {
					userStopped = true;
					stopController.abort();
					if (!captureStarted) { controller.abort(); }
				} });
			});
			if (!reset) { observe(updateStateCompileUpload); }
			const captured = await window.withProgress({ location: ProgressLocation.Notification,
				title: `${reset ? 'Resetting and capturing' : 'Capturing'} ${validated.port} at ${validated.baudRate} baud - Requested by AI assistant`, cancellable: true }, async (_progress, token) => {
				const cancellation = token.onCancellationRequested(abort);
				try {
					if (signal.aborted || token.isCancellationRequested) { abort(); }
					guard();
					captureProgress({ message: 'Checking the requested serial port...' });
					const discovered = await this.runAssistantDiscovery(['board', 'list', '--json'], controller.signal);
					guard();
					const ports = (discovered as { detected_ports?: { port?: { address?: string; protocol?: string } }[] })?.detected_ports;
					if (!Array.isArray(ports)) { throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Port discovery did not return a serial port list.'); }
					const samePort = (address: unknown) => typeof address === 'string' &&
						(/^COM\d+$/i.test(validated.port) ? address.toUpperCase() === validated.port.toUpperCase() : address === validated.port);
					const detectedPort = ports.find(entry => entry?.port?.protocol === 'serial' && samePort(entry.port.address))?.port?.address;
					if (!detectedPort) {
						throw new AiBridgeError('SERIAL_PORT_NOT_FOUND', 'The requested serial port is not connected. List ports again and choose a physical serial port.');
					}
					const resetIdentity = reset ? identifyResetPort(discovered, detectedPort) : undefined;
					let monitorExecutable: string | undefined;
					if (reset) {
						const config = await this.runAssistantDiscovery(['config', 'dump', '--json'], controller.signal) as { config?: { directories?: { data?: unknown } }; directories?: { data?: unknown } };
						guard();
						const dataDir = config?.config?.directories?.data ?? config?.directories?.data;
						if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || /[\x00-\x1f\x7f]/.test(dataDir)) {
							throw new AiBridgeError('INVALID_CLI_CONFIG', 'Arduino CLI did not report a valid data directory for reset and capture.');
						}
						monitorExecutable = await findSerialMonitorExecutable(dataDir, controller.signal);
						guard();
					}
					monitorStopped = await this.stopMonitorForSerialOperation(detectedPort, controller.signal, guard, () => { monitorStopRequested = true; });
					guard();
					if (resetIdentity) {
						const currentPorts = await this.runAssistantDiscovery(['board', 'list', '--json'], controller.signal);
						guard();
						if (!findResetReconnectPort(currentPorts, resetIdentity)) {
							throw new AiBridgeError('SERIAL_PORT_NOT_FOUND', 'The requested reset port disconnected during preparation. List ports again before resetting.');
						}
					}
					clearTimeout(preparationTimer);
					const captureOptions = { signal: controller.signal, stopSignal: stopController.signal, assertCurrent: guard,
						progress: captureProgress, onUpdate: updateCapture, sensitiveValues };
					captureStarted = true;
					let result: SerialCaptureResult;
					if (reset) {
						if (!resetIdentity || !monitorExecutable) {
							throw new AiBridgeError('SERIAL_MONITOR_UNAVAILABLE', 'Reset and capture could not resolve its supported port and monitor helper.');
						}
						result = await resetAndCaptureSerial({ ...captureOptions, monitorExecutable, request: { ...validated, port: detectedPort },
							reconnectPort: async reconnectSignal => {
								guard();
								const ports = await this.runAssistantDiscovery(['board', 'list', '--json'], reconnectSignal);
								guard();
								return findResetReconnectPort(ports, resetIdentity);
							} });
					} else {
						result = await captureSerialOutput({ ...captureOptions, executable: this.arduinoCLIPath, request: validated });
					}
					if (monitorStopped) { result.notes.push('Serial Monitor was stopped on this port for capture. Use start_serial_monitor or reopen it in VS Code when needed.'); }
					return result;
				} finally { cancellation.dispose(); }
			});
			return rememberResult(captured);
		} catch (error) {
			let issue = preparationError ?? error;
			// Stop during preparation finishes this request without starting capture or reset.
			if (userStopped && !captureStarted && !canceledByRequest && !signal.aborted && workspace.isTrusted && !preparationError
				&& issue instanceof AiBridgeError && issue.code === 'CANCELED') {
				try { assertCurrent(); } catch (changed) { issue = changed; }
				if (issue instanceof AiBridgeError && issue.code === 'CANCELED' && !signal.aborted) {
					const result: SerialCaptureResult = { schemaVersion: 1, request: validated, status: 'success', stopReason: 'user_stop',
						output: '', stderr: '', receivedBytes: 0, returnedBytes: 0, truncated: false, stderrTruncated: false,
						startedAt: new Date(started).toISOString(), completedAt: new Date().toISOString(), durationMs: Date.now() - started,
						exitCode: null, signal: null, notes: ['Capture was stopped by the user during preparation; no capture or reset was started.'] };
					if (monitorStopRequested) { result.notes.push('Serial Monitor may have been stopped on this port; reopen it when needed.'); }
					if (reset) {
						Object.assign(result, { reset: { method: 'esp32-rts', status: 'not_attempted', startedAt: null, completedAt: null },
							connection: { readyAt: null, initialPort: validated.port, finalPort: validated.port, reconnectCount: 0 }, startupOutputMayBeIncomplete: true });
					}
					return rememberResult(result);
				}
			}
			if (monitorStopped && issue instanceof Error) { issue.message += ' Serial Monitor was stopped on this port; use start_serial_monitor or reopen it in VS Code when needed.'; }
			else if (monitorStopRequested && issue instanceof Error) { issue.message += ' Serial Monitor may have been stopped on this port; use start_serial_monitor or reopen it in VS Code when needed.'; }
			if (sessionId) { observe(() => aiSerialCaptureView?.fail(sessionId!, {
				code: issue instanceof AiBridgeError ? issue.code : 'SERIAL_CAPTURE_FAILED',
				message: redactText(issue instanceof Error ? issue.message : String(issue), sensitiveValues) })); }
			throw issue;
		} finally {
			if (sessionId) { observe(() => aiSerialCaptureView?.detachStop(sessionId!)); }
			clearTimeout(preparationTimer);
			signal.removeEventListener('abort', abort);
			this.assistantSerialCaptureRunning = false;
			this.compileOrUploadRunning = false;
			if (!reset) { observe(updateStateCompileUpload); }
		}
	}

	/** Upload only the verified current assistant build to an explicit local serial port. */
	public async uploadForAssistant(target: ProjectInspection, request: UploadRequest, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void): Promise<UploadResult> {
		const validated = validateUploadRequest(request.port);
		const startedAt = Date.now();
		const executable = this.arduinoCLIPath;
		const cliVersion = this.cliStatus.VersionString || null;
		const sensitiveValues = collectSensitiveValues(target.compileArgs);
		const result: UploadResult = {
			schemaVersion: 1, operationId: randomUUID(), status: 'invalid',
			target: { sketchPath: target.sketchPath, ...(target.resolvedProfile ? { profile: target.resolvedProfile } : {}),
				fqbn: target.fqbn ?? '', port: validated.port, protocol: 'serial', buildPath: target.buildPath },
			build: null, exitCode: null, stdout: '', stderr: '', truncated: false, durationMs: 0, cliVersion,
			notes: ['Upload results identify the submitted build; they do not prove which firmware is currently running on the device.']
		};
		const fail = (status: UploadResult['status'], code: string, message: string): UploadResult => ({
			...result, status, durationMs: Date.now() - startedAt, error: { code, message: redactText(message, sensitiveValues) }
		});
		if (!workspace.isTrusted) { return fail('invalid', 'WORKSPACE_UNTRUSTED', 'Trust this workspace before uploading.'); }
		if (signal.aborted) { return fail('canceled', 'CANCELED', 'Upload was canceled.'); }
		if (!executable) { return fail('invalid', 'CLI_NOT_READY', 'Arduino CLI is not ready.'); }
		if (!target.canCompile || !this.isAssistantCompilePlan(target)) { return fail('invalid', 'INVALID_TARGET', 'Request fresh project context and compile the requested target before uploading.'); }
		if (target.programmer || (target.protocol && target.protocol !== 'serial')) {
			return fail('invalid', 'UNSUPPORTED_UPLOAD_TARGET', 'Assistant uploads support ordinary local serial uploads only. Programmer and network uploads are not supported.');
		}
		if (this.compileOrUploadRunning || this.packageOperations > 0) { return fail('busy', 'BUSY', 'Another Arduino operation is running in this window.'); }
		this.compileOrUploadRunning = true;
		this.assistantUploadRunning = true;
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		let stoppedError: AiBridgeError | undefined;
		let monitorStopRequested = false;
		let monitorStopped = false;
		let uploadStarted = false;
		let uploaderSucceeded = false;
		let contextTimer: ReturnType<typeof setInterval> | undefined;
		const stop = (error: AiBridgeError) => { stoppedError ??= error; controller.abort(); };
		const preparationTimer = setTimeout(() => stop(new AiBridgeError('UPLOAD_PREPARATION_TIMEOUT', 'Build validation, port discovery or Serial Monitor coordination timed out.')), 30000);
		const deadline = setTimeout(() => stop(new AiBridgeError('UPLOAD_TIMEOUT', 'Upload exceeded its ten-minute time limit.')), 600000);
		const guard = () => {
			if (stoppedError) { throw stoppedError; }
			if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed during upload.'); }
			if (controller.signal.aborted) { throw new AiBridgeError('CANCELED', 'Upload was canceled.'); }
			if (executable !== this.arduinoCLIPath || cliVersion !== (this.cliStatus.VersionString || null)) {
				throw new AiBridgeError('STALE_INPUT', 'The Arduino CLI changed during upload.');
			}
			if (workspace.textDocuments.some(document => {
				const relative = path.relative(target.sketchPath, document.uri.fsPath);
				return document.isDirty && document.uri.scheme === 'file' && relative !== '..'
					&& !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
			})) { throw new AiBridgeError('UNSAVED_DOCUMENTS', 'Save the sketch documents and compile again before uploading.'); }
			assertCurrent();
		};
		const abortable = <T>(operation: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
			const canceled = () => reject(stoppedError ?? new AiBridgeError('CANCELED', 'Upload was canceled.'));
			controller.signal.addEventListener('abort', canceled, { once: true });
			operation.then(value => { controller.signal.removeEventListener('abort', canceled); resolve(value); },
				error => { controller.signal.removeEventListener('abort', canceled); reject(error); });
			if (controller.signal.aborted) { controller.signal.removeEventListener('abort', canceled); canceled(); }
		});
		const title = redactText(`Uploading ${target.sketchName}${target.resolvedProfile ? ` (${target.resolvedProfile})` : ''} on ${validated.port} - Requested by AI assistant`, sensitiveValues);
		try {
			guard();
			contextTimer = setInterval(() => {
				try { guard(); } catch (error) {
					stop(error instanceof AiBridgeError ? error : new AiBridgeError('CONTEXT_CHANGED', 'The upload context changed.'));
				}
			}, 250);
			await window.withProgress({ location: ProgressLocation.Notification, title, cancellable: true }, async (_progress, token) => {
				const cancellation = token.onCancellationRequested(abort);
				try {
					if (signal.aborted || token.isCancellationRequested) { controller.abort(); }
					guard();
					progress({ message: 'Verifying the current build and firmware files...' });
					const build = await requireMatchingUploadBuild(target, { executable, cliVersion }, controller.signal);
					guard();
					result.build = { id: build.buildId, compiledAt: build.compiledAt,
						artifacts: build.record.artifacts.map(file => ({ name: file.name, size: file.sizeBytes, sha256: file.sha256 })) };
					progress({ message: 'Checking the requested upload port...' });
					const discovered = await this.runAssistantDiscovery(['board', 'list', '--json'], controller.signal);
					guard();
					const ports = (discovered as { detected_ports?: { port?: { address?: string; protocol?: string } }[] })?.detected_ports;
					if (!Array.isArray(ports)) { throw new AiBridgeError('INVALID_CLI_OUTPUT', 'Port discovery did not return a serial port list.'); }
					const detectedPort = ports.find(entry => entry?.port?.protocol === 'serial' && typeof entry.port.address === 'string' &&
						(/^COM\d+$/i.test(validated.port) ? entry.port.address.toUpperCase() === validated.port.toUpperCase() : entry.port.address === validated.port))?.port?.address;
					if (!detectedPort) { throw new AiBridgeError('SERIAL_PORT_NOT_FOUND', 'The requested serial port is not connected. List ports again before uploading.'); }
					result.target.port = detectedPort;
					await abortable(this.serialMonitorReady);
					guard();
					if (this.serialMonitorAPI) {
						monitorStopRequested = true;
						try { monitorStopped = await abortable(this.serialMonitorAPI.stopMonitoringPort(detectedPort)); }
						catch (error) {
							guard();
							throw new AiBridgeError('SERIAL_MONITOR_BUSY', `Could not stop Serial Monitor on the requested port: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
					await abortable(compileOutputView?.prepare(title, false) ?? Promise.resolve());
					guard();
					// Recheck after asynchronous port/UI preparation, before invoking the uploader.
					const verified = await requireMatchingUploadBuild(target, { executable, cliVersion }, controller.signal);
					if (verified.markerHash !== build.markerHash || verified.buildId !== build.buildId) {
						throw new AiBridgeError('STALE_BUILD', 'The build changed while preparing the upload. Compile again before uploading.');
					}
					guard();
					clearTimeout(preparationTimer);
					const args = ['upload', ...(target.resolvedProfile ? ['--profile', target.resolvedProfile] : ['--fqbn', target.fqbn!]),
						'--port', detectedPort, '--protocol', 'serial', '--input-dir', target.buildPath, '--no-color', target.sketchPath];
					compileOutputView?.showCommand(executable, args.map(arg => redactText(arg, sensitiveValues)));
					compileOutputView?.setStatus('info', 'Uploading the verified build...');
					uploadStatusBarItem.text = uploadStatusBarExecuting;
					progress({ message: `Uploading the verified build on ${detectedPort}...` });
					let lastProgress = 0;
					const append = (text: string) => {
						this.arduinoCLIChannel.append(text);
						compileOutputView?.append(text);
						if (Date.now() - lastProgress >= 250) {
							lastProgress = Date.now();
							progress({ message: text.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 240) });
						}
					};
					guard();
					uploadStarted = true;
					const processResult = await runProcess(executable, args, { cwd: target.sketchPath, signal: controller.signal,
						sensitiveValues, maxOutputBytes: 64 * 1024, onStdout: append, onStderr: append });
					Object.assign(result, { exitCode: processResult.exitCode, stdout: processResult.stdout, stderr: processResult.stderr, truncated: processResult.truncated });
					uploaderSucceeded = processResult.exitCode === 0 && !processResult.error && !processResult.canceled;
					guard();
					if (processResult.canceled) { throw new AiBridgeError('CANCELED', 'Upload was canceled.'); }
					if (processResult.error || processResult.exitCode !== 0) {
						throw new AiBridgeError(processResult.error?.code ?? 'CLI_FAILED', processResult.error?.message ?? `Arduino CLI exited with code ${processResult.exitCode}. See stderr and Arduino CLI Output.`);
					}
					const after = await requireMatchingUploadBuild(target, { executable, cliVersion }, controller.signal);
					if (after.markerHash !== build.markerHash || after.buildId !== build.buildId) {
						throw new AiBridgeError('STALE_BUILD', 'The build changed during upload. Its result cannot be matched to the submitted build.');
					}
					guard();
					result.status = 'success';
					compileOutputView?.setStatus('success', 'Assistant upload completed successfully.');
					progress({ message: 'Assistant upload completed successfully.' });
				} finally { cancellation.dispose(); }
			});
		} catch (error) {
			const issue = stoppedError ?? error;
			const code = issue instanceof AiBridgeError ? issue.code : 'UPLOAD_FAILED';
			result.status = code === 'CANCELED' ? 'canceled' : 'failed';
			result.error = { code, message: redactText(issue instanceof Error ? issue.message : String(issue), sensitiveValues) };
			if (uploaderSucceeded) {
				result.error.message = `Arduino CLI completed the upload successfully, but the bridge could not confirm the submitted build afterward. ${result.error.message}`;
			}
			if (uploadStarted) { result.notes.push('Firmware may have been partially or fully written. The upload was not retried; inspect the board before requesting another upload.'); }
			compileOutputView?.setStatus(result.status === 'canceled' ? 'canceled' : 'failure', result.error.message);
		} finally {
			clearTimeout(preparationTimer);
			clearTimeout(deadline);
			if (contextTimer) { clearInterval(contextTimer); }
			signal.removeEventListener('abort', abort);
			if (monitorStopped) { result.notes.push('Serial Monitor was stopped on this port and remains stopped. Use start_serial_monitor or reopen it in VS Code when needed.'); }
			else if (monitorStopRequested && result.status !== 'success') { result.notes.push('Serial Monitor may have been stopped on this port. Use start_serial_monitor or reopen it in VS Code when needed.'); }
			uploadStatusBarItem.text = uploadStatusBarNotExecuting;
			this.assistantUploadRunning = false;
			this.compileOrUploadRunning = false;
			result.durationMs = Date.now() - startedAt;
			// Do not invoke the legacy state renderer: it can persist a different profile selection.
		}
		return result;
	}

	public async installLibraryForAssistant(target: ProjectInspection, library: string, version: string, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void, onInventory: (value: unknown, outdated?: unknown) => void): Promise<LibraryInstallationResult> {
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before installing libraries.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Library installation was canceled.'); }
		if (!this.arduinoCLIPath) { throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is not ready.'); }
		if (this.compileOrUploadRunning || this.packageOperations > 0) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		assertCurrent();
		this.compileOrUploadRunning = true;
		this.assistantPackageInstallRunning = true;
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		let mutated = false;
		let inventory: unknown;
		const sensitiveValues = collectSensitiveValues(target.compileArgs);
		const title = redactText(`Installing ${library} ${version} in shared Arduino libraries - Requested by AI assistant`, sensitiveValues);
		const guard = () => {
			if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed during library installation.'); }
			if (controller.signal.aborted) { throw new AiBridgeError('CANCELED', 'Library installation was canceled.'); }
			assertCurrent();
		};
		try {
			return await window.withProgress({ location: ProgressLocation.Notification, title, cancellable: true }, async (_progress, token) => {
				const cancellation = token.onCancellationRequested(abort);
				try {
					if (signal.aborted || token.isCancellationRequested) { controller.abort(); }
					const result = await installLibraryForTarget({
						target, library, version, signal: controller.signal, progress, assertCurrent: guard,
						query: async (args, querySignal) => {
							const value = await this.runAssistantDiscovery(args, querySignal, target.sketchPath, 2 * 1024 * 1024);
							if (args[0] === 'lib' && args[1] === 'list') { inventory = value; }
							return value;
						},
						onMutationStarted: () => {
							guard();
							// User-library changes affect ordinary builds, including partial installs.
							if (!target.resolvedProfile) { this.writeAssistantBuildResult(target, false); }
							mutated = true;
							inventory = undefined;
							this.clearLibraryCache();
							onInventory(undefined);
						},
						run: (args, runSignal) => this.runAssistantPackageInstall(args, target, runSignal, progress, guard,
							title, 'Installing shared Arduino libraries...'),
					});
					if (result.installedVersions !== null && inventory !== undefined) {
						let outdated: unknown;
						if (mutated) {
							try {
								guard();
								outdated = await this.runAssistantDiscovery(['outdated', '--json'], controller.signal, target.sketchPath);
								guard();
							} catch {
								outdated = undefined;
								result.notes.push('The Library Manager update summary could not be refreshed.');
							}
						}
						// Library Manager uses the normal library list, excluding board-bundled libraries.
						const full = inventory as { installed_libraries: { library: { location: string } }[] };
						onInventory({ ...full, installed_libraries: full.installed_libraries.filter(entry => !['platform', 'ref-platform'].includes(entry.library.location)) }, outdated);
					}
					if (mutated) {
						const message = result.status === 'success' ? 'Shared Arduino library installation completed.'
							: 'Library installation did not complete. Shared libraries may have changed; inspect dependencies before retrying.';
						compileOutputView?.setStatus(result.status === 'success' ? 'success' : result.status === 'canceled' ? 'canceled' : 'failure', message);
						compileOutputView?.appendInfo(`${message}\n`);
					}
					return result;
				} finally { cancellation.dispose(); }
			});
		} finally {
			try { if (mutated) { this.clearLibraryCache(); } }
			finally {
				signal.removeEventListener('abort', abort);
				this.assistantPackageInstallRunning = false;
				this.compileOrUploadRunning = false;
			}
		}
	}

	public async installPlatformForAssistant(target: ProjectInspection, platform: string, version: string, signal: AbortSignal,
		progress: (value: OperationProgress) => void, assertCurrent: () => void, onInventory: (inventory?: AssistantPlatformInventory) => void): Promise<PlatformInstallationResult> {
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before installing board platforms.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Board platform installation was canceled.'); }
		if (!this.arduinoCLIPath) { throw new AiBridgeError('CLI_NOT_READY', 'Arduino CLI is not ready.'); }
		if (this.compileOrUploadRunning || this.packageOperations > 0) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		validatePlatformInstall(platform, version);
		assertCurrent();
		this.compileOrUploadRunning = true;
		this.assistantPackageInstallRunning = true;
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		const title = `Installing ${platform} ${version} in shared Arduino platforms - Requested by AI assistant`;
		let mutated = false;
		const guard = () => {
			if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed during board platform installation.'); }
			if (controller.signal.aborted) { throw new AiBridgeError('CANCELED', 'Board platform installation was canceled.'); }
			assertCurrent();
		};
		const clearCaches = () => {
			this.clearBoardCache();
			// Platform packages can add or replace bundled libraries.
			this.cliCache.delete(this.cliCache.getCacheKeyFromArguments(this.cliArgs.getLibraryInstalledArguments()));
		};
		try {
			return await window.withProgress({ location: ProgressLocation.Notification, title, cancellable: true }, async (_progress, token) => {
				const cancellation = token.onCancellationRequested(abort);
				try {
					if (signal.aborted || token.isCancellationRequested) { controller.abort(); }
					const result = await installPlatformForTarget({
						target, platform, version, signal: controller.signal, progress, assertCurrent: guard,
						query: (args, querySignal) => this.runAssistantDiscovery(args, querySignal, target.sketchPath, PLATFORM_SEARCH_OUTPUT_BYTES),
						onMutationStarted: () => {
							guard();
							if (!target.resolvedProfile && fs.existsSync(path.join(target.buildPath, COMPILE_RESULT_FILE))) {
								this.writeAssistantBuildResult(target, false);
							}
							mutated = true;
							clearCaches();
							onInventory();
						},
						run: (platformId, release, runSignal) => this.runAssistantPackageInstall(
							this.cliArgs.getInstallCoreVersionArguments(`${platformId}@${release}`), target, runSignal, progress, guard,
							title, 'Installing the shared Arduino board platform...'),
					});
					if (mutated) {
						if (result.status !== 'canceled' && !controller.signal.aborted) {
							const inventory = await this.refreshAssistantPlatformInventory(target, controller.signal, guard);
							if (!controller.signal.aborted && workspace.isTrusted && Object.keys(inventory).length) { onInventory(inventory); }
							if (!inventory.platforms || !inventory.boards || !inventory.outdated) {
								result.notes.push('Some Board Manager data could not be refreshed. Reopen Arduino Home to reload it.');
							}
						}
						const message = result.status === 'success' ? 'Shared Arduino board platform installation completed.'
							: 'Board platform installation did not complete. Inspect installed platforms before retrying.';
						compileOutputView?.setStatus(result.status === 'success' ? 'success' : result.status === 'canceled' ? 'canceled' : 'failure', message);
						compileOutputView?.appendInfo(`${message}\n`);
					}
					return result;
				} finally { cancellation.dispose(); }
			});
		} finally {
			try { if (mutated) { clearCaches(); } }
			finally {
				signal.removeEventListener('abort', abort);
				this.assistantPackageInstallRunning = false;
				this.compileOrUploadRunning = false;
			}
		}
	}

	private async refreshAssistantPlatformInventory(target: ProjectInspection, signal: AbortSignal, guard: () => void): Promise<AssistantPlatformInventory> {
		const inventory: AssistantPlatformInventory = {};
		const queries: [keyof AssistantPlatformInventory, string[]][] = [
			['platforms', this.cliArgs.getCoreSearchArguments()],
			['boards', this.cliArgs.getBoardsListArguments()],
			['outdated', this.cliArgs.getOutdatedArguments()],
		];
		for (const [kind, args] of queries) {
			try {
				guard();
				const value = await this.runAssistantDiscovery(args, signal, target.sketchPath, MANAGER_JSON_OUTPUT_BYTES);
				guard();
				inventory[kind] = value;
			} catch { /* Keep successful refreshes when a separate inventory query fails. */ }
		}
		return inventory;
	}

	private async runAssistantPackageInstall(args: string[], target: ProjectInspection, signal: AbortSignal,
		progress: (value: OperationProgress) => void, guard: () => void, title: string, status: string): Promise<ProcessResult> {
		await compileOutputView?.prepare(title);
		guard();
		compileOutputView?.setStatus('info', status);
		compileOutputView?.showCommand(this.arduinoCLIPath, args);
		let lastProgress = 0;
		const append = (text: string) => {
			this.arduinoCLIChannel.append(text);
			compileOutputView?.append(text);
			if (Date.now() - lastProgress >= 250) {
				lastProgress = Date.now();
				progress({ message: text.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 240) });
			}
		};
		return runProcess(this.arduinoCLIPath, args, { cwd: target.sketchPath, signal,
			sensitiveValues: collectSensitiveValues(target.compileArgs), maxOutputBytes: 64 * 1024, onStdout: append, onStderr: append });
	}

	public async decodeBacktraceForAssistant(target: ProjectInspection, log: string, signal: AbortSignal, progress: (value: OperationProgress) => void): Promise<BacktraceDecodeResult> {
		if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Trust this workspace before decoding.'); }
		if (signal.aborted) { throw new AiBridgeError('CANCELED', 'Decoding was canceled.'); }
		if (!target.canCompile || !this.isAssistantCompilePlan(target)) { throw new AiBridgeError('INVALID_TARGET', 'Request fresh project context before decoding.'); }
		if (this.compileOrUploadRunning) { throw new AiBridgeError('BUSY', 'Another Arduino operation is running in this window.'); }
		this.compileOrUploadRunning = true;
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		try {
			return await window.withProgress({ location: ProgressLocation.Notification, title: 'Decoding ESP32 crash log - Requested by AI assistant', cancellable: true }, async (_progress, token) => {
				const cancellation = token.onCancellationRequested(abort);
				try {
					if (signal.aborted || token.isCancellationRequested) { controller.abort(); }
					const config = await this.runAssistantDiscovery(['config', 'dump', '--json'], controller.signal, target.sketchPath) as { config?: { directories?: { data?: unknown } }; directories?: { data?: unknown } };
					const dataDir = config?.config?.directories?.data ?? config?.directories?.data;
					if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || /[\x00-\x1f\x7f]/.test(dataDir)) {
						throw new AiBridgeError('INVALID_CLI_CONFIG', 'Arduino CLI did not report a valid data directory for the ESP32 decoder.');
					}
					if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed before decoding.'); }
					progress({ message: 'Decoding with the matching ELF and installed ESP32 tools...' });
					const result = await decodeEsp32Backtrace({ target, log, dataDir, signal: controller.signal, sensitiveValues: collectSensitiveValues(target.compileArgs) });
					if (controller.signal.aborted) { throw new AiBridgeError('CANCELED', 'Decoding was canceled.'); }
					if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed during decoding.'); }
					progress({ message: `ESP32 decoding completed: ${result.frames.length} frames reported.` });
					return result;
				} finally { cancellation.dispose(); }
			});
		} finally {
			signal.removeEventListener('abort', abort);
			this.compileOrUploadRunning = false;
		}
	}

	/** Resolve the selected profile's actual toolchain without touching the sketch's build output. */
	private async prepareMappedCompile(args: string[], profile: string, sketchPath: string, buildPath: string,
		localLibraries: string[], signal: AbortSignal): Promise<string[]> {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'amw-path-map-'));
		try {
			compileOutputView?.setStatus('info', 'Resolving source paths for this profile...');
			const properties = await this.runAssistantDiscovery([
				'compile', '--profile', profile, '--show-properties=unexpanded', '--json', '--no-color', '--build-path', scratch,
				...(args.includes('--optimize-for-debug') ? ['--optimize-for-debug'] : []), sketchPath,
			], signal, sketchPath, 2 * 1024 * 1024);
			return mapFirmwarePaths(args, {
				properties, sketchPath, buildPath, localLibraries, userDirectory: this.arduinoConfig.userDirectory(),
			});
		} finally {
			try { fs.rmdirSync(scratch); } catch { /* Only remove the empty directory created for this query. */ }
		}
	}

	/** The bridge passes an inspected plan, never client-provided executable/argv. */
	public async compileForAssistant(target: ProjectInspection, signal: AbortSignal, progress: (value: OperationProgress) => void,
		checkCurrent: () => string | undefined, compileLogs: CompileLogStore): Promise<AiOperationResult> {
		const operationId = randomUUID();
		const startedAt = Date.now();
		const cliVersion = this.cliStatus.VersionString || null;
		const empty = (status: AiOperationResult['status'], code: string, message: string): AiOperationResult => ({
			schemaVersion: 1, operationId, status, target, exitCode: null, stdout: '', stderr: '', truncated: false,
			...unavailableCompileOutput(message), artifacts: unavailableCompileArtifacts(message),
			durationMs: Date.now() - startedAt, cliVersion, error: { code, message }
		});
		if (!workspace.isTrusted) { return empty('invalid', 'WORKSPACE_UNTRUSTED', 'Trust this workspace before compiling.'); }
		if (signal.aborted) { return empty('canceled', 'CANCELED', 'Compilation was canceled before it started.'); }
		if (!this.arduinoCLIPath) { return empty('invalid', 'CLI_NOT_READY', 'Arduino CLI is not ready.'); }
		if (!target.canCompile || !this.isAssistantCompilePlan(target)) { return empty('invalid', 'INVALID_TARGET', 'The inspected compile plan is invalid. Request fresh project context.'); }
		if (this.compileOrUploadRunning) { return empty('busy', 'BUSY', 'Another Arduino operation is running in this window.'); }
		const unsavedInput = findUnsavedCompileInput(target, workspace.textDocuments);
		if (unsavedInput) {
			const file = redactText(unsavedInput, collectSensitiveValues(target.compileArgs));
			return empty('invalid', 'UNSAVED_DOCUMENTS', `Save ${file} in VS Code before compiling.`);
		}

		// Verbosity comes from the same VS Code setting as manual compilation.
		// Apply it to a copy after validating the plan; it does not change build inputs.
		target = { ...target, compileArgs: [...target.compileArgs] };
		if (this.cliArgs.getVerboseOption()) { target.compileArgs.splice(1, 0, '-v'); }

		this.compileOrUploadRunning = true;
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener('abort', abort, { once: true });
		const sensitiveValues = collectSensitiveValues(target.compileArgs);
		const title = redactText(`Compiling ${target.sketchName}${target.resolvedProfile ? ` (profile ${target.resolvedProfile})` : ` (${target.fqbn})`} - Requested by AI assistant`, sensitiveValues);
		const output = new CompileOutputCollector(target.sketchPath);
		let compileLog: AiOperationResult['compileLog'];
		let artifactSnapshot: CompileArtifactSnapshot | undefined;
		let uploadSourceHash: string | undefined;
		let processResult: Awaited<ReturnType<typeof runProcess>> | undefined;
		try {
			this.writeAssistantBuildResult(target, false);
			await compileOutputView?.prepare(title);
			compileOutputView?.setStatus('info', 'Preparing assistant compilation...');
			progress({ message: title });
			const result = await window.withProgress(
				{ location: ProgressLocation.Notification, title, cancellable: true },
				async (_progress, token) => {
					compileStatusBarItem.text = compileStatusBarExecuting;
					const cancellation = token.onCancellationRequested(abort);
					try {
						if (signal.aborted || token.isCancellationRequested) { controller.abort(); }
						// Recheck trust at the execution boundary after the asynchronous UI setup.
						if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed before compilation.'); }
						artifactSnapshot = await snapshotCompileArtifacts(target);
						uploadSourceHash = await snapshotUploadSourceHash(target, controller.signal);
						if (!workspace.isTrusted) { throw new AiBridgeError('WORKSPACE_UNTRUSTED', 'Workspace trust changed before compilation.'); }
						const change = checkCurrent();
						if (change) {
							throw new AiBridgeError('STALE_TARGET', `Compilation stopped before Arduino CLI launched. ${change} Request fresh context and compile again.`);
						}
						let args = target.compileArgs;
						if (target.removeLocalPaths) {
							if (!target.resolvedProfile) { throw new AiBridgeError('INVALID_TARGET', 'Remove local paths requires a build profile.'); }
							progress({ message: 'Resolving source paths for this profile...' });
							args = await this.prepareMappedCompile(args, target.resolvedProfile, target.sketchPath, target.buildPath,
								target.declaredDependencies.libraries.flatMap(lib => lib.kind === 'local' ? [lib.directory] : []), controller.signal);
							const changed = checkCurrent();
							if (changed) { throw new AiBridgeError('STALE_TARGET', changed); }
						}
						compileOutputView?.setStatus('info', 'Starting assistant compilation...');
						compileOutputView?.showCommand(this.arduinoCLIPath, args.map((arg) => redactText(arg, sensitiveValues)));
						const log = compileLogs.begin(target.sketchPath, operationId);
						const append = (text: string) => {
							log.append(text);
							this.arduinoCLIChannel.append(text);
							compileOutputView?.append(text);
						};
						const execution = await runProcess(this.arduinoCLIPath, args, {
							cwd: target.sketchPath, signal: controller.signal, sensitiveValues, maxOutputBytes: 64 * 1024,
							maxLineBytes: COMPILE_LINE_BYTES,
							onStdout: text => { output.stdout(text); append(text); },
							onStderr: text => { output.stderr(text); append(text); }
						});
						compileLog = log.finish(execution.linesOmitted);
						return execution;
					} finally { cancellation.dispose(); }
				}
			);
			processResult = result;
			const cliSucceeded = !result.canceled && !result.error && result.exitCode === 0;
			const artifacts = cliSucceeded && artifactSnapshot
				? await collectCompileArtifacts(target, artifactSnapshot)
				: unavailableCompileArtifacts('Artifacts are only reported after successful compilation.');
			const backtrace = cliSucceeded ? await createBacktraceBuildRecord(target, artifacts) : undefined;
			const upload = cliSucceeded && uploadSourceHash !== undefined
				? await createUploadBuildRecord(target, { executable: this.arduinoCLIPath, cliVersion }, controller.signal, uploadSourceHash) : undefined;
			const changed = cliSucceeded ? checkCurrent() : undefined;
			const staleMessage = changed ? redactText(`Arduino CLI finished successfully, but the build could not be verified. ${changed} Compile again before using the artifacts.`, sensitiveValues) : undefined;
			const status = result.canceled ? 'canceled' : cliSucceeded && !staleMessage ? 'success' : 'failed';
			if (status === 'success' && !upload) {
				artifacts.notes.push('Upload verification is unavailable for this build. Assistant upload requires bounded, unchanged sketch sources and a supported firmware image.');
			}
			try {
				this.writeAssistantBuildResult(target, status === 'success', backtrace, upload);
			} catch (error) {
				if (!staleMessage) { throw error; }
				// A stale target may have lost its original output path.
			}
			const message = staleMessage ?? (status === 'success' ? 'Assistant compilation completed successfully.' : status === 'canceled' ? 'Assistant compilation canceled.' : 'Assistant compilation failed.');
			compileOutputView?.setStatus(status === 'success' ? 'success' : status === 'canceled' ? 'canceled' : 'failure', message);
			compileOutputView?.appendInfo(`${message}\n`);
			if (staleMessage) { this.arduinoCLIChannel.appendLine(message); }
			progress({ message });
			if (status === 'success' && this.isCurrentAssistantTarget(target)) {
				try { this.createIntellisenseFile(result.stdout, target.removeLocalPaths); } catch (error) {
					arduinoExtensionChannel.appendLine(`Assistant compile: IntelliSense update failed: ${redactText(error instanceof Error ? error.message : String(error), sensitiveValues)}`);
				}
			}
			const report = output.finish({ status, linesOmitted: result.linesOmitted });
			if (staleMessage) {
				const { memory, dependencies } = unavailableCompileOutput(staleMessage);
				report.memory = memory;
				report.dependencies = dependencies;
			}
			return {
				schemaVersion: 1, operationId, status, target, exitCode: result.exitCode, signal: result.signal,
				stdout: result.stdout, stderr: result.stderr, truncated: result.truncated, compileLog, durationMs: Date.now() - startedAt, cliVersion,
				...report, artifacts: staleMessage ? unavailableCompileArtifacts(staleMessage) : artifacts,
				...(staleMessage ? { error: { code: 'STALE_INPUT', message } }
					: status === 'canceled' ? { error: { code: 'CANCELED', message } } : result.error ? { error: result.error }
					: status === 'failed' ? { error: { code: 'CLI_FAILED', message: `Arduino CLI exited with code ${result.exitCode}. See stderr and Arduino CLI Output.` } } : {})
			};
		} catch (error) {
			const message = redactText(error instanceof Error ? error.message : String(error), sensitiveValues);
			const code = controller.signal.aborted ? 'CANCELED' : error instanceof AiBridgeError ? error.code : 'COMPILE_FAILED';
			compileOutputView?.setStatus(code === 'CANCELED' ? 'canceled' : 'failure', message);
			if (code === 'STALE_TARGET') {
				compileOutputView?.appendInfo(`${message}\n`);
				this.arduinoCLIChannel.appendLine(message);
				progress({ message });
			}
			const failure = empty(code === 'CANCELED' ? 'canceled' : code === 'STALE_TARGET' ? 'invalid' : 'failed', code, message);
			return processResult ? { ...failure, exitCode: processResult.exitCode, signal: processResult.signal,
				stdout: processResult.stdout, stderr: processResult.stderr, truncated: processResult.truncated, compileLog,
				...output.finish({ status: failure.status, linesOmitted: processResult.linesOmitted }) } : failure;
		} finally {
			signal.removeEventListener('abort', abort);
			compileStatusBarItem.text = compileStatusBarNotExecuting;
			this.compileOrUploadRunning = false;
			// The legacy state renderer may persist a default profile. An operation-
			// local assistant target must never change the user's saved selection.
		}
	}

	private isAssistantCompilePlan(target: ProjectInspection): boolean {
		const args = target.compileArgs;
		if (args[0] !== 'compile' || args.at(-1) !== target.sketchPath || !target.fqbn) { return false; }
		const valueFlags = new Set(['--profile', '--fqbn', '--build-property', '--build-path', '--jobs']);
		const booleanFlags = new Set(['--no-color', '--optimize-for-debug', '--clean']);
		const seen = new Set<string>();
		for (let index = 1; index < args.length - 1; index++) {
			const flag = args[index];
			if (booleanFlags.has(flag)) { continue; }
			if (!valueFlags.has(flag) || index + 1 >= args.length - 1) { return false; }
			const value = args[++index];
			if (flag !== '--build-property' && seen.has(flag)) { return false; }
			seen.add(flag);
			if (flag === '--build-path' && value !== target.buildPath) { return false; }
			if (flag === '--profile' && value !== target.resolvedProfile) { return false; }
			if (flag === '--fqbn' && value !== target.fqbn) { return false; }
			if (flag === '--jobs' && value !== '0') { return false; }
			if (flag === '--build-property' && !target.buildProperties.includes(value)) { return false; }
		}
		return seen.has('--build-path') && seen.has('--jobs') && (target.resolvedProfile ? seen.has('--profile') && !seen.has('--fqbn') : seen.has('--fqbn') && !seen.has('--profile'));
	}

	private isCurrentAssistantTarget(target: ProjectInspection): boolean {
		const currentProfile = arduinoYaml.status() === PROFILES_STATUS.ACTIVE ? arduinoYaml.getProfileName() : undefined;
		return path.relative(arduinoProject.getProjectPath(), target.sketchPath) === ''
			&& path.relative(this.getBuildPath(), target.buildPath) === ''
			&& this.getDebugTarget().fqbn === target.fqbn && currentProfile === target.resolvedProfile
			&& arduinoProject.optimizeForDebug() === target.compileArgs.includes('--optimize-for-debug')
			&& Boolean(currentProfile && arduinoYaml.getProfileRemoveLocalPaths(currentProfile)) === Boolean(target.removeLocalPaths)
			&& JSON.stringify(currentProfile ? arduinoYaml.getProfileBuildProperties(currentProfile) : []) === JSON.stringify(target.buildProperties);
	}

	private writeAssistantBuildResult(target: ProjectInspection, result: boolean, backtrace?: BacktraceBuildRecord, upload?: UploadBuildRecord): void {
		// Re-inspect existing ancestors at write time; never follow a marker symlink.
		const root = fs.realpathSync.native(target.sketchPath);
		let ancestor = path.resolve(target.buildPath);
		const missing: string[] = [];
		while (true) {
			try { fs.lstatSync(ancestor); break; } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(ancestor) === ancestor) {
					throw new AiBridgeError('INVALID_BUILD_PATH', 'Build output cannot be resolved safely.');
				}
				missing.unshift(path.basename(ancestor));
				ancestor = path.dirname(ancestor);
			}
		}
		const buildPath = path.resolve(fs.realpathSync.native(ancestor), ...missing);
		const relative = path.relative(root, buildPath);
		if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			throw new AiBridgeError('OUT_OF_SCOPE', 'Build output must remain inside the sketch directory.');
		}
		fs.mkdirSync(buildPath, { recursive: true });
		const temporary = path.join(buildPath, `.compile-result-${randomUUID()}.tmp`);
		try {
			fs.writeFileSync(temporary, JSON.stringify({ result, fingerprint: target.fingerprint, completedAt: new Date().toISOString(), ...(result && backtrace ? { backtrace } : {}), ...(result && upload ? { upload } : {}) }, null, 2), { encoding: 'utf8', flag: 'wx' });
			fs.renameSync(temporary, path.join(buildPath, COMPILE_RESULT_FILE));
		} finally { if (fs.existsSync(temporary)) { fs.unlinkSync(temporary); } }
	}

	public async compile(clean: boolean = false, createBuildProfile = false): Promise<string> {
		if (this.compileOrUploadRunning) {
			await compileOutputView?.prepare('Arduino CLI Output', false);
			return "";
		}
		this.compileOrUploadRunning = true;
		const controller = new AbortController();

		let useBuildProfile: boolean;
		let profileMsg = "";
		let successMsg = "";

		try {
			await workspace.saveAll();
			if (createBuildProfile) {
				useBuildProfile = true;
				profileMsg = ", creating a build profile";
				successMsg = "Build profile compilation success!"
			} else {
				useBuildProfile = arduinoYaml.status() == PROFILES_STATUS.ACTIVE;
				if (useBuildProfile) {
					profileMsg = `, using profile ${arduinoYaml.getProfileName()}`;
					successMsg = `Profile  ${arduinoYaml.getProfileName()} compilation success!`
				} else {
					profileMsg = "";
					successMsg = "Compilation success!"
				}
			}

			const verboseFlag = this.cliArgs.getVerboseOption();
			const optimizeDebugFlag = arduinoProject.optimizeForDebug();
			const compileMode = (optimizeDebugFlag ? "for debug, " : "for release, ") + (verboseFlag ? "verbose" : "silent") + profileMsg;

			let compileTitle: string = clean
				? `Compiling project clean (${compileMode})...`
				: `Compiling project (${compileMode})...`;

			if (createBuildProfile) {
				compileTitle = "Compiling project to create a build profile..."
			}

			// Clear previous builds once, then retain this hook's output during compilation.
			await compileOutputView?.prepare(compileTitle);
			compileStatusBarItem.text = compileStatusBarExecuting;

			const workspaceFolder = workspace.workspaceFolders?.[0].uri.fsPath;
			const preBuildScript = workspace
				.getConfiguration('arduinoMakerWorkshop')
				.get<string>('preCompileScript', '').trim();

			if (preBuildScript && workspaceFolder) {
				try {
					compileOutputView?.setTitle('Running pre-compile script...');
					compileOutputView?.setStatus('info', 'Running pre-compile script...');
					compileOutputView?.appendInfo('Running pre-compile script...\n');

					// Use a callback so dollar signs in the workspace path stay literal.
					const expandedScript = preBuildScript
						.replace(/\$\{(?:workspaceFolder|workspaceRoot)\}/g, () => workspaceFolder);

					await window.withProgress(
						{
							location: ProgressLocation.Notification,
							title: 'Running pre-compile script...',
							cancellable: true
						},
						(progress, token) => runPreCompileScript(expandedScript, {
							cwd: workspaceFolder,
							token,
							onOutput: (chunk) => compileOutputView?.appendInfo(chunk)
						})
					);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					this.setBuildResult(false);
					compileOutputView?.appendInfo(`${message}\n`);
					compileOutputView?.setStatus(
						error instanceof PreCompileScriptCancelledError ? 'canceled' : 'failure', message
					);
					return "";
				}
			}

			compileOutputView?.setTitle(compileTitle);
			compileOutputView?.setStatus('info', 'Starting compilation...');
			compileOutputView?.appendInfo('Compile project starting...\n');

			const output = await window.withProgress(
				{
					location: ProgressLocation.Notification,
					title: compileTitle,
					cancellable: true,
				},
				async (progress, token) => {
					compileStatusBarItem.text = compileStatusBarExecuting;

					token.onCancellationRequested(() => {
						controller.abort();
						compileStatusBarItem.text = compileStatusBarNotExecuting;
						this.setBuildResult(false);
						compileOutputView?.appendInfo("Compilation cancelled by user.\n");
						compileOutputView?.setStatus('canceled', 'Compilation cancelled by user.');
					});

					const getArgs = () => this.cliArgs.getCompileCommandArguments(false, clean, arduinoProject.isConfigurationRequired(), createBuildProfile);
					const profileName = !createBuildProfile && arduinoYaml.status() === PROFILES_STATUS.ACTIVE ? arduinoYaml.getProfileName() : undefined;
					let args = getArgs();
					const removeLocalPaths = Boolean(profileName && arduinoYaml.getProfileRemoveLocalPaths(profileName));
					if (args.length && profileName && removeLocalPaths) {
						this.setBuildResult(false);
						const profile = arduinoYaml.getProfile(profileName);
						const localLibraries = profile?.libraries?.flatMap(lib => typeof lib === 'object' && lib?.dir ? [lib.dir] : []) ?? [];
						const originalArgs = args;
						args = await this.prepareMappedCompile(originalArgs, profileName, arduinoProject.getProjectPath(), this.getBuildPath(),
							localLibraries, controller.signal);
						if (arduinoYaml.status() !== PROFILES_STATUS.ACTIVE || arduinoYaml.getProfileName() !== profileName ||
							JSON.stringify(arduinoYaml.getProfile(profileName)) !== JSON.stringify(profile) ||
							JSON.stringify(getArgs()) !== JSON.stringify(originalArgs)) {
							throw new AiBridgeError('STALE_TARGET', 'The build profile changed while resolving source paths. Compile again.');
						}
					}
					const output = await arduinoCLI.runArduinoCommand(
						() => args,
						"CLI: Failed to compile project",
						{ caching: CacheState.NO, ttl: 0 },
						true,
						compileOutputView ? false : true,
						this.arduinoCLIChannel,
						successMsg,
						compileOutputView,
						controller.signal
					);

					this.setBuildResult(true);
					compileOutputView?.setStatus('success', successMsg || 'Compilation completed successfully.');

					if (!createBuildProfile) {
						this.createIntellisenseFile(output, removeLocalPaths);
						return "";
					}

					return output;
				}
			);

			return output || "";
		} catch (error) {
			this.setBuildResult(false);
			if (!controller.signal.aborted && error instanceof AiBridgeError) { compileOutputView?.appendInfo(error.message + '\n'); }
			compileOutputView?.setStatus(controller.signal.aborted ? 'canceled' : 'failure', controller.signal.aborted ? 'Compilation cancelled by user.' : 'Compilation failed.');
		} finally {
			compileStatusBarItem.text = compileStatusBarNotExecuting;
			this.compileOrUploadRunning = false;
			updateStateCompileUpload();
		}

		return "";
	}


	public getSerialMonitorAfterUpload(): SerialMonitorAfterUpload {
		const mode = workspace.getConfiguration('arduinoMakerWorkshop').get<string>('serialMonitorAfterUpload', 'always');
		return mode === 'resume' || mode === 'never' ? mode : 'always';
	}

	/** Release only the upload device and remember the exact name Serial Monitor used. */
	private async stopUploadMonitor(api: SerialMonitorApi, port: string): Promise<string | undefined> {
		if (!port) { return undefined; }
		if (await api.stopMonitoringPort(port)) { return port; }

		// On macOS, Home lists the tty device for monitoring while the CLI usually uploads via cu.
		if (os.platform() === 'darwin') {
			const match = /^\/dev\/(cu|tty)\.([^/]+)$/.exec(port);
			if (match) {
				const alias = `/dev/${match[1] === 'cu' ? 'tty' : 'cu'}.${match[2]}`;
				if (await api.stopMonitoringPort(alias)) { return alias; }
			}
		}
		return undefined;
	}

	private async prepareUploadMonitor(profile: string | undefined): Promise<MonitorPortSettings | undefined> {
		if (!this.serialMonitorAPI) { return undefined; }
		const settings = profile !== undefined
			? arduinoYaml.getProfileMonitorPortSettings(profile)
			: arduinoProject.getMonitorPortSettings();
		if (!settings) { return undefined; }

		const mode = this.getSerialMonitorAfterUpload();
		const monitor = { ...settings };
		const uploadPort = profile !== undefined ? monitor.port : arduinoProject.getPort();
		let stoppedPort: string | undefined;
		try {
			stoppedPort = await this.stopUploadMonitor(this.serialMonitorAPI, uploadPort);
		} catch (error) {
			compileOutputView?.appendInfo(`Could not stop Serial Monitor on ${uploadPort}. Stop monitoring in VS Code and try again.\n`);
			throw error;
		}
		if (mode === 'never') { return undefined; }
		if (mode === 'resume') { return stoppedPort ? { ...monitor, port: stoppedPort } : undefined; }
		return monitor.port ? monitor : undefined;
	}

	public async upload() {
		if (this.compileOrUploadRunning) {
			await compileOutputView?.prepare('Arduino CLI Output', false);
			return;
		}
		const currentProfile = () => arduinoYaml.status() === PROFILES_STATUS.ACTIVE ? arduinoYaml.getProfileName() : undefined;
		const profile = currentProfile();
		const useBuildProfile = profile !== undefined;
		this.compileOrUploadRunning = true;
		const controller = new AbortController();
		let uploadTitle = useBuildProfile ? `Uploading from profile ${profile}` : `Uploading to ${arduinoProject.getBoard()}`;
		const errorMsg = useBuildProfile ? `Uploading failed from profile ${profile}` : "Failed to upload";

		try {
			if (!useBuildProfile && arduinoProject.useProgrammer()) {
				uploadTitle += ` using programmer ${arduinoProject.getProgrammer()}`;
			}
			if (!useBuildProfile) {
				uploadTitle += ` on ${arduinoProject.getPort()}`;
			}

			await compileOutputView?.prepare(uploadTitle.trim(), false);
			compileOutputView?.setStatus('info', 'Starting upload...');
			compileOutputView?.appendInfo('Upload starting...\n');
			const uploadFields = await this.getUploadFieldsForUpload(useBuildProfile);

			await window.withProgress(
				{
					location: ProgressLocation.Notification,
					title: uploadTitle.trim(),
					cancellable: true,
				},
				async (progress, token) => {
					uploadStatusBarItem.text = uploadStatusBarExecuting;
					token.onCancellationRequested(() => controller.abort());
					if (token.isCancellationRequested) { controller.abort(); }
					await this.serialMonitorReady;
					controller.signal.throwIfAborted();
					if (currentProfile() !== profile) {
						compileOutputView?.appendInfo('The build profile changed. Start the upload again.\n');
						throw new Error('The build profile changed during upload preparation.');
					}
					// getUploadArguments refreshes the project configuration. Use the same
					// target for the monitor and the uploader, even if Home changes later.
					const args = this.cliArgs.getUploadArguments(uploadFields);
					const monitor = args.length ? await this.prepareUploadMonitor(profile) : undefined;
					controller.signal.throwIfAborted();
					await arduinoCLI.runArduinoCommand(
						() => args,
						errorMsg,
						{ caching: CacheState.NO, ttl: 0 },
						false,
						compileOutputView ? false : true,
						this.arduinoCLIChannel,
						"Upload completed successfully.",
						compileOutputView,
						controller.signal
					);
					controller.signal.throwIfAborted();
					if (monitor && this.serialMonitorAPI) {
						try {
							await this.serialMonitorAPI.startMonitoringPort(monitor);
							arduinoExtensionChannel.appendLine(`Serial monitor started on port ${monitor.port}`);
						} catch (error) {
							arduinoExtensionChannel.appendLine(`Error starting serial monitor on ${monitor.port}: ${error}`);
						}
					}
				}
			);
			compileOutputView?.setStatus('success', 'Upload completed successfully.');
			compileOutputView?.appendInfo('Upload completed successfully.\n');
		} catch (error) {
			console.log(error);
			if (controller.signal.aborted || (error instanceof Error && error.message === "Upload cancelled by user.")) {
				compileOutputView?.setStatus('canceled', 'Upload cancelled by user.');
				compileOutputView?.appendInfo('Upload cancelled by user.\n');
			} else {
				compileOutputView?.setStatus('failure', 'Upload failed.');
				compileOutputView?.appendInfo('Upload failed.\n');
			}
		} finally {
			uploadStatusBarItem.text = uploadStatusBarNotExecuting;
			this.compileOrUploadRunning = false;
		}
	}

	public async burnBootloader(): Promise<void> {
		if (this.compileOrUploadRunning) {
			window.showWarningMessage("Another Arduino CLI operation is already running.");
			return;
		}

		arduinoProject.readConfiguration();
		const board = arduinoProject.getBoard();
		const programmer = arduinoProject.getProgrammer();
		const port = arduinoProject.getPort();

		if (!board) {
			window.showErrorMessage("Select a board before burning the bootloader.");
			return;
		}
		if (!programmer) {
			window.showErrorMessage("Select a programmer before burning the bootloader.");
			return;
		}

		const portDescription = port ? ` on ${port}` : "";
		const confirmation = await window.showWarningMessage(
			`Burn the bootloader for ${board} using ${programmer}${portDescription}?`,
			{
				modal: true,
				detail: "This uses the bootloader and recipe supplied by the installed board package and may erase the existing sketch."
			},
			"Burn Bootloader"
		);
		if (confirmation !== "Burn Bootloader") {
			return;
		}

		const title = `Burning bootloader using ${programmer}${portDescription}`;
		let cancelled = false;
		const controller = new AbortController();
		this.compileOrUploadRunning = true;

		try {
			await compileOutputView?.prepare(title, false);
			compileOutputView?.setStatus('info', 'Starting bootloader burn...');
			compileOutputView?.appendInfo('Burn bootloader starting...\n');

			await window.withProgress(
				{
					location: ProgressLocation.Notification,
					title,
					cancellable: true,
				},
				async (_progress, token) => {
					token.onCancellationRequested(() => {
						cancelled = true;
						controller.abort();
					});

					await this.runArduinoCommand(
						() => this.cliArgs.getBurnBootloaderArguments(),
						"CLI: Failed to burn bootloader",
						{ caching: CacheState.NO, ttl: 0 },
						false,
						compileOutputView ? false : true,
						this.arduinoCLIChannel,
						"Bootloader burned successfully.",
						compileOutputView,
						controller.signal
					);
				}
			);

			compileOutputView?.setStatus('success', 'Bootloader burned successfully.');
			compileOutputView?.appendInfo('Bootloader burned successfully.\n');
		} catch (error) {
			console.log(error);
			if (cancelled) {
				compileOutputView?.setStatus('canceled', 'Bootloader burn cancelled by user.');
				compileOutputView?.appendInfo('Bootloader burn cancelled by user.\n');
			} else {
				compileOutputView?.setStatus('failure', 'Bootloader burn failed.');
				compileOutputView?.appendInfo('Bootloader burn failed.\n');
			}
		} finally {
			this.compileOrUploadRunning = false;
			updateStateCompileUpload();
		}
	}

	public async generateCortexDebugConfiguration(): Promise<void> {
		if (this.compileOrUploadRunning) {
			window.showWarningMessage("Another Arduino CLI operation is already running.");
			return;
		}

		arduinoProject.readConfiguration();
		const debugTarget = this.getDebugTarget();
		if (!debugTarget.fqbn) {
			window.showErrorMessage("Select a board before generating a Cortex-Debug configuration.");
			return;
		}
		if (!debugTarget.programmer) {
			window.showErrorMessage("Select a programmer before generating a Cortex-Debug configuration.");
			return;
		}

		this.compileOrUploadRunning = true;
		const controller = new AbortController();
		try {
			const output = await window.withProgress(
				{ location: ProgressLocation.Notification, title: "Generating Cortex-Debug configuration", cancellable: true },
				async (_progress, token) => {
					token.onCancellationRequested(() => controller.abort());
					return this.runArduinoCommand(
						() => this.cliArgs.getDebugInfoArguments(),
						"CLI: Failed to get debug configuration information",
						{ caching: CacheState.NO, ttl: 0 },
						true, false, this.arduinoCLIChannel, '', undefined, controller.signal
					);
				}
			);

			let debugInfo: ArduinoDebugInfo;
			try {
				debugInfo = JSON.parse(output);
			} catch {
				throw new Error("Arduino CLI returned invalid debug configuration JSON.");
			}
			const configuration = createCortexDebugConfiguration(debugInfo, debugTarget.fqbn, debugTarget.programmer);
			const vscodeDirectory = path.join(arduinoProject.getProjectPath(), VSCODE_FOLDER);
			const launchJsonPath = path.join(vscodeDirectory, "launch.json");
			let existing: unknown;
			if (fs.existsSync(launchJsonPath)) {
				try {
					existing = JSON.parse(fs.readFileSync(launchJsonPath, 'utf8'));
				} catch {
					throw new Error("Cannot update .vscode/launch.json because it contains invalid JSON.");
				}
			}
			const launchJson = mergeCortexDebugConfiguration(existing, configuration);
			fs.mkdirSync(vscodeDirectory, { recursive: true });
			fs.writeFileSync(launchJsonPath, JSON.stringify(launchJson, null, 2) + '\n', 'utf8');
			window.showInformationMessage("Cortex-Debug configuration generated in .vscode/launch.json.");
		} catch (error: any) {
			arduinoExtensionChannel.appendLine(`Failed to generate Cortex-Debug configuration: ${error?.message ?? error}`);
			window.showErrorMessage(`Failed to generate Cortex-Debug configuration: ${error?.message ?? error}`);
		} finally {
			this.compileOrUploadRunning = false;
			updateStateCompileUpload();
		}
	}

	public async startGeneratedCortexDebug(): Promise<void> {
		if (this.compileOrUploadRunning) {
			window.showWarningMessage("Another Arduino CLI operation is already running.");
			return;
		}

		arduinoProject.readConfiguration();
		const debugTarget = this.getDebugTarget();
		if (!debugTarget.fqbn || !debugTarget.programmer) {
			window.showErrorMessage("Select a board and programmer before starting Cortex-Debug.");
			return;
		}

		const launchJsonPath = path.join(arduinoProject.getProjectPath(), VSCODE_FOLDER, "launch.json");
		if (!fs.existsSync(launchJsonPath)) {
			window.showErrorMessage("Generate a Cortex-Debug configuration before starting it.");
			return;
		}

		try {
			const launchJson = JSON.parse(fs.readFileSync(launchJsonPath, 'utf8'));
			const configId = `${debugTarget.fqbn}:programmer=${debugTarget.programmer}`;
			const configuration = findCortexDebugConfiguration(launchJson, configId);
			if (!configuration || typeof configuration.name !== 'string') {
				window.showErrorMessage("No generated Cortex-Debug configuration matches the selected board and programmer.");
				return;
			}

			const started = await debug.startDebugging(workspace.workspaceFolders?.[0], configuration.name);
			if (!started) {
				window.showErrorMessage("VS Code could not start the generated Cortex-Debug configuration.");
			}
		} catch (error: any) {
			arduinoExtensionChannel.appendLine(`Failed to start Cortex-Debug: ${error?.message ?? error}`);
			window.showErrorMessage(`Failed to start Cortex-Debug: ${error?.message ?? error}`);
		}
	}

	private getDebugTarget(): { fqbn: string; programmer: string } {
		if (arduinoYaml.status() === PROFILES_STATUS.ACTIVE) {
			const profile = arduinoYaml.getProfile(arduinoYaml.getProfileName());
			return {
				fqbn: profile?.fqbn ?? '',
				programmer: profile?.programmer || arduinoProject.getProgrammer()
			};
		}
		const board = arduinoProject.getBoard();
		const configuration = arduinoProject.getBoardConfiguration();
		return {
			fqbn: configuration ? `${board}:${configuration}` : board,
			programmer: arduinoProject.getProgrammer()
		};
	}

	private async getUploadFieldsForUpload(useBuildProfile: boolean): Promise<string[]> {
		const passwordLabel = await this.getUploadPasswordLabel(useBuildProfile);
		if (!passwordLabel) {
			return [];
		}

		const password = await window.showInputBox({
			title: "OTA Password",
			prompt: "Enter the password for OTA upload.",
			placeHolder: passwordLabel,
			password: true,
			ignoreFocusOut: true,
		});

		if (password === undefined) {
			throw new Error("Upload cancelled by user.");
		}

		return [`password=${password}`];
	}

	private async getUploadPasswordLabel(useBuildProfile: boolean): Promise<string | undefined> {
		if (!await this.isNetworkUploadPort(useBuildProfile)) {
			return undefined;
		}

		const buildProperties = await this.getActiveBoardBuildProperties(useBuildProfile);
		const passwordProperty = buildProperties.find((property) =>
			/\.upload\.field\.password=/.test(property) &&
			!/\.upload\.field\.password\.secret=/.test(property)
		);

		if (!passwordProperty) {
			return undefined;
		}

		const label = passwordProperty.substring(passwordProperty.indexOf('=') + 1).trim();
		return label || "Password";
	}

	private async isNetworkUploadPort(useBuildProfile: boolean): Promise<boolean> {
		const uploadPort = useBuildProfile
			? arduinoYaml.getProfilePort(arduinoYaml.getProfileName())
			: arduinoProject.getPort();
		if (!uploadPort) {
			return false;
		}

		if (this.isSerialPortName(uploadPort)) {
			return false;
		}

		try {
			const boardList = JSON.parse(await this.getBoardConnected());
			const detectedPorts = Array.isArray(boardList?.detected_ports) ? boardList.detected_ports : [];
			const detectedPort = detectedPorts.find((entry: any) => {
				const port = entry?.port ?? {};
				return port.address === uploadPort || port.label === uploadPort;
			});
			const protocol = detectedPort?.port?.protocol;
			if (protocol) {
				return protocol !== "serial";
			}
		} catch (error) {
			arduinoExtensionChannel.appendLine(`OTA password: failed to inspect board list, falling back to port name: ${error}`);
		}

		return true;
	}

	private isSerialPortName(port: string): boolean {
		const normalizedPort = port.trim();
		return /\bCOM\d+\b/i.test(normalizedPort)
			|| /\/dev\/(tty|cu)\./.test(normalizedPort)
			|| /\/dev\/tty/.test(normalizedPort)
			|| /\/dev\/cu/.test(normalizedPort)
			|| /\/dev\/serial/.test(normalizedPort);
	}

	private async getActiveBoardBuildProperties(useBuildProfile: boolean): Promise<string[]> {
		try {
			if (useBuildProfile) {
				const fqbn = arduinoYaml.getProfile(arduinoYaml.getProfileName())?.fqbn ?? "";
				if (!fqbn) {
					return [];
				}

				const result = await this.getProfileBoardConfiguration(fqbn);
				const details = JSON.parse(result);
				if (Array.isArray(details?.build_properties)) {
					return details.build_properties;
				}
				return [];
			}

			const result = await this.getBoardConfiguration();
			const details = JSON.parse(result);
			if (Array.isArray(details?.build_properties)) {
				return details.build_properties;
			}
		} catch (error) {
			arduinoExtensionChannel.appendLine(`OTA password: failed to inspect board upload fields: ${error}`);
		}

		return [];
	}

	public async installZipLibrary(buffer: ArrayBuffer) {
		try {
			this.clearLibraryCache();
			const tempDir = os.tmpdir();
			const tempFileName = `library_${Date.now()}.zip`;
			const destinationPath = path.join(tempDir, tempFileName);

			fs.writeFileSync(destinationPath, Buffer.from(buffer));
			await arduinoCLI.setConfigLibrary(true);

			// Here we have to wait for the arduino-cli to complete, because the webview must wait before asking for installed libraries
			await this.runArduinoCommand(
				() => this.cliArgs.getInstallZipLibrary(destinationPath),
				"CLI: Failed to get arduino configuration information", { caching: CacheState.NO, ttl: 0 }
			);
			window.showInformationMessage("Library is now installed (zip)")
		} catch (error) {
			window.showErrorMessage(`Failed to install zip library: ${error}`);
		}
	}

	public async getBoardConfiguration(): Promise<string> {
		console.log("getBoardConfiguration");
		try {
			if (!loadArduinoConfiguration()) {
				window.showErrorMessage(`Unable to load Project Configuration`);
				throw new Error("Unable to load Project Configuration");
			}
			if (!arduinoProject.getBoard()) {
				window.showErrorMessage(`Unable to get Board Configuration`);
				throw new Error("Unable to get Board Configuration");
			}
			const configBoardArgs = this.cliArgs.getBoardConfigurationArguments();
			
			const result = await this.runArduinoCommand(
				() => configBoardArgs,
				"CLI: Failed to get board configuration", { caching: CacheState.NO, ttl: 0 }, true, false
			);
			
			if (!result) {
				throw new Error("Command result empty");
			}
			return result;
			
		} catch (error: any) {
			window.showErrorMessage(`CLI: Error from get board configuration, you may have to installed the board using the board manager`);
			throw error;
		}
	}
	public async getProfileBoardConfiguration(fqbn: string): Promise<string> {
		try {
			const configBoardArgs = this.cliArgs.getProfileBoardConfigurationArguments(fqbn);

			const result = await this.runArduinoCommand(
				() => configBoardArgs,
				"CLI: Failed to get board configuration", { caching: CacheState.NO, ttl: 0 }, true, false
			);

			if (!result) {
				throw new Error("Command result empty");
			}
			return result;

		} catch (error: any) {
			window.showErrorMessage(`CLI: Error from get board configuration from the profile`);
			throw error;
		}
	}
	private async runArduinoCommand(
		getArguments: () => string[],
		errorMessagePrefix: string,
		cache: CacheSettings,
		returnOutput: boolean = true,
		showOutput: boolean = false,
		channel: OutputChannel = this.arduinoCLIChannel,
		successMSG: string = "",
		coloredOutputView?: CliOutputView,
		signal?: AbortSignal
	): Promise<string> {
		let packageOperation = false;
		try {
			const args = getArguments();
			if (args.length == 0) {
				throw new Error('Arduino CLI arguments are missing.');
			}
			packageOperation = ['lib', 'core'].includes(args[0]) && ['install', 'uninstall', 'upgrade', 'update-index'].includes(args[1])
				|| args[0] === 'config' && ['set', 'add', 'delete', 'remove', 'init'].includes(args[1]);
			if (packageOperation && (this.assistantPackageInstallRunning || this.assistantSerialCaptureRunning || this.assistantUploadRunning || this.assistantProfileMutationRunning)) {
				packageOperation = false;
				throw new AiBridgeError('BUSY', 'Another assistant Arduino operation is running in this window.');
			}
			if (packageOperation) { this.packageOperations++; }
			if (coloredOutputView) {
				const cliExecutable = this.arduinoCLIPath || 'arduino-cli';
				coloredOutputView.showCommand(cliExecutable, this.redactSensitiveArgs(args, this.getSensitiveValues(args)));
				coloredOutputView.setStatus('info', 'Running Arduino CLI...');
			}
			if (cache.caching == CacheState.YES) {
				const cacheKey = this.cliCache.getCacheKeyFromArguments(args);
				this.arduinoCLIChannel.appendLine(`Cache key:${cacheKey}`)
				const cachedData = this.cliCache.get(cacheKey);
				if (cachedData) {
					this.arduinoCLIChannel.appendLine(`Cache hit:${cacheKey}`);
					coloredOutputView?.append(`Cache hit: ${cacheKey}\n`);
					return cachedData;
				} else {
					this.arduinoCLIChannel.appendLine(`Cache miss, running command...`);

					const result = await this.executeArduinoCommand(`${this.arduinoCLIPath}`, args, returnOutput, showOutput, channel, successMSG, coloredOutputView, signal);
					if (!result && returnOutput) {
						const errorMsg = `${errorMessagePrefix}: No result`;
						window.showErrorMessage(errorMsg);
						throw new Error("Command result empty");
					}
					this.cliCache.set(cacheKey, result, cache.ttl);
					return result || '';
				}
			} else {
				this.arduinoCLIChannel.appendLine(`No caching, running command...`);

				const result = await this.executeArduinoCommand(`${this.arduinoCLIPath}`, args, returnOutput, showOutput, channel, successMSG, coloredOutputView, signal);
				if (!result && returnOutput) {
					const errorMsg = `${errorMessagePrefix}: No result`;
					window.showErrorMessage(errorMsg);
					throw new Error("Command result empty");
				}
				return result || '';
			}

		} catch (error: any) {
			if (signal?.aborted) { throw error; }
			window.showErrorMessage(`${errorMessagePrefix}`);
			coloredOutputView?.setStatus('failure', `${errorMessagePrefix}`);
			throw error;
		} finally { if (packageOperation) { this.packageOperations--; } }
	}

	private filterBoardExamples(rawOutput: string): string {
		if (!rawOutput) {
			return rawOutput;
		}
		try {
			const parsed = JSON.parse(rawOutput);
			if (!parsed?.installed_libraries || !Array.isArray(parsed.installed_libraries)) {
				return rawOutput;
			}
			const platformId = this.getBoardPlatformId();
			parsed.installed_libraries = parsed.installed_libraries.filter((entry: any) => {
				const lib = entry?.library;
				if (!lib || lib.location === "user") {
					return false;
				}
				if (!platformId) {
					return true;
				}
				if (!lib.container_platform || typeof lib.container_platform !== "string") {
					return true;
				}
				return lib.container_platform.startsWith(platformId);
			});
			return JSON.stringify(parsed);
		} catch (error) {
			return rawOutput;
		}
	}

	private getBoardPlatformId(): string {
		const fqbn = this.getBoardFqbnForExamples();
		if (!fqbn) {
			return "";
		}
		const parts = fqbn.split(':');
		if (parts.length < 2) {
			return "";
		}
		return `${parts[0]}:${parts[1]}`;
	}

	private getBoardFqbnForExamples(): string {
		if (arduinoYaml.status() == PROFILES_STATUS.ACTIVE) {
			const profileName = arduinoYaml.getProfileName();
			const profile = arduinoYaml.getProfile(profileName);
			if (profile?.fqbn) {
				return profile.fqbn;
			}
		}
		return arduinoProject.getBoard();
	}

	private async resolveArduinoCli(): Promise<{ executablePath: string; source: ArduinoCLISource }> {
		const platform = os.platform();
		const extConfig = workspace.getConfiguration('arduinoMakerWorkshop.arduinoCLI');
		const arduinoCLIInstallPath = extConfig.get<string>('installPath') || '';
		let arduinoCLIExecutable = extConfig.get<string>('executable');

		if (!arduinoCLIExecutable) {
			arduinoCLIExecutable = platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';
		}

		const configuredPath = path.join(arduinoCLIInstallPath, arduinoCLIExecutable);
		try {
			await workspace.fs.stat(Uri.file(configuredPath));
			this.arduinoCLIChannel.appendLine(`Using Arduino CLI in ${configuredPath}`);
			return { executablePath: configuredPath, source: 'configured' };
		} catch {
			// The configured CLI is missing. Continue with PATH and then the bundled CLI.
		}

		try {
			const which = require('which');
			const detectedArduinoCLI = await which(arduinoCLIExecutable);
			// which also accepts an explicit path in the executable setting.
			const source = path.basename(arduinoCLIExecutable) === arduinoCLIExecutable ? 'system' : 'configured';
			this.arduinoCLIChannel.appendLine(`Found ${source} Arduino CLI in ${detectedArduinoCLI}`);
			return { executablePath: detectedArduinoCLI, source };
		} catch {
			return { executablePath: await this.getBundledArduinoCliPath(), source: 'bundled' };
		}
	}

	private async getBundledArduinoCliPath() {
		const platform = os.platform();
		const arch = os.arch();

		switch (platform) {
			case 'win32':
				if (arch === 'arm64') {
					return path.join(this.context.extensionPath, 'arduino_cli', 'win32', 'arm64', 'arduino-cli.exe');
				}
				return path.join(this.context.extensionPath, 'arduino_cli', 'win32', 'arduino-cli.exe');
			case 'darwin':
			case 'linux':
				const unixCLIPath = path.join(this.context.extensionPath, 'arduino_cli', platform, arch, 'arduino-cli');
				try {
					await fs.chmodSync(unixCLIPath, 0o755); // Set execute permission
					console.log(`Execute permission set for ${unixCLIPath}`);
				} catch (err) {
					console.error(`Failed to set execute permission for ${unixCLIPath}:`, err);
					throw err;
				}
				return unixCLIPath
			default:
				this._lastCLIError = `Unsupported platform: ${platform}`;
				break;
		}
		return '';
	}

	public async createNewSketch(name: string): Promise<string> {
		try {
			// Get the current workspace folder (assumes that there's an active workspace)
			if (!workspace.workspaceFolders) {
				throw new Error('No workspace folder is open. Please open a folder first.');
			}

			const currentDirectory = workspace.workspaceFolders[0].uri.fsPath;
			const sanitizedName = name.replace(/\s+/g, "_"); // Replace spaces with underscores
			const fullName = path.join(currentDirectory, sanitizedName);

			// Use the full name (current directory + sketch name)
			const args = this.cliArgs.getNewSketchArguments(fullName);
			const result = await this.executeArduinoCommand(`${arduinoCLI.arduinoCLIPath}`, args, true, false);

			if (!result) {
				window.showErrorMessage(`CLI: No result from create new sketch`);
				throw new Error("Command result empty");
			}

			// Open the new sketch folder in Visual Studio Code
			const newProjectUri = Uri.file(fullName);
			await commands.executeCommand('vscode.openFolder', newProjectUri, { forceNewWindow: false });
			return result;
		} catch (error: any) {
			window.showErrorMessage(`CLI: Failed to create new sketch - Sketch '${name}' may already exist`);
			throw error;
		}
	}

	private async executeArduinoCommand(command: string, args: string[], returnOutput: boolean = false, showOutput = true, channel: OutputChannel = this.arduinoCLIChannel, successMsg: string = "", coloredOutputView?: CliOutputView, signal?: AbortSignal): Promise<string | void> {
		if (showOutput) {
			channel.show(true);
		}
		const sensitiveValues = this.getSensitiveValues(args);
		const displayArgs = this.redactSensitiveArgs(args, sensitiveValues);
		this.arduinoCLIChannel.appendLine('Running Arduino CLI...');
		this.arduinoCLIChannel.appendLine(`${command}`);
		this.arduinoCLIChannel.appendLine(displayArgs.join(' '));
		if (coloredOutputView) {
			coloredOutputView.append(`$ ${command} ${displayArgs.join(' ')}\n`);
		}

		const append = (text: string) => {
			if (showOutput) { channel.append(text); }
			coloredOutputView?.append(text);
		};
		// Manager queries return the full index (the library index exceeds 8 MiB).
		// Keep diagnostic stderr out of JSON consumed by the webview and its caches.
		const jsonOutput = returnOutput && args.includes('--json');
		const result = await runProcess(command, args, {
			signal, sensitiveValues, maxOutputBytes: jsonOutput ? MANAGER_JSON_OUTPUT_BYTES : 8 * 1024 * 1024,
			onStdout: append, onStderr: append
		});
		this.arduinoCLIChannel.appendLine('');
		if (result.canceled) {
			coloredOutputView?.setStatus('canceled', 'Command execution was canceled.');
			throw new AiBridgeError('CANCELED', 'Command execution was canceled.');
		}
		if (result.error || result.exitCode !== 0) {
			const message = result.error ? `Failed to run command: ${result.error.message}` : `Command failed with code ${result.exitCode}.`;
			channel.appendLine(message);
			coloredOutputView?.append(`${message}\n`);
			coloredOutputView?.setStatus('failure', message);
			throw new AiBridgeError(result.error?.code ?? 'CLI_FAILED', message);
		}
		if (result.truncated && returnOutput) {
			throw new AiBridgeError('OUTPUT_LIMIT', 'Arduino CLI output exceeded the retained output limit.');
		}
		if (showOutput) { channel.appendLine('Command executed successfully.'); }
		coloredOutputView?.append('Command executed successfully.\n');
		coloredOutputView?.setStatus('success', successMsg || 'Command executed successfully.');
		if (successMsg) { window.showInformationMessage(successMsg); }
		return returnOutput ? (jsonOutput ? result.stdout : result.output) : undefined;
	}

	private getSensitiveValues(args: string[]): string[] {
		return collectSensitiveValues(args);
	}

	private redactSensitiveArgs(args: string[], sensitiveValues: string[]): string[] {
		return args.map((arg) => this.redactSensitiveText(arg, sensitiveValues));
	}

	private redactSensitiveText(text: string, sensitiveValues: string[]): string {
		return redactText(text, sensitiveValues);
	}

	public setBuildResult(result: boolean) {
		const compileResult: CompileResult = { result: result };
		const buildPath = this.getBuildPath();
		if (fs.existsSync(buildPath)) {
			const resultFile = path.join(buildPath, COMPILE_RESULT_FILE);
			fs.writeFileSync(resultFile, JSON.stringify(compileResult, null, 2), 'utf-8');
		}
	}

	private createIntellisenseFile(output: string, removeLocalPaths = false) {
		const includePathsForIntelissense = new Set<string>();
		const includePathsForArduinoSearch = new Set<string>();
		let compilerPath = '';
		let compileCommandJson: string = "";
		let compilerArgs: string[] = [];

		try {
			// Read includes.cache file and dynamically add paths
			const includeDataPath = path.join(this.getBuildPath(), "includes.cache");
			const includeData = this.parseIncludesCache(fs.readFileSync(includeDataPath, 'utf8'));
			includeData.forEach((entry: any) => {
				if (!entry || typeof entry !== 'object') {
					return;
				}
				if (!entry.Sourcefile) {
					if (entry.Includepath) {
						this.addIncludePath(entry.Includepath, includePathsForIntelissense, includePathsForArduinoSearch);
					}
				} else {
					if (entry.Include) {
						if (entry.Includepath) {
							this.addIncludePath(entry.Includepath, includePathsForIntelissense, includePathsForArduinoSearch);
						}
					}
				}
			});
		} catch (error) {
			arduinoExtensionChannel.appendLine('IntelliSense: includes.cache not found');
		}

		try {
			// Read build.options.json file and dynamically add paths
			const includeDataPath = path.join(this.getBuildPath(), "build.options.json");
			const includeData: BuildOptions = JSON.parse(fs.readFileSync(includeDataPath, 'utf8'));
			if (includeData.otherLibrariesFolders) {
				includePathsForIntelissense.add(`${includeData.otherLibrariesFolders}/**`);
			}
			if (includeData.sketchLocation) {
				includePathsForIntelissense.add(`${includeData.sketchLocation}/**`);
			}
		} catch (error) {
			arduinoExtensionChannel.appendLine('IntelliSense: build.options.json not found');
		}


		try {
			// Read compile_commands.json file to extract the compilerPath
			compileCommandJson = path.join(this.getBuildPath(), "compile_commands.json");
			const compileInfo = JSON.parse(fs.readFileSync(compileCommandJson, 'utf8'));
			for (const entry of compileInfo) {
				const entryArgs = this.getCompilerArgsFromEntry(entry, includePathsForIntelissense, includePathsForArduinoSearch);
				if (entryArgs.length > 0) {
					// Generated path maps are for compiler output only. Keep them out of the saved editor configuration.
					compilerArgs = removeLocalPaths ? entryArgs.filter(arg => !arg.startsWith('-ffile-prefix-map=')) : entryArgs;
					compilerPath = entryArgs[0]; // Take the first argument
					break; // Stop after finding the first valid entry
				}
			}
		} catch (error) {
			arduinoExtensionChannel.appendLine('IntelliSense: compile_commands.json not found');
		}

		const defines = new Set<string>(); // Use a Set to ensure uniqueness
		this.addDefinesFromArgs(this.tokenizeCommand(output), defines);
		this.addDefinesFromArgs(compilerArgs, defines);
		this.addActiveProfileBuildPropertyDefines(defines);
		defines.add("USBCON");

		const arduinoHeaderPath = this.findArduinoHeaderRecursively(Array.from(includePathsForArduinoSearch));

		const arduinoConfiguration = {
			name: "Arduino",
			includePath: Array.from(includePathsForIntelissense),
			forcedInclude: arduinoHeaderPath ? [arduinoHeaderPath] : [], // Add arduinoHeaderPath if it exists
			compilerPath: compilerPath,
			compilerArgs: compilerArgs,
			defines: Array.from(defines),
			cStandard: "c17",
			cppStandard: "c++17"
		};

		// Write to c_cpp_properties.json
		const cppPropertiesPath = path.join(arduinoProject.getProjectPath(), VSCODE_FOLDER, CPP_PROPERTIES);
		const cppProperties = this.mergeCppProperties(cppPropertiesPath, arduinoConfiguration);
		fs.writeFileSync(cppPropertiesPath, JSON.stringify(cppProperties, null, 2));
	}

	private mergeCppProperties(cppPropertiesPath: string, arduinoConfiguration: Record<string, any>): Record<string, any> {
		let existingProperties: Record<string, any> = {};
		if (fs.existsSync(cppPropertiesPath)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(cppPropertiesPath, 'utf8'));
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					existingProperties = parsed;
				}
			} catch (error) {
				arduinoExtensionChannel.appendLine(`IntelliSense: failed to parse existing ${CPP_PROPERTIES}; regenerating Arduino configuration only.`);
			}
		}

		const existingConfigurations = Array.isArray(existingProperties.configurations)
			? existingProperties.configurations.filter((configuration: any) => configuration && typeof configuration === 'object')
			: [];
		let replacedArduinoConfiguration = false;
		const configurations = existingConfigurations.map((configuration: any) => {
			if (configuration.name === arduinoConfiguration.name) {
				replacedArduinoConfiguration = true;
				return arduinoConfiguration;
			}
			return configuration;
		});

		if (!replacedArduinoConfiguration) {
			configurations.unshift(arduinoConfiguration);
		}

		return {
			...existingProperties,
			configurations,
			version: existingProperties.version ?? 4
		};
	}

	private parseIncludesCache(includeDataRaw: string): any[] {
		const trimmed = includeDataRaw.trim();
		if (!trimmed) {
			return [];
		}
		try {
			const parsed = JSON.parse(trimmed);
			if (Array.isArray(parsed)) {
				return parsed;
			}
			if (parsed && typeof parsed === 'object') {
				if (Array.isArray((parsed as any).includes)) {
					return (parsed as any).includes;
				}
				if (Array.isArray((parsed as any).data)) {
					return (parsed as any).data;
				}
				return [parsed];
			}
		} catch (error) {
			// Fall back to JSONL parsing.
		}

		const entries: any[] = [];
		const lines = includeDataRaw.split(/\r?\n/);
		for (const line of lines) {
			const trimmedLine = line.trim();
			if (!trimmedLine) {
				continue;
			}
			try {
				entries.push(JSON.parse(trimmedLine));
			} catch (error) {
				continue;
			}
		}
		return entries;
	}

	private cleanIncludePath(includePath: string): string {
		return includePath.trim().replace(/^["']|["']$/g, '');
	}

	private addIncludePath(includePath: string, includePathsForIntelissense: Set<string>, includePathsForArduinoSearch: Set<string>, baseDir?: string) {
		const cleanedPath = this.cleanIncludePath(includePath);
		if (!cleanedPath) {
			return;
		}
		const resolvedPath = baseDir ? path.resolve(baseDir, cleanedPath) : cleanedPath;
		includePathsForIntelissense.add(`${resolvedPath}/**`);
		if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isDirectory()) {
			includePathsForArduinoSearch.add(resolvedPath);
		}
	}

	private addIncludePathsFromCompilerArgs(args: string[], includePathsForIntelissense: Set<string>, includePathsForArduinoSearch: Set<string>, baseDir?: string) {
		for (let i = 0; i < args.length; i++) {
			const arg = args[i];
			if (!arg) {
				continue;
			}
			if (arg === "-I" || arg === "-isystem") {
				const nextArg = args[i + 1];
				if (nextArg) {
					this.addIncludePath(nextArg, includePathsForIntelissense, includePathsForArduinoSearch, baseDir);
					i++;
				}
				continue;
			}
			if (arg.startsWith("-I") && arg.length > 2) {
				this.addIncludePath(arg.slice(2), includePathsForIntelissense, includePathsForArduinoSearch, baseDir);
				continue;
			}
			if (arg.startsWith("-isystem") && arg.length > 8) {
				this.addIncludePath(arg.slice(8), includePathsForIntelissense, includePathsForArduinoSearch, baseDir);
				continue;
			}
			const potentialPath = this.cleanIncludePath(arg);
			if (fs.existsSync(potentialPath) && fs.statSync(potentialPath).isDirectory()) {
				this.addIncludePath(potentialPath, includePathsForIntelissense, includePathsForArduinoSearch, baseDir);
			}
		}
	}

	private addDefinesFromArgs(args: string[], defines: Set<string>) {
		for (let i = 0; i < args.length; i++) {
			const arg = args[i];
			if (!arg) {
				continue;
			}
			if (arg === "-D") {
				const nextArg = args[i + 1];
				if (nextArg) {
					this.addDefine(nextArg, defines);
					i++;
				}
				continue;
			}
			if (arg.startsWith("-D") && arg.length > 2) {
				this.addDefine(arg.slice(2), defines);
			}
		}
	}

	private addDefine(rawDefine: string, defines: Set<string>) {
		const define = rawDefine.trim().replace(/^["']|["']$/g, '');
		if (define.length > 0) {
			defines.add(define);
		}
	}

	private addActiveProfileBuildPropertyDefines(defines: Set<string>) {
		if (arduinoYaml.status() !== PROFILES_STATUS.ACTIVE) {
			return;
		}

		const buildProperties = arduinoYaml.getProfileBuildProperties(arduinoYaml.getProfileName());
		buildProperties.forEach((buildProperty) => {
			const separatorIndex = buildProperty.indexOf('=');
			const propertyValue = separatorIndex >= 0
				? buildProperty.slice(separatorIndex + 1)
				: buildProperty;
			this.addDefinesFromArgs(this.tokenizeCommand(propertyValue), defines);
		});
	}

	private tokenizeCommand(command: string): string[] {
		const tokens: string[] = [];
		let current = '';
		let quote: string | null = null;

		for (let i = 0; i < command.length; i++) {
			const char = command[i];
			if (quote) {
				if (char === quote) {
					quote = null;
				} else {
					current += char;
				}
				continue;
			}
			if (char === '"' || char === "'") {
				quote = char;
				continue;
			}
			if (/\s/.test(char)) {
				if (current) {
					tokens.push(current);
					current = '';
				}
				continue;
			}
			current += char;
		}
		if (current) {
			tokens.push(current);
		}
		return tokens;
	}

	private getCompilerArgsFromEntry(entry: any, includePathsForIntelissense: Set<string>, includePathsForArduinoSearch: Set<string>): string[] {
		const args = Array.isArray(entry?.arguments) ? entry.arguments : this.tokenizeCommand(entry?.command || "");
		if (!args.length) {
			return [];
		}
		const baseDir = typeof entry?.directory === "string" && entry.directory ? entry.directory : undefined;
		this.addIncludePathsFromCompilerArgs(args, includePathsForIntelissense, includePathsForArduinoSearch, baseDir);
		return args;
	}

	private findFileRecursively(dir: string, fileName: string): string | null {
		try {
			const entries = fs.readdirSync(dir, { withFileTypes: true });
			for (const entry of entries) {
				const fullPath = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					// Recursively search in subdirectories
					const result = this.findFileRecursively(fullPath, fileName);
					if (result) return result;
				} else if (entry.isFile() && entry.name === fileName) {
					return fullPath;
				}
			}
		} catch (error) {
			// Handle errors (e.g., permission denied) gracefully
			console.error(`Error accessing directory: ${dir}`, error);
		}
		return null; // Return null if the file is not found
	}

	private findArduinoHeaderRecursively(includePaths: string[]): string | null {
		for (const dir of includePaths) {
			const result = this.findFileRecursively(dir, 'Arduino.h');
			if (result) return result;
		}
		return null; // Return null if the file is not found in any directory
	}
}
