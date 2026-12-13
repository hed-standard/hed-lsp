/**
 * A match by embedding similarity alone ranks below every tag name. For `arm` the model scores
 * `Animal`, `Move` and `Sweet` near the cap, so they would otherwise lead the list. This needs the
 * Qwen3 embedding model in the local cache; it never downloads it, and is skipped where it is not
 * cached (as in CI). It runs in its own file, since a loaded model changes the remote path that the
 * other completion tests exercise. No mocks.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { provideCompletionList } from '../completion.js';
import { embeddingsManager } from '../engine/embeddings.js';

let root: string;
let modelLoaded = false;
let previousLog: typeof console.log;

beforeAll(async () => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-completion-embedding-'));
	previousLog = console.log;
	console.log = () => {};
	embeddingsManager.setRuntimeOptions({ allowDownload: false });
	embeddingsManager.setEnabled(true);
	modelLoaded = await embeddingsManager.initializeModel();
}, 120_000);

afterAll(() => {
	console.log = previousLog;
	embeddingsManager.setEnabled(false);
	fs.rmSync(root, { recursive: true, force: true });
});

describe('completion with the embedding model loaded', () => {
	it('ranks embedding-only matches below every name', async (context) => {
		if (!modelLoaded) {
			context.skip();
		}
		const text = '{\n\t"event": {\n\t\t"HED": "Sensory-event, Arm"\n\t}\n}';
		const document = TextDocument.create(`file://${path.join(root, 'events.json')}`, 'json', 1, text);
		const character = text.split('\n')[2].indexOf('Arm') + 'Arm'.length;
		const items = (await provideCompletionList(document, { line: 2, character })).items;
		const guesses = items.filter((item) => item.sortText?.startsWith('5-'));
		const names = items.filter((item) => /^[0134]-/.test(item.sortText ?? ''));

		expect(guesses.length, 'the model offers embedding-only matches for arm').toBeGreaterThan(0);
		const lastName =
			names
				.map((item) => item.sortText ?? '')
				.sort()
				.at(-1) ?? '';
		for (const guess of guesses) {
			expect((guess.sortText ?? '') > lastName, `${guess.label} below every name`).toBe(true);
		}
		const first = [...items].sort((a, b) => (a.sortText ?? '').localeCompare(b.sortText ?? ''))[0];
		expect(first?.label).toBe('Upper-extremity');
	}, 120_000);
});
