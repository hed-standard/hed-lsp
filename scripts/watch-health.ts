#!/usr/bin/env bun

/**
 * Check the health of a public daemon, as the scheduled watch (.github/workflows/watch.yml) does every
 * six hours, and print a Markdown report.
 *
 * Usage: bun scripts/watch-health.ts [--url BASE] [--body FILE --status CODE] [--now ISO]
 *
 *   --url BASE     The daemon's base URL, by default https://hedtools.org/hed-lsp; the script asks BASE/v1/health.
 *   --body FILE    Judge a recorded /v1/health body instead of asking the daemon, with `--status` its HTTP status
 *                  (default 200). Used by the tests.
 *   --now ISO      The time `schemas.checkedAt` is compared with, by default the current time.
 *
 * The check fails when the daemon does not answer 200 within 15 seconds, the body is not JSON, `status`
 * is not `ok`, `schemas.degraded` is not an empty list, or, when the daemon reports them, `schemas.lastError`
 * is not null or `schemas.checkedAt` is more than 48 hours old (null passes only when `schemas.source` is not
 * `auto`, since a daemon that serves its static list discovers nothing).
 *
 * A failed check ends with a hidden `<!-- health-reasons: KEY -->` line, the hash of the set of reasons (see
 * `reasonsKey`), so the workflow can tell a new failure from the same one.
 *
 * Exit status: 0 when the check passes, 1 when it fails, 2 for bad arguments or a body file that cannot be read.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';

export const DEFAULT_URL = 'https://hedtools.org/hed-lsp';
export const TIMEOUT_MS = 15_000;
export const MAX_CHECKED_AGE_HOURS = 48;

/**
 * A short hash of the set of failure reasons, with the parts that change from run to run (the age of
 * `checkedAt`) left out. The workflow comments on the open issue only when it changes, or once a day.
 */
export function reasonsKey(reasons: string[]): string {
	const stable = reasons.map((reason) =>
		/^schemas\.checkedAt is .* hours ago/.test(reason) ? 'schemas.checkedAt is stale' : reason,
	);
	return createHash('sha256')
		.update([...new Set(stable)].sort().join('\n'))
		.digest('hex')
		.slice(0, 16);
}

/** The reasons a /v1/health answer fails the check; an empty list is a pass. */
export function judgeHealth(status: number, text: string, now: Date): string[] {
	const reasons: string[] = [];
	if (status !== 200) {
		reasons.push(`answered HTTP ${status}, not 200`);
	}
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		reasons.push('the body is not JSON');
		return reasons;
	}
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		reasons.push('the body is not a JSON object');
		return reasons;
	}
	const health = body as Record<string, unknown>;
	if (health.status !== 'ok') {
		reasons.push(`status is ${JSON.stringify(health.status)}, not "ok"`);
	}
	const schemas = health.schemas;
	if (typeof schemas !== 'object' || schemas === null || Array.isArray(schemas)) {
		reasons.push('schemas is missing or not an object');
		return reasons;
	}
	const fields = schemas as Record<string, unknown>;
	if (!Array.isArray(fields.degraded)) {
		reasons.push('schemas.degraded is missing or not a list');
	} else if (fields.degraded.length > 0) {
		reasons.push(`schemas.degraded is not empty: ${fields.degraded.map((spec) => JSON.stringify(spec)).join(', ')}`);
	}
	if ('lastError' in fields && fields.lastError !== null) {
		reasons.push(`schemas.lastError is ${JSON.stringify(fields.lastError)}`);
	}
	// checkedAt is null when the daemon serves its static list (`source` is `static`): nothing is discovered,
	// so there is no age to judge. In `auto` mode null means no discovery has succeeded since the start.
	if ('checkedAt' in fields && (fields.checkedAt !== null || fields.source === 'auto')) {
		const checked = typeof fields.checkedAt === 'string' ? Date.parse(fields.checkedAt) : Number.NaN;
		if (fields.checkedAt === null) {
			reasons.push('schemas.checkedAt is null: the daemon has not discovered the released schemas since it started');
		} else if (Number.isNaN(checked)) {
			reasons.push(`schemas.checkedAt is not a time: ${JSON.stringify(fields.checkedAt)}`);
		} else {
			const hours = (now.getTime() - checked) / 3_600_000;
			if (hours > MAX_CHECKED_AGE_HOURS) {
				reasons.push(
					`schemas.checkedAt is ${fields.checkedAt}, ${hours.toFixed(1)} hours ago, more than ${MAX_CHECKED_AGE_HOURS}`,
				);
			}
		}
	}
	return reasons;
}

/** Ask BASE/v1/health; a network error or a timeout is a failure with its reason, not an exception. */
async function ask(url: string): Promise<{ status: number; text: string } | { error: string }> {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual' });
		return { status: response.status, text: await response.text() };
	} catch (error) {
		if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
			return { error: `no answer within ${TIMEOUT_MS / 1000} s` };
		}
		const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
		return { error: `request failed: ${error instanceof Error ? error.message : String(error)}${cause}` };
	}
}

function usage(message: string): never {
	process.stderr.write(
		`${message}\nUsage: bun scripts/watch-health.ts [--url BASE] [--body FILE --status CODE] [--now ISO]\n`,
	);
	process.exit(2);
}

async function main(argv: string[]): Promise<number> {
	let base = DEFAULT_URL;
	let bodyFile: string | undefined;
	let status = 200;
	let now = new Date();
	for (let i = 0; i < argv.length; i++) {
		const value = argv[i + 1];
		switch (argv[i]) {
			case '--url':
				if (!value) usage('--url needs a value');
				base = value.replace(/\/+$/, '');
				i++;
				break;
			case '--body':
				if (!value) usage('--body needs a file');
				bodyFile = value;
				i++;
				break;
			case '--status':
				if (!value || !/^\d{3}$/.test(value)) usage('--status needs a three-digit HTTP status');
				status = Number(value);
				i++;
				break;
			case '--now':
				if (!value || Number.isNaN(Date.parse(value))) usage('--now needs an ISO time');
				now = new Date(value);
				i++;
				break;
			default:
				usage(`unknown argument ${argv[i]}`);
		}
	}

	const url = `${base}/v1/health`;
	let reasons: string[];
	let answer = '';
	if (bodyFile !== undefined) {
		let text: string;
		try {
			text = fs.readFileSync(bodyFile, 'utf8');
		} catch (error) {
			usage(`cannot read ${bodyFile}: ${error instanceof Error ? error.message : String(error)}`);
		}
		reasons = judgeHealth(status, text, now);
		answer = text;
	} else {
		const result = await ask(url);
		if ('error' in result) {
			reasons = [result.error];
		} else {
			reasons = judgeHealth(result.status, result.text, now);
			answer = result.text;
		}
	}

	const lines = [
		reasons.length === 0
			? `Health check of ${url} passed at ${now.toISOString()}.`
			: `Health check of ${url} failed at ${now.toISOString()}:`,
		'',
		...reasons.map((reason) => `- ${reason}`),
	];
	if (answer !== '') {
		const shown = answer.length > 2000 ? `${answer.slice(0, 2000)}...` : answer;
		lines.push(...(reasons.length > 0 ? [''] : []), 'Answer:', '', '```', shown.trim(), '```');
	}
	if (reasons.length > 0) {
		lines.push('', `<!-- health-reasons: ${reasonsKey(reasons)} -->`);
	}
	process.stdout.write(`${lines.join('\n')}\n`);
	return reasons.length === 0 ? 0 : 1;
}

// An unexpected error is exit status 2, never 1, so the workflow cannot file it as a failed check. Bun
// exits 1 on an unhandled rejection, which is why main is wrapped here.
if (import.meta.main) {
	let status: number;
	try {
		status = await main(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`watch-health: ${error instanceof Error ? error.message : String(error)}\n`);
		status = 2;
	}
	process.exit(status);
}
