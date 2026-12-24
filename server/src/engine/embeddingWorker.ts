/**
 * The embedding worker: the thread that owns the ONNX pipeline of transformers.js. ONNX Runtime runs
 * a model synchronously, so inference on the main thread stops its event loop for the length of a
 * call (300 to 860 ms for one query on a laptop). Here it stops only this thread.
 *
 * The main thread (`embeddings.ts`) keeps the tag vectors and every search; only text-to-vector calls
 * cross the thread. This module imports nothing of the engine, so the main thread never loads
 * transformers.js, which imports sharp when it loads; a second load of sharp in a second thread is
 * what the split avoids. It is compiled by tsc to `out/engine/embeddingWorker.js` and bundled by
 * esbuild to `out/embeddingWorker.js`, beside the module that starts it in each layout.
 */

import { parentPort, workerData } from 'node:worker_threads';

/**
 * What the thread tells the main thread through shared memory, which a process that is exiting can
 * still read: its `exit` event runs no more messages, but it can wait on a cell.
 */
export const WORKER_STATE = {
	/** The thread has not run this module yet, so no native code of the model runs. */
	starting: 0,
	/** The thread runs, and may be inside a native call. */
	running: 1,
	/** The thread is past its last native call of the model, and is ending or has ended. */
	ended: 2,
	/** The process ends, and a thread that has not started yet must not start. */
	refused: 3,
} as const;

/** The data the worker is created with. */
export interface WorkerData {
	/** One `Int32Array` cell that holds a `WORKER_STATE`. */
	state: SharedArrayBuffer;
}

/** How the pipeline is loaded; the fields the main thread used to pass to transformers.js itself. */
export interface LoadRequest {
	type: 'load';
	id: number;
	modelId: string;
	dtype: string;
	cacheDir: string;
	allowDownload: boolean;
	/** ONNX Runtime's `intraOpNumThreads`, without spinning; ONNX Runtime sizes its own pool, which spins, when unset. */
	threads?: number;
	/** transformers.js's `env.remoteHost`; its own default, the Hugging Face Hub, when unset. */
	remoteHost?: string;
}

/** Embed one text or a batch of texts. */
export interface EmbedRequest {
	type: 'embed';
	id: number;
	input: string | string[];
	pooling: string;
	normalize: boolean;
}

/** End every model download in flight, and allow none until the next load allows them. */
export interface StopDownloadsRequest {
	type: 'stopDownloads';
}

/**
 * Release the model and end the thread. Ending it from the outside (`worker.terminate()`, or the exit
 * of the process) while ONNX Runtime loads or runs a model aborts the whole process, because its
 * binding throws a C++ exception it cannot deliver. The thread handles this request between its native
 * calls, which are synchronous, so it always ends outside of one.
 */
export interface CloseRequest {
	type: 'close';
}

export type WorkerRequest = LoadRequest | EmbedRequest | StopDownloadsRequest | CloseRequest;

/** An error that crossed the thread, as its name and message. */
export interface WorkerError {
	name: string;
	message: string;
}

/** The progress transformers.js reports while it loads the model, passed on as it is. */
export interface ProgressData {
	status: string;
	progress?: number;
	file?: string;
}

export type WorkerResponse =
	| { type: 'progress'; id: number; data: ProgressData }
	| { type: 'loaded'; id: number }
	/** The output of the pipeline, flat: one text's vector, or a batch's vectors one after another. */
	| { type: 'embedded'; id: number; data: Float32Array }
	| { type: 'failed'; id: number; error: WorkerError };

// The types come from transformers.js; the module itself is imported only when a load runs.
type Transformers = typeof import('@huggingface/transformers');
type Extractor = ((
	input: string | string[],
	options: { pooling: string; normalize: boolean },
) => Promise<{ data: unknown }>) & { dispose(): Promise<unknown> };

let transformers: Transformers | null = null;
let extractor: Extractor | null = null;
/** Aborted by a stopDownloads request, which ends every model download in flight. */
let downloads = new AbortController();
/** How many stopDownloads requests have arrived, so a load can tell that one overtook it. */
let stops = 0;
/** transformers.js's own `env.remoteHost`, restored by a load that does not set one. */
let defaultRemoteHost: string | undefined;

function toWorkerError(error: unknown): WorkerError {
	if (error instanceof Error) {
		return { name: error.name, message: error.message };
	}
	return { name: 'Error', message: String(error) };
}

function post(response: WorkerResponse, transfer: ArrayBuffer[] = []): void {
	parentPort?.postMessage(response, transfer);
}

/**
 * The session options for a set number of threads. By default ONNX Runtime's own threads spin before they
 * sleep when they have no work, for a time that depends on the CPU: under 20 ms on an Apple laptop, and
 * 0.36 to 0.38 s on an Intel i9-13900K, longer than most pauses between two embeddings. Under a CPU quota,
 * such as a container's, that time is taken from the main thread and the model. With these options they
 * sleep at once; the vectors are the same.
 */
export function sessionOptions(threads: number) {
	return { intraOpNumThreads: threads, extra: { 'session.intra_op.allow_spinning': '0' } };
}

async function load(request: LoadRequest): Promise<void> {
	const stopsBefore = stops;
	// Dynamic import of the ES module, as the main thread did before the split. In the esbuild bundle on
	// Node 20, a stopDownloads request is handled while the import runs, and without the check below this
	// load would turn downloads back on and go on downloading. On Node 22 and 26, and in the output of tsc,
	// which turns the import into a require, the import was seen to finish before the next message.
	transformers ??= await import('@huggingface/transformers');
	const { env, pipeline } = transformers;
	env.cacheDir = request.cacheDir;
	env.allowRemoteModels = request.allowDownload && stops === stopsBefore;
	defaultRemoteHost ??= env.remoteHost;
	env.remoteHost = request.remoteHost ?? defaultRemoteHost;
	// Every model file is fetched through here, so a stopDownloads request can end a download in flight.
	env.fetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
		fetch(input, {
			...init,
			signal: init?.signal ? AbortSignal.any([init.signal, downloads.signal]) : downloads.signal,
		});
	const loaded = await pipeline('feature-extraction', request.modelId, {
		dtype: request.dtype as never,
		progress_callback: (data: ProgressData) => post({ type: 'progress', id: request.id, data }),
		...(request.threads === undefined ? {} : { session_options: sessionOptions(request.threads) }),
	});
	extractor = loaded as unknown as Extractor;
}

async function embed(request: EmbedRequest): Promise<Float32Array> {
	if (!extractor) {
		throw new Error('the embedding model is not loaded');
	}
	const output = await extractor(request.input, { pooling: request.pooling, normalize: request.normalize });
	const data = output.data;
	if (!(data instanceof Float32Array)) {
		throw new TypeError('the embedding pipeline did not return a Float32Array');
	}
	// A copy owns its buffer, so it can be transferred without moving memory the pipeline still uses.
	return data.slice();
}

async function close(): Promise<void> {
	downloads.abort();
	try {
		await extractor?.dispose();
	} catch {
		// The thread ends either way, and its memory with it.
	}
	process.exit(0);
}

async function handle(request: WorkerRequest): Promise<void> {
	if (request.type === 'close') {
		return close();
	}
	if (request.type === 'stopDownloads') {
		stops++;
		if (transformers) {
			transformers.env.allowRemoteModels = false;
		}
		downloads.abort();
		downloads = new AbortController();
		return;
	}
	try {
		if (request.type === 'load') {
			await load(request);
			post({ type: 'loaded', id: request.id });
		} else {
			const data = await embed(request);
			post({ type: 'embedded', id: request.id, data }, [data.buffer as ArrayBuffer]);
		}
	} catch (error) {
		post({ type: 'failed', id: request.id, error: toWorkerError(error) });
	}
}

/** Mark the thread as running, unless the process is already ending, and as ended when it ends. */
function claimState(): boolean {
	const cell = new Int32Array((workerData as WorkerData).state);
	if (Atomics.compareExchange(cell, 0, WORKER_STATE.starting, WORKER_STATE.running) !== WORKER_STATE.starting) {
		return false;
	}
	// Runs in this thread, on `close` and on an uncaught error alike.
	process.on('exit', () => {
		Atomics.store(cell, 0, WORKER_STATE.ended);
		Atomics.notify(cell, 0);
	});
	return true;
}

if (parentPort && claimState()) {
	parentPort.on('message', (request: WorkerRequest) => {
		void handle(request);
	});
}
