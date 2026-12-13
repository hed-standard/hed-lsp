/**
 * HED Completion Provider
 * Provides schema-aware autocomplete for HED strings.
 */

import type { Schemas } from 'hed-validator';
import {
	type CompletionItem,
	CompletionItemKind,
	type CompletionList,
	InsertTextFormat,
	type Position,
} from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { canExtendWith } from './codeActions.js';
import { getContentOffset, getHedRegionAtPosition, getTagAtOffset, parseJsonForHedStrings } from './documentParser.js';
import { EXACT_KEYWORD_SIMILARITY, embeddingsManager, type SemanticMatch } from './engine/embeddings.js';
import { lookupOwn } from './engine/keywordLookup.js';
import { SchemaManager, schemaManager } from './engine/schemaManager.js';
import { SEMANTIC_MAPPINGS } from './engine/semanticMappings.js';
import { semanticSuggestion } from './engine/suggestionEngine.js';
import { getTsvHedRegionAtPosition, isTsvDocument, parseTsvForHedStrings } from './tsvParser.js';
import type { HedRegion, HedTag } from './types.js';

/**
 * Get HED region at position for any document type.
 */
function getRegionAtPosition(document: TextDocument, position: Position): HedRegion | null {
	if (isTsvDocument(document)) {
		return getTsvHedRegionAtPosition(document, position);
	}
	return getHedRegionAtPosition(document, position);
}

/** How long completion leaves a document schema that failed to load before trying it again. */
export const FAILED_SCHEMA_RETRY_MS = 60_000;

/** When each document schema version last failed to load, so a keystroke does not refetch it. */
const failedSchemaLoads = new Map<string, number>();

/**
 * Composes a detected version the way `getSchemaForDocument` does (a standard version given alone
 * gets the default libraries) without loading anything; only its current version is used.
 */
const versionComposer = new SchemaManager();

/** The schema version of a document: from its dataset_description.json, or the configured version. */
async function documentSchemaVersion(uri: string): Promise<string> {
	const detected = await schemaManager.detectSchemaVersion(uri);
	if (!detected) {
		return schemaManager.getCurrentVersion();
	}
	versionComposer.setCurrentVersion(detected);
	return versionComposer.getCurrentVersion();
}

/** The schema completion works against, and the version to search it by (undefined for the default). */
export interface DocumentSchema {
	schemas: Schemas;
	version: string | undefined;
}

/**
 * The schema of a document. When it cannot be loaded, the default schema stands in (it falls back to
 * the bundled schema), so the direct matches still come back, and the failure is remembered for
 * FAILED_SCHEMA_RETRY_MS so that each keystroke does not fetch the version again.
 */
export async function documentSchema(uri: string): Promise<DocumentSchema> {
	const version = await documentSchemaVersion(uri);
	const failedAt = failedSchemaLoads.get(version);
	if (failedAt === undefined || Date.now() - failedAt >= FAILED_SCHEMA_RETRY_MS) {
		try {
			const schemas = await schemaManager.getSchema(version);
			failedSchemaLoads.delete(version);
			return { schemas, version };
		} catch (error) {
			failedSchemaLoads.set(version, Date.now());
			const reason = error instanceof Error ? error.message : String(error);
			console.log(`[HED] Completion could not load ${version} (${reason}); using the default schema for 60 seconds`);
		}
	}
	return { schemas: await schemaManager.getSchema(), version: undefined };
}

/**
 * Trigger characters for HED completions.
 */
export const completionTriggerCharacters = ['/', ',', '(', ' '];

/**
 * Pattern to match Definition/Name tags in HED strings.
 * Captures the definition name and optional placeholder marker.
 * Group 1: definition name, Group 2: /# if present
 */
const DEFINITION_PATTERN = /\bDefinition\/([A-Za-z0-9_-]+)(\/\s*#)?/g;

/**
 * Information about a HED definition found in the document.
 */
export interface DefinitionInfo {
	/** The definition name (e.g., "MyDef") */
	name: string;
	/** Whether this definition has a placeholder (Definition/Name/#) */
	hasPlaceholder: boolean;
}

/**
 * Extract all definition names from a document.
 * Scans all HED regions for Definition/Name patterns.
 * Tracks whether each definition has a placeholder.
 */
export function extractDefinitions(document: TextDocument): DefinitionInfo[] {
	const definitions = new Map<string, DefinitionInfo>();

	// Get all HED regions from the document
	const regions = isTsvDocument(document) ? parseTsvForHedStrings(document) : parseJsonForHedStrings(document);

	// Extract definition names from each region
	for (const region of regions) {
		let match: RegExpExecArray | null;
		DEFINITION_PATTERN.lastIndex = 0; // Reset regex state

		while ((match = DEFINITION_PATTERN.exec(region.content)) !== null) {
			const name = match[1];
			const hasPlaceholder = !!match[2]; // /# was captured

			// If we've seen this definition before, update if it has a placeholder
			const existing = definitions.get(name);
			if (!existing || hasPlaceholder) {
				definitions.set(name, { name, hasPlaceholder });
			}
		}
	}

	return Array.from(definitions.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Create a completion item for a definition reference.
 * Note: For definition completions (after Def/ or Def-expand/), we never add
 * leading space since the user is completing after a slash.
 */
function createDefinitionCompletionItem(def: DefinitionInfo, isDefExpand: boolean): CompletionItem {
	const prefix = isDefExpand ? 'Def-expand' : 'Def';

	if (def.hasPlaceholder) {
		// Definition with placeholder: insert with snippet for value
		return {
			label: `${def.name}/…`,
			kind: CompletionItemKind.Reference,
			detail: `${prefix}/${def.name}/value (requires value)`,
			documentation: formatDefinitionDocumentation(def, prefix),
			insertText: `${def.name}/\${1:value}`,
			insertTextFormat: InsertTextFormat.Snippet,
			sortText: `1-${def.name.toLowerCase()}`,
		};
	} else {
		// Simple definition: insert name directly
		return {
			label: def.name,
			kind: CompletionItemKind.Reference,
			detail: `${prefix}/${def.name}`,
			documentation: formatDefinitionDocumentation(def, prefix),
			insertText: def.name,
			insertTextFormat: InsertTextFormat.PlainText,
			sortText: `1-${def.name.toLowerCase()}`,
		};
	}
}

/**
 * Format documentation for a definition completion.
 */
function formatDefinitionDocumentation(def: DefinitionInfo, prefix: string): string {
	const lines: string[] = [];

	lines.push(`**Reference to \`Definition/${def.name}${def.hasPlaceholder ? '/#' : ''}\`**`);
	lines.push('');

	if (def.hasPlaceholder) {
		lines.push(`This definition requires a value: \`${prefix}/${def.name}/value\``);
		lines.push('');
		lines.push('The value replaces the `#` placeholder in the definition content.');
	} else {
		lines.push(`Use \`${prefix}/${def.name}\` to reference this definition.`);
	}

	if (prefix === 'Def') {
		lines.push('');
		lines.push('**Tip:** Use with `Onset`/`Offset` tags for temporal scope.');
	}

	return lines.join('\n');
}

/** The shortest partial word for which completion asks the remote engine for semantic matches. */
const REMOTE_SEMANTIC_MIN_CHARS = 3;

/**
 * Options for `provideCompletions`.
 */
export interface CompletionOptions {
	/**
	 * Fetch semantic tag suggestions from the remote engine for a partial query when the local
	 * embedding model is not loaded. Returns suggested schema tags (empty on failure or outage).
	 */
	remoteSuggest?: (query: string) => Promise<string[]>;
}

/**
 * Provide completion items for a position in a document.
 */
export async function provideCompletions(
	document: TextDocument,
	position: Position,
	options?: CompletionOptions,
): Promise<CompletionItem[]> {
	return (await provideCompletionList(document, position, options)).items;
}

/**
 * Provide completions as a list that tells the editor whether to ask again as the user types.
 *
 * A list for a partial word is marked incomplete. Its semantic matches belong to the word typed so
 * far (`Home` means `Building`, not anything spelled like `Home`), so the editor must ask again on
 * each keystroke instead of filtering the list it got for the first letter.
 */
export async function provideCompletionList(
	document: TextDocument,
	position: Position,
	options?: CompletionOptions,
): Promise<CompletionList> {
	const empty: CompletionList = { isIncomplete: false, items: [] };
	// Debug: log that completion was triggered
	console.log(`[HED] Completion triggered at line ${position.line}, char ${position.character}`);

	// Check if we're inside a HED string (works for both JSON and TSV)
	const region = getRegionAtPosition(document, position);
	if (!region) {
		console.log('[HED] No HED region found at position');
		return empty;
	}

	console.log(`[HED] Found region: ${region.jsonPath}, content: "${region.content.substring(0, 50)}..."`);

	// Get the offset within the HED content
	const offset = getContentOffset(region, position, document);
	console.log(`[HED] Content offset: ${offset}`);

	// Check if we're inside a curly brace placeholder
	if (isInsidePlaceholder(region.content, offset)) {
		console.log('[HED] Inside placeholder, no completions');
		return empty; // No completions inside {column} placeholders
	}

	// Analyze the context
	const context = analyzeCompletionContext(region.content, offset);
	console.log(`[HED] Completion context: type=${context.type}, parent=${context.parentTag}, prefix=${context.prefix}`);

	// Get appropriate completions based on context
	const items = await getCompletionsForContext(context, document, options);
	console.log(`[HED] Returning ${items.length} completions`);
	return { isIncomplete: context.type === 'partial' && Boolean(context.prefix), items };
}

/**
 * Check if offset is inside a curly brace placeholder.
 */
function isInsidePlaceholder(content: string, offset: number): boolean {
	let depth = 0;
	for (let i = 0; i < offset && i < content.length; i++) {
		if (content[i] === '{') depth++;
		if (content[i] === '}') depth--;
	}
	return depth > 0;
}

/**
 * Completion context information.
 */
interface CompletionContext {
	/** The type of completion needed */
	type: 'top-level' | 'child' | 'partial' | 'value';
	/** Parent tag for child completions */
	parentTag?: string;
	/** Prefix for filtering */
	prefix?: string;
	/** Whether we just typed a separator */
	afterSeparator: boolean;
}

/**
 * Analyze the HED content to determine completion context.
 */
function analyzeCompletionContext(content: string, offset: number): CompletionContext {
	// Get text before cursor
	const beforeCursor = content.slice(0, offset);

	// Find the last significant character
	const trimmedBefore = beforeCursor.trimEnd();
	const lastChar = trimmedBefore[trimmedBefore.length - 1] || '';

	// Check for slash (child tag completion)
	if (lastChar === '/') {
		// Get the parent tag before the slash
		const parentMatch = beforeCursor.match(/([A-Za-z0-9_-]+)\s*\/\s*$/);
		if (parentMatch) {
			return {
				type: 'child',
				parentTag: parentMatch[1],
				afterSeparator: true,
			};
		}
	}

	// Check for comma or opening parenthesis (top-level completion)
	if (lastChar === ',' || lastChar === '(') {
		return {
			type: 'top-level',
			afterSeparator: true,
		};
	}

	// Check if we're in the middle of typing a tag
	const tagInfo = getTagAtOffset(content, offset);
	if (tagInfo) {
		// Check if the tag contains a slash (partial child completion)
		const slashIndex = tagInfo.tag.lastIndexOf('/');
		if (slashIndex > 0) {
			return {
				type: 'child',
				parentTag: tagInfo.tag.slice(0, slashIndex),
				prefix: tagInfo.tag.slice(slashIndex + 1),
				afterSeparator: false,
			};
		}

		// Partial top-level completion
		return {
			type: 'partial',
			prefix: tagInfo.tag,
			afterSeparator: false,
		};
	}

	// Default to top-level completion
	return {
		type: 'top-level',
		afterSeparator: false,
	};
}

/**
 * Get completions for a given context.
 */
async function getCompletionsForContext(
	context: CompletionContext,
	document: TextDocument,
	options?: CompletionOptions,
): Promise<CompletionItem[]> {
	const items: CompletionItem[] = [];

	switch (context.type) {
		case 'top-level': {
			const topLevelTags = await schemaManager.getTopLevelTags();
			for (const tag of topLevelTags) {
				items.push(createCompletionItem(tag, context.afterSeparator));
			}
			break;
		}

		case 'child':
			if (context.parentTag) {
				// Check if completing after Def/ or Def-expand/
				const parentLower = context.parentTag.toLowerCase();
				if (parentLower === 'def' || parentLower === 'def-expand') {
					const isDefExpand = parentLower === 'def-expand';
					const definitions = extractDefinitions(document);
					console.log(`[HED] Found ${definitions.length} definitions in document`);

					for (const def of definitions) {
						if (!context.prefix || matchesPrefix(def.name, context.prefix)) {
							items.push(createDefinitionCompletionItem(def, isDefExpand));
						}
					}
					break;
				}

				// Normal child tag completion. A value child (`Duration-#`) is not valid HED as it is; the
				// value is typed after the slash.
				const childTags = await schemaManager.getChildTags(context.parentTag);
				for (const tag of childTags) {
					if (tag.shortForm.endsWith('-#')) {
						continue;
					}
					if (!context.prefix || matchesPrefix(tag.shortForm, context.prefix)) {
						items.push(createCompletionItem(tag, context.afterSeparator, context.parentTag));
					}
				}
			}
			break;

		case 'partial':
			if (context.prefix) {
				// Every match comes from, or is checked against, the document's schema, written with the
				// prefixes that schema gives its libraries.
				const { schemas, version } = await documentSchema(document.uri);

				// Use enhanced search that finds tags containing the query anywhere
				const matchingTags = await schemaManager.searchTagsContaining(context.prefix, version);

				// Add exact and partial matches. A value child (`RGB-red-#`) is not valid HED as it is, and
				// its term matches the same search, so only the term is offered.
				for (const tag of matchingTags) {
					if (!tag.shortForm.endsWith('-#')) {
						const item = createCompletionItem(tag, false);
						item.sortText = getSortText(tag, nameMatchPriority(tag.shortForm, context.prefix));
						items.push(item);
					}
				}

				// Semantic matches, ranked by how far they can be trusted. A curated mapping (`arm` names
				// `Upper-extremity`) or an exact keyword of the anchor index (`home` names `Building`) ranks
				// below exact and starts-with names and above every other name (priority 2), and a name the
				// search found that one of them names moves up with it. A match by embedding similarity alone
				// ranks below the other names (priority 5): for a short word nearly every tag scores alike,
				// so `arm` would otherwise put `Animal` and `Sweet` above `Forearm`. Each match is checked
				// against the document's schema, as the suggestion engine checks it: written with the prefix
				// the document gives its library, dropped when the schema lacks it, and a value child
				// offered as its term.
				const embeddingMatches = await getSemanticSuggestions(context.prefix);
				const trusted = [
					...staticMappingMatches(context.prefix),
					...embeddingMatches.filter((m) => m.similarity >= EXACT_KEYWORD_SIMILARITY),
				];
				const guessed = embeddingMatches.filter((m) => m.similarity < EXACT_KEYWORD_SIMILARITY);
				let trustedRank = 0;
				for (const match of trusted) {
					const fullTag = semanticSuggestion(schemas, match);
					if (!fullTag) {
						continue;
					}
					const sortText = `2-${String(trustedRank).padStart(3, '0')}-${fullTag.toLowerCase()}`;
					const existing = items.find((item) => item.label === fullTag);
					if (!existing) {
						items.push(createSemanticSuggestionFromMatch(match, fullTag, context.prefix, sortText));
					} else if ((existing.sortText ?? '') > sortText) {
						// A name that only contains the word, named by a mapping: rank it as the mapping does.
						existing.sortText = sortText;
					} else {
						continue;
					}
					trustedRank++;
				}
				for (const match of guessed) {
					const fullTag = semanticSuggestion(schemas, match);
					// Skip if already in items (a name or trusted match takes precedence)
					if (fullTag && !items.some((item) => item.label === fullTag)) {
						const percent = Math.round(match.similarity * 100);
						const sortText = `5-${String(100 - percent).padStart(3, '0')}-${fullTag.toLowerCase()}`;
						items.push(createSemanticSuggestionFromMatch(match, fullTag, context.prefix, sortText));
					}
				}

				// In remote mode with semantic search enabled and no local model loaded, query the remote
				// engine for semantic matches without downloading the local model.
				// The list is incomplete, so this runs on each keystroke: only from the third character, and
				// not for a word that is already a tag name, to keep one remote call from every letter typed.
				const isExactSchemaTag = matchingTags.some((t) => nameMatchPriority(t.shortForm, context.prefix ?? '') === 0);
				if (
					options?.remoteSuggest &&
					!embeddingsManager.isModelLoaded() &&
					context.prefix.length >= REMOTE_SEMANTIC_MIN_CHARS &&
					!isExactSchemaTag
				) {
					let remoteTags: string[] = [];
					try {
						remoteTags = await options.remoteSuggest(context.prefix);
					} catch {
						// Gracefully fall back to local static mappings without blocking completion.
					}
					const isSimpleWord = !/[/:\s]/.test(context.prefix);
					for (const [rank, tag] of remoteTags.entries()) {
						if (!tag) {
							continue;
						}
						const remoteItem = createRemoteSemanticSuggestion(tag, context.prefix, rank);
						const existing = items.find((item) => item.label === tag);
						if (!existing) {
							items.push(remoteItem);
						} else if ((existing.sortText ?? '') > (remoteItem.sortText ?? '')) {
							// A name that only contains the word, suggested by the engine: rank it as the engine does.
							existing.sortText = remoteItem.sortText;
						}
						if (isSimpleWord && !isExactSchemaTag) {
							const extensionName = context.prefix.charAt(0).toUpperCase() + context.prefix.slice(1);
							if (canExtendWith(tag, extensionName, schemas)) {
								const tagInfo = await findTagSafe(tag, version);
								if (tagInfo) {
									const extensionLabel = `${tag}/${extensionName}`;
									if (!items.some((item) => item.label === extensionLabel)) {
										items.push(
											createRemoteSemanticExtension(tagInfo, extensionLabel, extensionName, context.prefix, rank),
										);
									}
								}
							}
						}
					}
				}

				// If few or no matches, suggest extensible parent tags
				if (matchingTags.length < 5) {
					const extensibleParents = await schemaManager.findExtensibleParents(context.prefix, version);
					for (const parent of extensibleParents) {
						// Don't add if already in items
						if (!items.some((item) => item.label === parent.shortForm)) {
							items.push(createExtensionSuggestion(parent, context.prefix));
						}
					}
				}

				// If still no matches, add a hint about the unknown term
				if (items.length === 0) {
					items.push(createNoMatchHint(context.prefix));
				}

				// The server has already chosen these items for the word, and the list is incomplete, so the
				// editor asks again as the word grows. Every item filters as the word itself: each then
				// matches equally well, and the editor orders them by sortText instead of by how a label
				// happens to spell the word (a case difference would otherwise put a semantic match above
				// the exact name).
				for (const item of items) {
					item.filterText = context.prefix;
				}
			}
			break;

		case 'value':
			// Value completions would go here (for takesValue tags)
			break;
	}

	return items;
}

/**
 * Check if a tag name matches a prefix (case-insensitive).
 */
function matchesPrefix(tagName: string, prefix: string): boolean {
	return tagName.toLowerCase().startsWith(prefix.toLowerCase());
}

/**
 * Create a completion item from a HED tag.
 */
function createCompletionItem(tag: HedTag, addLeadingSpace: boolean = false, _parentPath?: string): CompletionItem {
	const insertText = addLeadingSpace ? ` ${tag.shortForm}` : tag.shortForm;

	const item: CompletionItem = {
		label: tag.shortForm,
		kind: CompletionItemKind.Value,
		detail: tag.longForm,
		documentation: formatTagDocumentation(tag),
		insertText,
		insertTextFormat: InsertTextFormat.PlainText,
		sortText: getSortText(tag),
	};

	// Add a slash hint if the tag has children
	if (tag.children.length > 0) {
		item.command = {
			title: 'Show children',
			command: 'editor.action.triggerSuggest',
		};
	}

	return item;
}

/**
 * Format tag documentation for display.
 */
function formatTagDocumentation(tag: HedTag): string {
	const lines: string[] = [];

	if (tag.description) {
		lines.push(tag.description);
	}

	lines.push('');
	lines.push(`**Path:** ${tag.longForm}`);

	if (tag.attributes.takesValue) {
		lines.push('**Takes value:** Yes');
		if (tag.attributes.unitClass.length > 0) {
			lines.push(`**Units:** ${tag.attributes.unitClass.join(', ')}`);
		}
	}

	if (tag.attributes.extensionAllowed) {
		lines.push('**Extension allowed:** Yes');
	}

	if (tag.attributes.suggestedTag.length > 0) {
		lines.push(`**Suggested tags:** ${tag.attributes.suggestedTag.join(', ')}`);
	}

	if (tag.attributes.relatedTag.length > 0) {
		lines.push(`**Related tags:** ${tag.attributes.relatedTag.join(', ')}`);
	}

	return lines.join('\n');
}

/**
 * Get sort text for ordering completions.
 * Lower values appear first.
 */
function getSortText(tag: HedTag, priority: number = 2): string {
	// For a partial word: 0 = exact name, 1 = name starts with the word, 2 = curated, exact-keyword or
	// remote engine match, 3 = a later word of the name starts with the word, 4 = any other name the
	// schema search found, 5 = embedding-only match, 6 = extension suggestion. Elsewhere 1 = definition,
	// 2 = tag.
	return `${priority}-${tag.shortForm.toLowerCase()}`;
}

/**
 * Rank a tag whose name matched a partial word: an exact name first, then a name that starts with
 * the word (or with it after a library prefix), both above semantic matches; below them a name one of
 * whose later hyphenated words starts with the word (`Upper-arm` for `arm`), then any other name the
 * schema search found (one that contains the word, or matches it word by word). So `car` offers `Car`,
 * `Cart`, then `Vehicle`, then `sc:ECG-bradycardia`, and `arm` offers `Upper-extremity`, then
 * `Upper-arm`, then `Forearm`.
 */
function nameMatchPriority(shortForm: string, prefix: string): number {
	const word = prefix.toLowerCase();
	const name = shortForm.toLowerCase();
	const bare = name.slice(name.indexOf(':') + 1);
	if (name === word || bare === word) {
		return 0;
	}
	if (name.startsWith(word) || bare.startsWith(word)) {
		return 1;
	}
	if (bare.split('-').some((part) => part.startsWith(word))) {
		return 3;
	}
	return 4;
}

/**
 * Create a completion item for a semantic suggestion.
 */
function _createSemanticSuggestion(tag: HedTag, searchTerm: string): CompletionItem {
	const item: CompletionItem = {
		label: tag.shortForm,
		kind: CompletionItemKind.Reference,
		detail: `Similar to "${searchTerm}"`,
		documentation: formatSemanticDocumentation(tag, searchTerm),
		insertText: tag.shortForm,
		insertTextFormat: InsertTextFormat.PlainText,
		sortText: getSortText(tag, 1), // High priority for semantic matches
		filterText: searchTerm, // Allow VS Code to show this when typing the search term
		labelDetails: {
			description: `(for "${searchTerm}")`,
		},
	};

	return item;
}

/**
 * Format documentation for a semantic suggestion.
 */
function formatSemanticDocumentation(tag: HedTag, searchTerm: string): string {
	const lines: string[] = [];

	lines.push(`**Did you mean \`${tag.shortForm}\`?**`);
	lines.push('');
	lines.push(`The term "${searchTerm}" is not in HED, but \`${tag.shortForm}\` is similar.`);
	lines.push('');

	if (tag.description) {
		lines.push(tag.description);
		lines.push('');
	}

	lines.push(`**Path:** ${tag.longForm}`);

	if (tag.attributes.extensionAllowed) {
		lines.push('');
		lines.push(`**Tip:** You can extend this tag: \`${tag.shortForm}/${searchTerm}\``);
	}

	return lines.join('\n');
}

/**
 * Minimum similarity threshold for embedding-based suggestions.
 */
const SIMILARITY_THRESHOLD = 0.3;

/**
 * Get semantic suggestions using embedding-based search: exact keywords of the anchor index first, then
 * matches by embedding similarity. Returns none when the search fails; the curated mappings
 * (`staticMappingMatches`) are offered either way.
 */
async function getSemanticSuggestions(query: string): Promise<SemanticMatch[]> {
	try {
		const matches = await embeddingsManager.findSimilar(query, 5);
		return matches.filter((m) => m.similarity >= SIMILARITY_THRESHOLD);
	} catch (_error) {
		console.log('[HED] Embedding search failed; offering the curated mappings only');
		return [];
	}
}

/**
 * Curated keyword matches from SEMANTIC_MAPPINGS, which completion ranks above names that only
 * contain the word. They are not checked against a schema here; the caller checks them with
 * `semanticSuggestion`.
 */
export function staticMappingMatches(query: string): SemanticMatch[] {
	const mapped = lookupOwn(SEMANTIC_MAPPINGS, query.toLowerCase());
	if (!mapped) {
		return [];
	}
	return mapped.map((tagName) => ({
		tag: tagName,
		longForm: tagName,
		prefix: '',
		similarity: 0.8, // High similarity for static mappings
	}));
}

/**
 * Create a completion item from an embedding search match.
 */
function createSemanticSuggestionFromMatch(
	match: SemanticMatch,
	fullTag: string,
	searchTerm: string,
	sortText: string,
): CompletionItem {
	const similarityPercent = Math.round(match.similarity * 100);
	const trusted = sortText.startsWith('2-');

	return {
		label: fullTag,
		kind: CompletionItemKind.Reference,
		detail: trusted ? `suggested for "${searchTerm}"` : `${similarityPercent}% similar to "${searchTerm}"`,
		documentation: formatSemanticMatchDocumentation(match, fullTag, searchTerm, trusted),
		insertText: fullTag,
		insertTextFormat: InsertTextFormat.PlainText,
		sortText,
		filterText: searchTerm,
		labelDetails: {
			description: `(semantic match)`,
		},
	};
}

/**
 * Look up a tag in the document's schema without throwing on load errors.
 */
async function findTagSafe(tagShortForm: string, version: string | undefined): Promise<HedTag | null> {
	try {
		return await schemaManager.findTag(tagShortForm, version);
	} catch {
		return null;
	}
}

/**
 * Create a completion item from a remote semantic suggestion.
 */
function createRemoteSemanticSuggestion(tag: string, searchTerm: string, rank: number): CompletionItem {
	return {
		label: tag,
		kind: CompletionItemKind.Reference,
		detail: `semantic match for "${searchTerm}"`,
		documentation: [`**Semantic Match: \`${tag}\`**`, '', `The term "${searchTerm}" is similar to this HED tag.`].join(
			'\n',
		),
		insertText: tag,
		insertTextFormat: InsertTextFormat.PlainText,
		sortText: `2-${String(rank).padStart(3, '0')}-${tag.toLowerCase()}`,
		filterText: searchTerm,
		labelDetails: {
			description: '(semantic match)',
		},
	};
}

/**
 * Create a completion item proposing to extend a remotely suggested extensible tag.
 */
function createRemoteSemanticExtension(
	parent: HedTag,
	extensionLabel: string,
	extensionName: string,
	searchTerm: string,
	rank: number,
): CompletionItem {
	return {
		label: extensionLabel,
		kind: CompletionItemKind.Snippet,
		detail: `Extend ${parent.shortForm} with "${extensionName}"`,
		documentation: formatExtensionDocumentation(parent, searchTerm),
		insertText: extensionLabel,
		insertTextFormat: InsertTextFormat.PlainText,
		sortText: `2-z-${String(rank).padStart(3, '0')}-${extensionLabel.toLowerCase()}`, // after every semantic tag
		filterText: searchTerm,
		labelDetails: {
			description: '(semantic extension)',
		},
	};
}

/**
 * Format documentation for an embedding-based semantic match.
 */
function formatSemanticMatchDocumentation(
	match: SemanticMatch,
	fullTag: string,
	searchTerm: string,
	trusted: boolean,
): string {
	const lines: string[] = [];
	const similarityPercent = Math.round(match.similarity * 100);

	lines.push(`**Semantic Match: \`${fullTag}\`**`);
	lines.push('');
	lines.push(
		trusted
			? `HED's keyword list suggests this tag for "${searchTerm}".`
			: `The term "${searchTerm}" is similar to this HED tag (${similarityPercent}% match).`,
	);
	lines.push('');
	lines.push(`**Path:** ${match.longForm}`);

	return lines.join('\n');
}

/**
 * Create a completion item suggesting to extend a parent tag.
 */
function createExtensionSuggestion(parent: HedTag, searchTerm: string): CompletionItem {
	// Format the extension: Parent/SearchTerm
	const extensionName = searchTerm.charAt(0).toUpperCase() + searchTerm.slice(1).toLowerCase();
	const insertText = `${parent.shortForm}/${extensionName}`;

	return {
		label: `${parent.shortForm}/${extensionName}`,
		kind: CompletionItemKind.Snippet,
		detail: `Extend ${parent.shortForm} with "${extensionName}"`,
		documentation: formatExtensionDocumentation(parent, searchTerm),
		insertText,
		insertTextFormat: InsertTextFormat.PlainText,
		sortText: getSortText(parent, 6),
		filterText: searchTerm, // Allow VS Code to show this when typing the search term
		labelDetails: {
			description: '(extension)',
		},
	};
}

/**
 * Format documentation for an extension suggestion.
 */
function formatExtensionDocumentation(parent: HedTag, searchTerm: string): string {
	const lines: string[] = [];

	lines.push(`**"${searchTerm}" is not in the HED schema**`);
	lines.push('');
	lines.push(`Consider extending \`${parent.shortForm}\` to create \`${parent.shortForm}/${searchTerm}\``);
	lines.push('');

	if (parent.description) {
		lines.push(`**${parent.shortForm}:** ${parent.description}`);
		lines.push('');
	}

	lines.push(`**Path:** ${parent.longForm}`);
	lines.push('');
	lines.push('**Note:** Extensions should maintain the is-a relationship with the parent tag.');

	return lines.join('\n');
}

/**
 * Create a hint when no matching tags are found.
 */
function createNoMatchHint(searchTerm: string): CompletionItem {
	return {
		label: `"${searchTerm}" - not found`,
		kind: CompletionItemKind.Text,
		detail: 'No matching HED tags found',
		documentation: [
			`**"${searchTerm}" is not in the HED schema**`,
			'',
			'Suggestions:',
			'- Check for typos in the tag name',
			'- Browse the HED schema for similar tags',
			'- If needed, extend an existing tag using Parent/Extension syntax',
			'',
			'**Tip:** Use a more general term to find related tags.',
		].join('\n'),
		insertText: '',
		sortText: '9-not-found',
	};
}

/**
 * Resolve additional completion item details.
 */
export async function resolveCompletionItem(item: CompletionItem): Promise<CompletionItem> {
	// Could add additional documentation or details here
	// For now, all information is provided upfront
	return item;
}
