/**
 * Tests for auto mode (`HED_LSP_SCHEMAS=auto`): which specs are accepted, the on-demand loads with
 * their least-recently-used bound, the canary that promotes a new part, the default that follows
 * the newest standard version of its major, the charge for a cache miss, and serving from disk
 * through a GitHub outage.
 *
 * They run the real registry, engine, and validator. Most use only the schemas bundled in
 * hed-validator, so they run offline; the release list they are given is the recorded hed-schemas
 * listing of 2026-12-05 or a list a test writes, as a discovery would. The disk cache tests fetch
 * real schema files from GitHub once, then refuse every request with an HTTP fixture, the only
 * stand-in used, to stand for an outage. No mocks.
 */

// cspell:words hedxml testlib Hedlspcanarynotatag

import * as fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, type DaemonConfig, loadConfig } from '../daemon/config.js';
import { ApiError } from '../daemon/protocol.js';
import { compareVersions, parseReleaseTree } from '../daemon/schemaReleases.js';
import { type ReleaseSource, SchemaRegistry } from '../daemon/schemas.js';
import { createDaemon } from '../daemon/server.js';
import { type LogSink, schemaManager, setLogger } from '../engine/index.js';
import { SchemaManager } from '../engine/schemaManager.js';
import { validateHedString } from '../engine/validation.js';
import { BUNDLED, call } from './daemonHarness.js';

const RECORDED_PARTS = parseReleaseTree(
	JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hed-schemas-tree-2026-12-05.json'), 'utf-8')),
);

/** An HTTP fixture that refuses every request, as fetch does when the network is down. */
const refuseAll: typeof fetch = async (input) => {
	throw new TypeError(`fetch failed: refused by the test fixture for ${String(input)}`);
};

/** One directory for the whole file, removed after its last test; each test takes a fresh one inside it. */
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-auto-'));

afterAll(() => {
	fs.rmSync(SCRATCH, { recursive: true, force: true });
});

function temporaryDir(): string {
	return fs.mkdtempSync(path.join(SCRATCH, 'dir-'));
}

/** An auto-mode configuration whose static list is the bundled 8.4.0 alone, so nothing preloads from GitHub. */
function autoConfig(
	cacheDir: string,
	env: Record<string, string> = {},
	overrides: Partial<DaemonConfig> = {},
): DaemonConfig {
	return {
		...loadConfig({ HED_LSP_SCHEMAS: 'auto', HED_LSP_CACHE_DIR: cacheDir, ...env }),
		schemas: [BUNDLED],
		defaultSchema: BUNDLED,
		...overrides,
	};
}

/** A fixed release list, as a finished discovery leaves it. */
function releasesOf(parts: readonly string[]): ReleaseSource {
	return { parts, checkedAt: '2026-12-05T19:02:27.000Z', lastError: null };
}

/** Collect the engine's "Loading schema" lines, the one line it writes for each real load. */
function watchLoads(): { loads: string[]; restore: () => void } {
	const loads: string[] = [];
	const previous = setLogger({
		info: () => undefined,
		error: (...args: unknown[]) => {
			const line = String(args[0]);
			if (line.startsWith('[HED] Loading schema: ')) {
				loads.push(line.slice('[HED] Loading schema: '.length));
			}
		},
	} as LogSink);
	return { loads, restore: () => setLogger(previous) };
}

function thrown(action: () => unknown): ApiError {
	try {
		action();
	} catch (error) {
		if (error instanceof ApiError) {
			return error;
		}
		throw error;
	}
	throw new Error('expected the call to throw an ApiError');
}

async function rejected(promise: Promise<unknown>): Promise<ApiError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof ApiError) {
			return error;
		}
		throw error;
	}
	throw new Error('expected the promise to reject with an ApiError');
}

/** Lease, load, and release a spec, as one request does. */
async function use(registry: SchemaRegistry, value: string): Promise<string> {
	const spec = registry.resolve(value);
	const release = registry.lease(spec);
	try {
		return await registry.ensure(spec);
	} finally {
		release();
	}
}

describe('auto mode settings', () => {
	it('reads auto, the static list, and the new limits with their defaults', () => {
		const config = loadConfig({ HED_LSP_SCHEMAS: 'auto', HED_LSP_DEFAULT_SCHEMA: 'auto' });

		expect(config.schemaSource).toBe('auto');
		expect(config.defaultSchemaAuto).toBe(true);
		expect(config.defaultSchema).toBe('8.5.0');
		expect(config.schemas).toContain('8.5.0,la:lang_1.2.0');
		expect(config).toMatchObject({ schemaRefreshHours: 24, maxSchemas: 8, maxLibraries: 4, schemaLoadCost: 50 });
		expect(config.cacheDir).toBe(path.join(os.homedir(), '.cache', 'hed-lsp'));
	});

	it('keeps an explicit list static, as before', () => {
		const config = loadConfig({ HED_LSP_SCHEMAS: '8.4.0;8.3.0', HED_LSP_DEFAULT_SCHEMA: '8.3.0' });

		expect(config.schemaSource).toBe('static');
		expect(config.defaultSchemaAuto).toBe(false);
		expect(config.schemas).toEqual(['8.4.0', '8.3.0']);
	});

	it.each([
		[{ HED_LSP_SCHEMA_REFRESH_HOURS: '0' }, 'HED_LSP_SCHEMA_REFRESH_HOURS'],
		[{ HED_LSP_SCHEMA_REFRESH_HOURS: '597' }, 'HED_LSP_SCHEMA_REFRESH_HOURS'],
		[{ HED_LSP_DEFAULT_SCHEMA: 'auto' }, 'HED_LSP_DEFAULT_SCHEMA'],
		[{ HED_LSP_MAX_SCHEMAS: '0' }, 'HED_LSP_MAX_SCHEMAS'],
		[{ HED_LSP_CACHE_DIR: 'relative/dir' }, 'HED_LSP_CACHE_DIR'],
	])('refuses %j and names %s', (env, variable) => {
		let error: unknown;
		try {
			loadConfig(env);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(ConfigError);
		expect((error as ConfigError).variable).toBe(variable);
	});
});

describe('SchemaRegistry.resolve in auto mode', () => {
	const registry = new SchemaRegistry(autoConfig(temporaryDir(), { HED_LSP_MAX_LIBRARIES: '2' }), {
		releases: releasesOf(RECORDED_PARTS),
	});

	it('accepts released parts with any prefix, in canonical form with the parts sorted', () => {
		expect(registry.resolve('xy:lang_1.1.0, 8.4.0')).toBe('8.4.0,xy:lang_1.1.0');
		expect(registry.resolve(['lg:lang_1.2.0', '8.5.0'])).toBe('8.5.0,lg:lang_1.2.0');
		expect(registry.resolve('lang_1.2.0')).toBe('lang_1.2.0');
		expect(registry.resolve('8.5.0,lang_1.2.0')).toBe('8.5.0,lang_1.2.0');
		expect(registry.resolve('abcdefgh:score_1.0.0')).toBe('abcdefgh:score_1.0.0');
	});

	it('still maps the static list and the default as before', () => {
		expect(registry.resolve(undefined)).toBe(BUNDLED);
		expect(registry.resolve(' 8.4.0 ')).toBe(BUNDLED);
	});

	it.each([
		['8.6.0', 'is not a released schema'],
		['8.5.0,ab:testlib_3.0.0', 'is not a released schema'],
		['8.5.0,8.4.0', 'at most one standard'],
		['8.5.0,a:lang_1.2.0,b:score_2.2.0,c:mouse_1.0.0', 'at most 2 libraries'],
		['8.5.0,Sc:score_2.2.0', 'is not a schema version'],
		['8.4.0,8.4.0', 'named twice'],
	])('refuses %s with UNKNOWN_SCHEMA and a reason', (value, reason) => {
		const error = thrown(() => registry.resolve(value));

		expect(error.code).toBe('UNKNOWN_SCHEMA');
		expect(error.status).toBe(400);
		expect(error.options.details?.allowed).toEqual([BUNDLED]);
		expect(String(error.options.details?.reason)).toContain(reason);
	});

	it('refuses parts that share no prefix but differ in withStandard when they load, and from then on at once', async () => {
		// LANG 1.1.0 is partnered with 8.4.0, so it cannot merge with 8.3.0 under no prefix.
		const fresh = new SchemaRegistry(autoConfig(temporaryDir()), { releases: releasesOf(RECORDED_PARTS) });
		const spec = fresh.resolve('8.3.0,lang_1.1.0');
		const release = fresh.lease(spec);
		const error = await rejected(fresh.ensure(spec));
		release();

		expect(error.code).toBe('UNKNOWN_SCHEMA');
		expect(String(error.options.details?.reason)).toContain('withStandard');
		expect(thrown(() => fresh.resolve('lang_1.1.0,8.3.0')).code).toBe('UNKNOWN_SCHEMA');
		expect(fresh.list().map((entry) => entry.spec)).toEqual([BUNDLED]);
	});

	it('serves an unprefixed library with the standard version it is partnered with', async () => {
		const fresh = new SchemaRegistry(autoConfig(temporaryDir()), { releases: releasesOf(RECORDED_PARTS) });

		expect(await use(fresh, '8.4.0,lang_1.1.0')).toBe('8.4.0,lang_1.1.0');
		expect(await use(fresh, 'lang_1.1.0')).toBe('lang_1.1.0');
	});
});

describe('loads on demand', () => {
	let watched: ReturnType<typeof watchLoads>;

	beforeEach(() => {
		watched = watchLoads();
	});

	afterEach(() => {
		watched.restore();
	});

	it('shares one load between concurrent misses of the same spec', async () => {
		const registry = new SchemaRegistry(autoConfig(temporaryDir()), { releases: releasesOf(RECORDED_PARTS) });
		const spec = registry.resolve('8.3.0,sh:lang_1.0.0');
		const releases = [registry.lease(spec), registry.lease(spec), registry.lease(spec)];

		const first = registry.ensure(spec);
		const second = registry.ensure(spec);
		const third = registry.ensure(spec);

		expect(second).toBe(first);
		expect(third).toBe(first);
		expect(await Promise.all([first, second, third])).toEqual([spec, spec, spec]);
		for (const release of releases) {
			release();
		}
		expect(watched.loads.filter((load) => load === spec)).toHaveLength(1);
	});

	it('charges a miss outside the static list, and nothing once it is loaded or for the static list', async () => {
		const registry = new SchemaRegistry(autoConfig(temporaryDir(), { HED_LSP_SCHEMA_LOAD_COST: '37' }), {
			releases: releasesOf(RECORDED_PARTS),
		});
		const spec = registry.resolve('8.3.0,ch:lang_1.0.0');

		expect(registry.loadCost(BUNDLED)).toBe(0);
		expect(registry.loadCost(spec)).toBe(37);
		await use(registry, spec);
		expect(registry.loadCost(spec)).toBe(0);
	});

	it('holds loads of all clients together to MAX_LOADS_PER_MINUTE, and needs no budget for a loaded spec', async () => {
		let now = 0;
		const registry = new SchemaRegistry(autoConfig(temporaryDir(), { HED_LSP_MAX_LOADS_PER_MINUTE: '2' }), {
			releases: releasesOf(RECORDED_PARTS),
			now: () => now,
		});
		const [a, b, c] = ['ba', 'bb', 'bc'].map((prefix) => registry.resolve(`8.3.0,${prefix}:lang_1.0.0`));
		registry.assertLoadBudget(a);
		await use(registry, a);
		registry.assertLoadBudget(b);
		await use(registry, b);

		const refused = thrown(() => registry.assertLoadBudget(c));
		expect(refused.code).toBe('SCHEMA_UNAVAILABLE');
		expect(refused.status).toBe(503);
		expect(refused.options.retryAfterSeconds).toBe(30);
		// The budget is also taken where the load starts, so a request that skipped the check is refused there.
		expect((await rejected(use(registry, c))).code).toBe('SCHEMA_UNAVAILABLE');
		// A loaded spec needs no load, and so no budget.
		registry.assertLoadBudget(a);
		expect(await use(registry, a)).toBe(a);

		now += 30_000;
		registry.assertLoadBudget(c);
		expect(await use(registry, c)).toBe(c);
	});

	it('charges neither a request that waits for a running load nor one refused by a backoff', async () => {
		let now = 0;
		const realFetch = globalThis.fetch;
		// LANG 9.9.9 is listed as released, but no such file exists, and every request is refused.
		globalThis.fetch = refuseAll;
		try {
			const registry = new SchemaRegistry(autoConfig(temporaryDir()), {
				releases: releasesOf([...RECORDED_PARTS, 'lang_9.9.9']),
				now: () => now,
			});
			const loading = registry.resolve('8.3.0,wa:lang_1.0.0');
			const release = registry.lease(loading);
			const pending = registry.ensure(loading);
			expect(registry.loadCost(loading)).toBe(0);
			await pending;
			release();

			const missing = registry.resolve('8.4.0,wb:lang_9.9.9');
			expect(registry.loadCost(missing)).toBe(50);
			expect((await rejected(use(registry, missing))).code).toBe('SCHEMA_UNAVAILABLE');
			expect(registry.loadCost(missing)).toBe(0);
			registry.assertLoadBudget(missing);
			now += 30_000;
			expect(registry.loadCost(missing)).toBe(50);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('evicts the least recently used spec past MAX_SCHEMAS, never a static one, and loads it again when asked', async () => {
		const registry = new SchemaRegistry(autoConfig(temporaryDir(), { HED_LSP_MAX_SCHEMAS: '2' }), {
			releases: releasesOf(RECORDED_PARTS),
		});
		await registry.preload();
		const [a, b, c] = ['ea', 'eb', 'ec'].map((prefix) => registry.resolve(`8.3.0,${prefix}:lang_1.0.0`));

		await use(registry, a);
		await use(registry, b);
		await use(registry, a); // a is now more recently used than b
		await use(registry, c);

		expect(registry.list().map((entry) => entry.spec)).toEqual([BUNDLED, a, c]);
		expect(registry.loadCost(b)).toBeGreaterThan(0);
		await use(registry, b);
		expect(registry.list().map((entry) => entry.spec)).toEqual([BUNDLED, c, b]);
		expect(watched.loads.filter((load) => load === b)).toHaveLength(2);
		expect(watched.loads.filter((load) => load === a)).toHaveLength(1);
	});

	it('does not evict a spec that a request is using, and evicts the next least recently used instead', async () => {
		const registry = new SchemaRegistry(autoConfig(temporaryDir(), { HED_LSP_MAX_SCHEMAS: '1' }), {
			releases: releasesOf(RECORDED_PARTS),
		});
		const held = registry.resolve('8.3.0,ha:lang_1.0.0');
		const other = registry.resolve('8.3.0,hb:lang_1.0.0');
		const release = registry.lease(held);
		await registry.ensure(held);

		// `held` is the least recently used, but a request is using it, so `other` goes once it is done.
		expect(await use(registry, other)).toBe(other);
		expect(registry.list().map((entry) => entry.spec)).toEqual([BUNDLED, held]);

		release();
		expect(registry.list().map((entry) => entry.spec)).toEqual([BUNDLED, held]);
		expect(await use(registry, held)).toBe(held);
		expect(watched.loads.filter((load) => load === held)).toHaveLength(1);
	});
});

describe('promotion and the default', () => {
	let watched: ReturnType<typeof watchLoads>;

	beforeEach(() => {
		watched = watchLoads();
	});

	afterEach(() => {
		watched.restore();
	});

	it('promotes a new part after its canary, and moves an auto default to the newest standard version of its major', async () => {
		const logs: string[] = [];
		const registry = new SchemaRegistry(
			autoConfig(temporaryDir(), {}, { schemas: ['8.2.0'], defaultSchema: '8.2.0', defaultSchemaAuto: true }),
			{
				releases: releasesOf(['8.2.0', '8.3.0', '9.0.0']),
				logger: { info: (msg) => logs.push(msg), warn: (msg) => logs.push(msg), error: (msg) => logs.push(msg) },
			},
		);
		await registry.preload();

		await registry.advanceDefault();

		expect(registry.defaultSpec).toBe('8.3.0');
		expect(registry.resolve(undefined)).toBe('8.3.0');
		expect(logs).toContain('schema part promoted after its canary');
		expect(logs).toContain('default schema moved');
		// 9.0.0 is released, but a new major is never adopted at run time, so it is not even loaded.
		expect(watched.loads).not.toContain('9.0.0');
		expect(registry.list().map((entry) => entry.spec)).toEqual(['8.2.0', '8.3.0']);
	});

	it('does not move the default to a new major, whatever is released', async () => {
		const registry = new SchemaRegistry(
			autoConfig(temporaryDir(), {}, { schemas: ['8.4.0'], defaultSchema: '8.4.0', defaultSchemaAuto: true }),
			{ releases: releasesOf(['8.4.0', '9.0.0', '10.0.0']) },
		);
		await registry.preload();

		await registry.advanceDefault();

		expect(registry.defaultSpec).toBe('8.4.0');
		expect(watched.loads.filter((load) => /^(9|10)\./.test(load))).toEqual([]);
	});

	it('records a default that did not advance in lastError, and clears it when the default moves', async () => {
		const realFetch = globalThis.fetch;
		const logs: string[] = [];
		// 8.9.9 is listed as released, but no such file exists, and every request is refused.
		globalThis.fetch = refuseAll;
		try {
			const releases = { parts: ['8.2.0', '8.9.9'] as readonly string[], checkedAt: null, lastError: null };
			const registry = new SchemaRegistry(
				autoConfig(temporaryDir(), {}, { schemas: ['8.2.0'], defaultSchema: '8.2.0', defaultSchemaAuto: true }),
				{ releases, logger: { info: () => undefined, warn: () => undefined, error: (msg) => logs.push(msg) } },
			);
			await registry.preload();

			await registry.advanceDefault();

			expect(registry.defaultSpec).toBe('8.2.0');
			expect(logs).toContain('default not advanced');
			expect(registry.releaseStatus().lastError).toMatch(/^default not advanced from 8\.2\.0 to 8\.9\.9: /);

			releases.parts = ['8.2.0', '8.3.0'];
			await registry.advanceDefault();

			expect(registry.defaultSpec).toBe('8.3.0');
			expect(registry.releaseStatus().lastError).toBeNull();
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('keeps a fixed default where it is in auto mode', async () => {
		const registry = new SchemaRegistry(
			autoConfig(temporaryDir(), {}, { schemas: ['8.2.0'], defaultSchema: '8.2.0' }),
			{
				releases: releasesOf(['8.2.0', '8.3.0']),
			},
		);

		await registry.advanceDefault();

		expect(registry.defaultSpec).toBe('8.2.0');
	});

	it('reports static mode without releases', () => {
		const registry = new SchemaRegistry(loadConfig({ HED_LSP_SCHEMAS: BUNDLED, HED_LSP_DEFAULT_SCHEMA: BUNDLED }), {
			releases: releasesOf(RECORDED_PARTS),
		});

		expect(registry.releaseStatus()).toEqual({ source: 'static', checkedAt: null, lastError: null, released: [] });
		expect(registry.loadCost(BUNDLED)).toBe(0);
		expect(thrown(() => registry.resolve('8.3.0')).options.details).toEqual({ allowed: [BUNDLED] });
	});
});

describe('the disk cache through a GitHub outage', () => {
	const cacheDir = temporaryDir();
	const schemaDir = path.join(cacheDir, 'schemas');
	const realFetch = globalThis.fetch;

	beforeAll(async () => {
		// Fetch two real release files once, through the cache, while the network is up.
		const undo = new SchemaManager().persistDownloads(schemaDir, { timeoutMs: 60_000 });
		try {
			const manager = new SchemaManager();
			await manager.getSchema('8.5.0');
			await manager.getSchema('score_2.2.0');
		} finally {
			undo();
		}
	}, 120_000);

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	afterAll(() => {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	});

	it('kept the fetched files whole on disk, with no temporary file left', () => {
		const names = fs.readdirSync(schemaDir).sort();

		expect(names).toEqual(['HED8.5.0.xml', 'HED_score_2.2.0.xml']);
		expect(fs.readFileSync(path.join(schemaDir, 'HED8.5.0.xml'), 'utf-8')).toMatch(/<\/HED>\s*$/);
	});

	it('loads a fetched release from disk when every request is refused', async () => {
		globalThis.fetch = refuseAll;
		// Without the cache the refused fetch makes 8.5.0 fall back to the bundled 8.4.0.
		expect(await new SchemaManager().schemaVersionUsed('8.5.0')).toBe('8.4.0');

		const undo = new SchemaManager().persistDownloads(schemaDir, { timeoutMs: 60_000 });
		try {
			expect(await new SchemaManager().schemaVersionUsed('8.5.0')).toBe('8.5.0');
			expect(await new SchemaManager().schemaVersionUsed('8.5.0,sc:score_2.2.0')).toBe('8.5.0,sc:score_2.2.0');
			await expect(new SchemaManager().getSchema('8.5.0,la:lang_1.2.0')).rejects.toThrow();
		} finally {
			undo();
		}
		expect(globalThis.fetch).toBe(refuseAll);
	});

	it('refuses to promote a part whose canary fails, and names it in lastError', async () => {
		// A release file that holds another schema: it loads, but not as the version it is named for.
		const mislabeled = path.join(schemaDir, 'HED_lang_9.9.9.xml');
		fs.copyFileSync(path.join(schemaDir, 'HED_score_2.2.0.xml'), mislabeled);
		globalThis.fetch = refuseAll;
		const undo = new SchemaManager().persistDownloads(schemaDir, { timeoutMs: 60_000 });
		try {
			const registry = new SchemaRegistry(autoConfig(cacheDir), {
				releases: releasesOf([...RECORDED_PARTS, 'lang_9.9.9']),
			});
			const spec = registry.resolve('8.4.0,lx:lang_9.9.9');
			const release = registry.lease(spec);
			const error = await rejected(registry.ensure(spec));
			release();

			expect(error.code).toBe('UNKNOWN_SCHEMA');
			expect(String(error.options.details?.reason)).toContain('lang_9.9.9 failed its canary: it loaded as score_2.2.0');
			expect(registry.releaseStatus().lastError).toContain('lang_9.9.9 failed its canary');
			// The part stays refused, in any spec, without being loaded again.
			const again = thrown(() => registry.resolve('lang_9.9.9'));
			expect(String(again.options.details?.reason)).toContain('failed its canary');
			expect(registry.list().map((entry) => entry.spec)).toEqual([BUNDLED]);
		} finally {
			undo();
			fs.rmSync(mislabeled, { force: true });
		}
	});

	it('names every refused part in lastError, drops its file, and serves it once a later discovery finds it right', async () => {
		const scoreFile = path.join(schemaDir, 'HED_score_2.2.0.xml');
		const realScore = fs.readFileSync(scoreFile, 'utf-8');
		// Two bad release files: SCORE 2.2.0 holding the standard 8.5.0, and LANG 9.9.9 holding SCORE.
		fs.copyFileSync(path.join(schemaDir, 'HED8.5.0.xml'), scoreFile);
		fs.writeFileSync(path.join(schemaDir, 'HED_lang_9.9.9.xml'), realScore);
		globalThis.fetch = refuseAll;
		const undo = new SchemaManager().persistDownloads(schemaDir, { timeoutMs: 60_000 });
		try {
			const registry = new SchemaRegistry(autoConfig(cacheDir), {
				releases: releasesOf([...RECORDED_PARTS, 'lang_9.9.9']),
			});
			for (const value of ['8.4.0,sc:score_2.2.0', '8.4.0,lx:lang_9.9.9']) {
				const spec = registry.resolve(value);
				const release = registry.lease(spec);
				expect((await rejected(registry.ensure(spec))).code).toBe('UNKNOWN_SCHEMA');
				release();
			}

			const lastError = registry.releaseStatus().lastError;
			expect(lastError).toContain('score_2.2.0 failed its canary: it loaded as 8.5.0');
			expect(lastError).toContain('lang_9.9.9 failed its canary: it loaded as score_2.2.0');
			// The bad files are gone, so the next try fetches them again.
			expect(fs.existsSync(scoreFile)).toBe(false);
			expect(fs.existsSync(path.join(schemaDir, 'HED_lang_9.9.9.xml'))).toBe(false);

			// The release is fixed upstream; here the right file is put back, as the next fetch would bring it.
			fs.writeFileSync(scoreFile, realScore);
			await registry.releasesDiscovered();
			expect(registry.releaseStatus().lastError).toBeNull();
			expect(await use(registry, '8.4.0,sc:score_2.2.0')).toBe('8.4.0,sc:score_2.2.0');
			expect(registry.releaseStatus().lastError).toBeNull();
		} finally {
			undo();
			fs.writeFileSync(scoreFile, realScore);
		}
	});
});

describe('an auto-mode daemon', () => {
	let cacheDir: string;
	let close: (() => Promise<void>) | undefined;

	beforeEach(() => {
		cacheDir = temporaryDir();
		// The list an earlier discovery kept on disk.
		fs.writeFileSync(
			path.join(cacheDir, 'releases.json'),
			JSON.stringify({ checkedAt: '2026-12-05T19:02:27.000Z', parts: RECORDED_PARTS }),
		);
	});

	afterEach(async () => {
		await close?.();
		close = undefined;
		fs.rmSync(cacheDir, { recursive: true, force: true });
	});

	async function start(env: Record<string, string>): Promise<string> {
		const config = autoConfig(cacheDir, { HED_LSP_HOST: '127.0.0.1', HED_LSP_PORT: '0', ...env });
		const daemon = createDaemon(config, { write: () => undefined, discoveryFetch: refuseAll });
		close = () => daemon.close(2000);
		await new Promise<void>((resolve) => daemon.server.listen(0, '127.0.0.1', resolve));
		await daemon.ready;
		return `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
	}

	function validate(url: string, schema: string): ReturnType<typeof call> {
		const body = JSON.stringify({ strings: ['Sensory-event'], schema });
		return call(url, '/v1/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
	}

	it('serves the kept release list while GitHub refuses, and says so in health and the schema list', async () => {
		const url = await start({});
		let health = await call(url, '/v1/health');
		for (let i = 0; i < 100 && health.json.schemas.lastError === null; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			health = await call(url, '/v1/health');
		}

		expect(health.status).toBe(200);
		expect(health.json.apiVersion).toBe('1.0');
		expect(health.json.schemas).toMatchObject({
			default: BUNDLED,
			degraded: [],
			source: 'auto',
			checkedAt: '2026-12-05T19:02:27.000Z',
			released: RECORDED_PARTS,
		});
		expect(health.json.schemas.lastError).toMatch(/^discovery failed/);

		const listed = await call(url, '/v1/schemas');
		expect(listed.json).toMatchObject({ default: BUNDLED, source: 'auto', released: RECORDED_PARTS });

		const reply = await validate(url, 'xy:lang_1.1.0,8.4.0');
		expect(reply.status).toBe(200);
		expect(reply.json.schema).toEqual({ requested: '8.4.0,xy:lang_1.1.0', used: '8.4.0,xy:lang_1.1.0' });
		expect(reply.json.results[0].valid).toBe(true);
	});

	it('charges SCHEMA_LOAD_COST for a cache miss, and only for a miss', async () => {
		// 60 units and almost no refill: one miss (50 plus one string) fits, a second does not.
		const url = await start({ HED_LSP_RATE_ITEMS_BURST: '60', HED_LSP_RATE_ITEMS_PER_SEC: '0.001' });

		const first = await validate(url, '8.3.0,ma:lang_1.0.0');
		const second = await validate(url, '8.3.0,mb:lang_1.0.0');
		const loaded = await validate(url, '8.3.0,ma:lang_1.0.0');

		expect(first.status).toBe(200);
		expect(second.status).toBe(429);
		expect(second.json.error.code).toBe('RATE_LIMITED');
		expect(loaded.status).toBe(200);
	});

	it('answers UNKNOWN_SCHEMA with a reason for a part that is not released', async () => {
		const url = await start({});

		const reply = await validate(url, '8.4.0,ab:testlib_3.0.0');

		expect(reply.status).toBe(400);
		expect(reply.json.error.code).toBe('UNKNOWN_SCHEMA');
		expect(reply.json.error.details.reason).toBe('"testlib_3.0.0" is not a released schema');
	});
});

describe('sampleTags on the bundled schemas', () => {
	it.each([
		['8.4.0', [{ library: '', tag: 'Event' }]],
		[
			'lang_1.1.0',
			[
				{ library: '', tag: 'Event' },
				{ library: 'lang', tag: 'Language' },
			],
		],
		[
			'8.4.0,la:lang_1.1.0',
			[
				{ library: '', tag: 'Event' },
				{ library: '', tag: 'la:Event' },
				{ library: 'lang', tag: 'la:Language' },
			],
		],
		[
			'8.4.0,lang_1.1.0',
			[
				{ library: '', tag: 'Event' },
				{ library: 'lang', tag: 'Language' },
			],
		],
	])('gives %s one tag of each schema, each valid alone', async (spec, expected) => {
		const manager = new SchemaManager();

		const samples = await manager.sampleTags(spec);

		expect([...samples].sort((a, b) => a.tag.localeCompare(b.tag))).toEqual(
			[...expected].sort((a, b) => a.tag.localeCompare(b.tag)),
		);
		const schemas = await manager.getSchema(spec);
		for (const sample of samples) {
			const issues = await validateHedString(sample.tag, schemas);
			expect(
				issues.filter((issue) => issue.level === 'error'),
				sample.tag,
			).toEqual([]);
		}
	});
});

describe('a running auto-mode daemon after a discovery', () => {
	const realFetch = globalThis.fetch;
	let close: (() => Promise<void>) | undefined;

	afterEach(async () => {
		await close?.();
		close = undefined;
		globalThis.fetch = realFetch;
	});

	async function startWith(cacheDir: string, discoveryFetch?: typeof fetch): Promise<string> {
		const config = autoConfig(
			cacheDir,
			{ HED_LSP_HOST: '127.0.0.1', HED_LSP_PORT: '0' },
			{ schemas: ['8.4.0'], defaultSchema: '8.4.0', defaultSchemaAuto: true },
		);
		const daemon = createDaemon(config, { write: () => undefined, discoveryFetch });
		close = () => daemon.close(2000);
		await new Promise<void>((resolve) => daemon.server.listen(0, '127.0.0.1', resolve));
		await daemon.ready;
		return `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
	}

	async function healthWhen(url: string, done: (schemas: any) => boolean, timeoutMs: number): Promise<any> {
		const deadline = performance.now() + timeoutMs;
		for (;;) {
			const health = (await call(url, '/v1/health')).json;
			if (done(health.schemas) || performance.now() > deadline) {
				return health;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	it('tries to advance the default after a discovery, and says why it did not when the release cannot load', async () => {
		// A stand-in for GitHub's trees API serves the recorded listing; every other request, the schema
		// files included, is refused, so 8.5.0 can only load as the bundled 8.4.0 and fails its canary.
		const recorded = fs.readFileSync(path.join(__dirname, 'fixtures', 'hed-schemas-tree-2026-12-05.json'), 'utf-8');
		const trees: typeof fetch = async () => new Response(recorded, { status: 200 });
		globalThis.fetch = refuseAll;
		schemaManager.evict('8.5.0');

		const url = await startWith(temporaryDir(), trees);
		const health = await healthWhen(url, (schemas) => schemas.lastError !== null, 20_000);

		expect(health.schemas.checkedAt).not.toBeNull();
		expect(health.schemas.released).toEqual(RECORDED_PARTS);
		expect(health.schemas.default).toBe('8.4.0');
		expect(health.schemas.lastError).toContain('8.5.0 failed its canary: it loaded as 8.4.0');
	});

	describe.skipIf(!process.env.HED_LSP_NETWORK_TESTS)('against the live GitHub API', () => {
		it('discovers the releases and moves the default from 8.4.0 to the newest released 8.x', async () => {
			const url = await startWith(temporaryDir());
			const discovered = await healthWhen(url, (schemas) => schemas.checkedAt !== null, 20_000);
			const newest = (discovered.schemas.released as string[])
				.filter((part) => /^8\.\d+\.\d+$/.test(part))
				.sort(compareVersions)
				.at(-1);
			expect(newest).toBeDefined();

			const moved = await healthWhen(url, (schemas) => schemas.default === newest, 60_000);

			expect(moved.schemas.default).toBe(newest);
			expect(moved.schemas.lastError).toBeNull();
		}, 90_000);
	});
});
