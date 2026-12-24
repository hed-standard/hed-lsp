/**
 * Tests for the language server's disk cache of schema files: the directory it picks from the
 * client's initialization options or the home directory, and a schema it fetched once loading again
 * through a GitHub outage, and the compiled server filling the directory when a document opens (run
 * `bun run compile` first).
 *
 * The outage test fetches real schema files from GitHub once, through the install the language
 * server runs at initialization, then refuses every request with an HTTP fixture, the only stand-in
 * used. hed-validator fetches a fixed `raw.githubusercontent.com` URL, so no fixture server can
 * serve the files instead. No mocks.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-languageserver/node';
import { LANGUAGE_SERVER_SCHEMA_TIMEOUT_MS, languageServerSchemaCacheDir } from '../engine/schemaFileCache.js';
import { persistLanguageServerDownloads, SchemaManager } from '../engine/schemaManager.js';
import { defaultSettings } from '../types.js';

/** An HTTP fixture that refuses every request, as fetch does when the network is down. */
const refuseAll: typeof fetch = async (input) => {
	throw new TypeError(`fetch failed: refused by the test fixture for ${String(input)}`);
};

/** One directory for the whole file, removed after its last test. */
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-lsp-cache-'));

afterAll(() => {
	fs.rmSync(SCRATCH, { recursive: true, force: true });
});

/** The version completion loads for a document whose dataset pins `8.3.0`: the bundled 8.3.0 with the current libraries. */
function composed(standard: string): string {
	const manager = new SchemaManager();
	manager.setCurrentVersion(standard);
	return manager.getCurrentVersion();
}

describe('the language server schema cache directory', () => {
	const savedHome = process.env.HOME;

	afterEach(() => {
		process.env.HOME = savedHome;
	});

	it('honors an absolute initializationOptions.schemaCacheDir', () => {
		const dir = path.join(SCRATCH, 'storage', 'schemas');

		expect(languageServerSchemaCacheDir({ schemaCacheDir: dir })).toBe(dir);
	});

	it('falls back to ~/.cache/hed-lsp/schemas without a usable schemaCacheDir', () => {
		const home = fs.mkdtempSync(path.join(SCRATCH, 'home-'));
		process.env.HOME = home;
		const expected = path.join(home, '.cache', 'hed-lsp', 'schemas');

		expect(languageServerSchemaCacheDir(undefined)).toBe(expected);
		expect(languageServerSchemaCacheDir(null)).toBe(expected);
		expect(languageServerSchemaCacheDir({})).toBe(expected);
		expect(languageServerSchemaCacheDir({ schemaCacheDir: 'relative/schemas' })).toBe(expected);
		expect(languageServerSchemaCacheDir({ schemaCacheDir: 42 })).toBe(expected);
	});

	it('takes USERPROFILE when HOME is empty', () => {
		const profile = path.join(SCRATCH, 'profile');

		expect(languageServerSchemaCacheDir(undefined, { HOME: '', USERPROFILE: profile })).toBe(
			path.join(profile, '.cache', 'hed-lsp', 'schemas'),
		);
	});

	it('times a fetch out after the daemon default of 60 seconds', () => {
		expect(LANGUAGE_SERVER_SCHEMA_TIMEOUT_MS).toBe(60_000);
	});
});

describe('the language server schema cache through a GitHub outage', () => {
	const realFetch = globalThis.fetch;
	const savedHome = process.env.HOME;
	const version = composed('8.3.0');
	let home: string;
	let defaultDir: string;
	const logs: string[] = [];

	beforeAll(async () => {
		// The default directory, under a temporary HOME, as a client without global storage gets it.
		home = fs.mkdtempSync(path.join(SCRATCH, 'home-'));
		process.env.HOME = home;
		defaultDir = path.join(home, '.cache', 'hed-lsp', 'schemas');
		const { dir, undo } = persistLanguageServerDownloads(undefined, (line) => logs.push(line));
		try {
			expect(dir).toBe(defaultDir);
			await new SchemaManager().getSchema(version);
		} finally {
			undo();
		}
	}, 120_000);

	afterEach(() => {
		globalThis.fetch = realFetch;
		process.env.HOME = savedHome;
	});

	it('kept the fetched library files whole in the default directory', () => {
		const names = fs.readdirSync(defaultDir).sort();

		expect(names).toContain('HED_score_2.2.0.xml');
		expect(names).toContain('HED_lang_1.2.0.xml');
		expect(names.filter((name) => name.endsWith('.tmp'))).toEqual([]);
		expect(fs.readFileSync(path.join(defaultDir, 'HED_score_2.2.0.xml'), 'utf-8')).toMatch(/<\/HED>\s*$/);
		expect(logs).toEqual([]);
	});

	it('loads the schema from disk in a later session when every request is refused', async () => {
		globalThis.fetch = refuseAll;
		// Without the cache the refused fetch fails the load.
		await expect(new SchemaManager().getSchema(version)).rejects.toThrow();

		process.env.HOME = home;
		const { undo } = persistLanguageServerDownloads(undefined, (line) => logs.push(line));
		try {
			expect(await new SchemaManager().schemaVersionUsed(version)).toBe(version);
		} finally {
			undo();
		}
		expect(globalThis.fetch).toBe(refuseAll);
	});

	it('loads the schema when the directory cannot be written, and logs the first write failure only', async () => {
		// A file where the directory should be: every write fails, and each load still succeeds.
		const blocked = path.join(SCRATCH, 'blocked');
		fs.writeFileSync(blocked, '');
		const failures: string[] = [];
		const { dir, undo } = persistLanguageServerDownloads({ schemaCacheDir: path.join(blocked, 'schemas') }, (line) =>
			failures.push(line),
		);
		try {
			expect(dir).toBe(path.join(blocked, 'schemas'));
			expect(await new SchemaManager().schemaVersionUsed(version)).toBe(version);
			expect(await new SchemaManager().schemaVersionUsed('8.3.0,sc:score_2.2.0')).toBe('8.3.0,sc:score_2.2.0');
		} finally {
			undo();
		}
		expect(failures).toHaveLength(1);
		expect(failures[0]).toContain('not kept on disk');
	}, 120_000);
});

describe('the compiled language server', () => {
	it('fills schemaCacheDir when a HED document opens, before any completion or validation', async () => {
		const serverEntry = path.join(__dirname, '..', '..', 'out', 'server.js');
		if (!fs.existsSync(serverEntry)) {
			throw new Error(`${serverEntry} is missing; run "bun run compile" before this test`);
		}
		const dataset = fs.mkdtempSync(path.join(SCRATCH, 'dataset-'));
		fs.writeFileSync(
			path.join(dataset, 'dataset_description.json'),
			JSON.stringify({ Name: 'warm', BIDSVersion: '1.9.0', HEDVersion: '8.3.0' }),
		);
		const schemaCacheDir = path.join(dataset, 'storage', 'schemas');
		const child = spawn(process.execPath, [serverEntry, '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'] });
		const connection = createMessageConnection(
			new StreamMessageReader(child.stdout),
			new StreamMessageWriter(child.stdin),
		);
		connection.listen();
		try {
			await connection.sendRequest('initialize', {
				processId: null,
				rootUri: null,
				capabilities: {},
				initializationOptions: { schemaCacheDir },
			});
			connection.sendNotification('initialized', {});
			// Validation is off, so only the load at open can ask for the schema.
			connection.sendNotification('workspace/didChangeConfiguration', {
				settings: { hed: { ...defaultSettings, validateOnChange: false } },
			});
			connection.sendNotification('textDocument/didOpen', {
				textDocument: {
					uri: pathToFileURL(path.join(dataset, 'task-x_events.json')).href,
					languageId: 'json',
					version: 1,
					text: JSON.stringify({ trial_type: { HED: { go: 'Sensory-event' } } }),
				},
			});

			await expect
				.poll(() => (fs.existsSync(schemaCacheDir) ? fs.readdirSync(schemaCacheDir) : []), {
					timeout: 120_000,
					interval: 200,
				})
				.toEqual(expect.arrayContaining(['HED_lang_1.2.0.xml', 'HED_score_2.2.0.xml']));
		} finally {
			const exited = new Promise((resolve) => child.once('exit', resolve));
			child.kill();
			await exited;
			connection.dispose();
		}
	}, 150_000);
});
