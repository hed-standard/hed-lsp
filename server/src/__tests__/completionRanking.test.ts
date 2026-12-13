/**
 * Completion for a partial word asks the editor to query again on each keystroke, and ranks an
 * exact or starts-with name first, then curated and exact-keyword semantic matches, then the other
 * names the schema search found, and matches by embedding similarity alone last. The semantic matches
 * here come from the curated mappings and the exact keyword index (`home` names `Building`, `car`
 * names `Vehicle`, `arm` names `Upper-extremity`), which need no embedding model, so these run in CI. No mocks: the remote
 * queries are recorded at the `remoteSuggest` boundary, where the server would call the engine.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompletionItem, CompletionList } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { type CompletionOptions, provideCompletionList } from '../completion.js';

let root: string;
let previousLog: typeof console.log;

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-completion-rank-'));
	// Completion logs every request to the console; keep that out of the test output.
	previousLog = console.log;
	console.log = () => {};
});

afterAll(() => {
	console.log = previousLog;
	fs.rmSync(root, { recursive: true, force: true });
});

/** The completion list with the cursor right after `typed`, the end of a sidecar HED value. */
async function complete(typed: string, options?: CompletionOptions): Promise<CompletionList> {
	const text = `{\n\t"event": {\n\t\t"HED": "${typed}"\n\t}\n}`;
	const document = TextDocument.create(`file://${path.join(root, 'events.json')}`, 'json', 1, text);
	const line = 2;
	const character = text.split('\n')[line].indexOf(typed) + typed.length;
	return provideCompletionList(document, { line, character }, options);
}

/** The labels in the order an editor shows them, by `sortText`. */
function ranked(items: CompletionItem[]): string[] {
	return [...items]
		.sort((a, b) => (a.sortText ?? '').localeCompare(b.sortText ?? ''))
		.map((item) => String(item.label));
}

describe('completion list for a partial word', () => {
	it('is incomplete, so the editor asks again as the word grows', async () => {
		const list = await complete('Sensory-event, Hom');

		expect(list.isIncomplete).toBe(true);
	});

	it('is complete after a comma, where the editor filters the list it has', async () => {
		const list = await complete('Sensory-event, ');

		expect(list.items.length).toBeGreaterThan(0);
		expect(list.isIncomplete).toBe(false);
	});

	it('is complete for the children of a tag', async () => {
		const list = await complete('Sensory-event, Item/');

		expect(list.items.length).toBeGreaterThan(0);
		expect(list.isIncomplete).toBe(false);
	});
});

describe('completion ranking for a partial word', () => {
	it('ranks exact, starts-with, semantic, then other names', async () => {
		const order = ranked((await complete('Sensory-event, car')).items);
		const at = (label: string) => {
			const index = order.indexOf(label);
			expect(index, `${label} offered`).toBeGreaterThanOrEqual(0);
			return index;
		};

		expect(at('Car')).toBe(0);
		expect(at('Cart')).toBeLessThan(at('Vehicle'));
		expect(at('Vehicle')).toBeLessThan(at('sc:ECG-bradycardia'));
	});

	it('ranks curated matches in their mapping order, above names that only contain the word', async () => {
		const order = ranked((await complete('Sensory-event, button')).items);

		expect(order.slice(0, 3)).toEqual(['Mouse-button', 'Push-button', 'Press']);
	});

	it('puts the curated match first, then names with the word as a word, then names containing it', async () => {
		const order = ranked((await complete('Sensory-event, Arm')).items);
		const at = (label: string) => {
			const index = order.indexOf(label);
			expect(index, `${label} offered`).toBeGreaterThanOrEqual(0);
			return index;
		};

		expect(order[0]).toBe('Upper-extremity');
		expect(at('Upper-arm')).toBeLessThan(at('Forearm'));
		expect(at('Upper-arm')).toBeLessThan(at('Alarm-sound'));
		// A match by embedding similarity alone, when the model is loaded, ranks below every name.
		for (const guess of ['Animal', 'Move', 'Sweet']) {
			const index = order.indexOf(guess);
			expect(index === -1 || index > at('Forearm'), `${guess} below Forearm`).toBe(true);
		}
	});

	it('puts the semantic match first when no name starts with the word', async () => {
		expect(ranked((await complete('Sensory-event, Home')).items)[0]).toBe('Building');
	});

	it('ranks a library tag by its name after the prefix', async () => {
		expect(ranked((await complete('Sensory-event, Sleep-stage-N1')).items)[0]).toBe('sc:Sleep-stage-N1');
		const run = ranked((await complete('Sensory-event, run')).items);
		expect(run.indexOf('sc:Runs-of-rapid-spikes')).toBeGreaterThanOrEqual(0);
		expect(run.indexOf('sc:Runs-of-rapid-spikes')).toBeLessThan(run.indexOf('Time-block'));
	});

	it('gives every item the word as its filter text, so the editor keeps the server order', async () => {
		for (const typed of ['building', 'Home', 'car']) {
			const items = (await complete(`Sensory-event, ${typed}`)).items;

			expect(items.length).toBeGreaterThan(0);
			expect(items.every((item) => item.filterText === typed)).toBe(true);
		}
		// Typed in lower case, the exact name still ranks first.
		expect(ranked((await complete('Sensory-event, building')).items)[0]).toBe('Building');
	});
});

describe('remote semantic queries for a partial word', () => {
	/** The words completion sends to the remote engine while `typed` is completed. */
	async function remoteQueries(typed: string): Promise<string[]> {
		const queries: string[] = [];
		await complete(`Sensory-event, ${typed}`, {
			remoteSuggest: async (query) => {
				queries.push(query);
				return [];
			},
		});
		return queries;
	}

	it('asks from the third character of a word that is no tag name', async () => {
		expect(await remoteQueries('Ho')).toEqual([]);
		expect(await remoteQueries('Hom')).toEqual(['Hom']);
	});

	it('ranks a name the engine suggests as the engine does', async () => {
		const order = ranked(
			(await complete('Sensory-event, Arm', { remoteSuggest: async () => ['Upper-extremity', 'Forearm'] })).items,
		);

		expect(order.slice(0, 2)).toEqual(['Upper-extremity', 'Forearm']);
		expect(order.indexOf('Upper-arm')).toBeGreaterThan(1);
	});

	it('ranks the engine answers after the curated matches, not among them by name', async () => {
		const order = ranked((await complete('Sensory-event, Arm', { remoteSuggest: async () => ['Alarm-sound'] })).items);

		expect(order.slice(0, 2)).toEqual(['Upper-extremity', 'Alarm-sound']);
	});

	it('does not ask for a word that is already a tag name, with or without its library prefix', async () => {
		expect(await remoteQueries('Car')).toEqual([]);
		expect(await remoteQueries('Sleep-stage-N1')).toEqual([]);
	});
});
