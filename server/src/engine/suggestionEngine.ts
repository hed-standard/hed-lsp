/**
 * HED tag suggestion engine.
 *
 * Shared between the CLI (`hed-suggest`) and the LSP server's
 * `hed/suggest` JSON-RPC request handler. Centralizes keyword-mapping,
 * schema-substring, and semantic-embedding cascades so callers don't
 * have to re-implement the order or re-load the schema per query.
 */

import type { Schemas } from 'hed-validator';
import type { QueryFormat } from './embeddingConfig.js';
import { embeddingsManager, type SemanticMatch } from './embeddings.js';
import { lookupOwn } from './keywordLookup.js';
import { log } from './log.js';
import { schemaManager } from './schemaManager.js';
import { DEFAULT_HED_SCHEMA, EMBEDDING_SCHEMA_VERSION, resolveSchemaOption } from './schemaVersion.js';
import { SEMANTIC_MAPPINGS } from './semanticMappings.js';

export interface SuggestionOptions {
	schema: string;
	top: number;
	semantic: boolean;
	/** How the query is wrapped before embedding; defaults to the raw query. */
	queryFormat?: QueryFormat;
	/**
	 * Whether the semantic step was asked for by name, so it may use the model while the embeddings are
	 * turned off by the settings. `suggestBatch` sets it; other callers follow the settings.
	 */
	onRequest?: boolean;
}

/**
 * What the semantic step did for one query. `ran`: the step was attempted and every embedding it
 * needed was computed. `skipped`: the caller did not ask for it, or the keyword and schema steps
 * already filled `top`. `failed`: the caller asked for it and it was needed, but it did not run to
 * completion, because the embeddings are not available or an embedding could not be computed. The
 * step never throws, so this is how a caller learns that a missing semantic result is a failure and
 * not an empty answer.
 */
export type SemanticStep = 'ran' | 'skipped' | 'failed';

export interface SuggestionResult {
	query: string;
	suggestions: string[];
	source: 'keyword' | 'schema' | 'semantic';
	/** Whether the semantic step ran, was skipped, or failed. */
	semanticStep: SemanticStep;
}

/** The message of an error, or the text of any other thrown value, which goes to the log as a line's detail. */
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A standard schema in a version spec: `8.5.0`. */
const STANDARD_PART = /^\d+\.\d+\.\d+$/;
/** A library schema in a version spec, with an optional prefix: `sc:score_2.1.0`, `score_2.1.0`. */
const LIBRARY_PART = /^(?:([A-Za-z0-9]+):)?([A-Za-z][A-Za-z0-9]*)_\d+\.\d+\.\d+$/;

/**
 * The libraries each prefix of an index stands for, read from the spec the index is built for:
 * `sc:score_2.1.0` makes `sc:` stand for `score`. No prefix stands for the standard schema, written
 * `''`, and for every library the spec loads without a prefix. A part that is neither a standard
 * version nor a library is logged as a warning, so the matches of a library the parse missed are
 * not dropped without a word.
 */
export function parseIndexLibraries(spec: string): Map<string, string[]> {
	const libraries = new Map<string, string[]>([['', ['']]]);
	for (const raw of spec.split(',')) {
		const part = raw.trim();
		const named = LIBRARY_PART.exec(part);
		if (named) {
			const prefix = named[1] ? `${named[1]}:` : '';
			libraries.set(prefix, [...(libraries.get(prefix) ?? []), named[2].toLowerCase()]);
		} else if (!STANDARD_PART.test(part)) {
			log.errorWithDetail('Warning: Embedding index spec part not understood; its matches are dropped', part);
		}
	}
	return libraries;
}

let indexLibrariesCache: Map<string, string[]> | undefined;

/** The libraries of the shipped index, parsed once, so a part it cannot read is logged once. */
function indexLibraries(): Map<string, string[]> {
	indexLibrariesCache ??= parseIndexLibraries(EMBEDDING_SCHEMA_VERSION);
	return indexLibrariesCache;
}

/**
 * A value child names the value-taking term above it (`Age-#` is the `#` child of `Age`), and `-#`
 * is not valid HED, so the term itself is suggested in its place. The term may need a value
 * (`Term/<value>`) before it validates.
 */
function withoutValueChild(tag: string): string {
	return tag.endsWith('-#') ? tag.slice(0, -2) : tag;
}

/** Tags that are useless as a suggestion, because each needs the name of a definition. */
const NEVER_SUGGESTED = new Set(['def', 'def-expand', 'definition']);

/** Whether a tag, with or without a prefix, may be suggested. */
function isSuggestible(tag: string): boolean {
	return !NEVER_SUGGESTED.has(tag.slice(tag.indexOf(':') + 1).toLowerCase());
}

/** The library a schema entry belongs to, from its `inLibrary` attribute, or `''` for a standard tag. */
function libraryOf(entry: { valueAttributeNames?: Map<string, unknown> }): string {
	const value = entry.valueAttributeNames?.get('inLibrary');
	const library = Array.isArray(value) ? value[0] : value;
	return typeof library === 'string' ? library.toLowerCase() : '';
}

/**
 * How a tag of a library is written under the requested schemas: with the prefix the request gives
 * that library, or bare when the request loads it without one (a bare form wins over a prefixed one).
 * Undefined when no requested schema holds the tag for that library. The schemas are the cached
 * ones, so this is a map lookup per schema and never a load.
 */
function writtenIn(schemas: Schemas, library: string, tag: string): string | undefined {
	const key = tag.toLowerCase();
	let prefixed: string | undefined;
	for (const [prefix, schema] of schemas.schemas) {
		const tags = schema.entries.tags;
		if (!tags.hasEntry(key) || libraryOf(tags.getEntry(key)) !== library) {
			continue;
		}
		if (!prefix) {
			return tag;
		}
		prefixed ??= `${prefix}:${tag}`;
	}
	return prefixed;
}

/**
 * A match from the embedding index as the requested schemas write it (#70, #71), or undefined when
 * it is not to be suggested. Its prefix is mapped through its library to the prefix the request
 * gives that library, a value child becomes its term, and a match is dropped when the request does
 * not load its library, the requested schema lacks the tag, or the tag needs a definition name.
 * A match with no prefix is a standard tag or a tag of a library the index loads without a prefix.
 */
export function semanticSuggestion(schemas: Schemas, match: Pick<SemanticMatch, 'prefix' | 'tag'>): string | undefined {
	const tag = withoutValueChild(match.tag);
	for (const library of indexLibraries().get(match.prefix) ?? []) {
		const written = writtenIn(schemas, library, tag);
		if (written && isSuggestible(written)) {
			return written;
		}
	}
	return undefined;
}

const DEFAULT_OPTIONS: SuggestionOptions = {
	schema: DEFAULT_HED_SCHEMA,
	top: 10,
	semantic: false,
};

/**
 * Merge caller options over the defaults. Every option the caller passes is kept, so a field added
 * to SuggestionOptions later is not dropped. An undefined or null field counts as absent, and so
 * does a blank schema; JSON clients may send null for a field they omit.
 */
function withDefaults(options: Partial<SuggestionOptions> | null | undefined): SuggestionOptions {
	const given = options ?? {};
	return {
		...DEFAULT_OPTIONS,
		...given,
		schema: resolveSchemaOption(given.schema, DEFAULT_OPTIONS.schema),
		top: given.top ?? DEFAULT_OPTIONS.top,
		semantic: given.semantic ?? DEFAULT_OPTIONS.semantic,
		queryFormat: given.queryFormat ?? undefined,
	};
}

/**
 * Find suggestions for a single query using the cascade:
 *   1. keyword mappings (exact word match in SEMANTIC_MAPPINGS),
 *   2. schema substring search,
 *   3. semantic embedding similarity (only if `semantic` is true and the
 *      model is loaded).
 *
 * Every suggestion names a tag of the requested schema, written as that schema writes it: keyword
 * and semantic tags the schema lacks are dropped, a semantic match carries the prefix the request
 * gives its library, and a value child (`<term>-#`) is suggested as its term, which may need a value
 * (`Term/<value>`) before it validates. `Def`, `Def-expand`, and `Definition` are never suggested.
 *
 * The caller is responsible for loading the schema and warming the
 * embedding model. For multi-query workloads prefer `suggestBatch` which
 * does both once per batch. The result's `semanticStep` says whether the
 * semantic step ran, was skipped, or failed.
 */
export async function findSuggestions(
	query: string,
	options: Partial<SuggestionOptions> | null = {},
): Promise<SuggestionResult> {
	const opts = withDefaults(options);
	const normalizedQuery = query.toLowerCase().trim();
	const suggestions: string[] = [];
	let source: 'keyword' | 'schema' | 'semantic' = 'schema';
	const add = (tag: string): boolean => {
		if (!isSuggestible(tag) || suggestions.includes(tag)) {
			return false;
		}
		suggestions.push(tag);
		return true;
	};

	// Every step checks its tags against the requested schema, which callers load before they ask.
	// Without it no tag can be checked, so the request gets no suggestions rather than unchecked ones.
	let schemas: Schemas | undefined;
	try {
		schemas = await schemaManager.getSchema(opts.schema);
	} catch (error) {
		log.errorWithDetail('Warning: Schema search failed', errorText(error));
	}

	if (schemas) {
		const words = normalizedQuery.split(/\s+/);
		for (const word of words) {
			for (const mapped of lookupOwn(SEMANTIC_MAPPINGS, word) ?? []) {
				// The mappings name standard tags, and some of them are not in every standard version.
				const tag = writtenIn(schemas, '', mapped);
				if (tag && add(tag)) {
					source = 'keyword';
				}
			}
		}
	}

	if (schemas && suggestions.length < opts.top) {
		try {
			const schemaTags = await schemaManager.searchTagsContaining(normalizedQuery, opts.schema);
			for (const tag of schemaTags) {
				add(withoutValueChild(tag.shortForm));
			}
		} catch (error) {
			log.errorWithDetail('Warning: Schema search failed', errorText(error));
		}
	}

	let semanticStep: SemanticStep = 'skipped';
	if (opts.semantic && suggestions.length < opts.top) {
		// Needed and asked for: it stays failed unless the step runs to completion.
		semanticStep = 'failed';
		try {
			if (schemas && embeddingsManager.isAvailable(opts.onRequest)) {
				// findSimilar reports a failed embedding by returning no matches, which looks like an empty
				// answer, so a rise in the manager's failure count across the call is how a failure is told
				// apart. A failure of another semantic call running at the same time is counted here too, so a
				// caller that needs exact attribution runs one semantic call at a time, as the daemon does
				// by default.
				const failuresBefore = embeddingsManager.embedFailureCount();
				const semanticResults = await embeddingsManager.findSimilar(
					normalizedQuery,
					opts.top,
					opts.queryFormat,
					'absolute',
					opts.onRequest,
				);
				for (const result of semanticResults) {
					const tag = semanticSuggestion(schemas, result);
					if (tag && add(tag)) {
						source = 'semantic';
					}
				}
				if (embeddingsManager.embedFailureCount() === failuresBefore) {
					semanticStep = 'ran';
				}
			}
		} catch (error) {
			log.errorWithDetail('Warning: Semantic search failed', errorText(error));
		}
	}

	return {
		query,
		suggestions: suggestions.slice(0, opts.top),
		source,
		semanticStep,
	};
}

/**
 * Run `findSuggestions` over a list of queries, loading the schema and
 * (when requested) initializing the embedding model once for the whole
 * batch. Returns a `{ query: [suggestion, ...] }` map matching the JSON
 * shape that `hed-suggest --json` emits today.
 *
 * A query that fails is logged and left out of the map, so the other queries still return: an
 * absent key means the query failed, and an empty list means it found no matches. A failure that
 * affects the whole request, such as a schema that cannot be loaded, still rejects.
 */
export async function suggestBatch(
	queries: string[],
	options: Partial<SuggestionOptions> | null = {},
): Promise<Record<string, string[]>> {
	const opts = withDefaults(options);

	if (queries.length === 0) {
		return {};
	}

	await schemaManager.getSchema(opts.schema);

	if (opts.semantic) {
		// Asked for by name: the setting that turns completion's matches on and off is left as it is.
		opts.onRequest = true;
		await embeddingsManager.initializeModel(true);
	}

	const entries: [string, string[]][] = [];
	for (const [index, query] of queries.entries()) {
		try {
			const result = await findSuggestions(query, opts);
			entries.push([query, result.suggestions]);
		} catch (error) {
			// The position identifies the failing query, so the log line does not repeat the query text.
			log.errorWithDetail(`[HED] Suggestions failed for query ${index + 1} of ${queries.length}`, errorText(error));
		}
	}
	// Object.fromEntries defines own properties, so a query named `__proto__` stays a key.
	return Object.fromEntries(entries);
}
