/**
 * That the session options of the worker stop ONNX Runtime's threads from spinning. ONNX Runtime accepts a
 * misspelled option without a word, so the test measures the effect: the CPU time a process uses in short
 * pauses between two runs. Real ONNX Runtime and a one-operator model; the embedding model is not needed.
 */

import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sessionOptions } from '../engine/embeddingWorker.js';

// cspell:words matmul

const serverDir = path.join(__dirname, '..', '..');

/** An ONNX model with one operator, `c = MatMul(a, b)`, from `src/ops/registry.js` of transformers.js. */
const MATMUL_MODEL = 'CAkSADo3ChEKAWEKAWISAWMiBk1hdE11bBIBcloJCgFhEgQKAggBWgkKAWISBAoCCAFiCQoBYxIECgIIAUICEBQ=';

const PAUSES = 25;
const PAUSE_MS = 20;

/** The median CPU time in ms that a fresh process uses in a pause after a run, for each set of options. */
function cpuPerPause(options: object[]): number[] {
	const script = `
		const { createRequire } = require('node:module');
		// The copy of ONNX Runtime that transformers.js loads, which is the one the worker runs.
		const { InferenceSession, Tensor } = createRequire(require.resolve('@huggingface/transformers'))('onnxruntime-node');
		(async () => {
			const size = 600;
			const input = new Tensor('float32', new Float32Array(size * size).fill(0.5), [size, size]);
			const medians = [];
			for (const options of ${JSON.stringify(options)}) {
				const session = await InferenceSession.create(Buffer.from('${MATMUL_MODEL}', 'base64'), options);
				const used = [];
				for (let i = 0; i < ${PAUSES}; i++) {
					await session.run({ a: input, b: input });
					const before = process.cpuUsage();
					await new Promise((resolve) => setTimeout(resolve, ${PAUSE_MS}));
					const { user, system } = process.cpuUsage(before);
					used.push((user + system) / 1000);
				}
				await session.release();
				medians.push(used.sort((a, b) => a - b)[Math.floor(used.length / 2)]);
			}
			process.stdout.write(JSON.stringify(medians));
		})();
	`;
	const result = spawnSync(process.execPath, ['-e', script], {
		cwd: serverDir,
		encoding: 'utf-8',
		env: { ...process.env, ORT_DISABLE_TELEMETRY: '1' },
		timeout: 60_000,
	});
	expect(result.status, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
}

describe('sessionOptions', () => {
	// With one core, ONNX Runtime's second thread has no core of its own to spin on.
	it.skipIf(os.availableParallelism() < 2)(
		'lets the threads of ONNX Runtime sleep between two runs',
		() => {
			const { extra: _extra, ...spinning } = sessionOptions(2);

			const [byDefault, asleep] = cpuPerPause([spinning, sessionOptions(2)]);

			expect(byDefault, `CPU per pause: ${byDefault} ms by default, ${asleep} ms with the options`).toBeGreaterThan(
				5 * asleep,
			);
		},
		90_000,
	);
});
