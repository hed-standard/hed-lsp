/**
 * The cut that decides which similarities count in `findSimilar`. The last test needs the Qwen3
 * embedding model in the local cache; it never downloads it, and is skipped where it is not cached
 * (as in CI). No mocks.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { embeddingsManager, similarityCut } from '../engine/embeddings.js';

describe('similarityCut', () => {
	/** 0.00 to 0.99 in steps of 0.01, in ascending order. */
	const similarities = Array.from({ length: 100 }, (_, i) => i / 100);

	it('keeps the fixed thresholds with the absolute cut, whatever the similarities', () => {
		expect(similarityCut(similarities, 'absolute')).toEqual({ keyword: 0.6, tag: 0.5 });
	});

	it('takes the 95th percentile and a margin above it with the relative cut', () => {
		const cut = similarityCut(similarities, 'relative');

		expect(cut.keyword).toBe(0.94);
		expect(cut.tag).toBeCloseTo(0.98, 10);
	});

	it('moves the relative cut with the level of the similarities', () => {
		const lower = similarityCut(similarities, 'relative');
		const higher = similarityCut(
			similarities.map((similarity) => similarity + 0.3),
			'relative',
		);

		expect(higher.keyword - lower.keyword).toBeCloseTo(0.3, 10);
		expect(higher.tag - lower.tag).toBeCloseTo(0.3, 10);
	});

	it('falls back to the fixed thresholds when there are no tags', () => {
		expect(similarityCut([], 'relative')).toEqual({ keyword: 0.6, tag: 0.5 });
	});
});

describe('findSimilar with the embedding model loaded', () => {
	let modelLoaded = false;

	beforeAll(async () => {
		embeddingsManager.setRuntimeOptions({ allowDownload: false });
		embeddingsManager.setEnabled(true);
		modelLoaded = await embeddingsManager.initializeModel();
	}, 120_000);

	afterAll(() => {
		embeddingsManager.setEnabled(false);
	});

	it('uses the absolute cut unless asked for the relative one', async (context) => {
		if (!modelLoaded) {
			context.skip();
		}
		const query = 'start of a right perturbation';
		const byDefault = await embeddingsManager.findSimilar(query, 10);

		expect(byDefault).toEqual(await embeddingsManager.findSimilar(query, 10, 'raw', 'absolute'));
		expect(byDefault).not.toEqual(await embeddingsManager.findSimilar(query, 10, 'raw', 'relative'));
	}, 120_000);
});
