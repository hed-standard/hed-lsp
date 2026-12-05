#!/usr/bin/env bun

/**
 * Compare the released hed-schemas parts with the static lists of this repository, as the weekly watch
 * (.github/workflows/watch.yml) does, and load each newer part with the built engine.
 *
 * Usage: bun scripts/watch-releases.ts [--tree FILE] [--root DIR] [--no-load] [--apply] [--closed FILE] [--body FILE]
 *        bun scripts/watch-releases.ts --lists [--root DIR]
 *
 *   --tree FILE   Read a recorded tree response instead of asking the GitHub API. Used by the tests.
 *   --root DIR    The repository whose lists are read and rewritten, by default the one that holds this script.
 *                 The loads always use the built engine of the repository that holds this script.
 *   --no-load     Compare only; do not load the newer parts (the outcome is then `raise` or `current`).
 *   --apply       When every newer part loads, rewrite the static lists in place (see below).
 *   --closed FILE The closed pull requests, as `gh pr list --state closed --json
 *                 number,headRefName,mergedAt,body,isCrossRepository,author`
 *                 writes them. A closed, unmerged raise pull request that proposed the same lists (its body
 *                 carries the same `schema-floor-target` marker) suppresses the raise: `suppressedBy` names it,
 *                 nothing is loaded or applied, and the outcome stays `raise`.
 *   --body FILE   Write a Markdown body for the pull request or the issue to FILE.
 *   --lists       Print the static lists of --root as JSON and exit. Used by the tests.
 *
 * The released parts come from one request, GET api.github.com/repos/hed-standard/hed-schemas/git/trees/main
 * (recursive), with GITHUB_TOKEN as the credential when it is set: `standard_schema/hedxml/HED<version>.xml`
 * and `library_schemas/<library>/hedxml/HED_<library>_<version>.xml`. `*_Latest.xml`, the `prerelease/` and
 * `deprecated/` directories, and the `testlib` library are not releases.
 *
 * The static lists are `DEFAULT_SCHEMAS` in server/src/daemon/config.ts, which the daemon serves, and
 * `LIBRARY_SCHEMAS` in server/src/engine/schemaManager.ts, which the language server adds to a standard
 * version. A newer part is a standard version above the newest one in `DEFAULT_SCHEMAS` with the same major
 * version, or a release of a library in `LIBRARY_SCHEMAS` above the version listed there with the same major
 * version. A new major version of the standard or of a library, and a library that is not listed, are reported
 * as unlisted, because adopting them is a decision for a person, and do not change the outcome.
 *
 * Each newer part is loaded through the built engine (`bun run compile` first) and must validate
 * `Sensory-event`: a standard version alone, a library with the current standard version and its prefix.
 * Then every entry of the raised `DEFAULT_SCHEMAS` that is new must load the same way.
 *
 * Raising the floor follows the pattern of the lists: a library's version is replaced wherever it appears;
 * a newer standard version replaces the current one at the start of every entry, and the current one stays
 * as an entry of its own, before the older standard versions. The pinned copy of `DEFAULT_SCHEMAS` in
 * server/src/__tests__/daemonConfig.test.ts is rewritten the same way. `DEFAULT_SCHEMA` and the engine's
 * default version are not changed.
 *
 * Prints the result as JSON. Outcome `current`: nothing newer. `raise`: newer parts that all load (or
 * `--no-load`). `fail`: a newer part or a raised entry that does not load.
 * Exit status: 0 for `current` and `raise`, 1 for `fail`, 2 for anything else: bad arguments, a tree that
 * cannot be fetched or read, static lists that cannot be found, or an unexpected error.
 */

// cspell:words hedxml testlib

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

export const TREE_URL = 'https://api.github.com/repos/hed-standard/hed-schemas/git/trees/main?recursive=1';
const LOAD_TIMEOUT_MS = 120_000;
/** The repository that holds this script; its built engine does the loads, whatever `--root` names. */
const REPO = path.resolve(__dirname, '..');

export const FILES = {
	config: 'server/src/daemon/config.ts',
	schemaManager: 'server/src/engine/schemaManager.ts',
	configTest: 'server/src/__tests__/daemonConfig.test.ts',
} as const;

/** Where each list is, as the text that starts it; the list is the first `= [...]` or `([...]` after it. */
const ARRAYS = {
	defaultSchemas: { file: FILES.config, start: 'export const DEFAULT_SCHEMAS' },
	librarySchemas: { file: FILES.schemaManager, start: 'const LIBRARY_SCHEMAS' },
	pinnedDefaultSchemas: { file: FILES.configTest, start: 'expect(DEFAULT_SCHEMAS).toEqual' },
} as const;

type Version = [number, number, number];

function parseVersion(text: string): Version {
	const [major, minor, patch] = text.split('.').map(Number);
	return [major, minor, patch];
}

export function compareVersions(a: string, b: string): number {
	const [x, y] = [parseVersion(a), parseVersion(b)];
	return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export interface ReleasedParts {
	standard: string[];
	libraries: Record<string, string[]>;
}

const STANDARD_PATH = /^standard_schema\/hedxml\/HED(\d+\.\d+\.\d+)\.xml$/;
const LIBRARY_PATH = /^library_schemas\/([a-z0-9]+)\/hedxml\/HED_([a-z0-9]+)_(\d+\.\d+\.\d+)\.xml$/;

/** The released parts named by a tree response, each list sorted from oldest to newest. */
export function releasedParts(tree: unknown): ReleasedParts {
	const entries = (tree as { tree?: unknown })?.tree;
	if (!Array.isArray(entries)) {
		throw new Error('the tree response has no "tree" list');
	}
	if ((tree as { truncated?: unknown }).truncated === true) {
		throw new Error('the tree response is truncated, so it may not name every release');
	}
	const standard: string[] = [];
	const libraries: Record<string, string[]> = {};
	for (const entry of entries) {
		const file = (entry as { path?: unknown })?.path;
		if (typeof file !== 'string') {
			continue;
		}
		const std = STANDARD_PATH.exec(file);
		if (std) {
			standard.push(std[1]);
			continue;
		}
		const lib = LIBRARY_PATH.exec(file);
		if (lib && lib[1] === lib[2] && lib[1] !== 'testlib') {
			libraries[lib[1]] ??= [];
			libraries[lib[1]].push(lib[3]);
		}
	}
	standard.sort(compareVersions);
	for (const versions of Object.values(libraries)) {
		versions.sort(compareVersions);
	}
	return { standard, libraries };
}

interface ArrayLiteral {
	entries: string[];
	/** Offsets of `[` and of the matching `]` in the text. */
	open: number;
	close: number;
	multiline: boolean;
	entryIndent: string;
	closeIndent: string;
}

function findArray(text: string, start: string, file: string): ArrayLiteral {
	const at = text.indexOf(start);
	if (at < 0) {
		throw new Error(`${file} has no "${start}"`);
	}
	// The list opens at the first `[` after an `=` or `(`, so a type such as `readonly string[]` is skipped.
	const opener = /[=(]\s*\[/g;
	opener.lastIndex = at + start.length;
	const match = opener.exec(text);
	const open = match ? match.index + match[0].length - 1 : -1;
	const close = open < 0 ? -1 : text.indexOf(']', open);
	if (open < 0 || close < 0) {
		throw new Error(`${file}: no list after "${start}"`);
	}
	const inner = text.slice(open + 1, close);
	const entries = [...inner.matchAll(/'([^']*)'/g)].map((match) => match[1]);
	const multiline = inner.includes('\n');
	const entryIndent = multiline ? (/\n([ \t]*)'/.exec(inner)?.[1] ?? '\t') : '';
	const closeIndent = multiline ? (/\n([ \t]*)$/.exec(inner)?.[1] ?? '') : '';
	return { entries, open, close, multiline, entryIndent, closeIndent };
}

function replaceArray(text: string, array: ArrayLiteral, entries: string[]): string {
	const inner = array.multiline
		? `\n${entries.map((entry) => `${array.entryIndent}'${entry}',`).join('\n')}\n${array.closeIndent}`
		: entries.map((entry) => `'${entry}'`).join(', ');
	return `${text.slice(0, array.open + 1)}${inner}${text.slice(array.close)}`;
}

export interface Library {
	prefix: string;
	name: string;
	version: string;
}

const LIBRARY_PART = /^([a-z]+):([a-z0-9]+)_(\d+\.\d+\.\d+)$/;
const STANDARD_PART = /^\d+\.\d+\.\d+$/;

export interface StaticLists {
	defaultSchemas: string[];
	librarySchemas: string[];
	/** The newest standard version in DEFAULT_SCHEMAS. */
	standard: string;
	libraries: Library[];
}

export function readStaticLists(root: string): StaticLists {
	const read = (key: keyof typeof ARRAYS) => {
		const { file, start } = ARRAYS[key];
		return findArray(fs.readFileSync(path.join(root, file), 'utf8'), start, file).entries;
	};
	// Every list the raise rewrites is found before anything is written, so a moved marker stops the run.
	const defaultSchemas = read('defaultSchemas');
	const librarySchemas = read('librarySchemas');
	const pinned = read('pinnedDefaultSchemas');
	if (pinned.join(';') !== defaultSchemas.join(';')) {
		throw new Error(`${FILES.configTest}: the pinned DEFAULT_SCHEMAS differs from the list in ${FILES.config}`);
	}
	const standards = defaultSchemas
		.flatMap((entry) => entry.split(','))
		.filter((part) => STANDARD_PART.test(part))
		.sort(compareVersions);
	if (standards.length === 0) {
		throw new Error(`${FILES.config}: DEFAULT_SCHEMAS names no standard version`);
	}
	const libraries = librarySchemas.map((part) => {
		const match = LIBRARY_PART.exec(part);
		if (!match) {
			throw new Error(`${FILES.schemaManager}: LIBRARY_SCHEMAS entry "${part}" is not prefix:library_version`);
		}
		return { prefix: match[1], name: match[2], version: match[3] };
	});
	return { defaultSchemas, librarySchemas, standard: standards[standards.length - 1], libraries };
}

export interface Comparison {
	/** A newer standard version of the same major, if any. */
	standard?: { from: string; to: string };
	/** Libraries with a newer release. */
	libraries: (Library & { to: string })[];
	/** Releases that need a person: a new major version of the standard or a library, a library that is not listed. */
	unlisted: string[];
}

export function compare(lists: StaticLists, released: ReleasedParts): Comparison {
	const result: Comparison = { libraries: [], unlisted: [] };
	const major = parseVersion(lists.standard)[0];
	const sameMajor = released.standard.filter((version) => parseVersion(version)[0] === major);
	const newestSame = sameMajor[sameMajor.length - 1];
	if (newestSame && compareVersions(newestSame, lists.standard) > 0) {
		result.standard = { from: lists.standard, to: newestSame };
	}
	const newestMajor = released.standard.filter((version) => parseVersion(version)[0] > major).pop();
	if (newestMajor) {
		result.unlisted.push(newestMajor);
	}
	// A library follows its listed major version; a newer major is for a person to adopt, as for the standard.
	for (const library of lists.libraries) {
		const libraryMajor = parseVersion(library.version)[0];
		const versions = released.libraries[library.name] ?? [];
		const newest = versions.filter((version) => parseVersion(version)[0] === libraryMajor).at(-1);
		if (newest && compareVersions(newest, library.version) > 0) {
			result.libraries.push({ ...library, to: newest });
		}
		const newerMajor = versions.filter((version) => parseVersion(version)[0] > libraryMajor).at(-1);
		if (newerMajor) {
			result.unlisted.push(`${library.name}_${newerMajor}`);
		}
	}
	const listed = new Set(lists.libraries.map((library) => library.name));
	for (const [name, versions] of Object.entries(released.libraries).sort()) {
		if (!listed.has(name)) {
			result.unlisted.push(`${name}_${versions[versions.length - 1]}`);
		}
	}
	return result;
}

function raiseEntry(entry: string, comparison: Comparison): string {
	return entry
		.split(',')
		.map((part, index) => {
			if (index === 0 && comparison.standard && part === comparison.standard.from) {
				return comparison.standard.to;
			}
			const library = comparison.libraries.find((lib) => part === `${lib.prefix}:${lib.name}_${lib.version}`);
			return library ? `${library.prefix}:${library.name}_${library.to}` : part;
		})
		.join(',');
}

/** DEFAULT_SCHEMAS with the floor raised; see the header for the pattern. */
export function raiseDefaultSchemas(entries: string[], comparison: Comparison): string[] {
	const raised = entries.map((entry) => raiseEntry(entry, comparison));
	const from = comparison.standard?.from;
	if (from && !raised.includes(from)) {
		const older = raised.findIndex((entry) => STANDARD_PART.test(entry) && compareVersions(entry, from) < 0);
		raised.splice(older < 0 ? raised.length : older, 0, from);
	}
	return raised;
}

export function raiseLibrarySchemas(entries: string[], comparison: Comparison): string[] {
	return entries.map((entry) => raiseEntry(entry, { ...comparison, standard: undefined }));
}

/** Rewrite the three files under root with the floor raised. */
export function applyRaise(root: string, comparison: Comparison): void {
	const rewrite = (key: keyof typeof ARRAYS, raise: (entries: string[]) => string[]) => {
		const { file, start } = ARRAYS[key];
		const full = path.join(root, file);
		const text = fs.readFileSync(full, 'utf8');
		const array = findArray(text, start, file);
		fs.writeFileSync(full, replaceArray(text, array, raise(array.entries)));
	};
	rewrite('defaultSchemas', (entries) => raiseDefaultSchemas(entries, comparison));
	rewrite('pinnedDefaultSchemas', (entries) => raiseDefaultSchemas(entries, comparison));
	rewrite('librarySchemas', (entries) => raiseLibrarySchemas(entries, comparison));
}

export interface Load {
	spec: string;
	ok: boolean;
	error?: string;
}

/** The part of the engine facade the loads use; the script loads the compiled facade at run time. */
type Engine = Pick<typeof import('../server/src/engine/index.js'), 'schemaVersionUsed' | 'validate'>;

async function loadOne(engine: Engine, spec: string): Promise<Load> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`no load within ${LOAD_TIMEOUT_MS / 1000} s`)), LOAD_TIMEOUT_MS);
	});
	try {
		const check = async () => {
			const used = await engine.schemaVersionUsed(spec);
			if (used !== spec) {
				throw new Error(`loaded ${used} in its place (the bundled fallback)`);
			}
			const issues = await engine.validate('Sensory-event', { schema: spec });
			if (issues.length > 0) {
				throw new Error(`Sensory-event is not valid under it: ${JSON.stringify(issues).slice(0, 500)}`);
			}
		};
		await Promise.race([check(), timeout]);
		return { spec, ok: true };
	} catch (error) {
		return { spec, ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		clearTimeout(timer);
	}
}

/** The specs that show each newer part loads, then the new entries of the raised list. */
export function specsToLoad(lists: StaticLists, comparison: Comparison): { parts: string[]; entries: string[] } {
	const parts = [
		...(comparison.standard ? [comparison.standard.to] : []),
		...comparison.libraries.map((lib) => `${lists.standard},${lib.prefix}:${lib.name}_${lib.to}`),
	];
	const raised = raiseDefaultSchemas(lists.defaultSchemas, comparison);
	const entries = raised.filter((entry) => !lists.defaultSchemas.includes(entry) && !parts.includes(entry));
	return { parts, entries };
}

async function fetchTree(): Promise<unknown> {
	const headers: Record<string, string> = {
		Accept: 'application/vnd.github+json',
		'User-Agent': 'hed-lsp-watch',
	};
	if (process.env.GITHUB_TOKEN) {
		headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
	}
	const response = await fetch(TREE_URL, { headers, signal: AbortSignal.timeout(30_000) });
	if (!response.ok) {
		throw new Error(`${TREE_URL} answered HTTP ${response.status}`);
	}
	return response.json();
}

/** The marker a raise pull request carries in its body, naming the lists it raises to. */
export function targetMarker(after: { defaultSchemas: string[]; librarySchemas: string[] }): string {
	return `<!-- schema-floor-target: ${[...after.defaultSchemas, '|', ...after.librarySchemas].join(';')} -->`;
}

/** The login gh reports for a pull request that the workflow token opened. */
export const BOT_LOGIN = 'app/github-actions';

/**
 * The number of a closed, unmerged raise pull request that proposed the same lists, from the output of
 * `gh pr list --state closed --json number,headRefName,mergedAt,body,isCrossRepository,author`, or undefined.
 * A person who closed it decided against those lists, so the same raise is not proposed again until a newer
 * release appears. Only a pull request the workflow opened counts: from a branch of this repository, by the
 * workflow token, because anyone can name a fork branch `bot/schema-floor-*`.
 */
export function closedRaise(closed: unknown, marker: string): number | undefined {
	if (!Array.isArray(closed)) {
		throw new Error('the closed pull request list is not a JSON list');
	}
	const match = closed.find(
		(pr) =>
			typeof pr?.headRefName === 'string' &&
			pr.headRefName.startsWith('bot/schema-floor-') &&
			pr.isCrossRepository === false &&
			pr.author?.login === BOT_LOGIN &&
			!pr.mergedAt &&
			typeof pr.body === 'string' &&
			pr.body.includes(marker),
	);
	return match ? Number(match.number) : undefined;
}

function describe(comparison: Comparison): string[] {
	return [
		...(comparison.standard ? [`- HED ${comparison.standard.from} to ${comparison.standard.to}`] : []),
		...comparison.libraries.map((lib) => `- ${lib.prefix}:${lib.name} ${lib.version} to ${lib.to}`),
	];
}

function body(
	outcome: string,
	comparison: Comparison,
	loads: Load[],
	before: StaticLists,
	after: { defaultSchemas: string[]; librarySchemas: string[] },
): string {
	const lines: string[] = [];
	if (outcome === 'fail') {
		lines.push(
			'The weekly release check found newer hed-schemas releases, and at least one does not load with the pinned hed-validator, so the static floor stays where it is.',
			'',
			...describe(comparison),
		);
	} else {
		lines.push(
			'The weekly release check found newer hed-schemas releases. Each loads through the built engine and validates `Sensory-event`, so this raises the static floor.',
			'',
			...describe(comparison),
			'',
			`\`DEFAULT_SCHEMAS\`: ${before.defaultSchemas.map((e) => `\`${e}\``).join(', ')} becomes ${after.defaultSchemas.map((e) => `\`${e}\``).join(', ')}.`,
			'',
			`\`LIBRARY_SCHEMAS\`: ${before.librarySchemas.map((e) => `\`${e}\``).join(', ')} becomes ${after.librarySchemas.map((e) => `\`${e}\``).join(', ')}.`,
			'',
			'`DEFAULT_SCHEMA`, the engine default, the documentation, and `CHANGELOG.md` are unchanged; update them in this branch if the release calls for it.',
			'',
			'A pull request opened with the workflow token does not start CI; close and reopen it to run the checks.',
			'',
			targetMarker(after),
		);
	}
	if (loads.length > 0) {
		lines.push('', 'Loads:', '', ...loads.map((l) => `- \`${l.spec}\`: ${l.ok ? 'loads' : `fails: ${l.error}`}`));
	}
	if (comparison.unlisted.length > 0) {
		lines.push(
			'',
			`Released but not listed, for a person to decide: ${comparison.unlisted.map((u) => `\`${u}\``).join(', ')}.`,
		);
	}
	return `${lines.join('\n')}\n`;
}

function usage(message: string): never {
	process.stderr.write(`${message}\n${USAGE}\n`);
	process.exit(2);
}

const USAGE =
	'Usage: bun scripts/watch-releases.ts [--tree FILE] [--root DIR] [--no-load] [--apply] [--closed FILE] [--body FILE] | --lists [--root DIR]';

async function main(argv: string[]): Promise<number> {
	let treeFile: string | undefined;
	let root = REPO;
	let load = true;
	let apply = false;
	let lists = false;
	let bodyFile: string | undefined;
	let closedFile: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const value = argv[i + 1];
		switch (argv[i]) {
			case '--tree':
				if (!value) usage('--tree needs a file');
				treeFile = value;
				i++;
				break;
			case '--root':
				if (!value) usage('--root needs a directory');
				root = path.resolve(value);
				i++;
				break;
			case '--body':
				if (!value) usage('--body needs a file');
				bodyFile = value;
				i++;
				break;
			case '--closed':
				if (!value) usage('--closed needs a file');
				closedFile = value;
				i++;
				break;
			case '--no-load':
				load = false;
				break;
			case '--apply':
				apply = true;
				break;
			case '--lists':
				lists = true;
				break;
			default:
				usage(`unknown argument ${argv[i]}`);
		}
	}
	if (lists) {
		process.stdout.write(`${JSON.stringify(readStaticLists(root), null, 2)}\n`);
		return 0;
	}

	// Everything that can fail before a load is read first, so a bad input never reaches --apply.
	const before = readStaticLists(root);
	const released = releasedParts(treeFile ? JSON.parse(fs.readFileSync(treeFile, 'utf8')) : await fetchTree());
	const closed = closedFile === undefined ? [] : JSON.parse(fs.readFileSync(closedFile, 'utf8'));
	const comparison = compare(before, released);
	const after = {
		defaultSchemas: raiseDefaultSchemas(before.defaultSchemas, comparison),
		librarySchemas: raiseLibrarySchemas(before.librarySchemas, comparison),
	};
	const newer = comparison.standard !== undefined || comparison.libraries.length > 0;
	const suppressedBy = newer ? closedRaise(closed, targetMarker(after)) : undefined;
	const loads: Load[] = [];
	if (newer && load && suppressedBy === undefined) {
		const enginePath = path.join(REPO, 'server', 'out', 'engine', 'index.js');
		let engine: Engine;
		try {
			engine = createRequire(enginePath)(enginePath) as Engine;
		} catch (error) {
			throw new Error(`cannot load the built engine (run bun run compile first): ${message(error)}`);
		}
		const { parts, entries } = specsToLoad(before, comparison);
		for (const spec of parts) {
			loads.push(await loadOne(engine, spec));
		}
		if (loads.every((l) => l.ok)) {
			for (const spec of entries) {
				loads.push(await loadOne(engine, spec));
			}
		}
	}
	const outcome = !newer ? 'current' : loads.every((l) => l.ok) ? 'raise' : 'fail';
	const applied = apply && outcome === 'raise' && suppressedBy === undefined;
	if (applied) {
		applyRaise(root, comparison);
	}
	if (bodyFile) {
		fs.writeFileSync(bodyFile, outcome === 'current' ? '' : body(outcome, comparison, loads, before, after));
	}
	const result = {
		outcome,
		released,
		floor: { standard: before.standard, libraries: before.librarySchemas },
		standard: comparison.standard ?? null,
		libraries: comparison.libraries.map((lib) => ({
			part: `${lib.prefix}:${lib.name}`,
			from: lib.version,
			to: lib.to,
		})),
		unlisted: comparison.unlisted,
		loads,
		defaultSchemas: after.defaultSchemas,
		librarySchemas: after.librarySchemas,
		suppressedBy: suppressedBy ?? null,
		applied,
	};
	process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	return outcome === 'fail' ? 1 : 0;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// Any error that is not a failed load is exit status 2, never 1, so the workflow cannot read a crash as an
// outcome. Bun exits 1 on an unhandled rejection, which is why main is wrapped here.
if (import.meta.main) {
	let status: number;
	try {
		status = await main(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`watch-releases: ${message(error)}\n`);
		status = 2;
	}
	process.exit(status);
}
