/**
 * Model-gated checks of the runtime embedding path against the shipped vectors.
 *
 * They need the ~600MB model in the local cache. When it is absent they are
 * reported as skipped, never as passed. Real model and real shipped data; no mocks.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { embeddingsManager } from '../engine/embeddings.js';
import { EMBEDDING_SCHEMA_VERSION } from '../engine/schemaVersion.js';

const dataPath = path.join(__dirname, '..', '..', 'data', 'tag-embeddings.compact.json');

interface ShippedIndex {
	schemaVersion: string;
	tags: { tag: string; prefix: string; vector: number[] }[];
}

function loadShippedIndex(): ShippedIndex {
	return JSON.parse(readFileSync(dataPath, 'utf-8'));
}

function findDuplicateTags(tags: readonly { prefix: string; tag: string }[]): string[] {
	const seen = new Set<string>();
	const duplicates: string[] = [];
	for (const { prefix, tag } of tags) {
		const key = `${prefix}${tag}`;
		if (seen.has(key)) {
			duplicates.push(key);
		} else {
			seen.add(key);
		}
	}
	return duplicates;
}

describe('shipped embeddings index', () => {
	const db = loadShippedIndex();

	it('records EMBEDDING_SCHEMA_VERSION as its schemaVersion', () => {
		expect(db.schemaVersion).toBe(EMBEDDING_SCHEMA_VERSION);
	});

	it('contains no duplicate (prefix, tag) entries', () => {
		expect(findDuplicateTags(db.tags)).toEqual([]);
	});

	it('includes standard, SCORE (sc:), LANG (la:), and MOUSE (mo:) tags', () => {
		for (const prefix of ['', 'sc:', 'la:', 'mo:']) {
			const count = db.tags.filter((t) => t.prefix === prefix).length;
			expect(count, `expected non-zero tags for prefix "${prefix}"`).toBeGreaterThan(0);
		}
	});
});

function cosine(a: readonly number[], b: readonly number[]): number {
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		normA += a[i] * a[i];
		normB += b[i] * b[i];
	}
	return dot / Math.sqrt(normA * normB);
}

const suite = embeddingsManager.isModelCached() ? describe : describe.skip;

suite('runtime embeddings against the shipped vectors (model cached)', () => {
	it('embeds a tag name close to the vector stored for it', async () => {
		embeddingsManager.setEnabled(true);
		expect(await embeddingsManager.initializeModel()).toBe(true);
		const db: { tags: { tag: string; prefix: string; vector: number[] }[] } = JSON.parse(
			readFileSync(dataPath, 'utf-8'),
		);
		const stored = db.tags.find((t) => t.prefix === '' && t.tag === 'Event');
		expect(stored, 'shipped data should contain the Event tag').toBeDefined();

		const vector = await embeddingsManager.embed('event');

		// Stored document vectors are padded-batch outputs, so they differ from single-text
		// runtime vectors by a few percent; 0.9 catches wrong pooling or a wrong model.
		expect(vector).not.toBeNull();
		expect(cosine(vector ?? [], stored?.vector ?? [])).toBeGreaterThanOrEqual(0.9);
	}, 150000);

	it('gives the same vectors with two ONNX threads as with the default threads', async () => {
		const built = path.join(__dirname, '..', '..', 'out', 'engine', 'embeddings.js');
		if (!existsSync(built)) {
			throw new Error(`${built} is missing; run "bun run compile" before this test`);
		}
		const texts = ['event', 'button press', 'red square'];
		embeddingsManager.setEnabled(true);
		expect(await embeddingsManager.initializeModel()).toBe(true);
		const byDefault: number[][] = [];
		for (const text of texts) {
			byDefault.push((await embeddingsManager.embed(text)) ?? []);
		}

		// The thread count is fixed when the model loads, so the two-thread vectors come from a second
		// process that loads the same cached model with two threads, which do not spin.
		const script = `
			const { embeddingsManager } = require(${JSON.stringify(built)});
			embeddingsManager.setRuntimeOptions({ threads: 2 });
			embeddingsManager.setEnabled(true);
			(async () => {
				if (!(await embeddingsManager.initializeModel())) process.exit(2);
				const vectors = [];
				for (const text of ${JSON.stringify(texts)}) vectors.push(await embeddingsManager.embed(text));
				process.stdout.write(JSON.stringify(vectors));
			})();
		`;
		const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf-8', timeout: 120000 });

		expect(result.status).toBe(0);
		const twoThreads: number[][] = JSON.parse(result.stdout);
		expect(twoThreads).toHaveLength(texts.length);
		for (const [i, vector] of byDefault.entries()) {
			expect(vector.length).toBeGreaterThan(0);
			expect(twoThreads[i]).toHaveLength(vector.length);
			const worstDifference = Math.max(...vector.map((value, j) => Math.abs(value - twoThreads[i][j])));
			expect(worstDifference).toBeLessThanOrEqual(1e-5);
		}
	}, 150000);

	it('counts a failed embed instead of hiding it', async () => {
		const before = embeddingsManager.embedFailureCount();

		const result = await embeddingsManager.embed(undefined as unknown as string);

		expect(result).toBeNull();
		expect(embeddingsManager.embedFailureCount()).toBe(before + 1);
	});
});
