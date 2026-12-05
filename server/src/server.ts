/**
 * HED Language Server
 * Main entry point for the LSP server.
 */

import {
	type CompletionItem,
	createConnection,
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
import { completionTriggerCharacters, provideCompletions, resolveCompletionItem } from './completion.js';
import { provideDefinition } from './definitionProvider.js';
import { validateDocument } from './diagnostics.js';
import { parseJsonForHedStrings } from './documentParser.js';
import { embeddingsManager } from './engine/embeddings.js';
import { lineText, setLogger } from './engine/log.js';
import { schemaManager } from './engine/schemaManager.js';
import { resolveSchemaOption } from './engine/schemaVersion.js';
import { suggestBatch } from './engine/suggestionEngine.js';
import { provideHover } from './hover.js';
import { provideSemanticTokens, semanticTokensLegend } from './semanticTokens.js';
import { isTsvDocument, parseTsvForHedStrings } from './tsvParser.js';
import { defaultSettings, type HedLspSettings, type HedRegion } from './types.js';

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

// Create a document manager
const documents = new TextDocuments(TextDocument);

// Capability flags
let hasConfigurationCapability = false;
let hasWorkspaceFolderCapability = false;

// Settings
let globalSettings: HedLspSettings = defaultSettings;
const documentSettings = new Map<string, Thenable<HedLspSettings>>();

// Debounce timer for validation
const validationDebounceTimers = new Map<string, NodeJS.Timeout>();

/**
 * Initialize the server.
 */
connection.onInitialize((params: InitializeParams): InitializeResult => {
	const capabilities = params.capabilities;

	hasConfigurationCapability = !!(capabilities.workspace && !!capabilities.workspace.configuration);
	hasWorkspaceFolderCapability = !!(capabilities.workspace && !!capabilities.workspace.workspaceFolders);

	const result: InitializeResult = {
		capabilities: {
			textDocumentSync: TextDocumentSyncKind.Incremental,
			completionProvider: {
				resolveProvider: true,
				triggerCharacters: completionTriggerCharacters,
			},
			hoverProvider: true,
			definitionProvider: true,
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
		connection.client.register(DidChangeConfigurationNotification.type, undefined);

		// Get initial configuration for semantic search
		try {
			const config = await connection.workspace.getConfiguration('hed');
			if (config?.enableSemanticSearch !== undefined) {
				embeddingsManager.setEnabled(config.enableSemanticSearch);
				connection.console.log(
					`[HED] Initial semantic search setting: ${config.enableSemanticSearch ? 'enabled' : 'disabled'}`,
				);
			}
		} catch (_error) {
			connection.console.log('[HED] Could not get initial configuration');
		}
	}

	// Set up progress callback for model download notifications
	embeddingsManager.setProgressCallback((progress) => {
		connection.sendNotification('hed/modelProgress', progress);
		connection.console.log(`[HED] Model progress: ${progress.status} - ${progress.message}`);
	});

	// If semantic search is enabled at startup, start downloading immediately
	if (hasConfigurationCapability) {
		try {
			const config = await connection.workspace.getConfiguration('hed');
			if (config?.enableSemanticSearch === true) {
				connection.console.log('[HED] Semantic search enabled at startup, initiating model download...');
				embeddingsManager.initializeModel();
			}
		} catch (_error) {
			// Config already retrieved above, ignore
		}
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
function getDocumentSettings(resource: string): Thenable<HedLspSettings> {
	if (!hasConfigurationCapability) {
		return Promise.resolve(globalSettings);
	}

	let result = documentSettings.get(resource);
	if (!result) {
		result = connection.workspace.getConfiguration({
			scopeUri: resource,
			section: 'hed',
		});
		documentSettings.set(resource, result);
	}
	return result;
}

/**
 * Handle configuration changes.
 */
connection.onDidChangeConfiguration((change) => {
	if (hasConfigurationCapability) {
		documentSettings.clear();
	} else {
		globalSettings = change.settings.hed || defaultSettings;
	}

	// Update schema version if changed
	const newVersion = change.settings?.hed?.schemaVersion;
	if (newVersion) {
		schemaManager.setCurrentVersion(newVersion);
	}

	// Update semantic search setting
	const enableSemanticSearch = change.settings?.hed?.enableSemanticSearch;
	if (enableSemanticSearch !== undefined) {
		embeddingsManager.setEnabled(enableSemanticSearch);
		connection.console.log(`[HED] Semantic search ${enableSemanticSearch ? 'enabled' : 'disabled'}`);

		// Start model download immediately when enabled
		if (enableSemanticSearch) {
			connection.console.log('[HED] Starting model download...');
			embeddingsManager.initializeModel().then((success) => {
				if (success) {
					connection.console.log('[HED] Model download complete');
				} else {
					connection.console.log('[HED] Model download failed');
				}
			});
		}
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
});

/**
 * Validate on content change with debounce.
 */
documents.onDidChangeContent((change) => {
	validateDocumentDebounced(change.document);
});

/**
 * Validate on save immediately.
 */
documents.onDidSave((change) => {
	validateDocumentNow(change.document);
});

/**
 * Validate a document with debouncing.
 */
async function validateDocumentDebounced(document: TextDocument): Promise<void> {
	const uri = document.uri;

	// Clear existing timer
	const existingTimer = validationDebounceTimers.get(uri);
	if (existingTimer) {
		clearTimeout(existingTimer);
	}

	// Get settings for debounce time
	const settings = await getDocumentSettings(uri);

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

	try {
		const settings = await getDocumentSettings(document.uri);

		// Parse for HED regions (handles both JSON and TSV)
		const regions = getHedRegions(document);

		if (regions.length === 0) {
			// No HED content, clear diagnostics
			connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
			return;
		}

		// Validate
		const diagnostics = await validateDocument(document, regions, settings.schemaVersion);

		// Limit number of problems
		const limitedDiagnostics = diagnostics.slice(0, settings.maxNumberOfProblems);

		// Send diagnostics
		connection.sendDiagnostics({ uri: document.uri, diagnostics: limitedDiagnostics });
	} catch (error) {
		connection.console.error(`Validation error: ${error}`);
	}
}

/**
 * Provide completions.
 */
connection.onCompletion(async (params: TextDocumentPositionParams): Promise<CompletionItem[]> => {
	connection.console.log(
		`[HED] onCompletion called at line ${params.position.line}, char ${params.position.character}`,
	);

	const document = documents.get(params.textDocument.uri);
	if (!document) {
		connection.console.log('[HED] No document found for completion');
		return [];
	}

	try {
		const items = await provideCompletions(document, params.position);
		connection.console.log(`[HED] Returning ${items.length} completion items`);
		return items;
	} catch (error) {
		connection.console.error(`Completion error: ${error}`);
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
connection.onHover(async (params: TextDocumentPositionParams): Promise<Hover | null> => {
	const document = documents.get(params.textDocument.uri);
	if (!document) {
		return null;
	}

	try {
		return await provideHover(document, params.position);
	} catch (error) {
		connection.console.error(`Hover error: ${error}`);
		return null;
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
		return await suggestBatch(params.queries, {
			schema: requested || (await schemaManager.schemaVersionUsed()),
			top: params.top,
			semantic: params.semantic,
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
