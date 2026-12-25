/**
 * Semantic search turned on and off, and a cached model that does not load, over JSON-RPC on stdio with
 * the compiled language server. The cases with a loaded model need the ~600MB model in the local cache;
 * they never download it, and are reported as skipped without it. Needs `bun run compile` first, which
 * `bun run test` does. No mocks.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	type CompletionItem,
	type CompletionList,
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from 'vscode-languageserver/node';
import { DTYPE, MODEL_ID } from '../engine/embeddingConfig.js';
import { embeddingsManager } from '../engine/embeddings.js';
import { BUNDLED } from './daemonHarness.js';

const serverEntry = path.join(__dirname, '..', '..', 'out', 'server.js');

interface Session {
	child: ChildProcess;
	connection: ReturnType<typeof createMessageConnection>;
	/** The statuses of `hed/modelProgress`, in order. */
	statuses: string[];
	logs: string[];
	/** Push settings, as a client without `workspace/configuration` does. Nothing is ever downloaded. */
	push(settings: Record<string, unknown>): void;
}

const LOCAL = { schemaVersion: BUNDLED, localSemanticDownloadAllowed: false };
/** Nothing listens on port 9, so the local engine answers and the client's settings alone decide. */
const REMOTE = { ...LOCAL, engine: { mode: 'remote', url: 'http://127.0.0.1:9' } };

let session: Session | undefined;
let directory: string | undefined;

afterEach(() => {
	session?.child.kill();
	session?.connection.dispose();
	session = undefined;
	if (directory) {
		fs.rmSync(directory, { recursive: true, force: true });
		directory = undefined;
	}
});

async function start(env: NodeJS.ProcessEnv = {}): Promise<Session> {
	directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-toggle-'));
	const child = spawn(process.execPath, [serverEntry, '--stdio'], {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: { ...process.env, ...env },
	});
	const connection = createMessageConnection(
		new StreamMessageReader(child.stdout!),
		new StreamMessageWriter(child.stdin!),
	);
	const statuses: string[] = [];
	const logs: string[] = [];
	connection.onNotification('hed/modelProgress', (update: { status: string }) => {
		statuses.push(update.status);
	});
	connection.onNotification('window/logMessage', (params: { message: string }) => {
		logs.push(params.message);
	});
	connection.listen();
	await connection.sendRequest('initialize', {
		processId: null,
		rootUri: null,
		capabilities: {},
		initializationOptions: { schemaCacheDir: path.join(directory, 'schemas') },
	});
	connection.sendNotification('initialized', {});
	return {
		child,
		connection,
		statuses,
		logs,
		push: (settings) =>
			connection.sendNotification('workspace/didChangeConfiguration', { settings: { hed: settings } }),
	};
}

/** What completion offers for `word`, as `label (detail)`. */
async function complete({ connection }: Session, word: string): Promise<string[]> {
	const uri = `file:///no-such-dataset/${word}_events.json`;
	const text = `{"response": {"HED": {"a": "${word}"}}}`;
	connection.sendNotification('textDocument/didOpen', {
		textDocument: { uri, languageId: 'json', version: 1, text },
	});
	const list = await connection.sendRequest<CompletionList | CompletionItem[]>('textDocument/completion', {
		textDocument: { uri },
		position: { line: 0, character: text.indexOf(word) + word.length },
	});
	connection.sendNotification('textDocument/didClose', { textDocument: { uri } });
	return (Array.isArray(list) ? list : list.items).map((item) => `${item.label} (${item.detail})`);
}

/** Ask for suggestions by name, with or without semantic results. */
async function suggest({ connection }: Session, word: string, semantic: boolean): Promise<string[]> {
	const answer = await connection.sendRequest<Record<string, string[]>>('hed/suggest', {
		queries: [word],
		schema: BUNDLED,
		top: 10,
		semantic,
	});
	return answer[word];
}

const fromModel = (items: string[]): string[] => items.filter((item) => item.includes('% similar to'));

describe.skipIf(!embeddingsManager.isModelCacheComplete())('semantic search turned off (model cached)', () => {
	it('answers a request for semantic suggestions from the model, and completion still without it', async () => {
		session = await start();
		session.push({ ...LOCAL, enableSemanticSearch: false });
		const before = await complete(session, 'doorbell');
		const keywords = await suggest(session, 'doorbell', false);

		const semantic = await suggest(session, 'doorbell', true);

		expect(keywords).not.toContain('Sound');
		expect(semantic).toContain('Sound');
		expect(fromModel(await complete(session, 'doorbell'))).toEqual([]);
		expect(await complete(session, 'doorbell')).toEqual(before);
	}, 120000);

	it.each([
		['on', 'off', false, true],
		['off', 'on', true, false],
	])(
		'answers two such requests with a change from %s to %s between them, and completion follows the change',
		async (_from, _to, last, first) => {
			session = await start();
			session.push({ ...LOCAL, enableSemanticSearch: first });
			// Sent without waiting, so the model still loads for the first when the change arrives.
			const one = suggest(session, 'doorbell', true);
			session.push({ ...LOCAL, enableSemanticSearch: last });
			const two = suggest(session, 'doorbell', true);

			expect(await one).toContain('Sound');
			expect(await two).toEqual(await one);
			expect(fromModel(await complete(session, 'doorbell')).length > 0).toBe(last);
		},
		120000,
	);

	it('leaves the loaded model unused while it is off, and uses it again when it is on', async () => {
		session = await start();
		session.push(LOCAL);
		const before = await complete(session, 'doorbell');
		session.push({ ...LOCAL, enableSemanticSearch: true });
		await expect.poll(() => session?.statuses.at(-1), { timeout: 60000 }).toBe('ready');
		const on = await complete(session, 'doorbell');

		session.push({ ...LOCAL, enableSemanticSearch: false });
		const off = await complete(session, 'doorbell');
		session.push({ ...LOCAL, enableSemanticSearch: true });
		const again = await complete(session, 'doorbell');

		expect(on.some((item) => item.includes('% similar to "doorbell"'))).toBe(true);
		expect(off).toEqual(before);
		expect(again).toEqual(on);
	}, 120000);

	it('ends the load of a cached model with stopped, not ready, when it is turned off meanwhile', async () => {
		session = await start();
		session.push({ ...LOCAL, enableSemanticSearch: true });
		await expect.poll(() => session?.statuses, { timeout: 60000, interval: 5 }).toContain('loading');

		session.push({ ...LOCAL, enableSemanticSearch: false });

		await expect.poll(() => session?.statuses.at(-1), { timeout: 60000 }).toBe('stopped');
		expect(session.statuses).not.toContain('ready');
	}, 120000);
});

describe('a cached model that does not load', () => {
	it.each([
		['local mode without the consent to download', LOCAL],
		['remote mode', REMOTE],
	])(
		'is reported as an error in %s, also when the settings are pushed again during the load',
		async (_name, settings) => {
			const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-truncated-'));
			try {
				// Every file is there, so the cache counts as complete, and the weights are cut short.
				const model = path.join(home, '.cache', 'huggingface', 'hub', ...MODEL_ID.split('/'));
				fs.mkdirSync(path.join(model, 'onnx'), { recursive: true });
				fs.writeFileSync(
					path.join(model, 'config.json'),
					JSON.stringify({ model_type: 'qwen3', architectures: ['Qwen3Model'] }),
				);
				fs.writeFileSync(
					path.join(model, 'tokenizer.json'),
					JSON.stringify({
						version: '1.0',
						added_tokens: [],
						normalizer: null,
						pre_tokenizer: null,
						post_processor: null,
						decoder: null,
						model: { type: 'BPE', vocab: { a: 0 }, merges: [] },
					}),
				);
				fs.writeFileSync(
					path.join(model, 'tokenizer_config.json'),
					JSON.stringify({ tokenizer_class: 'Qwen2Tokenizer' }),
				);
				fs.writeFileSync(path.join(model, 'onnx', `model_${DTYPE}.onnx`), Buffer.from([8, 7, 18, 7]));
				session = await start({ HOME: home, USERPROFILE: home });

				session.push({ ...settings, enableSemanticSearch: true });
				await expect.poll(() => session?.statuses, { timeout: 60000, interval: 5 }).toContain('loading');
				// The same settings again, as VS Code sends them at startup.
				session.push({ ...settings, enableSemanticSearch: true });

				await expect
					.poll(() => session?.logs.some((line) => line.includes('could not be loaded')), { timeout: 60000 })
					.toBe(true);
				expect(session.logs.filter((line) => line.includes('Failed to load model')).length).toBeGreaterThan(0);
				expect(session.statuses).toContain('error');
				expect(session.logs.join('\n')).not.toContain('Model download stopped');
			} finally {
				fs.rmSync(home, { recursive: true, force: true });
			}
		},
		120000,
	);
});
