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
		const occurrences = new Map<string, number>();
		return allIssues.map((issue) => convertIssue(issue, hedString, occurrences));
	} catch (error) {
		// The validator throws some HED issues instead of returning them, such as a repeated tag
		// (TAG_EXPRESSION_REPEATED). Such an issue is reported as the validator's issue it is.
		const thrown = thrownHedIssue(error);
		if (thrown) {
			return [convertIssue(thrown, hedString)];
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
function convertIssue(issue: any, hedString: string, occurrences = new Map<string, number>()): ValidationIssue {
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

			// If we have a tag name but no bounds yet, search for it. The validator names a library tag
			// without its prefix (`Nonexistent-tag` for `la:Nonexistent-tag`), so a prefixed occurrence
			// counts, with its prefix in the range. When several issues of one code name the same tag,
			// the nth issue gets the nth occurrence, in the order the validator reports them.
			if (!bounds && tagName) {
				const found = findTagOccurrences(hedString, tagName);
				if (found.length > 0) {
					const key = `${hedCode}\n${tagName.toLowerCase()}`;
					const seen = occurrences.get(key) ?? 0;
					occurrences.set(key, seen + 1);
					bounds = found[Math.min(seen, found.length - 1)];
				}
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
	};
}

/** A library prefix before a tag, such as `la:` or `sc:`, ending where the tag starts. */
const PREFIX_BEFORE = /[A-Za-z][A-Za-z0-9_]*:$/;

/**
 * The bounds of every whole occurrence of a tag in a HED string, in string order, compared without
 * regard to case. An occurrence may carry a library prefix (`la:Word` for the tag `Word`); its
 * bounds then start at the prefix, so the whole tag as written is marked. A whole occurrence stands
 * between delimiters (start or end, comma, parenthesis, or space), and may be followed by a slash.
 */
function findTagOccurrences(hedString: string, tagName: string): [number, number][] {
	const lowerHed = hedString.toLowerCase();
	const lowerTag = tagName.toLowerCase();
	const separators = /[,() ]/;
	const found: [number, number][] = [];
	if (!lowerTag) {
		return found;
	}
	for (let index = lowerHed.indexOf(lowerTag); index !== -1; index = lowerHed.indexOf(lowerTag, index + 1)) {
		const end = index + tagName.length;
		const afterOk = end >= hedString.length || separators.test(hedString[end]) || hedString[end] === '/';
		if (!afterOk) {
			continue;
		}
		let start = index;
		const prefix = PREFIX_BEFORE.exec(hedString.slice(0, index));
		if (prefix) {
			start = index - prefix[0].length;
		}
		if (start === 0 || separators.test(hedString[start - 1])) {
			found.push([start, end]);
		}
	}
	return found;
}

/**
 * Quick validation check - returns true if the HED string has issues.
 */
export async function hasValidationErrors(hedString: string, schemas: Schemas): Promise<boolean> {
	const issues = await validateHedString(hedString, schemas);
	return issues.some((issue) => issue.level === 'error');
}
