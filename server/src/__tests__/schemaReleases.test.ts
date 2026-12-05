/**
 * Tests for the discovery of released schemas (`HED_LSP_SCHEMAS=auto`): reading released parts from
 * a Git trees response, the rules a spec must meet, the choice of the default, and the watcher that
 * keeps the last good list on disk. The trees response is a real one, recorded from
 * `GET https://api.github.com/repos/hed-standard/hed-schemas/git/trees/main?recursive=1` on
 * 2026-12-05 (tree 62bd139, 549 entries, not truncated). The only HTTP fixtures refuse a request or
 * answer it with an error status, to stand for a GitHub outage; a successful discovery runs against
 * the live API in the network test, which runs only when HED_LSP_NETWORK_TESTS is set. No mocks.
 */

// cspell:words hedxml testlib Hedlspcanarynotatag

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	acceptanceRefusal,
	canaryRefusal,
	compareVersions,
	DISCOVERY_RETRY_BASE_MS,
	discoverReleases,
	discoveryRetryMs,
	nextDefault,
	parseReleaseTree,
	parseSpecPart,
	ReleaseWatcher,
	readStoredReleases,
	retryAfterOf,
} from '../daemon/schemaReleases.js';

const RECORDED_TREE = path.join(__dirname, 'fixtures', 'hed-schemas-tree-2026-12-05.json');

/** The released parts of hed-schemas on 2026-12-05, read by hand from the recorded response. */
const RELEASED_2026_12_05 = [
	'8.0.0',
	'8.1.0',
	'8.2.0',
	'8.3.0',
	'8.4.0',
	'8.5.0',
	'lang_1.0.0',
	'lang_1.1.0',
	'lang_1.2.0',
	'mouse_1.0.0',
	'score_1.0.0',
	'score_1.1.0',
	'score_1.2.0',
	'score_2.0.0',
	'score_2.1.0',
	'score_2.2.0',
];

function recordedTree(): unknown {
	return JSON.parse(fs.readFileSync(RECORDED_TREE, 'utf-8'));
}

/** An HTTP fixture that refuses every request, as fetch does when the network is down. */
const refuseAll: typeof fetch = async (input) => {
	throw new TypeError(`fetch failed: refused by the test fixture for ${String(input)}`);
};

describe('parseReleaseTree', () => {
	it('reads the released parts of the recorded response, and nothing else', () => {
		const tree = recordedTree() as { tree: unknown[]; truncated: boolean };
		expect(tree.tree).toHaveLength(549);
		expect(tree.truncated).toBe(false);

		expect(parseReleaseTree(tree)).toEqual(RELEASED_2026_12_05);
	});

	it('leaves out the Latest files, prereleases, deprecated versions, the test library, and a library without hedxml', () => {
		const paths = (recordedTree() as { tree: { path: string }[] }).tree.map((entry) => entry.path);
		// Each of these is in the recorded response, so leaving it out is a decision of the parser.
		for (const present of [
			'standard_schema/hedxml/HEDLatest.xml',
			'standard_schema/prerelease/HED8.6.0.xml',
			'standard_schema/hedxml/deprecated/HED7.2.0.xml',
			'library_schemas/lang/prerelease/HED_lang_1.3.0.xml',
			'library_schemas/testlib/hedxml/HED_testlib_3.0.0.xml',
			'library_schemas/slam/prerelease/HED_slam_1.0.0.xml',
		]) {
			expect(paths).toContain(present);
		}

		const parts = parseReleaseTree(recordedTree());

		for (const absent of ['8.6.0', 'lang_1.3.0', 'testlib_3.0.0', '7.2.0']) {
			expect(parts).not.toContain(absent);
		}
		expect(parts.some((part) => part.startsWith('slam_') || part.includes('Latest'))).toBe(false);
	});

	it('refuses a truncated listing, which could hide a release, and a body that is not a listing', () => {
		expect(() => parseReleaseTree({ ...(recordedTree() as object), truncated: true })).toThrow(/truncated/);
		expect(() => parseReleaseTree({ message: 'API rate limit exceeded' })).toThrow(/no tree list/);
		expect(() => parseReleaseTree(null)).toThrow(/no tree list/);
		expect(() => parseReleaseTree({ tree: [], truncated: false })).toThrow(/no released schema/);
	});
});

describe('parts and versions', () => {
	it('reads a part with or without a prefix of one to eight lowercase letters', () => {
		expect(parseSpecPart('8.5.0')).toEqual({ prefix: '', name: '8.5.0', library: '', version: '8.5.0' });
		expect(parseSpecPart('lg:lang_1.2.0')).toEqual({
			prefix: 'lg',
			name: 'lang_1.2.0',
			library: 'lang',
			version: '1.2.0',
		});
		expect(parseSpecPart('abcdefgh:8.5.0')?.prefix).toBe('abcdefgh');
		for (const bad of [
			'abcdefghi:8.5.0',
			'SC:score_2.2.0',
			'sc1:score_2.2.0',
			':8.5.0',
			'8.5',
			'lang_1.2',
			'HED8.5.0',
		]) {
			expect(parseSpecPart(bad), bad).toBeNull();
		}
	});

	it('compares versions by number, not by text', () => {
		expect(compareVersions('8.10.0', '8.9.0')).toBeGreaterThan(0);
		expect(compareVersions('8.5.0', '8.5.0')).toBe(0);
		expect(compareVersions('8.5.0', '9.0.0')).toBeLessThan(0);
	});
});

describe('acceptanceRefusal', () => {
	const released = new Set(parseReleaseTree(recordedTree()));
	const rules = {
		isKnown: (name: string) => released.has(name),
		refusal: (name: string) => (name === 'score_1.0.0' ? 'score_1.0.0 failed its canary' : null),
		maxLibraries: 2,
	};

	it.each([
		['8.5.0'],
		['8.5.0,lg:lang_1.2.0'],
		['lang_1.2.0'],
		['8.5.0,lang_1.2.0'],
		['8.4.0,ab:lang_1.1.0,cd:score_2.1.0'],
		['abcdefgh:8.3.0'],
	])('accepts %s', (spec) => {
		expect(acceptanceRefusal(spec.split(','), rules)).toBeNull();
	});

	it.each([
		['8.6.0', '"8.6.0" is not a released schema'],
		['8.5.0,ab:testlib_3.0.0', '"testlib_3.0.0" is not a released schema'],
		['8.5.0,8.4.0', 'a spec names at most one standard schema version'],
		['8.5.0,ts:8.5.0', 'a spec names at most one standard schema version'],
		['8.5.0,a:lang_1.2.0,b:score_2.2.0,c:mouse_1.0.0', 'a spec names at most 2 libraries'],
		['8.5.0,SC:score_2.2.0', '"SC:score_2.2.0" is not a schema version'],
		['8.5.0,abcdefghi:score_2.2.0', '"abcdefghi:score_2.2.0" is not a schema version'],
		['8.5.0,sc:score_1.0.0', 'score_1.0.0 failed its canary'],
	])('refuses %s', (spec, reason) => {
		expect(acceptanceRefusal(spec.split(','), rules)).toContain(reason);
	});
});

describe('nextDefault', () => {
	it('moves to the newest promoted standard version of the same major', () => {
		expect(nextDefault('8.4.0', ['8.3.0', '8.5.0', '8.4.1', 'lang_9.0.0'])).toBe('8.5.0');
	});

	it('never moves to a new major, and never back', () => {
		expect(nextDefault('8.5.0', ['8.5.0', '9.0.0', '10.1.0'])).toBe('8.5.0');
		expect(nextDefault('8.5.0', ['8.4.0'])).toBe('8.5.0');
	});
});

describe('ReleaseWatcher', () => {
	let dir: string;
	let file: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-releases-'));
		file = path.join(dir, 'releases.json');
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Keep the recorded release list on disk, as an earlier discovery would have. */
	function seedDisk(): void {
		fs.writeFileSync(
			file,
			JSON.stringify({ checkedAt: '2026-12-05T19:02:27.000Z', parts: parseReleaseTree(recordedTree()) }),
		);
	}

	it('serves the list kept on disk when GitHub refuses, and records why', async () => {
		seedDisk();
		const failures: string[] = [];
		const watcher = new ReleaseWatcher({
			file,
			periodMs: 3_600_000,
			fetchImpl: refuseAll,
			onFailed: (m) => failures.push(m),
		});
		try {
			watcher.start();
			expect(watcher.parts).toEqual(RELEASED_2026_12_05);
			await watcher.refresh();
		} finally {
			watcher.stop();
		}

		expect(watcher.parts).toEqual(RELEASED_2026_12_05);
		expect(watcher.checkedAt).toBe('2026-12-05T19:02:27.000Z');
		expect(watcher.lastError).toMatch(/^discovery failed: fetch failed: refused by the test fixture/);
		expect(failures.length).toBeGreaterThanOrEqual(1);
		// The kept list is not rewritten by a failure.
		expect(readStoredReleases(file)?.checkedAt).toBe('2026-12-05T19:02:27.000Z');
	});

	it('keeps the last good list when a discovery throws or answers an error status', async () => {
		seedDisk();
		const rateLimited: typeof fetch = async () =>
			new Response('{"message":"API rate limit exceeded"}', { status: 403 });
		for (const fetchImpl of [refuseAll, rateLimited]) {
			const watcher = new ReleaseWatcher({ file, periodMs: 3_600_000, fetchImpl });
			watcher.start();
			await watcher.refresh();
			watcher.stop();

			expect(watcher.parts).toEqual(RELEASED_2026_12_05);
			expect(watcher.lastError).toMatch(/^discovery failed/);
		}
		await expect(discoverReleases(rateLimited)).rejects.toThrow('HTTP 403');
	});

	it('starts with no parts and an error when there is neither a kept list nor a network', async () => {
		const watcher = new ReleaseWatcher({ file, periodMs: 3_600_000, fetchImpl: refuseAll });
		watcher.start();
		await watcher.refresh();
		watcher.stop();

		expect(watcher.parts).toEqual([]);
		expect(watcher.checkedAt).toBeNull();
		expect(watcher.lastError).toMatch(/^discovery failed/);
	});

	it('ignores a kept list that is damaged', () => {
		fs.writeFileSync(file, '{"checkedAt": "2026-12-05T00:00:00Z", "parts": ["8.5.0", "../etc"]}');
		expect(readStoredReleases(file)).toBeNull();
		fs.writeFileSync(file, '{"checkedAt": "2026-12-05T00:00:00Z", "parts": ["8.5.0"');
		expect(readStoredReleases(file)).toBeNull();
	});
});

describe('retrying a failed discovery', () => {
	const HOUR = 3_600_000;
	const DAY = 24 * HOUR;

	it('waits 5 minutes after the first failure, doubling, and never past the period', () => {
		expect(DISCOVERY_RETRY_BASE_MS).toBe(300_000);
		expect([1, 2, 3, 4, 5, 6, 9, 50].map((failures) => discoveryRetryMs(failures, DAY, null))).toEqual([
			300_000,
			600_000,
			1_200_000,
			2_400_000,
			4_800_000,
			9_600_000,
			76_800_000,
			DAY,
		]);
		expect(discoveryRetryMs(3, HOUR, null)).toBe(1_200_000);
		expect(discoveryRetryMs(5, HOUR, null)).toBe(HOUR);
	});

	it('waits at least as long as GitHub asked, still within the period', () => {
		expect(discoveryRetryMs(1, DAY, 1_800_000)).toBe(1_800_000);
		expect(discoveryRetryMs(4, DAY, 60_000)).toBe(2_400_000);
		expect(discoveryRetryMs(1, HOUR, 5 * HOUR)).toBe(HOUR);
	});

	it('reads Retry-After, and X-RateLimit-Reset when the quota is spent', () => {
		const now = 1_764_960_000_000;
		const retry = new Response('', { status: 429, headers: { 'Retry-After': '120' } });
		const spent = new Response('', {
			status: 403,
			headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(now / 1000 + 900) },
		});
		const notSpent = new Response('', {
			status: 403,
			headers: { 'X-RateLimit-Remaining': '12', 'X-RateLimit-Reset': String(now / 1000 + 900) },
		});

		expect(retryAfterOf(retry, now)).toBe(120_000);
		expect(retryAfterOf(spent, now)).toBe(900_000);
		expect(retryAfterOf(notSpent, now)).toBeNull();
		expect(retryAfterOf(new Response('', { status: 403 }), now)).toBeNull();
	});

	describe('a running watcher', () => {
		let dir: string;
		let watcher: ReleaseWatcher | undefined;

		beforeEach(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-releases-retry-'));
		});

		afterEach(() => {
			watcher?.stop();
			watcher = undefined;
			fs.rmSync(dir, { recursive: true, force: true });
		});

		it('retries a failed first discovery long before the period, and succeeds', async () => {
			const recorded = fs.readFileSync(RECORDED_TREE, 'utf-8');
			let calls = 0;
			// The first request fails as a network blip does, the next is answered with the recorded listing.
			const blipThenAnswer: typeof fetch = async (input) => {
				calls++;
				if (calls === 1) {
					throw new TypeError(`fetch failed: refused by the test fixture for ${String(input)}`);
				}
				return new Response(recorded, { status: 200 });
			};
			let discovered: readonly string[] = [];
			const done = new Promise<void>((resolve) => {
				watcher = new ReleaseWatcher({
					file: path.join(dir, 'releases.json'),
					periodMs: 24 * HOUR,
					retryBaseMs: 20,
					fetchImpl: blipThenAnswer,
					onDiscovered: (parts) => {
						discovered = parts;
						resolve();
					},
				});
			});
			const started = performance.now();
			watcher?.start();
			await done;

			expect(calls).toBe(2);
			expect(performance.now() - started).toBeLessThan(10_000);
			expect(discovered).toEqual(RELEASED_2026_12_05);
			expect(watcher?.lastError).toBeNull();
			expect(watcher?.failuresInRow).toBe(0);
			expect(watcher?.nextDelayMs()).toBe(24 * HOUR);
			expect(readStoredReleases(path.join(dir, 'releases.json'))?.parts).toEqual(RELEASED_2026_12_05);
		});

		it('schedules the retry after a 403 for as long as GitHub asked', async () => {
			const rateLimited: typeof fetch = async () =>
				new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { 'Retry-After': '1200' } });
			watcher = new ReleaseWatcher({
				file: path.join(dir, 'releases.json'),
				periodMs: 24 * HOUR,
				fetchImpl: rateLimited,
			});

			await watcher.refresh();

			expect(watcher.lastError).toBe('discovery failed: the trees request answered HTTP 403');
			expect(watcher.failuresInRow).toBe(1);
			expect(watcher.nextDelayMs()).toBe(1_200_000);
			await watcher.refresh();
			expect(watcher.nextDelayMs()).toBe(1_200_000);
			await watcher.refresh();
			expect(watcher.nextDelayMs()).toBe(1_200_000);
			await watcher.refresh();
			expect(watcher.nextDelayMs()).toBe(2_400_000);
		});
	});
});

describe('canaryRefusal', () => {
	const sound = {
		used: 'lang_1.2.0',
		samples: [
			{ library: '', tag: 'Event' },
			{ library: 'lang', tag: 'Language' },
		],
		sampleErrors: [false, false],
		unknownTagError: true,
	};

	it('passes a part that loads as itself, whose own tags validate and an unknown tag does not', () => {
		expect(canaryRefusal('lang_1.2.0', sound)).toBeNull();
		expect(
			canaryRefusal('8.5.0', { ...sound, used: '8.5.0', samples: [sound.samples[0]], sampleErrors: [false] }),
		).toBeNull();
	});

	it.each([
		['a prefixed part', 'la:lang_1.2.0', {}, 'not a part without a prefix'],
		['a part that is not a version', 'lang', {}, 'not a part without a prefix'],
		['a fallback', 'lang_1.2.0', { used: 'lang_1.1.0' }, 'it loaded as lang_1.1.0'],
		[
			'a library without its own tag',
			'lang_1.2.0',
			{ samples: [sound.samples[0]], sampleErrors: [false] },
			'it has no tag of the lang library',
		],
		[
			'a standard version without a standard tag',
			'8.5.0',
			{ used: '8.5.0', samples: [sound.samples[1]], sampleErrors: [false] },
			'it has no standard tag',
		],
		[
			'an own tag that gives an error',
			'lang_1.2.0',
			{ sampleErrors: [false, true] },
			'its own tag Language did not validate',
		],
		[
			'an own tag that was not validated',
			'lang_1.2.0',
			{ sampleErrors: [false] },
			'its own tag Language did not validate',
		],
		['an unknown tag that validates', 'lang_1.2.0', { unknownTagError: false }, 'an unknown tag validated'],
	])('refuses %s', (_label, part, change, reason) => {
		expect(canaryRefusal(part, { ...sound, ...change })).toBe(reason);
	});
});

describe.skipIf(!process.env.HED_LSP_NETWORK_TESTS)('discovery against the live GitHub API', () => {
	it('finds 8.5.0 and LANG 1.2.0 or newer, and keeps the list on disk', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-releases-live-'));
		const file = path.join(dir, 'releases.json');
		try {
			const watcher = new ReleaseWatcher({ file, periodMs: 3_600_000 });
			watcher.start();
			await watcher.refresh();
			watcher.stop();

			expect(watcher.lastError).toBeNull();
			expect(watcher.parts).toContain('8.5.0');
			const lang = watcher.parts.filter((part) => part.startsWith('lang_')).map((part) => part.slice('lang_'.length));
			expect(lang.some((version) => compareVersions(version, '1.2.0') >= 0)).toBe(true);
			expect(readStoredReleases(file)?.parts).toEqual(watcher.parts);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
