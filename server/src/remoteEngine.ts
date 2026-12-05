/**
 * Remote engine: validation and suggestions through a HED-LSP daemon over HTTP, for the language
 * server in `remote` mode. The daemon runs the same engine as this process (docs/daemon.md), so a
 * remote answer equals the local one for the same schema; this module only moves the work.
 *
 * Every failure that the local engine can stand in for is a `RemoteEngineUnavailable` with a
 * reason: the daemon is unreachable, it did not answer within the timeout, it answered 429 or 503,
 * it does not serve the schema (400 UNKNOWN_SCHEMA), or it answered something this client does not
 * understand. The caller then runs the local engine for that request. After a failure the engine
 * waits before it tries the network again (the daemon's `Retry-After`, or a fixed pause when there
 * was no answer), so a document that is edited quickly does not wait for a timeout at every keystroke
 * and an engine that asked for a pause gets it.
 *
 * Request text is never logged: a log line names the URL, the status, the time, the number of items,
 * the schema, and the daemon's request ID.
 */

import type { Diagnostic } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { issueToDiagnostic, validateDocument } from './diagnostics.js';
import { SchemaManager, schemaManager } from './engine/schemaManager.js';
import { suggestBatch } from './engine/suggestionEngine.js';
import type { HedRegion, ValidationIssue } from './types.js';

/** Where validation and suggestions run. */
export type EngineMode = 'remote' | 'local';

export interface EngineSettings {
	mode: EngineMode;
	/** The daemon's base URL, without a trailing slash, such as https://hedtools.org/hed-lsp. */
	url: string;
}

/** The public engine, the default of the `hed.engine.url` setting. */
export const DEFAULT_ENGINE_URL = 'https://hedtools.org/hed-lsp';

/** How long one request may take before the local engine answers instead. */
export const REMOTE_TIMEOUT_MS = 5000;

/**
 * The engine settings from a client's `hed.engine` section. A client that sends no engine settings
 * gets the local engine, so nothing leaves the machine unless the client asked for it; the VS Code
 * extension asks for `remote` by default through its configuration defaults. An unknown mode means
 * local for the same reason. A blank URL means the public engine.
 */
export function resolveEngineSettings(raw: unknown): EngineSettings {
	const section = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
	const mode: EngineMode = section.mode === 'remote' ? 'remote' : 'local';
	const url = typeof section.url === 'string' && section.url.trim() ? section.url.trim() : DEFAULT_ENGINE_URL;
	return { mode, url: url.replace(/\/+$/, '') };
}

/** Why a request went to the local engine. */
export type FallbackReason =
	| 'invalid-url'
	| 'unreachable'
	| 'timeout'
	| 'rate-limited'
	| 'overloaded'
	| 'unknown-schema'
	| 'schema-unavailable'
	| 'schema-substituted'
	| 'unsupported-request'
	| 'bad-response';

/** Words for each reason, for the log and the status bar. */
export const FALLBACK_TEXT: Record<FallbackReason, string> = {
	'invalid-url': 'the engine URL is not an http or https URL',
	unreachable: 'the engine could not be reached',
	timeout: `the engine did not answer within ${REMOTE_TIMEOUT_MS / 1000} seconds`,
	'rate-limited': 'the engine asked to slow down (429)',
	overloaded: 'the engine is busy or starting (503)',
	'unknown-schema': 'the engine does not serve this schema',
	'schema-unavailable': 'the engine could not load this schema',
	'schema-substituted': 'the engine served a different schema than the one requested',
	'unsupported-request': 'the request asks for more than the engine accepts',
	'bad-response': 'the engine gave an answer this version does not understand',
};

/** A request the remote engine could not answer; the local engine answers it instead. */
export class RemoteEngineUnavailable extends Error {
	constructor(
		readonly reason: FallbackReason,
		/** False when the engine was still waiting out an earlier failure and sent nothing. */
		readonly fromNetwork: boolean,
		/** The daemon's error code or HTTP status, or the network error, when there was one. */
		readonly detail?: string,
	) {
		super(`${FALLBACK_TEXT[reason]}${detail ? ` (${detail})` : ''}`);
		this.name = 'RemoteEngineUnavailable';
	}
}

/**
 * The daemon's default limits (docs/daemon.md). A request is split so that no part exceeds them; an
 * item the daemon would refuse is not sent and is answered locally.
 */
export const REMOTE_LIMITS = {
	maxStrings: 100,
	maxStringChars: 4096,
	maxQueries: 50,
	maxSemanticQueries: 20,
	maxQueryChars: 512,
	/** `top` is an integer in this range. */
	minTop: 1,
	maxTop: 50,
	/** Below the daemon's 512 KiB, with room for the rest of the body. */
	maxBodyBytes: 512 * 1024 - 4096,
} as const;

/** The pause after a request that got no answer at all, before the network is tried again. */
const NO_ANSWER_PAUSE_MS = 30_000;
/** The longest pause taken from a `Retry-After` header. */
const MAX_RETRY_AFTER_MS = 600_000;
/** How long a schema the engine refused is sent to the local engine without asking again. */
const UNKNOWN_SCHEMA_PAUSE_MS = 600_000;
/** Validation results kept, by schema and string, so an edit sends again only the strings that changed. */
const MAX_CACHED_RESULTS = 5000;

export interface RemoteEngineOptions {
	timeoutMs?: number;
	/** A monotonic clock in milliseconds; `performance.now` by default. */
	now?: () => number;
	/** Receives one line per request. */
	log?: (line: string) => void;
}

export interface RemoteSuggestOptions {
	schema: string;
	top?: number;
	semantic?: boolean;
}

/** The result of a remote suggestion request. */
export interface RemoteSuggestions {
	/** Suggestions by query, like `suggestBatch`. */
	results: Record<string, string[]>;
	/** Queries the daemon refused or failed on one by one; the caller answers them locally. */
	unanswered: string[];
}

/** One item of a validate response, as the client reads it. */
interface WireValidateItem {
	index: number;
	issues?: { code: string; level: 'error' | 'warning'; message: string; bounds?: [number, number] }[];
	truncated?: boolean;
	error?: { code: string };
}

/** Whether two schema specs name the same set of parts, as the daemon compares them. */
function sameSchema(a: string, b: string): boolean {
	const parts = (spec: string) =>
		spec
			.split(',')
			.map((part) => part.trim())
			.filter(Boolean)
			.sort()
			.join(',');
	return parts(a) === parts(b);
}

/** Split items into consecutive groups of at most `maxCount` items and `maxBytes` bytes of JSON. */
function chunk<T>(items: T[], maxCount: number, maxBytes: number, size: (item: T) => number): T[][] {
	const groups: T[][] = [];
	let current: T[] = [];
	let bytes = 0;
	for (const item of items) {
		const itemBytes = size(item) + 1;
		if (current.length > 0 && (current.length >= maxCount || bytes + itemBytes > maxBytes)) {
			groups.push(current);
			current = [];
			bytes = 0;
		}
		current.push(item);
		bytes += itemBytes;
	}
	if (current.length > 0) {
		groups.push(current);
	}
	return groups;
}

function jsonBytes(value: string): number {
	return Buffer.byteLength(JSON.stringify(value));
}

/** A client of one daemon. Create a new one when the URL changes. */
export class RemoteEngine {
	readonly url: string;
	private readonly timeoutMs: number;
	private readonly now: () => number;
	private readonly log: (line: string) => void;
	private readonly invalidUrl: boolean;
	/** No request is sent before this time, after a failure; the failure it repeats. */
	private pausedUntil = 0;
	private pauseReason: FallbackReason = 'unreachable';
	/** Schemas the engine refused or could not load, until when they go to the local engine. */
	private readonly schemaPauses = new Map<string, { until: number; reason: FallbackReason }>();
	private readonly cache = new Map<string, ValidationIssue[]>();

	constructor(url: string, options: RemoteEngineOptions = {}) {
		this.url = url.replace(/\/+$/, '');
		this.timeoutMs = options.timeoutMs ?? REMOTE_TIMEOUT_MS;
		this.now = options.now ?? (() => performance.now());
		this.log = options.log ?? (() => {});
		let protocol = '';
		try {
			protocol = new URL(this.url).protocol;
		} catch {
			// An unparsable URL is reported as invalid on every request below.
		}
		this.invalidUrl = protocol !== 'http:' && protocol !== 'https:';
	}

	/**
	 * Validate strings against `schema`. The result has one entry per string, in order: its issues,
	 * or undefined when the daemon did not validate it in full (too long to send, an item error, or
	 * issues left out by the daemon's output limits), so the caller validates that string locally.
	 * Throws `RemoteEngineUnavailable` when the request as a whole could not be answered.
	 */
	async validate(strings: string[], schema: string): Promise<(ValidationIssue[] | undefined)[]> {
		const results = new Map<string, ValidationIssue[] | undefined>();
		const toSend: string[] = [];
		for (const text of new Set(strings)) {
			const cached = this.cacheGet(schema, text);
			if (cached) {
				results.set(text, cached);
			} else if (text.length > REMOTE_LIMITS.maxStringChars) {
				results.set(text, undefined);
			} else {
				toSend.push(text);
			}
		}
		if (toSend.length > 0) {
			this.checkReady(schema);
		}
		for (const group of chunk(toSend, REMOTE_LIMITS.maxStrings, REMOTE_LIMITS.maxBodyBytes, jsonBytes)) {
			const body = (await this.post('/v1/validate', { strings: group, schema }, schema, group.length)) as {
				results?: WireValidateItem[];
			};
			if (!Array.isArray(body.results) || body.results.length !== group.length) {
				throw this.fail('bad-response', 'results do not match the strings sent', NO_ANSWER_PAUSE_MS);
			}
			for (const item of body.results) {
				const text = group[item.index];
				if (text === undefined) {
					throw this.fail('bad-response', 'a result index is out of range', NO_ANSWER_PAUSE_MS);
				}
				if (item.error || item.truncated || !Array.isArray(item.issues)) {
					results.set(text, undefined);
					continue;
				}
				const issues: ValidationIssue[] = item.issues.map((issue) => ({
					hedCode: issue.code,
					// The daemon does not return the validator's internal code; no adapter reads it.
					internalCode: '',
					level: issue.level,
					message: issue.message,
					...(issue.bounds ? { bounds: [issue.bounds[0], issue.bounds[1]] as [number, number] } : {}),
				}));
				results.set(text, issues);
				this.cacheSet(schema, text, issues);
			}
		}
		return strings.map((text) => results.get(text));
	}

	/**
	 * Suggest tags for queries. Queries the daemon would refuse (blank or too long) and queries that
	 * failed on their own come back in `unanswered`. Throws `RemoteEngineUnavailable` when the request
	 * as a whole could not be answered.
	 */
	async suggest(queries: string[], options: RemoteSuggestOptions): Promise<RemoteSuggestions> {
		const semantic = options.semantic === true;
		const { top } = options;
		if (top !== undefined && !(Number.isInteger(top) && top >= REMOTE_LIMITS.minTop && top <= REMOTE_LIMITS.maxTop)) {
			// The daemon would refuse the whole request; nothing is sent and nothing is paused.
			throw new RemoteEngineUnavailable('unsupported-request', false, `top ${top}`);
		}
		const unanswered: string[] = [];
		const toSend: string[] = [];
		for (const query of new Set(queries)) {
			if (typeof query !== 'string' || !query.trim() || query.length > REMOTE_LIMITS.maxQueryChars) {
				unanswered.push(query);
			} else {
				toSend.push(query);
			}
		}
		if (toSend.length > 0) {
			this.checkReady(options.schema);
		}
		const entries: [string, string[]][] = [];
		const maxCount = semantic ? REMOTE_LIMITS.maxSemanticQueries : REMOTE_LIMITS.maxQueries;
		for (const group of chunk(toSend, maxCount, REMOTE_LIMITS.maxBodyBytes, jsonBytes)) {
			const request: Record<string, unknown> = { queries: group, schema: options.schema, semantic };
			if (top !== undefined) {
				request.top = top;
			}
			const body = (await this.post('/v1/suggest', request, options.schema, group.length)) as {
				results?: { index: number; suggestions?: { tag: string }[]; error?: unknown }[];
			};
			if (!Array.isArray(body.results) || body.results.length !== group.length) {
				throw this.fail('bad-response', 'results do not match the queries sent', NO_ANSWER_PAUSE_MS);
			}
			for (const item of body.results) {
				const query = group[item.index];
				if (query === undefined) {
					throw this.fail('bad-response', 'a result index is out of range', NO_ANSWER_PAUSE_MS);
				}
				if (item.error || !Array.isArray(item.suggestions)) {
					unanswered.push(query);
				} else {
					entries.push([query, item.suggestions.map((suggestion) => suggestion.tag)]);
				}
			}
		}
		// Object.fromEntries defines own properties, so a query named `__proto__` stays a key.
		return { results: Object.fromEntries(entries), unanswered };
	}

	/** Throw without a request when the URL is invalid or the engine or the schema is paused. */
	private checkReady(schema: string): void {
		if (this.invalidUrl) {
			throw new RemoteEngineUnavailable('invalid-url', false, this.url);
		}
		const now = this.now();
		if (now < this.pausedUntil) {
			throw new RemoteEngineUnavailable(this.pauseReason, false);
		}
		const schemaPause = this.schemaPauses.get(schema);
		if (schemaPause && now < schemaPause.until) {
			throw new RemoteEngineUnavailable(schemaPause.reason, false);
		}
	}

	/** A failure from the network, recorded so that the next requests wait. */
	private fail(reason: FallbackReason, detail?: string, pauseMs = 0, schema?: string): RemoteEngineUnavailable {
		const until = this.now() + pauseMs;
		if (schema !== undefined) {
			this.schemaPauses.set(schema, { until, reason });
		} else if (pauseMs > 0) {
			this.pausedUntil = until;
			this.pauseReason = reason;
		}
		return new RemoteEngineUnavailable(reason, true, detail);
	}

	/** POST a JSON body and return the parsed 200 body, or throw `RemoteEngineUnavailable`. */
	private async post(route: string, body: unknown, schema: string, items: number): Promise<unknown> {
		const started = this.now();
		const target = `${this.url}${route}`;
		let response: Response;
		try {
			response = await fetch(target, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch (error) {
			const name = error instanceof Error ? error.name : '';
			const elapsed = Math.round(this.now() - started);
			if (name === 'TimeoutError' || name === 'AbortError') {
				this.log(`[HED] engine POST ${target}: no answer within ${elapsed} ms`);
				throw this.fail('timeout', undefined, NO_ANSWER_PAUSE_MS);
			}
			const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
			this.log(`[HED] engine POST ${target}: unreachable after ${elapsed} ms${cause ? ` (${cause})` : ''}`);
			throw this.fail('unreachable', cause || undefined, NO_ANSWER_PAUSE_MS);
		}

		let parsed: unknown;
		let readError = '';
		try {
			parsed = await response.json();
		} catch (error) {
			readError = error instanceof Error ? error.name : 'unreadable body';
		}
		const elapsed = Math.round(this.now() - started);
		const requestId = response.headers.get('x-request-id') ?? 'none';
		const envelope = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as {
			error?: { code?: string };
			schema?: { used?: string };
		};
		const code = envelope.error?.code;
		this.log(
			`[HED] engine POST ${target}: ${response.status}${code ? ` ${code}` : ''} in ${elapsed} ms, ${items} items, schema ${schema}, request ${requestId}`,
		);

		if (response.status === 200) {
			if (readError) {
				throw this.fail('bad-response', readError, NO_ANSWER_PAUSE_MS);
			}
			const used = envelope.schema?.used;
			if (typeof used === 'string' && !sameSchema(used, schema)) {
				// The daemon ran a bundled stand-in; the local engine may load the schema that was asked for.
				throw this.fail('schema-substituted', used, UNKNOWN_SCHEMA_PAUSE_MS, schema);
			}
			return parsed;
		}
		const retryAfterMs = this.retryAfterMs(response.headers.get('retry-after'));
		if (response.status === 429) {
			throw this.fail('rate-limited', code, retryAfterMs);
		}
		if (response.status === 503) {
			if (code === 'SCHEMA_UNAVAILABLE') {
				throw this.fail('schema-unavailable', code, retryAfterMs, schema);
			}
			throw this.fail('overloaded', code, retryAfterMs);
		}
		if (response.status === 400 && code === 'UNKNOWN_SCHEMA') {
			throw this.fail('unknown-schema', code, UNKNOWN_SCHEMA_PAUSE_MS, schema);
		}
		if (response.status === 502 || response.status === 504) {
			// A proxy in front of the engine answered because the engine behind it did not.
			throw this.fail('unreachable', `HTTP ${response.status}`, NO_ANSWER_PAUSE_MS);
		}
		throw this.fail('bad-response', code ?? `HTTP ${response.status}`, NO_ANSWER_PAUSE_MS);
	}

	/** A `Retry-After` header in whole seconds as milliseconds, at least one second and at most ten minutes. */
	private retryAfterMs(header: string | null): number {
		const seconds = header !== null && /^\d+$/.test(header.trim()) ? Number(header.trim()) : 1;
		return Math.min(Math.max(seconds, 1) * 1000, MAX_RETRY_AFTER_MS);
	}

	private cacheGet(schema: string, text: string): ValidationIssue[] | undefined {
		const key = `${schema}\n${text}`;
		const hit = this.cache.get(key);
		if (hit) {
			// Map order is insertion order, so moving a hit to the end keeps the least recently used first.
			this.cache.delete(key);
			this.cache.set(key, hit);
		}
		return hit;
	}

	private cacheSet(schema: string, text: string, issues: ValidationIssue[]): void {
		const key = `${schema}\n${text}`;
		this.cache.delete(key);
		this.cache.set(key, issues);
		if (this.cache.size > MAX_CACHED_RESULTS) {
			const oldest = this.cache.keys().next().value;
			if (oldest !== undefined) {
				this.cache.delete(oldest);
			}
		}
	}
}

/**
 * The schema spec the local engine validates a document against, so the remote engine is asked for
 * the same one: the document's `HEDVersion` from dataset_description.json, or `schemaVersion` from
 * the settings, with the library schemas added to a standard version given alone. The composition is
 * the schema manager's own (`setCurrentVersion`), run on a scratch manager so the shared one is not
 * changed.
 */
export async function documentSchemaSpec(documentUri: string, schemaVersion: string | undefined): Promise<string> {
	const detected = await schemaManager.detectSchemaVersion(documentUri);
	const scratch = new SchemaManager();
	scratch.setCurrentVersion(detected ?? schemaVersion ?? '');
	return scratch.getCurrentVersion();
}

/**
 * Diagnostics for a document from the remote engine, in the order the local engine gives them. A
 * string the remote engine did not validate in full is validated locally. Throws
 * `RemoteEngineUnavailable` when the remote engine could not answer, so the caller validates the
 * whole document locally.
 */
export async function validateDocumentRemote(
	engine: RemoteEngine,
	document: TextDocument,
	regions: HedRegion[],
	schemaVersion: string | undefined,
): Promise<Diagnostic[]> {
	const spec = await documentSchemaSpec(document.uri, schemaVersion);
	const results = await engine.validate(
		regions.map((region) => region.content),
		spec,
	);
	const diagnostics: Diagnostic[] = [];
	for (const [index, region] of regions.entries()) {
		const issues = results[index];
		if (issues) {
			diagnostics.push(...issues.map((issue) => issueToDiagnostic(issue, region, document)));
		} else {
			diagnostics.push(...(await validateDocument(document, [region], schemaVersion)));
		}
	}
	return diagnostics;
}

/**
 * Suggestions from the remote engine, with the queries it did not answer one by one answered
 * locally against the same schema. Throws `RemoteEngineUnavailable` when the remote engine could not
 * answer, so the caller answers the whole request locally.
 */
export async function suggestRemote(
	engine: RemoteEngine,
	queries: string[],
	options: RemoteSuggestOptions,
): Promise<Record<string, string[]>> {
	const { results, unanswered } = await engine.suggest(queries, options);
	if (unanswered.length === 0) {
		return results;
	}
	const local = await suggestBatch(unanswered, { schema: options.schema, top: options.top, semantic: false });
	const merged = new Map(Object.entries(results));
	for (const [query, tags] of Object.entries(local)) {
		merged.set(query, tags);
	}
	// Keep the order of the request, like suggestBatch.
	const ordered: [string, string[]][] = [];
	for (const query of new Set(queries)) {
		const tags = merged.get(query);
		if (tags) {
			ordered.push([query, tags]);
		}
	}
	return Object.fromEntries(ordered);
}
