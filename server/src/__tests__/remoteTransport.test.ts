/**
 * End to end in remote mode: the compiled language server as a child process over JSON-RPC on
 * stdio, as an editor runs it, and the compiled daemon (`out/daemon/main.js`) as a second child
 * process, as a user runs their own engine. Both use the bundled schemas, so the test runs offline.
 * The diagnostics of a sidecar and of an events file in remote mode must equal those in local mode,
 * and with the engine unreachable the local engine answers, with one `hed/engineFallback`
 * notification for the session. Needs `bun run compile` first, which `bun run test` does. No mocks.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-languageserver/node';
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
	logs: string[];
	published: PublishedDiagnostics[];
	fallbacks: { url: string; reason: string; message: string }[];
}

function startServer(): Session {
	if (!existsSync(serverEntry)) {
		throw new Error(`${serverEntry} is missing; run "bun run compile" first`);
	}
	const child = spawn(process.execPath, [serverEntry, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
	const connection = createMessageConnection(
		new StreamMessageReader(child.stdout!),
		new StreamMessageWriter(child.stdin!),
	);
	const session: Session = { child, connection, logs: [], published: [], fallbacks: [] };
	connection.onNotification('window/logMessage', (params: { message: string }) => {
		session.logs.push(params.message);
	});
	connection.onNotification('textDocument/publishDiagnostics', (params: PublishedDiagnostics) => {
		session.published.push(params);
	});
	connection.onNotification('hed/engineFallback', (params: Session['fallbacks'][number]) => {
		session.fallbacks.push(params);
	});
	connection.listen();
	return session;
}

/** Wait until every document has been published after index `from`; return the latest for each. */
async function diagnosticsAfter(session: Session, from: number): Promise<Record<string, unknown[]>> {
	const deadline = Date.now() + 60000;
	for (;;) {
		const latest: Record<string, unknown[]> = {};
		for (const entry of session.published.slice(from)) {
			latest[entry.uri] = entry.diagnostics;
		}
		if (DOCUMENTS.every((document) => latest[document.uri] !== undefined)) {
			return latest;
		}
		if (Date.now() > deadline) {
			throw new Error('no diagnostics within 60s');
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** Apply settings and wait for the revalidation of every open document. */
async function configure(
	session: Session,
	engine: Record<string, string>,
	extra: Record<string, unknown> = {},
): Promise<Record<string, unknown[]>> {
	const from = session.published.length;
	session.connection.sendNotification('workspace/didChangeConfiguration', {
		settings: { hed: { ...defaultSettings, schemaVersion: BUNDLED_WITH_LIBRARIES, debounceMs: 10, engine, ...extra } },
	});
	return diagnosticsAfter(session, from);
}

async function stopServer(session: Session): Promise<void> {
	const exited = new Promise<void>((resolve) => session.child.once('exit', () => resolve()));
	await session.connection.sendRequest('shutdown');
	session.connection.sendNotification('exit');
	await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10000))]);
	session.connection.dispose();
	session.child.kill();
}

describe('language server in remote mode, against the compiled daemon', () => {
	let daemon: DaemonProcess;
	let daemonUrl: string;
	let session: Session;

	beforeAll(async () => {
		daemon = spawnDaemon({ HED_LSP_SCHEMAS: `${BUNDLED};${BUNDLED_WITH_LIBRARIES}` });
		daemonUrl = `http://127.0.0.1:${await daemon.port()}`;
		session = startServer();
		await session.connection.sendRequest('initialize', { processId: null, rootUri: null, capabilities: {} });
		session.connection.sendNotification('initialized', {});
	}, 60000);

	afterAll(async () => {
		if (session) {
			await stopServer(session);
		}
		if (daemon) {
			daemon.child.kill('SIGTERM');
			await daemon.exited();
		}
	}, 30000);

	it('gives the diagnostics of local mode, from the daemon, and falls back once when it is unreachable', async () => {
		// Local mode first: the reference, computed without any network.
		const fromLocal = session.published.length;
		session.connection.sendNotification('workspace/didChangeConfiguration', {
			settings: { hed: { ...defaultSettings, schemaVersion: BUNDLED_WITH_LIBRARIES, debounceMs: 10 } },
		});
		for (const document of DOCUMENTS) {
			session.connection.sendNotification('textDocument/didOpen', {
				textDocument: {
					uri: document.uri,
					languageId: document.languageId,
					version: 1,
					text: readFileSync(path.join(fixtures, document.file), 'utf-8'),
				},
			});
		}
		const local = await diagnosticsAfter(session, fromLocal);
		for (const document of DOCUMENTS) {
			expect((local[document.uri] as { code?: unknown }[]).some((d) => d.code === 'TAG_INVALID')).toBe(true);
		}
		expect(session.logs.some((line) => line.startsWith('[HED] engine'))).toBe(false);

		// Remote mode: the same diagnostics, and the access is in the server's log.
		const remote = await configure(session, { mode: 'remote', url: daemonUrl });
		expect(remote).toEqual(local);
		const accesses = session.logs.filter((line) => line.startsWith(`[HED] engine POST ${daemonUrl}/v1/validate: 200`));
		expect(accesses.length).toBeGreaterThanOrEqual(1);
		expect(session.fallbacks).toEqual([]);

		// hed/suggest goes to the daemon as well, and answers like the local engine.
		const suggestions = (await session.connection.sendRequest('hed/suggest', {
			queries: ['modulator'],
			top: 10,
		})) as Record<string, string[]>;
		expect(suggestions.modulator).toContain('sc:Modulator');
		expect(session.logs.some((line) => line.startsWith(`[HED] engine POST ${daemonUrl}/v1/suggest: 200`))).toBe(true);

		// The engine unreachable: the local engine answers, and the client is told once.
		const server = http.createServer();
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		const { port } = server.address() as AddressInfo;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const refused = `http://127.0.0.1:${port}`;
		const fallback = await configure(session, { mode: 'remote', url: refused });
		expect(fallback).toEqual(local);
		expect(session.fallbacks).toHaveLength(1);
		expect(session.fallbacks[0]).toMatchObject({ url: refused, reason: 'unreachable' });
		expect(
			session.logs.some((line) => line.includes(`[HED] engine ${refused}:`) && line.includes('local engine')),
		).toBe(true);

		// A second failing validation, after an edit, sends no second notification.
		const fromEdit = session.published.length;
		session.connection.sendNotification('textDocument/didChange', {
			textDocument: { uri: DOCUMENTS[0].uri, version: 2 },
			contentChanges: [{ text: readFileSync(path.join(fixtures, DOCUMENTS[0].file), 'utf-8') }],
		});
		const deadline = Date.now() + 30000;
		while (!session.published.slice(fromEdit).some((entry) => entry.uri === DOCUMENTS[0].uri)) {
			if (Date.now() > deadline) {
				throw new Error('no diagnostics after the edit');
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(session.fallbacks).toHaveLength(1);

		// Back to the daemon: remote again, no further notification. Semantic search on in remote mode
		// asks the daemon and never starts the local model download.
		expect(await configure(session, { mode: 'remote', url: daemonUrl }, { enableSemanticSearch: true })).toEqual(local);
		expect(session.fallbacks).toHaveLength(1);
		const semantic = (await session.connection.sendRequest('hed/suggest', {
			queries: ['button press'],
			top: 5,
		})) as Record<string, string[]>;
		expect(semantic['button press'].length).toBeGreaterThan(0);
		expect(session.logs.some((line) => line.includes('Starting model download'))).toBe(false);
		expect(session.logs).toContain('[HED] Semantic search enabled, engine remote');
	}, 120000);
});
