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
