/**
 * Where the embedding worker is found in each layout the engine runs from: the compiled output of tsc,
 * the esbuild bundle, the packaged extension, and the TypeScript source under Vitest. Real files in
 * a temporary directory; no model needed, no mocks.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMBEDDING_WORKER_FILE, resolveWorkerPath } from '../engine/embeddings.js';

describe('resolveWorkerPath', () => {
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-worker-path-'));
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	/** Create an empty worker file in `dir`, and return its path. */
	function placeWorker(...dir: string[]): string {
		const file = path.join(root, ...dir, EMBEDDING_WORKER_FILE);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, '');
		return file;
	}

	it('finds the worker beside embeddings.js in the output of tsc', () => {
		const worker = placeWorker('server', 'out', 'engine');

		expect(resolveWorkerPath(path.join(root, 'server', 'out', 'engine'))).toBe(worker);
	});

	it('finds the worker beside server.js in the esbuild bundle, also when tsc output is there', () => {
		const worker = placeWorker('server', 'out');
		placeWorker('server', 'out', 'engine');

		expect(resolveWorkerPath(path.join(root, 'server', 'out'))).toBe(worker);
	});

	it('finds the worker beside server.js in the packaged extension, which has no out/engine', () => {
		const worker = placeWorker('extension', 'server', 'out');

		expect(resolveWorkerPath(path.join(root, 'extension', 'server', 'out'))).toBe(worker);
	});

	it('finds the compiled worker from the TypeScript source, which has none beside it', () => {
		const worker = placeWorker('server', 'out', 'engine');

		expect(resolveWorkerPath(path.join(root, 'server', 'src', 'engine'))).toBe(worker);
	});

	it('names the file beside the module when there is none, so the failed start says what is missing', () => {
		expect(resolveWorkerPath(root)).toBe(path.join(root, EMBEDDING_WORKER_FILE));
	});

	it('finds the worker of this build', () => {
		const built = resolveWorkerPath(path.join(__dirname, '..', 'engine'));

		expect(built).toBe(path.join(__dirname, '..', '..', 'out', 'engine', EMBEDDING_WORKER_FILE));
		expect(fs.existsSync(built)).toBe(true);
	});
});
