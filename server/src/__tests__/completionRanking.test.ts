/**
 * Completion for a partial word asks the editor to query again on each keystroke, and ranks an
 * exact or starts-with name first, then semantic matches, then names that only contain the word.
 * The semantic matches come from the exact keyword index (`home` names `Building`), which needs no
 * embedding model, so these run in CI. No mocks.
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
	it('puts the semantic match first when no name starts with the word', async () => {
		const list = await complete('Sensory-event, Home');

		expect(ranked(list.items)[0]).toBe('Building');
		// The semantic match survives the editor's own filter on the word typed.
		expect(list.items.find((item) => item.label === 'Building')?.filterText).toBe('Home');
	});

	it('puts names that start with the word above names that only contain it', async () => {
		const order = ranked((await complete('Sensory-event, gree')).items);

		expect(order.indexOf('Green')).toBeGreaterThanOrEqual(0);
		expect(order.indexOf('DarkGreen')).toBeGreaterThan(order.indexOf('Green'));
		expect(order.indexOf('DarkGreen')).toBeGreaterThan(order.indexOf('GreenYellow'));
	});

	it('puts an exact name first', async () => {
		expect(ranked((await complete('Sensory-event, Green')).items)[0]).toBe('Green');
	});

	it('puts semantic matches above names that only contain the word', async () => {
		const order = ranked((await complete('Sensory-event, nrem')).items);
		const firstSemantic = order.findIndex((label) => label.includes('Sleep-stage'));

		expect(firstSemantic).toBe(0);
	});
});
