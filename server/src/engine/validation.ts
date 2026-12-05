/**
 * HED Validation Module
 * Wraps hed-validator for HED string validation.
 */

import type { Schemas } from 'hed-validator';
import { IssueError, parseHedString } from 'hed-validator';
import type { ValidationIssue } from './types.js';

/**
 * Remove {column_name} placeholders from a HED string without leaving empty tags.
 * Handles cases like "Tag, {column}" -> "Tag" and "({column}, Tag)" -> "(Tag)"
 */
function removePlaceholders(hedString: string): string {
	// Pattern matches placeholders with optional surrounding comma and whitespace
	// This handles: ", {col}", "{col}, ", "{col}" at start/end
	let result = hedString;

	// Remove placeholder with preceding comma: ", {col}" or " , {col}"
	result = result.replace(/\s*,\s*\{[^}]+\}/g, '');

	// Remove placeholder with following comma: "{col}, " or "{col} ,"
	result = result.replace(/\{[^}]+\}\s*,\s*/g, '');

	// Remove standalone placeholders: "{col}"
	result = result.replace(/\{[^}]+\}/g, '');

	// Clean up any remaining issues
	// Remove double commas that might result
	result = result.replace(/,\s*,/g, ',');

	// Remove leading/trailing commas from groups
	result = result.replace(/\(\s*,/g, '(');
	result = result.replace(/,\s*\)/g, ')');

	// Remove empty groups
	result = result.replace(/\(\s*\)/g, '');

	// Clean up leading/trailing commas
	result = result.replace(/^\s*,\s*/, '');
	result = result.replace(/\s*,\s*$/, '');

	return result.trim();
}

/**
 * Validate a HED string and return issues.
 */
export async function validateHedString(hedString: string, schemas: Schemas): Promise<ValidationIssue[]> {
	// Skip validation for empty strings
	if (!hedString.trim()) {
		return [];
	}

	// Handle curly brace placeholders - remove them for validation
	// {column_name} placeholders are assembly markers and should not be validated
	const cleanedHed = removePlaceholders(hedString);

	// If only placeholders, skip validation
	if (!cleanedHed.trim()) {
		return [];
	}

	try {
		// parseHedString returns [ParsedHedString | null, Issue[], Issue[]]
		// First array is syntax issues, second is semantic issues
		const [_parsed, syntaxIssues, semanticIssues] = parseHedString(
			cleanedHed,
			schemas,
			true, // definitionsAllowed
			true, // placeholdersAllowed
			true, // fullValidation
		);

		const allIssues = [...syntaxIssues, ...semanticIssues];
		return locateTags(
			allIssues.map((issue) => convertIssue(issue, hedString)),
			hedString,
			schemas,
		);
	} catch (error) {
		// The validator throws some HED issues instead of returning them, such as a repeated tag
		// (TAG_EXPRESSION_REPEATED). Such an issue is reported as the validator's issue it is.
		const thrown = thrownHedIssue(error);
		if (thrown) {
			return locateTags([convertIssue(thrown, hedString)], hedString, schemas);
		}
		// Return a generic error if parsing fails unexpectedly
		return [
			{
				hedCode: 'INTERNAL_ERROR',
				internalCode: 'internalError',
				level: 'error',
				message: `Validation error: ${error instanceof Error ? error.message : String(error)}`,
			},
		];
	}
}

/**
 * HED codes that stand for a failure of the validator itself and not for a mistake in the string:
 * an issue with one of these is not reported as a HED issue, and an issue returned with one of
 * them is mapped from its internal code instead.
 */
const GENERIC_CODES = ['INTERNAL_ERROR', 'GENERICERROR', 'GENERIC_ERROR', 'UNKNOWN'];

/**
 * The issue carried by an exception that the validator threw to report a mistake in the string, or
 * undefined for any other exception. The validator throws an IssueError, which carries the issue it
 * stands for (its HED code, message, and parameters). An IssueError whose issue has no HED code or
 * only a generic one reports a failure of the validator, such as an internal error it raised, and an
 * exception of any other type, such as a stack overflow, is not an issue: both stay internal errors.
 */
function thrownHedIssue(error: unknown): IssueError['issue'] | undefined {
	if (!(error instanceof IssueError)) {
		return undefined;
	}
	const hedCode: unknown = error.issue?.hedCode;
	return typeof hedCode === 'string' && hedCode !== '' && !GENERIC_CODES.includes(hedCode) ? error.issue : undefined;
}

/**
 * Map internal error codes to HED error codes when hedCode is missing.
 */
const internalCodeToHedCode: Record<string, string> = {
	unclosedParentheses: 'PARENTHESES_MISMATCH',
	unopenedParentheses: 'PARENTHESES_MISMATCH',
	extraDelimiter: 'TAG_EMPTY',
	invalidTag: 'TAG_INVALID',
	duplicateTag: 'TAG_DUPLICATE',
	multipleUniqueTags: 'TAG_NOT_UNIQUE',
	childRequired: 'TAG_REQUIRES_CHILD',
	invalidValue: 'VALUE_INVALID',
	unitClassInvalidUnit: 'UNITS_INVALID',
	invalidPlaceholder: 'PLACEHOLDER_INVALID',
	missingRequiredColumn: 'SIDECAR_KEY_MISSING',
};

/**
 * HED codes that are warnings rather than errors.
 * Based on HED specification Appendix B.
 */
const WARNING_CODES = new Set(['SIDECAR_KEY_MISSING', 'TAG_EXTENDED', 'ELEMENT_DEPRECATED']);

/**
 * Convert a hed-validator Issue to our ValidationIssue type.
 * Extracts position information from various parameter formats.
 */
function convertIssue(issue: any, hedString: string): ConvertedIssue {
	// Parse parameters if it's a string (may be nested)
	let params = issue.parameters || {};
	if (typeof params === 'string') {
		try {
			params = JSON.parse(params);
		} catch {
			params = {};
		}
	}
	// Handle nested parameters string
	if (params.parameters && typeof params.parameters === 'string') {
		try {
			const nestedParams = JSON.parse(params.parameters.replace('Issue parameters: ', ''));
			params = { ...params, ...nestedParams };
		} catch {
			// Ignore nested parsing errors
		}
	}

	// Get HED code - if it's a generic error, try to use the internal code instead
	let hedCode = issue.hedCode || issue.code;

	// Try multiple sources for internal code
	let internalCode = issue.internalCode || params.internalCode;

	// If still no internal code, try to extract from message
	if (!internalCode && issue.message) {
		const match = issue.message.match(/"internalCode"\s*:\s*"([^"]+)"/);
		if (match) {
			internalCode = match[1];
		}
	}

	// If hedCode is generic or missing, try to map from internal code
	if (!hedCode || GENERIC_CODES.includes(hedCode)) {
		if (internalCode && internalCodeToHedCode[internalCode]) {
			hedCode = internalCodeToHedCode[internalCode];
		} else if (internalCode) {
			hedCode = internalCode.toUpperCase();
		}
	}
	hedCode = hedCode || 'UNKNOWN';

	// Try to extract bounds from different parameter formats
	let bounds: [number, number] | undefined = params.bounds;
	let search: ConvertedIssue['search'];

	if (!bounds) {
		// Check for index (used by PARENTHESES_MISMATCH)
		if (params.index !== undefined) {
			const idx = parseInt(params.index, 10);
			if (!Number.isNaN(idx)) {
				// Highlight just the character at the index
				bounds = [idx, idx + 1];
			}
		}

		// Check for tag - can be string or ParsedHedTag object
		if (!bounds && params.tag) {
			let tagName: string | undefined;

			if (typeof params.tag === 'string') {
				tagName = params.tag;
			} else if (typeof params.tag === 'object') {
				// ParsedHedTag object - try various properties
				tagName =
					params.tag.originalTag ||
					params.tag.formattedTag ||
					params.tag.canonicalTag ||
					(params.tag.originalBounds
						? hedString.slice(params.tag.originalBounds[0], params.tag.originalBounds[1])
						: undefined);

				// If the tag object has originalBounds, use them directly
				if (params.tag.originalBounds && Array.isArray(params.tag.originalBounds)) {
					bounds = params.tag.originalBounds as [number, number];
				}
			}

			// A tag named without bounds is looked for in the string afterwards, by `locateTags`, which
			// sees every issue of the string at once.
			if (!bounds && tagName) {
				search = {
					tag: tagName,
					library: typeof params.library === 'string' ? params.library : undefined,
				};
			}
		}
	}

	// Clean up message - remove embedded generic error codes if we've remapped them
	let message = issue.message || 'Unknown validation error';
	const genericMessagePatterns = ['[INTERNAL_ERROR]', '[GENERICERROR]', '[GENERIC_ERROR]'];
	for (const pattern of genericMessagePatterns) {
		if (!GENERIC_CODES.includes(hedCode) && message.includes(pattern)) {
			// Replace the embedded generic code with our mapped code
			message = message.replace(pattern, `[${hedCode}]`);
			message = message.replace(/Unknown HED error "[^"]+"/, `${hedCode.replace(/_/g, ' ').toLowerCase()}`);
			message = message.replace(/genericerror/gi, hedCode.replace(/_/g, ' ').toLowerCase());
			break;
		}
	}

	// Determine level from issue or from HED code classification
	let level: 'error' | 'warning' = 'error';
	if (issue.level === 'warning' || WARNING_CODES.has(hedCode)) {
		level = 'warning';
	}

	return {
		hedCode,
		internalCode: issue.internalCode || '',
		level,
		message,
		bounds,
		search,
	};
}

/** An issue, with the tag to look for in the string when the validator gave no bounds. */
interface ConvertedIssue extends ValidationIssue {
	search?: {
		/** The tag as the validator names it: a library tag without its prefix. */
		tag: string;
		/** The prefix the issue is about, when the validator names it (TAG_NAMESPACE_PREFIX_INVALID). */
		library?: string;
	};
}

/** One tag as written in a HED string, between delimiters, with its library prefix if it has one. */
interface TagToken {
	start: number;
	end: number;
	/** The prefix without its colon, or the empty string. */
	prefix: string;
	/** The tag after the prefix. */
	body: string;
	/** The tag as written, prefix included. */
	text: string;
}

const LIBRARY_PREFIX = /^([A-Za-z][A-Za-z0-9_]*):/;

/**
 * The tags of a HED string as written: the text between the start or end of the string, commas, and
 * parentheses, without the spaces around it. A tag cannot contain those delimiters, so text inside a
 * value, such as `Bogus` in `Description/a Bogus here`, is never a tag of its own.
 */
function tagTokens(hedString: string): TagToken[] {
	const tokens: TagToken[] = [];
	let from = 0;
	for (let index = 0; index <= hedString.length; index++) {
		if (index < hedString.length && !',()'.includes(hedString[index])) {
			continue;
		}
		let start = from;
		let end = index;
		while (start < end && /\s/.test(hedString[start])) start++;
		while (end > start && /\s/.test(hedString[end - 1])) end--;
		if (end > start) {
			const text = hedString.slice(start, end);
			const prefix = LIBRARY_PREFIX.exec(text);
			tokens.push({
				start,
				end,
				prefix: prefix ? prefix[1] : '',
				body: prefix ? text.slice(prefix[0].length) : text,
				text,
			});
		}
		from = index + 1;
	}
	return tokens;
}

/**
 * The tags as written that an issue can be about: the tag it names, with or without a prefix, alone
 * or with a value after a slash, compared without regard to case. An issue that names a prefix
 * matches only tags with that prefix.
 */
function candidateTokens(tokens: TagToken[], search: NonNullable<ConvertedIssue['search']>): TagToken[] {
	const tag = search.tag.toLowerCase();
	return tokens.filter((token) => {
		const body = token.body.toLowerCase();
		if (body !== tag && !body.startsWith(`${tag}/`)) {
			return false;
		}
		return search.library === undefined || token.prefix.toLowerCase() === search.library.toLowerCase();
	});
}

/** The HED codes of the issues a tag has when it is validated alone. */
function codesAlone(text: string, schemas: Schemas): string[] {
	try {
		const [, syntaxIssues, semanticIssues] = parseHedString(text, schemas, true, true, true);
		return [...syntaxIssues, ...semanticIssues].map((issue) => convertIssue(issue, text).hedCode);
	} catch (error) {
		const thrown = thrownHedIssue(error);
		return thrown ? [convertIssue(thrown, text).hedCode] : [];
	}
}

/**
 * Give the issues that name a tag the range of that tag as written, prefix included. The validator
 * names a library tag without its prefix (`Nonexistent-tag` for `la:Nonexistent-tag`) and gives no
 * bounds, so the tag is looked for among the tags of the string. The issues of one code that name
 * the same tag take its candidate occurrences in order, when there are as many of each. When there
 * are more candidates, a candidate is kept only if validating it alone gives an issue of that code,
 * which drops a valid `la:Noun` for an issue about `Noun`. When the candidates still do not match
 * the issues one to one, the issues get no bounds, so the editor marks the whole string rather than
 * a wrong tag.
 */
function locateTags(issues: ConvertedIssue[], hedString: string, schemas: Schemas): ValidationIssue[] {
	const groups = new Map<string, ConvertedIssue[]>();
	for (const issue of issues) {
		if (issue.search) {
			const key = `${issue.hedCode}\n${issue.search.tag.toLowerCase()}\n${issue.search.library ?? ''}`;
			groups.set(key, [...(groups.get(key) ?? []), issue]);
		}
	}
	if (groups.size > 0) {
		const tokens = tagTokens(hedString);
		for (const group of groups.values()) {
			const search = group[0].search!;
			let candidates = candidateTokens(tokens, search);
			if (candidates.length > group.length) {
				candidates = candidates.filter((token) => codesAlone(token.text, schemas).includes(group[0].hedCode));
			}
			if (candidates.length === group.length) {
				group.forEach((issue, index) => {
					issue.bounds = [candidates[index].start, candidates[index].end];
				});
			}
		}
	}
	return issues.map(({ search: _search, ...issue }) => issue);
}

/**
 * Quick validation check - returns true if the HED string has issues.
 */
export async function hasValidationErrors(hedString: string, schemas: Schemas): Promise<boolean> {
	const issues = await validateHedString(hedString, schemas);
	return issues.some((issue) => issue.level === 'error');
}
