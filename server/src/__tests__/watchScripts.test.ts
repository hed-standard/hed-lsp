/**
 * Tests for scripts/watch-health.ts and scripts/watch-releases.ts, which the scheduled watch
 * (.github/workflows/watch.yml) runs. Each script runs as a Bun process, as the workflow runs it.
 *
 * The health bodies are the answer of the public daemon recorded on 2026-12-05, and that answer with one
 * field made worse for each rule. The tree is the hed-schemas tree response recorded the same day, and that
 * response with release files added. The static lists are the files of this repository, or copies of them
 * with older versions, which the release script reads and rewrites. The loads are real: the built engine
 * fetches the schemas from GitHub, so those tests need the network, as the allowlist tests in
 * daemonConfig.test.ts do. No mocks.
 */

// cspell:words hedxml testlib

import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findOnPath, ROOT, removeTempDirs, run, SCRIPTS, tempDir } from './scriptHarness.js';

afterAll(removeTempDirs);

const bun = findOnPath('bun');
const FIXTURES = path.join(ROOT, 'server', 'src', '__tests__', 'fixtures', 'watch');
const LIVE_HEALTH = fs.readFileSync(path.join(FIXTURES, 'health-live-2026-12-05.json'), 'utf8');
const TREE_FILE = path.join(FIXTURES, 'hed-schemas-tree-2026-12-05.json');
const NOW = '2026-12-05T20:00:00Z';

function script(name: string, args: string[], timeoutMs = 60_000) {
	return run(bun as string, [path.join(SCRIPTS, name), ...args], { PATH: process.env.PATH ?? '' }, timeoutMs);
}

/** The recorded health body with `change` applied, written to a file. */
function healthFile(change: (body: any) => void = () => {}): string {
	const body = JSON.parse(LIVE_HEALTH);
	change(body);
	const file = path.join(tempDir('hed-lsp-watch-'), 'health.json');
	fs.writeFileSync(file, JSON.stringify(body));
	return file;
}

async function health(args: string[]) {
	return script('watch-health.ts', ['--now', NOW, ...args]);
}

describe.skipIf(!bun)('watch-health.ts', () => {
	it('passes the answer recorded from the public daemon', async () => {
		const result = await health(['--body', healthFile()]);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain('passed');
	});

	it('fails an answer that is not 200', async () => {
		const result = await health(['--body', healthFile(), '--status', '503']);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('answered HTTP 503, not 200');
	});

	it('fails a body that is not JSON', async () => {
		const file = path.join(tempDir('hed-lsp-watch-'), 'health.html');
		fs.writeFileSync(file, '<html>Bad gateway</html>');
		const result = await health(['--body', file]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('the body is not JSON');
	});

	it('fails a status that is not ok', async () => {
		const result = await health(['--body', healthFile((body) => (body.status = 'degraded'))]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('status is "degraded", not "ok"');
	});

	it('fails a degraded schema list that is not empty', async () => {
		const result = await health(['--body', healthFile((body) => (body.schemas.degraded = ['8.5.0,la:lang_1.2.0']))]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('schemas.degraded is not empty: "8.5.0,la:lang_1.2.0"');
	});

	it('fails a body without schemas.degraded', async () => {
		const result = await health(['--body', healthFile((body) => delete body.schemas.degraded)]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('schemas.degraded is missing or not a list');
	});

	// The fields of auto mode, as docs/daemon.md on main defines them since H-AUTO (#98), added to the recorded answer.
	const auto = (checkedAt: string | null, lastError: string | null = null) =>
		healthFile((body) => Object.assign(body.schemas, { source: 'auto', checkedAt, lastError, released: ['8.5.0'] }));

	it('passes a discovery 47 hours old with no error', async () => {
		const result = await health(['--body', auto('2026-12-03T21:00:00Z')]);
		expect(result.code).toBe(0);
	});

	it('fails a lastError that is not null', async () => {
		const result = await health(['--body', auto('2026-12-05T19:00:00Z', 'discovery failed: HTTP 403')]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('schemas.lastError is "discovery failed: HTTP 403"');
	});

	it('fails a discovery more than 48 hours old', async () => {
		const result = await health(['--body', auto('2026-12-03T19:00:00Z')]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('49.0 hours ago, more than 48');
	});

	it('fails a checkedAt that is not a time', async () => {
		const result = await health(['--body', auto('yesterday')]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('schemas.checkedAt is not a time');
	});

	it('fails a null checkedAt in auto mode and passes it in static mode', async () => {
		const autoResult = await health(['--body', auto(null)]);
		expect(autoResult.code).toBe(1);
		expect(autoResult.stdout).toContain('schemas.checkedAt is null');
		const staticFile = healthFile((body) =>
			Object.assign(body.schemas, { source: 'static', checkedAt: null, lastError: null, released: [] }),
		);
		expect((await health(['--body', staticFile])).code).toBe(0);
	});

	it('fails a daemon that refuses the connection', async () => {
		const server = http.createServer();
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const result = await health(['--url', `http://127.0.0.1:${port}`]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('request failed');
	});

	it('fails a daemon that does not answer within 15 seconds', async () => {
		const server = http.createServer(() => {
			// Never answer.
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const { port } = server.address() as AddressInfo;
			const result = await health(['--url', `http://127.0.0.1:${port}`]);
			expect(result.code).toBe(1);
			expect(result.stdout).toContain('no answer within 15 s');
		} finally {
			server.closeAllConnections();
			server.close();
		}
	}, 30_000);

	it('asks BASE/v1/health and judges what a live server answers', async () => {
		let asked = '';
		const server = http.createServer((request, response) => {
			asked = request.url ?? '';
			response.writeHead(200, { 'Content-Type': 'application/json' }).end(LIVE_HEALTH);
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const { port } = server.address() as AddressInfo;
			const result = await health(['--url', `http://127.0.0.1:${port}/hed-lsp/`]);
			expect(result.code).toBe(0);
			expect(asked).toBe('/hed-lsp/v1/health');
		} finally {
			server.close();
		}
	});

	it('fails a body that is a JSON list', async () => {
		const file = path.join(tempDir('hed-lsp-watch-'), 'health.json');
		fs.writeFileSync(file, '[]');
		const result = await health(['--body', file]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('the body is not a JSON object');
	});

	it('fails a body with no schemas', async () => {
		const file = path.join(tempDir('hed-lsp-watch-'), 'health.json');
		fs.writeFileSync(file, '{"status":"ok"}');
		const result = await health(['--body', file]);
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('schemas is missing or not an object');
	});

	it('fails a redirect instead of following it', async () => {
		const server = http.createServer((_request, response) => {
			response.writeHead(302, { Location: '/elsewhere' }).end();
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const { port } = server.address() as AddressInfo;
			const result = await health(['--url', `http://127.0.0.1:${port}`]);
			expect(result.code).toBe(1);
			expect(result.stdout).toContain('answered HTTP 302, not 200');
		} finally {
			server.close();
		}
	});

	const keyOf = (stdout: string) => /<!-- health-reasons: ([0-9a-f]{16}) -->/.exec(stdout)?.[1];

	it('marks a failure with a key that stays the same as a discovery ages and changes with the reasons', async () => {
		const at49 = keyOf((await health(['--body', auto('2026-12-03T19:00:00Z')])).stdout);
		const at60 = keyOf((await health(['--body', auto('2026-12-03T08:00:00Z')])).stdout);
		const withError = keyOf((await health(['--body', auto('2026-12-03T08:00:00Z', 'discovery failed')])).stdout);
		expect(at49).toBeDefined();
		expect(at60).toBe(at49);
		expect(withError).toBeDefined();
		expect(withError).not.toBe(at49);
		expect(keyOf((await health(['--body', healthFile()])).stdout)).toBeUndefined();
	});

	it('refuses an unknown argument with status 2', async () => {
		const result = await health(['--bogus']);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain('Usage: bun scripts/watch-health.ts');
	});
});

/** The tree response with these paths added, written to a file. */
function treeWith(paths: string[]): string {
	const tree = JSON.parse(fs.readFileSync(TREE_FILE, 'utf8'));
	tree.tree.push(...paths.map((p) => ({ path: p, type: 'blob' })));
	const file = path.join(tempDir('hed-lsp-watch-'), 'tree.json');
	fs.writeFileSync(file, JSON.stringify(tree));
	return file;
}

const LIST_FILES = [
	'server/src/daemon/config.ts',
	'server/src/engine/schemaManager.ts',
	'server/src/__tests__/daemonConfig.test.ts',
];

/** A copy of the three files that hold the static lists, with `edit` applied to each. */
function rootWith(edit: (text: string) => string = (text) => text): string {
	const root = tempDir('hed-lsp-root-');
	for (const file of LIST_FILES) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), edit(fs.readFileSync(path.join(ROOT, file), 'utf8')));
	}
	return root;
}

function expectListsOfRepository(root: string): void {
	for (const file of LIST_FILES) {
		expect(fs.readFileSync(path.join(root, file), 'utf8'), file).toBe(fs.readFileSync(path.join(ROOT, file), 'utf8'));
	}
}

async function releases(args: string[], timeoutMs?: number) {
	const result = await script('watch-releases.ts', args, timeoutMs);
	return { ...result, json: result.code === 2 ? undefined : JSON.parse(result.stdout) };
}

interface Library {
	prefix: string;
	name: string;
	version: string;
}

/**
 * The static lists of this repository as the script reads them. Every expectation below is derived from
 * them, so the tests hold after the floor is raised, including in the pull request that raises it.
 */
interface Lists {
	defaultSchemas: string[];
	librarySchemas: string[];
	standard: string;
	libraries: Library[];
}

let listsCache: Lists | undefined;
async function repositoryLists(): Promise<Lists> {
	if (!listsCache) {
		const result = await script('watch-releases.ts', ['--lists']);
		expect(result.code, result.stderr).toBe(0);
		listsCache = JSON.parse(result.stdout) as Lists;
	}
	return listsCache;
}

const libraryPath = (name: string, version: string) => `library_schemas/${name}/hedxml/HED_${name}_${version}.xml`;
const standardPath = (version: string) => `standard_schema/hedxml/HED${version}.xml`;
const versionOf = (text: string) => text.split('.').map(Number);

/** The recorded tree plus the parts this repository lists, so the repository is never ahead of the tree. */
function treeOfRepository(lists: Lists, extra: string[] = []): string {
	return treeWith([
		standardPath(lists.standard),
		...lists.libraries.map((lib) => libraryPath(lib.name, lib.version)),
		...extra,
	]);
}

/** A version below `version` with the same major, or undefined for x.0.0. */
function lower(version: string): string | undefined {
	const [major, minor, patch] = versionOf(version);
	if (minor > 0) return `${major}.${minor - 1}.0`;
	if (patch > 0) return `${major}.0.${patch - 1}`;
	return undefined;
}

/** The listed libraries that can be lowered within their major version, with the lower version. */
function loweredLibraries(lists: Lists): (Library & { lower: string })[] {
	return lists.libraries.flatMap((lib) => {
		const lowered = lower(lib.version);
		return lowered ? [{ ...lib, lower: lowered }] : [];
	});
}

/** A copy of the list files with each loweredLibraries library one step back, in both lists and the pinned copy. */
function olderRoot(lists: Lists): string {
	const libs = loweredLibraries(lists);
	return rootWith((text) =>
		libs.reduce(
			(out, lib) =>
				out.split(`${lib.prefix}:${lib.name}_${lib.version}`).join(`${lib.prefix}:${lib.name}_${lib.lower}`),
			text,
		),
	);
}

describe.skipIf(!bun)('watch-releases.ts', () => {
	it('reads the released parts of the recorded tree, without Latest, testlib, deprecated, or prerelease files', async () => {
		const result = await releases(['--tree', TREE_FILE, '--no-load']);
		expect(result.code).toBe(0);
		expect(result.json.released).toEqual({
			standard: ['8.0.0', '8.1.0', '8.2.0', '8.3.0', '8.4.0', '8.5.0'],
			libraries: {
				lang: ['1.0.0', '1.1.0', '1.2.0'],
				mouse: ['1.0.0'],
				score: ['1.0.0', '1.1.0', '1.2.0', '2.0.0', '2.1.0', '2.2.0'],
			},
		});
	});

	it('orders versions by number, so 10 comes after 9', async () => {
		const lists = await repositoryLists();
		const [major, minor] = versionOf(lists.standard);
		const nine = minor < 9 ? 9 : 99;
		const result = await releases([
			'--tree',
			treeOfRepository(lists, [standardPath(`${major}.${nine}.0`), standardPath(`${major}.${nine + 1}.0`)]),
			'--no-load',
		]);
		expect(result.json.standard).toEqual({ from: lists.standard, to: `${major}.${nine + 1}.0` });
	});

	it('finds the static lists of this repository current with the releases they name', async () => {
		const lists = await repositoryLists();
		const result = await releases(['--tree', treeOfRepository(lists)]);
		expect(result.code).toBe(0);
		expect(result.json.outcome).toBe('current');
		expect(result.json.floor).toEqual({ standard: lists.standard, libraries: lists.librarySchemas });
		expect(result.json.defaultSchemas).toEqual(lists.defaultSchemas);
		expect(result.json.loads).toEqual([]);
		expect(result.json.unlisted).toEqual([]);
	});

	it('raises older library versions and rewrites the lists as this repository has them', async () => {
		const lists = await repositoryLists();
		const libs = loweredLibraries(lists);
		expect(libs.length).toBeGreaterThan(0);
		const root = olderRoot(lists);
		const result = await releases(['--tree', treeOfRepository(lists), '--root', root, '--no-load', '--apply']);
		expect(result.code).toBe(0);
		expect(result.json.outcome).toBe('raise');
		expect(result.json.libraries).toEqual(
			libs.map((lib) => ({ part: `${lib.prefix}:${lib.name}`, from: lib.lower, to: lib.version })),
		);
		expectListsOfRepository(root);
	});

	it('raises the standard version at the start of each entry and keeps the current one as an entry', async () => {
		const lists = await repositoryLists();
		const [major, minor] = versionOf(lists.standard);
		const next = `${major}.${minor + 1}.0`;
		const result = await releases([
			'--tree',
			treeOfRepository(lists, [standardPath(next), 'standard_schema/hedxml/HEDLatest.xml']),
			'--no-load',
		]);
		expect(result.json.outcome).toBe('raise');
		expect(result.json.standard).toEqual({ from: lists.standard, to: next });
		const moved = lists.defaultSchemas.map((entry) =>
			entry === lists.standard || entry.startsWith(`${lists.standard},`)
				? next + entry.slice(lists.standard.length)
				: entry,
		);
		const older = moved.findIndex((entry) => /^\d+\.\d+\.\d+$/.test(entry) && entry !== next);
		const expected = [...moved];
		expected.splice(older < 0 ? expected.length : older, 0, lists.standard);
		expect(result.json.defaultSchemas).toEqual(expected);
		expect(result.json.librarySchemas).toEqual(lists.librarySchemas);
	});

	it('reports a new major version, a new library major, and an unlisted library without raising the floor', async () => {
		const lists = await repositoryLists();
		const nextMajor = `${versionOf(lists.standard)[0] + 1}.0.0`;
		const lib = lists.libraries[0];
		const libMajor = `${versionOf(lib.version)[0] + 1}.0.0`;
		const result = await releases([
			'--tree',
			treeOfRepository(lists, [
				standardPath(nextMajor),
				libraryPath(lib.name, libMajor),
				libraryPath('extra', '1.0.0'),
				'library_schemas/extra/prerelease/HED_extra_1.1.0.xml',
				libraryPath('testlib', '9.0.0'),
			]),
		]);
		expect(result.code).toBe(0);
		expect(result.json.outcome).toBe('current');
		expect(result.json.unlisted).toEqual([nextMajor, `${lib.name}_${libMajor}`, 'extra_1.0.0']);
	});

	it('does not propose a raise again that a person closed unmerged, until a newer release appears', async () => {
		const lists = await repositoryLists();
		const libs = loweredLibraries(lists);
		const tree = treeOfRepository(lists);
		const first = olderRoot(lists);
		const body = path.join(first, 'body.md');
		await releases(['--tree', tree, '--root', first, '--no-load', '--body', body]);
		const proposed = fs.readFileSync(body, 'utf8');
		expect(proposed).toMatch(/<!-- schema-floor-target: .+ -->/);

		const closedFile = (prs: object[]) => {
			const file = path.join(tempDir('hed-lsp-watch-'), 'closed.json');
			fs.writeFileSync(file, JSON.stringify(prs));
			return file;
		};
		// The shape of `gh pr list --json number,headRefName,mergedAt,body,isCrossRepository,author`.
		const closed = {
			number: 7,
			headRefName: 'bot/schema-floor-2026-12-07',
			mergedAt: null,
			body: proposed,
			isCrossRepository: false,
			author: { is_bot: true, login: 'app/github-actions' },
		};
		const root = olderRoot(lists);
		const suppressed = await releases(['--tree', tree, '--root', root, '--apply', '--closed', closedFile([closed])]);
		expect(suppressed.code).toBe(0);
		expect(suppressed.json.outcome).toBe('raise');
		expect(suppressed.json.suppressedBy).toBe(7);
		expect(suppressed.json.loads).toEqual([]);
		expect(suppressed.json.applied).toBe(false);

		// A merged pull request, one from another branch, one from a fork, and one by another author do not
		// suppress the raise: anyone can name a fork branch bot/schema-floor-* and copy the marker.
		const notSuppressing = closedFile([
			{ ...closed, mergedAt: '2026-12-08T00:00:00Z' },
			{ ...closed, number: 8, headRefName: 'feature/other' },
			{ ...closed, number: 9, isCrossRepository: true },
			{ ...closed, number: 10, author: { is_bot: false, login: 'someone' } },
		]);
		const again = await releases(['--tree', tree, '--root', root, '--no-load', '--closed', notSuppressing]);
		expect(again.json.suppressedBy).toBeNull();

		// A newer release changes the target, so the raise is proposed again.
		const lib = libs[0];
		const [major, minor] = versionOf(lib.version);
		const newer = await releases([
			'--tree',
			treeOfRepository(lists, [libraryPath(lib.name, `${major}.${minor + 1}.0`)]),
			'--root',
			root,
			'--no-load',
			'--closed',
			closedFile([closed]),
		]);
		expect(newer.json.suppressedBy).toBeNull();
	});

	it('refuses a truncated tree with status 2', async () => {
		const tree = JSON.parse(fs.readFileSync(TREE_FILE, 'utf8'));
		tree.truncated = true;
		const file = path.join(tempDir('hed-lsp-watch-'), 'tree.json');
		fs.writeFileSync(file, JSON.stringify(tree));
		const result = await releases(['--tree', file]);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain('truncated');
	});

	it('exits 2 and writes nothing when a list marker is missing, a tree is not JSON, or the closed list is not a list', async () => {
		const lists = await repositoryLists();
		const tree = treeOfRepository(lists);
		const noPinned = olderRoot(lists);
		const pinnedFile = path.join(noPinned, 'server/src/__tests__/daemonConfig.test.ts');
		const pinnedText = fs
			.readFileSync(pinnedFile, 'utf8')
			.replace('expect(DEFAULT_SCHEMAS).toEqual', 'expect(LISTS).toEqual');
		fs.writeFileSync(pinnedFile, pinnedText);
		const configBefore = fs.readFileSync(path.join(noPinned, 'server/src/daemon/config.ts'), 'utf8');
		const missing = await releases(['--tree', tree, '--root', noPinned, '--no-load', '--apply']);
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain('expect(DEFAULT_SCHEMAS).toEqual');
		expect(fs.readFileSync(path.join(noPinned, 'server/src/daemon/config.ts'), 'utf8')).toBe(configBefore);

		const notJson = path.join(tempDir('hed-lsp-watch-'), 'tree.json');
		fs.writeFileSync(notJson, '<html>rate limited</html>');
		expect((await releases(['--tree', notJson])).code).toBe(2);

		const closed = path.join(tempDir('hed-lsp-watch-'), 'closed.json');
		fs.writeFileSync(closed, '{}');
		const root = olderRoot(lists);
		const badClosed = await releases(['--tree', tree, '--root', root, '--no-load', '--apply', '--closed', closed]);
		expect(badClosed.code).toBe(2);
		expect(badClosed.stdout).toBe('');
		expect(badClosed.stderr).toContain('not a JSON list');
	});

	// Network: the built engine fetches the listed library releases from GitHub.
	it('loads each newer part with the built engine before it raises the floor', async () => {
		const lists = await repositoryLists();
		const libs = loweredLibraries(lists);
		const root = olderRoot(lists);
		const body = path.join(root, 'body.md');
		const result = await releases(
			['--tree', treeOfRepository(lists), '--root', root, '--apply', '--body', body],
			300_000,
		);
		expect(result.code, result.stderr).toBe(0);
		expect(result.json.outcome).toBe('raise');
		const specs = result.json.loads.map((load: { spec: string }) => load.spec);
		for (const lib of libs) {
			expect(specs).toContain(`${lists.standard},${lib.prefix}:${lib.name}_${lib.version}`);
		}
		expect(result.json.loads.every((load: { ok: boolean }) => load.ok)).toBe(true);
		expect(result.json.applied).toBe(true);
		expectListsOfRepository(root);
		expect(fs.readFileSync(body, 'utf8')).toContain(
			`- ${libs[0].prefix}:${libs[0].name} ${libs[0].lower} to ${libs[0].version}`,
		);
	}, 300_000);

	// Network: GitHub answers 404 for a release the tree names but hed-schemas does not hold.
	it('fails, names the part and its error, and leaves the lists alone when a newer part does not load', async () => {
		const lists = await repositoryLists();
		const lib = lists.libraries[0];
		const [major, minor] = versionOf(lib.version);
		const missing = `${major}.${minor + 9}.0`;
		const file = `HED_${lib.name}_${missing}.xml`;
		const spec = `${lists.standard},${lib.prefix}:${lib.name}_${missing}`;
		const root = rootWith();
		const body = path.join(root, 'body.md');
		const result = await releases(
			['--tree', treeOfRepository(lists, [libraryPath(lib.name, missing)]), '--root', root, '--apply', '--body', body],
			300_000,
		);
		expect(result.code).toBe(1);
		expect(result.json.outcome).toBe('fail');
		expect(result.json.applied).toBe(false);
		expect(result.json.loads).toHaveLength(1);
		expect(result.json.loads[0]).toMatchObject({ spec, ok: false });
		expect(result.json.loads[0].error).toContain(file);
		const text = fs.readFileSync(body, 'utf8');
		expect(text).toContain(`\`${spec}\`: fails:`);
		expect(text).toContain(file);
		expect(text).toContain('404');
		expectListsOfRepository(root);
	}, 300_000);
});

/**
 * The publish job of the release check runs no code of the repository, so its checks are shell and jq in
 * watch.yml. These tests take those steps out of the workflow file as it is and run them.
 */
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'watch.yml'), 'utf8');

/** The lines of the step called `name`, up to the next step or job. */
function stepLines(name: string): string[] {
	const lines = WORKFLOW.split('\n');
	const start = lines.indexOf(`      - name: ${name}`);
	expect(start, `step "${name}"`).toBeGreaterThanOrEqual(0);
	const end = lines.findIndex(
		(line, i) => i > start && (/^ {6}- /.test(line) || /^ {2}\S/.test(line) || /^ {6}#/.test(line)),
	);
	return lines.slice(start, end < 0 ? lines.length : end);
}

/** The `run: |` block of a step, without its indentation. */
function stepScript(name: string): string {
	const lines = stepLines(name);
	const run = lines.indexOf('        run: |');
	expect(run, `run block of "${name}"`).toBeGreaterThanOrEqual(0);
	return lines
		.slice(run + 1)
		.filter((line) => line.startsWith('          ') || line === '')
		.map((line) => line.slice(10))
		.join('\n');
}

const git = findOnPath('git');
const jq = findOnPath('jq');
const bash = findOnPath('bash');

describe.skipIf(!git || !bash)('watch.yml: Check the changed files', () => {
	const check = stepScript('Check the changed files');
	const LISTS = LIST_FILES;

	/** A git repository holding the three list files and a README, committed, with `change` applied. */
	async function repoWith(change: (dir: string) => void) {
		const dir = tempDir('hed-lsp-publish-');
		// HOME is the scratch directory, so no global git configuration applies.
		const env = { PATH: process.env.PATH ?? '', HOME: dir };
		for (const file of [...LISTS, 'README.md']) {
			fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
			fs.writeFileSync(path.join(dir, file), `${file}\n`);
		}
		for (const args of [
			['init', '-q'],
			['add', '.'],
			['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base'],
		]) {
			const result = await run(git as string, args, env, 30_000, dir);
			expect(result.code, result.stderr).toBe(0);
		}
		change(dir);
		const script = path.join(dir, '..', `${path.basename(dir)}-check.sh`);
		fs.writeFileSync(script, check);
		return run(bash as string, [script], env, 30_000, dir);
	}

	const edit = (dir: string, file: string) => fs.appendFileSync(path.join(dir, file), 'raised\n');

	it('passes a standard-only raise, which leaves schemaManager.ts as it is', async () => {
		const result = await repoWith((dir) => {
			edit(dir, 'server/src/daemon/config.ts');
			edit(dir, 'server/src/__tests__/daemonConfig.test.ts');
		});
		expect(result.code, result.stdout).toBe(0);
		expect(result.stdout).toContain('changed: server/src/daemon/config.ts');
	});

	it('passes a raise of all three lists', async () => {
		const result = await repoWith((dir) => {
			for (const file of LISTS) edit(dir, file);
		});
		expect(result.code, result.stdout).toBe(0);
	});

	it('fails a change to a file outside the lists', async () => {
		const result = await repoWith((dir) => {
			edit(dir, 'server/src/daemon/config.ts');
			edit(dir, 'README.md');
		});
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('outside the three lists: README.md');
	});

	it('fails an untracked file', async () => {
		const result = await repoWith((dir) => {
			edit(dir, 'server/src/daemon/config.ts');
			fs.writeFileSync(path.join(dir, 'server/src/daemon/extra.ts'), 'x\n');
		});
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('not a modified list file: ?? server/src/daemon/extra.ts');
	});

	it('fails a raise that changes no file', async () => {
		const result = await repoWith(() => {});
		expect(result.code).toBe(1);
		expect(result.stdout).toContain('the raise changes no file');
	});
});

describe.skipIf(!jq)('watch.yml: Find an open raise pull request', () => {
	const filter = /--jq '([^']+)'/.exec(stepLines('Find an open raise pull request').join('\n'))?.[1];

	async function openRaise(prs: object[]): Promise<string> {
		const file = path.join(tempDir('hed-lsp-watch-'), 'open.json');
		fs.writeFileSync(file, JSON.stringify(prs));
		const result = await run(jq as string, ['-r', filter as string, file], { PATH: process.env.PATH ?? '' });
		expect(result.code, result.stderr).toBe(0);
		return result.stdout.trim();
	}

	const bot = {
		number: 12,
		headRefName: 'bot/schema-floor-2026-12-14',
		isCrossRepository: false,
		author: { is_bot: true, login: 'app/github-actions' },
	};

	it('finds the raise pull request the workflow opened', async () => {
		expect(filter).toBeDefined();
		expect(await openRaise([bot])).toBe('12');
	});

	it('ignores a fork branch named bot/schema-floor-*, a pull request by another author, and other branches', async () => {
		expect(
			await openRaise([
				{ ...bot, number: 13, isCrossRepository: true },
				{ ...bot, number: 14, author: { is_bot: false, login: 'someone' } },
				{ ...bot, number: 15, headRefName: 'feature/x' },
			]),
		).toBe('');
	});
});

describe('watch.yml: a suppressed raise', () => {
	it('leaves the issue alone and opens no pull request', () => {
		const issueSteps = WORKFLOW.split('\n      - name: Open, update, or close the issue\n');
		// The release job's issue step is the second one; the health job has its own.
		expect(issueSteps).toHaveLength(3);
		expect(issueSteps[2].split('\n')[0]).toBe("        if: env.SUPPRESSED == ''");
		expect(stepLines('Find an open raise pull request')).toContain(
			"        if: env.OUTCOME == 'raise' && env.SUPPRESSED == ''",
		);
	});
});
