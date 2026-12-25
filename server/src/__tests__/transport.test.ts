/**
 * End-to-end checks over real transports: the compiled language server as a child process
 * speaking JSON-RPC over stdio, and the compiled hed-suggest CLI. They need `bun run compile`
 * first; they fail with a clear message if the build output is missing. The language server is
 * configured to the bundled 8.4.0, to which it adds the current library releases; those are fetched
 * from GitHub, and offline the bundled library schemas stand in, so these tests run offline too. The
 * CLI uses the default 8.5.0, which falls back to the bundled 8.4.0 when offline, so its
 * assertions are structural. Each server keeps the schema files it fetches in a temporary directory
 * of its own, named in `initializationOptions.schemaCacheDir`, so no test reads a file another run
 * left in the user's cache. No mocks.
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-languageserver/node';
import { defaultSettings } from '../types.js';

const serverEntry = path.join(__dirname, '..', '..', 'out', 'server.js');
const cliEntry = path.join(__dirname, '..', '..', 'out', 'cli.js');
const sampleUri = 'file:///fixtures/sample_events.json';
const sampleText = readFileSync(path.join(__dirname, 'fixtures', 'sample_events.json'), 'utf-8');

function requireBuilt(file: string): void {
	if (!existsSync(file)) {
		throw new Error(`${file} is missing; run "bun run compile" before the transport tests`);
	}
}

interface Session {
	child: ChildProcess;
	connection: ReturnType<typeof createMessageConnection>;
	logs: string[];
	/** The schema cache directory to pass in `initializationOptions`; removed when the server exits. */
	schemaCacheDir: string;
}

function startServer(nodeArgs: string[] = [], env: NodeJS.ProcessEnv = {}): Session {
	requireBuilt(serverEntry);
	const child = spawn(process.execPath, [...nodeArgs, serverEntry, '--stdio'], {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: { ...process.env, ...env },
	});
	const connection = createMessageConnection(
		new StreamMessageReader(child.stdout!),
		new StreamMessageWriter(child.stdin!),
	);
	const logs: string[] = [];
	connection.onNotification('window/logMessage', (params: { message: string }) => {
		logs.push(params.message);
	});
	connection.listen();
	const schemaCacheDir = mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-transport-schemas-'));
	child.once('exit', () => rmSync(schemaCacheDir, { recursive: true, force: true }));
	return { child, connection, logs, schemaCacheDir };
}

/** Initialize as a client with these capabilities. */
async function initialize(session: Session, capabilities: Record<string, unknown>): Promise<void> {
	await session.connection.sendRequest('initialize', {
		processId: null,
		rootUri: null,
		capabilities,
		initializationOptions: { schemaCacheDir: session.schemaCacheDir },
	});
	session.connection.sendNotification('initialized', {});
}

function openSample(session: Session): void {
	session.connection.sendNotification('textDocument/didOpen', {
		textDocument: { uri: sampleUri, languageId: 'json', version: 1, text: sampleText },
	});
}

/** Collect the sample's diagnostics; each call of the result waits for a publication after the last one it gave. */
function watchDiagnostics(session: Session): (after: string) => Promise<{ code?: unknown }[]> {
	const published: { code?: unknown }[][] = [];
	let seen = 0;
	let exited: string | undefined;
	session.child.once('exit', (code, signal) => {
		exited = `the server exited with ${code ?? signal}`;
	});
	session.connection.onNotification(
		'textDocument/publishDiagnostics',
		(params: { uri: string; diagnostics: { code?: unknown }[] }) => {
			if (params.uri === sampleUri) {
				published.push(params.diagnostics);
			}
		},
	);
	return async (after) => {
		const deadline = Date.now() + 60000;
		while (published.length <= seen) {
			if (exited || Date.now() > deadline) {
				throw new Error(`no diagnostics after ${after}: ${exited ?? 'none within 60 s'}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		seen = published.length;
		return published[seen - 1];
	};
}

async function stopServer(session: Session): Promise<number | null> {
	const exited = new Promise<number | null>((resolve) => session.child.once('exit', (code) => resolve(code)));
	await session.connection.sendRequest('shutdown');
	session.connection.sendNotification('exit');
	let timer: ReturnType<typeof setTimeout> | undefined;
	const code = await Promise.race([
		exited,
		new Promise<number | null>((_, reject) => {
			timer = setTimeout(() => reject(new Error('server did not exit')), 30000);
		}),
	]);
	clearTimeout(timer);
	session.connection.dispose();
	return code;
}

describe('language server over stdio', () => {
	it('initializes, validates an opened sidecar, logs, and serves hed/suggest', async () => {
		const session = startServer();
		try {
			const init = (await session.connection.sendRequest('initialize', {
				processId: null,
				rootUri: null,
				capabilities: {},
				initializationOptions: { schemaCacheDir: session.schemaCacheDir },
			})) as { capabilities: Record<string, unknown> };
			expect(init.capabilities.hoverProvider).toBe(true);
			expect(init.capabilities.completionProvider).toBeDefined();
			expect(init.capabilities.semanticTokensProvider).toBeDefined();
			session.connection.sendNotification('initialized', {});
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: { hed: { ...defaultSettings, schemaVersion: '8.4.0' } },
			});

			const diagnostics = await new Promise<{ code?: unknown; message: string }[]>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('no diagnostics within 90s')), 90000);
				session.connection.onNotification(
					'textDocument/publishDiagnostics',
					(params: { uri: string; diagnostics: { code?: unknown; message: string }[] }) => {
						if (params.uri === sampleUri && params.diagnostics.length > 0) {
							clearTimeout(timer);
							resolve(params.diagnostics);
						}
					},
				);
				session.connection.sendNotification('textDocument/didOpen', {
					textDocument: { uri: sampleUri, languageId: 'json', version: 1, text: sampleText },
				});
			});
			expect(diagnostics.some((d) => d.code === 'TAG_INVALID')).toBe(true);
			expect(session.logs).toContain('[HED] Loading schema: 8.4.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0');

			await session.connection.sendRequest('textDocument/completion', {
				textDocument: { uri: sampleUri },
				position: { line: 4, character: 20 },
			});
			expect(session.logs.some((m) => m.includes('[HED] onCompletion called'))).toBe(true);

			const suggestions = (await session.connection.sendRequest('hed/suggest', {
				queries: ['red square'],
				top: 5,
			})) as Record<string, string[]>;
			expect(Object.keys(suggestions)).toEqual(['red square']);
			expect(suggestions['red square'].length).toBeGreaterThan(0);
			expect(suggestions['red square'].length).toBeLessThanOrEqual(5);

			// No schema in the request: suggestions come from the current schema, which includes SCORE.
			const byCurrent = (await session.connection.sendRequest('hed/suggest', {
				queries: ['modulator'],
				top: 10,
			})) as Record<string, string[]>;
			expect(byCurrent.modulator).toContain('sc:Modulator');

			// A blank schema and a schema given as parts resolve the same way as the forms above.
			const blankSchema = (await session.connection.sendRequest('hed/suggest', {
				queries: ['modulator'],
				schema: '  ',
				top: 10,
			})) as Record<string, string[]>;
			expect(blankSchema.modulator).toContain('sc:Modulator');

			const schemaParts = (await session.connection.sendRequest('hed/suggest', {
				queries: ['modulator'],
				schema: ['8.4.0', 'sc:score_2.1.0'],
				top: 10,
			})) as Record<string, string[]>;
			expect(schemaParts.modulator).toContain('sc:Modulator');

			// One query that cannot be answered is left out; the others still return (issue 60).
			const withBadQuery = (await session.connection.sendRequest('hed/suggest', {
				queries: ['red square', 42, 'modulator'],
				top: 10,
			})) as Record<string, string[]>;
			expect(Object.keys(withBadQuery)).toEqual(['red square', 'modulator']);
			expect(withBadQuery.modulator).toContain('sc:Modulator');

			expect(await stopServer(session)).toBe(0);
		} finally {
			session.child.kill();
		}
	}, 150000);

	it('keeps the defaults for the settings that a client leaves out of a push', async () => {
		const session = startServer();
		try {
			const next = watchDiagnostics(session);
			await initialize(session, {});
			// Only the schema version: `validateOnChange` is left out and must stay on.
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: { hed: { schemaVersion: '8.4.0' } },
			});
			openSample(session);
			expect((await next('a partial section')).some((d) => d.code === 'TAG_INVALID')).toBe(true);
			expect(await stopServer(session)).toBe(0);
		} finally {
			session.child.kill();
		}
	}, 150000);

	it('validates again after a push of null settings', async () => {
		const session = startServer();
		try {
			const next = watchDiagnostics(session);
			await initialize(session, {});
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: { hed: { ...defaultSettings, schemaVersion: '8.4.0' } },
			});
			openSample(session);
			expect((await next('full settings')).some((d) => d.code === 'TAG_INVALID')).toBe(true);
			session.connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
			expect((await next('null settings')).some((d) => d.code === 'TAG_INVALID')).toBe(true);
			expect(await stopServer(session)).toBe(0);
		} finally {
			session.child.kill();
		}
	}, 150000);

	it.each([
		['null', null],
		['only the schema version', { schemaVersion: '8.4.0' }],
	])(
		'validates for a client that answers workspace/configuration with %s',
		async (_name, answer) => {
			const session = startServer();
			try {
				// No handler for client/registerCapability: the refusal must not end the server either.
				session.connection.onRequest('workspace/configuration', (params: { items: unknown[] }) =>
					params.items.map(() => answer),
				);
				const next = watchDiagnostics(session);
				await initialize(session, { workspace: { configuration: true } });
				openSample(session);
				expect((await next('opening')).some((d) => d.code === 'TAG_INVALID')).toBe(true);
				expect(await session.connection.sendRequest('hed/engineMode')).toMatchObject({ mode: 'local' });
				expect(session.logs).toContain('[HED] Semantic search disabled, engine local');
				expect(await stopServer(session)).toBe(0);
			} finally {
				session.child.kill();
			}
		},
		150000,
	);

	it('goes on when the client fails workspace/configuration, and asks again', async () => {
		const session = startServer();
		try {
			let failing = true;
			session.connection.onRequest('workspace/configuration', (params: { items: unknown[] }) => {
				if (failing) {
					throw new Error('refused by the test client');
				}
				return params.items.map(() => ({ schemaVersion: '8.4.0' }));
			});
			const next = watchDiagnostics(session);
			await initialize(session, { workspace: { configuration: true } });
			openSample(session);
			await expect
				.poll(() => session.logs.some((m) => m.startsWith('[HED] Could not get the settings to validate')), {
					timeout: 60000,
				})
				.toBe(true);
			failing = false;
			session.connection.sendNotification('textDocument/didChange', {
				textDocument: { uri: sampleUri, version: 2 },
				contentChanges: [{ text: sampleText }],
			});
			expect((await next('the edit')).some((d) => d.code === 'TAG_INVALID')).toBe(true);
			expect(await stopServer(session)).toBe(0);
		} finally {
			session.child.kill();
		}
	}, 150000);

	it('turns semantic search off and stops the download when a later push leaves it out', async () => {
		// An HTTP stand-in for the model host that starts every file and never finishes it. The preload sends
		// the server's requests to huggingface.co there and refuses every other one, as offline.
		const dir = mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-semantic-'));
		let open = 0;
		let requests = 0;
		const host = http.createServer((request, response) => {
			requests++;
			open++;
			request.socket.on('close', () => open--);
			response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000000000' });
			response.write(Buffer.alloc(1024));
		});
		await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', () => resolve()));
		const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
		const preload = path.join(dir, 'model-host.cjs');
		writeFileSync(
			preload,
			`const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const target = String(input?.url ?? input);
	if (target.startsWith('https://huggingface.co')) return real(target.replace('https://huggingface.co', '${url}'), init);
	throw new TypeError('fetch failed: refused by the test fixture');
};
`,
		);
		const session = startServer(['--require', preload], { HOME: dir, USERPROFILE: dir });
		const statuses: string[] = [];
		session.connection.onNotification('hed/modelProgress', (update: { status: string }) => {
			statuses.push(update.status);
		});
		try {
			await initialize(session, {});
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: { hed: { enableSemanticSearch: true } },
			});
			await expect.poll(() => requests, { timeout: 60000 }).toBeGreaterThan(0);

			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: { hed: { schemaVersion: '8.4.0' } },
			});
			await expect
				.poll(() => session.logs, { timeout: 30000 })
				.toContain('[HED] Semantic search disabled, engine local');
			await expect.poll(() => open, { timeout: 30000 }).toBe(0);
			// The last word on the load, so a client can take its progress down.
			await expect.poll(() => statuses.at(-1), { timeout: 30000 }).toBe('stopped');
			expect(await stopServer(session)).toBe(0);
		} finally {
			session.child.kill();
			host.closeAllConnections();
			await new Promise<void>((resolve) => host.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		}
	}, 150000);

	it.each([
		['sends no settings', {}],
		['fails the first workspace/configuration and then answers null', { workspace: { configuration: true } }],
	])(
		'never asks for the model for a client that %s',
		async (_name, capabilities) => {
			// A preload that records every address the server fetches and refuses it, as offline. Node runs a
			// preload in each worker thread too, and the model is fetched in one, so every line names its thread.
			const dir = mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-no-download-'));
			const record = path.join(dir, 'fetched.txt');
			const preload = path.join(dir, 'record-fetch.cjs');
			writeFileSync(record, '');
			writeFileSync(
				preload,
				`const thread = require('node:worker_threads').isMainThread ? 'main' : 'worker';
const note = (text) => require('node:fs').appendFileSync(${JSON.stringify(record)}, thread + ' ' + text + '\\n');
note('starts');
globalThis.fetch = async (input) => {
	note(String(input?.url ?? input));
	throw new TypeError('fetch failed: refused by the test fixture');
};
`,
			);
			const session = startServer(['--require', preload], { HOME: dir, USERPROFILE: dir });
			try {
				let asked = 0;
				session.connection.onRequest('workspace/configuration', (params: { items: unknown[] }) => {
					if (asked++ === 0) {
						throw new Error('refused by the test client');
					}
					return params.items.map(() => null);
				});
				await initialize(session, capabilities);
				const answer = (await session.connection.sendRequest('hed/suggest', {
					queries: ['red square'],
					top: 10,
					semantic: true,
				})) as Record<string, string[]>;
				// Keywords and the schema still answer.
				expect(answer['red square'].length).toBeGreaterThan(0);
				const recorded = (): string[] => readFileSync(record, 'utf-8').split('\n').filter(Boolean);
				// The schema was asked for on the main thread, and the request started the embedding worker with
				// the preload in it, so the record works in both.
				expect(recorded().filter((line) => line.startsWith('main http')).length).toBeGreaterThan(0);
				expect(recorded()).toContain('worker starts');
				expect(recorded().filter((line) => line.includes('huggingface'))).toEqual([]);

				if (!('workspace' in capabilities)) {
					// Once the settings allow it, the worker does ask for the model, and the record shows it.
					session.connection.sendNotification('workspace/didChangeConfiguration', {
						settings: { hed: { enableSemanticSearch: true } },
					});
					await expect
						.poll(() => recorded().some((line) => line.startsWith('worker https://huggingface.co')), { timeout: 60000 })
						.toBe(true);
				}
				expect(await stopServer(session)).toBe(0);
			} finally {
				session.child.kill();
				rmSync(dir, { recursive: true, force: true });
			}
		},
		150000,
	);

	it('serves hed/suggest without a schema on the bundled libraries when the network refuses', async () => {
		// An HTTP fixture that refuses every request, loaded into the server process before it starts, so
		// the fetch of 8.5.0 and the current library releases fails as it does offline.
		const dir = mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-offline-'));
		const preload = path.join(dir, 'refuse-fetch.cjs');
		writeFileSync(
			preload,
			"globalThis.fetch = async (url) => { throw new TypeError('fetch failed: refused by the test fixture for ' + url); };\n",
		);
		const session = startServer(['--require', preload]);
		try {
			await session.connection.sendRequest('initialize', {
				processId: null,
				rootUri: null,
				capabilities: {},
				initializationOptions: { schemaCacheDir: session.schemaCacheDir },
			});
			session.connection.sendNotification('initialized', {});

			for (const schemaVersion of [undefined, '8.4.0']) {
				if (schemaVersion) {
					session.connection.sendNotification('workspace/didChangeConfiguration', {
						settings: { hed: { ...defaultSettings, schemaVersion } },
					});
				}
				const byCurrent = (await session.connection.sendRequest('hed/suggest', {
					queries: ['modulator'],
					top: 10,
				})) as Record<string, string[]>;
				expect(byCurrent, `schema setting ${schemaVersion ?? 'default'}`).toHaveProperty('modulator');
				expect(byCurrent.modulator, `schema setting ${schemaVersion ?? 'default'}`).toContain('sc:Modulator');
			}
			const fallbackLines = session.logs.filter((m) => m.startsWith('[HED] Could not load HED 8.5.0,sc:score_2.2.0'));
			expect(fallbackLines).toHaveLength(1);
			expect(fallbackLines[0]).toContain('using bundled 8.4.0,sc:score_2.1.0,la:lang_1.1.0');
			expect(session.logs.some((m) => m.startsWith('[HED] Could not load HED 8.4.0,sc:score_2.2.0'))).toBe(true);

			expect(await stopServer(session)).toBe(0);
		} finally {
			session.child.kill();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 150000);
});

describe('hed-suggest CLI', () => {
	it('prints only JSON on stdout for a suggestion query', () => {
		requireBuilt(cliEntry);
		const result = spawnSync(process.execPath, [cliEntry, '--json', 'red square'], {
			encoding: 'utf-8',
			timeout: 150000,
		});

		expect(result.status).toBe(0);
		const parsed = JSON.parse(result.stdout) as Record<string, string[]>;
		expect(Object.keys(parsed)).toEqual(['red square']);
		expect(parsed['red square'].length).toBeGreaterThan(0);
	}, 180000);

	it('prints its usage and exits cleanly for --help', () => {
		requireBuilt(cliEntry);
		const result = spawnSync(process.execPath, [cliEntry, '--help'], { encoding: 'utf-8', timeout: 60000 });

		expect(result.status).toBe(0);
		expect(result.stdout).toContain('Usage');
	}, 90000);
});
