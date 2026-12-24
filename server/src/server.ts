/**
 * HED Language Server
 * Main entry point for the LSP server.
 */

import {
	type CancellationToken,
	type CodeAction,
	type CodeActionParams,
	type CompletionItem,
	type CompletionList,
	createConnection,
	type Diagnostic,
	DidChangeConfigurationNotification,
	type Hover,
	type InitializeParams,
	type InitializeResult,
	ProposedFeatures,
	SemanticTokensRequest,
	type TextDocumentPositionParams,
	TextDocumentSyncKind,
	TextDocuments,
} from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';
import { provideCodeActions } from './codeActions.js';
import {
	completionTriggerCharacters,
	documentSchema,
	provideCompletionList,
	resolveCompletionItem,
} from './completion.js';
import { provideDefinition } from './definitionProvider.js';
import { validateDocument } from './diagnostics.js';
import { parseJsonForHedStrings } from './documentParser.js';
import { embeddingsManager } from './engine/embeddings.js';
import { lineText, setLogger } from './engine/log.js';
import { persistLanguageServerDownloads, schemaManager } from './engine/schemaManager.js';
import { resolveSchemaOption } from './engine/schemaVersion.js';
import { suggestBatch } from './engine/suggestionEngine.js';
import { provideHover } from './hover.js';
import {
	documentSchemaSpec,
	effectiveEngineSettings,
	type RemoteAnswers,
	RemoteEngine,
	RemoteEngineUnavailable,
	RemoteRequestSuperseded,
	RemoteSuggestCache,
	suggestRemote,
	validateDocumentRemote,
} from './remoteEngine.js';
import { provideSemanticTokens, semanticTokensLegend } from './semanticTokens.js';
import { isTsvDocument, parseTsvForHedStrings } from './tsvParser.js';
import { type HedRegion, type ServerSettings, settingsFrom } from './types.js';

/**
 * Get HED regions from a document (JSON or TSV).
 */
function getHedRegions(document: TextDocument): HedRegion[] {
	if (isTsvDocument(document)) {
		return parseTsvForHedStrings(document);
	} else if (document.uri.endsWith('.json')) {
		return parseJsonForHedStrings(document);
	}
	return [];
}

// Create a connection using Node's IPC transport
const connection = createConnection(ProposedFeatures.all);

// Engine log lines go to the console as one string each, so the console never applies printf
// formatting to a path. Under --stdio the LSP library sends console output to the client as log
// messages; under IPC info lines go to stdout and error lines go to stderr.
setLogger({
	info: (message, detail) => console.log(lineText(message, detail)),
	error: (message, detail) => console.error(lineText(message, detail)),
});

// Download no model until a client's settings allow it (`applySemanticSettings`): a request can arrive
// before the settings do, and a client may never send any or fail to answer for them.
embeddingsManager.stopDownloads();

// Create a document manager
const documents = new TextDocuments(TextDocument);

// Capability flags
let hasConfigurationCapability = false;
let hasWorkspaceFolderCapability = false;

// Settings
let globalSettings: ServerSettings = settingsFrom(undefined);
const documentSettings = new Map<string, Thenable<ServerSettings>>();

/** The client of the configured remote engine, replaced when the URL changes. */
let remoteEngine: RemoteEngine | undefined;
/** Short-lived cache of single-query remote suggestions shared by completion and Quick Fixes. */
const remoteSuggestCache = new RemoteSuggestCache();
/** Per-request timeout (ms) for interactive remote semantic completion so typing stays responsive. */
const REMOTE_COMPLETION_TIMEOUT_MS = 500;
/**
 * Whether the client has been told of the current outage, that a request fell back to the local
 * engine. One notice per outage: reset by the recovery, and by a change of the engine in effect,
 * where the extension drops its fallback state as well.
 */
let fallbackNoticeSent = false;
/** The engine in effect (mode and URL) when the settings were last read, to see it change. */
let engineInEffect: string | undefined;
/** Whether the last remote request failed, so recovery is logged once. */
let remoteFailing = false;
/**
 * Whether the client was told of a fallback and not yet of the recovery. The client shows the
 * fallback in its engine indicator until `hed/engineRecovered` arrives, so each outage has one
 * fallback notification and, when the engine answers again, one recovery notification.
 */
let recoveryOwed = false;
/**
 * Counts configuration changes. A validation that started under earlier settings is stale: one still
 * waiting for a free request slot is not sent, so a switch to local mode stops every queued request,
 * and its diagnostics are dropped; the change revalidates every open document.
 */
let settingsGeneration = 0;

/**
 * The remote engine for these settings, or undefined in local mode. Each request carries its own
 * settings, so a change of mode or URL applies to the next request.
 */
function engineFor(settings: ServerSettings): RemoteEngine | undefined {
	const engine = effectiveEngineSettings(settings);
	if (engine.mode !== 'remote') {
		return undefined;
	}
	if (remoteEngine?.url !== engine.url) {
		remoteEngine = new RemoteEngine(engine.url, { log: (line) => connection.console.log(line) });
	}
	return remoteEngine;
}

/**
 * Record a request that the local engine answered because the remote one could not. Each failure
 * that reached the network is logged; the client gets one `hed/engineFallback` notification per
 * outage, which the VS Code extension shows in the status bar. Any other error is rethrown.
 */
function noteFallback(engine: RemoteEngine, error: unknown, what: string): void {
	if (!(error instanceof RemoteEngineUnavailable)) {
		throw error;
	}
	if (!error.isEngineFailure) {
		// Nothing was sent, and the engine is not at fault, so the user is not told.
		return;
	}
	remoteFailing = true;
	if (error.fromNetwork || error.reason === 'invalid-url') {
		connection.console.log(`[HED] engine ${engine.url}: ${error.message}; ${what} ran on the local engine`);
	}
	if (!fallbackNoticeSent) {
		fallbackNoticeSent = true;
		recoveryOwed = true;
		connection.sendNotification('hed/engineFallback', {
			url: engine.url,
			reason: error.reason,
			message: error.message,
		});
	}
}

/**
 * Called when a whole remote call completed without falling back. Only a call the engine answered
 * over the network counts (`answers`), never one served from the cache. Log once that the engine
 * answers again after a failure, and tell the client, once per outage, that the engine it was told
 * had failed answers again (`hed/engineRecovered`); the outage is then over, so a later failure is
 * a new one, with its own notice.
 */
function noteRemoteSuccess(engine: RemoteEngine, answers: RemoteAnswers): void {
	if (answers.count === 0) {
		return;
	}
	if (remoteFailing) {
		remoteFailing = false;
		connection.console.log(`[HED] engine ${engine.url} answers again`);
	}
	if (recoveryOwed) {
		recoveryOwed = false;
		fallbackNoticeSent = false;
		connection.sendNotification('hed/engineRecovered', { url: engine.url });
	}
}

/**
 * Note the engine in effect after a settings change. When its mode or URL changed, any outage was of
 * the earlier engine: the notice state starts over, as the extension's indicator does.
 */
function noteEngineInEffect(settings: Partial<ServerSettings>): void {
	const engine = effectiveEngineSettings(settings);
	const key = `${engine.mode} ${engine.url}`;
	if (key !== engineInEffect) {
		engineInEffect = key;
		fallbackNoticeSent = false;
		recoveryOwed = false;
		remoteFailing = false;
		remoteSuggestCache.clear();
	}
}

/**
 * Query the remote engine for one tag/term with an in-memory TTL cache. Returns the suggested tags
 * on success (or cache hit), or `undefined` when the remote engine could not answer (after logging
 * and notifying fallback, except on caller cancellation or short interactive completion timeouts).
 */
async function suggestSingleRemote(
	engine: RemoteEngine,
	query: string,
	spec: string,
	top: number,
	semantic: boolean,
	what: string,
	options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<string[] | undefined> {
	const cached = remoteSuggestCache.get(engine.url, spec, semantic, top, query);
	if (cached !== undefined) {
		return cached;
	}
	if (options?.signal?.aborted) {
		return undefined;
	}
	try {
		const answers: RemoteAnswers = { count: 0 };
		const result = await suggestRemote(engine, [query], {
			schema: spec,
			top,
			semantic,
			answers,
			signal: options?.signal,
			timeoutMs: options?.timeoutMs,
		});
		noteRemoteSuccess(engine, answers);
		const tags = result[query] ?? [];
		remoteSuggestCache.set(engine.url, spec, semantic, top, query, tags);
		return tags;
	} catch (error) {
		if (error instanceof RemoteRequestSuperseded) {
			return undefined;
		}
		if (error instanceof RemoteEngineUnavailable) {
			if (options?.timeoutMs !== undefined && error.reason === 'timeout') {
				connection.console.log(`[HED] engine ${engine.url}: ${error.message}; ${what} ran locally`);
				return undefined;
			}
			noteFallback(engine, error, what);
			return undefined;
		}
		// Any other error (such as an offline schema load failure during unanswered-item fallback)
		// falls back cleanly to the caller's resolved local schema without throwing out of LSP handlers.
		const reason = error instanceof Error ? error.message : String(error);
		connection.console.log(`[HED] engine ${engine.url}: ${what} failed (${reason}); falling back locally`);
		return undefined;
	}
}

/** The `hed` settings for requests that have no document, such as `hed/suggest`. */
async function getGlobalSettings(): Promise<ServerSettings> {
	if (!hasConfigurationCapability) {
		return globalSettings;
	}
	return settingsFrom(await connection.workspace.getConfiguration('hed'));
}

/**
 * Apply `hed.enableSemanticSearch` to the local embedding model, which completion uses when loaded.
 * - Off: the local model is not used, a download in flight is stopped, and completion does not query the
 *   remote engine for semantic matches.
 * - On, local engine, download allowed (`localSemanticDownloadAllowed !== false`): the local model is
 *   used, and downloaded (about 600 MB) if it is not cached.
 * - On, remote engine (or local engine with `localSemanticDownloadAllowed === false`), model loaded
 *   or every file of it cached: completion uses it; nothing is downloaded, and a download that
 *   local mode started is stopped.
 * - On, remote engine, model not fully cached: nothing is downloaded, and completion queries the
 *   remote engine's `/v1/suggest` endpoint (falling back to keywords if the engine cannot answer).
 * - On, local engine with `localSemanticDownloadAllowed === false`, model not fully cached:
 *   completion uses keywords; nothing is downloaded.
 * In remote mode `TAG_INVALID` Quick Fixes and `hed/suggest` ask the remote engine for semantic
 * results when `hed.enableSemanticSearch` is on.
 */
function applySemanticSettings(settings: ServerSettings): void {
	const mode = effectiveEngineSettings(settings).mode;
	const downloadAllowed = mode === 'local' && settings.localSemanticDownloadAllowed !== false;
	if (!downloadAllowed || settings.enableSemanticSearch !== true) {
		// Remote mode, local mode without explicit download consent, and semantic search turned off
		// download nothing: a download that local mode started is stopped, even one in flight.
		embeddingsManager.stopDownloads();
	}
	if (settings.enableSemanticSearch !== true) {
		embeddingsManager.setEnabled(false);
		noteSemanticState(`[HED] Semantic search disabled, engine ${mode}`);
		return;
	}
	if (downloadAllowed) {
		embeddingsManager.setRuntimeOptions({});
		embeddingsManager.setEnabled(true);
		noteSemanticState('[HED] Semantic search enabled, engine local: starting model download...');
		const starts = startsModelLoad();
		embeddingsManager.initializeModel().then((success) => {
			if (starts) {
				connection.console.log(success ? '[HED] Model download complete' : '[HED] Model download failed');
			}
		});
		return;
	}
	if (embeddingsManager.isModelLoaded()) {
		embeddingsManager.setEnabled(true);
		noteSemanticState(
			`[HED] Semantic search enabled, engine ${mode}: completion uses the loaded model, and nothing is downloaded`,
		);
		return;
	}
	if (embeddingsManager.isModelCacheComplete()) {
		embeddingsManager.setEnabled(true);
		noteSemanticState(
			`[HED] Semantic search enabled, engine ${mode}: completion uses the cached model, and nothing is downloaded`,
		);
		const starts = startsModelLoad();
		embeddingsManager.initializeModel().then((success) => {
			if (starts) {
				connection.console.log(success ? '[HED] Cached model loaded' : '[HED] Cached model could not be loaded');
			}
		});
		return;
	}
	embeddingsManager.setEnabled(false);
	noteSemanticState(
		`[HED] Semantic search enabled, engine ${mode}: the model is not fully cached, so completion uses keywords, and nothing is downloaded`,
	);
}

/**
 * Whether a call to `initializeModel` now starts a load, rather than joining one that is running or
 * finding the model loaded, so the result of every load, retries included, is logged once.
 */
function startsModelLoad(): boolean {
	return !embeddingsManager.isLoading() && !embeddingsManager.isModelLoaded();
}

/** The semantic search state last logged. */
let lastSemanticState: string | undefined;

/**
 * Log the semantic search state once at startup and then only when it changes, since the settings
 * are applied again on every configuration pull.
 */
function noteSemanticState(line: string): void {
	if (line !== lastSemanticState) {
		lastSemanticState = line;
		connection.console.log(line);
	}
}

// Debounce timer for validation
const validationDebounceTimers = new Map<string, NodeJS.Timeout>();

/**
 * Initialize the server.
 */
connection.onInitialize((params: InitializeParams): InitializeResult => {
	const capabilities = params.capabilities;

	hasConfigurationCapability = !!(capabilities.workspace && !!capabilities.workspace.configuration);
	hasWorkspaceFolderCapability = !!(capabilities.workspace && !!capabilities.workspace.workspaceFolders);

	// Keep fetched schema files on disk, so a schema loaded in an earlier session needs no download.
	// Only the released schema files hed-validator fetches are cached; every other request, the remote
	// engine's included, passes through untouched.
	try {
		const { dir } = persistLanguageServerDownloads(params.initializationOptions, (line) =>
			connection.console.log(line),
		);
		connection.console.log(`[HED] Schema files are kept in ${dir}`);
	} catch (error) {
		// os.homedir() throws when the system knows no home directory; the server works without the cache.
		const reason = error instanceof Error ? error.message : String(error);
		connection.console.log(`[HED] Schema files are not kept on disk (${reason})`);
	}

	const result: InitializeResult = {
		capabilities: {
			textDocumentSync: TextDocumentSyncKind.Incremental,
			completionProvider: {
				resolveProvider: true,
				triggerCharacters: completionTriggerCharacters,
			},
			hoverProvider: true,
			definitionProvider: true,
			codeActionProvider: true,
			semanticTokensProvider: {
				legend: semanticTokensLegend,
				full: true,
			},
		},
	};

	if (hasWorkspaceFolderCapability) {
		result.capabilities.workspace = {
			workspaceFolders: {
				supported: true,
			},
		};
	}

	return result;
});

/**
 * After initialization, register for configuration changes.
 */
connection.onInitialized(async () => {
	if (hasConfigurationCapability) {
		// A client may support `workspace/configuration` and refuse this registration; the server goes on
		// without the change notifications.
		connection.client.register(DidChangeConfigurationNotification.type, undefined).catch((error: unknown) => {
			connection.console.log(`[HED] The client did not register for configuration changes: ${error}`);
		});
	}

	// Set up progress callback for model download notifications
	embeddingsManager.setProgressCallback((progress) => {
		connection.sendNotification('hed/modelProgress', progress);
		connection.console.log(`[HED] Model progress: ${progress.status} - ${progress.message}`);
	});

	// Apply the initial semantic search setting; in local mode an enabled setting starts the download.
	// A client without the configuration capability starts with the defaults, which are off.
	try {
		applySemanticSettings(hasConfigurationCapability ? await getGlobalSettings() : globalSettings);
	} catch (_error) {
		connection.console.log('[HED] Could not get initial configuration');
	}

	if (hasWorkspaceFolderCapability) {
		connection.workspace.onDidChangeWorkspaceFolders((_event) => {
			connection.console.log('Workspace folder change event received.');
		});
	}

	connection.console.log('HED Language Server initialized successfully');
	connection.console.log(`Completion trigger characters: ${completionTriggerCharacters.join(', ')}`);
	connection.console.log('Hover and completion providers are ready');
});

/**
 * Get settings for a document.
 */
function getDocumentSettings(resource: string): Thenable<ServerSettings> {
	if (!hasConfigurationCapability) {
		return Promise.resolve(globalSettings);
	}

	let result = documentSettings.get(resource);
	if (!result) {
		const pulled = connection.workspace.getConfiguration({ scopeUri: resource, section: 'hed' }).then(settingsFrom);
		documentSettings.set(resource, pulled);
		// A failed request is not kept, so the next use asks the client again. Each caller handles the failure.
		pulled.then(undefined, () => {
			if (documentSettings.get(resource) === pulled) {
				documentSettings.delete(resource);
			}
		});
		result = pulled;
	}
	return result;
}

/**
 * Handle configuration changes.
 */
connection.onDidChangeConfiguration(async (change) => {
	settingsGeneration++;
	if (hasConfigurationCapability) {
		documentSettings.clear();
	} else {
		// A client without `workspace/configuration` pushes its settings.
		globalSettings = settingsFrom(change.settings?.hed);
	}

	// A change of the engine in effect starts the fallback notices over.
	try {
		noteEngineInEffect(hasConfigurationCapability ? await getGlobalSettings() : globalSettings);
	} catch (_error) {
		connection.console.log('[HED] Could not get the configuration');
	}

	// Update the schema version. A client that pushes its settings gets the default for one it leaves
	// out; one that answers `workspace/configuration` may push none, which changes nothing.
	const newVersion = hasConfigurationCapability ? change.settings?.hed?.schemaVersion : globalSettings.schemaVersion;
	if (newVersion) {
		try {
			schemaManager.setCurrentVersion(newVersion);
		} catch (error) {
			connection.console.error(`[HED] Could not use the schema version of the settings: ${error}`);
		}
	}

	// Update the semantic search setting. With the configuration capability the settings are pulled
	// again, because the pushed values are the merged ones and lack `engineLevels`, by which a
	// workspace can only lower the privacy risk. A setting that is left out is off, also when an
	// earlier push turned it on.
	try {
		applySemanticSettings(hasConfigurationCapability ? await getGlobalSettings() : globalSettings);
	} catch (_error) {
		connection.console.log('[HED] Could not get the configuration');
	}

	// Revalidate all open documents
	documents.all().forEach(validateDocumentDebounced);
});

/**
 * Clean up settings when document is closed.
 */
documents.onDidClose((e) => {
	documentSettings.delete(e.document.uri);
	const timer = validationDebounceTimers.get(e.document.uri);
	if (timer) {
		clearTimeout(timer);
		validationDebounceTimers.delete(e.document.uri);
	}
	clearTimeout(schemaWarmUps.get(e.document.uri)?.timer);
	schemaWarmUps.delete(e.document.uri);
});

/**
 * How long the schema load of a document waits for its first remote validation. It bounds the wait
 * for a slow engine, and starts the load when validation is off.
 */
const REMOTE_WARM_UP_WAIT_MS = 2000;

/** The early schema load of an open document. */
interface SchemaWarmUp {
	started: boolean;
	/** In remote mode, starts the load when no validation has settled in time. */
	timer?: NodeJS.Timeout;
}

/** The early schema load of each open document that has had HED content, by URI. */
const schemaWarmUps = new Map<string, SchemaWarmUp>();

/** Whether a failed schema warm-up was logged, so a failing load is not logged for every open. */
let warmFailureLogged = false;

/** Log the first early schema load that failed; completion and validation load the schema again. */
function noteWarmUpFailure(error: unknown): void {
	if (!warmFailureLogged) {
		warmFailureLogged = true;
		const reason = error instanceof Error ? error.message : String(error);
		connection.console.log(`[HED] Could not load a document's schema early (${reason}); it loads when it is needed`);
	}
}

/**
 * Load the schema of a document once, the first time the document has HED content, so that a
 * download it needs does not wait for the first completion.
 *
 * In local mode the load starts at once. In remote mode it waits until the document's first
 * validation settles, or for REMOTE_WARM_UP_WAIT_MS: parsing a schema holds the event loop, which
 * would delay the request to the engine and the diagnostics it returns.
 */
async function warmUpSchema(document: TextDocument): Promise<void> {
	const uri = document.uri;
	try {
		if (schemaWarmUps.has(uri) || getHedRegions(document).length === 0) {
			return;
		}
		const warmUp: SchemaWarmUp = { started: false };
		schemaWarmUps.set(uri, warmUp);
		const settings = await getDocumentSettings(uri);
		if (engineFor(settings) === undefined) {
			await startSchemaWarmUp(uri);
		} else if (!warmUp.started && schemaWarmUps.get(uri) === warmUp) {
			warmUp.timer = setTimeout(() => startSchemaWarmUp(uri), REMOTE_WARM_UP_WAIT_MS);
		}
	} catch (error) {
		noteWarmUpFailure(error);
	}
}

/**
 * Start the schema load that `warmUpSchema` noted for a document, unless it has started or the
 * document has closed. The load goes through `documentSchema`, with the configured version set as
 * validation sets it, so it fills the cache entry that completion uses.
 */
async function startSchemaWarmUp(uri: string): Promise<void> {
	const warmUp = schemaWarmUps.get(uri);
	if (!warmUp || warmUp.started) {
		return;
	}
	warmUp.started = true;
	clearTimeout(warmUp.timer);
	try {
		const { schemaVersion } = await getDocumentSettings(uri);
		if (schemaVersion) {
			schemaManager.setCurrentVersion(schemaVersion);
		}
		await documentSchema(uri);
	} catch (error) {
		noteWarmUpFailure(error);
	}
}

/**
 * Validate on content change with debounce, and load the schema early. Opening a document also
 * counts as a content change.
 */
documents.onDidChangeContent((change) => {
	void warmUpSchema(change.document);
	validateDocumentDebounced(change.document);
});

/**
 * Validate on save immediately.
 */
documents.onDidSave((change) => {
	validateDocumentNow(change.document);
});

/**
 * Validate a document with debouncing. Callers do not wait for it, so a failure is logged here: an
 * unhandled rejection would end the server.
 */
async function validateDocumentDebounced(document: TextDocument): Promise<void> {
	const uri = document.uri;

	// Clear existing timer
	const existingTimer = validationDebounceTimers.get(uri);
	if (existingTimer) {
		clearTimeout(existingTimer);
	}

	// Get settings for debounce time
	let settings: ServerSettings;
	try {
		settings = await getDocumentSettings(uri);
	} catch (error) {
		connection.console.error(`[HED] Could not get the settings to validate a document: ${error}`);
		return;
	}

	if (!settings.validateOnChange) {
		return;
	}

	// Set new timer
	const timer = setTimeout(() => {
		validationDebounceTimers.delete(uri);
		validateDocumentNow(document);
	}, settings.debounceMs);

	validationDebounceTimers.set(uri, timer);
}

/**
 * Validate a document immediately.
 */
async function validateDocumentNow(document: TextDocument): Promise<void> {
	// Only validate JSON and TSV files
	const uri = document.uri.toLowerCase();
	if (!uri.endsWith('.json') && !uri.endsWith('.tsv')) {
		return;
	}

	// A later edit may finish validating first, above all with the remote engine; the diagnostics of
	// an older version of the document are dropped instead of replacing newer ones.
	const version = document.version;
	const generation = settingsGeneration;
	const isCurrent = () => documents.get(document.uri)?.version === version && settingsGeneration === generation;

	try {
		const settings = await getDocumentSettings(document.uri);

		// Parse for HED regions (handles both JSON and TSV)
		const regions = getHedRegions(document);

		if (regions.length === 0) {
			// No HED content, clear diagnostics
			connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
			return;
		}

		// Validate with the remote engine in remote mode, and with the local one in local mode or when
		// the remote engine cannot answer.
		const engine = engineFor(settings);
		let diagnostics: Diagnostic[] | undefined;
		if (engine) {
			try {
				const answers: RemoteAnswers = { count: 0 };
				diagnostics = await validateDocumentRemote(
					engine,
					document,
					regions,
					settings.schemaVersion,
					isCurrent,
					answers,
				);
				noteRemoteSuccess(engine, answers);
			} catch (error) {
				if (error instanceof RemoteRequestSuperseded) {
					// A newer version of the document is being validated; this answer would be dropped.
					return;
				}
				noteFallback(engine, error, 'validation');
			}
		}
		diagnostics ??= await validateDocument(document, regions, settings.schemaVersion);

		if (!isCurrent()) {
			return;
		}

		// Limit number of problems
		const limitedDiagnostics = diagnostics.slice(0, settings.maxNumberOfProblems);

		// Send diagnostics, and wait until they are written: the schema load below would hold back a
		// message that is still queued.
		await connection.sendDiagnostics({ uri: document.uri, diagnostics: limitedDiagnostics });
	} catch (error) {
		connection.console.error(`Validation error: ${error}`);
	} finally {
		// In remote mode the schema load waits for this.
		void startSchemaWarmUp(document.uri);
	}
}

/**
 * The engine mode in effect for the workspace, for the client: the VS Code extension offers the
 * semantic model download only in local mode, and asks here so that it and the server agree.
 */
connection.onRequest('hed/engineMode', async (): Promise<{ mode: string; url: string }> => {
	return effectiveEngineSettings(await getGlobalSettings());
});

/**
 * Provide completions.
 */
connection.onCompletion(
	async (params: TextDocumentPositionParams, token: CancellationToken): Promise<CompletionList> => {
		connection.console.log(
			`[HED] onCompletion called at line ${params.position.line}, char ${params.position.character}`,
		);

		const document = documents.get(params.textDocument.uri);
		if (!document) {
			connection.console.log('[HED] No document found for completion');
			return { isIncomplete: false, items: [] };
		}

		const controller = new AbortController();
		if (token.isCancellationRequested) {
			controller.abort();
		}
		const cancelListener = token.onCancellationRequested(() => controller.abort());

		try {
			const settings = await getDocumentSettings(document.uri);
			const engine = engineFor(settings);
			const useRemoteSemantic =
				engine !== undefined && settings.enableSemanticSearch === true && !embeddingsManager.isModelLoaded();
			const remoteSuggest = useRemoteSemantic
				? async (query: string): Promise<string[]> => {
						if (controller.signal.aborted) {
							return [];
						}
						const spec = await documentSchemaSpec(document.uri, settings.schemaVersion);
						return (
							(await suggestSingleRemote(engine, query, spec, 5, true, 'completion', {
								signal: controller.signal,
								timeoutMs: REMOTE_COMPLETION_TIMEOUT_MS,
							})) ?? []
						);
					}
				: undefined;
			const list = await provideCompletionList(document, params.position, { remoteSuggest });
			connection.console.log(
				`[HED] Returning ${list.items.length} completion items${list.isIncomplete ? ' (incomplete)' : ''}`,
			);
			return list;
		} catch (error) {
			connection.console.error(`Completion error: ${error}`);
			return { isIncomplete: false, items: [] };
		} finally {
			cancelListener.dispose();
		}
	},
);

/**
 * The suggestion engine for a document's invalid tags, shared by `TAG_INVALID` Quick Fixes and the
 * hover of an unknown tag (`what` names which in the log): the remote engine when one is configured (the local keyword and schema
 * steps when it cannot answer), else the local engine, semantic only when the model is already loaded.
 * Also returns the document's loaded schemas, or undefined when they cannot be loaded.
 */
async function documentSuggester(
	document: TextDocument,
	what: string,
	options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{
	suggest: (tag: string) => Promise<string[]>;
	schemas: Awaited<ReturnType<typeof documentSchema>>['schemas'] | undefined;
}> {
	const settings = await getDocumentSettings(document.uri);
	const engine = engineFor(settings);
	const spec = await documentSchemaSpec(document.uri, settings.schemaVersion);
	const semantic = settings.enableSemanticSearch === true;
	// Resolve the document's local schema once with cached-failure backoff, respecting dataset_description.json.
	// Never fail the whole Quick Fix request if an unbundled local schema cannot be fetched offline.
	let resolvedSchemas: Awaited<ReturnType<typeof documentSchema>>['schemas'] | undefined;
	let localSchema = spec;
	try {
		const resolved = await documentSchema(document.uri);
		resolvedSchemas = resolved.schemas;
		localSchema = resolved.version ?? (await schemaManager.schemaVersionUsed());
	} catch {
		resolvedSchemas = undefined;
	}

	const suggest = async (tag: string): Promise<string[]> => {
		if (engine) {
			const remote = await suggestSingleRemote(engine, tag, spec, 5, semantic, what, options);
			if (remote !== undefined) {
				return remote;
			}
			if (options?.signal?.aborted) {
				return [];
			}
			const local = await suggestBatch([tag], { schema: localSchema, top: 5, semantic: false });
			return local[tag] ?? [];
		}
		const local = await suggestBatch([tag], {
			schema: localSchema,
			top: 5,
			// Never start an unexpected local model download from a Quick Fix.
			semantic: semantic && embeddingsManager.isModelLoaded(),
		});
		return local[tag] ?? [];
	};

	return { suggest, schemas: resolvedSchemas };
}

/**
 * Provide Quick Fixes for TAG_INVALID diagnostics.
 */
connection.onCodeAction(async (params: CodeActionParams): Promise<CodeAction[]> => {
	if (!params.context.diagnostics.some((d) => d.code === 'TAG_INVALID' && d.source === 'hed')) {
		return [];
	}
	const document = documents.get(params.textDocument.uri);
	if (!document) {
		return [];
	}

	try {
		const { suggest, schemas } = await documentSuggester(document, 'quick fixes');
		return await provideCodeActions(document, params.context.diagnostics, { suggest, schemas });
	} catch (error) {
		connection.console.error(`Code action error: ${error}`);
		return [];
	}
});

/**
 * Resolve completion item details.
 */
connection.onCompletionResolve(async (item: CompletionItem): Promise<CompletionItem> => {
	try {
		return await resolveCompletionItem(item);
	} catch (error) {
		connection.console.error(`Completion resolve error: ${error}`);
		return item;
	}
});

/**
 * Provide hover information.
 */
connection.onHover(async (params: TextDocumentPositionParams, token: CancellationToken): Promise<Hover | null> => {
	const document = documents.get(params.textDocument.uri);
	if (!document) {
		return null;
	}

	const controller = new AbortController();
	if (token.isCancellationRequested) {
		controller.abort();
	}
	const cancelListener = token.onCancellationRequested(() => controller.abort());
	try {
		const suggest = async (tag: string): Promise<string[]> => {
			try {
				// A hover waits for its answer, so the remote engine gets the completion deadline, and a
				// hover the editor cancels (the pointer moved on) cancels its request.
				const { suggest: engineSuggest } = await documentSuggester(document, 'hover', {
					timeoutMs: REMOTE_COMPLETION_TIMEOUT_MS,
					signal: controller.signal,
				});
				return controller.signal.aborted ? [] : await engineSuggest(tag);
			} catch (error) {
				connection.console.error(`Hover suggestion error: ${error}`);
				return [];
			}
		};
		return await provideHover(document, params.position, { suggest });
	} catch (error) {
		connection.console.error(`Hover error: ${error}`);
		return null;
	} finally {
		cancelListener.dispose();
	}
});

/**
 * Provide Go to Definition for Def references.
 */
connection.onDefinition((params: TextDocumentPositionParams) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) {
		return null;
	}

	try {
		return provideDefinition(document, params.position);
	} catch (error) {
		connection.console.error(`Definition error: ${error}`);
		return null;
	}
});

/**
 * Batched HED tag suggestion request.
 *
 * Custom request `hed/suggest` accepts a list of natural-language queries
 * and returns `{ query: [tag, ...] }` matching the `hed-suggest --json`
 * output shape. Lets external clients (e.g. the HEDit Python backend)
 * reuse this long-running server instead of spawning the CLI per query.
 */
interface HedSuggestParams {
	queries: string[];
	schema?: string | string[];
	top?: number;
	semantic?: boolean;
}

connection.onRequest('hed/suggest', async (params: HedSuggestParams): Promise<Record<string, string[]>> => {
	if (!params || !Array.isArray(params.queries) || params.queries.length === 0) {
		return {};
	}
	try {
		// A request without a schema means the schema this server is configured for, not the engine default.
		// That schema is resolved to the version that actually loaded, so the bundled library fallback
		// serves it offline; an explicit spec would load exactly or fail.
		const requested = resolveSchemaOption(params.schema, '');
		const settings = await getGlobalSettings();
		const engine = engineFor(settings);
		if (engine) {
			try {
				// The remote engine loads a spec exactly, so it is asked for the configured schema itself.
				const answers: RemoteAnswers = { count: 0 };
				const remote = await suggestRemote(engine, params.queries, {
					schema: requested || schemaManager.getCurrentVersion(),
					top: params.top,
					semantic: params.semantic ?? settings.enableSemanticSearch === true,
					answers,
				});
				noteRemoteSuccess(engine, answers);
				return remote;
			} catch (error) {
				noteFallback(engine, error, 'suggestions');
			}
		}
		return await suggestBatch(params.queries, {
			schema: requested || (await schemaManager.schemaVersionUsed()),
			top: params.top,
			// When the remote engine could not answer, the local fallback gives keyword and schema
			// suggestions on purpose: suggestBatch would load the model when asked for semantic results,
			// and in remote mode the model may be downloaded only in local mode. Completion may still use
			// a model that is already loaded or fully cached.
			semantic: engine ? false : params.semantic,
		});
	} catch (error) {
		connection.console.error(`hed/suggest error: ${error instanceof Error ? error.message : error}`);
		return {};
	}
});

/**
 * Provide semantic tokens for syntax highlighting.
 */
connection.onRequest(SemanticTokensRequest.type, (params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) {
		return { data: [] };
	}

	try {
		const builder = provideSemanticTokens(document);
		return builder.build();
	} catch (error) {
		connection.console.error(`Semantic tokens error: ${error}`);
		return { data: [] };
	}
});

// Make the document manager listen on the connection
documents.listen(connection);

// Listen on the connection
connection.listen();
