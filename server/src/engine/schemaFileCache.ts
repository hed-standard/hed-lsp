/**
 * A disk cache for the released schema files that hed-validator fetches from GitHub.
 *
 * hed-validator 4.2.0 loads a schema that it does not bundle with a plain `fetch` of
 * `raw.githubusercontent.com/hed-standard/hed-schemas/refs/heads/main/...`, with no timeout and no
 * cache, and it offers no hook to read a file from elsewhere: its specification type, which can name
 * a local path, is not exported. The only seam is the global `fetch` it calls, so this module wraps
 * that function. A request for a released schema file (`HED8.5.0.xml`, `HED_lang_1.2.0.xml`) is
 * answered from the cache directory when a complete schema document is there; otherwise, a damaged
 * file included, it is fetched with a timeout and, when the answer is a complete schema document,
 * written to the directory before it is returned. A released file never changes, so the cache is read first and never revalidated, which
 * also means a GitHub outage does not stop a schema that was fetched once from loading. Every other
 * request, the `Latest` and prerelease files included, passes through to the wrapped fetch untouched.
 *
 * Writes are atomic: a temporary file in the same directory, then a rename, so a reader never sees
 * half a file and a crash leaves at most a stray temporary file.
 */

// cspell:words hedxml testlib Hedlspcanarynotatag

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Where hed-validator fetches the schema files it does not bundle. */
export const SCHEMA_FILE_BASE_URL = 'https://raw.githubusercontent.com/hed-standard/hed-schemas/refs/heads/main/';

/** How long the language server lets one schema file fetch take: the daemon's `schemaLoadTimeoutMs` default. */
export const LANGUAGE_SERVER_SCHEMA_TIMEOUT_MS = 60_000;

/**
 * The directory the language server keeps schema files in: `initializationOptions.schemaCacheDir`
 * when the client passes an absolute path there (the VS Code extension passes one under its global
 * storage), else `.cache/hed-lsp/schemas` in the home directory, found the way `modelCacheDir` finds
 * it (HOME, then USERPROFILE, then `os.homedir()`).
 */
export function languageServerSchemaCacheDir(
	initializationOptions: unknown,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const requested =
		typeof initializationOptions === 'object' && initializationOptions !== null
			? (initializationOptions as { schemaCacheDir?: unknown }).schemaCacheDir
			: undefined;
	if (typeof requested === 'string' && path.isAbsolute(requested)) {
		return requested;
	}
	const homeDir = env.HOME || env.USERPROFILE || os.homedir();
	return path.join(homeDir, '.cache', 'hed-lsp', 'schemas');
}

/**
 * The path of a released schema file below the base URL: a standard release directly in
 * `standard_schema/hedxml/`, or a library release in `library_schemas/<library>/hedxml/` whose name
 * repeats the library. `Latest`, `deprecated/`, and `prerelease/` paths do not match.
 */
const RELEASED_FILE_PATTERN =
	/^(?:standard_schema\/hedxml\/(HED\d+\.\d+\.\d+\.xml)|library_schemas\/([a-z][a-z0-9]*)\/hedxml\/(HED_\2_\d+\.\d+\.\d+\.xml))$/;

/** The file name a released schema is cached under, or null when `url` is not a released schema file. */
export function cachedFileName(url: string): string | null {
	if (!url.startsWith(SCHEMA_FILE_BASE_URL)) {
		return null;
	}
	const match = RELEASED_FILE_PATTERN.exec(url.slice(SCHEMA_FILE_BASE_URL.length));
	if (!match) {
		return null;
	}
	return match[1] ?? match[3];
}

/** Write `data` to `file` atomically: a temporary file in the same directory, then a rename. */
export function writeFileAtomic(file: string, data: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(temporary, data, 'utf-8');
		fs.renameSync(temporary, file);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

/** Whether `text` is a whole schema document: it opens and closes the HED root element. */
function isCompleteSchema(text: string): boolean {
	return /<HED[\s>]/.test(text) && /<\/HED>\s*$/.test(text);
}

export interface SchemaFileCacheOptions {
	/** The directory the files are kept in; created when missing. */
	dir: string;
	/** How long one fetch of a schema file may take before it is aborted. */
	timeoutMs: number;
	/** Called with a short message when a file cannot be written; the fetched text is still returned. */
	onWriteError?: (message: string) => void;
}

interface Installed {
	options: SchemaFileCacheOptions;
	original: typeof fetch;
	users: number;
}

let installed: Installed | null = null;

function urlOf(input: Parameters<typeof fetch>[0]): string {
	if (typeof input === 'string') {
		return input;
	}
	return input instanceof URL ? input.href : input.url;
}

async function cachedFetch(
	state: Installed,
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
): Promise<Response> {
	const name = cachedFileName(urlOf(input));
	if (name === null) {
		return state.original(input, init);
	}
	const file = path.join(state.options.dir, name);
	try {
		const cached = fs.readFileSync(file, 'utf-8');
		if (isCompleteSchema(cached)) {
			return new Response(cached, { status: 200 });
		}
		// Damaged (empty, truncated, or not a schema): fetch it, and the write below replaces the file.
	} catch {
		// Not cached yet: fetch it.
	}
	const signal = AbortSignal.timeout(state.options.timeoutMs);
	const response = await state.original(input, {
		...init,
		signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
	});
	if (!response.ok) {
		return response;
	}
	const text = await response.text();
	if (isCompleteSchema(text)) {
		try {
			writeFileAtomic(file, text);
		} catch (error) {
			state.options.onWriteError?.(
				`could not cache ${name}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return new Response(text, { status: response.status, statusText: response.statusText });
}

/** The file name a released part, such as `8.5.0` or `lang_1.2.0`, is cached under, or null. */
export function cachedPartFileName(part: string): string | null {
	if (/^\d+\.\d+\.\d+$/.test(part)) {
		return `HED${part}.xml`;
	}
	return /^[a-z][a-z0-9]*_\d+\.\d+\.\d+$/.test(part) ? `HED_${part}.xml` : null;
}

/**
 * Delete the cached file of a released part, so the next load fetches it again, and return whether
 * there was one. Does nothing when the cache is not installed.
 */
export function removeCachedPart(part: string): boolean {
	const name = cachedPartFileName(part);
	if (!installed || name === null) {
		return false;
	}
	const file = path.join(installed.options.dir, name);
	if (!fs.existsSync(file)) {
		return false;
	}
	fs.rmSync(file, { force: true });
	return true;
}

/**
 * Route hed-validator's schema fetches through the disk cache in `options.dir`, and return the
 * function that undoes it. Installing again while installed keeps the first options and counts one
 * more user; the original `fetch` comes back when every user has undone its install.
 */
export function installSchemaFileCache(options: SchemaFileCacheOptions): () => void {
	if (!installed) {
		const state: Installed = { options, original: globalThis.fetch, users: 0 };
		installed = state;
		globalThis.fetch = ((input, init) => cachedFetch(state, input, init)) as typeof fetch;
	}
	const state = installed;
	state.users++;
	let undone = false;
	return () => {
		if (undone) {
			return;
		}
		undone = true;
		state.users--;
		if (state.users === 0 && installed === state) {
			globalThis.fetch = state.original;
			installed = null;
		}
	};
}
