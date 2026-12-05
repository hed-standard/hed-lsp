/**
 * The schema allowlist and its load state. A request names a schema spec, which is mapped to an
 * allowlisted spec (the engine's cache key) or refused. The whole allowlist is loaded at startup,
 * each load raced against a timer because the validator's fetch has no timeout, and a spec that
 * fails is retried lazily behind a backoff, so a GitHub outage is not hammered.
 *
 * In auto mode (`HED_LSP_SCHEMAS=auto`) the allowlist is the static list, preloaded and pinned, and
 * any other spec made of released parts is accepted by the rules of `acceptanceRefusal`. Such a spec
 * is loaded on demand into a least-recently-used set of at most MAX_SCHEMAS specs; a spec that a
 * request is using is never evicted, and loads of all clients together are held to
 * MAX_LOADS_PER_MINUTE. A part outside the static list is served only after it has passed its canary
 * (`runCanary`); a part that fails stays refused until the next successful discovery. With
 * `DEFAULT_SCHEMA=auto` the default moves to the newest promoted standard version of its major.
 */

import { schemaManager, schemaVersionUsed } from '../engine/index.js';
import { type DaemonConfig, MAX_SCHEMA_SPEC_CHARS, parseSchemaSpec, schemaSpecTooLong } from './config.js';
import { monotonicNow, TokenBucket } from './limits.js';
import { errorDetail, type Logger } from './log.js';
import { ApiError, type ReleaseStatus, type SchemaListing, type SchemaStatus } from './protocol.js';
import {
	type AcceptanceRules,
	acceptanceRefusal,
	CanaryFailure,
	compareVersions,
	majorOf,
	nextDefault,
	parseSpecPart,
	runCanary,
} from './schemaReleases.js';

/** The wait after the first failure, and the longest wait. The wait doubles with each failure. */
export const SCHEMA_BACKOFF_BASE_MS = 30_000;
export const SCHEMA_BACKOFF_MAX_MS = 600_000;

/** Milliseconds to wait before retrying a spec that has failed `failures` times in a row. */
export function schemaBackoffMs(failures: number): number {
	return Math.min(SCHEMA_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), SCHEMA_BACKOFF_MAX_MS);
}

interface Entry {
	spec: string;
	status: SchemaStatus;
	used?: string;
	failures: number;
	nextRetryAt: number;
	inFlight: Promise<string> | null;
	/** Kept loaded whatever its use: the static list, and the default. */
	pinned: boolean;
	/** Requests using the spec right now; an entry with any is not evicted. */
	leases: number;
	/** The parts of the spec without their prefixes, as the released list names them. */
	parts: string[];
}

/** What the registry reads of the discovered releases; a ReleaseWatcher in the daemon. */
export interface ReleaseSource {
	readonly parts: readonly string[];
	readonly checkedAt: string | null;
	readonly lastError: string | null;
}

export interface SchemaRegistryOptions {
	/** Clock in milliseconds, used for the backoff. Defaults to a monotonic clock. */
	now?: () => number;
	logger?: Logger;
	/** The released parts, in auto mode. Without it, only the static list is known. */
	releases?: ReleaseSource;
}

type BaseRegistryConfig = Pick<DaemonConfig, 'schemas' | 'defaultSchema' | 'schemaLoadTimeoutMs'>;

/** The settings auto mode needs, which a static registry does without. */
type AutoSettings = Pick<
	DaemonConfig,
	'defaultSchemaAuto' | 'maxSchemas' | 'maxLibraries' | 'schemaLoadCost' | 'maxLoadsPerMinute'
>;

/** A static registry needs only the allowlist; an auto one needs every setting of auto mode. */
export type RegistryConfig =
	| (BaseRegistryConfig & { schemaSource?: 'static' })
	| (BaseRegistryConfig & { schemaSource: 'auto' } & AutoSettings);

/** Specs refused when they loaded, kept so they are not loaded again; the oldest goes past this many. */
const MAX_REFUSED_SPECS = 256;

/**
 * Codes of the validator for a spec whose parts cannot be merged under one prefix: their
 * `withStandard` differ, or two libraries share a tag. Such a spec is refused, not retried.
 */
const MERGE_ERRORS = new Set(['differentWithStandard', 'lazyPartneredSchemasShareTag']);

/** The validator's message when `error` says the parts of a spec cannot be merged, or null. */
function mergeRefusal(error: unknown): string | null {
	const issue = (error as { issue?: { internalCode?: unknown; message?: unknown } } | null)?.issue;
	if (!issue || typeof issue.internalCode !== 'string' || !MERGE_ERRORS.has(issue.internalCode)) {
		return null;
	}
	const message = typeof issue.message === 'string' ? issue.message : issue.internalCode;
	return message.replace(/^ERROR: \[[A-Z_]+\] /, '').replace(/\s*\(For more information.*$/s, '');
}

/** The parts of a spec, without their prefixes. */
function partNames(spec: string): string[] {
	return spec.split(',').map((text) => parseSpecPart(text)?.name ?? text);
}

/** A load that was still running when its timer ran out. */
export class LoadTimeout extends Error {
	constructor(ms: number) {
		super(`schema load timed out after ${ms} ms`);
		this.name = 'LoadTimeout';
	}
}

/**
 * Settle as `work` does, or reject with LoadTimeout once `ms` milliseconds have passed, whichever
 * comes first. The timer is cleared as soon as `work` settles, and `work` is not stopped: a load
 * that outlives its timer still finishes, and a caller that wants its result can attach to `work`.
 */
export function raceTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new LoadTimeout(ms)), ms);
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

export class SchemaRegistry {
	private readonly entries = new Map<string, Entry>();
	private readonly specByKey = new Map<string, string>();
	private readonly now: () => number;
	private readonly logger: Logger | undefined;
	private readonly releases: ReleaseSource | undefined;
	private readonly auto: boolean;
	private readonly staticSpecs: string[];
	private readonly staticParts = new Set<string>();
	/** Parts that may be served: those of the static list, and those that passed their canary. */
	private readonly promoted = new Set<string>();
	/** Parts whose canary failed, with the reason, so they stay refused. */
	private readonly canaryFailed = new Map<string, string>();
	private readonly canaries = new Map<string, Promise<void>>();
	/** Specs refused when they loaded, with the reason, oldest first. */
	private readonly refusedSpecs = new Map<string, string>();
	/** Why the default did not move to a newer version, until it moves. */
	private defaultError: string | null = null;
	/** On-demand loads of all clients together, so no client can keep the daemon parsing schemas. */
	private readonly loadBudget: TokenBucket | null;
	private readonly settings: AutoSettings | null;
	private currentDefault: string;
	private advancing: Promise<void> | null = null;
	private defaultDone = false;
	private markDefaultDone!: () => void;
	private readonly defaultSettled: Promise<void>;
	private readonly initialDefault: string;

	constructor(
		private readonly config: RegistryConfig,
		options: SchemaRegistryOptions = {},
	) {
		this.now = options.now ?? monotonicNow;
		this.logger = options.logger;
		this.settings = config.schemaSource === 'auto' ? config : null;
		this.auto = this.settings !== null;
		this.releases = this.auto ? options.releases : undefined;
		this.loadBudget = this.settings
			? new TokenBucket(this.settings.maxLoadsPerMinute / 60, this.settings.maxLoadsPerMinute, this.now())
			: null;
		this.initialDefault = config.defaultSchema;
		this.currentDefault = config.defaultSchema;
		this.defaultSettled = new Promise<void>((resolve) => {
			this.markDefaultDone = () => {
				this.defaultDone = true;
				resolve();
			};
		});
		for (const spec of config.schemas) {
			const parsed = parseSchemaSpec(spec);
			if (parsed.kind !== 'spec') {
				throw new Error(`allowlist entry is not a schema spec: ${spec}`);
			}
			this.specByKey.set(parsed.key, spec);
			this.entries.set(spec, this.newEntry(spec, true));
			for (const part of partNames(spec)) {
				this.staticParts.add(part);
				this.promoted.add(part);
			}
		}
		this.staticSpecs = [...this.entries.keys()];
		if (!this.entries.has(this.currentDefault)) {
			throw new Error(`default schema is not in the allowlist: ${this.currentDefault}`);
		}
	}

	private newEntry(spec: string, pinned: boolean): Entry {
		return {
			spec,
			status: 'loading',
			failures: 0,
			nextRetryAt: 0,
			inFlight: null,
			pinned,
			leases: 0,
			parts: partNames(spec),
		};
	}

	/** The spec used when a request names none. In auto mode with an auto default, it can move. */
	get defaultSpec(): string {
		return this.currentDefault;
	}

	/** The allowlisted specs, in configured order: in auto mode, the static list. */
	allowed(): string[] {
		return [...this.staticSpecs];
	}

	/**
	 * Map the `schema` field of a request to a spec. A missing, null, or blank value is the default.
	 * A string or an array of strings is split on commas and compared as a set, so order and array
	 * form do not matter. A value of any other type is a malformed request, and a spec outside the
	 * allowlist is an unknown schema. In auto mode a spec outside the allowlist is accepted when its
	 * parts meet the rules of auto mode, and it is returned in canonical form, its parts sorted.
	 */
	resolve(value: unknown): string {
		// A spec longer than any allowlist entry is unknown whatever it holds, and it is refused before
		// it is parsed, because parsing costs time in proportion to its length.
		if (schemaSpecTooLong(value)) {
			throw this.unknownSchema(`a spec is at most ${MAX_SCHEMA_SPEC_CHARS} characters`);
		}
		const parsed = parseSchemaSpec(value);
		if (parsed.kind === 'blank') {
			return this.currentDefault;
		}
		if (parsed.kind === 'invalid' && parsed.reason === 'type') {
			throw new ApiError('INVALID_REQUEST', 'schema must be a string or an array of strings');
		}
		if (parsed.kind !== 'spec') {
			throw this.unknownSchema('a part is named twice');
		}
		const spec = this.specByKey.get(parsed.key);
		if (spec !== undefined) {
			return spec;
		}
		if (!this.settings) {
			throw this.unknownSchema();
		}
		if (this.entries.has(parsed.key)) {
			// Loaded or loading already, such as a default that moved: its parts were accepted then.
			return parsed.key;
		}
		const reason =
			this.refusedSpecs.get(parsed.key) ?? acceptanceRefusal(parsed.key.split(','), this.rules(this.settings));
		if (reason !== null) {
			throw this.unknownSchema(reason);
		}
		return parsed.key;
	}

	private rules(settings: AutoSettings): AcceptanceRules {
		return {
			isKnown: (name) => this.staticParts.has(name) || (this.releases?.parts.includes(name) ?? false),
			refusal: (name) => this.canaryFailed.get(name) ?? null,
			maxLibraries: settings.maxLibraries,
		};
	}

	private unknownSchema(reason?: string): ApiError {
		if (!this.auto) {
			return new ApiError('UNKNOWN_SCHEMA', 'schema is not one of the allowed schemas', {
				details: { allowed: this.allowed() },
			});
		}
		return new ApiError('UNKNOWN_SCHEMA', `schema is not served: ${reason ?? 'it is not accepted'}`, {
			details: { allowed: this.allowed(), reason: reason ?? 'it is not accepted' },
		});
	}

	/**
	 * Whether a request for `spec` would start a load: the spec is outside the static list, and it is
	 * neither loaded, nor loading, nor failed and waiting out its backoff. Never in static mode.
	 */
	private startsLoad(spec: string): boolean {
		if (!this.auto) {
			return false;
		}
		const entry = this.entries.get(spec);
		if (!entry) {
			return true;
		}
		if (entry.pinned || entry.status === 'loaded' || entry.inFlight) {
			return false;
		}
		return !(entry.status === 'failed' && entry.nextRetryAt > this.now());
	}

	/**
	 * The units a request for `spec` is charged on top of its items: SCHEMA_LOAD_COST when the request
	 * would start a load (see `startsLoad`), so a request that makes the daemon load a schema pays for
	 * it, and nothing otherwise. A request that waits for a load already running, or that is refused
	 * by a backoff, pays nothing for it. Always nothing in static mode.
	 */
	loadCost(spec: string): number {
		return this.settings && this.startsLoad(spec) ? this.settings.schemaLoadCost : 0;
	}

	/**
	 * Refuse a request whose spec would start a load when the loads of all clients together have spent
	 * MAX_LOADS_PER_MINUTE, with SCHEMA_UNAVAILABLE and the wait. Takes nothing: the load takes its
	 * share when it starts. Call it before the request is charged, so a refused request pays only
	 * what it paid at the door.
	 */
	assertLoadBudget(spec: string): void {
		if (!this.loadBudget || !this.startsLoad(spec)) {
			return;
		}
		const room = this.loadBudget.check(1, this.now());
		if (!room.allowed) {
			throw this.unavailable(room.retryAfterSeconds);
		}
	}

	/**
	 * Mark `spec` as in use by one request until the returned function is called, so it is not
	 * evicted while the request runs, and as the most recently used. A spec outside the static list
	 * gets its entry here. The function does nothing the second time.
	 */
	lease(spec: string): () => void {
		let entry = this.entries.get(spec);
		if (!entry) {
			if (!this.auto) {
				return () => undefined;
			}
			entry = this.newEntry(spec, false);
		}
		if (!entry.pinned) {
			// Delete and set again to move the entry to the most recently used end.
			this.entries.delete(spec);
			this.entries.set(spec, entry);
		}
		const leased = entry;
		leased.leases++;
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			leased.leases--;
			this.trim();
		};
	}

	/**
	 * Make sure a spec is loaded and return the version used. Concurrent callers share one load. A
	 * spec that failed answers SCHEMA_UNAVAILABLE until its backoff has passed, then the next caller
	 * tries again. In auto mode a spec outside the static list must have been leased first.
	 */
	ensure(spec: string): Promise<string> {
		const entry = this.entries.get(spec);
		if (!entry) {
			return Promise.reject(
				new Error('ensure was called with a spec outside the allowlist, or in auto mode before its lease'),
			);
		}
		if (entry.status === 'loaded') {
			return Promise.resolve(entry.used as string);
		}
		if (entry.inFlight) {
			return entry.inFlight;
		}
		const waitMs = entry.nextRetryAt - this.now();
		if (entry.status === 'failed' && waitMs > 0) {
			return Promise.reject(this.unavailable(Math.ceil(waitMs / 1000)));
		}
		if (!entry.pinned && this.loadBudget) {
			const taken = this.loadBudget.take(1, this.now());
			if (!taken.allowed) {
				return Promise.reject(this.unavailable(taken.retryAfterSeconds));
			}
		}
		return this.attempt(entry);
	}

	/** Start loading every allowlisted spec. Resolves when each has loaded or failed. */
	async preload(): Promise<void> {
		await Promise.allSettled(this.allowed().map((spec) => this.ensure(spec)));
	}

	/** Resolves once the first default spec has loaded or failed; never rejects. */
	whenDefaultSettled(): Promise<void> {
		return this.defaultSettled;
	}

	/** Whether the first default spec has loaded or failed, so the daemon can answer requests. */
	get defaultReady(): boolean {
		return this.defaultDone;
	}

	/** The pinned specs, then the others from least to most recently used, with each one's load status. */
	list(): SchemaListing[] {
		return [...this.entries.values()].map((entry) => {
			const listing: SchemaListing = { spec: entry.spec, status: entry.status };
			if (entry.status === 'loaded') {
				listing.used = entry.used;
			}
			if (entry.status === 'failed') {
				listing.retryAfterSeconds = Math.max(0, Math.ceil((entry.nextRetryAt - this.now()) / 1000));
			}
			return listing;
		});
	}

	/**
	 * Pinned specs that failed to load or run on the bundled fallback instead of the version asked
	 * for. A spec that a request loaded on demand is left out, so a client cannot make the daemon
	 * report itself degraded.
	 */
	degraded(): string[] {
		return [...this.entries.values()]
			.filter((entry) => entry.pinned)
			.filter((entry) => entry.status === 'failed' || (entry.status === 'loaded' && entry.used !== entry.spec))
			.map((entry) => entry.spec);
	}

	/** Where the schemas come from, for health and the schema list. */
	releaseStatus(): ReleaseStatus {
		if (!this.auto) {
			return { source: 'static', checkedAt: null, lastError: null, released: [] };
		}
		const errors = [this.releases?.lastError ?? null, ...this.canaryFailed.values(), this.defaultError].filter(
			(error) => error !== null,
		);
		return {
			source: 'auto',
			checkedAt: this.releases?.checkedAt ?? null,
			lastError: errors.length > 0 ? errors.join('; ') : null,
			released: [...(this.releases?.parts ?? [])],
		};
	}

	/**
	 * With an auto default, move the default toward the newest released standard version of its
	 * major: canary that version when it is not promoted yet, then load it, pin it, and make it the
	 * default. The previous default, when it is outside the static list, becomes an ordinary entry.
	 * A version whose canary or load fails leaves the default where it is. Runs one at a time and
	 * never rejects; call it after each discovery.
	 */
	advanceDefault(): Promise<void> {
		if (!this.settings?.defaultSchemaAuto) {
			return Promise.resolve();
		}
		if (!this.advancing) {
			this.advancing = this.advance().finally(() => {
				this.advancing = null;
			});
		}
		return this.advancing;
	}

	private async advance(): Promise<void> {
		const current = this.currentDefault;
		const major = majorOf(this.initialDefault);
		const candidates = (this.releases?.parts ?? [])
			.map((name) => parseSpecPart(name))
			.filter((part) => part !== null && part.library === '' && majorOf(part.version) === major)
			.map((part) => (part as { version: string }).version)
			.filter((version) => compareVersions(version, current) > 0 && !this.canaryFailed.has(version))
			.sort(compareVersions);
		const newest = candidates.at(-1);
		if (newest === undefined) {
			return;
		}
		try {
			await this.promote(newest);
		} catch (error) {
			// A failed canary is recorded and logged by promote and named in lastError on its own; a load
			// that failed is not, so it is recorded here. Either way the default stays.
			if (!(error instanceof CanaryFailure)) {
				this.defaultNotAdvanced(current, newest, error);
			}
			return;
		}
		const target = nextDefault(current, this.promoted);
		if (target === current) {
			return;
		}
		const existing = this.entries.get(target);
		const entry = existing ?? this.newEntry(target, true);
		const wasPinned = existing?.pinned ?? false;
		entry.pinned = true;
		this.entries.set(target, entry);
		try {
			await this.ensure(target);
		} catch (error) {
			entry.pinned = wasPinned;
			this.defaultNotAdvanced(current, target, error);
			this.trim();
			return;
		}
		const previous = this.entries.get(current);
		if (previous && !this.staticSpecs.includes(current)) {
			previous.pinned = false;
		}
		this.currentDefault = target;
		this.defaultError = null;
		this.logger?.info('default schema moved', { from: current, to: target });
		this.trim();
	}

	/** Record and log that the default could not move to `to`, until a later move succeeds. */
	private defaultNotAdvanced(from: string, to: string, error: unknown): void {
		const detail = error instanceof ApiError ? error.code : error instanceof Error ? error.message : String(error);
		this.defaultError = `default not advanced from ${from} to ${to}: ${detail}`;
		this.logger?.error('default not advanced', { from, to, ...errorDetail(error) });
	}

	/**
	 * Call after each discovery that succeeds. Parts that failed their canary are forgiven, so each is
	 * tried once more on its next use, with its file fetched again, and the default may advance.
	 */
	releasesDiscovered(): Promise<void> {
		this.canaryFailed.clear();
		return this.advanceDefault();
	}

	/**
	 * Promote a part: run its canary once, shared by concurrent callers. A part of the static list,
	 * or one that passed, resolves at once. A canary that fails records the part as refused and
	 * rejects with CanaryFailure; a load that fails rejects with its error and records nothing, so the
	 * part is tried again later. The canary's own load is evicted after it unless a spec of the same
	 * name has an entry.
	 */
	private promote(part: string): Promise<void> {
		if (this.promoted.has(part)) {
			return Promise.resolve();
		}
		const refused = this.canaryFailed.get(part);
		if (refused !== undefined) {
			return Promise.reject(new CanaryFailure(part, refused));
		}
		let running = this.canaries.get(part);
		if (!running) {
			running = runCanary(part)
				.then(
					() => {
						this.promoted.add(part);
						this.logger?.info('schema part promoted after its canary', { part });
					},
					(error: unknown) => {
						if (error instanceof CanaryFailure) {
							this.canaryFailed.set(part, error.message);
							// The file may be what is wrong, so it is fetched again when the part is next tried.
							schemaManager.forgetDownload(part);
							this.logger?.error('schema part failed its canary and is not served', { part, detail: error.message });
						}
						throw error;
					},
				)
				.finally(() => {
					this.canaries.delete(part);
					if (!this.entries.has(part)) {
						schemaManager.evict(part);
					}
				});
			this.canaries.set(part, running);
		}
		return running;
	}

	private attempt(entry: Entry): Promise<string> {
		entry.status = 'loading';
		const work = Promise.resolve()
			.then(() => Promise.all(entry.parts.filter((part) => !this.promoted.has(part)).map((part) => this.promote(part))))
			.then(() => schemaVersionUsed(entry.spec));
		// A load that outlives its timer still counts when it finishes, so the spec recovers without
		// waiting for the next retry.
		work.then(
			(used) => this.markLoaded(entry, used),
			() => undefined,
		);
		const flight = raceTimeout(work, this.config.schemaLoadTimeoutMs)
			.catch((error: unknown) => {
				throw this.markFailed(entry, error);
			})
			.finally(() => {
				entry.inFlight = null;
				this.trim();
			});
		entry.inFlight = flight;
		return flight;
	}

	private markLoaded(entry: Entry, used: string): void {
		if (this.entries.get(entry.spec) !== entry) {
			// Evicted or refused while its load ran past the timer: let the engine drop it as well.
			schemaManager.evict(entry.spec);
			return;
		}
		const recovered = entry.status === 'failed';
		entry.status = 'loaded';
		entry.used = used;
		entry.failures = 0;
		entry.nextRetryAt = 0;
		if (used !== entry.spec) {
			this.logger?.warn('schema loaded on the bundled fallback', { spec: entry.spec, used });
		} else if (recovered) {
			this.logger?.info('schema recovered after a failure', { spec: entry.spec });
		}
		this.settleDefault(entry);
	}

	private markFailed(entry: Entry, error: unknown): ApiError {
		if (error instanceof CanaryFailure && !entry.pinned) {
			// The part is refused, by canaryFailed, until the next discovery; the entry goes.
			this.entries.delete(entry.spec);
			schemaManager.evict(entry.spec);
			return this.unknownSchema(error.message);
		}
		const refusal = mergeRefusal(error);
		if (refusal !== null && !entry.pinned) {
			// Parts that cannot merge never will: the spec is refused for good, and its entry goes.
			this.refuse(entry.spec, refusal);
			return this.unknownSchema(refusal);
		}
		entry.failures++;
		const waitMs = schemaBackoffMs(entry.failures);
		entry.status = 'failed';
		entry.nextRetryAt = this.now() + waitMs;
		this.logger?.error('schema load failed', {
			spec: entry.spec,
			failures: entry.failures,
			retryAfterSeconds: Math.ceil(waitMs / 1000),
			...errorDetail(error),
			reason: error instanceof LoadTimeout ? 'timeout' : 'error',
		});
		this.settleDefault(entry);
		return this.unavailable(Math.ceil(waitMs / 1000));
	}

	/** Refuse a spec from now on and drop its entry. */
	private refuse(spec: string, reason: string): void {
		this.refusedSpecs.delete(spec);
		this.refusedSpecs.set(spec, reason);
		while (this.refusedSpecs.size > MAX_REFUSED_SPECS) {
			const oldest = this.refusedSpecs.keys().next();
			if (oldest.done) {
				break;
			}
			this.refusedSpecs.delete(oldest.value);
		}
		this.entries.delete(spec);
		schemaManager.evict(spec);
		this.logger?.warn('schema spec refused', { spec, reason });
	}

	/**
	 * Evict the least recently used specs outside the pinned set until at most MAX_SCHEMAS are left.
	 * A spec in use by a request or still loading is skipped, so the set can stay above the limit
	 * until those finish; each of them trims again when it does.
	 */
	private trim(): void {
		if (!this.settings) {
			return;
		}
		const unpinned = [...this.entries.values()].filter((entry) => !entry.pinned);
		let excess = unpinned.length - this.settings.maxSchemas;
		for (const entry of unpinned) {
			if (excess <= 0) {
				break;
			}
			if (entry.leases > 0 || entry.inFlight) {
				continue;
			}
			this.entries.delete(entry.spec);
			schemaManager.evict(entry.spec);
			excess--;
		}
	}

	private settleDefault(entry: Entry): void {
		if (entry.spec === this.initialDefault) {
			this.markDefaultDone();
		}
	}

	private unavailable(retryAfterSeconds: number): ApiError {
		return new ApiError('SCHEMA_UNAVAILABLE', 'the schema is temporarily unavailable', {
			retryAfterSeconds: Math.max(1, retryAfterSeconds),
		});
	}
}
