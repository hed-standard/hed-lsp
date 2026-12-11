/**
 * HED Code Action Provider
 * Provides Quick Fixes for TAG_INVALID diagnostics using the active suggestion engine.
 */

import { type CodeAction, CodeActionKind, type Diagnostic, TextEdit } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { schemaManager } from './engine/schemaManager.js';

/** Maximum character length of a single invalid tag candidate eligible for Quick Fixes. */
const MAX_TAG_LENGTH = 100;

/** Maximum number of suggested tags turned into Quick Fixes per diagnostic. */
const MAX_SUGGESTIONS = 5;

/** Characters that cannot appear in a single HED tag token. */
const DISALLOWED_TAG_CHARS = /[,()"{}\s]/;

/** Pattern to extract a quoted tag name from a validator diagnostic message as fallback. */
const QUOTED_TAG_PATTERN = /["'`]([^"'`,(){}\s]{1,100})["'`]/;

export interface CodeActionOptions {
	/**
	 * Fetch suggested HED schema tags for an invalid tag string.
	 * Returns suggested tag short forms (e.g., `["Building"]`), or empty on failure.
	 */
	suggest: (tag: string) => Promise<string[]>;
	/** Optional schema version spec used to check whether suggested tags allow extension. */
	schemaVersion?: string;
}

/**
 * Whether `text` looks like a single HED tag token suitable for suggestion lookup and replacement.
 */
function isSingleTagText(text: string): boolean {
	return text.length > 0 && text.length <= MAX_TAG_LENGTH && !DISALLOWED_TAG_CHARS.test(text);
}

/**
 * Extract the invalid tag text for a `TAG_INVALID` diagnostic from `document` at `diagnostic.range`,
 * falling back to a quoted tag name in `diagnostic.message` only when the range text is empty.
 * Returns `null` when the range spans multiple tags or is otherwise unsuitable for replacement.
 */
export function extractInvalidTag(document: TextDocument, diagnostic: Diagnostic): string | null {
	const rangeText = document.getText(diagnostic.range).trim();
	if (rangeText.length > 0) {
		return isSingleTagText(rangeText) ? rangeText : null;
	}
	const messageText = typeof diagnostic.message === 'string' ? diagnostic.message : diagnostic.message.value;
	const match = QUOTED_TAG_PATTERN.exec(messageText);
	if (match && isSingleTagText(match[1])) {
		return match[1];
	}
	return null;
}

/**
 * Check whether a suggested tag allows extension (`extensionAllowed`) in the given schema.
 */
async function isExtensibleTag(tagShortForm: string, schemaVersion?: string): Promise<boolean> {
	try {
		const tag = await schemaManager.findTag(tagShortForm, schemaVersion);
		return tag?.attributes.extensionAllowed ?? false;
	} catch {
		try {
			const fallback = await schemaManager.findTag(tagShortForm);
			return fallback?.attributes.extensionAllowed ?? false;
		} catch {
			return false;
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

	const actions: CodeAction[] = [];

	for (const diagnostic of invalidTagDiagnostics) {
		const invalidTag = extractInvalidTag(document, diagnostic);
		if (!invalidTag) {
			continue;
		}

		// If the invalid tag has a slash path, query the leaf segment when non-empty, otherwise the full tag.
		const hasSlash = invalidTag.includes('/');
		const hasLibraryPrefix = invalidTag.includes(':');
		const leaf = hasSlash ? invalidTag.slice(invalidTag.lastIndexOf('/') + 1) : invalidTag;
		const query = leaf.length > 0 ? leaf : invalidTag;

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

			if (canExtendTerm && (await isExtensibleTag(suggested, options.schemaVersion))) {
				const extended = `${suggested}/${invalidTag}`;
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
