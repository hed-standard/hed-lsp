/**
 * Released schema parts of hed-standard/hed-schemas, for `HED_LSP_SCHEMAS=auto`.
 *
 * A part is one released schema written without a prefix: a standard version (`8.5.0`) or a library
 * version (`lang_1.2.0`). One request to the Git trees API of hed-schemas lists every file on `main`,
 * and the released parts are read from their paths. The discovered list is kept on disk, so a
 * daemon that starts while GitHub cannot be reached still knows what was released, and a failed
 * discovery keeps the last good list.
 *
 * This module also holds the rules a requested spec must meet in auto mode, the choice of the
 * default standard version, and the canary that a newly discovered part passes before it is served.
 * Nothing here reads the wall clock for a limit; `checkedAt` is a timestamp for people.
 */

// cspell:words hedxml testlib Hedlspcanarynotatag

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { schemaManager, schemaVersionUsed, validate } from '../engine/index.js';

/** The Git trees API request that lists every file of hed-schemas on `main`. */
export const RELEASES_TREE_URL = 'https://api.github.com/repos/hed-standard/hed-schemas/git/trees/main?recursive=1';

/** How long one discovery request may take. */
export const DISCOVERY_TIMEOUT_MS = 10_000;

/** Libraries in hed-schemas that are fixtures of the tools, not releases. */
const NOT_RELEASED_LIBRARIES = new Set(['testlib']);

const STANDARD_PATH = /^standard_schema\/hedxml\/HED(\d+\.\d+\.\d+)\.xml$/;
const LIBRARY_PATH = /^library_schemas\/([a-z][a-z0-9]*)\/hedxml\/HED_\1_(\d+\.\d+\.\d+)\.xml$/;

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const LIBRARY_PART = /^([a-z][a-z0-9]*)_(\d+\.\d+\.\d+)$/;
const PREFIX = /^[a-z]{1,8}$/;

/** A part of a spec, read: its prefix ('' for none), its name without the prefix, and what it is. */
export interface SpecPart {
	prefix: string;
	/** The part without its prefix, as it appears in the released list: `8.5.0` or `lang_1.2.0`. */
	name: string;
	/** The library name, or '' for the standard schema. */
	library: string;
	version: string;
}

/** Read one part of a spec, such as `la:lang_1.2.0`, or null when it has no valid form. */
export function parseSpecPart(text: string): SpecPart | null {
	const colon = text.indexOf(':');
	const prefix = colon === -1 ? '' : text.slice(0, colon);
	const name = colon === -1 ? text : text.slice(colon + 1);
	if (colon !== -1 && !PREFIX.test(prefix)) {
		return null;
	}
	if (VERSION.test(name)) {
		return { prefix, name, library: '', version: name };
	}
	const library = LIBRARY_PART.exec(name);
	return library ? { prefix, name, library: library[1], version: library[2] } : null;
}

/** Compare two `major.minor.patch` versions: negative, zero, or positive. */
export function compareVersions(a: string, b: string): number {
	const left = a.split('.').map(Number);
	const right = b.split('.').map(Number);
	for (let i = 0; i < 3; i++) {
		const difference = (left[i] ?? 0) - (right[i] ?? 0);
		if (difference !== 0) {
			return difference;
		}
	}
	return 0;
}

/** The major version of `major.minor.patch`. */
export function majorOf(version: string): number {
	return Number(version.split('.')[0]);
}

/** Sort parts: standard versions first, oldest to newest, then libraries by name and version. */
function sortParts(parts: Iterable<string>): string[] {
	return [...new Set(parts)].sort((a, b) => {
		const left = parseSpecPart(a) as SpecPart;
		const right = parseSpecPart(b) as SpecPart;
		if (left.library !== right.library) {
			return left.library < right.library ? -1 : 1;
		}
		return compareVersions(left.version, right.version);
	});
}

/**
 * The released parts named by a Git trees API response: each standard release in
 * `standard_schema/hedxml/` and each library release in `library_schemas/<library>/hedxml/`. The
 * `Latest` files, `deprecated/` and `prerelease/` directories, and the test library are not
 * releases, and a library without a `hedxml` directory has none. Throws when the response is not a
 * tree listing or is truncated, because a partial list would hide releases.
 */
export function parseReleaseTree(body: unknown): string[] {
	const tree = (body as { tree?: unknown } | null)?.tree;
	if (!Array.isArray(tree)) {
		throw new Error('the trees response has no tree list');
	}
	if ((body as { truncated?: unknown }).truncated === true) {
		throw new Error('the trees response is truncated');
	}
	const parts: string[] = [];
	for (const entry of tree) {
		const filePath = (entry as { path?: unknown })?.path;
		if (typeof filePath !== 'string' || (entry as { type?: unknown }).type !== 'blob') {
			continue;
		}
		const standard = STANDARD_PATH.exec(filePath);
		if (standard) {
			parts.push(standard[1]);
			continue;
		}
		const library = LIBRARY_PATH.exec(filePath);
		if (library && !NOT_RELEASED_LIBRARIES.has(library[1])) {
			parts.push(`${library[1]}_${library[2]}`);
		}
	}
	if (parts.length === 0) {
		throw new Error('the trees response lists no released schema');
	}
	return sortParts(parts);
}

/** A discovery that GitHub refused, with the wait it asked for when it named one. */
export class DiscoveryError extends Error {
	constructor(
		message: string,
		/** Milliseconds GitHub asked to wait (its `Retry-After` or `X-RateLimit-Reset`), or null. */
		readonly retryAfterMs: number | null,
	) {
		super(message);
		this.name = 'DiscoveryError';
	}
}

/**
 * The wait a refused GitHub answer asks for, in milliseconds, or null when it names none:
 * `Retry-After` in seconds, else `X-RateLimit-Reset` (the epoch second the quota refills) when the
 * quota is spent. `nowMs` is the wall clock, which the reset time is written in.
 */
export function retryAfterOf(response: Response, nowMs: number): number | null {
	const retryAfter = response.headers.get('retry-after');
	if (retryAfter !== null && /^\d+$/.test(retryAfter.trim())) {
		return Number(retryAfter.trim()) * 1000;
	}
	const reset = response.headers.get('x-ratelimit-reset');
	if (reset !== null && /^\d+$/.test(reset.trim()) && response.headers.get('x-ratelimit-remaining')?.trim() === '0') {
		return Math.max(0, Number(reset.trim()) * 1000 - nowMs);
	}
	return null;
}

/** Fetch the trees listing of hed-schemas and return its released parts. Throws on any failure. */
export async function discoverReleases(fetchImpl: typeof fetch, timeoutMs = DISCOVERY_TIMEOUT_MS): Promise<string[]> {
	const response = await fetchImpl(RELEASES_TREE_URL, {
		headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'hed-lsp-daemon' },
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) {
		const wait = response.status === 403 || response.status === 429 ? retryAfterOf(response, Date.now()) : null;
		throw new DiscoveryError(`the trees request answered HTTP ${response.status}`, wait);
	}
	return parseReleaseTree(await response.json());
}

/** The first wait after a failed discovery; it doubles with each failure in a row, up to the period. */
export const DISCOVERY_RETRY_BASE_MS = 5 * 60_000;

/**
 * Milliseconds before the next discovery after `failures` failures in a row: 5 minutes doubling, at
 * least what GitHub asked for, and never more than the period.
 */
export function discoveryRetryMs(
	failures: number,
	periodMs: number,
	askedMs: number | null,
	baseMs = DISCOVERY_RETRY_BASE_MS,
): number {
	const backoff = baseMs * 2 ** Math.max(0, Math.min(failures - 1, 30));
	return Math.min(periodMs, Math.max(backoff, askedMs ?? 0));
}

/** What is kept in `releases.json`. */
interface StoredReleases {
	checkedAt: string;
	parts: string[];
}

/** Write `data` to `file` atomically: a temporary file in the same directory, then a rename. */
function writeFileAtomic(file: string, data: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(temporary, data, 'utf-8');
		fs.renameSync(temporary, file);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

/** Read `releases.json`, or null when it is missing or not a list of parts. */
export function readStoredReleases(file: string): StoredReleases | null {
	let data: unknown;
	try {
		data = JSON.parse(fs.readFileSync(file, 'utf-8'));
	} catch {
		return null;
	}
	const { checkedAt, parts } = (data ?? {}) as Partial<StoredReleases>;
	if (
		typeof checkedAt !== 'string' ||
		!Array.isArray(parts) ||
		parts.length === 0 ||
		!parts.every((part) => typeof part === 'string' && parseSpecPart(part)?.prefix === '')
	) {
		return null;
	}
	return { checkedAt, parts: sortParts(parts) };
}

/** A short message for an error, without a stack. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface ReleaseWatcherOptions {
	/** Where the discovered list is kept: `<cacheDir>/releases.json`. */
	file: string;
	/** Time between discoveries, in milliseconds. */
	periodMs: number;
	/** The fetch used for discovery. Defaults to the global fetch at the time of each request. */
	fetchImpl?: typeof fetch;
	/** Called after each discovery that succeeds, with the parts. */
	onDiscovered?: (parts: readonly string[]) => void;
	/** Called after each discovery that fails, with the message kept in `lastError`. */
	onFailed?: (message: string) => void;
	/** The first wait after a failed discovery (DISCOVERY_RETRY_BASE_MS); a test makes it short. */
	retryBaseMs?: number;
}

/**
 * The released parts and when they were last discovered. `start` reads the list kept on disk, so it
 * is known at once, and discovers again in the background. After a discovery that succeeds, the next
 * one is `periodMs` later; after one that fails, it is retried sooner, 5 minutes doubling with each
 * failure in a row, or the wait GitHub asked for, never later than `periodMs`. A discovery that fails
 * keeps the last good list and records its message in `lastError`; one that succeeds clears it,
 * replaces the list, and writes it to disk.
 */
export class ReleaseWatcher {
	private current: readonly string[] = [];
	private checked: string | null = null;
	private error: string | null = null;
	private failures = 0;
	private retryAskedMs: number | null = null;
	private timer: NodeJS.Timeout | null = null;
	private started = false;
	private running: Promise<void> | null = null;

	constructor(private readonly options: ReleaseWatcherOptions) {}

	/** The released parts, sorted, or an empty list before anything was discovered. */
	get parts(): readonly string[] {
		return this.current;
	}

	/** When the list was last discovered, as an ISO 8601 time, or null. */
	get checkedAt(): string | null {
		return this.checked;
	}

	/** The message of the last discovery when it failed, or null when it succeeded. */
	get lastError(): string | null {
		return this.error;
	}

	/** Discoveries that failed in a row since the last one that succeeded. */
	get failuresInRow(): number {
		return this.failures;
	}

	/** Read the list kept on disk, then discover in the background, again and again. A second call does nothing. */
	start(): void {
		if (this.started) {
			return;
		}
		this.started = true;
		const stored = readStoredReleases(this.options.file);
		if (stored) {
			this.current = stored.parts;
			this.checked = stored.checkedAt;
		}
		void this.tick();
	}

	/** Stop discovering. A discovery already running finishes, and schedules nothing. */
	stop(): void {
		this.started = false;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	/** The wait before the next scheduled discovery, after the last one. */
	nextDelayMs(): number {
		if (this.failures === 0) {
			return this.options.periodMs;
		}
		return discoveryRetryMs(this.failures, this.options.periodMs, this.retryAskedMs, this.options.retryBaseMs);
	}

	private async tick(): Promise<void> {
		await this.refresh();
		if (!this.started) {
			return;
		}
		this.timer = setTimeout(() => void this.tick(), this.nextDelayMs());
		this.timer.unref();
	}

	/** Discover once. Concurrent calls share one request. Never rejects. */
	refresh(): Promise<void> {
		if (!this.running) {
			this.running = this.discover().finally(() => {
				this.running = null;
			});
		}
		return this.running;
	}

	private async discover(): Promise<void> {
		let parts: string[];
		try {
			parts = await discoverReleases(this.options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init)));
		} catch (error) {
			this.failures++;
			this.retryAskedMs = error instanceof DiscoveryError ? error.retryAfterMs : null;
			this.error = `discovery failed: ${messageOf(error)}`;
			this.options.onFailed?.(this.error);
			return;
		}
		this.failures = 0;
		this.retryAskedMs = null;
		this.current = parts;
		this.checked = new Date().toISOString();
		this.error = null;
		try {
			writeFileAtomic(this.options.file, `${JSON.stringify({ checkedAt: this.checked, parts }, null, 1)}\n`);
		} catch (error) {
			this.options.onFailed?.(`could not keep the released list on disk: ${messageOf(error)}`);
		}
		this.options.onDiscovered?.(parts);
	}
}

/** The rules a spec must meet in auto mode. */
export interface AcceptanceRules {
	/** Parts that may be named: the released ones and those of the static list. */
	isKnown(name: string): boolean;
	/** Why a part is not served although known, such as a failed canary, or null. */
	refusal(name: string): string | null;
	maxLibraries: number;
}

/**
 * Check the parts of a spec against the rules of auto mode and return the reason it is refused, or
 * null when it is accepted: every part has a valid form with a prefix of one to eight lowercase
 * letters or none, is known, and is not refused; there is at most one standard version; and there
 * are at most `maxLibraries` libraries. Whether parts that share a prefix can be merged, which needs
 * their `withStandard`, is decided by the validator when the spec loads.
 */
export function acceptanceRefusal(parts: readonly string[], rules: AcceptanceRules): string | null {
	let standards = 0;
	let libraries = 0;
	for (const text of parts) {
		const part = parseSpecPart(text);
		if (!part) {
			return `"${text}" is not a schema version, a library version, or one of those after a prefix of 1 to 8 lowercase letters`;
		}
		if (!rules.isKnown(part.name)) {
			return `"${part.name}" is not a released schema`;
		}
		const refused = rules.refusal(part.name);
		if (refused !== null) {
			return refused;
		}
		if (part.library) {
			libraries++;
		} else {
			standards++;
		}
	}
	if (standards > 1) {
		return 'a spec names at most one standard schema version';
	}
	if (libraries > rules.maxLibraries) {
		return `a spec names at most ${rules.maxLibraries} libraries`;
	}
	return null;
}

/**
 * The default standard version to serve: the newest of `promoted` with the same major version as
 * `current`, or `current` when none is newer. A new major is never adopted at run time.
 */
export function nextDefault(current: string, promoted: Iterable<string>): string {
	let best = current;
	for (const name of promoted) {
		const part = parseSpecPart(name);
		if (
			part &&
			part.library === '' &&
			majorOf(part.version) === majorOf(current) &&
			compareVersions(part.version, best) > 0
		) {
			best = part.version;
		}
	}
	return best;
}

/** A part that loaded but did not behave as a schema should. */
export class CanaryFailure extends Error {
	constructor(
		readonly part: string,
		detail: string,
	) {
		super(`${part} failed its canary: ${detail}`);
		this.name = 'CanaryFailure';
	}
}

/** A tag that no schema defines, so validating it must report an error. */
export const CANARY_INVALID = 'Hedlspcanarynotatag';

/** One tag of a loaded schema that is valid on its own, and its library ('' for the standard schema). */
export interface CanarySample {
	library: string;
	tag: string;
}

/** What a canary saw of a part loaded on its own. */
export interface CanaryObservations {
	/** The version that loaded, written like a spec. */
	used: string;
	/** One tag of each schema in it, as `schemaManager.sampleTags` gives them. */
	samples: readonly CanarySample[];
	/** For each sample tag, in the same order, whether validating it alone gave an error. */
	sampleErrors: readonly boolean[];
	/** Whether validating CANARY_INVALID gave an error. */
	unknownTagError: boolean;
}

/**
 * The verdict of a canary on what it saw: the reason the part fails, or null when it passes. The part
 * must have no prefix; it must load as itself, not as a fallback; it must have a tag of the standard
 * schema when it is a standard version, and a tag of its library when it is a library; each of its
 * sample tags must validate without an error; and an unknown tag must give one.
 */
export function canaryRefusal(part: string, seen: CanaryObservations): string | null {
	const parsed = parseSpecPart(part);
	if (parsed === null || parsed.prefix !== '') {
		return 'not a part without a prefix';
	}
	if (seen.used !== part) {
		return `it loaded as ${seen.used}`;
	}
	if (!seen.samples.some((sample) => sample.library === parsed.library)) {
		return parsed.library ? `it has no tag of the ${parsed.library} library` : 'it has no standard tag';
	}
	const failed = seen.samples.findIndex((_sample, index) => seen.sampleErrors[index] !== false);
	if (failed !== -1) {
		return `its own tag ${seen.samples[failed].tag} did not validate`;
	}
	if (!seen.unknownTagError) {
		return 'an unknown tag validated';
	}
	return null;
}

/**
 * Load a part on its own and check that it serves, as `canaryRefusal` judges what the real engine
 * does with it. Throws CanaryFailure when a check fails, and the load error itself when the part
 * cannot load, which is not the part's fault.
 */
export async function runCanary(part: string): Promise<void> {
	const parsed = parseSpecPart(part);
	if (parsed === null || parsed.prefix !== '') {
		throw new CanaryFailure(part, 'not a part without a prefix');
	}
	const used = await schemaVersionUsed(part);
	const samples = await schemaManager.sampleTags(part);
	const sampleErrors: boolean[] = [];
	for (const sample of samples) {
		const issues = await validate(sample.tag, { schema: part });
		sampleErrors.push(issues.some((issue) => issue.level === 'error'));
	}
	const invalid = await validate(CANARY_INVALID, { schema: part });
	const refusal = canaryRefusal(part, {
		used,
		samples,
		sampleErrors,
		unknownTagError: invalid.some((issue) => issue.level === 'error'),
	});
	if (refusal !== null) {
		throw new CanaryFailure(part, refusal);
	}
}
