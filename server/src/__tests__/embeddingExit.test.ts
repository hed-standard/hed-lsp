/**
 * A process ends with exit code 0 whatever its embedding worker is doing. Ending a thread while ONNX
 * Runtime loads or runs a model aborts the whole process (SIGABRT, exit 134), so each case runs in a
 * child process, whose end is the result: the compiled engine for an embed in flight, and the compiled
 * daemon for a SIGTERM during its warm-up. Needs `bun run compile` first, which `bun run test` does.
 *
 * The cases with native code need the ~600MB model in the local cache, and are reported as skipped
 * without it. The download case needs none. Real worker, real transformers.js; no mocks.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { embeddingsManager } from '../engine/embeddings.js';
import { childEnv, sleep, spawnDaemon, waitFor } from './daemonHarness.js';

const engineFile = path.join(__dirname, '..', '..', 'out', 'engine', 'embeddings.js');

/** How a child process ended, and what it printed. */
interface Ended {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

/** Run `body` in a new process, with the compiled manager as `m`, a long text as `TEXT`, and `sleep`. */
function runWithEngine(body: string, env: Record<string, string> = {}): Promise<Ended> {
	const script = `
		const { embeddingsManager: m } = require(${JSON.stringify(engineFile)});
		const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		const TEXT = Array.from({ length: 24 }, (_, i) => 'In trial ' + i + ' the participant pressed the left button ' +
			'after a red square appeared in the center of the screen, and a short tone followed.').join(' ');
		(async () => { ${body} })();
	`;
	const child = spawn(process.execPath, ['-e', script], { env: childEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
	let stdout = '';
	let stderr = '';
	child.stdout.setEncoding('utf-8').on('data', (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding('utf-8').on('data', (chunk: string) => {
		stderr += chunk;
	});
	return new Promise((resolve, reject) => {
		child.on('error', reject);
		child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
	});
}

const LOADED = `
	m.setRuntimeOptions({ allowDownload: false });
	m.setEnabled(true);
	if (!(await m.initializeModel())) process.exit(3);
	await m.embed('warm up');
`;

const modelCached = embeddingsManager.isModelCacheComplete();

describe.skipIf(!modelCached)('the end of a process with an embedding worker (model cached)', () => {
	it.each([
		[
			'shutdown waits for the embed in flight',
			`const ended = await m.shutdown(60000); await embed; console.log(ended);`,
		],
		['shutdown gives up waiting, and process.exit follows', `console.log(await m.shutdown(1)); process.exit(0);`],
		['process.exit comes with no shutdown', `console.log('exiting'); process.exit(0);`],
		['nothing is left to do after an embed', `await embed; console.log('done');`],
	])(
		'is exit code 0 when %s',
		async (_name, end) => {
			const ended = await runWithEngine(`${LOADED} const embed = m.embed(TEXT); await sleep(50); ${end}`);

			expect(ended, ended.stderr).toMatchObject({ code: 0, signal: null });
			expect(ended.stdout.trim()).toMatch(/^(true|false|exiting|done)$/);
		},
		120000,
	);

	it.each([0, 300, 700, 1200])(
		'is exit code 0 when the daemon gets SIGTERM %i ms into its warm-up',
		async (delayMs) => {
			const proc = spawnDaemon({ HED_LSP_SEMANTIC: '1', HED_LSP_MODEL_DOWNLOAD: '0' });
			await waitFor(() => proc.lines.some((line) => line.includes('Cache directory')), 30000, 'the warm-up');
			await sleep(delayMs);

			proc.child.kill('SIGTERM');

			expect(await proc.exited(), proc.lines.join('\n')).toEqual({ code: 0, signal: null });
			expect(proc.lines.some((line) => line.includes('"stopped"'))).toBe(true);
		},
		120000,
	);
});

describe('the end of a process whose embedding worker downloads', () => {
	it('is exit code 0, and does not wait for the download', async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hed-exit-'));
		try {
			// The child serves its own model files: it starts each and never finishes it, and ends soon after.
			const ended = await runWithEngine(
				`const server = require('node:http').createServer((request, response) => {
					response.writeHead(200, { 'Content-Length': '1000000000' });
					response.write(Buffer.alloc(1024));
					setTimeout(() => { console.log(Date.now()); process.exit(0); }, 200);
				});
				await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
				m.setRuntimeOptions({ remoteHost: 'http://127.0.0.1:' + server.address().port + '/' });
				m.setEnabled(true);
				await m.initializeModel();`,
				{ HOME: home, USERPROFILE: home },
			);

			expect(ended, ended.stderr).toMatchObject({ code: 0, signal: null });
			// The exit waits for a native call of the worker, however long; a download is not one.
			expect(Date.now() - Number(ended.stdout.trim())).toBeLessThan(15_000);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	}, 60000);
});
