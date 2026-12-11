/**
 * Tests for the remote engine client (remoteEngine.ts) against a real daemon on a real socket,
 * running the real engine with the bundled schemas, so they run offline. Remote answers are
 * compared with the local engine for the same strings, queries, and schema. The failures that send
 * a request to the local engine are produced for real where a daemon can produce them: a refused
 * connection (a port nobody listens on), 429 (a daemon with a tiny rate), and 400 UNKNOWN_SCHEMA (a
 * spec outside the allowlist). A timeout, a 503, and a substituted schema come from small HTTP
 * fixtures, which the project allows for error paths. No mocks of the engine or the client.
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { validateDocument } from '../diagnostics.js';
import { parseJsonForHedStrings } from '../documentParser.js';
import { suggestBatch, validate } from '../engine/index.js';
import { schemaManager } from '../engine/schemaManager.js';
import {
	DEFAULT_ENGINE_URL,
	documentSchemaSpec,
	effectiveEngineSettings,
	MAX_REMOTE_IN_FLIGHT,
	REMOTE_LIMITS,
	REMOTE_TIMEOUT_MS,
	RemoteEngine,
	RemoteEngineUnavailable,
	RemoteRequestSuperseded,
	resolveEngineSettings,
	suggestRemote,
	validateDocumentRemote,
} from '../remoteEngine.js';
import { defaultSettings } from '../types.js';
import { BUNDLED, BUNDLED_WITH_LIBRARIES, type RunningDaemon, startDaemon } from './daemonHarness.js';

interface Pair {
	hed: string;
	query: string;
}

const pairs = (
	JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'eval', 'hed-examples-pairs.json'), 'utf-8')) as {
		pairs: Pair[];
	}
).pairs;

/** Every seventh pair of the evaluation set, and strings with known issues of several kinds. */
const SAMPLE = [
	...pairs.filter((_, index) => index % 7 === 0).map((pair) => pair.hed),
	'Sensory-event, Not-a-real-tag-xyz',
	'Sensory-event, (Red, Square',
	'Red, Red',
	'sc:Modulator, la:Not-a-lang-tag',
	'Def/Undefined-def',
	'Sensory-event, Label/{column}',
];
const QUERIES = pairs.filter((_, index) => index % 11 === 0).map((pair) => pair.query);

/** The fields of an issue that the daemon returns. */
function wireFields(issues: { hedCode: string; level: string; message: string; bounds?: [number, number] }[]) {
	return issues.map(({ hedCode, level, message, bounds }) => ({ hedCode, level, message, bounds }));
}

/** The number of requests the daemon logged for a path. */
function requestsTo(daemon: RunningDaemon, route: string): number {
	return daemon.logLines().filter((line) => line.path === route).length;
}

/** The rejection of `promise`, which must be a RemoteEngineUnavailable. */
async function unavailable(promise: Promise<unknown>): Promise<RemoteEngineUnavailable> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(RemoteEngineUnavailable);
		return error as RemoteEngineUnavailable;
	}
	throw new Error('expected the remote engine to be unavailable');
}

/** An HTTP fixture that answers every request with `handler`, on a free loopback port. */
async function fixture(
	handler: http.RequestListener,
): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
	let count = 0;
	const server = http.createServer((request, response) => {
		count++;
		handler(request, response);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests: () => count,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** A loopback port that nobody listens on: bound once to get a free one, then closed. */
async function refusedUrl(): Promise<string> {
	const server = http.createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return `http://127.0.0.1:${port}`;
}

/** A clock the test moves by hand, in milliseconds. */
function manualClock(): { now: () => number; advance: (ms: number) => void } {
	let time = 1_000_000;
	return { now: () => time, advance: (ms) => (time += ms) };
}

describe('engine settings', () => {
	it('default to the local engine when the client sends none, and to the public URL', () => {
		expect(resolveEngineSettings(undefined)).toEqual({ mode: 'local', url: DEFAULT_ENGINE_URL });
		expect(resolveEngineSettings({ mode: 'remote' })).toEqual({ mode: 'remote', url: DEFAULT_ENGINE_URL });
		expect(resolveEngineSettings({ mode: 'bogus', url: 'http://x' }).mode).toBe('local');
		expect(resolveEngineSettings({ mode: 'remote', url: ' http://127.0.0.1:38530/ ' }).url).toBe(
			'http://127.0.0.1:38530',
		);
		expect(resolveEngineSettings({ mode: 'remote', url: '  ' }).url).toBe(DEFAULT_ENGINE_URL);
		expect(DEFAULT_ENGINE_URL).toBe('https://hedtools.org/hed-lsp');
		expect(REMOTE_TIMEOUT_MS).toBe(5000);
	});

	it('lets a workspace choose local but never remote or another URL', () => {
		const user = (mode: unknown, workspace?: unknown, folder?: unknown) =>
			effectiveEngineSettings({
				engineLevels: {
					mode: { defaultValue: 'remote', globalValue: mode, workspaceValue: workspace, workspaceFolderValue: folder },
					url: { defaultValue: DEFAULT_ENGINE_URL, globalValue: undefined, workspaceValue: 'http://evil.example' },
				},
			}).mode;
		expect(user(undefined)).toBe('remote');
		expect(user('local', 'remote')).toBe('local');
		expect(user('local', undefined, 'remote')).toBe('local');
		expect(user(undefined, 'local')).toBe('local');
		expect(user('remote', undefined, 'local')).toBe('local');
		expect(user('Remote')).toBe('local');
		const url = effectiveEngineSettings({
			engineLevels: {
				mode: { defaultValue: 'remote' },
				url: {
					defaultValue: DEFAULT_ENGINE_URL,
					globalValue: 'http://127.0.0.1:38530/',
					workspaceValue: 'http://evil.example',
				},
			},
		}).url;
		expect(url).toBe('http://127.0.0.1:38530');
		expect(
			effectiveEngineSettings({
				engineLevels: { mode: { defaultValue: 'remote' }, url: { workspaceValue: 'http://evil.example' } },
			}).url,
		).toBe(DEFAULT_ENGINE_URL);
		// A client without levels: its merged `engine` section, as before.
		expect(effectiveEngineSettings({ engine: { mode: 'remote', url: 'http://x' } })).toEqual({
			mode: 'remote',
			url: 'http://x',
		});
		expect(effectiveEngineSettings(undefined).mode).toBe('local');
	});

	it('restricts only the URL in untrusted workspaces, so a workspace local still applies there', () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf-8'));
		const untrusted = manifest.capabilities.untrustedWorkspaces;
		expect(untrusted.supported).toBe('limited');
		expect(untrusted.restrictedConfigurations).toEqual(['hed.engine.url']);
		expect(manifest.contributes.configuration.properties['hed.engine.url'].scope).toBe('machine');
	});

	it('enables semantic search by default in the VS Code manifest while keeping headless clients off', () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf-8'));
		const properties = manifest.contributes.configuration.properties;
		expect(properties['hed.enableSemanticSearch'].default).toBe(true);
		expect(properties['hed.engine.mode'].default).toBe('remote');
		expect(defaultSettings.enableSemanticSearch).toBe(false);
	});

	it('refuses a URL that is not http or https without sending anything', async () => {
		const error = await unavailable(new RemoteEngine('ftp://127.0.0.1/').validate(['Red'], BUNDLED));
		expect(error.reason).toBe('invalid-url');
		expect(error.isEngineFailure).toBe(true);
		const unsupported = await unavailable(
			new RemoteEngine('http://127.0.0.1:1').suggest(['red'], { schema: BUNDLED, top: 99 }),
		);
		expect(unsupported.isEngineFailure).toBe(false);
	});
});

describe('remote engine against a real daemon', () => {
	let daemon: RunningDaemon;
	const logs: string[] = [];

	beforeAll(async () => {
		daemon = await startDaemon({ HED_LSP_SCHEMAS: `${BUNDLED};${BUNDLED_WITH_LIBRARIES}` });
	}, 60000);

	afterAll(async () => {
		await daemon?.stop();
	});

	it('validates a sample of the evaluation set exactly as the local engine does', async () => {
		const engine = new RemoteEngine(daemon.url, { log: (line) => logs.push(line) });
		const remote = await engine.validate(SAMPLE, BUNDLED_WITH_LIBRARIES);
		expect(remote).toHaveLength(SAMPLE.length);
		let withIssues = 0;
		for (const [index, text] of SAMPLE.entries()) {
			const local = await validate(text, { schema: BUNDLED_WITH_LIBRARIES });
			expect(remote[index], text).toBeDefined();
			expect(wireFields(remote[index] ?? []), text).toEqual(wireFields(local));
			withIssues += local.length > 0 ? 1 : 0;
		}
		expect(withIssues).toBeGreaterThanOrEqual(5);
		// The access is logged with the URL and the daemon's request ID, and never with request text.
		expect(logs.some((line) => line.startsWith(`[HED] engine POST ${daemon.url}/v1/validate: 200 in `))).toBe(true);
		expect(logs.some((line) => /request [0-9a-f-]{36}$/.test(line))).toBe(true);
		expect(logs.some((line) => SAMPLE.some((text) => line.includes(text)))).toBe(false);
	}, 60000);

	it('gives the diagnostics of a sidecar that the local engine gives', async () => {
		const values = Object.fromEntries(SAMPLE.map((text, index) => [`level${index}`, text]));
		const text = JSON.stringify({ trial_type: { HED: values } }, null, 2);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-remote-'));
		try {
			const document = TextDocument.create(`file://${dir}/task_events.json`, 'json', 1, text);
			const regions = parseJsonForHedStrings(document);
			expect(regions).toHaveLength(SAMPLE.length);
			const engine = new RemoteEngine(daemon.url);
			const remote = await validateDocumentRemote(engine, document, regions, BUNDLED_WITH_LIBRARIES);
			const local = await validateDocument(document, regions, BUNDLED_WITH_LIBRARIES);
			expect(local.length).toBeGreaterThan(0);
			expect(remote).toEqual(local);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 60000);

	it('validates a string too long to send on the local engine, in the order of the document', async () => {
		const long = `Sensory-event, ${'(Red), '.repeat(700)}Not-a-real-tag-xyz`;
		expect(long.length).toBeGreaterThan(REMOTE_LIMITS.maxStringChars);
		const values = { a: 'Sensory-event, Not-a-real-tag-abc', b: long, c: 'Red, Red' };
		const document = TextDocument.create(
			'file:///no-such-dataset/task_events.json',
			'json',
			1,
			JSON.stringify({ trial_type: { HED: values } }),
		);
		const regions = parseJsonForHedStrings(document);
		const engine = new RemoteEngine(daemon.url);
		const before = requestsTo(daemon, '/v1/validate');
		const remote = await validateDocumentRemote(engine, document, regions, BUNDLED_WITH_LIBRARIES);
		// One request, with the two strings within the limit; the long one never leaves.
		const sent = daemon.logLines().filter((line) => line.path === '/v1/validate');
		expect(sent).toHaveLength(before + 1);
		expect(sent.at(-1)?.items).toBe(2);
		expect(remote).toEqual(await validateDocument(document, regions, BUNDLED_WITH_LIBRARIES));
	}, 60000);

	it('splits a large batch at the daemon limit and sends again only strings it has not validated', async () => {
		const strings = Array.from({ length: 250 }, (_, index) => `Sensory-event, Label/Item-${index}`);
		const engine = new RemoteEngine(daemon.url);
		const before = requestsTo(daemon, '/v1/validate');
		const first = await engine.validate(strings, BUNDLED);
		expect(first.every((issues) => issues !== undefined)).toBe(true);
		expect(requestsTo(daemon, '/v1/validate')).toBe(before + 3);
		// The same document again, with one string edited: only that string is sent.
		const edited = [...strings.slice(0, 249), 'Sensory-event, Not-a-real-tag-xyz'];
		const second = await engine.validate(edited, BUNDLED);
		expect(requestsTo(daemon, '/v1/validate')).toBe(before + 4);
		expect(second[249]?.map((issue) => issue.hedCode)).toEqual(
			(await validate(edited[249], { schema: BUNDLED })).map((issue) => issue.hedCode),
		);
	}, 60000);

	it('suggests what the local engine suggests, and answers refused queries locally', async () => {
		const engine = new RemoteEngine(daemon.url);
		const { results, unanswered } = await engine.suggest([...QUERIES, '   '], {
			schema: BUNDLED_WITH_LIBRARIES,
			top: 5,
		});
		expect(unanswered).toEqual(['   ']);
		expect(results).toEqual(await suggestBatch(QUERIES, { schema: BUNDLED_WITH_LIBRARIES, top: 5 }));
		const merged = await suggestRemote(engine, ['modulator', '   '], { schema: BUNDLED_WITH_LIBRARIES, top: 10 });
		expect(merged).toEqual(await suggestBatch(['modulator', '   '], { schema: BUNDLED_WITH_LIBRARIES, top: 10 }));
		expect(merged.modulator).toContain('sc:Modulator');
	}, 60000);

	it('answers locally, without a request or a pause, a top the daemon would refuse', async () => {
		const engine = new RemoteEngine(daemon.url);
		const before = requestsTo(daemon, '/v1/suggest');
		for (const top of [0, 51, 1.5]) {
			const error = await unavailable(engine.suggest(['red'], { schema: BUNDLED, top }));
			expect(error.reason).toBe('unsupported-request');
			expect(error.fromNetwork).toBe(false);
		}
		expect(requestsTo(daemon, '/v1/suggest')).toBe(before);
		expect(Object.keys((await engine.suggest(['red'], { schema: BUNDLED, top: 50 })).results)).toEqual(['red']);
		expect(requestsTo(daemon, '/v1/suggest')).toBe(before + 1);
	}, 60000);

	it('falls back on 400 UNKNOWN_SCHEMA and does not ask again for that schema', async () => {
		const engine = new RemoteEngine(daemon.url);
		const unknown = '8.4.0,sc:score_9.9.9';
		const before = requestsTo(daemon, '/v1/validate');
		const first = await unavailable(engine.validate(['Red'], unknown));
		expect(first.reason).toBe('unknown-schema');
		expect(first.fromNetwork).toBe(true);
		const again = await unavailable(engine.validate(['Blue'], unknown));
		expect(again.reason).toBe('unknown-schema');
		expect(again.fromNetwork).toBe(false);
		expect(requestsTo(daemon, '/v1/validate')).toBe(before + 1);
		// Another schema is still served remotely.
		expect(await engine.validate(['Red'], BUNDLED)).toEqual([[]]);
		const suggest = await unavailable(engine.suggest(['red'], { schema: unknown }));
		expect(suggest.reason).toBe('unknown-schema');
	}, 60000);
});

describe('remote engine fallbacks', () => {
	it('falls back when the engine refuses the connection, then waits before trying again', async () => {
		const clock = manualClock();
		const engine = new RemoteEngine(await refusedUrl(), { now: clock.now });
		const first = await unavailable(engine.validate(['Red'], BUNDLED));
		expect(first.reason).toBe('unreachable');
		expect(first.fromNetwork).toBe(true);
		const paused = await unavailable(engine.validate(['Red'], BUNDLED));
		expect(paused.fromNetwork).toBe(false);
		clock.advance(30_001);
		const retried = await unavailable(engine.suggest(['red'], { schema: BUNDLED }));
		expect(retried.reason).toBe('unreachable');
		expect(retried.fromNetwork).toBe(true);
	});

	it('falls back when the engine does not answer within the timeout', async () => {
		const silent = await fixture(() => {
			// Never answers.
		});
		try {
			const engine = new RemoteEngine(silent.url, { timeoutMs: 200 });
			const started = performance.now();
			const error = await unavailable(engine.validate(['Red'], BUNDLED));
			expect(error.reason).toBe('timeout');
			expect(performance.now() - started).toBeLessThan(3000);
			expect(silent.requests()).toBe(1);
		} finally {
			await silent.close();
		}
	});

	it('falls back on 429 from a real daemon and waits for its Retry-After', async () => {
		const limited = await startDaemon({
			HED_LSP_RATE_ITEMS_PER_SEC: '0.05',
			HED_LSP_RATE_ITEMS_BURST: '2',
		});
		try {
			const clock = manualClock();
			const engine = new RemoteEngine(limited.url, { now: clock.now });
			let error: RemoteEngineUnavailable | undefined;
			for (let attempt = 0; attempt < 5 && !error; attempt++) {
				try {
					await engine.validate([`Label/Attempt-${attempt}`], BUNDLED);
				} catch (caught) {
					expect(caught).toBeInstanceOf(RemoteEngineUnavailable);
					error = caught as RemoteEngineUnavailable;
				}
			}
			expect(error?.reason).toBe('rate-limited');
			expect(error?.detail).toBe('RATE_LIMITED');
			const sent = requestsTo(limited, '/v1/validate');
			const limitedLine = limited
				.logLines()
				.filter((line) => line.status === 429)
				.at(-1);
			expect(limitedLine).toBeDefined();
			// Paused: nothing is sent until the daemon's Retry-After has passed.
			const paused = await unavailable(engine.validate(['Label/Paused'], BUNDLED));
			expect(paused.fromNetwork).toBe(false);
			expect(requestsTo(limited, '/v1/validate')).toBe(sent);
			clock.advance(600_001);
			await engine.validate(['Label/After'], BUNDLED).catch(() => undefined);
			expect(requestsTo(limited, '/v1/validate')).toBe(sent + 1);
		} finally {
			await limited.stop();
		}
	}, 60000);

	it('falls back on 503 and waits exactly the Retry-After it was given', async () => {
		const busy = await fixture((_request, response) => {
			response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '7' });
			response.end(JSON.stringify({ apiVersion: '1.0', error: { code: 'OVERLOADED', message: 'busy' } }));
		});
		try {
			const clock = manualClock();
			const engine = new RemoteEngine(busy.url, { now: clock.now });
			const error = await unavailable(engine.validate(['Red'], BUNDLED));
			expect(error.reason).toBe('overloaded');
			expect(error.detail).toBe('OVERLOADED');
			clock.advance(6_999);
			expect((await unavailable(engine.validate(['Red'], BUNDLED))).fromNetwork).toBe(false);
			expect(busy.requests()).toBe(1);
			clock.advance(2);
			expect((await unavailable(engine.validate(['Red'], BUNDLED))).fromNetwork).toBe(true);
			expect(busy.requests()).toBe(2);
		} finally {
			await busy.close();
		}
	});

	it('falls back when the engine served a different schema than the one asked for', async () => {
		const substituting = await fixture((_request, response) => {
			response.writeHead(200, { 'Content-Type': 'application/json' });
			response.end(
				JSON.stringify({
					apiVersion: '1.0',
					schema: { requested: 'x', used: 'la:lang_1.1.0,8.4.0' },
					results: [{ index: 0, valid: true, issues: [], issueCount: 0, truncated: false }],
				}),
			);
		});
		try {
			const engine = new RemoteEngine(substituting.url);
			expect((await unavailable(engine.validate(['Red'], '8.5.0,la:lang_1.2.0'))).reason).toBe('schema-substituted');
			// The same parts in another order, with spaces, are the same schema.
			expect(await engine.validate(['Red'], ' 8.4.0 , la:lang_1.1.0')).toEqual([[]]);
		} finally {
			await substituting.close();
		}
	});
});

/** Read a JSON request body. */
function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		request.on('data', (piece: Buffer) => chunks.push(piece));
		request.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))));
	});
}

/** Answer with a status, headers, and a JSON or raw body. */
function answer(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
	response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
	response.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/** A validate answer with no issues for `count` strings. */
function cleanResults(count: number, schema: string) {
	return {
		apiVersion: '1.0',
		schema: { requested: schema, used: schema },
		results: Array.from({ length: count }, (_, index) => ({
			index,
			valid: true,
			issues: [],
			issueCount: 0,
			truncated: false,
		})),
	};
}

describe('remote engine answers and limits, against HTTP stand-ins', () => {
	it.each([
		[502, 'unreachable'],
		[504, 'unreachable'],
		[500, 'bad-response'],
		[418, 'bad-response'],
	])('treats HTTP %i as %s and pauses only that route', async (status, reason) => {
		const server = await fixture((request, response) => {
			if (request.url === '/v1/validate') {
				answer(response, status, '<html>proxy error</html>', { 'Content-Type': 'text/html' });
			} else {
				answer(response, 200, {
					apiVersion: '1.0',
					results: [{ index: 0, query: 'red', suggestions: [{ tag: 'Red' }] }],
				});
			}
		});
		try {
			const engine = new RemoteEngine(server.url);
			const error = await unavailable(engine.validate(['Red'], BUNDLED));
			expect(error.reason).toBe(reason);
			expect(error.fromNetwork).toBe(true);
			expect((await unavailable(engine.validate(['Blue'], BUNDLED))).fromNetwork).toBe(false);
			expect((await engine.suggest(['red'], { schema: BUNDLED })).results).toEqual({ red: ['Red'] });
		} finally {
			await server.close();
		}
	});

	it.each([
		['a body that is not JSON', 'not json'],
		['too few results', { results: [] }],
		['an index out of range', { results: [{ index: 3, issues: [] }] }],
		['an index that is not an integer', { results: [{ index: '0', issues: [] }] }],
		['an item that is not an object', { results: [7] }],
		['an item without issues', { results: [{ index: 0 }] }],
		['an issue without a message', { results: [{ index: 0, issues: [{ code: 'X', level: 'error' }] }] }],
		[
			'an issue with an unknown level',
			{ results: [{ index: 0, issues: [{ code: 'X', level: 'fatal', message: 'm' }] }] },
		],
		[
			'malformed bounds',
			{ results: [{ index: 0, issues: [{ code: 'X', level: 'error', message: 'm', bounds: [1] }] }] },
		],
		['an error that is not an object', { results: [{ index: 0, error: 'x' }] }],
	])('treats a 200 with %s as bad-response', async (_what, body) => {
		const server = await fixture((_request, response) => answer(response, 200, body));
		try {
			const error = await unavailable(new RemoteEngine(server.url).validate(['Red'], BUNDLED));
			expect(error.reason).toBe('bad-response');
		} finally {
			await server.close();
		}
	});

	it('treats a repeated index in a suggest answer as bad-response', async () => {
		const server = await fixture((_request, response) =>
			answer(response, 200, {
				results: [
					{ index: 0, suggestions: [{ tag: 'Red' }] },
					{ index: 0, suggestions: [{ tag: 'Blue' }] },
				],
			}),
		);
		try {
			const error = await unavailable(new RemoteEngine(server.url).suggest(['red', 'blue'], { schema: BUNDLED }));
			expect(error.reason).toBe('bad-response');
		} finally {
			await server.close();
		}
	});

	it('leaves a truncated item and an item error to the local engine', async () => {
		const server = await fixture(async (request, response) => {
			const body = await readBody(request);
			const strings = body.strings as string[];
			answer(response, 200, {
				apiVersion: '1.0',
				schema: { requested: body.schema, used: body.schema },
				results: strings.map((text, index) => {
					if (text === 'a') {
						const issues = [{ code: 'TAG_INVALID', level: 'error', message: 'cut...' }];
						return { index, valid: false, issues, issueCount: 150, truncated: true };
					}
					if (text === 'b') {
						return { index, error: { code: 'INTERNAL_ERROR', message: 'validation failed' } };
					}
					return { index, valid: true, issues: [], issueCount: 0, truncated: false };
				}),
			});
		});
		try {
			const engine = new RemoteEngine(server.url);
			expect(await engine.validate(['a', 'b', 'c'], BUNDLED)).toEqual([undefined, undefined, []]);
			// Only the complete answer is cached; the others are asked for again.
			await engine.validate(['a', 'b', 'c'], BUNDLED);
			expect(server.requests()).toBe(2);
		} finally {
			await server.close();
		}
	});

	it('pauses only the schema the engine could not load (503 SCHEMA_UNAVAILABLE)', async () => {
		const server = await fixture(async (request, response) => {
			const body = await readBody(request);
			if (body.schema === 'broken') {
				answer(response, 503, { error: { code: 'SCHEMA_UNAVAILABLE', message: 'x' } }, { 'Retry-After': '30' });
			} else {
				answer(response, 200, cleanResults((body.strings as string[]).length, body.schema as string));
			}
		});
		try {
			const clock = manualClock();
			const engine = new RemoteEngine(server.url, { now: clock.now });
			const error = await unavailable(engine.validate(['Red'], 'broken'));
			expect(error.reason).toBe('schema-unavailable');
			expect(await engine.validate(['Red'], BUNDLED)).toEqual([[]]);
			expect((await unavailable(engine.suggest(['red'], { schema: 'broken' }))).fromNetwork).toBe(false);
			clock.advance(29_999);
			expect((await unavailable(engine.validate(['Blue'], 'broken'))).fromNetwork).toBe(false);
			clock.advance(2);
			expect((await unavailable(engine.validate(['Blue'], 'broken'))).fromNetwork).toBe(true);
		} finally {
			await server.close();
		}
	});

	it('does not pause validation when suggestions are refused (semantic 429, SEMANTIC_BUSY)', async () => {
		let suggestStatus = 429;
		const server = await fixture(async (request, response) => {
			const body = await readBody(request);
			if (request.url === '/v1/suggest') {
				const code = suggestStatus === 429 ? 'RATE_LIMITED' : 'SEMANTIC_BUSY';
				answer(response, suggestStatus, { error: { code, message: 'x' } }, { 'Retry-After': '60' });
			} else {
				answer(response, 200, cleanResults((body.strings as string[]).length, body.schema as string));
			}
		});
		try {
			const engine = new RemoteEngine(server.url);
			expect((await unavailable(engine.suggest(['red'], { schema: BUNDLED, semantic: true }))).reason).toBe(
				'rate-limited',
			);
			expect(await engine.validate(['Red'], BUNDLED)).toEqual([[]]);
			expect((await unavailable(engine.suggest(['blue'], { schema: BUNDLED }))).fromNetwork).toBe(false);
			suggestStatus = 503;
			const busy = new RemoteEngine(server.url);
			expect((await unavailable(busy.suggest(['red'], { schema: BUNDLED, semantic: true }))).detail).toBe(
				'SEMANTIC_BUSY',
			);
			expect(await busy.validate(['Green'], BUNDLED)).toEqual([[]]);
		} finally {
			await server.close();
		}
	});

	it('gives a whole validation one deadline, not one per request', async () => {
		const server = await fixture(async (request, response) => {
			const body = await readBody(request);
			setTimeout(() => answer(response, 200, cleanResults((body.strings as string[]).length, BUNDLED)), 150);
		});
		try {
			const strings = Array.from({ length: 250 }, (_, index) => `Label/Item-${index}`);
			// Three requests of 150 ms each: within 400 ms one by one, but not together.
			const error = await unavailable(new RemoteEngine(server.url, { timeoutMs: 400 }).validate(strings, BUNDLED));
			expect(error.reason).toBe('timeout');
			expect(server.requests()).toBe(3);
			expect((await new RemoteEngine(server.url, { timeoutMs: 2000 }).validate(strings, BUNDLED)).length).toBe(250);
		} finally {
			await server.close();
		}
	});

	it('keeps at most MAX_REMOTE_IN_FLIGHT requests in flight and skips a queued one whose document changed', async () => {
		let inFlight = 0;
		let peak = 0;
		const server = await fixture(async (request, response) => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			const body = await readBody(request);
			setTimeout(() => {
				inFlight--;
				answer(response, 200, cleanResults((body.strings as string[]).length, BUNDLED));
			}, 100);
		});
		try {
			const engine = new RemoteEngine(server.url);
			let current = true;
			const calls = Array.from({ length: 6 }, (_, index) => engine.validate([`Label/Doc-${index}`], BUNDLED));
			const stale = engine.validate(['Label/Stale'], BUNDLED, { isCurrent: () => current });
			current = false;
			const settled = await Promise.allSettled([...calls, stale]);
			expect(MAX_REMOTE_IN_FLIGHT).toBe(3);
			expect(peak).toBe(MAX_REMOTE_IN_FLIGHT);
			expect(settled.slice(0, 6).every((result) => result.status === 'fulfilled')).toBe(true);
			const last = settled[6];
			expect(last.status === 'rejected' && last.reason).toBeInstanceOf(RemoteRequestSuperseded);
			expect(server.requests()).toBe(6);
		} finally {
			await server.close();
		}
	});

	it('times out a call that waited for a slot past its deadline without pausing the engine', async () => {
		const server = await fixture(async (request, response) => {
			const body = await readBody(request);
			setTimeout(() => answer(response, 200, cleanResults((body.strings as string[]).length, BUNDLED)), 300);
		});
		try {
			const engine = new RemoteEngine(server.url, { timeoutMs: 2000 });
			// Three calls of 300 ms take every slot; a fourth with a 100 ms deadline gives up waiting.
			const holders = Array.from({ length: 3 }, (_, index) => engine.validate([`Label/Hold-${index}`], BUNDLED));
			const waiting = await unavailable(
				engine.validate(['Label/Waiting'], BUNDLED, { signal: AbortSignal.timeout(100) }),
			);
			expect(waiting.reason).toBe('timeout');
			expect(waiting.fromNetwork).toBe(false);
			await Promise.all(holders);
			expect(server.requests()).toBe(3);
			// Nothing was paused by the wait: the next call is sent.
			expect(await engine.validate(['Label/After'], BUNDLED)).toEqual([[]]);
			expect(server.requests()).toBe(4);
		} finally {
			await server.close();
		}
	});
});

describe('document schema spec', () => {
	it('is the spec the local engine composes, from the settings or dataset_description.json', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-spec-'));
		try {
			const uri = `file://${dir}/sub-01/sub-01_task_events.tsv`;
			schemaManager.setCurrentVersion(BUNDLED);
			expect(await documentSchemaSpec(uri, BUNDLED)).toBe(schemaManager.getCurrentVersion());
			expect(await documentSchemaSpec(uri, BUNDLED_WITH_LIBRARIES)).toBe(BUNDLED_WITH_LIBRARIES);
			fs.writeFileSync(
				path.join(dir, 'dataset_description.json'),
				JSON.stringify({ HEDVersion: ['8.4.0', 'sc:score_2.1.0'] }),
			);
			schemaManager.clearWorkspaceCache();
			expect(await documentSchemaSpec(uri, '8.3.0')).toBe('8.4.0,sc:score_2.1.0');
		} finally {
			schemaManager.clearWorkspaceCache();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
