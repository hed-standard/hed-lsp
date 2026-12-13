#!/usr/bin/env bun

/**
 * Measure the time to the first completion of a fresh language server, twice: once with an empty
 * schema cache and once with the cache the first run filled, so the effect of the disk cache shows.
 *
 * Usage: bun scripts/probe-first-completion.ts [--version V] [--mode local|remote] [--delay-ms N] [--offline-filled] [--keep]
 *
 *   --version V     The HEDVersion of the probe dataset, by default 8.3.0 (bundled, with library releases
 *                   that are not, so its first load downloads them).
 *   --mode M        The engine mode the server is configured with, by default local.
 *   --delay-ms N    How long to wait between opening the document and asking for a completion, by
 *                   default 0, which asks at once. A delay shows what the schema load at open saves.
 *   --offline-filled  Run the filled-cache server with every HTTP request refused (through a proxy at a
 *                   closed port, `NODE_USE_ENV_PROXY=1`), as in an outage, to show it needs no download.
 *   --keep          Keep the temporary directory and print its path.
 *
 * Each run spawns `node server/out/server.js --stdio` (compile first) with HOME pointing at a
 * temporary directory, passes `initializationOptions.schemaCacheDir` inside it, opens a sidecar
 * `task-x_events.json` of a dataset whose `dataset_description.json` pins the version, asks for a
 * completion inside its HED string, and prints the time from the open to the answer, and from the
 * spawn to the answer, how many schema loads the server logged as failed, and the files in the cache
 * directory after the run.
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

interface Options {
	version: string;
	mode: string;
	delayMs: number;
	offlineFilled: boolean;
	keep: boolean;
}

function parseArgs(argv: string[]): Options {
	const options: Options = { version: '8.3.0', mode: 'local', delayMs: 0, offlineFilled: false, keep: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--version') {
			options.version = argv[++i];
		} else if (arg === '--mode') {
			options.mode = argv[++i];
		} else if (arg === '--delay-ms') {
			options.delayMs = Number(argv[++i]);
		} else if (arg === '--offline-filled') {
			options.offlineFilled = true;
		} else if (arg === '--keep') {
			options.keep = true;
		} else {
			throw new Error(`unknown argument: ${arg}`);
		}
	}
	return options;
}

/** A minimal LSP client over stdio: Content-Length framing, requests by id, notifications ignored. */
class LspClient {
	private buffer = Buffer.alloc(0);
	private nextId = 1;
	private pending = new Map<number, (message: any) => void>();
	readonly logs: string[] = [];

	constructor(private readonly child: ChildProcessWithoutNullStreams) {
		child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
	}

	private receive(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const headerEnd = this.buffer.indexOf('\r\n\r\n');
			if (headerEnd < 0) {
				return;
			}
			const length = Number(/Content-Length: (\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString())?.[1]);
			const start = headerEnd + 4;
			if (this.buffer.length < start + length) {
				return;
			}
			const message = JSON.parse(this.buffer.subarray(start, start + length).toString('utf-8'));
			this.buffer = this.buffer.subarray(start + length);
			if (message.id !== undefined && message.method === undefined) {
				this.pending.get(message.id)?.(message);
				this.pending.delete(message.id);
			} else if (message.id !== undefined) {
				// A request from the server: answer it with nothing.
				this.send({ jsonrpc: '2.0', id: message.id, result: null });
			} else if (message.method === 'window/logMessage') {
				this.logs.push(String(message.params?.message));
			}
		}
	}

	private send(message: object): void {
		const body = Buffer.from(JSON.stringify(message), 'utf-8');
		this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
		this.child.stdin.write(body);
	}

	request(method: string, params: unknown): Promise<any> {
		const id = this.nextId++;
		return new Promise((resolve) => {
			this.pending.set(id, resolve);
			this.send({ jsonrpc: '2.0', id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		this.send({ jsonrpc: '2.0', method, params });
	}
}

/** Write the probe dataset and return the sidecar's path, text, and the position after its partial tag. */
function writeDataset(root: string, version: string): { file: string; text: string; line: number; character: number } {
	const dataset = path.join(root, 'dataset');
	fs.mkdirSync(dataset, { recursive: true });
	fs.writeFileSync(
		path.join(dataset, 'dataset_description.json'),
		JSON.stringify({ Name: 'probe', BIDSVersion: '1.9.0', HEDVersion: version }, null, '\t'),
	);
	const partial = 'Sensory-event, Visual-presentation, Sens';
	const text = `{\n\t"trial_type": {\n\t\t"HED": {\n\t\t\t"go": "${partial}"\n\t\t}\n\t}\n}\n`;
	const file = path.join(dataset, 'task-x_events.json');
	fs.writeFileSync(file, text);
	const lines = text.split('\n');
	const line = lines.findIndex((value) => value.includes(partial));
	return { file, text, line, character: lines[line].indexOf(partial) + partial.length };
}

interface RunResult {
	openToCompletionMs: number;
	spawnToCompletionMs: number;
	items: number;
	failedLoads: number;
	cached: string[];
}

async function runOnce(root: string, options: Options, offline: boolean): Promise<RunResult> {
	const serverModule = path.join(__dirname, '..', 'server', 'out', 'server.js');
	const cacheDir = path.join(root, 'storage', 'schemas');
	const home = path.join(root, 'home');
	fs.mkdirSync(home, { recursive: true });
	const { file, text, line, character } = writeDataset(root, options.version);
	const uri = pathToFileURL(file).href;

	const spawnedAt = performance.now();
	const child = spawn('node', [serverModule, '--stdio'], {
		env: {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			...(offline
				? { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '' }
				: {}),
		},
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	child.stderr.resume();
	const client = new LspClient(child);
	try {
		await client.request('initialize', {
			processId: process.pid,
			rootUri: pathToFileURL(path.dirname(file)).href,
			capabilities: {},
			initializationOptions: { schemaCacheDir: cacheDir },
		});
		client.notify('initialized', {});
		client.notify('workspace/didChangeConfiguration', {
			settings: {
				hed: {
					schemaVersion: '8.5.0',
					maxNumberOfProblems: 100,
					validateOnChange: true,
					debounceMs: 300,
					enableSemanticSearch: false,
					engine: { mode: options.mode },
				},
			},
		});
		const openedAt = performance.now();
		client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'json', version: 1, text } });
		if (options.delayMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, options.delayMs));
		}
		const answer = await client.request('textDocument/completion', {
			textDocument: { uri },
			position: { line, character },
		});
		const answeredAt = performance.now();
		await client.request('shutdown', null);
		client.notify('exit', null);
		const items = Array.isArray(answer.result) ? answer.result : (answer.result?.items ?? []);
		return {
			openToCompletionMs: Math.round(answeredAt - openedAt),
			spawnToCompletionMs: Math.round(answeredAt - spawnedAt),
			items: items.length,
			failedLoads: client.logs.filter((entry) => /could not load/i.test(entry)).length,
			cached: fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).sort() : [],
		};
	} finally {
		child.kill();
	}
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-probe-'));
	try {
		console.log(
			`HEDVersion ${options.version}, mode ${options.mode}, completion asked ${options.delayMs} ms after the open`,
		);
		for (const [label, offline] of [
			['empty cache', false],
			[options.offlineFilled ? 'filled cache, every request refused' : 'filled cache', options.offlineFilled],
		] as const) {
			const result = await runOnce(root, options, offline);
			console.log(
				`${label}: open to first completion ${result.openToCompletionMs} ms, spawn to first completion ${result.spawnToCompletionMs} ms, ${result.items} items, ${result.failedLoads} failed schema loads; cached: ${result.cached.join(' ') || 'none'}`,
			);
		}
	} finally {
		if (options.keep) {
			console.log(`kept ${root}`);
		} else {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
