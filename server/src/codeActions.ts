/**
 * HED Code Action Provider
 * Provides Quick Fixes for TAG_INVALID diagnostics using the active suggestion engine.
 */

import { parseHedString, type Schemas } from 'hed-validator';
import { type CodeAction, CodeActionKind, type Diagnostic, TextEdit } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { schemaManager } from './engine/schemaManager.js';

/** Maximum character length of a single invalid tag candidate eligible for Quick Fixes. */
const MAX_TAG_LENGTH = 100;

/** Maximum number of suggested tags turned into Quick Fixes per diagnostic. */
const MAX_SUGGESTIONS = 5;

/** Characters that cannot appear in a single HED tag token. */
const DISALLOWED_TAG_CHARS = /[,()"{}\s]/;

/** Pattern matching a leading HED library prefix such as `la:` or `sc:`. */
const LIBRARY_PREFIX_PATTERN = /^[A-Za-z0-9_]+:/;

/** Valid characters for a single HED extension term appended after `/`. */
const VALID_EXTENSION_TOKEN = /^[A-Za-z0-9_-]+$/;

/** Attributes that disallow appending a free-form extension term onto a suggested tag. */
const DISALLOWED_EXTENSION_ATTRS = ['takesValue', 'reserved', 'topLevelTagGroup', 'tagGroup'] as const;

export interface CodeActionOptions {
	/**
	 * Fetch suggested HED schema tags for an invalid tag string.
	 * Returns suggested tag short forms (e.g., `["Building"]`), or empty on failure.
	 */
	suggest: (tag: string) => Promise<string[]>;
	/** Already-loaded document schemas used to check whether suggested tags allow extension. */
	schemas?: Schemas;
	/** Optional schema version spec used when `schemas` is not supplied by the caller. */
	schemaVersion?: string;
}

/**
 * Whether `text` looks like a single HED tag token suitable for suggestion lookup and replacement.
 * Rejects bare punctuation such as `/` from `extraSlash` diagnostics.
 */
function isSingleTagText(text: string): boolean {
	return (
		text.length > 0 && text.length <= MAX_TAG_LENGTH && !DISALLOWED_TAG_CHARS.test(text) && /[A-Za-z0-9]/.test(text)
	);
}

/**
 * Extract the invalid tag text for a `TAG_INVALID` diagnostic from `document` at `diagnostic.range`.
 * Returns `null` when the range is empty, spans multiple tags, or is otherwise unsuitable for replacement.
 */
export function extractInvalidTag(document: TextDocument, diagnostic: Diagnostic): string | null {
	const rangeText = document.getText(diagnostic.range).trim();
	if (rangeText.length === 0) {
		return null;
	}
	return isSingleTagText(rangeText) ? rangeText : null;
}

/**
 * Whether `suggested/leaf` is a valid HED tag extension under `schemas`.
 * Rejects invalid extension characters, non-extensible tags, value-taking tags (including parents
 * with a `-#` value child such as `Duration`, `Delay`, `Age`, `RGB-red`), reserved/group tags
 * (`Onset`, `Offset`, `Inset`, `Event-context`, `Def`, `Def-expand`, `Definition`), and any
 * candidate that fails HED validation with an error-level issue.
 */
export function canExtendWith(suggested: string, leaf: string, schemas: Schemas | undefined): boolean {
	if (!schemas || !suggested || !VALID_EXTENSION_TOKEN.test(leaf)) {
		return false;
	}

	let prefix = '';
	let tagName = suggested;
	const colonIndex = suggested.indexOf(':');
	if (colonIndex >= 0) {
		prefix = suggested.slice(0, colonIndex);
		tagName = suggested.slice(colonIndex + 1);
	}
	const lowerKey = tagName.toLowerCase();
	if (!lowerKey) {
		return false;
	}

	// Find the tag entry in the matching schema (base or library).
	let matchedEntry: any = null;
	let matchedTags: any = null;
	if (schemas.schemas) {
		for (const [schemaPrefix, schema] of schemas.schemas) {
			if (prefix !== schemaPrefix) {
				continue;
			}
			const tags = (schema as any)?.entries?.tags;
			if (tags?.hasEntry?.(lowerKey)) {
				matchedEntry = tags.getEntry(lowerKey);
				matchedTags = tags;
				break;
			}
		}
	}
	if (!matchedEntry && !prefix) {
		const tags = (schemas.baseSchema as any)?.entries?.tags;
		if (tags?.hasEntry?.(lowerKey)) {
			matchedEntry = tags.getEntry(lowerKey);
			matchedTags = tags;
		}
	}

	if (!matchedEntry?.hasBooleanAttribute?.('extensionAllowed')) {
		return false;
	}
	if (DISALLOWED_EXTENSION_ATTRS.some((attr) => matchedEntry.hasBooleanAttribute?.(attr))) {
		return false;
	}
	if (matchedEntry.valueTag || matchedTags?.hasEntry?.(`${lowerKey}-#`)) {
		return false;
	}

	// Verify with hed-validator against the already-loaded schema so we never emit invalid HED.
	try {
		const [, syntaxIssues, semanticIssues] = parseHedString(`${suggested}/${leaf}`, schemas, true, true, true);
		return [...syntaxIssues, ...semanticIssues].every((issue) => issue.level === 'warning');
	} catch {
		return false;
	}
}

/**
 * Resolve the schemas once for `provideCodeActions` when the caller did not pass `options.schemas`.
 */
async function resolveSchemas(options: CodeActionOptions): Promise<Schemas | undefined> {
	if (options.schemas) {
		return options.schemas;
	}
	try {
		return await schemaManager.getSchema(options.schemaVersion);
	} catch {
		try {
			return await schemaManager.getSchema();
		} catch {
			return undefined;
		}
	}
}

/**
 * Provide Quick Fix code actions for `TAG_INVALID` diagnostics in `diagnostics`.
 */
export async function provideCodeActions(
	document: TextDocument,
	diagnostics: Diagnostic[],
	options: CodeActionOptions,
): Promise<CodeAction[]> {
	const invalidTagDiagnostics = diagnostics.filter((d) => d.code === 'TAG_INVALID' && d.source === 'hed');
	if (invalidTagDiagnostics.length === 0) {
		return [];
	}

	const schemas = await resolveSchemas(options);
	const actions: CodeAction[] = [];

	for (const diagnostic of invalidTagDiagnostics) {
		const invalidTag = extractInvalidTag(document, diagnostic);
		if (!invalidTag) {
			continue;
		}

		// Strip any leading library prefix (e.g., `la:Home` -> `Home`), then query the leaf segment.
		const hasLibraryPrefix = LIBRARY_PREFIX_PATTERN.test(invalidTag);
		const withoutPrefix = hasLibraryPrefix ? invalidTag.replace(LIBRARY_PREFIX_PATTERN, '') : invalidTag;
		const hasSlash = withoutPrefix.includes('/');
		const leaf = hasSlash ? withoutPrefix.slice(withoutPrefix.lastIndexOf('/') + 1) : withoutPrefix;
		const query = leaf.length > 0 ? leaf : withoutPrefix;
		if (!query) {
			continue;
		}

		let rawSuggestions: string[];
		try {
			rawSuggestions = await options.suggest(query);
		} catch {
			continue;
		}

		const seen = new Set<string>();
		const suggestions: string[] = [];
		for (const tag of rawSuggestions) {
			const trimmed = tag.trim();
			if (!trimmed || trimmed.toLowerCase() === invalidTag.toLowerCase()) {
				continue;
			}
			const key = trimmed.toLowerCase();
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			suggestions.push(trimmed);
			if (suggestions.length >= MAX_SUGGESTIONS) {
				break;
			}
		}

		const canExtendTerm = !hasSlash && !hasLibraryPrefix;
		let preferredAssigned = false;

		for (let index = 0; index < suggestions.length; index++) {
			const suggested = suggestions[index];
			const isTop = index === 0;

			if (canExtendTerm && canExtendWith(suggested, leaf, schemas)) {
				const extended = `${suggested}/${leaf}`;
				const extendAction: CodeAction = {
					title: `Extend as ${extended}`,
					kind: CodeActionKind.QuickFix,
					diagnostics: [diagnostic],
					edit: {
						changes: {
							[document.uri]: [TextEdit.replace(diagnostic.range, extended)],
						},
					},
				};
				if (isTop && !preferredAssigned) {
					extendAction.isPreferred = true;
					preferredAssigned = true;
				}
				actions.push(extendAction);
			}

			const replaceAction: CodeAction = {
				title: `Replace with ${suggested}`,
				kind: CodeActionKind.QuickFix,
				diagnostics: [diagnostic],
				edit: {
					changes: {
						[document.uri]: [TextEdit.replace(diagnostic.range, suggested)],
					},
				},
			};
			if (isTop && !preferredAssigned) {
				replaceAction.isPreferred = true;
				preferredAssigned = true;
			}
			actions.push(replaceAction);
		}
	}

	return actions;
}
