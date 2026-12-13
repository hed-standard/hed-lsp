/**
 * Tests for remote semantic completion (added in 0.5.2), TAG_INVALID Quick Fixes, RemoteSuggestCache,
 * embedding setting discoverability, and status bar settings filter.
 *
 * Integration tests spawn the compiled language server over JSON-RPC on stdio with an empty HOME
 * (so no local embedding model is present) against a real local HTTP server implementing `/v1/suggest`.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type CodeAction,
	CodeActionKind,
	type CompletionList,
	type Diagnostic,
	DiagnosticSeverity,
} from 'vscode-languageserver';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { canExtendWith, extractInvalidTag, provideCodeActions } from '../codeActions.js';
import { provideCompletions } from '../completion.js';
import { validateDocument } from '../diagnostics.js';
import { parseJsonForHedStrings } from '../documentParser.js';
import { schemaManager } from '../engine/schemaManager.js';
import { RemoteSuggestCache } from '../remoteEngine.js';
import { defaultSettings } from '../types.js';
import { BUNDLED_WITH_LIBRARIES, spawnDaemon } from './daemonHarness.js';

const repoRoot = path.join(__dirname, '..', '..', '..');
const serverEntry = path.join(__dirname, '..', '..', 'out', 'server.js');

interface SuggestRequestRecord {
	url: string;
	body: { queries?: string[]; schema?: string; top?: number; semantic?: boolean };
}

interface SuggestTestServer {
	url: string;
	requests: SuggestRequestRecord[];
	close: () => Promise<void>;
}

/**
 * Real local HTTP server speaking the daemon's `/v1/suggest` JSON contract for deterministic
 * remote semantic testing without needing the 600 MB embedding model in CI.
 */
async function startSuggestServer(suggestionsByQuery: Record<string, string[]>): Promise<SuggestTestServer> {
	const requests: SuggestRequestRecord[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			if (req.method === 'POST' && req.url === '/v1/suggest') {
				const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as SuggestRequestRecord['body'];
				requests.push({ url: req.url, body: parsed });
				const queries = parsed.queries ?? [];
				const schema = parsed.schema ?? BUNDLED_WITH_LIBRARIES;
				const results = queries.map((query, index) => ({
					index,
					suggestions: (suggestionsByQuery[query] ?? []).map((tag) => ({ tag })),
				}));
				res.writeHead(200, { 'Content-Type': 'application/json', 'x-request-id': 'test-req-1' });
				res.end(
					JSON.stringify({
						apiVersion: '1.0',
						schema: { requested: schema, used: schema },
						results,
					}),
				);
				return;
			}
			res.writeHead(404, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ apiVersion: '1.0', error: { code: 'NOT_FOUND', message: 'not found' } }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

interface LspSession {
	child: ChildProcess;
	connection: ReturnType<typeof createMessageConnection>;
	home: string;
	logs: string[];
	progress: { status: string }[];
}

function startLspSession(): LspSession {
	if (!fs.existsSync(serverEntry)) {
		throw new Error(`${serverEntry} is missing; run "bun run compile" first`);
	}
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-v052-home-'));
	const child = spawn(process.execPath, [serverEntry, '--stdio'], {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home },
	});
	const connection = createMessageConnection(
		new StreamMessageReader(child.stdout!),
		new StreamMessageWriter(child.stdin!),
	);
	const session: LspSession = { child, connection, home, logs: [], progress: [] };
	connection.onNotification('window/logMessage', (params: { message: string }) => {
		session.logs.push(params.message);
	});
	connection.onNotification('hed/modelProgress', (params: { status: string }) => {
		session.progress.push(params);
	});
	connection.listen();
	return session;
}

async function stopLspSession(session: LspSession): Promise<void> {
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

describe('manifest, version, and settings discoverability', () => {
	it('keeps root, client, and server package.json at the newest CHANGELOG release', () => {
		const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
		const clientPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'client', 'package.json'), 'utf-8'));
		const serverPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'server', 'package.json'), 'utf-8'));
		const changelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf-8');
		const newestRelease = /^## \[(\d+\.\d+\.\d+)\]/m.exec(changelog)?.[1];

		expect(newestRelease).toBeDefined();
		expect(rootPkg.version).toBe(newestRelease);
		expect(clientPkg.version).toBe(newestRelease);
		expect(serverPkg.version).toBe(newestRelease);
	});

	it('includes "embedding" in hed.enableSemanticSearch description for VS Code Settings search', () => {
		const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
		const setting = rootPkg.contributes.configuration.properties['hed.enableSemanticSearch'];

		expect(setting.default).toBe(true);
		expect(setting.markdownDescription.toLowerCase()).toContain('embedding');
	});

	it('opens all HED extension settings when clicking the status bar engine item', () => {
		const extensionSource = fs.readFileSync(path.join(repoRoot, 'client', 'src', 'extension.ts'), 'utf-8');

		expect(extensionSource).toContain("arguments: ['@ext:neuromechanist.hed-lsp']");
		expect(extensionSource).not.toContain("arguments: ['hed.engine']");
	});
});

describe('RemoteSuggestCache', () => {
	it('caches hits within TTL, expires after TTL, and evicts oldest past maxEntries', () => {
		let clock = 1000;
		const cache = new RemoteSuggestCache({ maxEntries: 2, ttlMs: 500, now: () => clock });

		cache.set('http://a', '8.4.0', true, 5, 'Home', ['Building']);
		expect(cache.get('http://a', '8.4.0', true, 5, 'Home')).toEqual(['Building']);
		// Different semantic flag or schema does not collide.
		expect(cache.get('http://a', '8.4.0', false, 5, 'Home')).toBeUndefined();
		expect(cache.get('http://a', '8.5.0', true, 5, 'Home')).toBeUndefined();

		// Evict oldest when exceeding maxEntries.
		cache.set('http://a', '8.4.0', true, 5, 'Car', ['Vehicle']);
		cache.set('http://a', '8.4.0', true, 5, 'Dog', ['Animal']);
		expect(cache.get('http://a', '8.4.0', true, 5, 'Home')).toBeUndefined();
		expect(cache.get('http://a', '8.4.0', true, 5, 'Car')).toEqual(['Vehicle']);

		// Expire after TTL.
		clock += 600;
		expect(cache.get('http://a', '8.4.0', true, 5, 'Car')).toBeUndefined();
	});
});

describe('provideCodeActions for TAG_INVALID diagnostics', () => {
	it('offers Extend as Building/Home and Replace with Building at the exact diagnostic range', async () => {
		const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, Home"\n\t}\n}';
		const document = TextDocument.create('file:///no-such-dataset/home_events.json', 'json', 1, text);
		const regions = parseJsonForHedStrings(document);
		const diagnostics = await validateDocument(document, regions, BUNDLED_WITH_LIBRARIES);
		const tagInvalid = diagnostics.find((d) => d.code === 'TAG_INVALID');

		expect(tagInvalid).toBeDefined();
		expect(document.getText(tagInvalid!.range)).toBe('Home');

		const actions = await provideCodeActions(document, diagnostics, {
			suggest: async (tag) => (tag === 'Home' ? ['Building'] : []),
			schemaVersion: BUNDLED_WITH_LIBRARIES,
		});

		expect(actions.map((a) => a.title)).toEqual(['Extend as Building/Home', 'Replace with Building']);
		expect(actions[0].kind).toBe(CodeActionKind.QuickFix);
		expect(actions[0].isPreferred).toBe(true);
		expect(actions[0].diagnostics).toEqual([tagInvalid]);
		expect(actions[0].edit?.changes?.[document.uri]).toEqual([{ range: tagInvalid!.range, newText: 'Building/Home' }]);

		expect(actions[1].kind).toBe(CodeActionKind.QuickFix);
		expect(actions[1].isPreferred).toBeUndefined();
		expect(actions[1].edit?.changes?.[document.uri]).toEqual([{ range: tagInvalid!.range, newText: 'Building' }]);
	});

	it('ignores non-TAG_INVALID diagnostics and multi-tag ranges', async () => {
		const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, Home"\n\t}\n}';
		const document = TextDocument.create('file:///no-such-dataset/ignore_events.json', 'json', 1, text);
		const multiTagDiag: Diagnostic = {
			severity: DiagnosticSeverity.Error,
			range: { start: { line: 2, character: 10 }, end: { line: 2, character: 29 } },
			message: 'TAG_INVALID: "Home"',
			code: 'TAG_INVALID',
			source: 'hed',
		};
		const otherCodeDiag: Diagnostic = {
			severity: DiagnosticSeverity.Warning,
			range: { start: { line: 2, character: 25 }, end: { line: 2, character: 29 } },
			message: 'Some other diagnostic',
			code: 'TAG_EXTENDED',
			source: 'hed',
		};
		const otherSourceDiag: Diagnostic = {
			severity: DiagnosticSeverity.Error,
			range: { start: { line: 2, character: 25 }, end: { line: 2, character: 29 } },
			message: 'External linter error',
			code: 'TAG_INVALID',
			source: 'other',
		};

		expect(extractInvalidTag(document, multiTagDiag)).toBeNull();
		const actions = await provideCodeActions(document, [multiTagDiag, otherCodeDiag, otherSourceDiag], {
			suggest: async () => ['Building'],
			schemaVersion: BUNDLED_WITH_LIBRARIES,
		});
		expect(actions).toEqual([]);
	});

	it('offers remote semantic completion items via remoteSuggest callback', async () => {
		const text = '{\n\t"event": {\n\t\t"HED": "Home"\n\t}\n}';
		const document = TextDocument.create('file:///no-such-dataset/complete_home_events.json', 'json', 1, text);
		const line = 2;
		const character = text.split('\n')[line].indexOf('Home') + 'Home'.length;

		const items = await provideCompletions(
			document,
			{ line, character },
			{
				remoteSuggest: async (query) => (query === 'Home' ? ['Building'] : []),
			},
		);

		const labels = items.map((item) => item.label);
		expect(labels).toContain('Building');
		expect(labels).toContain('Building/Home');
	});

	it('strips library prefixes when querying la:Home and does not emit invalid prefixed extensions', async () => {
		const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, la:Home"\n\t}\n}';
		const document = TextDocument.create('file:///no-such-dataset/prefixed_home_events.json', 'json', 1, text);
		const regions = parseJsonForHedStrings(document);
		const diagnostics = await validateDocument(document, regions, BUNDLED_WITH_LIBRARIES);
		const tagInvalid = diagnostics.find((d) => d.code === 'TAG_INVALID');

		expect(tagInvalid).toBeDefined();
		expect(document.getText(tagInvalid!.range)).toBe('la:Home');

		const queries: string[] = [];
		const actions = await provideCodeActions(document, diagnostics, {
			suggest: async (tag) => {
				queries.push(tag);
				return tag === 'Home' ? ['Building'] : [];
			},
			schemaVersion: BUNDLED_WITH_LIBRARIES,
		});

		expect(queries).toEqual(['Home']);
		expect(actions.map((a) => a.title)).toEqual(['Replace with Building']);
		expect(actions[0].isPreferred).toBe(true);
		expect(actions[0].edit?.changes?.[document.uri]).toEqual([{ range: tagInvalid!.range, newText: 'Building' }]);
	});

	it('rejects extraSlash diagnostics (Home/ and /Home) so bare slash ranges never produce corrupt edits', async () => {
		for (const expr of ['Home/', '/Home']) {
			const text = `{\n\t"event": {\n\t\t"HED": "Sensory-event, ${expr}"\n\t}\n}`;
			const document = TextDocument.create('file:///no-such-dataset/slash_events.json', 'json', 1, text);
			const regions = parseJsonForHedStrings(document);
			const diagnostics = await validateDocument(document, regions, BUNDLED_WITH_LIBRARIES);
			const extraSlashDiags = diagnostics.filter(
				(d) => d.code === 'TAG_INVALID' && document.getText(d.range).trim() === '/',
			);
			expect(extraSlashDiags.length).toBeGreaterThan(0);

			const actions = await provideCodeActions(document, extraSlashDiags, {
				suggest: async () => ['Building'],
				schemaVersion: BUNDLED_WITH_LIBRARIES,
			});
			expect(actions).toEqual([]);
		}
	});

	it('does not emit Extend as Building/foo.bar for invalid extension tokens, only Replace with Building', async () => {
		const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, foo.bar"\n\t}\n}';
		const document = TextDocument.create('file:///no-such-dataset/foobar_events.json', 'json', 1, text);
		const lineText = text.split('\n')[2];
		const start = lineText.indexOf('foo.bar');
		const diagnostic: Diagnostic = {
			severity: DiagnosticSeverity.Error,
			range: { start: { line: 2, character: start }, end: { line: 2, character: start + 'foo.bar'.length } },
			message: 'TAG_INVALID: "foo.bar"',
			code: 'TAG_INVALID',
			source: 'hed',
		};

		const actions = await provideCodeActions(document, [diagnostic], {
			suggest: async () => ['Building'],
			schemaVersion: BUNDLED_WITH_LIBRARIES,
		});

		expect(actions.map((a) => a.title)).toEqual(['Replace with Building']);
		expect(actions[0].isPreferred).toBe(true);
	});

	it('does not emit Extend for value-taking or reserved/group tags (Duration, Delay, Age, RGB-red, Onset, Def)', async () => {
		const schemas = await schemaManager.getSchema(BUNDLED_WITH_LIBRARIES);
		expect(canExtendWith('Building', 'Home', schemas)).toBe(true);
		expect(canExtendWith('Building', 'foo.bar', schemas)).toBe(false);
		expect(canExtendWith('Building', 'a*b', schemas)).toBe(false);
		for (const blocked of ['Duration', 'Delay', 'Age', 'RGB-red', 'Onset', 'Offset', 'Inset', 'Event-context', 'Def']) {
			expect(canExtendWith(blocked, 'Home', schemas)).toBe(false);
		}

		const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, Home"\n\t}\n}';
		const document = TextDocument.create('file:///no-such-dataset/blocked_extend_events.json', 'json', 1, text);
		const regions = parseJsonForHedStrings(document);
		const diagnostics = await validateDocument(document, regions, BUNDLED_WITH_LIBRARIES);

		const actions = await provideCodeActions(document, diagnostics, {
			suggest: async () => ['Duration', 'Onset'],
			schemas,
		});

		expect(actions.map((a) => a.title)).toEqual(['Replace with Duration', 'Replace with Onset']);
		expect(actions[0].isPreferred).toBe(true);

		// Same guard in completion: never offer Duration/Home or Onset/Home.
		const homeEnd = text.split('\n')[2].indexOf('Home') + 'Home'.length;
		const items = await provideCompletions(
			document,
			{ line: 2, character: homeEnd },
			{ remoteSuggest: async () => ['Duration', 'Onset'] },
		);
		const labels = items.map((item) => item.label);
		expect(labels).toContain('Duration');
		expect(labels).toContain('Onset');
		expect(labels).not.toContain('Duration/Home');
		expect(labels).not.toContain('Onset/Home');
	});

	it('emits no edit when the diagnostic range is empty', async () => {
		const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, Home"\n\t}\n}';
		const document = TextDocument.create('file:///no-such-dataset/empty_range_events.json', 'json', 1, text);
		const emptyRangeDiag: Diagnostic = {
			severity: DiagnosticSeverity.Error,
			range: { start: { line: 2, character: 25 }, end: { line: 2, character: 25 } },
			message: 'TAG_INVALID: "Home"',
			code: 'TAG_INVALID',
			source: 'hed',
		};

		expect(extractInvalidTag(document, emptyRangeDiag)).toBeNull();
		const actions = await provideCodeActions(document, [emptyRangeDiag], {
			suggest: async () => ['Building'],
			schemaVersion: BUNDLED_WITH_LIBRARIES,
		});
		expect(actions).toEqual([]);
	});
});

describe('LSP transport: remote semantic completion and TAG_INVALID Quick Fixes', () => {
	let suggestServer: SuggestTestServer;

	beforeAll(async () => {
		suggestServer = await startSuggestServer({ Home: ['Building'] });
	});

	afterAll(async () => {
		await suggestServer.close();
	});

	it('serves remote semantic completion and TAG_INVALID Quick Fixes without downloading a local model', async () => {
		const session = startLspSession();
		try {
			const initResult = (await session.connection.sendRequest('initialize', {
				processId: null,
				rootUri: null,
				capabilities: {},
			})) as { capabilities?: { codeActionProvider?: boolean } };
			expect(initResult.capabilities?.codeActionProvider).toBe(true);
			session.connection.sendNotification('initialized', {});

			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						enableSemanticSearch: true,
						debounceMs: 10,
						engine: { mode: 'remote', url: suggestServer.url },
					},
				},
			});

			const uri = 'file:///no-such-dataset/remote_home_events.json';
			const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, Home"\n\t}\n}';
			session.connection.sendNotification('textDocument/didOpen', {
				textDocument: { uri, languageId: 'json', version: 1, text },
			});

			const homeStart = text.split('\n')[2].indexOf('Home');
			const homeEnd = homeStart + 'Home'.length;

			// 1. Completion in remote mode with enableSemanticSearch: true calls /v1/suggest and returns Building.
			const completion = (await session.connection.sendRequest('textDocument/completion', {
				textDocument: { uri },
				position: { line: 2, character: homeEnd },
			})) as CompletionList;
			const completionItems = completion.items;

			expect(completionItems.map((item) => item.label)).toContain('Building');
			// The list for a partial word is incomplete, so the editor asks again as the word grows,
			// and the semantic match ranks above names that only contain the word.
			expect(completion.isIncomplete).toBe(true);
			const ranked = [...completionItems].sort((a, b) => (a.sortText ?? '').localeCompare(b.sortText ?? ''));
			expect(ranked[0]?.label).toBe('Building');
			expect(suggestServer.requests).toHaveLength(1);
			expect(suggestServer.requests[0].body).toMatchObject({
				queries: ['Home'],
				semantic: true,
				top: 5,
			});

			// 2. CodeAction for TAG_INVALID on "Home" returns Building/Home and Building at the exact range,
			//    reusing the cached suggestion without a duplicate network request.
			const diagnostic: Diagnostic = {
				severity: DiagnosticSeverity.Error,
				range: { start: { line: 2, character: homeStart }, end: { line: 2, character: homeEnd } },
				message: 'TAG_INVALID: "Home" is not a valid base hed tag.',
				code: 'TAG_INVALID',
				source: 'hed',
			};
			const codeActions = (await session.connection.sendRequest('textDocument/codeAction', {
				textDocument: { uri },
				range: diagnostic.range,
				context: { diagnostics: [diagnostic] },
			})) as CodeAction[];

			expect(codeActions.map((a) => a.title)).toEqual(['Extend as Building/Home', 'Replace with Building']);
			expect(codeActions[0].isPreferred).toBe(true);
			expect(codeActions[0].edit?.changes?.[uri]).toEqual([{ range: diagnostic.range, newText: 'Building/Home' }]);
			expect(codeActions[1].edit?.changes?.[uri]).toEqual([{ range: diagnostic.range, newText: 'Building' }]);
			// Cached from completion call above.
			expect(suggestServer.requests).toHaveLength(1);

			// 2b. The hover of the unknown tag lists the same engine's suggestions, also from the cache.
			const hover = (await session.connection.sendRequest('textDocument/hover', {
				textDocument: { uri },
				position: { line: 2, character: homeStart + 1 },
			})) as { contents: { value: string } } | null;
			expect(hover?.contents.value).toContain('**Unknown Tag:** `Home`');
			expect(hover?.contents.value).toContain('**Did you mean:** `Building`');
			expect(suggestServer.requests).toHaveLength(1);

			// 3. No local model download was ever triggered in remote mode.
			expect(session.logs.some((line) => line.includes('[HED Embeddings] Loading'))).toBe(false);
			expect(session.progress).toEqual([]);
		} finally {
			await stopLspSession(session);
		}
	}, 60000);

	it('does not call remote /v1/suggest when engine.mode is local or enableSemanticSearch is false', async () => {
		const session = startLspSession();
		const beforeCount = suggestServer.requests.length;
		try {
			await session.connection.sendRequest('initialize', {
				processId: null,
				rootUri: null,
				capabilities: {},
			});
			session.connection.sendNotification('initialized', {});

			const uri = 'file:///no-such-dataset/gated_home_events.json';
			const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, Home"\n\t}\n}';
			session.connection.sendNotification('textDocument/didOpen', {
				textDocument: { uri, languageId: 'json', version: 1, text },
			});
			const homeStart = text.split('\n')[2].indexOf('Home');
			const homeEnd = homeStart + 'Home'.length;

			// Case 1: remote mode with enableSemanticSearch: false -> completion does not call /v1/suggest.
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						enableSemanticSearch: false,
						debounceMs: 10,
						engine: { mode: 'remote', url: suggestServer.url },
					},
				},
			});
			await session.connection.sendRequest('textDocument/completion', {
				textDocument: { uri },
				position: { line: 2, character: homeEnd },
			});
			expect(suggestServer.requests.length).toBe(beforeCount);

			// Case 2: local mode with enableSemanticSearch: false -> neither completion nor codeAction calls /v1/suggest.
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						enableSemanticSearch: false,
						debounceMs: 10,
						engine: { mode: 'local', url: suggestServer.url },
					},
				},
			});
			await session.connection.sendRequest('textDocument/completion', {
				textDocument: { uri },
				position: { line: 2, character: homeEnd },
			});
			const diagnostic: Diagnostic = {
				severity: DiagnosticSeverity.Error,
				range: { start: { line: 2, character: homeStart }, end: { line: 2, character: homeEnd } },
				message: 'TAG_INVALID: "Home"',
				code: 'TAG_INVALID',
				source: 'hed',
			};
			await session.connection.sendRequest('textDocument/codeAction', {
				textDocument: { uri },
				range: diagnostic.range,
				context: { diagnostics: [diagnostic] },
			});
			expect(suggestServer.requests.length).toBe(beforeCount);
		} finally {
			await stopLspSession(session);
		}
	}, 60000);

	it('aborts slow remote completion at the short timeout and falls back cleanly on unreachable remote', async () => {
		// 1. Slow server that stalls /v1/suggest for 3 seconds (well past the 500 ms completion timeout).
		const pendingTimers = new Set<NodeJS.Timeout>();
		const slowServer = http.createServer((req, res) => {
			if (req.method === 'POST' && req.url === '/v1/suggest') {
				const timer = setTimeout(() => {
					pendingTimers.delete(timer);
					if (!res.writableEnded) {
						res.writeHead(200, { 'Content-Type': 'application/json' });
						res.end(
							JSON.stringify({
								apiVersion: '1.0',
								schema: { requested: BUNDLED_WITH_LIBRARIES, used: BUNDLED_WITH_LIBRARIES },
								results: [],
							}),
						);
					}
				}, 3000);
				pendingTimers.add(timer);
				req.on('close', () => {
					clearTimeout(timer);
					pendingTimers.delete(timer);
				});
				return;
			}
			res.writeHead(500, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ apiVersion: '1.0', error: { code: 'INTERNAL_ERROR', message: 'boom' } }));
		});
		await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', () => resolve()));
		const slowUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`;

		// 2. Unreachable server (port bound then closed immediately).
		const deadServer = http.createServer();
		await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', () => resolve()));
		const deadUrl = `http://127.0.0.1:${(deadServer.address() as AddressInfo).port}`;
		await new Promise<void>((resolve) => deadServer.close(() => resolve()));

		const session = startLspSession();
		try {
			await session.connection.sendRequest('initialize', {
				processId: null,
				rootUri: null,
				capabilities: {},
			});
			session.connection.sendNotification('initialized', {});

			const uri = 'file:///no-such-dataset/fallback_events.json';
			const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, click"\n\t}\n}';
			session.connection.sendNotification('textDocument/didOpen', {
				textDocument: { uri, languageId: 'json', version: 1, text },
			});
			const start = text.split('\n')[2].indexOf('click');
			const end = start + 'click'.length;

			// Empty diagnostics exit early without triggering remote or schema work.
			const emptyActions = (await session.connection.sendRequest('textDocument/codeAction', {
				textDocument: { uri },
				range: { start: { line: 2, character: start }, end: { line: 2, character: end } },
				context: { diagnostics: [] },
			})) as CodeAction[];
			expect(emptyActions).toEqual([]);

			// Slow remote: completion aborts after ~500 ms (well before the 3000 ms server stall).
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						enableSemanticSearch: true,
						debounceMs: 10,
						engine: { mode: 'remote', url: slowUrl },
					},
				},
			});
			const started = performance.now();
			const slowItems = (await session.connection.sendRequest('textDocument/completion', {
				textDocument: { uri },
				position: { line: 2, character: end },
			})) as CompletionList;
			const elapsed = performance.now() - started;
			expect(elapsed).toBeLessThan(2000);
			expect(Array.isArray(slowItems.items)).toBe(true);

			// Unreachable remote: codeAction falls back cleanly to real local keyword/schema suggestions.
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						enableSemanticSearch: true,
						debounceMs: 10,
						engine: { mode: 'remote', url: deadUrl },
					},
				},
			});
			const diagnostic: Diagnostic = {
				severity: DiagnosticSeverity.Error,
				range: { start: { line: 2, character: start }, end: { line: 2, character: end } },
				message: 'TAG_INVALID: "click"',
				code: 'TAG_INVALID',
				source: 'hed',
			};
			const fallbackActions = (await session.connection.sendRequest('textDocument/codeAction', {
				textDocument: { uri },
				range: diagnostic.range,
				context: { diagnostics: [diagnostic] },
			})) as CodeAction[];
			expect(fallbackActions.length).toBeGreaterThan(0);
			expect(fallbackActions.some((a) => a.title.startsWith('Replace with '))).toBe(true);

			// Zero local model downloads in either case.
			expect(session.logs.some((line) => line.includes('[HED Embeddings] Loading'))).toBe(false);
			expect(session.progress).toEqual([]);
		} finally {
			for (const timer of pendingTimers) {
				clearTimeout(timer);
			}
			await new Promise<void>((resolve) => {
				slowServer.closeAllConnections();
				slowServer.close(() => resolve());
			});
			await stopLspSession(session);
		}
	}, 60000);

	it('serves textDocument/completion and textDocument/codeAction against the real compiled daemon', async () => {
		const daemon = spawnDaemon({
			HED_LSP_SCHEMAS: BUNDLED_WITH_LIBRARIES,
			HED_LSP_DEFAULT_SCHEMA: BUNDLED_WITH_LIBRARIES,
		});
		const session = startLspSession();
		try {
			const port = await daemon.port();
			const daemonUrl = `http://127.0.0.1:${port}`;

			await session.connection.sendRequest('initialize', {
				processId: null,
				rootUri: null,
				capabilities: {},
			});
			session.connection.sendNotification('initialized', {});
			session.connection.sendNotification('workspace/didChangeConfiguration', {
				settings: {
					hed: {
						...defaultSettings,
						schemaVersion: BUNDLED_WITH_LIBRARIES,
						enableSemanticSearch: true,
						debounceMs: 10,
						engine: { mode: 'remote', url: daemonUrl },
					},
				},
			});

			const uri = 'file:///no-such-dataset/real_daemon_events.json';
			// "click" matches keyword/schema suggestions on the real daemon offline without the 600 MB model.
			const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, click"\n\t}\n}';
			session.connection.sendNotification('textDocument/didOpen', {
				textDocument: { uri, languageId: 'json', version: 1, text },
			});
			const start = text.split('\n')[2].indexOf('click');
			const end = start + 'click'.length;

			const completion = (await session.connection.sendRequest('textDocument/completion', {
				textDocument: { uri },
				position: { line: 2, character: end },
			})) as CompletionList;
			expect(completion.items.length).toBeGreaterThan(0);

			const diagnostic: Diagnostic = {
				severity: DiagnosticSeverity.Error,
				range: { start: { line: 2, character: start }, end: { line: 2, character: end } },
				message: 'TAG_INVALID: "click"',
				code: 'TAG_INVALID',
				source: 'hed',
			};
			const codeActions = (await session.connection.sendRequest('textDocument/codeAction', {
				textDocument: { uri },
				range: diagnostic.range,
				context: { diagnostics: [diagnostic] },
			})) as CodeAction[];
			expect(codeActions.length).toBeGreaterThan(0);
			expect(codeActions.every((a) => a.kind === CodeActionKind.QuickFix)).toBe(true);
			expect(session.progress).toEqual([]);
		} finally {
			await stopLspSession(session);
			daemon.child.kill('SIGTERM');
			await daemon.exited();
		}
	}, 60000);
});
