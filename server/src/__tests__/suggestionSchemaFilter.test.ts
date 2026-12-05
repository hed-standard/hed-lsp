/**
 * Suggestions are checked against the requested schema: a semantic match keeps its library prefix
 * (#70), a match that the requested schema lacks is dropped (#71), and neither a keyword target that
 * the schema lacks nor a value child written as `<term>-#` is suggested (#88). Every check runs real
 * queries through the real engine and judges the result with `validate`. The semantic cases need the
 * embedding model, so they run only where it is cached and skip in CI. No mocks.
 */

// cspell:ignore triphasic

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { embeddingsManager, findSuggestions, type LogSink, setLogger, validate } from '../engine/index.js';

const FULL = '8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0';
const SCORE = '8.5.0,sc:score_2.2.0';

/**
 * The suggestions that `validate` rejects on their own under the schema, each with its error codes.
 * Codes in `ignore` do not count.
 */
async function rejected(tags: string[], schema: string, ignore: string[] = []): Promise<string[]> {
	const out: string[] = [];
	for (const tag of tags) {
		const errors = (await validate(tag, { schema })).filter(
			(issue) => issue.level === 'error' && !ignore.includes(issue.hedCode),
		);
		if (errors.length > 0) {
			out.push(`${tag} (${errors.map((issue) => issue.hedCode).join(', ')})`);
		}
	}
	return out;
}

/** Suggestions that name a value child as `<term>-#`. */
function valueChildForms(tags: string[]): string[] {
	return tags.filter((tag) => tag.endsWith('-#'));
}

describe('suggestions without semantic search', () => {
	it.each(['button press', 'eye blink'])('only names tags that validate alone under 8.5.0: %s', async (query) => {
		const { suggestions } = await findSuggestions(query, { schema: '8.5.0', top: 10 });

		expect(suggestions.length).toBeGreaterThan(0);
		expect(await rejected(suggestions, '8.5.0')).toEqual([]);
	});

	it('drops the keyword targets that 8.5.0 lacks', async () => {
		const buttons = (await findSuggestions('button press', { schema: '8.5.0', top: 10 })).suggestions;
		const eyes = (await findSuggestions('eye blink', { schema: '8.5.0', top: 10 })).suggestions;

		expect(buttons).toContain('Mouse-button');
		expect(buttons).not.toContain('Button');
		expect(buttons).not.toContain('Response-button');
		expect(eyes).toContain('Eye');
		expect(eyes).not.toContain('Eyes');
	});

	it('suggests a value-taking SCORE term itself, never its -# child', async () => {
		const { suggestions } = await findSuggestions('photic stimulation', { schema: SCORE, top: 10 });

		expect(suggestions).toContain('sc:Intermittent-photic-stimulation');
		expect(valueChildForms(suggestions)).toEqual([]);
		expect(await rejected(suggestions, SCORE)).toEqual([]);
	});
});

describe.skipIf(!embeddingsManager.isModelCached())('semantic suggestions against the requested schema', () => {
	let previousSink: LogSink;

	beforeAll(async () => {
		previousSink = setLogger({ info: () => {}, error: () => {} });
		embeddingsManager.setRuntimeOptions({ allowDownload: false });
		embeddingsManager.setEnabled(true);
		expect(await embeddingsManager.loadEmbeddings()).toBe(true);
		expect(await embeddingsManager.initializeModel()).toBe(true);
	}, 120000);

	afterAll(() => {
		embeddingsManager.setEnabled(false);
		embeddingsManager.setRuntimeOptions({});
		setLogger(previousSink);
	});

	/** The suggestions that only the semantic step contributed: those absent when it does not run. */
	async function semanticOnly(query: string, schema: string, top: number): Promise<string[]> {
		const without = (await findSuggestions(query, { schema, top, semantic: false })).suggestions;
		const result = await findSuggestions(query, { schema, top, semantic: true });
		expect(result.semanticStep).toBe('ran');
		return result.suggestions.filter((tag) => !without.includes(tag));
	}

	// The index ranks SCORE tags such as sc:Sharp-wave among its matches for this query.
	const SCORE_QUERY = 'triphasic waves';

	it('keeps the sc: prefix of a SCORE match, in a form validate accepts', async () => {
		const library = (await semanticOnly(SCORE_QUERY, FULL, 10)).filter((tag) => tag.startsWith('sc:'));

		expect(library.length).toBeGreaterThan(0);
		expect(await rejected(library, FULL)).toEqual([]);
	}, 60000);

	it('returns no SCORE tag for a request under 8.4.0, and every tag it returns validates there', async () => {
		const { suggestions } = await findSuggestions(SCORE_QUERY, { schema: '8.4.0', top: 10, semantic: true });

		expect(suggestions.filter((tag) => tag.includes(':'))).toEqual([]);
		expect(await rejected(suggestions, '8.4.0')).toEqual([]);
	}, 60000);

	it('writes a SCORE match with the prefix the request gives SCORE', async () => {
		const schema = '8.5.0,xs:score_2.2.0';
		const semantic = await semanticOnly(SCORE_QUERY, schema, 10);

		expect(semantic.filter((tag) => tag.startsWith('xs:')).length).toBeGreaterThan(0);
		expect(semantic.filter((tag) => tag.startsWith('sc:'))).toEqual([]);
		expect(await rejected(semantic, schema)).toEqual([]);
	}, 60000);

	it('returns a match that exists only in 8.5.0 under 8.5.0, and not under 8.4.0', async () => {
		const query = 'localized channel artifact';
		const newTag = 'Localized-channel-artifact';
		// The tag was added in 8.5.0 and is the index's best match for the query. The schema search finds
		// many other artifacts first, so top is large enough for the semantic step to run.
		expect((await embeddingsManager.findSimilar(query, 10))[0].tag).toBe(newTag);
		const top = 40;

		expect((await findSuggestions(query, { schema: '8.5.0', top, semantic: true })).suggestions).toContain(newTag);
		const old = await findSuggestions(query, { schema: '8.4.0', top, semantic: true });
		expect(old.semanticStep).toBe('ran');
		expect(old.suggestions).not.toContain(newTag);
		// Delay is in 8.4.0 and is a fair suggestion, but it needs a value, so alone it does not validate.
		expect(await rejected(old.suggestions, '8.4.0', ['TAG_REQUIRES_CHILD'])).toEqual([]);
	}, 60000);

	it.each(['button press', 'eye blink'])(
		'only names tags that validate alone under 8.5.0: %s',
		async (query) => {
			const { suggestions } = await findSuggestions(query, { schema: '8.5.0', top: 10, semantic: true });

			expect(suggestions.length).toBeGreaterThan(0);
			expect(await rejected(suggestions, '8.5.0')).toEqual([]);
		},
		60000,
	);

	it.each([
		['photic stimulation', SCORE],
		[SCORE_QUERY, FULL],
	])(
		'suggests no -# form for %s under %s',
		async (query, schema) => {
			const { suggestions } = await findSuggestions(query, { schema, top: 20, semantic: true });

			expect(suggestions.length).toBeGreaterThan(0);
			expect(valueChildForms(suggestions)).toEqual([]);
			expect(await rejected(suggestions, schema)).toEqual([]);
		},
		60000,
	);
});
