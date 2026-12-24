/**
 * What the extension's status bar shows for a progress message of the embedding model, decided by the
 * pure function in client/src/modelProgress.ts. The test loads the compiled client module, so it needs
 * the root `bun run compile` first, as CI runs it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

interface View {
	text: string;
	tooltip: string;
	hideAfterMs?: number;
	popup?: { severity: 'info' | 'error'; message: string };
}

interface ModelProgressModule {
	modelProgressView(
		progress: { status: string; message: string; progress?: number },
		settings: { semanticSearch: boolean; downloadAllowed: boolean },
	): View | undefined;
}

const compiled = path.join(__dirname, '..', '..', '..', 'client', 'out', 'modelProgress.js');
if (!fs.existsSync(compiled)) {
	throw new Error(`${compiled} is missing; run "bun run compile" at the repository root first`);
}
const { modelProgressView } = (await import(compiled)) as ModelProgressModule;

const LOCAL = { semanticSearch: true, downloadAllowed: true };
const REMOTE = { semanticSearch: true, downloadAllowed: false };
const OFF = { semanticSearch: false, downloadAllowed: false };
const DOWNLOADING = { status: 'downloading', message: 'Downloading model: 70%', progress: 70 };

describe('modelProgressView', () => {
	it('shows a download while it is allowed', () => {
		expect(modelProgressView(DOWNLOADING, LOCAL)?.text).toBe('$(sync~spin) HED: Downloading model: 70%');
	});

	it('shows nothing for a late download message after the switch to remote mode', () => {
		expect(modelProgressView(DOWNLOADING, REMOTE)).toBeUndefined();
	});

	it.each(['downloading', 'loading', 'ready', 'error', 'stopped'])(
		'shows nothing for a late %s message after semantic search is turned off',
		(status) => {
			expect(modelProgressView({ status, message: 'late' }, OFF)).toBeUndefined();
		},
	);

	it.each([LOCAL, REMOTE])('hides the item when a load has stopped (%o)', (settings) => {
		expect(modelProgressView({ status: 'stopped', message: 'Model download stopped' }, settings)).toBeUndefined();
	});

	it.each([LOCAL, REMOTE])('shows a cached model that loads, is ready, or fails (%o)', (settings) => {
		expect(modelProgressView({ status: 'loading', message: 'Loading cached model: 40%' }, settings)).toEqual({
			text: '$(sync~spin) HED: Loading model...',
			tooltip: 'Loading cached model: 40%',
		});
		expect(modelProgressView({ status: 'ready', message: 'Semantic search ready' }, settings)).toMatchObject({
			hideAfterMs: 5000,
			popup: { severity: 'info', message: 'HED semantic search model loaded successfully!' },
		});
		expect(modelProgressView({ status: 'error', message: 'Failed to load model: x' }, settings)?.popup).toEqual({
			severity: 'error',
			message: 'HED semantic search error: Failed to load model: x',
		});
	});
});
