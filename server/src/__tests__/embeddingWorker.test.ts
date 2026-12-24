/**
 * Model-gated checks of the embedding worker thread: the vectors it returns are those of the
 * transformers.js pipeline run directly, as the main thread ran it before the worker existed; an embed
 * leaves the event loop free; a worker that stops fails the calls in flight and the next call starts a
 * new one; and the load reports its progress across the thread.
 *
 * They need the ~600MB model in the local cache. When it is absent they are reported as skipped,
 * never as passed. Real model, real worker, real transformers.js; no mocks.
 */

import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import type { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { DTYPE, MODEL_ID, modelCacheDir, NORMALIZE, POOLING } from '../engine/embeddingConfig.js';
import { embeddingsManager, type ProgressCallback } from '../engine/embeddings.js';
import { setLogger } from '../engine/log.js';
import { suggestBatch } from '../engine/suggestionEngine.js';
import { stopWorkerOnEveryEmbed } from './workerFaults.js';

const serverDir = path.join(__dirname, '..', '..');

/** Queries of the kinds the engine embeds: a tag name, short phrases, and one description. */
const QUERIES = [
	'event',
	'button press',
	'red square',
	'a loud bang',
	'marmoset eating',
	'the participant fixates on a cross in the center of the screen',
];

/**
 * A text long enough that one embed takes hundreds of milliseconds (about 300 ms on an Apple M-series
 * laptop with the worker, 650 to 830 ms on the main thread before it), so a blocked event loop shows.
 */
const LONG_TEXT = Array.from(
	{ length: 12 },
	(_, i) =>
		`In trial ${i} the participant pressed the left button after a red square appeared in the center of the screen, and a short tone followed.`,
).join(' ');

/**
 * The vectors of the pipeline run directly with transformers.js, the way `EmbeddingsManager` ran it on
 * the main thread before the worker. It runs in a second process, so this process loads transformers.js
 * only in the worker, as the language server and the daemon do.
 */
function directVectors(texts: string[]): number[][] {
	const script = `
		const { env, pipeline } = await import('@huggingface/transformers');
		env.cacheDir = ${JSON.stringify(modelCacheDir())};
		env.allowRemoteModels = false;
		const extractor = await pipeline('feature-extraction', ${JSON.stringify(MODEL_ID)}, { dtype: ${JSON.stringify(DTYPE)} });
		const vectors = [];
		for (const text of ${JSON.stringify(texts)}) {
			const output = await extractor(text, { pooling: ${JSON.stringify(POOLING)}, normalize: ${NORMALIZE} });
			vectors.push(Array.from(output.data).slice(0, 1024));
		}
		process.stdout.write(JSON.stringify(vectors));
	`;
	const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
		cwd: serverDir,
		encoding: 'utf-8',
		timeout: 120000,
	});
	if (result.status !== 0) {
		throw new Error(`the direct pipeline failed (status ${result.status}): ${result.stderr}`);
	}
	return JSON.parse(result.stdout);
}

/** The largest gap between ticks of a 10 ms interval while `work` runs, the gap up to its end included. */
async function largestEventLoopGap(work: () => Promise<unknown>): Promise<number> {
	let last = performance.now();
	let largest = 0;
	const ticker = setInterval(() => {
		const now = performance.now();
		largest = Math.max(largest, now - last);
		last = now;
	}, 10);
	try {
		await work();
	} finally {
		clearInterval(ticker);
	}
	return Math.max(largest, performance.now() - last);
}

/** The worker the manager runs now, read from its private field. */
function currentWorker(): Worker | null {
	return (embeddingsManager as unknown as { worker: Worker | null }).worker;
}

async function loadModel(): Promise<void> {
	embeddingsManager.setRuntimeOptions({ allowDownload: false });
	embeddingsManager.setEnabled(true);
	expect(await embeddingsManager.initializeModel()).toBe(true);
}

const suite = embeddingsManager.isModelCached() ? describe : describe.skip;

suite('embedding worker thread (model cached)', () => {
	afterEach(() => {
		embeddingsManager.setProgressCallback(null);
		embeddingsManager.setRuntimeOptions({});
	});

	it('returns the vectors of the pipeline run directly, to 1e-5', async () => {
		await loadModel();
		const viaWorker: number[][] = [];
		for (const text of QUERIES) {
			viaWorker.push((await embeddingsManager.embed(text)) ?? []);
		}

		const direct = directVectors(QUERIES);

		expect(direct).toHaveLength(QUERIES.length);
		for (const [i, vector] of viaWorker.entries()) {
			expect(vector).toHaveLength(1024);
			expect(direct[i]).toHaveLength(vector.length);
			const worstDifference = Math.max(...vector.map((value, j) => Math.abs(value - direct[i][j])));
			expect(worstDifference, QUERIES[i]).toBeLessThanOrEqual(1e-5);
		}
	}, 180000);

	it('embeds a batch as the same vectors as one text at a time', async () => {
		await loadModel();
		const batch = await embeddingsManager.embedBatch(['event', 'house']);
		const single = await embeddingsManager.embed('event');

		expect(batch).toHaveLength(2);
		expect(batch?.[0]).toHaveLength(1024);
		expect(batch?.[1]).toHaveLength(1024);
		expect(single).not.toBeNull();
		const worstDifference = Math.max(...(single ?? []).map((value, j) => Math.abs(value - (batch?.[0][j] ?? 0))));
		// A padded batch differs from a single text by a little; a wrong split by the vector length differs by far more.
		expect(worstDifference).toBeLessThan(0.05);
	}, 120000);

	it('keeps the event loop free while a text embeds', async () => {
		await loadModel();
		await embeddingsManager.embed('warm up');
		// The best of three runs, so another process that takes the processor for a moment does not fail it.
		const runs: { gap: number; took: number }[] = [];
		for (let run = 0; run < 3; run++) {
			let vector: number[] | null = null;
			const startedAt = performance.now();
			const gap = await largestEventLoopGap(async () => {
				vector = await embeddingsManager.embed(LONG_TEXT);
			});
			expect(vector).toHaveLength(1024);
			runs.push({ gap, took: performance.now() - startedAt });
		}

		const best = runs.reduce((a, b) => (b.gap < a.gap ? b : a));

		expect(best.gap, JSON.stringify(runs)).toBeLessThan(50);
		// An embed shorter than this would pass on the main thread too, so the gap would prove nothing.
		expect(best.took, JSON.stringify(runs)).toBeGreaterThan(200);
	}, 120000);

	it('fails the calls in flight when the worker stops, logs it once, and starts a new worker on the next call', async () => {
		await loadModel();
		const expected = await embeddingsManager.embed('red square');
		const worker = currentWorker();
		expect(worker).not.toBeNull();
		const errors: string[] = [];
		const previous = setLogger({ info: () => {}, error: (message) => errors.push(message) });
		try {
			const failuresBefore = embeddingsManager.embedFailureCount();
			const inFlight = embeddingsManager.embed(LONG_TEXT);
			// Not a request, so the worker throws outside a call and its thread ends, as in a crash.
			worker?.postMessage(null);

			expect(await inFlight).toBeNull();
			expect(embeddingsManager.embedFailureCount()).toBe(failuresBefore + 1);
			expect(errors).toHaveLength(1);
			expect(errors[0]).toContain('The embedding worker stopped');
			expect(embeddingsManager.isModelLoaded()).toBe(false);

			const again = await embeddingsManager.embed('red square');

			expect(currentWorker()).not.toBe(worker);
			expect(embeddingsManager.isModelLoaded()).toBe(true);
			expect(again).toEqual(expected);
			expect(errors).toHaveLength(1);
		} finally {
			setLogger(previous);
		}
	}, 120000);

	it('turns itself off when the worker stops twice with no successful embed between, not when one succeeds', async () => {
		await loadModel();
		await embeddingsManager.loadEmbeddings();
		const lines: string[] = [];
		const errors: string[] = [];
		const previous = setLogger({ info: (line) => lines.push(line), error: (line) => errors.push(line) });
		const loads = (): number => lines.filter((line) => line.includes('Loading Qwen3-Embedding model')).length;
		const restore = stopWorkerOnEveryEmbed();
		try {
			expect(await embeddingsManager.embed('red square')).toBeNull();
			expect(embeddingsManager.isAvailable()).toBe(true);
			restore();
			expect(await embeddingsManager.embed('red square')).toHaveLength(1024);
			expect(loads()).toBe(1);

			// The embed that succeeded started the count again, so it takes two more stops.
			stopWorkerOnEveryEmbed();
			expect(await embeddingsManager.embed('red square')).toBeNull();
			expect(embeddingsManager.isAvailable()).toBe(true);
			expect(await embeddingsManager.embed('red square')).toBeNull();
			expect(embeddingsManager.isAvailable()).toBe(false);
			expect(loads()).toBe(2);

			for (let i = 0; i < 5; i++) {
				expect(await embeddingsManager.embed('red square')).toBeNull();
			}
			expect(loads()).toBe(2);
			expect(errors).toHaveLength(3);
			expect(errors.at(-1)).toContain('stopped again, so semantic search is off');
		} finally {
			restore();
			setLogger(previous);
		}
	}, 120000);

	it('gives up on a worker that keeps stopping also for requests made while it is turned off', async () => {
		await loadModel();
		// An embed that succeeds starts the count of the stops anew.
		expect(await embeddingsManager.embed('red square')).toHaveLength(1024);
		embeddingsManager.setEnabled(false);
		const lines: string[] = [];
		const previous = setLogger({ info: (line) => lines.push(line), error: (line) => lines.push(line) });
		const queries = Array.from({ length: 6 }, (_, i) => `xyzzy nonsense ${i}`);
		const restore = stopWorkerOnEveryEmbed();
		try {
			await suggestBatch(queries, { schema: '8.4.0', semantic: true });

			// The model was loaded; the first stop loads it once more, and the second gives it up.
			expect(lines.filter((line) => line.includes('Loading Qwen3-Embedding model'))).toHaveLength(1);
			expect(lines.filter((line) => line.includes('The embedding worker stopped'))).toHaveLength(2);
			expect(embeddingsManager.isAvailable(true)).toBe(false);
		} finally {
			restore();
			setLogger(previous);
		}
	}, 120000);

	it('embeds nothing while it is turned off, counts no failure, and keeps the worker and its model', async () => {
		await loadModel();
		const expected = await embeddingsManager.embed('red square');
		const worker = currentWorker();
		const failures = embeddingsManager.embedFailureCount();

		embeddingsManager.setEnabled(false);
		expect(await embeddingsManager.embed('red square')).toBeNull();
		expect(await embeddingsManager.embedBatch(['red square'])).toBeNull();
		expect(embeddingsManager.embedFailureCount()).toBe(failures);
		expect(currentWorker()).toBe(worker);

		embeddingsManager.setEnabled(true);
		expect(await embeddingsManager.embed('red square')).toEqual(expected);
	}, 120000);

	it('stops the worker on shutdown without an error, and loads again with progress reported across the thread', async () => {
		await loadModel();
		const errors: string[] = [];
		const previous = setLogger({ info: () => {}, error: (message) => errors.push(message) });
		const updates: Parameters<ProgressCallback>[0][] = [];
		try {
			await embeddingsManager.shutdown();

			expect(currentWorker()).toBeNull();
			expect(embeddingsManager.isModelLoaded()).toBe(false);
			embeddingsManager.setProgressCallback((update) => updates.push(update));
			await loadModel();
		} finally {
			setLogger(previous);
		}

		expect(errors).toEqual([]);
		// With downloads off, every file comes from the cache, so the file progress is reported as loading.
		expect(updates.some((update) => update.status === 'loading' && update.progress !== undefined)).toBe(true);
		expect(updates.filter((update) => update.status === 'downloading')).toEqual([]);
		expect(updates.at(-1)?.status).toBe('ready');
	}, 120000);
});
