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

	// The fields of auto mode (H-AUTO), as docs/daemon.md describes them, added to the recorded answer.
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

	it('refuses an unknown argument with status 2', async () => {
		const result = await health(['--bogus']);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain('Usage: bun scripts/watch-health.ts');
	});
});

/** The tree response with these paths added. */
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

/** The static lists one release back: SCORE 2.1.0 and LANG 1.1.0 in both lists and the pinned copy. */
const olderLibraries = (text: string) =>
	text.replace(/(sc:score_)2\.2\.0/g, '$12.1.0').replace(/(la:lang_)1\.2\.0/g, '$11.1.0');

async function releases(args: string[], timeoutMs?: number) {
	const result = await script('watch-releases.ts', args, timeoutMs);
	return { ...result, json: result.code === 2 ? undefined : JSON.parse(result.stdout) };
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

	it('finds the static lists of this repository current with the recorded releases', async () => {
		const result = await releases(['--tree', TREE_FILE]);
		expect(result.code).toBe(0);
		expect(result.json.outcome).toBe('current');
		expect(result.json.floor).toEqual({
			standard: '8.5.0',
			libraries: ['sc:score_2.2.0', 'la:lang_1.2.0', 'mo:mouse_1.0.0'],
		});
		expect(result.json.loads).toEqual([]);
		expect(result.json.unlisted).toEqual([]);
	});

	it('raises older library versions to the recorded releases and rewrites the lists as this repository has them', async () => {
		const root = rootWith(olderLibraries);
		const result = await releases(['--tree', TREE_FILE, '--root', root, '--no-load', '--apply']);
		expect(result.code).toBe(0);
		expect(result.json.outcome).toBe('raise');
		expect(result.json.libraries).toEqual([
			{ part: 'sc:score', from: '2.1.0', to: '2.2.0' },
			{ part: 'la:lang', from: '1.1.0', to: '1.2.0' },
		]);
		for (const file of LIST_FILES) {
			expect(fs.readFileSync(path.join(root, file), 'utf8'), file).toBe(fs.readFileSync(path.join(ROOT, file), 'utf8'));
		}
	});

	it('raises the standard version at the start of each entry and keeps the current one as an entry', async () => {
		const result = await releases([
			'--tree',
			treeWith(['standard_schema/hedxml/HED8.6.0.xml', 'standard_schema/hedxml/HEDLatest.xml']),
			'--no-load',
		]);
		expect(result.json.outcome).toBe('raise');
		expect(result.json.standard).toEqual({ from: '8.5.0', to: '8.6.0' });
		expect(result.json.defaultSchemas).toEqual([
			'8.6.0',
			'8.6.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0',
			'8.6.0,la:lang_1.2.0',
			'8.6.0,sc:score_2.2.0',
			'8.5.0',
			'8.4.0',
			'8.3.0',
		]);
		expect(result.json.librarySchemas).toEqual(['sc:score_2.2.0', 'la:lang_1.2.0', 'mo:mouse_1.0.0']);
	});

	it('reports a new major version and an unlisted library without raising the floor', async () => {
		const result = await releases([
			'--tree',
			treeWith([
				'standard_schema/hedxml/HED9.0.0.xml',
				'library_schemas/slam/hedxml/HED_slam_1.0.0.xml',
				'library_schemas/slam/prerelease/HED_slam_1.1.0.xml',
				'library_schemas/testlib/hedxml/HED_testlib_4.0.0.xml',
			]),
		]);
		expect(result.code).toBe(0);
		expect(result.json.outcome).toBe('current');
		expect(result.json.unlisted).toEqual(['9.0.0', 'slam_1.0.0']);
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

	// Network: the built engine fetches SCORE 2.2.0 and LANG 1.2.0 from GitHub.
	it('loads each newer part with the built engine before it raises the floor', async () => {
		const root = rootWith(olderLibraries);
		const body = path.join(root, 'body.md');
		const result = await releases(['--tree', TREE_FILE, '--root', root, '--apply', '--body', body], 300_000);
		expect(result.code).toBe(0);
		expect(result.json.outcome).toBe('raise');
		expect(result.json.loads).toEqual([
			{ spec: '8.5.0,sc:score_2.2.0', ok: true },
			{ spec: '8.5.0,la:lang_1.2.0', ok: true },
			{ spec: '8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0', ok: true },
		]);
		expect(result.json.applied).toBe(true);
		expect(fs.readFileSync(body, 'utf8')).toContain('- sc:score 2.1.0 to 2.2.0');
	}, 300_000);

	// Network: GitHub answers 404 for a release the tree names but hed-schemas does not hold.
	it('fails, names the part, and leaves the lists alone when a newer part does not load', async () => {
		const root = rootWith();
		const body = path.join(root, 'body.md');
		const result = await releases(
			[
				'--tree',
				treeWith(['library_schemas/score/hedxml/HED_score_2.9.0.xml']),
				'--root',
				root,
				'--apply',
				'--body',
				body,
			],
			300_000,
		);
		expect(result.code).toBe(1);
		expect(result.json.outcome).toBe('fail');
		expect(result.json.applied).toBe(false);
		expect(result.json.loads).toHaveLength(1);
		expect(result.json.loads[0]).toMatchObject({ spec: '8.5.0,sc:score_2.9.0', ok: false });
		expect(result.json.loads[0].error).toContain('HED_score_2.9.0.xml');
		expect(fs.readFileSync(body, 'utf8')).toContain('`8.5.0,sc:score_2.9.0`: fails:');
		for (const file of LIST_FILES) {
			expect(fs.readFileSync(path.join(root, file), 'utf8'), file).toBe(fs.readFileSync(path.join(ROOT, file), 'utf8'));
		}
	}, 300_000);
});
