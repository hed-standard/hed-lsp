/**
 * HED Schema Manager
 * Handles loading, caching, and querying HED schemas.
 * Supports automatic version detection from dataset_description.json
 * and library schemas (SCORE, LANG, etc.).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Schema, Schemas } from 'hed-validator';
import { buildSchemasFromVersion } from 'hed-validator';
import { log } from './log.js';
import {
	installSchemaFileCache,
	LANGUAGE_SERVER_SCHEMA_TIMEOUT_MS,
	languageServerSchemaCacheDir,
	removeCachedPart,
} from './schemaFileCache.js';
import { DEFAULT_HED_SCHEMA, FALLBACK_HED_SCHEMA } from './schemaVersion.js';
import type { HedTag, HedTagAttributes } from './types.js';

/**
 * Default schema version including all library schemas.
 * This ensures autocomplete works for all HED tags out of the box.
 */
const DEFAULT_BASE_VERSION = DEFAULT_HED_SCHEMA;
const LIBRARY_SCHEMAS = ['sc:score_2.2.0', 'la:lang_1.2.0', 'mo:mouse_1.0.0'];
const DEFAULT_FULL_VERSION = [DEFAULT_BASE_VERSION, ...LIBRARY_SCHEMAS].join(',');

/**
 * The newest library schemas bundled inside hed-validator 4.2.0. The current releases in
 * LIBRARY_SCHEMAS are fetched from GitHub, so when that fetch fails the language server falls back
 * to these, the way the default standard schema falls back to FALLBACK_HED_SCHEMA.
 */
const BUNDLED_LIBRARY_SCHEMAS = ['sc:score_2.1.0', 'la:lang_1.1.0'];

/**
 * The bundled stand-in for a version the manager composed itself, a standard version followed by
 * LIBRARY_SCHEMAS, or undefined for any other version. The default standard version is replaced by
 * the bundled one; another standard version is kept, and its load fails if it is not bundled either.
 */
function bundledLibraryFallback(version: string): string | undefined {
	const [standard, ...libraries] = version.split(',');
	if (standard.includes(':') || standard.includes('_') || libraries.join(',') !== LIBRARY_SCHEMAS.join(',')) {
		return undefined;
	}
	const bundledStandard = standard === DEFAULT_HED_SCHEMA ? FALLBACK_HED_SCHEMA : standard;
	return [bundledStandard, ...BUNDLED_LIBRARY_SCHEMAS].join(',');
}

/**
 * Normalize a HED schema version string.
 * Handles multiple schemas separated by commas.
 */
function normalizeVersion(hedVersion: string | string[]): string {
	if (!hedVersion) {
		return '';
	}
	if (Array.isArray(hedVersion)) {
		return hedVersion
			.map((v) => v.trim())
			.filter((v) => v.length > 0)
			.join(',');
	}
	if (typeof hedVersion !== 'string') {
		return '';
	}
	return hedVersion
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
		.join(',');
}

/**
 * Parse HEDVersion from dataset_description.json content.
 * Handles various formats: string, array, and library-only schemas.
 */
function parseHedVersion(datasetDescription: any): string | null {
	if (!datasetDescription) return null;

	const hedVersion = datasetDescription.HEDVersion;
	if (!hedVersion) return null;

	// Can be string: "8.3.0" or array: ["8.3.0", "score_2.0.0"]
	return normalizeVersion(hedVersion) || null;
}

/**
 * Write one loaded schema in the notation of a version spec: `8.4.0` for the standard schema,
 * `score_2.1.0` for a library, and `sc:score_2.1.0` when the schema has a prefix. Partnered schemas
 * merged under one prefix, such as `8.5.0,lang_1.2.0`, are written one part each, in load order.
 */
function describeSchema(schema: Schema, prefix: string): string {
	const actual: Schema[] | undefined = (schema as { actualSchemas?: Schema[] }).actualSchemas;
	if (actual && actual.length > 0) {
		return actual.map((part) => describeSchema(part, prefix)).join(',');
	}
	const name = schema.library ? `${schema.library}_${schema.version}` : schema.version;
	return prefix ? `${prefix}:${name}` : name;
}

/**
 * Attributes that keep a tag from standing alone in a valid string: it needs a child, a value, a
 * group, or a place of its own, or it is reserved for a keyword.
 */
const NOT_STANDALONE = ['requireChild', 'takesValue', 'tagGroup', 'topLevelTagGroup', 'unique', 'required', 'reserved'];

/** One tag of a loaded schema that is valid on its own, and the library it belongs to ('' for the standard schema). */
export interface SampleTag {
	library: string;
	tag: string;
}

/**
 * Schema Manager for HED schemas.
 * Provides caching and tag lookup functionality.
 */
export class SchemaManager {
	private schemaCache: Map<string, Promise<Schemas>> = new Map();
	private currentVersion: string = DEFAULT_FULL_VERSION;
	private workspaceVersionCache: Map<string, string> = new Map();
	/** Loads of versions the manager composed, which may run on the bundled library schemas. */
	private composedCache: Map<string, Promise<Schemas>> = new Map();

	/**
	 * Get or load a schema for a given version. Concurrent callers share one load, so a version that
	 * is not cached yet is fetched once even when several requests need it at the same time. Without a
	 * version, the current version is loaded, with the bundled library fallback of `getComposedSchema`;
	 * a version given explicitly, as the daemon gives it, loads exactly or fails.
	 */
	async getSchema(version?: string): Promise<Schemas> {
		const normalizedVersion = version === undefined ? '' : normalizeVersion(version);
		if (!normalizedVersion) {
			return this.getComposedSchema(this.currentVersion);
		}

		const cached = this.schemaCache.get(normalizedVersion);
		if (cached) {
			return cached;
		}

		const pending = this.loadSchema(normalizedVersion);
		this.schemaCache.set(normalizedVersion, pending);
		// A failed load is not kept, so the next call tries again.
		pending.catch(() => {
			if (this.schemaCache.get(normalizedVersion) === pending) {
				this.schemaCache.delete(normalizedVersion);
			}
		});
		return pending;
	}

	/**
	 * Load a version the manager composed: the current version, or a detected version with
	 * LIBRARY_SCHEMAS added. When a standard version followed by LIBRARY_SCHEMAS cannot be loaded, the
	 * bundled library schemas stand in, as `bundledLibraryFallback` gives them, and one line names
	 * what ran. The outcome is kept, so the fetch is not tried again for every keystroke; a failure
	 * of the stand-in as well is not kept and reports the original error.
	 */
	private getComposedSchema(version: string): Promise<Schemas> {
		const fallback = bundledLibraryFallback(version);
		if (!fallback) {
			return this.getSchema(version);
		}
		const cached = this.composedCache.get(version);
		if (cached) {
			return cached;
		}
		const pending = this.getSchema(version).catch(async (error: unknown) => {
			const reason = error instanceof Error ? error.message : String(error);
			try {
				const schemas = await this.getSchema(fallback);
				log.error(
					`[HED] Could not load HED ${version} (${reason}); using bundled ${fallback}. Tags of the newer releases are unavailable until the language server restarts.`,
				);
				return schemas;
			} catch {
				throw error;
			}
		});
		this.composedCache.set(version, pending);
		pending.catch(() => {
			if (this.composedCache.get(version) === pending) {
				this.composedCache.delete(version);
			}
		});
		return pending;
	}

	/**
	 * The version actually loaded for a spec, written like a spec and including partnered library
	 * schemas: `8.4.0`, or `8.4.0,sc:score_2.1.0,la:lang_1.1.0`. It differs from the spec only when
	 * the bundled fallback stands in for the default, so a caller can report the version that ran.
	 * Loads the schema when it is not cached yet.
	 */
	async schemaVersionUsed(version?: string): Promise<string> {
		const schemas = await this.getSchema(version);
		return [...schemas.schemas.entries()].map(([prefix, schema]) => describeSchema(schema, prefix)).join(',');
	}

	/**
	 * Drop one version from the cache, so its memory can be reclaimed once no caller holds it, and
	 * return whether it was cached. A later call for the version loads it again.
	 */
	evict(version: string): boolean {
		return this.schemaCache.delete(normalizeVersion(version));
	}

	/**
	 * Route the schema files that hed-validator fetches from GitHub through a disk cache in `dir`, so
	 * a file fetched once loads again without the network (see schemaFileCache.ts). Returns the
	 * function that undoes it. The daemon and the language server (through
	 * `persistLanguageServerDownloads`) call this; the CLI fetches as hed-validator does.
	 */
	persistDownloads(dir: string, options: { timeoutMs: number; onWriteError?: (message: string) => void }): () => void {
		return installSchemaFileCache({ dir, ...options });
	}

	/**
	 * Delete the file of a released part, such as `lang_1.2.0`, from the disk cache that
	 * `persistDownloads` installed, so its next load fetches it again. Returns whether a file was
	 * deleted; without the cache, nothing is.
	 */
	forgetDownload(part: string): boolean {
		return removeCachedPart(part);
	}

	/**
	 * One tag of each schema in a version that is valid on its own, written with its prefix: one for
	 * the standard schema and one for each library, in the order the schemas load. A library merged
	 * with its standard schema marks its own tags with `inLibrary`; a library that is not merged has
	 * no such mark, and every one of its tags is its own. A schema with no such tag is left out, so a
	 * caller can tell that it found none. Loads the version when it is not cached yet.
	 */
	async sampleTags(version: string): Promise<SampleTag[]> {
		const schemas = await this.getSchema(version);
		const samples: SampleTag[] = [];
		for (const [prefix, schema] of schemas.schemas) {
			const parts: Schema[] = (schema as { actualSchemas?: Schema[] }).actualSchemas ?? [schema];
			const libraries = parts.map((part) => part.library).filter((library): library is string => Boolean(library));
			const tags: any[] = Array.from((schema as any).entries.tags as Iterable<[string, any]>, ([, entry]) => entry);
			const merged = tags.some((entry) => entry.getAttributeValue?.('inLibrary'));
			const found = new Map<string, string>();
			for (const entry of tags) {
				const name: string = entry.name ?? '';
				if (
					name === '' ||
					name === '#' ||
					entry.getAttributeValue?.('deprecatedFrom') ||
					NOT_STANDALONE.some((attribute) => entry.hasBooleanAttribute?.(attribute))
				) {
					continue;
				}
				const inLibrary: string = entry.getAttributeValue?.('inLibrary') ?? '';
				const library = merged ? inLibrary : (libraries[0] ?? '');
				if (!found.has(library)) {
					found.set(library, `${prefix ? `${prefix}:` : ''}${entry.shortTagName ?? name}`);
				}
			}
			for (const [library, tag] of found) {
				samples.push({ library, tag });
			}
		}
		return samples;
	}

	/**
	 * Load a schema that is not cached. When the default cannot be fetched, the bundled schema is used.
	 */
	private async loadSchema(normalizedVersion: string): Promise<Schemas> {
		try {
			log.info(`[HED] Loading schema: ${normalizedVersion}`);
			return await buildSchemasFromVersion(normalizedVersion);
		} catch (error) {
			if (normalizedVersion === DEFAULT_HED_SCHEMA) {
				// The default is fetched from GitHub. Fall back to the schema bundled with hed-validator so
				// validation keeps working offline; the warning is logged once, when the schema is first needed.
				const reason = error instanceof Error ? error.message : String(error);
				log.error(
					`[HED] Could not load HED ${DEFAULT_HED_SCHEMA} (${reason}); using bundled ${FALLBACK_HED_SCHEMA}. Tags added in ${DEFAULT_HED_SCHEMA} are unavailable until it loads.`,
				);
				return buildSchemasFromVersion(FALLBACK_HED_SCHEMA);
			}
			log.error(`Failed to load HED schema ${normalizedVersion}:`, error);
			throw error;
		}
	}

	/**
	 * Detect schema version from dataset_description.json in a directory.
	 * Searches up the directory tree to find the BIDS root.
	 */
	async detectSchemaVersion(documentUri: string): Promise<string | null> {
		// Check cache first
		if (this.workspaceVersionCache.has(documentUri)) {
			return this.workspaceVersionCache.get(documentUri)!;
		}

		try {
			// Convert URI to file path
			const filePath = documentUri.startsWith('file://')
				? decodeURIComponent(documentUri.replace('file://', ''))
				: documentUri;

			// Search up the directory tree for dataset_description.json
			let currentDir = path.dirname(filePath);
			const maxDepth = 10; // Prevent infinite loops

			for (let i = 0; i < maxDepth; i++) {
				const descPath = path.join(currentDir, 'dataset_description.json');

				if (fs.existsSync(descPath)) {
					try {
						const content = fs.readFileSync(descPath, 'utf-8');
						const description = JSON.parse(content);
						const version = parseHedVersion(description);

						if (version) {
							log.info(`[HED] Detected schema version from ${descPath}: ${version}`);
							this.workspaceVersionCache.set(documentUri, version);
							return version;
						}
					} catch (parseError) {
						log.error(`Failed to parse ${descPath}:`, parseError);
					}
				}

				// Move up one directory
				const parentDir = path.dirname(currentDir);
				if (parentDir === currentDir) {
					break; // Reached root
				}
				currentDir = parentDir;
			}
		} catch (error) {
			log.error('Error detecting schema version:', error);
		}

		return null;
	}

	/**
	 * Get schema for a document, auto-detecting version if possible.
	 * Always includes library schemas for full autocomplete support.
	 */
	async getSchemaForDocument(documentUri: string): Promise<Schemas> {
		let version = await this.detectSchemaVersion(documentUri);
		if (!version) {
			version = this.currentVersion;
		} else if (!version.includes(':')) {
			// Add library schemas if only base version was detected
			version = [version, ...LIBRARY_SCHEMAS].join(',');
		}
		return this.getComposedSchema(normalizeVersion(version));
	}

	/**
	 * Set the current schema version.
	 * If only a base version is given, library schemas are added automatically.
	 */
	setCurrentVersion(version: string): void {
		const normalized = normalizeVersion(version);
		if (!normalized) {
			this.currentVersion = DEFAULT_FULL_VERSION;
			return;
		}
		// If version doesn't include library schemas, add them
		if (!normalized.includes(':')) {
			this.currentVersion = [normalized, ...LIBRARY_SCHEMAS].join(',');
		} else {
			this.currentVersion = normalized;
		}
	}

	/**
	 * Get the current schema version.
	 */
	getCurrentVersion(): string {
		return this.currentVersion;
	}

	/**
	 * Clear workspace version cache (call when workspace changes).
	 */
	clearWorkspaceCache(): void {
		this.workspaceVersionCache.clear();
	}

	/**
	 * Get all individual schema objects from a Schemas collection.
	 * This includes base schema and any library schemas.
	 */
	private getAllSchemaObjects(schemas: Schemas): any[] {
		const schemaList: any[] = [];

		// Add base schema if exists
		if (schemas.baseSchema) {
			schemaList.push({ schema: schemas.baseSchema, prefix: '' });
		}

		// Add library schemas from the schemas map
		if (schemas.schemas) {
			for (const [prefix, schema] of schemas.schemas) {
				if (prefix && schema !== schemas.baseSchema) {
					schemaList.push({ schema, prefix: `${prefix}:` });
				}
			}
		}

		return schemaList;
	}

	/**
	 * Get all top-level tags from the schema (including library schemas).
	 */
	async getTopLevelTags(version?: string): Promise<HedTag[]> {
		const schemas = await this.getSchema(version);
		const tags: HedTag[] = [];

		for (const { schema, prefix } of this.getAllSchemaObjects(schemas)) {
			if (schema?.entries?.tags) {
				for (const [_key, entry] of schema.entries.tags) {
					// Top-level tags have no parent
					if (!entry.parent) {
						// Filter: only show tags that belong to this schema
						const inLibrary = entry.getAttributeValue?.('inLibrary');
						if (!prefix && inLibrary) continue; // Skip library tags in base schema
						if (prefix && !inLibrary) continue; // Skip base tags in library schemas

						const tag = this.schemaEntryToHedTag(entry, prefix);
						if (tag) {
							tags.push(tag);
						}
					}
				}
			}
		}

		return tags;
	}

	/**
	 * Get child tags of a given parent tag (searches all schemas).
	 */
	async getChildTags(parentShortForm: string, version?: string): Promise<HedTag[]> {
		const schemas = await this.getSchema(version);
		const children: HedTag[] = [];

		// Remove prefix if present for matching
		const cleanParent = parentShortForm.includes(':') ? parentShortForm.split(':')[1] : parentShortForm;

		for (const { schema, prefix } of this.getAllSchemaObjects(schemas)) {
			if (schema?.entries?.tags) {
				for (const [_key, entry] of schema.entries.tags) {
					// Check if parent name matches (case-insensitive)
					if (entry.parent && entry.parent.name.toLowerCase() === cleanParent.toLowerCase()) {
						const tag = this.schemaEntryToHedTag(entry, prefix);
						if (tag) {
							children.push(tag);
						}
					}
				}
			}
		}

		return children;
	}

	/**
	 * Find a tag by its short form (case-insensitive, searches all schemas).
	 */
	async findTag(shortForm: string, version?: string): Promise<HedTag | null> {
		const schemas = await this.getSchema(version);

		// Check if tag has a library prefix
		let prefix = '';
		let tagName = shortForm;
		if (shortForm.includes(':')) {
			[prefix, tagName] = shortForm.split(':');
			prefix = `${prefix}:`;
		}

		for (const { schema, prefix: schemaPrefix } of this.getAllSchemaObjects(schemas)) {
			// If searching with prefix, only search that schema
			if (prefix && schemaPrefix !== prefix) continue;

			if (schema?.entries?.tags) {
				const lowerKey = tagName.toLowerCase();
				if (schema.entries.tags.hasEntry(lowerKey)) {
					const entry = schema.entries.tags.getEntry(lowerKey);
					return this.schemaEntryToHedTag(entry, schemaPrefix);
				}
			}
		}

		return null;
	}

	/**
	 * Search for tags matching a prefix (case-insensitive, searches all schemas).
	 */
	async searchTags(prefix: string, version?: string): Promise<HedTag[]> {
		const schemas = await this.getSchema(version);
		const matches: HedTag[] = [];

		// Check if search has a library prefix
		let libraryPrefix = '';
		let searchPrefix = prefix;
		if (prefix.includes(':')) {
			[libraryPrefix, searchPrefix] = prefix.split(':');
			libraryPrefix = `${libraryPrefix}:`;
		}
		const lowerPrefix = searchPrefix.toLowerCase();

		for (const { schema, prefix: schemaPrefix } of this.getAllSchemaObjects(schemas)) {
			// If searching with prefix, only search that schema
			if (libraryPrefix && schemaPrefix !== libraryPrefix) continue;

			if (schema?.entries?.tags) {
				for (const [_key, entry] of schema.entries.tags) {
					// Filter: only show tags that belong to this schema
					const inLibrary = entry.getAttributeValue?.('inLibrary');
					if (!schemaPrefix && inLibrary) continue; // Skip library tags in base schema
					if (schemaPrefix && !inLibrary) continue; // Skip base tags in library schemas

					const tagName = entry.name || '';
					if (tagName.toLowerCase().startsWith(lowerPrefix)) {
						const tag = this.schemaEntryToHedTag(entry, schemaPrefix);
						if (tag) {
							matches.push(tag);
						}
					}
				}
			}
		}

		return matches;
	}

	/**
	 * Get available library schema prefixes.
	 */
	async getLibraryPrefixes(version?: string): Promise<string[]> {
		const schemas = await this.getSchema(version);
		const prefixes: string[] = [];

		if (schemas.schemas) {
			for (const [prefix] of schemas.schemas) {
				if (prefix) {
					prefixes.push(prefix);
				}
			}
		}

		return prefixes;
	}

	/**
	 * Search for tags containing a substring anywhere in the name.
	 * Returns matches sorted by relevance: prefix matches first,
	 * then substring matches, then token matches for compound queries.
	 */
	async searchTagsContaining(query: string, version?: string): Promise<HedTag[]> {
		const schemas = await this.getSchema(version);
		const prefixMatches: HedTag[] = [];
		const containsMatches: HedTag[] = [];
		const tokenMatches: HedTag[] = [];
		const lowerQuery = query.toLowerCase();

		// Tokenize compound queries: "muscle-artifact" or "muscle artifact" -> ["muscle", "artifact"]
		const queryTokens = lowerQuery.split(/[-\s]+/).filter((t) => t.length > 0);
		const isCompound = queryTokens.length > 1;

		for (const { schema, prefix } of this.getAllSchemaObjects(schemas)) {
			if (schema?.entries?.tags) {
				for (const [_key, entry] of schema.entries.tags) {
					const tagName = entry.name || '';
					const lowerName = tagName.toLowerCase();

					// Filter: only show tags that belong to this schema
					// - Base schema (no prefix): show tags WITHOUT inLibrary attribute
					// - Library schema (with prefix): show tags WITH inLibrary attribute
					const inLibrary = entry.getAttributeValue?.('inLibrary');
					if (!prefix && inLibrary) {
						// Skip library tags when iterating base schema
						continue;
					}
					if (prefix && !inLibrary) {
						// Skip base schema tags when iterating library schemas
						continue;
					}

					if (lowerName.startsWith(lowerQuery)) {
						const tag = this.schemaEntryToHedTag(entry, prefix);
						if (tag) prefixMatches.push(tag);
					} else if (lowerName.includes(lowerQuery)) {
						const tag = this.schemaEntryToHedTag(entry, prefix);
						if (tag) containsMatches.push(tag);
					} else if (isCompound) {
						// Match if any query token exactly equals a hyphen-delimited tag name token.
						// e.g., "muscle artifact" matches "emg-artifact" via shared "artifact" token.
						const nameTokens = lowerName.split('-');
						const hasMatch = queryTokens.some((qt) => nameTokens.includes(qt));
						if (hasMatch) {
							const tag = this.schemaEntryToHedTag(entry, prefix);
							if (tag) tokenMatches.push(tag);
						}
					}
				}
			}
		}

		// Return prefix matches first, then substring matches, then token matches
		return [...prefixMatches, ...containsMatches, ...tokenMatches];
	}

	/**
	 * Get all tags from all schemas.
	 */
	async getAllTags(version?: string): Promise<HedTag[]> {
		const schemas = await this.getSchema(version);
		const tags: HedTag[] = [];

		for (const { schema, prefix } of this.getAllSchemaObjects(schemas)) {
			if (schema?.entries?.tags) {
				for (const [_key, entry] of schema.entries.tags) {
					// Filter: only show tags that belong to this schema
					const inLibrary = entry.getAttributeValue?.('inLibrary');
					if (!prefix && inLibrary) continue; // Skip library tags in base schema
					if (prefix && !inLibrary) continue; // Skip base tags in library schemas

					const tag = this.schemaEntryToHedTag(entry, prefix);
					if (tag) tags.push(tag);
				}
			}
		}

		return tags;
	}

	/**
	 * Find tags that allow extension and could be parent for a given term.
	 * Uses fuzzy matching on tag names and descriptions.
	 */
	async findExtensibleParents(term: string, version?: string): Promise<HedTag[]> {
		const schemas = await this.getSchema(version);
		const matches: HedTag[] = [];
		const lowerTerm = term.toLowerCase();
		const termWords = lowerTerm.split(/[-_\s]+/);

		for (const { schema, prefix } of this.getAllSchemaObjects(schemas)) {
			if (schema?.entries?.tags) {
				for (const [_key, entry] of schema.entries.tags) {
					// Only consider tags that allow extension
					if (!entry.hasBooleanAttribute?.('extensionAllowed')) continue;

					const tagName = (entry.name || '').toLowerCase();
					const description = (entry.valueAttributeNames?.get?.('description') || '').toLowerCase();

					// Check if term or its parts appear in tag name or description
					let score = 0;
					for (const word of termWords) {
						if (tagName.includes(word)) score += 3;
						if (description.includes(word)) score += 1;
					}

					if (score > 0) {
						const tag = this.schemaEntryToHedTag(entry, prefix);
						if (tag) {
							(tag as any).matchScore = score;
							matches.push(tag);
						}
					}
				}
			}
		}

		// Sort by match score (highest first)
		matches.sort((a, b) => ((b as any).matchScore || 0) - ((a as any).matchScore || 0));
		return matches.slice(0, 10); // Limit to top 10
	}

	/**
	 * Convert a schema entry to our HedTag type.
	 * @param entry The schema entry
	 * @param prefix Library schema prefix (e.g., "sc:" for SCORE) or empty for standard
	 */
	private schemaEntryToHedTag(entry: any, prefix: string = ''): HedTag | null {
		if (!entry) return null;

		// Get description from valueAttributeNames Map
		const description = entry.valueAttributeNames?.get?.('description') || '';

		// Get suggested and related tags
		const suggestedTag = this.getValueAttribute(entry, 'suggestedTag');
		const relatedTag = this.getValueAttribute(entry, 'relatedTag');
		const unitClass = this.getValueAttribute(entry, 'unitClass');
		const defaultUnits = entry.valueAttributeNames?.get?.('defaultUnits') || undefined;

		const attributes: HedTagAttributes = {
			extensionAllowed: entry.hasBooleanAttribute?.('extensionAllowed') ?? false,
			takesValue: entry.hasBooleanAttribute?.('takesValue') ?? false,
			unitClass,
			suggestedTag,
			relatedTag,
			requireChild: entry.hasBooleanAttribute?.('requireChild') ?? false,
			unique: entry.hasBooleanAttribute?.('unique') ?? false,
			defaultUnits,
		};

		// SchemaTag has shortTagName and longTagName getters
		const baseName = entry.shortTagName || entry.name || '';
		const shortForm = prefix + baseName;
		const longForm = prefix + (entry.longTagName || entry.longName || entry.name || '');

		return {
			shortForm,
			longForm,
			description,
			parent: entry.parent?.name || null,
			children: [], // Could be populated but not needed for basic features
			attributes,
		};
	}

	/**
	 * Get a value attribute as an array.
	 */
	private getValueAttribute(entry: any, attrName: string): string[] {
		const value = entry.valueAttributeNames?.get?.(attrName);
		if (!value) return [];
		if (Array.isArray(value)) return value;
		if (typeof value === 'string') return [value];
		return [];
	}

	/**
	 * Clear all caches.
	 */
	clearCache(): void {
		this.schemaCache.clear();
		this.composedCache.clear();
	}
}

// Export singleton instance
export const schemaManager = new SchemaManager();

/**
 * Keep the schema files the language server fetches on disk, so a schema loaded in one session
 * loads in the next without GitHub. The directory comes from the client's initialization options
 * (see `languageServerSchemaCacheDir`); the first file that cannot be written is logged with `log`,
 * later ones are not, and a failed write never fails the load. Returns the directory and the
 * function that undoes the install.
 */
export function persistLanguageServerDownloads(
	initializationOptions: unknown,
	log: (message: string) => void,
): { dir: string; undo: () => void } {
	const dir = languageServerSchemaCacheDir(initializationOptions);
	let writeErrorLogged = false;
	const undo = schemaManager.persistDownloads(dir, {
		timeoutMs: LANGUAGE_SERVER_SCHEMA_TIMEOUT_MS,
		onWriteError: (message) => {
			if (!writeErrorLogged) {
				writeErrorLogged = true;
				log(`[HED] Schema file not kept on disk in ${dir}: ${message}; later write failures are not logged`);
			}
		},
	});
	return { dir, undo };
}
