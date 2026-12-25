#!/usr/bin/env bun

/**
 * Pack the hed-lsp-server npm package, install the tarball into an empty directory as `npx` would, and
 * check that its `hed-lsp-server` command answers the Language Server Protocol over stdio.
 *
 * Usage: bun scripts/npm-pack-smoke.ts [--keep] [--bin COMMAND]
 *
 *   --keep   Leave the temporary directory (tarball and install) in place and print its path.
 *   --bin    Only run step 4, against this command, instead of packing and installing.
 *
 * Steps:
 * 1. `npm pack` in server/; its `prepack` script compiles and bundles server/out/server.js and its worker.
 * 2. Check the tarball: its size and file count are printed, it stays under 35 MB unpacked, carries the
 *    bundle, the embedding worker, the bin, and the compact embeddings, and carries no tests, source maps, `.vsix`,
 *    `node_modules`, or the full `tag-embeddings.json`.
 * 3. `npm install <tarball>` into a fresh directory, the one place this script uses npm to install.
 * 4. Start `node_modules/.bin/hed-lsp-server` with no arguments, as a generic client would, send
 *    `initialize` without the `workspace/configuration` capability, then `initialized`, open a sidecar
 *    with an invalid tag, wait for `publishDiagnostics` with `TAG_INVALID`, and send `shutdown` and
 *    `exit`. The server must exit with status 0 and write nothing to stdout but framed messages.
 * 5. Run the other two commands from the same install: `hed-suggest --json` must answer a query, and
 *    `hed-lsp-daemon` must listen on a free loopback port and exit with status 0 on SIGTERM.
 *
 * The check needs the network for `npm install`. The server fetches the default schema from GitHub and
 * falls back to the bundled one, so step 4 passes without it.
 * Exit status: 0 when every check passes, 1 otherwise.
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const MAX_UNPACKED_BYTES = 35 * 1000 * 1000;
const RUN_TIMEOUT_MS = 300_000;
const REQUEST_TIMEOUT_MS = 60_000;
const DIAGNOSTICS_TIMEOUT_MS = 300_000;
const EXIT_TIMEOUT_MS = 60_000;
const LISTEN_TIMEOUT_MS = 120_000;
const REQUIRED_FILES = [
	'package/README.md',
	'package/LICENSE',
	'package/bin/hed-lsp-server.js',
	'package/out/server.js',
	'package/out/embeddingWorker.js',
	'package/out/cli.js',
	'package/out/daemon/main.js',
	'package/data/tag-embeddings.compact.json',
];
const FORBIDDEN = [
	/__tests__/,
	/\.test\.js$/,
	/\.map$/,
	/\.vsix$/,
	/node_modules\//,
	/tag-embeddings\.json$/,
	/loadTest/,
	/\.ts$/,
];

const repo = path.resolve(import.meta.dirname, '..');
const keep = process.argv.includes('--keep');
/** Run when the process exits, also after a failure: stop the server and remove the temporary directory. */
const cleanups: (() => void)[] = [];
process.on('exit', () => {
	for (const cleanup of cleanups.reverse()) {
		cleanup();
	}
});

// A signal ends the process through `exit`, so the cleanups run then too.
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

/** What the server under test wrote, for the message of a failure: its stderr and its log messages. */
const serverOutput = { stderr: '', logs: [] as string[] };

function fail(message: string): never {
	console.error(`npm-pack-smoke: FAIL: ${message}`);
	if (serverOutput.stderr) {
		console.error(`server stderr:\n${serverOutput.stderr}`);
	}
	if (serverOutput.logs.length > 0) {
		console.error(`server log messages:\n${serverOutput.logs.join('\n')}`);
	}
	process.exit(1);
}

/** Run a command to completion, failing the check when it does not exit with status 0. */
function run(command: string, args: string[], cwd: string): string {
	const result = spawnSync(command, args, {
		cwd,
		encoding: 'utf8',
		timeout: RUN_TIMEOUT_MS,
		killSignal: 'SIGKILL',
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.error || result.status !== 0) {
		const outcome = `status ${result.status}, signal ${result.signal}, error ${result.error?.message ?? 'none'}`;
		fail(`${command} ${args.join(' ')}: ${outcome}\n${result.stdout}\n${result.stderr}`);
	}
	return result.stdout;
}

function pack(work: string): string {
	run('npm', ['pack', '--pack-destination', work], path.join(repo, 'server'));
	const tarballs = fs.readdirSync(work).filter((name) => name.endsWith('.tgz'));
	if (tarballs.length !== 1) {
		fail(`expected one tarball in ${work}, found ${tarballs.length}`);
	}
	return path.join(work, tarballs[0]);
}

/** Every file under `dir`, as paths relative to `base`, with its size. */
function listFiles(dir: string, base: string, files: Map<string, number>): Map<string, number> {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			listFiles(full, base, files);
		} else {
			files.set(path.relative(base, full).split(path.sep).join('/'), fs.statSync(full).size);
		}
	}
	return files;
}

function checkTarball(work: string, tarball: string): void {
	const unpackDir = path.join(work, 'unpacked');
	fs.mkdirSync(unpackDir);
	run('tar', ['-xzf', tarball, '-C', unpackDir], repo);
	const files = listFiles(unpackDir, unpackDir, new Map());
	const unpacked = [...files.values()].reduce((sum, size) => sum + size, 0);
	const packed = fs.statSync(tarball).size;
	console.log(
		`tarball: ${path.basename(tarball)}, ${(packed / 1e6).toFixed(1)} MB packed, ${(unpacked / 1e6).toFixed(1)} MB unpacked, ${files.size} files`,
	);
	for (const file of REQUIRED_FILES) {
		if (!files.has(file)) {
			fail(`tarball lacks ${file}`);
		}
	}
	const forbidden = [...files.keys()].filter((name) => FORBIDDEN.some((pattern) => pattern.test(name)));
	if (forbidden.length > 0) {
		fail(`tarball carries files it must not: ${forbidden.join(', ')}`);
	}
	if (unpacked > MAX_UNPACKED_BYTES) {
		fail(`tarball unpacks to ${unpacked} bytes, over ${MAX_UNPACKED_BYTES}`);
	}
}

function install(work: string, tarball: string): string {
	const dir = path.join(work, 'install');
	fs.mkdirSync(dir);
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'smoke', private: true }));
	run('npm', ['install', '--no-audit', '--no-fund', tarball], dir);
	const bin = path.join(dir, 'node_modules', '.bin', 'hed-lsp-server');
	if (!fs.existsSync(bin)) {
		fail(`npm install did not link ${bin}`);
	}
	return bin;
}

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: any };

/** A minimal LSP client over the child's stdio: Content-Length framing, requests, and notifications. */
class Client {
	private buffer = Buffer.alloc(0);
	private nextId = 1;
	private pending = new Map<number, (message: Message) => void>();
	private listeners: ((message: Message) => void)[] = [];

	constructor(private child: ChildProcess) {
		child.stdout!.on('data', (chunk: Buffer) => this.receive(chunk));
	}

	private receive(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const end = this.buffer.indexOf('\r\n\r\n');
			if (end < 0) {
				return;
			}
			const header = this.buffer.subarray(0, end).toString('ascii');
			const match = /^Content-Length: (\d+)$/im.exec(header);
			if (!match || !header.startsWith('Content-')) {
				fail(`stdout carries bytes that are not a framed message: ${JSON.stringify(header.slice(0, 200))}`);
			}
			const length = Number(match[1]);
			if (this.buffer.length < end + 4 + length) {
				return;
			}
			const body = this.buffer.subarray(end + 4, end + 4 + length).toString('utf8');
			this.buffer = this.buffer.subarray(end + 4 + length);
			this.dispatch(JSON.parse(body) as Message);
		}
	}

	private dispatch(message: Message): void {
		if (message.id !== undefined && message.method === undefined) {
			this.pending.get(message.id as number)?.(message);
			this.pending.delete(message.id as number);
			return;
		}
		if (message.id !== undefined && message.method !== undefined) {
			// A request from the server, such as client/registerCapability: answer it as a plain client would.
			this.write({ id: message.id, result: null });
		}
		if (message.method === 'window/logMessage') {
			serverOutput.logs.push(String(message.params?.message));
		}
		for (const listener of this.listeners) {
			listener(message);
		}
	}

	private write(message: Message): void {
		const body = JSON.stringify({ jsonrpc: '2.0', ...message });
		this.child.stdin!.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
	}

	request(method: string, params: unknown): Promise<Message> {
		const id = this.nextId++;
		return new Promise((resolve) => {
			const timer = setTimeout(
				() => fail(`no answer to ${method} within ${REQUEST_TIMEOUT_MS / 1000} s`),
				REQUEST_TIMEOUT_MS,
			);
			this.pending.set(id, (message) => {
				clearTimeout(timer);
				resolve(message);
			});
			this.write({ id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		this.write({ method, params });
	}

	/** Wait for a notification that `matches` accepts, failing after `timeoutMs`. */
	waitFor(what: string, matches: (message: Message) => boolean, timeoutMs: number): Promise<Message> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => fail(`no ${what} within ${timeoutMs / 1000} s`), timeoutMs);
			this.listeners.push((message) => {
				if (matches(message)) {
					clearTimeout(timer);
					resolve(message);
				}
			});
		});
	}
}

async function talk(bin: string, cwd: string): Promise<void> {
	const child = spawn(bin, [], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
	child.stderr!.on('data', (chunk: Buffer) => {
		serverOutput.stderr += chunk.toString('utf8');
	});
	// A write to a server that is gone; the exit handler below reports why it went.
	child.stdin!.on('error', (error) => {
		serverOutput.stderr += `(stdin: ${error.message})\n`;
	});
	cleanups.push(() => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGKILL');
		}
	});
	let exitSent = false;
	const exited = new Promise<number | null>((resolve) =>
		child.on('exit', (code, signal) => {
			if (exitSent) {
				resolve(code);
			} else {
				// A moment for the last of stderr, which can arrive after the exit.
				setTimeout(() => fail(`the server ended before it was asked to: code ${code}, signal ${signal}`), 200);
			}
		}),
	);
	child.on('error', (error) => fail(`could not start ${bin}: ${error.message}`));
	const client = new Client(child);

	const init = await client.request('initialize', {
		processId: process.pid,
		rootUri: null,
		capabilities: {},
		clientInfo: { name: 'npm-pack-smoke' },
		// Not the user's cache, so a run neither reads nor leaves files there.
		initializationOptions: { schemaCacheDir: path.join(cwd, 'schemas') },
	});
	if (init.error || !init.result?.capabilities?.textDocumentSync) {
		fail(`initialize answered ${JSON.stringify(init)}`);
	}
	console.log(`initialize: ok, capabilities ${Object.keys(init.result.capabilities).join(', ')}`);
	client.notify('initialized', {});
	// A client without `workspace/configuration` pushes its settings, often only some of them: the server
	// keeps its defaults for the rest, so validation on open still runs.
	client.notify('workspace/didChangeConfiguration', { settings: { hed: { engine: { mode: 'local' } } } });

	const uri = `file://${path.join(cwd, 'task-smoke_events.json')}`;
	const text = JSON.stringify({ trial_type: { HED: { go: 'Sensory-event, Notatag-xyz' } } }, null, 2);
	const diagnostics = client.waitFor(
		'publishDiagnostics with TAG_INVALID',
		(message) =>
			message.method === 'textDocument/publishDiagnostics' &&
			message.params?.uri === uri &&
			message.params.diagnostics.some((diagnostic: any) => diagnostic.code === 'TAG_INVALID'),
		DIAGNOSTICS_TIMEOUT_MS,
	);
	client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'json', version: 1, text } });
	const published = await diagnostics;
	const found = published.params.diagnostics.find((diagnostic: any) => diagnostic.code === 'TAG_INVALID');
	console.log(`publishDiagnostics: ${found.code} "${found.message}"`);

	const shutdown = await client.request('shutdown', null);
	if (shutdown.error) {
		fail(`shutdown answered ${JSON.stringify(shutdown.error)}`);
	}
	exitSent = true;
	client.notify('exit', null);
	const timer = setTimeout(() => fail(`the server did not exit within ${EXIT_TIMEOUT_MS / 1000} s`), EXIT_TIMEOUT_MS);
	const code = await exited;
	clearTimeout(timer);
	if (code !== 0) {
		fail(`the server exited with ${code}`);
	}
	console.log('shutdown and exit: ok, status 0');
}

/** `hed-suggest` answers a query with tags. */
function suggest(binDir: string, cwd: string): void {
	const output = run(path.join(binDir, 'hed-suggest'), ['--json', 'red square'], cwd);
	const tags = (JSON.parse(output) as Record<string, string[]>)['red square'];
	if (!tags?.length) {
		fail(`hed-suggest gave no tags: ${output}`);
	}
	console.log(`hed-suggest: ok, ${tags.length} tags`);
}

/** `hed-lsp-daemon` starts to listen, and stops with status 0 on SIGTERM. */
async function daemon(binDir: string, cwd: string): Promise<void> {
	const child = spawn(path.join(binDir, 'hed-lsp-daemon'), [], {
		cwd,
		env: { ...process.env, HED_LSP_HOST: '127.0.0.1', HED_LSP_PORT: '0' },
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	cleanups.push(() => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGKILL');
		}
	});
	child.on('error', (error) => fail(`could not start hed-lsp-daemon: ${error.message}`));
	const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
	let output = '';
	const listening = new Promise<true>((resolve) => {
		for (const stream of [child.stdout!, child.stderr!]) {
			stream.on('data', (chunk: Buffer) => {
				output += chunk.toString('utf8');
				if (output.includes('"listening"')) {
					resolve(true);
				}
			});
		}
	});
	let timer = setTimeout(() => fail(`hed-lsp-daemon did not listen\n${output}`), LISTEN_TIMEOUT_MS);
	if ((await Promise.race([listening, exited])) !== true) {
		fail(`hed-lsp-daemon exited before it listened\n${output}`);
	}
	clearTimeout(timer);
	child.kill('SIGTERM');
	timer = setTimeout(() => fail(`hed-lsp-daemon did not stop on SIGTERM\n${output}`), EXIT_TIMEOUT_MS);
	const code = await exited;
	clearTimeout(timer);
	if (code !== 0) {
		fail(`hed-lsp-daemon exited with ${code}\n${output}`);
	}
	console.log('hed-lsp-daemon: ok, listened and stopped with status 0');
}

async function main(): Promise<void> {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-npm-smoke-'));
	cleanups.push(() => {
		if (keep) {
			console.log(`kept ${work}`);
		} else {
			fs.rmSync(work, { recursive: true, force: true });
		}
	});
	const binFlag = process.argv.indexOf('--bin');
	if (binFlag >= 0) {
		const command = process.argv[binFlag + 1];
		if (!command) {
			fail('--bin needs a command');
		}
		await talk(path.resolve(command), work);
		console.log('npm-pack-smoke: PASS (language server only)');
		return;
	}
	const tarball = pack(work);
	checkTarball(work, tarball);
	const bin = install(work, tarball);
	const binDir = path.dirname(bin);
	const cwd = path.join(work, 'install');
	await talk(bin, cwd);
	suggest(binDir, cwd);
	await daemon(binDir, cwd);
	console.log('npm-pack-smoke: PASS');
}

await main();
