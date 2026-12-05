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
	TransportKind,
} from 'vscode-languageclient/node';

let client: LanguageClient;
let statusBarItem: StatusBarItem;
let engineStatusItem: StatusBarItem;

const SEMANTIC_SEARCH_PROMPT_KEY = 'hed.semanticSearchPromptShown';

/** The privacy statement of the public engine, in the README. */
const PRIVACY_URL = 'https://github.com/hed-standard/hed-lsp#privacy-statement-of-the-public-engine';

/**
 * Sent by the server once per session, when a request in remote mode was answered by the local engine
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

/** The host of an engine URL, such as hedtools.org, or the URL itself when it cannot be parsed. */
function engineHost(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

/**
 * Show the engine in effect in the status bar, where it stays while the extension runs. A fallback
 * notice replaces it until the server says the engine answers again or the settings change.
 */
async function showEngine(): Promise<void> {
	const engine = await engineMode();
	if (!engine) {
		return;
	}
	if (engine.mode === 'remote') {
		engineStatusItem.text = `$(cloud) HED: ${engineHost(engine.url)}`;
		const tooltip = new MarkdownString(
			`HED engine: **remote**. The HED strings in the files you edit are sent to ${engine.url} for validation and tag suggestions. See the [privacy statement](${PRIVACY_URL}). Click to open the engine settings; set \`hed.engine.mode\` to \`local\` to keep them on this computer.`,
		);
		engineStatusItem.tooltip = tooltip;
	} else {
		engineStatusItem.text = '$(device-desktop) HED: local';
		engineStatusItem.tooltip =
			'HED engine: local. Validation and tag suggestions run on this computer, and no HED strings are sent anywhere. Click to open the engine settings.';
	}
	engineStatusItem.show();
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
		title: 'Open HED engine settings',
		command: 'workbench.action.openSettings',
		arguments: ['hed.engine'],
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
						return { ...value, engineLevels: engineLevels(item.scopeUri) };
					});
				},
			},
		},
	};

	// Create the language client
	client = new LanguageClient('hedLanguageServer', 'HED Language Server', serverOptions, clientOptions);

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
			showEngine();
		});
		showEngine();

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
		}),
	);
}

/**
 * Show that the local engine answered because the remote engine could not. The server sends this
 * notification once per session, and `hed/engineRecovered` once the engine answers again, which
 * restores the remote text; the details are in the HED Language Server output.
 */
function handleEngineFallback(fallback: EngineFallback): void {
	engineStatusItem.text = '$(cloud-offline) HED: local (engine unreachable)';
	engineStatusItem.tooltip = `HED validation and suggestions used the local engine because the engine at ${fallback.url} could not answer: ${fallback.message}. Remote requests resume on their own. Details are in the "HED Language Server" output. Click to open the engine settings.`;
	engineStatusItem.show();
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
 * Prompt user to enable semantic search if not already configured.
 */
async function promptForSemanticSearch(context: ExtensionContext): Promise<void> {
	// In remote mode nothing is downloaded: completion uses the model only if it is already cached,
	// and suggestions ask the remote engine.
	if (!(await isLocalEngine())) {
		return;
	}

	const config = workspace.getConfiguration('hed');
	const semanticSearchEnabled = config.get<boolean>('enableSemanticSearch', false);

	// If already enabled, no need to prompt
	if (semanticSearchEnabled) {
		return;
	}

	// Check if we've already shown the prompt
	const promptShown = context.globalState.get<boolean>(SEMANTIC_SEARCH_PROMPT_KEY, false);
	if (promptShown) {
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
