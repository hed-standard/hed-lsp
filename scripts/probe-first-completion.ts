#!/usr/bin/env bun

/**
 * Measure the time to the first completion of a fresh language server with an empty schema cache and
 * with a filled one, so the effect of the disk cache shows.
 *
 * Usage: bun scripts/probe-first-completion.ts [--version V] [--engine-url URL] [--delay-ms N] [--repeats N] [--offline-filled] [--keep]
 *
 *   --version V     The HEDVersion of the probe dataset, by default 8.3.0 (bundled, with library releases
 *                   that are not, so its first load downloads them).
 *   --engine-url URL  Run the server in remote mode with the engine at URL, which receives the probe's
 *                   HED string. Without it the server runs in local mode.
 *   --delay-ms N    How long to wait between opening the document and asking for a completion, by
 *                   default 0, which asks at once. A delay shows what the early schema load saves.
 *   --repeats N     How many pairs of runs to measure, by default 3.
 *   --offline-filled  Run the filled-cache servers with every fetch refused, as in an outage, to show
 *                   that they need no download.
 *   --keep          Keep the temporary directory and print its path.
 *
 * Each run spawns `node server/out/server.js --stdio` (compile first) with HOME pointing at a
 * temporary directory, passes an `initializationOptions.schemaCacheDir` inside it, opens a sidecar
 * `task-x_events.json` of a dataset whose `dataset_description.json` pins the version, and asks for a
 * completion inside its HED string. One discarded run comes first, so that the operating system has
 * read the server's files before any measured run. Each pair is a run with an empty cache, then one
 * with the cache that run filled. The probe prints the time from the request to its answer, which
 * leaves the delay out, and from the spawn to the answer, for each run and as medians.
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

interface Options {
	version: string;
	engineUrl: string | undefined;
	delayMs: number;
	repeats: number;
	offlineFilled: boolean;
	keep: boolean;
}

function parseArgs(argv: string[]): Options {
	const options: Options = {
		version: '8.3.0',
		engineUrl: undefined,
		delayMs: 0,
		repeats: 3,
		offlineFilled: false,
		keep: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--version') {
			options.version = argv[++i];
		} else if (arg === '--engine-url') {
			options.engineUrl = argv[++i];
		} else if (arg === '--delay-ms') {
			options.delayMs = Number(argv[++i]);
		} else if (arg === '--repeats') {
			options.repeats = Number(argv[++i]);
		} else if (arg === '--offline-filled') {
			options.offlineFilled = true;
		} else if (arg === '--keep') {
			options.keep = true;
		} else {
			throw new Error(`unknown argument: ${arg}`);
		}
	}
	if (!Number.isInteger(options.repeats) || options.repeats < 1) {
		throw new Error('--repeats needs a whole number of at least 1');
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
	requestToAnswerMs: number;
	spawnToAnswerMs: number;
	items: number;
	failedLoads: number;
	cached: string[];
}

/** Run one server with the schema cache in `cacheDir`; with `preload`, node loads that module first. */
async function runOnce(root: string, cacheDir: string, options: Options, preload?: string): Promise<RunResult> {
	const serverModule = path.join(__dirname, '..', 'server', 'out', 'server.js');
	const home = path.join(root, 'home');
	fs.mkdirSync(home, { recursive: true });
	const { file, text, line, character } = writeDataset(root, options.version);
	const uri = pathToFileURL(file).href;

	const spawnedAt = performance.now();
	const child = spawn('node', [...(preload ? ['--require', preload] : []), serverModule, '--stdio'], {
		env: { ...process.env, HOME: home, USERPROFILE: home },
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
					engine: options.engineUrl ? { mode: 'remote', url: options.engineUrl } : { mode: 'local' },
				},
			},
		});
		client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'json', version: 1, text } });
		if (options.delayMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, options.delayMs));
		}
		const askedAt = performance.now();
		const answer = await client.request('textDocument/completion', {
			textDocument: { uri },
			position: { line, character },
		});
		const answeredAt = performance.now();
		await client.request('shutdown', null);
		client.notify('exit', null);
		const items = Array.isArray(answer.result) ? answer.result : (answer.result?.items ?? []);
		return {
			requestToAnswerMs: Math.round(answeredAt - askedAt),
			spawnToAnswerMs: Math.round(answeredAt - spawnedAt),
			items: items.length,
			failedLoads: client.logs.filter((entry) => /could not load/i.test(entry)).length,
			cached: fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).sort() : [],
		};
	} finally {
		child.kill();
	}
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function report(label: string, results: RunResult[]): void {
	const requests = results.map((result) => result.requestToAnswerMs);
	const spawns = results.map((result) => result.spawnToAnswerMs);
	console.log(
		`${label}: request to answer median ${median(requests)} ms (${requests.join(', ')}); spawn to answer median ${median(spawns)} ms (${spawns.join(', ')})`,
	);
	console.log(
		`  items ${results.map((result) => result.items).join(', ')}; failed schema loads ${results.map((result) => result.failedLoads).join(', ')}; cached: ${results[0].cached.join(' ') || 'none'}`,
	);
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-probe-'));
	try {
		const refuseFetch = path.join(root, 'refuse-fetch.cjs');
		fs.writeFileSync(
			refuseFetch,
			"globalThis.fetch = async (url) => { throw new TypeError('fetch failed: refused by the probe for ' + url); };\n",
		);
		const cacheDir = (name: string) => path.join(root, 'storage', name);
		console.log(
			`HEDVersion ${options.version}, ${options.engineUrl ? `remote mode (${options.engineUrl})` : 'local mode'}, completion asked ${options.delayMs} ms after the open`,
		);
		await runOnce(root, cacheDir('discarded'), options);
		const empty: RunResult[] = [];
		const filled: RunResult[] = [];
		for (let i = 0; i < options.repeats; i++) {
			empty.push(await runOnce(root, cacheDir(`pair-${i}`), options));
			filled.push(await runOnce(root, cacheDir(`pair-${i}`), options, options.offlineFilled ? refuseFetch : undefined));
		}
		report('empty cache', empty);
		report(options.offlineFilled ? 'filled cache, every fetch refused' : 'filled cache', filled);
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
