/**
 * HED Language Extension for VS Code
 * Launches the HED language server and provides HED language features.
 */

import * as path from 'node:path';
import {
	type ExtensionContext,
	MarkdownString,
	StatusBarAlignment,
	type StatusBarItem,
	Uri,
	window,
	workspace,
} from 'vscode';

import {
	LanguageClient,
	type LanguageClientOptions,
	type ServerOptions,
	State,
	TransportKind,
} from 'vscode-languageclient/node';
import { engineIndicator, type IndicatorState } from './engineIndicator.js';
import { semanticConsent } from './semanticConsent.js';

let client: LanguageClient;
let statusBarItem: StatusBarItem;
let engineStatusItem: StatusBarItem;

const SEMANTIC_SEARCH_PROMPT_KEY = 'hed.semanticSearchPromptShown';

/**
 * Sent by the server once per outage, when a request in remote mode was answered by the local engine
 * because the remote engine could not answer it.
 */
interface EngineFallback {
	url: string;
	reason: string;
	message: string;
}

/** The engine in effect, as the server decides it from the settings (`hed/engineMode`). */
interface EngineMode {
	mode: string;
	url: string;
}

/**
 * The engine in effect, as the server decides it, so that the extension and the server agree on every
 * value of the setting and a workspace `remote` that the server ignores never shows as remote.
 * Undefined until the server answers.
 */
async function engineMode(): Promise<EngineMode | undefined> {
	try {
		return await client.sendRequest<EngineMode>('hed/engineMode');
	} catch {
		return undefined;
	}
}

/** Whether the engine in effect is local. */
async function isLocalEngine(): Promise<boolean> {
	return (await engineMode())?.mode === 'local';
}

/** What the engine indicator shows: the engine last read from the server, and a fallback notice. */
const indicator: IndicatorState = {};
/** Counts calls of `showEngine`, so the answer of an older call never overwrites a newer one. */
let indicatorGeneration = 0;

/** Whether two answers of `hed/engineMode` name the same engine in effect. */
function sameEngine(a: IndicatorState['engine'], b: IndicatorState['engine']): boolean {
	return a?.mode === b?.mode && a?.url === b?.url;
}

/** Draw the engine indicator from its state. */
function renderEngine(): void {
	const view = engineIndicator(indicator);
	engineStatusItem.text = view.text;
	engineStatusItem.tooltip = view.markdown ? new MarkdownString(view.tooltip) : view.tooltip;
	engineStatusItem.show();
}

/**
 * Read the engine in effect from the server and show it. When the server cannot say, the indicator
 * shows that the engine is unknown rather than an older state.
 */
async function showEngine(): Promise<void> {
	const generation = ++indicatorGeneration;
	const engine = await engineMode();
	if (generation !== indicatorGeneration) {
		return;
	}
	if (!sameEngine(engine, indicator.engine)) {
		// A fallback was about the earlier engine; the server starts its notices over on the same change.
		indicator.fallback = undefined;
	}
	indicator.engine = engine;
	renderEngine();
}

/**
 * The values of `hed.engine.mode` and `hed.engine.url` at each level, for the server, which lets a
 * workspace only lower the privacy risk: a workspace may choose `local`, but only the user's setting
 * or the default can choose `remote` or the URL.
 */
function engineLevels(scopeUri: string | undefined) {
	const config = workspace.getConfiguration('hed', scopeUri ? Uri.parse(scopeUri) : undefined);
	const levels = (key: string) => {
		const inspected = config.inspect(key);
		return {
			defaultValue: inspected?.defaultValue,
			globalValue: inspected?.globalValue,
			workspaceValue: inspected?.workspaceValue,
			workspaceFolderValue: inspected?.workspaceFolderValue,
		};
	};
	return { mode: levels('engine.mode'), url: levels('engine.url') };
}

/**
 * Whether `hed.enableSemanticSearch` is explicitly enabled at user, workspace, or folder scope.
 * Only an explicit `true` (via settings or the one-time prompt) allows the server to download the
 * ~600 MB local model in local mode, so the extension's `true` default never downloads silently.
 */
function localSemanticDownloadAllowed(scopeUri: string | undefined): boolean {
	const config = workspace.getConfiguration('hed', scopeUri ? Uri.parse(scopeUri) : undefined);
	const inspected = config.inspect<boolean>('enableSemanticSearch');
	return semanticConsent({
		levels: {
			globalValue: inspected?.globalValue,
			workspaceValue: inspected?.workspaceValue,
			workspaceFolderValue: inspected?.workspaceFolderValue,
		},
		promptShown: false,
		isLocal: true,
	}).localDownloadAllowed;
}

/**
 * Progress update from the server.
 */
interface ModelProgress {
	status: 'downloading' | 'loading' | 'ready' | 'error';
	message: string;
	progress?: number;
}

/**
 * Activate the extension.
 */
export function activate(context: ExtensionContext) {
	// Create status bar item for model download progress
	statusBarItem = window.createStatusBarItem(StatusBarAlignment.Left, 100);
	statusBarItem.name = 'HED Semantic Search';
	context.subscriptions.push(statusBarItem);

	// Status bar item that shows the engine in effect while the extension runs, and the fallback notice
	engineStatusItem = window.createStatusBarItem(StatusBarAlignment.Left, 99);
	engineStatusItem.name = 'HED Engine';
	engineStatusItem.command = {
		title: 'Open HED settings',
		command: 'workbench.action.openSettings',
		arguments: ['@ext:neuromechanist.hed-lsp'],
	};
	context.subscriptions.push(engineStatusItem);

	// Path to the server module
	const serverModule = context.asAbsolutePath(path.join('server', 'out', 'server.js'));

	// Server options - run the server as a Node module
	const serverOptions: ServerOptions = {
		run: {
			module: serverModule,
			transport: TransportKind.ipc,
		},
		debug: {
			module: serverModule,
			transport: TransportKind.ipc,
			options: {
				execArgv: ['--nolazy', '--inspect=6009'],
			},
		},
	};

	// Client options - register for JSON and TSV files
	const clientOptions: LanguageClientOptions = {
		documentSelector: [
			{ scheme: 'file', language: 'json' },
			{ scheme: 'file', pattern: '**/*.tsv' },
		],
		synchronize: {
			// Watch for configuration changes
			configurationSection: 'hed',
			// Watch for HED-related file changes
			fileEvents: [
				workspace.createFileSystemWatcher('**/*_events.json'),
				workspace.createFileSystemWatcher('**/dataset_description.json'),
				workspace.createFileSystemWatcher('**/*_events.tsv'),
			],
		},
		// The server keeps the schema files it downloads here, so later sessions load them without GitHub
		initializationOptions: { schemaCacheDir: path.join(context.globalStorageUri.fsPath, 'schemas') },
		// Output channel for debug messages
		outputChannelName: 'HED Language Server',
		middleware: {
			workspace: {
				// Every `hed` section the server reads carries the engine settings at each level.
				configuration: async (params, token, next) => {
					const values = await next(params, token);
					if (!Array.isArray(values)) {
						return values;
					}
					return values.map((value, index) => {
						const item = params.items[index];
						if (item?.section !== 'hed' || typeof value !== 'object' || value === null) {
							return value;
						}
						return {
							...value,
							engineLevels: engineLevels(item.scopeUri),
							localSemanticDownloadAllowed: localSemanticDownloadAllowed(item.scopeUri),
						};
					});
				},
			},
		},
	};

	// Create the language client
	client = new LanguageClient('hedLanguageServer', 'HED Language Server', serverOptions, clientOptions);

	// The indicator follows the server: every time it is running, after the start or a restart, the
	// engine is read again and a fallback notice of an earlier server is dropped.
	context.subscriptions.push(
		client.onDidChangeState((event) => {
			if (event.newState === State.Running) {
				indicator.fallback = undefined;
				showEngine();
			} else if (event.newState === State.Stopped) {
				indicator.engine = undefined;
				indicatorGeneration++;
				renderEngine();
			}
		}),
	);

	// Start the client (also launches the server)
	client.start().then(() => {
		// Listen for model progress notifications
		client.onNotification('hed/modelProgress', (progress: ModelProgress) => {
			handleModelProgress(progress);
		});
		client.onNotification('hed/engineFallback', (fallback: EngineFallback) => {
			handleEngineFallback(fallback);
		});
		client.onNotification('hed/engineRecovered', () => {
			indicator.fallback = undefined;
			showEngine();
		});

		// The semantic search model is downloaded only in local mode, so the download prompt is offered
		// only there, at startup or when the user switches to local mode.
		promptForSemanticSearch(context);
	});
	context.subscriptions.push(
		workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration('hed.engine')) {
				showEngine();
			}
			if (event.affectsConfiguration('hed.engine.mode')) {
				// In remote mode the server stops a model download, so its progress is no longer shown.
				isLocalEngine().then((local) => {
					if (!local) {
						statusBarItem.hide();
					}
				});
				promptForSemanticSearch(context);
			}
			if (event.affectsConfiguration('hed.enableSemanticSearch') && !localSemanticDownloadAllowed(undefined)) {
				// The server stops a model download when semantic search is no longer turned on, by the same rule.
				statusBarItem.hide();
			}
		}),
	);
}

/**
 * Show that the local engine answered because the remote engine could not. The server sends this
 * notification once per outage, and `hed/engineRecovered` when a whole call is answered again,
 * which restores the remote text; the details are in the HED Language Server output.
 */
function handleEngineFallback(fallback: EngineFallback): void {
	indicator.fallback = { url: fallback.url, message: fallback.message };
	renderEngine();
}

/**
 * Handle model download progress updates from the server.
 */
function handleModelProgress(progress: ModelProgress): void {
	switch (progress.status) {
		case 'downloading':
			statusBarItem.text = `$(sync~spin) HED: ${progress.message}`;
			statusBarItem.tooltip = 'Downloading semantic search model...';
			statusBarItem.show();
			break;
		case 'loading':
			statusBarItem.text = '$(sync~spin) HED: Loading model...';
			statusBarItem.tooltip = progress.message;
			statusBarItem.show();
			break;
		case 'ready':
			statusBarItem.text = '$(check) HED: Semantic search ready';
			statusBarItem.tooltip = 'Semantic search is ready to use';
			statusBarItem.show();
			// Hide after 5 seconds
			setTimeout(() => {
				statusBarItem.hide();
			}, 5000);
			window.showInformationMessage('HED semantic search model loaded successfully!');
			break;
		case 'error':
			statusBarItem.text = '$(error) HED: Model error';
			statusBarItem.tooltip = progress.message;
			statusBarItem.show();
			window.showErrorMessage(`HED semantic search error: ${progress.message}`);
			break;
	}
}

/**
 * Prompt user to enable semantic search in local mode if not explicitly configured and not yet shown.
 */
async function promptForSemanticSearch(context: ExtensionContext): Promise<void> {
	// In remote mode nothing is downloaded: completion uses the model only if it is already cached,
	// and suggestions ask the remote engine.
	const isLocal = await isLocalEngine();
	const config = workspace.getConfiguration('hed');
	const inspected = config.inspect<boolean>('enableSemanticSearch');
	const promptShown = context.globalState.get<boolean>(SEMANTIC_SEARCH_PROMPT_KEY, false);

	const consent = semanticConsent({
		levels: {
			globalValue: inspected?.globalValue,
			workspaceValue: inspected?.workspaceValue,
			workspaceFolderValue: inspected?.workspaceFolderValue,
		},
		promptShown,
		isLocal,
	});
	if (!consent.shouldPromptLocalDownload) {
		return;
	}

	// Mark prompt as shown
	await context.globalState.update(SEMANTIC_SEARCH_PROMPT_KEY, true);

	// Show the prompt
	const result = await window.showInformationMessage(
		'HED Annotation Tools can provide AI-powered semantic search for HED tags. This requires downloading a ~600MB model. Would you like to enable it?',
		'Enable',
		'Not Now',
		'Never Ask Again',
	);

	if (result === 'Enable') {
		await config.update('enableSemanticSearch', true, true);
		window.showInformationMessage('Semantic search enabled. Model download starting...');
	} else if (result === 'Never Ask Again') {
		// Already marked as shown, nothing more to do
	}
	// 'Not Now' - they can enable later via settings
}

/**
 * Deactivate the extension.
 */
export function deactivate(): Thenable<void> | undefined {
	if (statusBarItem) {
		statusBarItem.dispose();
	}
	if (engineStatusItem) {
		engineStatusItem.dispose();
	}
	if (!client) {
		return undefined;
	}
	return client.stop();
}
