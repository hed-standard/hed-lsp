/**
 * End to end in remote mode: the compiled language server as a child process over JSON-RPC on
 * stdio, as an editor runs it, and the compiled daemon (`out/daemon/main.js`) as a second child
 * process, as a user runs their own engine. Both use the bundled schemas, so the tests run offline.
 * Each language server runs with its own empty HOME, so the embedding model cache is whatever a test
 * puts there and a model cached on the machine is never loaded.
 *
 * Where a test needs the engine to be slow or to enforce its in-flight limit observably, a small HTTP
 * stand-in sits in front of the real daemon: it delays answers, or answers 503 OVERLOADED past four
 * requests in flight as the daemon does, and forwards everything else unchanged. Needs `bun run
 * compile` first, which `bun run test` does. No mocks.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-languageserver/node';
import { DTYPE, MODEL_ID } from '../engine/embeddingConfig.js';
import { defaultSettings } from '../types.js';
import { BUNDLED, BUNDLED_WITH_LIBRARIES, type DaemonProcess, spawnDaemon } from './daemonHarness.js';

const serverEntry = path.join(__dirname, '..', '..', 'out', 'server.js');
const fixtures = path.join(__dirname, 'fixtures');
const DOCUMENTS = [
	{ uri: 'file:///no-such-dataset/sample_events.json', languageId: 'json', file: 'sample_events.json' },
	{ uri: 'file:///no-such-dataset/sample_events.tsv', languageId: 'plaintext', file: 'sample_events.tsv' },
];

interface PublishedDiagnostics {
	uri: string;
	diagnostics: { code?: unknown; message: string; range: unknown }[];
}

interface Session {
	child: ChildProcess;
	connection: ReturnType<typeof createMessageConnection>;
	home: string;
	logs: string[];
	/** The LSP message type of each log line, in the same order: 1 error, 2 warning, 3 info, 4 log. */
	logTypes: number[];
	published: PublishedDiagnostics[];
	fallbacks: { url: string; reason: string; message: string }[];
	recoveries: { url: string }[];
	progress: { status: string }[];
}

/**
 * Start the language server with an empty HOME. With `configuration`, the session answers
 * `workspace/configuration` for the `hed` section with it, as VS Code does; the session must then
 * initialize with the configuration capability.
 */
function startServer(
	options: { home?: string; nodeArgs?: string[]; configuration?: () => Record<string, unknown> } = {},
): Session {
	if (!fs.existsSync(serverEntry)) {
		throw new Error(`${serverEntry} is missing; run "bun run compile" first`);
	}
	const home = options.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-home-'));
	const child = spawn(process.execPath, [...(options.nodeArgs ?? []), serverEntry, '--stdio'], {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home },
	});
	const connection = createMessageConnection(
		new StreamMessageReader(child.stdout!),
		new StreamMessageWriter(child.stdin!),
	);
	const session: Session = {
		child,
		connection,
		home,
		logs: [],
		logTypes: [],
		published: [],
		fallbacks: [],
		recoveries: [],
		progress: [],
	};
	connection.onNotification('window/logMessage', (params: { type: number; message: string }) => {
		session.logs.push(params.message);
		session.logTypes.push(params.type);
	});
	connection.onNotification('textDocument/publishDiagnostics', (params: PublishedDiagnostics) => {
		session.published.push(params);
	});
	connection.onNotification('hed/engineFallback', (params: Session['fallbacks'][number]) => {
		session.fallbacks.push(params);
	});
	connection.onNotification('hed/engineRecovered', (params: { url: string }) => {
		session.recoveries.push(params);
	});
	connection.onNotification('hed/modelProgress', (params: { status: string }) => {
		session.progress.push(params);
	});
	const configuration = options.configuration;
	if (configuration) {
		connection.onRequest('workspace/configuration', (params: { items: { section?: string }[] }) =>
			params.items.map((item) => (item.section === 'hed' ? configuration() : null)),
		);
		connection.onRequest('client/registerCapability', () => null);
	}
	connection.listen();
	return session;
}

async function initialize(session: Session, withConfiguration = false): Promise<void> {
	await session.connection.sendRequest('initialize', {
		processId: null,
		rootUri: null,
		capabilities: withConfiguration ? { workspace: { configuration: true } } : {},
	});
	session.connection.sendNotification('initialized', {});
}

/** Wait until every document in `uris` has been published after index `from`; return the latest for each. */
async function diagnosticsAfter(
	session: Session,
	from: number,
	uris: string[] = DOCUMENTS.map((document) => document.uri),
): Promise<Record<string, PublishedDiagnostics['diagnostics']>> {
	const deadline = Date.now() + 60000;
	for (;;) {
		const latest: Record<string, PublishedDiagnostics['diagnostics']> = {};
		for (const entry of session.published.slice(from)) {
			latest[entry.uri] = entry.diagnostics;
		}
		if (uris.every((uri) => latest[uri] !== undefined)) {
			return latest;
		}
		if (Date.now() > deadline) {
			throw new Error('no diagnostics within 60s');
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function openDocument(session: Session, uri: string, languageId: string, text: string): void {
	session.connection.sendNotification('textDocument/didOpen', {
		textDocument: { uri, languageId, version: 1, text },
	});
}

function fixtureText(file: string): string {
	return fs.readFileSync(path.join(fixtures, file), 'utf-8');
}

/** Push settings and wait for the revalidation of the documents in `uris`. */
async function configure(
	session: Session,
	engine: Record<string, string> | undefined,
	extra: Record<string, unknown> = {},
	uris?: string[],
): Promise<Record<string, PublishedDiagnostics['diagnostics']>> {
	const from = session.published.length;
	session.connection.sendNotification('workspace/didChangeConfiguration', {
		settings: { hed: { ...defaultSettings, schemaVersion: BUNDLED_WITH_LIBRARIES, debounceMs: 10, engine, ...extra } },
	});
	return diagnosticsAfter(session, from, uris);
}

/** Stop the server, whatever state it is in, and remove its HOME. */
async function stopServer(session: Session): Promise<void> {
	try {
		const exited = new Promise<void>((resolve) => session.child.once('exit', () => resolve()));
		await Promise.race([
			session.connection.sendRequest('shutdown'),
			new Promise((resolve) => setTimeout(resolve, 5000)),
		]);
		session.connection.sendNotification('exit');
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10000))]);
	} finally {
		session.connection.dispose();
		session.child.kill();
		fs.rmSync(session.home, { recursive: true, force: true });
	}
}

/** A loopback URL that nobody listens on. */
async function refusedUrl(): Promise<string> {
	const server = http.createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return `http://127.0.0.1:${port}`;
}

interface Proxy {
	url: string;
	peak: () => number;
	requests: () => number;
	close: () => Promise<void>;
}

/**
 * A stand-in in front of the real daemon: request n (from 0) waits `delayMs(n)`, a request beyond
 * four in flight, or any request n for which `failing(n)` is true, gets 503 OVERLOADED with `Retry-After:
 * 1`, as the daemon answers one client, and everything else is forwarded to the daemon unchanged.
 */
async function startProxy(
	target: string,
	delayMs: (n: number) => number,
	failing: (n: number) => boolean = () => false,
): Promise<Proxy> {
	let inFlight = 0;
	let peak = 0;
	let count = 0;
	const server = http.createServer((request, response) => {
		const n = count++;
		inFlight++;
		peak = Math.max(peak, inFlight);
		const done = () => {
			inFlight--;
		};
		const chunks: Buffer[] = [];
		request.on('data', (piece: Buffer) => chunks.push(piece));
		request.on('end', () => {
			if (inFlight > 4 || failing(n)) {
				response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
				response.end(JSON.stringify({ apiVersion: '1.0', error: { code: 'OVERLOADED', message: 'busy' } }));
				done();
				return;
			}
			setTimeout(() => {
				const body = Buffer.concat(chunks);
				const forward = http.request(
					`${target}${request.url}`,
					{ method: request.method, headers: { 'content-type': 'application/json', 'content-length': body.length } },
					(answer) => {
						response.writeHead(answer.statusCode ?? 500, answer.headers);
						answer.pipe(response);
						answer.on('end', done);
					},
				);
				forward.on('error', () => {
					response.destroy();
					done();
				});
				forward.end(body);
			}, delayMs(n));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		peak: () => peak,
		requests: () => count,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

describe('language server in remote mode, against the compiled daemon', () => {
	let daemon: DaemonProcess | undefined;
	let daemonUrl: string;

	beforeAll(async () => {
		daemon = spawnDaemon({ HED_LSP_SCHEMAS: `${BUNDLED};${BUNDLED_WITH_LIBRARIES}` });
		daemonUrl = `http://127.0.0.1:${await daemon.port()}`;
	}, 60000);

	afterAll(async () => {
		if (daemon && daemon.child.exitCode === null && daemon.child.signalCode === null) {
			try {
				daemon.child.kill('SIGTERM');
				await daemon.exited();
			} finally {
				daemon.child.kill('SIGKILL');
			}
		}
	}, 30000);

	it('gives the diagnostics of local mode, from the daemon, and falls back once when it is unreachable', async () => {
		const session = startServer();
		try {
			await initialize(session);
			// Local mode first: the reference, computed without any network.
			const fromLocal = session.published.length;
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: { hed: { ...defaultSettings, schemaVersion: BUNDLED_WITH_LIBRARIES, debounceMs: 10 } },
			});
			for (const document of DOCUMENTS) {
				openDocument(session, document.uri, document.languageId, fixtureText(document.file));
			}
			const local = await diagnosticsAfter(session, fromLocal);
			for (const document of DOCUMENTS) {
				expect(local[document.uri].some((d) => d.code === 'TAG_INVALID')).toBe(true);
			}
			expect(session.logs.some((line) => line.startsWith('[HED] engine'))).toBe(false);

			// Remote mode: the same diagnostics, and the access is in the server's log.
			const remote = await configure(session, { mode: 'remote', url: daemonUrl });
			expect(remote).toEqual(local);
			const accesses = session.logs.filter((line) =>
				line.startsWith(`[HED] engine POST ${daemonUrl}/v1/validate: 200`),
			);
			expect(accesses.length).toBeGreaterThanOrEqual(1);
			expect(session.fallbacks).toEqual([]);

			// hed/suggest goes to the daemon as well, and answers like the local engine.
			const suggestions = (await session.connection.sendRequest('hed/suggest', {
				queries: ['modulator'],
				top: 10,
			})) as Record<string, string[]>;
			expect(suggestions.modulator).toContain('sc:Modulator');
			expect(session.logs.some((line) => line.startsWith(`[HED] engine POST ${daemonUrl}/v1/suggest: 200`))).toBe(true);

			// A top the engine would refuse is answered locally, and the user is not told anything.
			const wide = (await session.connection.sendRequest('hed/suggest', { queries: ['red'], top: 100 })) as Record<
				string,
				string[]
			>;
			expect(wide.red.length).toBeGreaterThan(0);
			expect(session.fallbacks).toEqual([]);

			// The engine unreachable: the local engine answers, and the client is told once.
			const refused = await refusedUrl();
			const fallback = await configure(session, { mode: 'remote', url: refused });
			expect(fallback).toEqual(local);
			expect(session.fallbacks).toHaveLength(1);
			expect(session.fallbacks[0]).toMatchObject({ url: refused, reason: 'unreachable' });
			expect(
				session.logs.some((line) => line.includes(`[HED] engine ${refused}:`) && line.includes('local engine')),
			).toBe(true);

			// A second failing validation in the same outage, after an edit, sends no second notification.
			const fromEdit = session.published.length;
			session.connection.sendNotification('textDocument/didChange', {
				textDocument: { uri: DOCUMENTS[0].uri, version: 2 },
				contentChanges: [{ text: fixtureText(DOCUMENTS[0].file) }],
			});
			await diagnosticsAfter(session, fromEdit, [DOCUMENTS[0].uri]);
			expect(session.fallbacks).toHaveLength(1);

			// Semantic suggestions asked of an unreachable engine are answered locally with keywords;
			// the model is never loaded in remote mode.
			const semantic = (await session.connection.sendRequest('hed/suggest', {
				queries: ['button press'],
				top: 5,
				semantic: true,
			})) as Record<string, string[]>;
			expect(semantic['button press'].length).toBeGreaterThan(0);
			expect(session.logs.some((line) => line.includes('[HED Embeddings] Loading'))).toBe(false);

			expect(session.recoveries).toEqual([]);

			// Back to the daemon: a change of the engine in effect ends the outage of the earlier engine
			// on both sides (the extension drops its fallback state on the same change), so no recovery
			// notification is owed.
			expect(await configure(session, { mode: 'remote', url: daemonUrl })).toEqual(local);
			expect(session.fallbacks).toHaveLength(1);
			expect(session.recoveries).toEqual([]);
			expect(await session.connection.sendRequest('hed/engineMode')).toEqual({ mode: 'remote', url: daemonUrl });

			// A new engine that is down is a new outage, with its own notice, and so is the next one.
			expect(await configure(session, { mode: 'remote', url: refused })).toEqual(local);
			expect(session.fallbacks).toHaveLength(2);
			const refusedToo = await refusedUrl();
			expect(await configure(session, { mode: 'remote', url: refusedToo })).toEqual(local);
			expect(session.fallbacks).toHaveLength(3);
			expect(session.fallbacks[2]).toMatchObject({ url: refusedToo, reason: 'unreachable' });
			// The same settings again change nothing, so the outage goes on without a new notice.
			expect(await configure(session, { mode: 'remote', url: refusedToo })).toEqual(local);
			expect(session.fallbacks).toHaveLength(3);
			expect(session.recoveries).toEqual([]);
		} finally {
			await stopServer(session);
		}
	}, 120000);

	it('in remote mode, uses a fully cached model for completion and never downloads one', async () => {
		// The model's cache directory exists but lacks its files, as after an interrupted download.
		const partialHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-home-'));
		fs.mkdirSync(path.join(partialHome, '.cache', 'huggingface', 'hub', ...MODEL_ID.split('/'), 'onnx'), {
			recursive: true,
		});
		const notCached = startServer({ home: partialHome });
		try {
			await initialize(notCached);
			await configure(notCached, { mode: 'remote', url: daemonUrl }, { enableSemanticSearch: true }, []);
			const expected =
				'[HED] Semantic search enabled, engine remote: the model is not fully cached, so completion uses keywords, and nothing is downloaded';
			const deadline = Date.now() + 10000;
			while (!notCached.logs.includes(expected) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(notCached.logs).toContain(expected);
			expect(notCached.logs.some((line) => line.includes('[HED Embeddings] Loading'))).toBe(false);
			expect(notCached.progress).toEqual([]);
		} finally {
			await stopServer(notCached);
		}

		// Every file of the model is in the cache: the server loads it from the cache with downloads
		// off. The files hold no real model here, so the load fails without touching the network.
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-home-'));
		const modelDir = path.join(home, '.cache', 'huggingface', 'hub', ...MODEL_ID.split('/'));
		fs.mkdirSync(path.join(modelDir, 'onnx'), { recursive: true });
		for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', `onnx/model_${DTYPE}.onnx`]) {
			fs.writeFileSync(path.join(modelDir, file), '{}');
		}
		const cached = startServer({ home });
		try {
			await initialize(cached);
			await configure(cached, { mode: 'remote', url: daemonUrl }, { enableSemanticSearch: true }, []);
			const deadline = Date.now() + 30000;
			while (!cached.logs.some((line) => line.startsWith('[HED] Cached model'))) {
				if (Date.now() > deadline) {
					throw new Error(`the cached model was not tried:\n${cached.logs.join('\n')}`);
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(cached.logs).toContain(
				'[HED] Semantic search enabled, engine remote: completion uses the cached model, and nothing is downloaded',
			);
			// The same settings again: the state line is not repeated, but the new load the pull starts
			// is logged, because each load that runs is.
			await configure(cached, { mode: 'remote', url: daemonUrl }, { enableSemanticSearch: true }, []);
			const retried = Date.now() + 30000;
			while (cached.logs.filter((line) => line === '[HED] Cached model could not be loaded').length < 2) {
				if (Date.now() > retried) {
					throw new Error(`the retried load was not logged:\n${cached.logs.join('\n')}`);
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(
				cached.logs.filter((line) => line.startsWith('[HED] Semantic search enabled, engine remote:')),
			).toHaveLength(1);
			expect(cached.logs.some((line) => line.includes('[HED Embeddings] Loading Qwen3-Embedding model'))).toBe(true);
			expect(cached.progress.some((progress) => progress.status === 'downloading')).toBe(false);
		} finally {
			await stopServer(cached);
		}
	}, 120000);

	it('in local mode with localSemanticDownloadAllowed false, never downloads an uncached model', async () => {
		const session = startServer();
		try {
			await initialize(session);
			await configure(
				session,
				{ mode: 'local', url: daemonUrl },
				{ enableSemanticSearch: true, localSemanticDownloadAllowed: false },
				[],
			);
			const expected =
				'[HED] Semantic search enabled, engine local: the model is not fully cached, so completion uses keywords, and nothing is downloaded';
			const deadline = Date.now() + 10000;
			while (!session.logs.includes(expected) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(session.logs).toContain(expected);
			expect(session.logs.some((line) => line.includes('[HED Embeddings] Loading'))).toBe(false);
			expect(session.logs.some((line) => line.includes('starting model download'))).toBe(false);
			expect(session.progress).toEqual([]);
		} finally {
			await stopServer(session);
		}
	}, 120000);

	it('logs the semantic search state once until it changes, and a schema load as information', async () => {
		const session = startServer();
		try {
			await initialize(session);
			const disabledRemote = '[HED] Semantic search disabled, engine remote';
			for (let pull = 0; pull < 4; pull++) {
				await configure(session, { mode: 'remote', url: daemonUrl }, {}, []);
			}
			await configure(session, undefined, {}, []);
			await configure(session, undefined, {}, []);
			// The defaults at startup, then each change of the state.
			const disabledLocal = '[HED] Semantic search disabled, engine local';
			const states = () => session.logs.filter((line) => line.startsWith('[HED] Semantic search '));
			const deadline = Date.now() + 10000;
			while (states().length < 3 && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(states()).toEqual([disabledLocal, disabledRemote, disabledLocal]);

			// A local validation loads its schema; the line is information, not an error.
			const from = session.published.length;
			openDocument(session, DOCUMENTS[0].uri, DOCUMENTS[0].languageId, fixtureText(DOCUMENTS[0].file));
			await diagnosticsAfter(session, from, [DOCUMENTS[0].uri]);
			const load = session.logs.findIndex((line) => line.startsWith('[HED] Loading schema: '));
			expect(load).toBeGreaterThanOrEqual(0);
			expect(session.logTypes[load]).not.toBe(1);
		} finally {
			await stopServer(session);
		}
	}, 120000);

	it('sends the recovery only when the engine itself answers, never for results from the cache', async () => {
		let failing = false;
		let failAt = -1;
		const proxy = await startProxy(
			daemonUrl,
			() => 0,
			(n) => failing || n === failAt,
		);
		const session = startServer();
		try {
			await initialize(session);
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						debounceMs: 10,
						engine: { mode: 'remote', url: proxy.url },
					},
				},
			});
			const uri = 'file:///no-such-dataset/recovery_events.json';
			const cached = JSON.stringify({ trial_type: { HED: { a: 'Sensory-event, Red' } } });
			let version = 1;
			const edit = async (text: string) => {
				const from = session.published.length;
				version++;
				session.connection.sendNotification('textDocument/didChange', {
					textDocument: { uri, version },
					contentChanges: [{ text }],
				});
				await diagnosticsAfter(session, from, [uri]);
			};
			const from = session.published.length;
			openDocument(session, uri, 'json', cached);
			await diagnosticsAfter(session, from, [uri]);
			expect(proxy.requests()).toBe(1);

			// The engine fails for a new string: the one fallback notice.
			failing = true;
			await edit(JSON.stringify({ trial_type: { HED: { a: 'Sensory-event, Blue' } } }));
			expect(session.fallbacks).toHaveLength(1);

			// Back to strings the engine already answered: they come from the cache, which is no recovery.
			await edit(cached);
			expect(proxy.requests()).toBe(2);
			expect(session.recoveries).toEqual([]);

			// The engine answers a new string: now the recovery is sent.
			failing = false;
			await new Promise((resolve) => setTimeout(resolve, 1100));
			await edit(JSON.stringify({ trial_type: { HED: { a: 'Sensory-event, Green' } } }));
			expect(proxy.requests()).toBe(3);
			expect(session.recoveries).toEqual([{ url: proxy.url }]);

			// The recovery ended that outage: the next failure is a new one, with its own notice.
			failing = true;
			await edit(JSON.stringify({ trial_type: { HED: { a: 'Sensory-event, Yellow' } } }));
			expect(session.fallbacks).toHaveLength(2);

			// A call whose first request is answered and whose second fails falls back as a whole, and
			// is no recovery.
			failing = false;
			await new Promise((resolve) => setTimeout(resolve, 1100));
			failAt = proxy.requests() + 1;
			const many = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`k${index}`, `Label/Chunk-${index}`]));
			await edit(JSON.stringify({ trial_type: { HED: many } }));
			expect(proxy.requests()).toBe(failAt + 1);
			expect(session.recoveries).toHaveLength(1);
			expect(session.fallbacks).toHaveLength(2);

			// A whole call answered by the engine: the second recovery.
			failAt = -1;
			await new Promise((resolve) => setTimeout(resolve, 1100));
			await edit(JSON.stringify({ trial_type: { HED: { a: 'Sensory-event, Purple' } } }));
			expect(session.recoveries).toHaveLength(2);
		} finally {
			await stopServer(session);
			await proxy.close();
		}
	}, 120000);

	it('lets a workspace choose local but not remote (engineLevels from the extension)', async () => {
		let levels: Record<string, unknown> = {
			// The user chose local; a workspace setting asks for remote and is ignored.
			mode: { defaultValue: 'remote', globalValue: 'local', workspaceValue: 'remote' },
			url: { defaultValue: daemonUrl },
		};
		const session = startServer({
			configuration: () => ({
				...defaultSettings,
				schemaVersion: BUNDLED_WITH_LIBRARIES,
				debounceMs: 10,
				// The merged values, which a workspace can raise; the server must not use them.
				engine: { mode: 'remote', url: daemonUrl },
				engineLevels: levels,
			}),
		});
		try {
			await initialize(session, true);
			const document = DOCUMENTS[0];
			const from = session.published.length;
			openDocument(session, document.uri, document.languageId, fixtureText(document.file));
			const local = await diagnosticsAfter(session, from, [document.uri]);
			expect(local[document.uri].some((d) => d.code === 'TAG_INVALID')).toBe(true);
			expect(session.logs.some((line) => line.startsWith('[HED] engine POST'))).toBe(false);
			expect(await session.connection.sendRequest('hed/engineMode')).toMatchObject({ mode: 'local' });

			// The user's setting allows remote now: the daemon is used.
			levels = { mode: { defaultValue: 'remote' }, url: { defaultValue: daemonUrl } };
			const fromRemote = session.published.length;
			session.connection.sendNotification('workspace/didChangeConfiguration', { settings: { hed: {} } });
			const remote = await diagnosticsAfter(session, fromRemote, [document.uri]);
			expect(remote).toEqual(local);
			expect(session.logs.some((line) => line.startsWith(`[HED] engine POST ${daemonUrl}/v1/validate: 200`))).toBe(
				true,
			);
			expect(await session.connection.sendRequest('hed/engineMode')).toMatchObject({ mode: 'remote' });
		} finally {
			await stopServer(session);
		}
	}, 120000);

	it('validates more open documents than the in-flight limit without overloading the engine', async () => {
		const proxy = await startProxy(daemonUrl, () => 200);
		const session = startServer();
		try {
			await initialize(session);
			const documents = Array.from({ length: 7 }, (_, index) => ({
				uri: `file:///no-such-dataset/sub-0${index}_events.json`,
				text: JSON.stringify({
					trial_type: { HED: { a: `Sensory-event, Label/Doc-${index}`, b: `Not-a-real-tag-${index}` } },
				}),
			}));
			const uris = documents.map((document) => document.uri);
			const fromLocal = session.published.length;
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: { hed: { ...defaultSettings, schemaVersion: BUNDLED_WITH_LIBRARIES, debounceMs: 10 } },
			});
			for (const document of documents) {
				openDocument(session, document.uri, 'json', document.text);
			}
			const local = await diagnosticsAfter(session, fromLocal, uris);

			// One settings change revalidates all seven at once.
			const remote = await configure(session, { mode: 'remote', url: proxy.url }, {}, uris);
			expect(remote).toEqual(local);
			expect(session.fallbacks).toEqual([]);
			expect(proxy.requests()).toBe(7);
			expect(proxy.peak()).toBeLessThanOrEqual(3);
		} finally {
			await stopServer(session);
			await proxy.close();
		}
	}, 120000);

	it('sends no queued validation after a switch to local mode', async () => {
		// Every request takes a second, so of five documents three are sent and two wait for a slot.
		const proxy = await startProxy(daemonUrl, () => 1000);
		const session = startServer();
		try {
			await initialize(session);
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						debounceMs: 10,
						engine: { mode: 'remote', url: proxy.url },
					},
				},
			});
			const uris = Array.from({ length: 5 }, (_, index) => `file:///no-such-dataset/queued-${index}_events.json`);
			for (const [index, uri] of uris.entries()) {
				openDocument(session, uri, 'json', JSON.stringify({ trial_type: { HED: { a: `Label/Queued-${index}` } } }));
			}
			const deadline = Date.now() + 10000;
			while (proxy.requests() < 3 && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(proxy.requests()).toBe(3);

			// Switch to local while two validations wait for a slot.
			const local = await configure(session, undefined, {}, uris);
			await new Promise((resolve) => setTimeout(resolve, 2500));
			expect(proxy.requests()).toBe(3);
			for (const uri of uris) {
				expect(local[uri]).toEqual([]);
			}
			expect(session.fallbacks).toEqual([]);
		} finally {
			await stopServer(session);
			await proxy.close();
		}
	}, 120000);

	it('starts the local schema load of an opened document once its first remote diagnostics are written', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-order-'));
		const trace = path.join(dir, 'trace.txt');
		const preload = path.join(dir, 'record-order.cjs');
		// Records, inside the server, each lookup of the dataset description, which is how both a remote
		// request and a schema load begin, and each write of diagnostics. Both still run as they are.
		// The load's 2 s fallback timer is noted and put off to 10 minutes, so on a machine of any speed
		// only the end of the first validation can start the load.
		fs.writeFileSync(
			preload,
			`const fs = require('node:fs');
const note = (event) => fs.appendFileSync(${JSON.stringify(trace)}, event + '\\n');
const { existsSync } = fs;
fs.existsSync = (file) => {
	if (String(file).endsWith('dataset_description.json')) note('lookup');
	return existsSync(file);
};
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
	if (String(chunk).includes('textDocument/publishDiagnostics')) note('diagnostics');
	return write(chunk, ...rest);
};
const { setTimeout } = globalThis;
globalThis.setTimeout = (callback, delay, ...rest) => {
	if (delay !== 2000) return setTimeout(callback, delay, ...rest);
	note('fallback timer set');
	return setTimeout(callback, 600000, ...rest);
};
`,
		);
		const session = startServer({ nodeArgs: ['--require', preload] });
		try {
			await initialize(session);
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						debounceMs: 10,
						engine: { mode: 'remote', url: daemonUrl },
					},
				},
			});
			openDocument(
				session,
				'file:///no-such-dataset/warm_events.json',
				'json',
				JSON.stringify({ trial_type: { HED: { a: 'Sensory-event, Red' } } }),
			);

			await expect
				.poll(() => session.logs.filter((line) => line.startsWith('[HED] Loading schema:')), { timeout: 15000 })
				.toEqual([`[HED] Loading schema: ${BUNDLED_WITH_LIBRARIES}`]);
			const events = fs.readFileSync(trace, 'utf-8').trim().split('\n');
			// One lookup reads several directories, so repeats count once.
			expect(events.filter((event, i) => event !== events[i - 1])).toEqual([
				'fallback timer set',
				'lookup',
				'diagnostics',
				'lookup',
			]);
			expect(session.fallbacks).toEqual([]);
		} finally {
			await stopServer(session);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 60000);

	it('drops the diagnostics of a version that a later edit has replaced', async () => {
		// The first validation is answered after 1.5 s; the edit's validation at once.
		const proxy = await startProxy(daemonUrl, (n) => (n === 0 ? 1500 : 0));
		const session = startServer();
		try {
			await initialize(session);
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						debounceMs: 10,
						engine: { mode: 'remote', url: proxy.url },
					},
				},
			});
			const uri = 'file:///no-such-dataset/stale_events.json';
			const invalid = JSON.stringify({ trial_type: { HED: { a: 'Sensory-event, Not-a-real-tag-xyz' } } });
			const valid = JSON.stringify({ trial_type: { HED: { a: 'Sensory-event, Red' } } });
			openDocument(session, uri, 'json', invalid);
			await new Promise((resolve) => setTimeout(resolve, 300));
			session.connection.sendNotification('textDocument/didChange', {
				textDocument: { uri, version: 2 },
				contentChanges: [{ text: valid }],
			});
			await new Promise((resolve) => setTimeout(resolve, 2500));
			expect(proxy.requests()).toBe(2);
			const published = session.published.filter((entry) => entry.uri === uri);
			expect(published.length).toBeGreaterThanOrEqual(1);
			expect(published.at(-1)?.diagnostics).toEqual([]);
			expect(published.some((entry) => entry.diagnostics.length > 0)).toBe(false);
		} finally {
			await stopServer(session);
			await proxy.close();
		}
	}, 120000);
});
