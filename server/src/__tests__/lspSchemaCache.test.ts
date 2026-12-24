/**
 * Tests for the language server's disk cache of schema files, and for the early load of a document's
 * schema: the directory the server picks from the client's initialization options or the home
 * directory, a schema it fetched once loading again through a GitHub outage, a damaged file fetched
 * again, and the compiled server loading a document's schema before any completion asks for it.
 *
 * The compiled server needs `bun run compile` first. Two groups need the network and say so in their
 * names: they fetch real library schema files from GitHub, because hed-validator fetches a fixed
 * `raw.githubusercontent.com` URL that no fixture server can stand in for, and they fail at once
 * when GitHub cannot be reached. The other tests run offline. The stand-ins are an HTTP fixture that
 * refuses every request, a loopback engine that answers 503, and a system without a home directory.
 * Every server runs with a temporary HOME. No mocks.
 */

// cspell:words hedxml

import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-languageserver/node';
import {
	LANGUAGE_SERVER_SCHEMA_TIMEOUT_MS,
	languageServerSchemaCacheDir,
	SCHEMA_FILE_BASE_URL,
} from '../engine/schemaFileCache.js';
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

const savedHome = process.env.HOME;

function restoreHome(): void {
	if (savedHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = savedHome;
	}
}

/** Fail at once, with the reason, when the schema files cannot be fetched, instead of in a long wait. */
async function requireGitHub(): Promise<void> {
	const url = `${SCHEMA_FILE_BASE_URL}library_schemas/lang/hedxml/HED_lang_1.2.0.xml`;
	try {
		const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
		if (!response.ok) {
			throw new Error(`status ${response.status}`);
		}
	} catch (error) {
		throw new Error(`this group needs the network, and ${url} cannot be fetched: ${String(error)}`);
	}
}

/** The version completion loads for a document whose dataset pins `8.3.0`: the bundled 8.3.0 with the current libraries. */
function composed(standard: string): string {
	const manager = new SchemaManager();
	manager.setCurrentVersion(standard);
	return manager.getCurrentVersion();
}

describe('the language server schema cache directory', () => {
	afterEach(restoreHome);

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

	it('gets a directory in the global storage from the VS Code extension', () => {
		// The extension runs only inside VS Code, so its source is read for the option the server reads.
		const source = fs.readFileSync(path.join(__dirname, '../../../client/src/extension.ts'), 'utf-8');

		expect(source.replace(/\s+/g, ' ')).toContain(
			"initializationOptions: { schemaCacheDir: path.join(context.globalStorageUri.fsPath, 'schemas') }",
		);
	});

	it('times a fetch out after the daemon default of 60 seconds', () => {
		expect(LANGUAGE_SERVER_SCHEMA_TIMEOUT_MS).toBe(60_000);
	});
});

describe('the language server schema cache, filled from GitHub (needs the network)', () => {
	const realFetch = globalThis.fetch;
	const version = composed('8.3.0');
	let home: string;
	let defaultDir: string;
	const logs: string[] = [];

	beforeAll(async () => {
		await requireGitHub();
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
		restoreHome();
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

	it.each([
		['empty', () => ''],
		['truncated', (whole: string) => whole.slice(0, whole.length / 2)],
	])(
		'fetches a file again when the cached one is %s, and replaces it',
		async (label, damage) => {
			const dir = path.join(SCRATCH, `damaged-${label}`);
			fs.cpSync(defaultDir, dir, { recursive: true });
			const file = path.join(dir, 'HED_score_2.2.0.xml');
			const whole = fs.readFileSync(file, 'utf-8');
			fs.writeFileSync(file, damage(whole));

			const { undo } = persistLanguageServerDownloads({ schemaCacheDir: dir }, (line) => logs.push(line));
			try {
				expect(await new SchemaManager().schemaVersionUsed(version)).toBe(version);
			} finally {
				undo();
			}
			expect(fs.readFileSync(file, 'utf-8') === whole, 'the file is whole again').toBe(true);
		},
		120_000,
	);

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

/** A bundled version with bundled libraries, which loads without the network. */
const BUNDLED = '8.4.0,sc:score_2.1.0,la:lang_1.1.0';
const HED_TEXT = JSON.stringify({ trial_type: { HED: { go: 'Sensory-event' } } });

interface Server {
	child: ChildProcess;
	connection: ReturnType<typeof createMessageConnection>;
	logs: string[];
	/** A temporary directory for the dataset, which is also the server's HOME. */
	root: string;
	schemaCacheDir: string;
	/** The versions the server started to load, in order. */
	loads(): string[];
}

/**
 * Start the compiled server and initialize it with `settings`, which it pulls from the client as from
 * VS Code. Validation is off unless they turn it on, so only the early load can ask for a schema.
 */
async function startServer(settings: Record<string, unknown>): Promise<Server> {
	const { child, connection, logs, root } = spawnServer();
	connection.onRequest('workspace/configuration', (params: { items: { section?: string }[] }) =>
		params.items.map((item) =>
			item.section === 'hed' ? { ...defaultSettings, validateOnChange: false, ...settings } : null,
		),
	);
	connection.onRequest('client/registerCapability', () => null);
	const schemaCacheDir = path.join(root, 'storage', 'schemas');
	await connection.sendRequest('initialize', {
		processId: null,
		rootUri: null,
		capabilities: { workspace: { configuration: true } },
		initializationOptions: { schemaCacheDir },
	});
	connection.sendNotification('initialized', {});
	const prefix = '[HED] Loading schema: ';
	const loads = () => logs.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
	return { child, connection, logs, root, schemaCacheDir, loads };
}

function spawnServer(nodeArgs: string[] = [], env?: NodeJS.ProcessEnv) {
	const serverEntry = path.join(__dirname, '..', '..', 'out', 'server.js');
	if (!fs.existsSync(serverEntry)) {
		throw new Error(`${serverEntry} is missing; run "bun run compile" before this test`);
	}
	const root = fs.mkdtempSync(path.join(SCRATCH, 'server-'));
	const child = spawn(process.execPath, [...nodeArgs, serverEntry, '--stdio'], {
		stdio: ['pipe', 'pipe', 'ignore'],
		env: env ?? { PATH: process.env.PATH, HOME: root, USERPROFILE: root },
	});
	const connection = createMessageConnection(
		new StreamMessageReader(child.stdout!),
		new StreamMessageWriter(child.stdin!),
	);
	const logs: string[] = [];
	connection.onNotification('window/logMessage', (params: { message: string }) => {
		logs.push(params.message);
	});
	connection.listen();
	return { child, connection, logs, root };
}

async function stopServer(server: Pick<Server, 'child' | 'connection'>): Promise<void> {
	const exited = new Promise((resolve) => server.child.once('exit', resolve));
	server.child.kill();
	await exited;
	server.connection.dispose();
}

/** Open a sidecar of the dataset in the server's directory. */
function openSidecar(server: Server, text: string): string {
	const uri = pathToFileURL(path.join(server.root, 'task-x_events.json')).href;
	server.connection.sendNotification('textDocument/didOpen', {
		textDocument: { uri, languageId: 'json', version: 1, text },
	});
	return uri;
}

/** A loopback engine that answers 503, so that remote mode reaches no real engine. */
async function startBusyEngine(): Promise<{ url: string; close: () => void }> {
	const server = http.createServer((_request, response) => {
		response.writeHead(503, { 'Content-Type': 'application/json' });
		response.end('{}');
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

describe('the early schema load of the compiled server', () => {
	it('loads the configured version, not the default, for a document with no dataset version', async () => {
		const server = await startServer({ schemaVersion: BUNDLED });
		try {
			openSidecar(server, HED_TEXT);

			await expect.poll(server.loads, { timeout: 20_000 }).toEqual([BUNDLED]);
		} finally {
			await stopServer(server);
		}
	}, 60_000);

	it('loads the schema when a sidecar that was empty at open gets its first HED string', async () => {
		const server = await startServer({ schemaVersion: BUNDLED });
		try {
			const uri = openSidecar(server, '{}');
			// A round trip, so the server has handled the open.
			await server.connection.sendRequest('hed/engineMode');
			expect(server.loads()).toEqual([]);

			server.connection.sendNotification('textDocument/didChange', {
				textDocument: { uri, version: 2 },
				contentChanges: [{ text: HED_TEXT }],
			});
			await expect.poll(server.loads, { timeout: 20_000 }).toEqual([BUNDLED]);
		} finally {
			await stopServer(server);
		}
	}, 60_000);

	it('starts without the cache on a system that knows no home directory', async () => {
		const preload = path.join(SCRATCH, 'no-home.cjs');
		fs.writeFileSync(preload, "require('node:os').homedir = () => { throw new Error('no home directory'); };\n");
		const server = spawnServer(['--require', preload], { PATH: process.env.PATH });
		try {
			const result = await server.connection.sendRequest('initialize', {
				processId: null,
				rootUri: null,
				capabilities: {},
			});
			expect(result).toHaveProperty('capabilities.completionProvider');
			await expect
				.poll(() => server.logs.filter((line) => line.includes('not kept on disk (no home directory)')))
				.toHaveLength(1);
		} finally {
			await stopServer(server);
		}
	}, 60_000);
});

describe('the early schema load of the compiled server, from GitHub (needs the network)', () => {
	beforeAll(requireGitHub, 15_000);

	it.each(['local', 'remote'])(
		"fills schemaCacheDir with the document's own schema in %s mode",
		async (mode) => {
			const engine = await startBusyEngine();
			const server = await startServer({ engine: { mode, url: engine.url } });
			try {
				fs.writeFileSync(
					path.join(server.root, 'dataset_description.json'),
					JSON.stringify({ Name: 'warm', BIDSVersion: '1.9.0', HEDVersion: '8.3.0' }),
				);
				openSidecar(server, HED_TEXT);

				await expect
					.poll(() => (fs.existsSync(server.schemaCacheDir) ? fs.readdirSync(server.schemaCacheDir) : []), {
						timeout: 60_000,
						interval: 100,
					})
					.toEqual(expect.arrayContaining(['HED_lang_1.2.0.xml', 'HED_score_2.2.0.xml']));
				expect(server.loads()).toEqual([composed('8.3.0')]);
				expect(server.loads()[0]).toMatch(/^8\.3\.0,/);
				expect(fs.readdirSync(server.schemaCacheDir)).not.toContain('HED8.5.0.xml');
			} finally {
				await stopServer(server);
				engine.close();
			}
		},
		90_000,
	);
});
