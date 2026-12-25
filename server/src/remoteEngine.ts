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

/** How long one validation or suggestion call may take in all, before the local engine answers instead. */
export const REMOTE_TIMEOUT_MS = 5000;

/**
 * Requests in flight to one engine at once. The daemon allows 4 per client; 3 leaves room for a
 * suggestion request while documents are validated.
 */
export const MAX_REMOTE_IN_FLIGHT = 3;

/**
 * The engine settings from a client's `hed.engine` section. A client that sends no engine settings
 * gets the local engine, so nothing leaves the machine unless the client asked for it; the VS Code
 * extension asks for `remote` by default through its configuration defaults. Only the value `remote`
 * means remote; any other value means local for the same reason. A blank URL means the public engine.
 */
export function resolveEngineSettings(raw: unknown): EngineSettings {
	const section = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
	const mode: EngineMode = section.mode === 'remote' ? 'remote' : 'local';
	const url = typeof section.url === 'string' && section.url.trim() ? section.url.trim() : DEFAULT_ENGINE_URL;
	return { mode, url: url.replace(/\/+$/, '') };
}

/** The values of one setting at each level, as VS Code's `WorkspaceConfiguration.inspect` gives them. */
export interface SettingLevels {
	defaultValue?: unknown;
	globalValue?: unknown;
	workspaceValue?: unknown;
	workspaceFolderValue?: unknown;
}

/**
 * The engine settings of a `hed` section. The VS Code extension adds `engineLevels`, the values of
 * `hed.engine.mode` and `hed.engine.url` at each level, because a workspace may only lower the
 * privacy risk: the mode is `remote` only when the user's setting or the default says so and neither
 * the workspace nor the folder says `local`, and the URL comes from the user's setting or the
 * default, never from a workspace. A section without `engineLevels`, from another client, is read
 * as `resolveEngineSettings` reads its `engine`.
 */
export function effectiveEngineSettings(section: unknown): EngineSettings {
	const values = typeof section === 'object' && section !== null ? (section as Record<string, unknown>) : {};
	const levels = values.engineLevels;
	if (typeof levels !== 'object' || levels === null) {
		return resolveEngineSettings(values.engine);
	}
	const given = levels as { mode?: SettingLevels | null; url?: SettingLevels | null };
	const mode = given.mode ?? {};
	const url = given.url ?? {};
	const workspaceLocal = mode.workspaceValue === 'local' || mode.workspaceFolderValue === 'local';
	return resolveEngineSettings({
		mode: workspaceLocal ? 'local' : (mode.globalValue ?? mode.defaultValue),
		url: url.globalValue ?? url.defaultValue,
	});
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
		/** False when nothing was sent: the engine was waiting out an earlier failure, or never asked. */
		readonly fromNetwork: boolean,
		/** The daemon's error code or HTTP status, or the network error, when there was one. */
		readonly detail?: string,
	) {
		super(`${FALLBACK_TEXT[reason]}${detail ? ` (${detail})` : ''}`);
		this.name = 'RemoteEngineUnavailable';
	}

	/**
	 * Whether the user should hear of this fallback. A request the engine was never going to accept,
	 * such as a `top` outside its range, says nothing about the engine.
	 */
	get isEngineFailure(): boolean {
		return this.reason !== 'unsupported-request';
	}
}

/**
 * A validation that was not sent because its document changed while it waited for a free slot. Its
 * answer would be dropped, so neither engine runs it.
 */
export class RemoteRequestSuperseded extends Error {
	constructor() {
		super('the document changed before the request was sent');
		this.name = 'RemoteRequestSuperseded';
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

const VALIDATE_ROUTE = '/v1/validate';
const SUGGEST_ROUTE = '/v1/suggest';

export interface RemoteEngineOptions {
	/** The deadline of one whole validation or suggestion call; REMOTE_TIMEOUT_MS by default. */
	timeoutMs?: number;
	/** A monotonic clock in milliseconds; `performance.now` by default. */
	now?: () => number;
	/** Receives one line per request. */
	log?: (line: string) => void;
}

/**
 * Counts the answers one call got from the engine over the network and read in full; results from
 * the cache and items kept back are not answers. A call that completes with a count above zero is
 * one the engine itself answered.
 */
export interface RemoteAnswers {
	count: number;
}

export interface RemoteValidateOptions {
	/** Whether the answer is still wanted; checked before each request is sent. */
	isCurrent?: () => boolean;
	/** An earlier deadline for this call than the engine's own; aborting it counts as a timeout. */
	signal?: AbortSignal;
	/** Counts this call's answers from the network. */
	answers?: RemoteAnswers;
}

export interface RemoteSuggestOptions {
	schema: string;
	top?: number;
	semantic?: boolean;
	/** Counts this call's answers from the network. */
	answers?: RemoteAnswers;
	/** Optional caller cancellation signal; aborting frees any waiting or in-flight slot immediately. */
	signal?: AbortSignal;
	/** Optional per-call deadline in milliseconds; defaults to the engine's `timeoutMs`. */
	timeoutMs?: number;
}

/** The result of a remote suggestion request. */
export interface RemoteSuggestions {
	/** Suggestions by query, like `suggestBatch`. */
	results: Record<string, string[]>;
	/** Queries the daemon refused or failed on one by one; the caller answers them locally. */
	unanswered: string[];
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

/** An answer whose shape is not the documented one. */
class ShapeError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The items of a 200 answer, each at its index, checked against the documented shape: one item per
 * item sent, each index an integer that appears once.
 */
function answerItems(body: unknown, count: number): Record<string, unknown>[] {
	if (!isRecord(body) || !Array.isArray(body.results) || body.results.length !== count) {
		throw new ShapeError('results do not match the items sent');
	}
	const items: Record<string, unknown>[] = new Array(count);
	for (const item of body.results) {
		if (!isRecord(item) || !Number.isInteger(item.index)) {
			throw new ShapeError('a result has no index');
		}
		const index = item.index as number;
		if (index < 0 || index >= count || items[index] !== undefined) {
			throw new ShapeError('a result index is out of range or repeated');
		}
		items[index] = item;
	}
	return items;
}

/** The issues of a validate item, or undefined when the item must be validated locally. */
function itemIssues(item: Record<string, unknown>): ValidationIssue[] | undefined {
	if (item.error !== undefined) {
		if (!isRecord(item.error)) {
			throw new ShapeError('an item error is not an object');
		}
		return undefined;
	}
	if (!Array.isArray(item.issues) || (item.truncated !== undefined && typeof item.truncated !== 'boolean')) {
		throw new ShapeError('an item has no issues');
	}
	const issues = item.issues.map((issue): ValidationIssue => {
		if (
			!isRecord(issue) ||
			typeof issue.code !== 'string' ||
			(issue.level !== 'error' && issue.level !== 'warning') ||
			typeof issue.message !== 'string'
		) {
			throw new ShapeError('an issue is malformed');
		}
		const { bounds } = issue;
		if (bounds !== undefined && !(Array.isArray(bounds) && bounds.length === 2 && bounds.every(Number.isInteger))) {
			throw new ShapeError('issue bounds are malformed');
		}
		return {
			hedCode: issue.code,
			// The daemon does not return the validator's internal code; no adapter reads it.
			internalCode: '',
			level: issue.level,
			message: issue.message,
			...(bounds ? { bounds: [bounds[0], bounds[1]] as [number, number] } : {}),
		};
	});
	// A truncated item lacks issues or has cut messages; the local engine gives all of them.
	return item.truncated === true ? undefined : issues;
}

/** The tags of a suggest item, or undefined when the query must be answered locally. */
function itemTags(item: Record<string, unknown>): string[] | undefined {
	if (item.error !== undefined) {
		if (!isRecord(item.error)) {
			throw new ShapeError('an item error is not an object');
		}
		return undefined;
	}
	if (!Array.isArray(item.suggestions)) {
		throw new ShapeError('an item has no suggestions');
	}
	return item.suggestions.map((suggestion) => {
		if (!isRecord(suggestion) || typeof suggestion.tag !== 'string') {
			throw new ShapeError('a suggestion is malformed');
		}
		return suggestion.tag;
	});
}

/** A counting semaphore whose waiters give up when their signal aborts. */
class Slots {
	private readonly waiters: (() => void)[] = [];

	constructor(private free: number) {}

	acquire(signal: AbortSignal): Promise<void> {
		if (signal.aborted) {
			return Promise.reject(signal.reason);
		}
		if (this.free > 0) {
			this.free--;
			return Promise.resolve();
		}
		return new Promise((resolve, reject) => {
			const onAbort = () => {
				const at = this.waiters.indexOf(grant);
				if (at >= 0) {
					this.waiters.splice(at, 1);
				}
				reject(signal.reason);
			};
			const grant = () => {
				signal.removeEventListener('abort', onAbort);
				resolve();
			};
			this.waiters.push(grant);
			signal.addEventListener('abort', onAbort, { once: true });
		});
	}

	release(): void {
		const next = this.waiters.shift();
		if (next) {
			next();
		} else {
			this.free++;
		}
	}
}

/** A client of one daemon. Create a new one when the URL changes. */
export class RemoteEngine {
	readonly url: string;
	private readonly timeoutMs: number;
	private readonly now: () => number;
	private readonly log: (line: string) => void;
	private readonly invalidUrl: boolean;
	/** Per route: no request is sent before this time, after a failure; the failure it repeats. */
	private readonly routePauses = new Map<string, { until: number; reason: FallbackReason }>();
	/** Schemas the engine refused or could not load, until when they go to the local engine. */
	private readonly schemaPauses = new Map<string, { until: number; reason: FallbackReason }>();
	private readonly cache = new Map<string, ValidationIssue[]>();
	private readonly slots = new Slots(MAX_REMOTE_IN_FLIGHT);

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
	 * The whole call, its requests and any wait for a free slot included, has one deadline. Throws
	 * `RemoteEngineUnavailable` when the call as a whole could not be answered, and
	 * `RemoteRequestSuperseded` when `isCurrent` turned false before a request was sent.
	 */
	async validate(
		strings: string[],
		schema: string,
		options: RemoteValidateOptions = {},
	): Promise<(ValidationIssue[] | undefined)[]> {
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
			this.checkReady(VALIDATE_ROUTE, schema);
		}
		const ownDeadline = AbortSignal.timeout(this.timeoutMs);
		const deadline = options.signal ? AbortSignal.any([options.signal, ownDeadline]) : ownDeadline;
		for (const group of chunk(toSend, REMOTE_LIMITS.maxStrings, REMOTE_LIMITS.maxBodyBytes, jsonBytes)) {
			const body = await this.post(VALIDATE_ROUTE, { strings: group, schema }, schema, group.length, {
				deadline,
				isCurrent: options.isCurrent,
			});
			const issuesByItem = this.parse(VALIDATE_ROUTE, () => answerItems(body, group.length).map(itemIssues));
			if (options.answers) {
				options.answers.count++;
			}
			for (const [index, issues] of issuesByItem.entries()) {
				results.set(group[index], issues);
				if (issues) {
					this.cacheSet(schema, group[index], issues);
				}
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
		if (options.signal?.aborted) {
			throw new RemoteRequestSuperseded();
		}
		if (toSend.length > 0) {
			this.checkReady(SUGGEST_ROUTE, options.schema);
		}
		const ownDeadline = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs);
		const deadline = options.signal ? AbortSignal.any([options.signal, ownDeadline]) : ownDeadline;
		const pauseOnTimeout = options.timeoutMs === undefined || options.timeoutMs >= this.timeoutMs;
		const entries: [string, string[]][] = [];
		const maxCount = semantic ? REMOTE_LIMITS.maxSemanticQueries : REMOTE_LIMITS.maxQueries;
		for (const group of chunk(toSend, maxCount, REMOTE_LIMITS.maxBodyBytes, jsonBytes)) {
			const request: Record<string, unknown> = { queries: group, schema: options.schema, semantic };
			if (top !== undefined) {
				request.top = top;
			}
			const body = await this.post(SUGGEST_ROUTE, request, options.schema, group.length, {
				deadline,
				cancelSignal: options.signal,
				pauseOnTimeout,
			});
			const tagsByItem = this.parse(SUGGEST_ROUTE, () => answerItems(body, group.length).map(itemTags));
			if (options.answers) {
				options.answers.count++;
			}
			for (const [index, tags] of tagsByItem.entries()) {
				if (tags) {
					entries.push([group[index], tags]);
				} else {
					unanswered.push(group[index]);
				}
			}
		}
		// Object.fromEntries defines own properties, so a query named `__proto__` stays a key.
		return { results: Object.fromEntries(entries), unanswered };
	}

	/** Read an answer, turning a shape that is not the documented one into a `bad-response` failure. */
	private parse<T>(route: string, read: () => T): T {
		try {
			return read();
		} catch (error) {
			if (error instanceof ShapeError) {
				throw this.fail('bad-response', route, error.message, NO_ANSWER_PAUSE_MS);
			}
			throw error;
		}
	}

	/** Throw without a request when the URL is invalid or the route or the schema is paused. */
	private checkReady(route: string, schema: string): void {
		if (this.invalidUrl) {
			throw new RemoteEngineUnavailable('invalid-url', false, this.url);
		}
		const now = this.now();
		const routePause = this.routePauses.get(route);
		if (routePause && now < routePause.until) {
			throw new RemoteEngineUnavailable(routePause.reason, false);
		}
		const schemaPause = this.schemaPauses.get(schema);
		if (schemaPause && now < schemaPause.until) {
			throw new RemoteEngineUnavailable(schemaPause.reason, false);
		}
	}

	/**
	 * A failure from the network, recorded so that the next requests wait: on this route, or for this
	 * schema on every route when `schema` is given. Backpressure on suggestions, such as a busy
	 * semantic queue, therefore never pauses validation.
	 */
	private fail(
		reason: FallbackReason,
		route: string,
		detail?: string,
		pauseMs = 0,
		schema?: string,
	): RemoteEngineUnavailable {
		const until = this.now() + pauseMs;
		if (schema !== undefined) {
			this.schemaPauses.set(schema, { until, reason });
		} else if (pauseMs > 0) {
			this.routePauses.set(route, { until, reason });
		}
		return new RemoteEngineUnavailable(reason, true, detail);
	}

	/**
	 * POST a JSON body and return the parsed 200 body, or throw `RemoteEngineUnavailable`. At most
	 * MAX_REMOTE_IN_FLIGHT requests run at once; a request waits for a slot until the deadline of its
	 * call, and one whose `isCurrent` has turned false by then is not sent.
	 */
	private async post(
		route: string,
		body: unknown,
		schema: string,
		items: number,
		options: { deadline: AbortSignal; isCurrent?: () => boolean; cancelSignal?: AbortSignal; pauseOnTimeout?: boolean },
	): Promise<unknown> {
		const target = `${this.url}${route}`;
		try {
			await this.slots.acquire(options.deadline);
		} catch {
			if (options.cancelSignal?.aborted) {
				throw new RemoteRequestSuperseded();
			}
			// The deadline passed while waiting for a slot: nothing was sent, so nothing is paused.
			throw new RemoteEngineUnavailable('timeout', false, 'waiting for a free request slot');
		}
		try {
			if (options.cancelSignal?.aborted || (options.isCurrent && !options.isCurrent())) {
				throw new RemoteRequestSuperseded();
			}
			// A failure while this request waited may have paused the route or the schema.
			this.checkReady(route, schema);
			return await this.send(
				route,
				target,
				body,
				schema,
				items,
				options.deadline,
				options.cancelSignal,
				options.pauseOnTimeout ?? true,
			);
		} finally {
			this.slots.release();
		}
	}

	private async send(
		route: string,
		target: string,
		body: unknown,
		schema: string,
		items: number,
		deadline: AbortSignal,
		cancelSignal?: AbortSignal,
		pauseOnTimeout = true,
	): Promise<unknown> {
		const started = this.now();
		const timedOut = () => {
			if (cancelSignal?.aborted) {
				return new RemoteRequestSuperseded();
			}
			this.log(`[HED] engine POST ${target}: no answer within ${Math.round(this.now() - started)} ms`);
			return this.fail('timeout', route, undefined, pauseOnTimeout ? NO_ANSWER_PAUSE_MS : 0);
		};
		let response: Response;
		try {
			response = await fetch(target, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify(body),
				signal: deadline,
			});
		} catch (error) {
			const name = error instanceof Error ? error.name : '';
			if (name === 'TimeoutError' || name === 'AbortError') {
				throw timedOut();
			}
			const elapsed = Math.round(this.now() - started);
			const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
			this.log(`[HED] engine POST ${target}: unreachable after ${elapsed} ms${cause ? ` (${cause})` : ''}`);
			throw this.fail('unreachable', route, cause || undefined, NO_ANSWER_PAUSE_MS);
		}

		let parsed: unknown;
		let readError = '';
		try {
			parsed = await response.json();
		} catch (error) {
			readError = error instanceof Error ? error.name : 'unreadable body';
		}
		if (readError === 'TimeoutError' || readError === 'AbortError') {
			throw timedOut();
		}
		const elapsed = Math.round(this.now() - started);
		const requestId = response.headers.get('x-request-id') ?? 'none';
		const envelope = isRecord(parsed) ? parsed : {};
		const code = isRecord(envelope.error) && typeof envelope.error.code === 'string' ? envelope.error.code : undefined;
		this.log(
			`[HED] engine POST ${target}: ${response.status}${code ? ` ${code}` : ''} in ${elapsed} ms, ${items} items, schema ${schema}, request ${requestId}`,
		);

		if (response.status === 200) {
			if (readError) {
				throw this.fail('bad-response', route, readError, NO_ANSWER_PAUSE_MS);
			}
			const used = isRecord(envelope.schema) ? envelope.schema.used : undefined;
			if (typeof used === 'string' && !sameSchema(used, schema)) {
				// The daemon ran a bundled stand-in; the local engine may load the schema that was asked for.
				throw this.fail('schema-substituted', route, used, UNKNOWN_SCHEMA_PAUSE_MS, schema);
			}
			return parsed;
		}
		const retryAfterMs = this.retryAfterMs(response.headers.get('retry-after'));
		if (response.status === 429) {
			throw this.fail('rate-limited', route, code, retryAfterMs);
		}
		if (response.status === 503) {
			if (code === 'SCHEMA_UNAVAILABLE') {
				throw this.fail('schema-unavailable', route, code, retryAfterMs, schema);
			}
			throw this.fail('overloaded', route, code, retryAfterMs);
		}
		if (response.status === 400 && code === 'UNKNOWN_SCHEMA') {
			throw this.fail('unknown-schema', route, code, UNKNOWN_SCHEMA_PAUSE_MS, schema);
		}
		if (response.status === 502 || response.status === 504) {
			// A proxy in front of the engine answered because the engine behind it did not.
			throw this.fail('unreachable', route, `HTTP ${response.status}`, NO_ANSWER_PAUSE_MS);
		}
		throw this.fail('bad-response', route, code ?? `HTTP ${response.status}`, NO_ANSWER_PAUSE_MS);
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
 * whole document locally, and `RemoteRequestSuperseded` when `isCurrent` turned false first.
 */
export async function validateDocumentRemote(
	engine: RemoteEngine,
	document: TextDocument,
	regions: HedRegion[],
	schemaVersion: string | undefined,
	isCurrent?: () => boolean,
	answers?: RemoteAnswers,
): Promise<Diagnostic[]> {
	const spec = await documentSchemaSpec(document.uri, schemaVersion);
	const results = await engine.validate(
		regions.map((region) => region.content),
		spec,
		{ isCurrent, answers },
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

/** Default maximum number of single-query remote suggestion results kept in memory. */
export const REMOTE_SUGGEST_CACHE_MAX_ENTRIES = 64;
/** Default time-to-live (ms) for a cached single-query remote suggestion result. */
export const REMOTE_SUGGEST_CACHE_TTL_MS = 60_000;

interface SuggestCacheEntry {
	tags: string[];
	expiresAt: number;
}

/**
 * Small bounded TTL+LRU cache for single-query remote suggestions used by interactive editor
 * features (completion and Quick Fixes), so repeated keystrokes or re-triggers do not spam the
 * daemon. Keyed by engine URL, schema spec, semantic flag, top, and query.
 */
export class RemoteSuggestCache {
	private readonly entries = new Map<string, SuggestCacheEntry>();
	private readonly maxEntries: number;
	private readonly ttlMs: number;
	private readonly now: () => number;

	constructor(options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
		this.maxEntries = options.maxEntries ?? REMOTE_SUGGEST_CACHE_MAX_ENTRIES;
		this.ttlMs = options.ttlMs ?? REMOTE_SUGGEST_CACHE_TTL_MS;
		this.now = options.now ?? (() => performance.now());
	}

	private key(url: string, schema: string, semantic: boolean, top: number, query: string): string {
		return `${url}|${schema}|${semantic ? '1' : '0'}|${top}|${query}`;
	}

	get(url: string, schema: string, semantic: boolean, top: number, query: string): string[] | undefined {
		const k = this.key(url, schema, semantic, top, query);
		const hit = this.entries.get(k);
		if (!hit) {
			return undefined;
		}
		if (this.now() >= hit.expiresAt) {
			this.entries.delete(k);
			return undefined;
		}
		// Refresh LRU position.
		this.entries.delete(k);
		this.entries.set(k, hit);
		return hit.tags;
	}

	set(url: string, schema: string, semantic: boolean, top: number, query: string, tags: string[]): void {
		const k = this.key(url, schema, semantic, top, query);
		this.entries.delete(k);
		this.entries.set(k, { tags, expiresAt: this.now() + this.ttlMs });
		if (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) {
				this.entries.delete(oldest);
			}
		}
	}

	clear(): void {
		this.entries.clear();
	}
}
