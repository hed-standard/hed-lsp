/**
 * Issues about a library tag carry the range of the whole tag as written, prefix included. The
 * validator names such a tag without its prefix (`Nonexistent-tag` for `la:Nonexistent-tag`) and
 * gives no bounds, so the engine finds the tag in the string. Real strings, validated by the real
 * engine against the schemas bundled with hed-validator (8.4.0, SCORE 2.1.0, LANG 1.1.0), so the
 * tests run offline, and once through the daemon, which shares the engine. No mocks.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validate } from '../engine/index.js';
import { postJson, type RunningDaemon, startDaemon } from './daemonHarness.js';

const LANG = '8.4.0,la:lang_1.1.0';
const SCORE = '8.4.0,sc:score_2.1.0';
const LG = '8.4.0,lg:lang_1.1.0';

/** The text each issue marks, by code, in order. */
async function marked(hed: string, schema: string): Promise<[string, string | null][]> {
	const issues = await validate(hed, { schema });
	return issues.map((issue) => [issue.hedCode, issue.bounds ? hed.slice(issue.bounds[0], issue.bounds[1]) : null]);
}

describe('bounds of issues about prefixed tags', () => {
	it('marks a prefixed tag the schema lacks, prefix included', async () => {
		expect(await marked('la:Word, la:Nonexistent-tag', LANG)).toEqual([['TAG_INVALID', 'la:Nonexistent-tag']]);
		expect(await marked('sc:Nonexistent-tag, sc:Modulator', SCORE)).toEqual([['TAG_INVALID', 'sc:Nonexistent-tag']]);
	});

	it('marks it inside a group, and with a prefix that is not the usual one', async () => {
		const hed = 'lg:Word, (lg:Bogus-thing, Red)';
		const issues = await validate(hed, { schema: LG });
		expect(issues.map((issue) => issue.hedCode)).toEqual(['TAG_INVALID']);
		expect(issues[0].bounds).toEqual([10, 24]);
		expect(hed.slice(10, 24)).toBe('lg:Bogus-thing');
	});

	it('marks each of two occurrences of the same tag once', async () => {
		const hed = 'la:Nonexistent-tag, (la:Nonexistent-tag, Red)';
		const issues = await validate(hed, { schema: LANG });
		expect(issues.map((issue) => issue.bounds)).toEqual([
			[0, 18],
			[21, 39],
		]);
	});

	it('keeps the range of a tag without a prefix', async () => {
		expect(await marked('Sensory-event, Bogus-press', LANG)).toEqual([['TAG_INVALID', 'Bogus-press']]);
		// The same text as a value inside another tag is not the tag.
		const hed = 'Label/Bogus-tag, Bogus-tag';
		const issues = await validate(hed, { schema: LANG });
		expect(issues.map((issue) => [issue.hedCode, issue.bounds])).toEqual([['TAG_INVALID', [17, 26]]]);
	});
});

describe('issues that name a tag that occurs more than once, or not as a tag', () => {
	it('marks the invalid bare tag, not a valid prefixed tag of the same name', async () => {
		expect(await marked('la:Noun, Noun', LANG)).toEqual([['TAG_INVALID', 'Noun']]);
		expect(await validate('la:Noun, Noun', { schema: LANG })).toMatchObject([{ bounds: [9, 13] }]);
		expect(await validate('Noun, la:Noun', { schema: LANG })).toMatchObject([{ bounds: [0, 4] }]);
		expect(await validate('Item/Noun, la:Noun, Noun', { schema: LANG })).toMatchObject([{ bounds: [20, 24] }]);
		expect(await validate('la:Noun, (Red, Noun)', { schema: LANG })).toMatchObject([{ bounds: [15, 19] }]);
	});

	it('gives issues of different codes about the same name their own tags', async () => {
		const issues = await validate('xx:Bogus-x, Bogus-x', { schema: LANG });
		expect(issues.map((issue) => [issue.hedCode, issue.bounds])).toEqual([
			['TAG_NAMESPACE_PREFIX_INVALID', [0, 10]],
			['TAG_INVALID', [12, 19]],
		]);
		// Each unknown prefix marks the tag with that prefix.
		const prefixes = await validate('xx:Bogus-x, yy:Bogus-x', { schema: LANG });
		expect(prefixes.map((issue) => [issue.hedCode, issue.bounds])).toEqual([
			['TAG_NAMESPACE_PREFIX_INVALID', [0, 10]],
			['TAG_NAMESPACE_PREFIX_INVALID', [12, 22]],
		]);
	});

	it('never takes text inside a value for a tag', async () => {
		expect(await validate('Description/note la:Bogus-x, la:Bogus-x', { schema: LANG })).toMatchObject([
			{ hedCode: 'TAG_INVALID', bounds: [29, 39] },
		]);
		expect(await validate('Description/a Bogus-x here, Bogus-x', { schema: LANG })).toMatchObject([
			{ hedCode: 'TAG_INVALID', bounds: [28, 35] },
		]);
	});

	it('keeps the occurrence that gives the issue alone, and gives no bounds when none or several do', async () => {
		// The bare Duration lacks its value; Duration/2 s is fine.
		expect(await validate('Duration, Duration/2 s', { schema: '8.4.0' })).toMatchObject([
			{ hedCode: 'TAG_REQUIRES_CHILD', bounds: [0, 8] },
		]);
		// Neither Event-context is wrong alone; which one breaks uniqueness cannot be told, so no guess.
		const issues = await validate('Event-context, (Event-context, Red)', { schema: '8.4.0' });
		expect(issues.map((issue) => [issue.hedCode, issue.bounds])).toEqual([['TAG_NOT_UNIQUE', undefined]]);
	});

	it('gives no bounds, without throwing, when the named tag is not a tag of the string', async () => {
		for (const hed of ['la:Word/Bogus-x', 'Item/Bogus-x']) {
			const issues = await validate(hed, { schema: LANG });
			expect(issues.length, hed).toBeGreaterThan(0);
			expect(issues.every((issue) => issue.bounds === undefined)).toBe(true);
		}
	});
});

describe('the daemon, which shares the engine', () => {
	let daemon: RunningDaemon;

	beforeAll(async () => {
		daemon = await startDaemon({ HED_LSP_SCHEMAS: `8.4.0;${LANG}` });
	}, 60000);

	afterAll(async () => {
		await daemon?.stop();
	});

	it('returns the range of the prefixed tag', async () => {
		const hed = '(la:Word, la:Nonexistent-tag)';
		const reply = await postJson(daemon.url, '/v1/validate', { strings: [hed], schema: LANG });
		expect(reply.status).toBe(200);
		const issue = reply.json.results[0].issues[0];
		expect(issue.code).toBe('TAG_INVALID');
		expect(hed.slice(issue.bounds[0], issue.bounds[1])).toBe('la:Nonexistent-tag');
	}, 60000);
});
