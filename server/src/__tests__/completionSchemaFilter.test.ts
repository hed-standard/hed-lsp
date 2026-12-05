/**
 * Editor completion checks its semantic matches against the document's schema, as the suggestion
 * engine does: a library match keeps the prefix the document gives its library, a match the schema
 * lacks is dropped, and no `<term>-#` form is offered. The semantic matches here come from the exact
 * keyword index (`nrem` names SCORE sleep stages), which needs no embedding model, so these run in
 * CI. Each document's schema comes from a real `dataset_description.json` in a temporary directory.
 * No mocks.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { provideCompletions, staticMappingMatches } from '../completion.js';
import { schemaManager } from '../engine/schemaManager.js';
import { semanticSuggestion } from '../engine/suggestionEngine.js';

let root: string;
let previousLog: typeof console.log;

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-completion-schema-'));
	// Completion logs every request to the console; keep that out of the test output.
	previousLog = console.log;
	console.log = () => {};
});

afterAll(() => {
	console.log = previousLog;
	fs.rmSync(root, { recursive: true, force: true });
});

/**
 * The completion labels for `word` typed as a sidecar value, in a dataset whose
 * `dataset_description.json` names `hedVersion`, or in no dataset when it is undefined.
 */
async function labels(word: string, hedVersion?: string): Promise<string[]> {
	const dir = fs.mkdtempSync(path.join(root, 'dataset-'));
	if (hedVersion !== undefined) {
		fs.writeFileSync(path.join(dir, 'dataset_description.json'), JSON.stringify({ HEDVersion: hedVersion }));
	}
	const text = `{\n\t"event": {\n\t\t"HED": "${word}"\n\t}\n}`;
	const document = TextDocument.create(`file://${path.join(dir, 'events.json')}`, 'json', 1, text);
	const line = 2;
	const character = text.split('\n')[line].indexOf(word) + word.length;
	const items = await provideCompletions(document, { line, character });
	return items.map((item) => String(item.label));
}

describe('completion semantic matches against the document schema', () => {
	it('offers SCORE matches with the sc: prefix when the document loads SCORE as sc:', async () => {
		expect(await labels('nrem', '8.4.0,sc:score_2.1.0')).toContain('sc:Sleep-stage-N1');
	});

	it('offers SCORE matches with the prefix the document gives SCORE', async () => {
		const offered = await labels('nrem', '8.4.0,xs:score_2.1.0');

		expect(offered).toContain('xs:Sleep-stage-N1');
		expect(offered.filter((label) => label.startsWith('sc:'))).toEqual([]);
	});

	it('offers no SCORE match when the document does not load SCORE', async () => {
		const offered = await labels('nrem', '8.4.0,la:lang_1.1.0');

		expect(offered.filter((label) => label.includes('Sleep-stage'))).toEqual([]);
	});

	it('offers a value-taking term, not its -# child, from the schema search', async () => {
		const offered = await labels('RGB-re');

		expect(offered).toContain('RGB-red');
		expect(offered.filter((label) => label.endsWith('-#'))).toEqual([]);
	});
});

describe('static keyword matches checked against a schema', () => {
	it('drop the keyword targets that 8.5.0 lacks', async () => {
		const schemas = await schemaManager.getSchema('8.5.0');
		const checked = staticMappingMatches('button').map((match) => semanticSuggestion(schemas, match));

		expect(checked).toEqual([undefined, undefined, 'Mouse-button']);
	});
});
