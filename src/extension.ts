import { window, ExtensionContext, commands, Disposable, workspace, Uri, StatusBarAlignment, ColorThemeKind, ConfigurationTarget, extensions, RelativePattern, FileSystemWatcher, FileType } from "vscode";
import { ArduinoProject, UPLOAD_READY_STATUS, ARDUINO_SKETCH_EXTENSION } from './ArduinoProject';
import { sendBuildProfiles, VueWebviewPanel } from './VueWebviewPanel';
import { primaryCompileCleanTitle, primaryCompileTitle, QuickAccessProvider, primaryUploadTitle } from './quickAccessProvider';
import { ARDUINO_ERRORS, ARDUINO_MESSAGES, ArduinoExtensionChannelName, PROFILES_STATUS, THEME_COLOR, YAML_FILENAME, YAML_FILENAME_INACTIVE } from "./shared/messages";
import { ArduinoCLI } from "./cli";
import { SketchProfileManager } from "./sketchProfileManager";
import { CliOutputView } from "./cliOutputView";
import { AiSerialCaptureView } from './aiSerialCaptureView';
import { ProfileEditor } from './ai/profileEditor';
import { FirmwareAnalyzer } from './ai/firmwareAnalysis';
import { FirmwareTestHistory } from './ai/firmwareTestHistory';
import { firmwareWritesEnabled, registerAiConnection } from './ai/connection';
import { createAiOperationHandler } from './ai/operations';
import { CompileLogStore } from './ai/compileLog';
import { AI_INPUT_GLOB, findUnsavedCompileInput, inspectProject, isAiBuildSource } from './ai/projectInspection';
import type { ProfileSelectionResult } from './ai/contracts';

const os = require('os');
const path = require('path');

const watchedExtensions = ['.cpp', '.h', ARDUINO_SKETCH_EXTENSION];
const watchedGlob = `**/*.{${watchedExtensions.map(ext => ext.slice(1)).join(',')},pde}`;
export const compileCommandName: string = 'quickAccessView.compile';
export const uploadCommandName: string = 'quickAccessView.upload';
export const profileCommandName: string = 'quickAccessView.profile';
export const profileActivateCommandName: string = 'activateBuildProfile';
export const profileDeactivateCommandName: string = 'deactivateBuildProfile';
export const decodeBacktraceCommandName: string = 'arduinoMakerWorkshop.decodeEsp32Backtrace';
export const clearCacheCommandName: string = 'arduinoMakerWorkshop.clearCache';
export const addSubfolderToWorkspaceCommandName: string = 'arduinoMakerWorkshop.addSubfolderToWorkspace';

export const compileStatusBarItem = window.createStatusBarItem(StatusBarAlignment.Right, 100);
export const compileStatusBarNotExecuting: string = "$(check) Compile";
export const compileStatusBarExecuting: string = "$(sync~spin) Compiling";
export const uploadStatusBarItem = window.createStatusBarItem(StatusBarAlignment.Right, 100);
export const uploadStatusBarNotExecuting: string = "$(cloud-upload) Upload";
export const uploadStatusBarExecuting: string = "$(sync~spin) Uploading";
export const profileStatusBarItem = window.createStatusBarItem(StatusBarAlignment.Right, 100);

export const arduinoExtensionChannel = window.createOutputChannel(ArduinoExtensionChannelName);
arduinoExtensionChannel.appendLine(`Arduino Extension started on ${os.platform}`);
const quickAccessProvider = new QuickAccessProvider();

export let arduinoProject: ArduinoProject;
export let arduinoYaml: SketchProfileManager;
export let arduinoCLI: ArduinoCLI;
export let compileOutputView: CliOutputView;
export let aiSerialCaptureView: AiSerialCaptureView;
export let compileOutputProvider: Disposable;

let debounceTimeout: NodeJS.Timeout | undefined; // To debounce changes to settings

async function ensureSerialMonitorAvailable(): Promise<void> {
	const arch = os.arch?.() || "";
	if (os.platform() === "win32" && (arch === "arm64" || arch === "aarch64")) {
		arduinoExtensionChannel.appendLine("Serial Monitor skipped on Windows ARM.");
		return;
	}

	const extensionId = "ms-vscode.vscode-serial-monitor";
	let serialMonitor = extensions.getExtension(extensionId);

	if (!serialMonitor) {
		arduinoExtensionChannel.appendLine("Serial Monitor extension not found; prompting install.");
		const choice = await window.showInformationMessage(
			"Serial Monitor extension is recommended for monitoring after upload.",
			"Install Serial Monitor",
			"Ignore"
		);
		if (choice === "Install Serial Monitor") {
			try {
				await commands.executeCommand("workbench.extensions.installExtension", extensionId);
				arduinoExtensionChannel.appendLine("Serial Monitor extension installed; attempting activation.");
				serialMonitor = extensions.getExtension(extensionId);
				if (serialMonitor && !serialMonitor.isActive) {
					await serialMonitor.activate();
					arduinoExtensionChannel.appendLine("Serial Monitor extension activated successfully.");
				}
			} catch (err: any) {
				arduinoExtensionChannel.appendLine(`Serial Monitor install/activation failed; continuing without it: ${err?.message ?? err}`);
			}
		}
		return;
	}

	if (!serialMonitor.isActive) {
		try {
			await serialMonitor.activate();
			arduinoExtensionChannel.appendLine("Serial Monitor extension activated successfully.");
		} catch (err: any) {
			arduinoExtensionChannel.appendLine(`Serial Monitor activation failed; continuing without it: ${err?.message ?? err}`);
			const retry = await window.showInformationMessage(
				"Serial Monitor failed to activate.",
				"Retry Activate",
				"Ignore"
			);
			if (retry === "Retry Activate") {
				try {
					await serialMonitor.activate();
					arduinoExtensionChannel.appendLine("Serial Monitor extension activated on retry.");
				} catch (innerErr: any) {
					arduinoExtensionChannel.appendLine(`Serial Monitor retry activation failed: ${innerErr?.message ?? innerErr}`);
				}
			}
		}
	}
}

function isWithin(root: string, candidate: string) {
	const relative = path.relative(root, candidate);
	return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

export async function activate(context: ExtensionContext) {
	let aiReady = false;
	let aiRevision = 0;
	let aiCompileRevision: { revision: number; relativePath?: string } = { revision: 0 };
	let aiCompileOutput: string | undefined;
	const activeSketchPath = () => workspace.workspaceFolders?.[0]?.uri.scheme === 'file'
		? workspace.workspaceFolders[0].uri.fsPath : undefined;
	const compileLogs = new CompileLogStore();
	const profileEditor = new ProfileEditor();
	const firmwareAnalyzer = new FirmwareAnalyzer();
	const firmwareHistory = new FirmwareTestHistory();
	const aiHandler = createAiOperationHandler({
		compileLogs, firmwareAnalyzer, firmwareHistory, firmwareWritesEnabled,
		profileEditor, isProfileEditBusy: () => arduinoCLI.isProfileEditBusy(),
		profileEdited: () => sendBuildProfiles(),
		firmwareTests: (...args) => arduinoCLI.firmwareTestsForAssistant(...args),
		isTrusted: () => workspace.isTrusted,
		activeSketchPath,
		isReady: () => aiReady,
		inspect: inspectProject,
		cliInfo: () => ({ executable: arduinoCLI?.arduinoCLIPath ?? '', version: arduinoCLI?.getCLIStatus().VersionString ?? '' }),
		hasUnsavedSketchDocuments: (root) => workspace.textDocuments.some((document) =>
			document.isDirty && document.uri.scheme === 'file' && isWithin(root, document.uri.fsPath)),
		revision: () => aiRevision,
		unsavedCompileInput: (target) => findUnsavedCompileInput(target, workspace.textDocuments),
		compileRevision: () => aiCompileRevision,
		compile: async (target, signal, progress, checkCurrent) => {
			aiCompileOutput = target.resolvedProfile ? path.dirname(target.buildPath) : target.buildPath;
			try { return await arduinoCLI.compileForAssistant(target, signal, progress, checkCurrent, compileLogs); }
			finally { aiCompileOutput = undefined; }
		},
		createProfile: async (target, request, signal, progress, assertCurrent) => {
			aiCompileOutput = target.buildPath;
			try {
				const result = await arduinoCLI.createBuildProfileForAssistant(target, request, signal, progress, assertCurrent);
				if (result.status === 'success') {
					try { sendBuildProfiles(); } catch { result.notes.push('The profile was saved; reopen Arduino Home to refresh the profile list.'); }
				}
				return result;
			} finally { aiCompileOutput = undefined; }
		},
		duplicateProfile: async (target, request, signal, progress, assertCurrent) => {
			const result = await arduinoCLI.duplicateBuildProfileForAssistant(target, request, signal, progress, assertCurrent);
			if (result.status === 'success') {
				try { sendBuildProfiles(); } catch { result.notes.push('The profile was saved; reopen Arduino Home to refresh the profile list.'); }
			}
			return result;
		},
		selectProfile: async (target, request, signal, progress, assertCurrent) => {
			const result = await arduinoCLI.selectBuildProfileForAssistant(target, request, signal, progress, assertCurrent);
			refreshSelectedBuildProfile(result);
			return result;
		},
		discover: (kind, signal) => arduinoCLI.discoverForAssistant(kind, signal),
		query: (query, signal) => arduinoCLI.queryForAssistant(query, signal),
		decode: (target, log, signal, progress) => arduinoCLI.decodeBacktraceForAssistant(target, log, signal, progress),
		capture: (target, request, signal, progress, assertCurrent) => arduinoCLI.captureSerialForAssistant(target, request, signal, progress, assertCurrent),
		resetCapture: (target, request, signal, progress, assertCurrent) => arduinoCLI.resetAndCaptureSerialForAssistant(target, request, signal, progress, assertCurrent),
		captureCompleted: (original, result) => arduinoCLI.publishCaptureResultForAssistant(original, result),
		startMonitor: (target, request, signal, progress, assertCurrent) => arduinoCLI.startSerialMonitorForAssistant(target, request, signal, progress, assertCurrent),
		stopMonitor: (target, request, signal, progress, assertCurrent) => arduinoCLI.stopSerialMonitorForAssistant(target, request, signal, progress, assertCurrent),
		upload: (target, request, signal, progress, assertCurrent) => arduinoCLI.uploadForAssistant(target, request, signal, progress, assertCurrent),
		install: (target, library, version, signal, progress, assertCurrent) => arduinoCLI.installLibraryForAssistant(
			target, library, version, signal, progress, assertCurrent, (inventory, outdated) => {
				VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLED, errorMessage: '', payload: JSON.stringify(inventory ?? null) });
				if (outdated !== undefined) {
					VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CLI_UPDATE_INDEX, errorMessage: '', payload: JSON.stringify(outdated) });
				}
				if (inventory === undefined) {
					VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CLI_BOARD_EXAMPLES, errorMessage: '', payload: 'null' });
				}
			}),
		installPlatform: (target, platform, version, signal, progress, assertCurrent) => arduinoCLI.installPlatformForAssistant(
			target, platform, version, signal, progress, assertCurrent, (inventory) => {
				if (!inventory) {
					VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CLI_BOARD_EXAMPLES, errorMessage: '', payload: 'null' });
				}
				const updates = [
					[ARDUINO_MESSAGES.CLI_CORE_SEARCH, inventory?.platforms],
					[ARDUINO_MESSAGES.CLI_BOARD_SEARCH, inventory?.boards],
					[ARDUINO_MESSAGES.CLI_UPDATE_INDEX, inventory?.outdated],
				] as const;
				for (const [command, payload] of updates) {
					if (!inventory || payload !== undefined) {
						VueWebviewPanel.sendMessage({ command, errorMessage: '', payload: JSON.stringify(payload ?? null) });
					}
				}
			}),
	});
	const aiConnection = registerAiConnection(context, {
		handler: aiHandler,
		ready: () => aiReady,
		activeSketchPath,
		onStateChanged: (state) => {
			if (state.status !== 'ready') { compileLogs.clear(); profileEditor.clear(); firmwareAnalyzer.clear(); firmwareHistory.clear(); }
			if (VueWebviewPanel.currentPanel) {
				VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.AI_GET_STATE, payload: state, errorMessage: '' });
			}
		},
	});
	context.subscriptions.push(aiConnection);
	const onAiInputChanged = (uri: Uri, contentChanged = true) => {
		const root = activeSketchPath();
		if (uri.scheme !== 'file' || !root || !isWithin(root, uri.fsPath) || (aiCompileOutput && isWithin(aiCompileOutput, uri.fsPath))) {
			return;
		}
		const relativePath: string = path.relative(root, uri.fsPath);
		const parts = relativePath.toLowerCase().split(path.sep);
		if (parts.includes('.git') || parts.includes('node_modules')) { return; }

		const source = isAiBuildSource(relativePath);
		const metadataPath = process.platform === 'win32' ? relativePath.toLowerCase() : relativePath;
		const sketchYaml = metadataPath === 'sketch.yaml';
		if (source || sketchYaml || metadataPath === path.join('.vscode', 'arduino.json')) { aiRevision++; }

		// Arduino JSON is resolved into a fixed compile command. Compare its effective
		// settings in the compile guard so port and monitor writes can pass.
		if (contentChanged && (sketchYaml || (source && !parts.includes('.vscode')))) {
			aiCompileRevision = { revision: aiCompileRevision.revision + 1, relativePath };
		}
	};

	// VS Code only checks workspaceContains when opening a folder. Keep CLI setup,
	// Serial Monitor and build invalidation dormant in unrelated workspaces.
	let startup: Promise<boolean> | undefined;
	const ensureReady = () => startup ??= initializeArduino(context).then(async ready => {
		if (!ready) { return false; }
		const aiInputWatcher = workspace.createFileSystemWatcher(AI_INPUT_GLOB);
		context.subscriptions.push(aiInputWatcher, aiInputWatcher.onDidChange(onAiInputChanged), aiInputWatcher.onDidCreate(onAiInputChanged), aiInputWatcher.onDidDelete(onAiInputChanged));
		context.subscriptions.push(workspace.onDidChangeTextDocument((event) => onAiInputChanged(event.document.uri, event.contentChanges.length > 0)));
		files.watchSources();
		aiReady = true;
		await aiConnection.refresh();
		return true;
	});
	const files = watchProjectFiles(context, ensureReady, () => aiConnection.refresh());
	registerArduinoCommands(context, ensureReady);
	disableProjectActions();
	context.subscriptions.push(window.registerTreeDataProvider('quickAccessView', quickAccessProvider));

	context.subscriptions.push(
		window.registerWebviewPanelSerializer('vueWebview', {
			async deserializeWebviewPanel(webviewPanel) {
				if (await ensureReady()) {
					VueWebviewPanel.restore(webviewPanel, context);
				} else {
					webviewPanel.dispose();
				}
			}
		})
	);

	context.subscriptions.push(vsCommandAddSubfolderToWorkspace());

	compileOutputView = new CliOutputView(context);
	compileOutputProvider = window.registerWebviewViewProvider(CliOutputView.viewType, compileOutputView);
	context.subscriptions.push(compileOutputView, compileOutputProvider);
	aiSerialCaptureView = new AiSerialCaptureView(context);
	context.subscriptions.push(aiSerialCaptureView,
		window.registerWebviewViewProvider(AiSerialCaptureView.viewType, aiSerialCaptureView),
		commands.registerCommand('arduinoMakerWorkshop.showAiSerialCapture', () => aiSerialCaptureView.show()));

	await files.watchFolder();
}

function watchProjectFiles(context: ExtensionContext, ensureReady: () => Promise<boolean>, refreshAi: () => Promise<void>) {
	let watcher: FileSystemWatcher | undefined;
	let watchingSources = false;
	let lastSketch: ARDUINO_ERRORS | string | undefined;
	const inProject = (uri: Uri) => {
		const root = workspace.workspaceFolders?.[0]?.uri;
		return root && root.scheme === uri.scheme && root.authority === uri.authority && isWithin(root.fsPath, uri.fsPath);
	};

	// VS Code can report the same rename through both Explorer and the filesystem.
	// A rapid delete/recreate can also arrive as one change event. Compare the
	// resulting state, including the name displayed for a mismatched sketch.
	const sketchState = () => {
		const { status, sketchName } = arduinoProject.getStatus();
		return status === ARDUINO_ERRORS.WRONG_FOLDER_NAME ? sketchName : status;
	};

	const invalidateBuild = () => {
		arduinoCLI.setBuildResult(false);
		updateStateCompileUpload();
	};
	const onFilesChanged = async (uris: readonly Uri[]) => {
		const folder = workspace.workspaceFolders?.[0];
		if (!folder) { return; }
		const files = uris.filter(inProject);
		const rootSketch = files.some(uri => [ARDUINO_SKETCH_EXTENSION, '.pde'].includes(path.extname(uri.fsPath).toLowerCase())
			&& path.relative(folder.uri.fsPath, path.dirname(uri.fsPath)) === '');
		if (!watchingSources && (!rootSketch || !await ensureReady())) { return; }
		if (folder.uri.toString() !== workspace.workspaceFolders?.[0]?.uri.toString()) { return; }
		if (files.some(uri => isWatchedExtension(uri.fsPath))) { invalidateBuild(); }
		if (!rootSketch) { return; }

		const current = sketchState();
		if (current !== lastSketch) {
			lastSketch = current;
			void refreshAi();
			if (VueWebviewPanel.currentPanel) { VueWebviewPanel.refreshActiveProject(); }
		} else if (files.some(uri => uri.fsPath.endsWith('.pde'))) {
			// The AI connection also accepts legacy .pde sketches.
			void refreshAi();
		}
	};

	const watchFolder = async () => {
		watcher?.dispose();
		const folder = workspace.workspaceFolders?.[0];
		if (!folder) { return; }
		watcher = workspace.createFileSystemWatcher(new RelativePattern(folder, watchingSources ? watchedGlob : '*.{ino,pde}'));
		watcher.onDidCreate(uri => onFilesChanged([uri]));
		watcher.onDidDelete(uri => onFilesChanged([uri]));
		watcher.onDidChange(uri => onFilesChanged([uri]));
		if (watchingSources) { return; }

		// Scan only the root, after subscribing so a file created during startup isn't missed.
		try {
			const entries = await workspace.fs.readDirectory(folder.uri);
			const hasProject = entries.some(([name, type]) => (type & FileType.Directory) === 0
				&& (name === YAML_FILENAME || /\.(ino|pde)$/.test(name)));
			if (!hasProject) {
				if (!entries.some(([name]) => name === '.vscode')) { return; }
				const config = await workspace.fs.stat(Uri.joinPath(folder.uri, '.vscode', 'arduino.json'));
				if (!(config.type & FileType.File)) { return; }
			}
		} catch {
			// The folder or its optional .vscode/arduino.json file may not exist.
			return;
		}
		if (folder.uri.toString() === workspace.workspaceFolders?.[0]?.uri.toString()) { await ensureReady(); }
	};
	context.subscriptions.push(
		new Disposable(() => watcher?.dispose()),
		workspace.onDidCreateFiles(event => onFilesChanged(event.files)),
		workspace.onDidDeleteFiles(event => onFilesChanged(event.files)),
		workspace.onDidRenameFiles(event => onFilesChanged(event.files.flatMap(file => [file.oldUri, file.newUri]))),
		workspace.onDidChangeWorkspaceFolders(() => {
			void watchFolder();
			if (!watchingSources) { return; }
			arduinoProject.readConfiguration();
			arduinoYaml.refreshProjectState();
			arduinoCLI.setBuildResult(false);
			checkYamlStatus();
			lastSketch = sketchState();
			VueWebviewPanel.refreshActiveProject();
		})
	);
	const watchSources = () => {
		watchingSources = true;
		lastSketch = sketchState();
		void watchFolder();
		context.subscriptions.push(workspace.onDidChangeTextDocument(event => {
			if (event.contentChanges.length && inProject(event.document.uri)
				&& isWatchedExtension(event.document.uri.fsPath)) { invalidateBuild(); }
		}));
	};
	return { watchFolder, watchSources };
}

async function initializeArduino(context: ExtensionContext): Promise<boolean> {
	arduinoProject = new ArduinoProject();
	arduinoYaml = new SketchProfileManager();
	void ensureSerialMonitorAvailable();
	arduinoCLI = new ArduinoCLI(context);
	if (!await arduinoCLI.isCLIReady()) {
		arduinoProject.setStatus(ARDUINO_ERRORS.CLI_NOT_WORKING);
		arduinoExtensionChannel.appendLine(arduinoCLI.lastCLIError() || 'Arduino CLI is not available');
		return false;
	}
	if (!await arduinoCLI.isConfigReady()) {
		arduinoProject.setStatus(ARDUINO_ERRORS.CONFIG_FILE_PROBLEM);
		arduinoExtensionChannel.appendLine(arduinoCLI.lastCLIError() || 'Arduino CLI configuration is not valid');
		return false;
	}
	await verifyUserDirectorySetting();
	checkYamlStatus();

	compileStatusBarItem.text = compileStatusBarNotExecuting;
	compileStatusBarItem.command = compileCommandName;
	context.subscriptions.push(compileStatusBarItem);

	uploadStatusBarItem.text = uploadStatusBarNotExecuting;
	uploadStatusBarItem.command = uploadCommandName;
	context.subscriptions.push(uploadStatusBarItem);

	profileStatusBarItem.text = "$(symbol-array) Profiles";
	profileStatusBarItem.tooltip = "Select a profile";
	profileStatusBarItem.command = profileCommandName;
	context.subscriptions.push(profileStatusBarItem);

	updateStateCompileUpload();
	watchSketchYamlFile(context);
	// Listening to theme change events
	context.subscriptions.push(window.onDidChangeActiveColorTheme(colorTheme => changeTheme(colorTheme.kind)));

	context.subscriptions.push(workspace.onDidChangeConfiguration((event) => {
		// Check if the `arduinoMakerWorkshop.arduinoCLI.executable` setting has changed
		if (debounceTimeout) {
			clearTimeout(debounceTimeout);
		}

		debounceTimeout = setTimeout(async () => {
			if (event.affectsConfiguration('arduinoMakerWorkshop.arduinoCLI.executable')) {
				if (await arduinoCLI.isCLIReady()) {
					arduinoExtensionChannel.appendLine(`Arduino CLI is ready, path: ${arduinoCLI.arduinoCLIPath}`);
					window.showInformationMessage(`Arduino CLI executable changed to: ${arduinoCLI.arduinoCLIPath}`);
				}
			} else {
				arduinoExtensionChannel.appendLine(`${arduinoCLI.lastCLIError()}`);
			}

			if (event.affectsConfiguration('arduinoMakerWorkshop.arduinoCLI.installPath')) {
				if (await arduinoCLI.isCLIReady()) {
					arduinoExtensionChannel.appendLine(`Arduino CLI is ready, path: ${arduinoCLI.arduinoCLIPath}`);
					window.showInformationMessage(`Arduino CLI executable changed to: ${arduinoCLI.arduinoCLIPath}`);
				} else {
					arduinoExtensionChannel.appendLine(`${arduinoCLI.lastCLIError()}`);
				}
			}
			if (event.affectsConfiguration('arduinoMakerWorkshop.arduinoCLI.userDirectory')) {
				changeUserDirectory();
			}
			if (
				event.affectsConfiguration('arduinoMakerWorkshop.arduinoCLI.networkConnectionTimeoutEnabled') ||
				event.affectsConfiguration('arduinoMakerWorkshop.arduinoCLI.networkConnectionTimeoutValue')
			) {
				await arduinoCLI.syncNetworkConnectionTimeoutSetting();
			}
		}, 500);
	}));

	return true;
}

function checkYamlStatus() {
	arduinoYaml.getYaml(); // This will check if the YAML file has errors
	const errors = arduinoYaml.getLastError();
	if (errors) {
		arduinoExtensionChannel.appendLine(`The ${YAML_FILENAME} file has errors : ${errors}`);
	}
	const yamlStatus = arduinoYaml.status();
	switch (yamlStatus) {
		case PROFILES_STATUS.ACTIVE:
			arduinoExtensionChannel.appendLine(`A ${YAML_FILENAME} file is active`);
			break;
		case PROFILES_STATUS.INACTIVE:
			arduinoExtensionChannel.appendLine(`A ${YAML_FILENAME} file is inactive`);
			break;
		case PROFILES_STATUS.NOT_AVAILABLE:
			arduinoExtensionChannel.appendLine(`No ${YAML_FILENAME} found`);
			break;
		default:
			arduinoExtensionChannel.appendLine(`Uknown yaml status ${yamlStatus}`);
			break;
	}
}

function watchSketchYamlFile(context: ExtensionContext) {
	const watcherPattern = `**/{${YAML_FILENAME},${YAML_FILENAME_INACTIVE}}`;
	const sketchYamlWatcher = workspace.createFileSystemWatcher(watcherPattern);

	let debounceTimer: NodeJS.Timeout | null = null;

	function debouncedSendBuildProfiles() {
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			sendBuildProfiles();
			debounceTimer = null;
		}, 200); // 200-500ms debounce is usually enough
	}

	const changeDisposable = sketchYamlWatcher.onDidChange((uri) => {
		// arduinoExtensionChannel.appendLine(`sketch.yaml changed: ${uri.fsPath}`);
		debouncedSendBuildProfiles();
	});

	const createDisposable = sketchYamlWatcher.onDidCreate((uri) => {
		// arduinoExtensionChannel.appendLine(`sketch.yaml created: ${uri.fsPath}`);
		debouncedSendBuildProfiles();
	});

	const deleteDisposable = sketchYamlWatcher.onDidDelete((uri) => {
		// arduinoExtensionChannel.appendLine(`sketch.yaml deleted: ${uri.fsPath}`);
		debouncedSendBuildProfiles();
	});

	context.subscriptions.push(
		sketchYamlWatcher,
		changeDisposable,
		createDisposable,
		deleteDisposable
	);
}

async function verifyUserDirectorySetting() {
	const userDirectory = await arduinoCLI.getConfigUserDirectory();
	if (userDirectory) {
		arduinoExtensionChannel.appendLine(`User directory is: ${userDirectory}`);
		const config = workspace.getConfiguration('arduinoMakerWorkshop.arduinoCLI');
		const currentValue = config.get<string>('userDirectory', '');
		// Only update if the current value is different
		if (currentValue.trim() !== userDirectory.trim()) {
			await config.update('userDirectory', userDirectory, ConfigurationTarget.Global);
			arduinoExtensionChannel.appendLine(`User directory setting updated to: ${userDirectory}`);
		}
	}
}

export function shouldDetectPorts(): boolean {
	const config = workspace.getConfiguration('arduinoMakerWorkshop');
	const disableAutoPortDetection = config.get<boolean>('disableAutoPortDetection', false);

	// Only disable port detection on Windows if the setting is enabled
	if (os.platform() === 'win32' && disableAutoPortDetection) {
		return false; // Skip port detection
	}

	return true; // Proceed with port detection
}

export function shouldCheckForUpdates(): boolean {
	const config = workspace.getConfiguration('arduinoMakerWorkshop');
	const disableAutoUpdateChecks = config.get<boolean>('disableAutoUpdateChecks', false);
	return !disableAutoUpdateChecks;
}

async function changeUserDirectory() {
	const config = workspace.getConfiguration('arduinoMakerWorkshop.arduinoCLI');
	const userDirectory = config.get<string>('userDirectory', '');
	if (userDirectory.trim().length > 0) {
		const currentUserDirectory = await arduinoCLI.getConfigUserDirectory();
		if (currentUserDirectory.trim() === userDirectory.trim()) {
			return;
		}
		if (VueWebviewPanel.currentPanel) {
			VueWebviewPanel.currentPanel.dispose();
			VueWebviewPanel.currentPanel = undefined;
		}
		arduinoCLI.setConfigUserDirectory(userDirectory);
		arduinoCLI.clearLibraryCache();
		window.showInformationMessage(`User directory set to: ${userDirectory}`);
	}
}

function isWatchedExtension(filePath: string): boolean {
	return !isIgnoredPath(filePath) && watchedExtensions.some((ext) => filePath.endsWith(ext));
}

function isIgnoredPath(filePath: string): boolean {
	if (arduinoProject.isInOutputDirectory(filePath)) {
		return true;
	}
	const normalizedPath = path.normalize(filePath);
	const ignoredSegments = [".git", ".vscode", "node_modules"];
	return ignoredSegments.some((segment) => normalizedPath.includes(`${path.sep}${segment}${path.sep}`));
}

export function changeTheme(themeKind: ColorThemeKind) {
	if (VueWebviewPanel.currentPanel) {
		switch (themeKind) {
			case ColorThemeKind.Dark:
				VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CHANGE_THEME_COLOR, errorMessage: "", payload: THEME_COLOR.dark });
				break;
			case ColorThemeKind.Light:
				VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CHANGE_THEME_COLOR, errorMessage: "", payload: THEME_COLOR.light });
				break;
			case ColorThemeKind.HighContrast:
				VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CHANGE_THEME_COLOR, errorMessage: "", payload: THEME_COLOR.highContrast });
				break;
		}
	}
}
export function updateStateCompileUpload() {
	arduinoProject.readConfiguration();
	if (arduinoProject.isFolderArduinoProject() === ARDUINO_ERRORS.NO_ERRORS) {

		if (arduinoYaml.status() == PROFILES_STATUS.ACTIVE) {
			quickAccessProvider.setTooltip(primaryCompileTitle, `Compile profile ${arduinoProject.getCompileProfile()}`);
			quickAccessProvider.setTooltip(primaryCompileCleanTitle, `Compile (clean) profile ${arduinoProject.getCompileProfile()}`);
			quickAccessProvider.setTooltip(primaryUploadTitle, `Upload ${arduinoProject.getCompileProfile()} to the board`);
			uploadStatusBarItem.tooltip = `Upload ${arduinoProject.getCompileProfile()} to the board`;
			compileStatusBarItem.tooltip = `Compile profile ${arduinoProject.getCompileProfile()}`;
			quickAccessProvider.showItem(profileDeactivateCommandName)
			quickAccessProvider.hideItem(profileActivateCommandName)
			updateProfileStatusBarText();

		} else {
			if (arduinoYaml.status() === PROFILES_STATUS.INACTIVE) {
				quickAccessProvider.hideItem(profileDeactivateCommandName)
				quickAccessProvider.showItem(profileActivateCommandName)
				quickAccessProvider.setTooltip(primaryCompileTitle, `Compile the current sketch`);
				quickAccessProvider.setTooltip(primaryCompileCleanTitle, `Compile (clean) the current sketch`);
				quickAccessProvider.setTooltip(primaryUploadTitle, `Upload to the board`);
				compileStatusBarItem.tooltip = `Compile the current sketch`;
				uploadStatusBarItem.tooltip = "Upload to the board";
			} else {
				quickAccessProvider.hideItem(profileDeactivateCommandName)
				quickAccessProvider.hideItem(profileActivateCommandName)
				quickAccessProvider.setTooltip(primaryCompileTitle, `Compile the current sketch`);
				quickAccessProvider.setTooltip(primaryCompileCleanTitle, `Compile (clean) the current sketch`);
				quickAccessProvider.setTooltip(primaryUploadTitle, `Upload to the board`);
				compileStatusBarItem.tooltip = `Compile the current sketch`;
				uploadStatusBarItem.tooltip = "Upload to the board";
			}
		}

		if (arduinoProject.isCompileReady()) {
			quickAccessProvider.enableItem(primaryCompileTitle);
			quickAccessProvider.enableItem(primaryCompileCleanTitle);
			quickAccessProvider.enableItem(primaryUploadTitle);
			compileStatusBarItem.show();
			uploadStatusBarItem.show();
			if (arduinoYaml.getLastError()) {
				profileStatusBarItem.hide();
			} else {
				if (arduinoYaml.status() === PROFILES_STATUS.ACTIVE) {
					updateProfileStatusBarText()
					profileStatusBarItem.show();
				} else {
					profileStatusBarItem.hide();
				}
			}

		} else {
			quickAccessProvider.disableItem(primaryCompileTitle);
			quickAccessProvider.disableItem(primaryCompileCleanTitle);
			quickAccessProvider.disableItem(primaryUploadTitle);
			compileStatusBarItem.hide();
			uploadStatusBarItem.hide();
			profileStatusBarItem.hide();
		}
	} else {
		disableProjectActions();
	}
}

function disableProjectActions() {
	uploadStatusBarItem.hide();
	compileStatusBarItem.hide();
	profileStatusBarItem.hide();
	quickAccessProvider.disableItem(primaryCompileTitle);
	quickAccessProvider.disableItem(primaryCompileCleanTitle);
	quickAccessProvider.disableItem(primaryUploadTitle);
	quickAccessProvider.hideItem(profileDeactivateCommandName)
	quickAccessProvider.hideItem(profileActivateCommandName)
}

export function openExample(examplePath: string) {
	const uriPath = Uri.file(examplePath);
	commands.executeCommand('vscode.openFolder', uriPath, { forceNewWindow: true });
}

export function loadArduinoConfiguration(): boolean {

	const projectError = arduinoProject.isFolderArduinoProject();
	if (projectError !== ARDUINO_ERRORS.NO_ERRORS) {
		let message: string = "";
		switch (projectError) {
			case ARDUINO_ERRORS.NO_INO_FILES:
				message = "No sketch file (.ino) found";
				break;
			case ARDUINO_ERRORS.WRONG_FOLDER_NAME:
				message = "Folder and sketch name mismatch";
				break;
			case ARDUINO_ERRORS.NO_WORKSPACE:
				message = "Open a folder before using Arduino Maker Workshop";
				break;
			default:
				break;
		}
		if (message) {
			window.showErrorMessage(message);
		}
		return false;
	} else {
		if (!arduinoProject.readConfiguration()) {
			window.showErrorMessage('Arduino Configuration Error');
			return false;
		}
	}
	return true;
}

export function compile(
	clean: boolean = false,
	createBuildProfile = false
): Promise<string> {
	if (!arduinoProject.readConfiguration()) {
		window.showErrorMessage('Arduino configuration is invalid. Repair .vscode/arduino.json before compiling.');
		return Promise.resolve('');
	}
	if (!arduinoProject.isCompileReady()) {
		window.showErrorMessage('Select a board first before compiling');
		return Promise.resolve("");
	}
	// Notify webview that compile started
	VueWebviewPanel.sendMessage({
		command: ARDUINO_MESSAGES.COMPILE_IN_PROGRESS,
		errorMessage: "",
		payload: "Compile in progress"
	});

	return arduinoCLI.compile(clean, createBuildProfile)
		.then((output: string) => {
			return output;
		})
		.catch((output) => {
			return output;
		})
		.finally(() => {
			// Always notify webview compile finished
			VueWebviewPanel.sendMessage({
				command: ARDUINO_MESSAGES.COMPILE_IN_PROGRESS,
				errorMessage: "",
				payload: ""
			});
		});
}


function registerArduinoCommands(context: ExtensionContext, ensureReady: () => Promise<boolean>) {
	const register = (name: string, run: () => unknown) => {
		context.subscriptions.push(commands.registerCommand(name, async () => {
			if (await ensureReady()) { return run(); }
			window.showErrorMessage(arduinoCLI.lastCLIError() || 'Arduino CLI setup failed.');
		}));
	};
	register('extension.openVueWebview', () => VueWebviewPanel.render(context));
	register(compileCommandName, () => compile(false));
	register('compile.clean', () => compile(true));
	register(uploadCommandName, vsCommandUpload);
	register(profileCommandName, vsCommandProfile);
	register(profileActivateCommandName, vsCommandActivateBuildProfiles);
	register(profileDeactivateCommandName, vsCommandDeactivateBuildProfiles);
	register(decodeBacktraceCommandName, () => vsCommandDecodeBacktrace(context));
	register(clearCacheCommandName, vsCommandClearCache);
}

async function vsCommandUpload() {
	switch (arduinoProject.isUploadReady()) {
		case UPLOAD_READY_STATUS.READY:
			await arduinoCLI.upload();
			break;
		case UPLOAD_READY_STATUS.NO_PORT:
			window.showErrorMessage("No port is selected for upload");
			break;
		case UPLOAD_READY_STATUS.LAST_COMPILE_FAILED:
			await compile();
			if (arduinoProject.isUploadReady() == UPLOAD_READY_STATUS.READY) {
				await arduinoCLI.upload();
			}
			break;
		default:
			window.showErrorMessage("Cannot assess upload readiness, please recompile clean");
			break;
	}
}

function refreshSelectedBuildProfile(result: ProfileSelectionResult): void {
	if (result.status !== 'success') { return; }
	try {
		if (!arduinoProject.readConfiguration()
			|| path.relative(arduinoProject.getarduinoConfigurationPath(), result.configurationPath) !== ''
			|| arduinoProject.getCompileProfile() !== result.profileName) {
			throw new Error('The saved profile selection could not be refreshed.');
		}
		VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO, errorMessage: '', payload: arduinoProject.getArduinoConfiguration() });
		sendBuildProfiles();
	} catch {
		result.notes.push('The profile selection was saved; reopen Arduino Home to refresh its displayed selection.');
	}
}

function updateProfileStatusBarText() {
	const profiles = arduinoYaml.listProfiles() || [];
	const selected = arduinoProject.getCompileProfile();
	// A passive refresh must not persist a new selection when profiles are added,
	// removed, or edited. Selection changes belong to the explicit Home/quick-pick actions.
	const profile = selected && (selected === 'default_profile' || profiles.includes(selected)) ? selected : '<none>';
	profileStatusBarItem.text = `$(symbol-array) ${profile}`;
}
async function vsCommandProfile() {
	const profiles = arduinoYaml.listProfiles(); // assuming this returns string[] or an array of profile names

	if (!profiles || profiles.length === 0) {
		window.showWarningMessage('No compile profiles available.');
		return;
	}

	const selected = await window.showQuickPick(profiles, {
		title: 'Select a Compile Profile',
		placeHolder: 'Choose a build profile to use for compilation',
	});

	if (!selected) {
		return; // user cancelled
	}

	arduinoYaml.setProfileStatus(PROFILES_STATUS.ACTIVE);
	arduinoProject.setCompileProfile(selected); // Assuming this sets it internally
	VueWebviewPanel.sendMessage({
		command: ARDUINO_MESSAGES.SET_COMPILE_PROFILE,
		errorMessage: '',
		payload: selected,
	});

	updateStateCompileUpload();
	window.showInformationMessage(`Profile set to ${selected}`);
}

async function vsCommandActivateBuildProfiles() {
	activateBuildProfiles();
	window.showInformationMessage("Build Profiles activated");
}
export function activateBuildProfiles(): void {
	arduinoYaml.setProfileStatus(PROFILES_STATUS.ACTIVE);
	const profiles = arduinoYaml.listProfiles() || [];
	const selected = arduinoProject.getCompileProfile();
	// Explicit activation retains the manual workflow's initial selection. A
	// passive file refresh or assistant profile save must never invoke this helper.
	if (profiles.length && (!selected || (selected !== 'default_profile' && !profiles.includes(selected)))) {
		arduinoProject.setCompileProfile(profiles[0]);
		VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.SET_COMPILE_PROFILE, errorMessage: '', payload: profiles[0] });
	}
	updateStateCompileUpload();
}
async function vsCommandDeactivateBuildProfiles() {
	arduinoYaml.setProfileStatus(PROFILES_STATUS.INACTIVE);
	window.showInformationMessage("Build Profiles dactivated");
}

async function vsCommandDecodeBacktrace(context: ExtensionContext) {
	VueWebviewPanel.render(context);
	window.showInformationMessage("Paste the ESP32 crash log in the Backtrace Decoder.");
}

async function vsCommandClearCache() {
	arduinoCLI.clearCache();
	arduinoExtensionChannel.appendLine("Arduino CLI cache cleared.");
	window.showInformationMessage("Arduino CLI cache cleared.");

	if (VueWebviewPanel.currentPanel) {
		try {
			const [boards, cores, libraries, installed] = await Promise.all([
				arduinoCLI.getBoardsListAll(),
				arduinoCLI.searchCore(),
				arduinoCLI.searchLibrary(),
				arduinoCLI.searchLibraryInstalled()
			]);
			VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CLI_BOARD_SEARCH, errorMessage: "", payload: boards });
			VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CLI_CORE_SEARCH, errorMessage: "", payload: cores });
			VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CLI_LIBRARY_SEARCH, errorMessage: "", payload: libraries });
			VueWebviewPanel.sendMessage({ command: ARDUINO_MESSAGES.CLI_LIBRARY_INSTALLED, errorMessage: "", payload: installed });
		} catch (error) {
			arduinoExtensionChannel.appendLine("Failed to refresh cached data after clearing the cache.");
		}
	}
}

function vsCommandAddSubfolderToWorkspace(): Disposable {
	return commands.registerCommand(
		addSubfolderToWorkspaceCommandName,
		(selectedUri?: Uri) => {
			if (!selectedUri) {
				window.showErrorMessage(
					'Select a folder in the Explorer first.'
				);
				return;
			}

			const currentFolders = workspace.workspaceFolders ?? [];

			const alreadyFirst =
				currentFolders.length > 0 &&
				currentFolders[0].uri.toString() === selectedUri.toString();

			if (alreadyFirst) {
				window.showInformationMessage(
					`${path.basename(selectedUri.fsPath)} is already the active workspace folder.`
				);
				return;
			}

			const remainingFolders = currentFolders
				.filter(
					(folder) =>
						folder.uri.toString() !== selectedUri.toString()
				)
				.map((folder) => ({
					uri: folder.uri,
					name: folder.name
				}));

			const success = workspace.updateWorkspaceFolders(
				0,
				currentFolders.length,
				{
					uri: selectedUri,
					name: path.basename(selectedUri.fsPath)
				},
				...remainingFolders
			);

			if (success) {
				// This command can restart the extension host without closing the webview.
				// Close the panel only after VS Code accepts the workspace change.
				VueWebviewPanel.disposeCurrentPanel();
			} else {
				window.showErrorMessage(
					'Could not add the selected folder to the workspace.'
				);
			}
		}
	);
}

export function deactivate() {
	// Best-effort cleanup for extension-host restarts initiated outside this extension.
	VueWebviewPanel.disposeCurrentPanel();
}

