/**
 * `stopDownloads` ends a model download in flight. transformers.js fetches the model from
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DTYPE, MODEL_ID } from '../engine/embeddingConfig.js';
import { embeddingsManager } from '../engine/embeddings.js';

describe('stopping a model download', () => {
	const savedHome = process.env.HOME;
	const savedProfile = process.env.USERPROFILE;
	let home: string;
	let server: http.Server;
	let url: string;
	let requests = 0;
	let closed = 0;

	beforeAll(async () => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-download-'));
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		server = http.createServer((request, response) => {
			requests++;
			request.socket.on('close', () => {
				closed++;
			});
			// Start a large file and never finish it.
			response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000000000' });
			response.write(Buffer.alloc(1024));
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
		embeddingsManager.setRuntimeOptions({ remoteHost: url });
		embeddingsManager.setEnabled(true);
		const load = embeddingsManager.initializeModel();
		const deadline = Date.now() + 30000;
		while (requests === 0) {
			if (Date.now() > deadline) {
				throw new Error('the download never started');
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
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

	it('asks for nothing when the stop arrives before the load has reached its first download', async () => {
		// A new worker, which has to import transformers.js first; the stop arrives during that import.
		await embeddingsManager.shutdown();
		embeddingsManager.setRuntimeOptions({ remoteHost: url });
		embeddingsManager.setEnabled(true);
		const before = requests;

		const load = embeddingsManager.initializeModel();
		embeddingsManager.stopDownloads();

		expect(await load).toBe(false);
		expect(requests).toBe(before);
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
