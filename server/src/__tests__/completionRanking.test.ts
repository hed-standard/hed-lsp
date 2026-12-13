/**
 * Completion for a partial word asks the editor to query again on each keystroke, and ranks an
 * exact or starts-with name first, then semantic matches, then the other names the schema search
 * found. The semantic matches come from the exact keyword index (`home` names `Building`, `car`
 * names `Vehicle`), which needs no embedding model, so these run in CI. No mocks.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompletionItem, CompletionList } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { provideCompletionList } from '../completion.js';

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
async function complete(typed: string): Promise<CompletionList> {
	const text = `{\n\t"event": {\n\t\t"HED": "${typed}"\n\t}\n}`;
	const document = TextDocument.create(`file://${path.join(root, 'events.json')}`, 'json', 1, text);
	const line = 2;
	const character = text.split('\n')[line].indexOf(typed) + typed.length;
	return provideCompletionList(document, { line, character });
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

	it('puts a semantic match above names that only contain the word', async () => {
		const order = ranked((await complete('Sensory-event, button')).items);

		expect(order.indexOf('Press')).toBeGreaterThanOrEqual(0);
		expect(order.indexOf('Mouse-button')).toBeGreaterThan(order.indexOf('Press'));
		expect(order.indexOf('Push-button')).toBeGreaterThan(order.indexOf('Press'));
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
