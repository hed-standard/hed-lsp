/**
 * Model loads that download, and what ends them: `stopDownloads`, and a worker that stops. None needs
 * the model, so they run in continuous integration too. transformers.js fetches the model from
 * `env.remoteHost`, which the `remoteHost` runtime option sets on the embedding worker; here that is
 * an HTTP stand-in that starts answering every file and never finishes, which is the network
 * condition under test (allowed for network paths). The real embeddings manager and the real
 * transformers.js run; the cache is an empty temporary HOME. No mocks.
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DTYPE, MODEL_ID } from '../engine/embeddingConfig.js';
import { embeddingsManager } from '../engine/embeddings.js';
import { setLogger } from '../engine/log.js';

/** The size of each file the stand-in announces, and how much of it arrives. */
const LARGE_FILE = 1_000_000_000;
const SENT_BYTES = 1024;

/** The worker the manager runs now, read from its private field. */
function currentWorker(): Worker | null {
	return (embeddingsManager as unknown as { worker: Worker | null }).worker;
}

describe('stopping a model download', () => {
	const savedHome = process.env.HOME;
	const savedProfile = process.env.USERPROFILE;
	let home: string;
	let server: http.Server;
	let url: string;
	let requests = 0;
	let closed = 0;
	let fileSize = LARGE_FILE;
	let serveConfig = false;

	async function waitUntil(check: () => boolean, what: string): Promise<void> {
		const deadline = Date.now() + 30000;
		while (!check()) {
			if (Date.now() > deadline) {
				throw new Error(`timed out waiting for ${what}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	}

	/** Give the consent to download, as local mode does, from the stand-in. */
	function allowDownloads(): void {
		embeddingsManager.setRuntimeOptions({ remoteHost: url });
		embeddingsManager.setEnabled(true);
	}

	/** Start a load and wait until it downloads. The load is wrapped, so that awaiting this does not await it. */
	async function startDownload(): Promise<{ load: Promise<boolean> }> {
		const before = requests;
		const load = embeddingsManager.initializeModel();
		await waitUntil(() => requests > before, 'the download to start');
		return { load };
	}

	beforeAll(async () => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-download-'));
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		server = http.createServer((request, response) => {
			requests++;
			request.socket.on('close', () => {
				closed++;
			});
			// Progress is reported once the configuration and the sizes of the files are known.
			if (serveConfig && request.url?.endsWith('/config.json')) {
				response.end(JSON.stringify({ model_type: 'qwen3', architectures: ['Qwen3Model'] }));
				return;
			}
			if (serveConfig && request.headers.range) {
				response.writeHead(206, { 'Content-Range': `bytes 0-0/${fileSize}`, 'Content-Length': '1' });
				response.end('x');
				return;
			}
			// Start a file and never finish it.
			response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(fileSize) });
			response.write(Buffer.alloc(SENT_BYTES));
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	}, 60000);

	afterAll(async () => {
		embeddingsManager.setRuntimeOptions({});
		embeddingsManager.setEnabled(false);
		process.env.HOME = savedHome;
		process.env.USERPROFILE = savedProfile;
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('ends the download in flight, fails the load quietly, and allows no new download', async () => {
		allowDownloads();
		const { load } = await startDownload();
		expect(embeddingsManager.isLoading()).toBe(true);

		const stopped = Date.now();
		embeddingsManager.stopDownloads();
		expect(await load).toBe(false);
		expect(Date.now() - stopped).toBeLessThan(5000);
		expect(embeddingsManager.isLoading()).toBe(false);
		expect(embeddingsManager.isModelLoaded()).toBe(false);
		expect(embeddingsManager.isModelCacheComplete()).toBe(false);
		const deadlineClosed = Date.now() + 5000;
		while (closed < requests && Date.now() < deadlineClosed) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(closed).toBe(requests);

		// Downloads stay off: a new load asks for nothing.
		const before = requests;
		embeddingsManager.setEnabled(true);
		expect(await embeddingsManager.initializeModel()).toBe(false);
		expect(requests).toBe(before);
	}, 60000);

	// The worker here is the output of tsc, in which the stop never lands inside the import of transformers.js, so
	// this shows the outcome a caller gets, not the check in the worker that the esbuild bundle needs on Node 20.
	it('asks for nothing when the stop follows the load at once, on a worker that is still starting', async () => {
		await embeddingsManager.shutdown();
		allowDownloads();
		const before = requests;

		const load = embeddingsManager.initializeModel();
		embeddingsManager.stopDownloads();

		expect(await load).toBe(false);
		expect(requests).toBe(before);
	}, 60000);

	it('turns the telemetry of ONNX Runtime off in the environment that native code reads', async () => {
		await embeddingsManager.shutdown();
		delete process.env.ORT_DISABLE_TELEMETRY;
		allowDownloads();

		const { load } = await startDownload();

		expect(process.env.ORT_DISABLE_TELEMETRY).toBe('1');
		embeddingsManager.stopDownloads();
		expect(await load).toBe(false);
	}, 60000);

	it('starts the load over when downloads are allowed again before the stopped load has failed', async () => {
		allowDownloads();
		const first = await startDownload();
		const before = requests;

		embeddingsManager.stopDownloads();
		allowDownloads();
		const second = embeddingsManager.initializeModel();
		await waitUntil(() => requests > before, 'a new download');

		expect(embeddingsManager.isLoading()).toBe(true);
		embeddingsManager.stopDownloads();
		expect(await first.load).toBe(false);
		expect(await second).toBe(false);
	}, 60000);

	it('downloads after a stop before any worker, once downloads are allowed while the first load runs', async () => {
		// As the language server starts: it stops downloads before anything else, a request then loads the
		// model from the cache, and the client's settings allow the download before that load has failed.
		await embeddingsManager.shutdown();
		embeddingsManager.stopDownloads();
		expect(currentWorker()).toBeNull();
		embeddingsManager.setEnabled(true);
		const before = requests;

		const first = embeddingsManager.initializeModel();
		allowDownloads();
		const second = embeddingsManager.initializeModel();
		await waitUntil(() => requests > before, 'the download');

		embeddingsManager.stopDownloads();
		expect(await first).toBe(false);
		expect(await second).toBe(false);
	}, 60000);

	it('starts no worker for a stop, and downloads nothing in the load that follows it', async () => {
		await embeddingsManager.shutdown();
		allowDownloads();
		embeddingsManager.stopDownloads();
		expect(currentWorker()).toBeNull();
		const before = requests;

		expect(await embeddingsManager.initializeModel()).toBe(false);

		expect(requests).toBe(before);
	}, 60000);

	it('fails the load when the worker stops during it, logs that once, and loads on a new worker after', async () => {
		const errors: string[] = [];
		const previous = setLogger({ info: () => {}, error: (message) => errors.push(message) });
		try {
			allowDownloads();
			const { load } = await startDownload();
			const worker = currentWorker();
			expect(worker).not.toBeNull();

			// Not a request, so the worker throws outside a call and its thread ends, as in a crash.
			worker?.postMessage(null);

			expect(await load).toBe(false);
			expect(errors).toHaveLength(1);
			expect(errors[0]).toContain('The embedding worker stopped');
			expect(currentWorker()).toBeNull();
			expect(embeddingsManager.isModelLoaded()).toBe(false);

			allowDownloads();
			const again = await startDownload();
			expect(currentWorker()).not.toBeNull();
			expect(currentWorker()).not.toBe(worker);
			embeddingsManager.stopDownloads();
			expect(await again.load).toBe(false);
			expect(errors).toHaveLength(1);
		} finally {
			setLogger(previous);
		}
	}, 60000);

	it('logs a progress callback that throws, as on a closed connection, and goes on loading', async () => {
		const errors: string[] = [];
		const previous = setLogger({ info: () => {}, error: (message) => errors.push(message) });
		// The part of each file that arrives is half of it, so the progress of the download is reported.
		fileSize = 2 * SENT_BYTES;
		serveConfig = true;
		let calls = 0;
		embeddingsManager.setProgressCallback((update) => {
			if (update.progress !== undefined) {
				calls++;
				throw new Error('the connection is closed');
			}
		});
		try {
			allowDownloads();
			const { load } = await startDownload();
			await waitUntil(() => calls > 0, 'a progress report');

			expect(errors.length).toBeGreaterThan(0);
			expect(errors.every((line) => line.includes('The progress callback failed'))).toBe(true);
			expect(embeddingsManager.isLoading()).toBe(true);
			embeddingsManager.stopDownloads();
			expect(await load).toBe(false);
		} finally {
			fileSize = LARGE_FILE;
			serveConfig = false;
			embeddingsManager.setProgressCallback(null);
			setLogger(previous);
		}
	}, 60000);

	it('counts a cache as complete only when every model file is there', () => {
		const modelDir = path.join(home, '.cache', 'huggingface', 'hub', ...MODEL_ID.split('/'));
		fs.mkdirSync(path.join(modelDir, 'onnx'), { recursive: true });
		expect(embeddingsManager.isModelCached()).toBe(true);
		expect(embeddingsManager.isModelCacheComplete()).toBe(false);
		for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
			fs.writeFileSync(path.join(modelDir, file), '{}');
		}
		expect(embeddingsManager.isModelCacheComplete()).toBe(false);
		fs.writeFileSync(path.join(modelDir, 'onnx', `model_${DTYPE}.onnx.tmp.1.abc`), 'partial');
		expect(embeddingsManager.isModelCacheComplete()).toBe(false);
		fs.writeFileSync(path.join(modelDir, 'onnx', `model_${DTYPE}.onnx`), 'weights');
		expect(embeddingsManager.isModelCacheComplete()).toBe(true);
	});
});
