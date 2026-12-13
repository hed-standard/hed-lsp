/**
 * The hover of an unknown tag lists the first suggestions of the engine that answers the document's
 * Quick Fixes. The suggestions here come from the real local engine (curated mappings and the schema
 * search, no embedding model), so these run in CI. No mocks.
 */

import { describe, expect, it } from 'vitest';
import type { MarkupContent } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { schemaManager } from '../engine/schemaManager.js';
import { suggestBatch } from '../engine/suggestionEngine.js';
import { type HoverOptions, provideHover, UNKNOWN_TAG_SUGGESTIONS } from '../hover.js';

/** The hover text with the cursor inside `word`, the HED value of a sidecar. */
async function hoverText(word: string, options?: HoverOptions): Promise<string> {
	const text = `{\n\t"event": {\n\t\t"HED": "Sensory-event, ${word}"\n\t}\n}`;
	const document = TextDocument.create('file:///hover/events.json', 'json', 1, text);
	const line = 2;
	const character = text.split('\n')[line].indexOf(word) + 1;
	const hover = await provideHover(document, { line, character }, options);
	return (hover?.contents as MarkupContent | undefined)?.value ?? '';
}

/** The local engine's suggestions for a tag, as the server asks it with no remote engine. */
async function localSuggest(tag: string): Promise<string[]> {
	const schema = await schemaManager.schemaVersionUsed();
	return (await suggestBatch([tag], { schema, top: 5, semantic: false }))[tag] ?? [];
}

describe('hover of an unknown tag', () => {
	it('lists the first suggestions of the engine', async () => {
		const suggested = await localSuggest('Arm');
		expect(suggested.length).toBeGreaterThan(UNKNOWN_TAG_SUGGESTIONS);

		const text = await hoverText('Arm', { suggest: localSuggest });

		expect(text).toContain('**Unknown Tag:** `Arm`');
		const shown = suggested.slice(0, UNKNOWN_TAG_SUGGESTIONS).map((tag) => `\`${tag}\``);
		expect(text).toContain(`**Did you mean:** ${shown.join(', ')}`);
		expect(text).not.toContain(`\`${suggested[UNKNOWN_TAG_SUGGESTIONS]}\``);
		expect(suggested[0]).toBe('Upper-extremity');
	});

	it('has no suggestion line when the engine has none or is not given', async () => {
		expect(await hoverText('Arm')).not.toContain('Did you mean');
		expect(await hoverText('Puzzlement', { suggest: localSuggest })).not.toContain('Did you mean');
	});

	it('asks the engine for nothing on a known tag, a value, or an extension', async () => {
		for (const [word, described] of [
			['Building', 'Building'],
			['Duration/3 s', 'Duration'],
			['Label/MyThing', 'Label'],
		]) {
			const asked: string[] = [];
			const text = await hoverText(word, {
				suggest: async (tag) => {
					asked.push(tag);
					return ['Building'];
				},
			});

			expect(text, word).toContain(described);
			expect(text, word).not.toContain('Unknown Tag');
			expect(text, word).not.toContain('Did you mean');
			expect(asked, word).toEqual([]);
		}
	});

	it('asks the engine about the first segment of a path with no tag in it', async () => {
		const asked: string[] = [];
		await hoverText('Arm/Gadget', {
			suggest: async (tag) => {
				asked.push(tag);
				return [];
			},
		});

		expect(asked).toEqual(['Arm']);
	});
});
