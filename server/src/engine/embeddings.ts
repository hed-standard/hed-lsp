/**
 * HED Tag Embeddings Module
 * Provides semantic similarity search using Qwen3-Embedding-0.6B.
 *
 * Uses @huggingface/transformers to run the model locally, on a worker thread (`embeddingWorker.ts`),
 * so inference never blocks the event loop of the language server or the daemon. This thread keeps
 * the tag vectors, the keyword index, and every search; only text-to-vector calls cross to the worker.
 * Model is downloaded on first use and cached.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ANCHOR_KEYWORDS } from './anchorKeywords.js';
import { dataDir, EMBEDDING_FILES } from './dataPath.js';
import {
	DEFAULT_QUERY_FORMAT,
	DTYPE,
	formatQuery,
	MODEL_ID,
	modelCacheDir,
	NORMALIZE,
	POOLING,
	type QueryFormat,
} from './embeddingConfig.js';
import type {
	ProgressData,
	WORKER_STATE,
	WorkerData,
	WorkerError,
	WorkerRequest,
	WorkerResponse,
} from './embeddingWorker.js';
import { lookupOwn } from './keywordLookup.js';
import { log } from './log.js';

/**
 * The files of the model in the cache that the feature-extraction pipeline loads: the
 * configuration, the tokenizer, and the weights of the quantization in use.
 */
const MODEL_CACHE_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', `onnx/model_${DTYPE}.onnx`];

/** The file name of the compiled embedding worker. */
export const EMBEDDING_WORKER_FILE = 'embeddingWorker.js';

/**
 * Find the compiled embedding worker, given the directory of the calling module. The compiled output
 * (out/engine/embeddings.js) and the esbuild bundle (out/server.js) both have it beside them, which
 * is the first candidate. The source layout (src/engine, where the tests run the TypeScript) has no
 * JavaScript worker, so the second candidate is the compiled one in out/engine; the test script
 * compiles before it runs. When neither exists, the first candidate is returned, and starting the
 * worker fails with an error that names it.
 */
export function resolveWorkerPath(startDir: string): string {
	const candidates = [
		path.join(startDir, EMBEDDING_WORKER_FILE),
		path.join(startDir, '..', '..', 'out', 'engine', EMBEDDING_WORKER_FILE),
	];
	return candidates.find((file) => fs.existsSync(file)) ?? candidates[0];
}

/**
 * How long `shutdown` waits for the worker to end. The worker ends between two native calls, and the
 * longest one, creating the model's session, takes seconds.
 */
export const WORKER_CLOSE_WAIT_MS = 5_000;

/**
 * How long the exit of the process waits for a native call that is still running; see `holdExit`. A
 * call on an overloaded machine was seen to take over 30 seconds, and giving up on one aborts the
 * process, so this is far longer than any call. It only keeps a thread that died without a word, such
 * as one out of memory, from holding the exit for ever.
 */
const EXIT_WAIT_MS = 600_000;

/** The states of the worker, as `WORKER_STATE` in embeddingWorker.ts, which this thread must not load. */
const STARTING: typeof WORKER_STATE.starting = 0;
const RUNNING: typeof WORKER_STATE.running = 1;
const REFUSED: typeof WORKER_STATE.refused = 3;

/** Worker stops without a successful embed between them, after which the model is given up on. */
const MAX_WORKER_STOPS = 2;

/**
 * The rejection of the calls in flight when the worker stops: on purpose (`shutdown`, `deleteCache`), or
 * by itself, which `onWorkerStopped` has already logged. Neither is logged again for the call.
 */
class WorkerStopped extends Error {
	constructor(
		message: string,
		readonly onPurpose: boolean,
	) {
		super(message);
		this.name = 'WorkerStopped';
	}
}

/** An error the worker reported, rebuilt with its name, so a check of the name or the text still works. */
function fromWorkerError(error: WorkerError): Error {
	const rebuilt = new Error(error.message);
	rebuilt.name = error.name;
	return rebuilt;
}

/** A call to the worker that has not been answered. */
interface PendingCall {
	resolve: (response: WorkerResponse) => void;
	reject: (error: Error) => void;
	onProgress?: (data: ProgressData) => void;
}

/** A request to the worker before it is given an id. */
type Unnumbered<T> = T extends { id: number } ? Omit<T, 'id'> : never;

/** The similarity `findSimilar` gives a match from the exact keyword index; every other match scores below it. */
export const EXACT_KEYWORD_SIMILARITY = 0.95;

/**
 * How `findSimilar` decides which similarities count. `absolute` keeps everything above fixed values and
 * is what production uses. `relative` places the cut in the distribution of the query's own similarities
 * over all tags. It did not clear its evaluation gate (docs/semantic-search.md), so only the eval harness
 * asks for it.
 */
export type SimilarityCut = 'absolute' | 'relative';

/** The lowest similarities that count: for a keyword to vote, and for a tag to match directly. */
export interface CutValues {
	keyword: number;
	tag: number;
}

/** Minimum similarity to consider a keyword match, with the absolute cut. */
const KEYWORD_THRESHOLD = 0.6;
/** Minimum similarity for a direct tag match, with the absolute cut. */
const TAG_THRESHOLD = 0.5;

/** The relative cut: the share of the tags above the keyword cut, and how far above it the tag cut lies. */
const RELATIVE_TOP_SHARE = 0.05;
const RELATIVE_TAG_MARGIN = 0.04;

/**
 * The cut for one query, given its similarity to every tag. The relative keyword cut is the 95th percentile
 * of those similarities, and the relative tag cut lies a fixed margin above it.
 */
export function similarityCut(tagSimilarities: readonly number[], cut: SimilarityCut): CutValues {
	if (cut === 'absolute' || tagSimilarities.length === 0) {
		return { keyword: KEYWORD_THRESHOLD, tag: TAG_THRESHOLD };
	}
	const descending = [...tagSimilarities].sort((a, b) => b - a);
	const keyword = descending[Math.floor(RELATIVE_TOP_SHARE * descending.length)];
	return { keyword, tag: keyword + RELATIVE_TAG_MARGIN };
}

/**
 * Embedding entry for a HED tag.
 */
export interface TagEmbedding {
	/** Tag short form (e.g., "Building") */
	tag: string;
	/** Tag long form path */
	longForm: string;
	/** Library prefix (e.g., "sc:" for SCORE) */
	prefix: string;
	/** The embedding vector */
	vector: number[];
}

/**
 * Embedding entry for a curated keyword.
 * Keywords act as "anchors" that vote for HED tags.
 */
export interface KeywordEmbedding {
	/** The keyword (e.g., "marmoset", "mouse") */
	keyword: string;
	/** HED tags this keyword points to */
	targets: string[];
	/** The embedding vector */
	vector: number[];
}

/**
 * Embeddings database stored on disk.
 * Version 3.0+ includes both tag and keyword embeddings.
 */
interface EmbeddingsDatabase {
	version: string;
	modelId: string;
	schemaVersion: string;
	dimensions: number;
	tags: TagEmbedding[];
	/** Keyword embeddings for dual-embedding search (v3.0+) */
	keywords?: KeywordEmbedding[];
}

/**
 * Semantic search result.
 */
export interface SemanticMatch {
	tag: string;
	longForm: string;
	prefix: string;
	similarity: number;
}

/**
 * Configuration for the embedding service.
 */
export interface EmbeddingConfig {
	/** Model ID on Hugging Face */
	modelId: string;
	/** Data type for model (fp32, fp16, q8, uint8) */
	dtype: 'fp32' | 'fp16' | 'q8' | 'uint8';
	/** Whether the settings turn embeddings on; a call made `onRequest` works without it. */
	enabled: boolean;
}

const DEFAULT_CONFIG: EmbeddingConfig = {
	modelId: MODEL_ID,
	dtype: DTYPE,
	enabled: false, // Disabled by default - requires ~600MB model download
};

/**
 * How the model is loaded. Both fields are optional, and the defaults are what the language server
 * and the CLI have always done.
 */
export interface RuntimeOptions {
	/**
	 * Threads ONNX Runtime uses inside one operator, as a positive integer. When unset, ONNX Runtime
	 * sizes its own pool from the visible cores. Setting it also turns off the spinning of these threads,
	 * inside an inference as well as between two: a thread that waits for work sleeps.
	 */
	threads?: number;
	/** Whether a model that is not cached may be downloaded. Defaults to true. */
	allowDownload?: boolean;
	/**
	 * The host model files are downloaded from, as transformers.js's `env.remoteHost`, such as a mirror
	 * of the Hugging Face Hub. When unset, transformers.js uses its default, the Hub. transformers.js runs
	 * on the worker thread, so its settings can only be changed through these options.
	 */
	remoteHost?: string;
}

/**
 * Progress callback for model download.
 */
export type ProgressCallback = (progress: {
	status: 'downloading' | 'loading' | 'ready' | 'error' | 'stopped';
	message: string;
	progress?: number; // 0-100
}) => void;

/**
 * Embeddings Manager for semantic search using Qwen3-Embedding.
 * Implements dual-embedding architecture: keywords as anchors + direct tag matching.
 */
class EmbeddingsManager {
	private tagEmbeddings: Map<string, TagEmbedding> = new Map();
	private keywordEmbeddings: KeywordEmbedding[] = [];
	private config: EmbeddingConfig = DEFAULT_CONFIG;
	private modelLoaded = false;
	private embeddingsLoaded = false;
	private embedFailures = 0;
	private dimensions = 1024; // Qwen3-Embedding-0.6B output dimension
	private loading: Promise<boolean> | null = null;
	private progressCallback: ProgressCallback | null = null;
	private threads: number | undefined = undefined;
	private allowDownload = true;
	private remoteHost: string | undefined = undefined;
	/** Set by `stopDownloads` until downloads are allowed again by `setRuntimeOptions`. */
	private downloadsStopped = false;
	/** The thread that runs the model, started by the first load; null until then and after it stops. */
	private worker: Worker | null = null;
	/** Calls to the worker that have not been answered, by request id. */
	private readonly pending = new Map<number, PendingCall>();
	private nextRequestId = 0;
	/**
	 * Whether the model is given up on, after a load that failed or a worker that kept stopping. Unlike
	 * the setting (`config.enabled`), it holds for every caller, until `setEnabled(true)` or a load succeeds.
	 */
	private failed = false;
	/** Whether a caller of the running load asked `onRequest`, so its outcome matters with the setting off. */
	private loadRequested = false;
	/** Times the worker stopped by itself since the last embed that succeeded. */
	private workerStops = 0;
	/** How many times `stopDownloads` was called, so a load can tell that one happened while it ran. */
	private downloadStops = 0;

	/**
	 * Set how the model is loaded. The options apply the next time the model loads; a model that is
	 * already loaded keeps the options it was loaded with. Each call replaces the previous options,
	 * so an empty object restores the defaults. Throws a RangeError for a thread count that is not a
	 * positive integer.
	 */
	setRuntimeOptions(options: RuntimeOptions): void {
		const { threads, allowDownload = true, remoteHost } = options;
		if (threads !== undefined && (!Number.isInteger(threads) || threads < 1)) {
			throw new RangeError(`threads must be a positive integer, got ${threads}`);
		}
		this.threads = threads;
		this.allowDownload = allowDownload;
		this.remoteHost = remoteHost;
		this.downloadsStopped = !allowDownload && this.downloadsStopped;
	}

	/**
	 * End every model download now, including one in flight, and allow none until
	 * `setRuntimeOptions` allows downloads again. A load that was downloading fails and resolves
	 * false, without an error report; a file only partly written is removed by transformers.js,
	 * which writes each file under a temporary name and renames it when it is complete.
	 */
	stopDownloads(): void {
		this.allowDownload = false;
		this.downloadsStopped = true;
		this.downloadStops++;
		this.worker?.postMessage({ type: 'stopDownloads' } satisfies WorkerRequest);
	}

	/**
	 * Stop the worker thread, and with it the model. Calls in flight fail now; the next embed starts a
	 * new worker and loads the model again. The daemon calls this when it shuts down. An idle worker
	 * never keeps a process alive, so a process that simply exits does not need it.
	 *
	 * The worker is asked to end, never terminated: see `CloseRequest`. It ends once its native call in
	 * progress returns. The wait for that is bounded by `waitMs`; a worker that is still busy then ends
	 * by itself later, or at the exit of the process, which waits for it (`holdExit`). Resolves whether
	 * the worker has ended.
	 */
	async shutdown(waitMs: number = WORKER_CLOSE_WAIT_MS): Promise<boolean> {
		const worker = this.worker;
		if (!worker) {
			return true;
		}
		this.worker = null;
		this.modelLoaded = false;
		// The timer below keeps the process alive for the wait, and nothing does after it.
		worker.unref();
		const ended = new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), waitMs);
			worker.once('exit', () => {
				clearTimeout(timer);
				resolve(true);
			});
		});
		worker.postMessage({ type: 'close' } satisfies WorkerRequest);
		this.rejectPending(new WorkerStopped('the embedding worker was stopped', true));
		return ended;
	}

	/**
	 * Keep the exit of the process from ending a worker inside a native call. Node ends the threads of a
	 * process that exits, by `process.exit` or because nothing is left to do, and ending this one while
	 * ONNX Runtime loads or runs the model aborts the process with SIGABRT (see `CloseRequest`). So the
	 * `exit` event asks the worker to end and blocks until it is past its last native call.
	 */
	private holdExit(worker: Worker, state: Int32Array): void {
		const onProcessExit = (): void => {
			// A thread that has not started yet has no native call to wait for, and now never makes one.
			if (Atomics.compareExchange(state, 0, STARTING, REFUSED) === STARTING) {
				return;
			}
			worker.postMessage({ type: 'close' } satisfies WorkerRequest);
			// Returns at once when the worker has ended, because the cell no longer says it runs.
			Atomics.wait(state, 0, RUNNING, EXIT_WAIT_MS);
		};
		process.on('exit', onProcessExit);
		worker.once('exit', () => process.off('exit', onProcessExit));
	}

	/** Start the worker thread. It is unreferenced while it has no call to answer. */
	private startWorker(): Worker {
		// ONNX Runtime sends usage telemetry to Microsoft unless this is set. transformers.js sets it, but
		// on a worker that changes only the worker's copy of the environment, which native code does not
		// read, so it is set here. Without it the runtime calls home, and its upload thread can abort the
		// process at exit (`recursive_mutex lock failed`).
		process.env.ORT_DISABLE_TELEMETRY = '1';
		const state = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
		const worker = new Worker(resolveWorkerPath(__dirname), { workerData: { state } satisfies WorkerData });
		this.holdExit(worker, new Int32Array(state));
		worker.unref();
		worker.on('message', (response: WorkerResponse) => this.onWorkerMessage(response));
		worker.on('error', (error) =>
			this.onWorkerStopped(worker, error instanceof Error ? error : new Error(String(error))),
		);
		worker.on('exit', (code) =>
			this.onWorkerStopped(worker, new Error(`the embedding worker exited with code ${code}`)),
		);
		return worker;
	}

	/**
	 * Send a request to the worker, starting it if none runs, and resolve with its answer. A `failed`
	 * answer rejects with the error the worker reported. The worker is referenced while any call is in
	 * flight, so a process waiting for an answer stays alive until it comes.
	 */
	private call(request: Unnumbered<WorkerRequest>, onProgress?: (data: ProgressData) => void): Promise<WorkerResponse> {
		if (!this.worker) {
			this.worker = this.startWorker();
		}
		const worker = this.worker;
		const id = ++this.nextRequestId;
		if (this.pending.size === 0) {
			worker.ref();
		}
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject, onProgress });
			worker.postMessage({ ...request, id } as WorkerRequest);
		});
	}

	private onWorkerMessage(response: WorkerResponse): void {
		const call = this.pending.get(response.id);
		if (!call) {
			return;
		}
		if (response.type === 'progress') {
			call.onProgress?.(response.data);
			return;
		}
		this.pending.delete(response.id);
		if (this.pending.size === 0) {
			this.worker?.unref();
		}
		if (response.type === 'failed') {
			call.reject(fromWorkerError(response.error));
		} else {
			call.resolve(response);
		}
	}

	/**
	 * The worker stopped without being asked: it threw outside a call, or its thread ended. Every call in
	 * flight fails with the reason, the stop is logged once, and the next embed starts a new worker.
	 * A worker that stops again before any embed succeeded would load the model anew for every embed, so
	 * the manager then turns itself off, as after a load that fails, until `setEnabled` turns it on or
	 * a load on request succeeds.
	 * There is no fallback to inference on this thread. A worker stopped on purpose is no longer
	 * `this.worker`, so its exit is ignored, and so is the exit that follows an error.
	 */
	private onWorkerStopped(worker: Worker, reason: Error): void {
		if (this.worker !== worker) {
			return;
		}
		this.worker = null;
		this.modelLoaded = false;
		this.workerStops++;
		if (this.workerStops < MAX_WORKER_STOPS) {
			log.error('[HED Embeddings] The embedding worker stopped:', reason);
		} else {
			this.failed = true;
			log.error('[HED Embeddings] The embedding worker stopped again, so semantic search is off:', reason);
			this.report({ status: 'error', message: 'Semantic search is off: the embedding model keeps stopping' });
		}
		this.rejectPending(new WorkerStopped(`the embedding worker stopped: ${reason.message}`, false));
	}

	/** Report progress to the callback. One that throws, such as on a closed connection, fails no load. */
	private report(update: Parameters<ProgressCallback>[0]): void {
		try {
			this.progressCallback?.(update);
		} catch (error) {
			log.error('[HED Embeddings] The progress callback failed:', error);
		}
	}

	private rejectPending(reason: Error): void {
		const calls = [...this.pending.values()];
		this.pending.clear();
		for (const call of calls) {
			call.reject(reason);
		}
	}

	/** Whether a load of the model is running, which may be downloading it. */
	isLoading(): boolean {
		return this.loading !== null;
	}

	/**
	 * Whether every file the model needs is in the cache. transformers.js writes each file under a
	 * temporary name and renames it when it is complete, so a file present is a complete file.
	 */
	isModelCacheComplete(): boolean {
		const modelDir = path.join(this.getCacheDir(), ...this.config.modelId.split('/'));
		return MODEL_CACHE_FILES.every((file) => fs.existsSync(path.join(modelDir, file)));
	}

	/**
	 * Set a callback to receive progress updates during model download.
	 */
	setProgressCallback(callback: ProgressCallback | null): void {
		this.progressCallback = callback;
	}

	/**
	 * Initialize the embedding model.
	 * Downloads on first use, then cached by transformers.js
	 *
	 * `onRequest` is for a caller that was asked for semantic results by name: it loads the model also
	 * while the setting is off, which it does not change, and tries again after a load that failed.
	 */
	async initializeModel(onRequest = false): Promise<boolean> {
		if (!onRequest && !this.usable(false)) {
			log.info('[HED Embeddings] Embeddings disabled in config');
			return false;
		}

		if (this.modelLoaded) return true;

		this.loadRequested ||= onRequest;
		// Prevent multiple simultaneous loads
		if (this.loading) return this.loading;

		this.loading = this._loadModel();
		const result = await this.loading;
		this.loading = null;
		this.loadRequested = false;
		return result;
	}

	private async _loadModel(retry = true): Promise<boolean> {
		const stopsBefore = this.downloadStops;
		const allowDownload = this.allowDownload;
		try {
			log.info('[HED Embeddings] Loading Qwen3-Embedding model...');
			this.report({
				status: 'loading',
				message: 'Initializing semantic search model...',
			});

			const cacheDir = this.getCacheDir();
			log.info(`[HED Embeddings] Cache directory: ${cacheDir}`);

			// Track download progress
			let lastProgress = 0;
			const progressHandler = (data: ProgressData) => {
				if (data.status === 'progress' && data.progress !== undefined) {
					const progress = Math.round(data.progress);
					if (progress !== lastProgress && progress % 5 === 0) {
						lastProgress = progress;
						// transformers.js reports reading a cached file the same way as downloading one; with
						// downloads off every file comes from the cache, so that progress is loading.
						this.report({
							status: allowDownload ? 'downloading' : 'loading',
							message: `${allowDownload ? 'Downloading' : 'Loading cached'} model: ${progress}%`,
							progress,
						});
					}
				} else if (data.status === 'done') {
					this.report({
						status: 'loading',
						message: 'Loading model into memory...',
					});
				}
			};

			// The worker imports transformers.js and creates the feature extraction pipeline; it sends the
			// progress of the load back as it goes.
			await this.call(
				{
					type: 'load',
					modelId: this.config.modelId,
					dtype: this.config.dtype,
					cacheDir,
					allowDownload,
					threads: this.threads,
					remoteHost: this.remoteHost,
				},
				progressHandler,
			);

			this.modelLoaded = true;
			this.failed = false;
			log.info('[HED Embeddings] Model loaded successfully');
			// Semantic search can be turned off while a cached model loads; the model then stays unused.
			this.report(
				this.config.enabled || this.loadRequested
					? { status: 'ready', message: 'Semantic search ready' }
					: { status: 'stopped', message: 'Semantic search is off' },
			);
			return true;
		} catch (error) {
			const workerStopped = error instanceof WorkerStopped;
			if (workerStopped && error.onPurpose) {
				// The worker was stopped on purpose, by a shutdown or a cache deletion; that is not a failure.
				log.info('[HED Embeddings] Model load stopped with the embedding worker');
				this.report({ status: 'stopped', message: 'Model load stopped' });
				return false;
			}
			const couldNotDownload = !allowDownload || this.downloadStops !== stopsBefore;
			if (retry && !workerStopped && couldNotDownload && this.allowDownload) {
				// This load was not allowed to download, or was stopped, and downloads were allowed before it
				// failed. The caller that allowed them joined this load, so it starts over instead of failing.
				log.info('[HED Embeddings] Downloads are allowed now; loading the model again');
				return this._loadModel(false);
			}
			// A stop ends only a load that could download. One that reads a cached model goes on, so its
			// failure is a failure, also when a stop was asked for while it ran.
			const canceled = allowDownload || /abort/i.test(`${(error as Error)?.name} ${error}`);
			if (this.downloadsStopped && this.downloadStops !== stopsBefore && canceled) {
				// The caller stopped the download on purpose; that is not an error to show.
				log.info('[HED Embeddings] Model download stopped');
				this.report({ status: 'stopped', message: 'Model download stopped' });
				return false;
			}
			if (!workerStopped) {
				log.error('[HED Embeddings] Failed to load model:', error);
				if (!this.config.enabled && !this.loadRequested) {
					// Semantic search was turned off while the model loaded, so its failure concerns no one.
					this.report({ status: 'stopped', message: 'Semantic search is off' });
					return false;
				}
			}
			this.report({
				status: 'error',
				message: `Failed to load model: ${error}`,
			});
			this.failed = true;
			return false;
		}
	}

	/**
	 * Load pre-computed embeddings from file.
	 * Loads both tag embeddings and keyword embeddings for dual-embedding search.
	 */
	async loadEmbeddings(): Promise<boolean> {
		if (this.embeddingsLoaded) return true;

		try {
			// The compact version comes first in EMBEDDING_FILES (smaller file), then the full version
			const dir = dataDir();
			const embeddingsPath = EMBEDDING_FILES.map((name) => path.join(dir, name)).find((file) => fs.existsSync(file));
			if (embeddingsPath) {
				const data = fs.readFileSync(embeddingsPath, 'utf-8');
				const db: EmbeddingsDatabase = JSON.parse(data);

				// Load tag embeddings
				for (const entry of db.tags) {
					const key = `${entry.prefix}${entry.tag}`.toLowerCase();
					this.tagEmbeddings.set(key, entry);
				}

				// Load keyword embeddings (v3.0+)
				if (db.keywords && db.keywords.length > 0) {
					this.keywordEmbeddings = db.keywords;
					log.info(`[HED Embeddings] Loaded ${this.keywordEmbeddings.length} keyword embeddings`);
				}

				this.dimensions = db.dimensions;
				this.embeddingsLoaded = true;
				log.info(`[HED Embeddings] Loaded ${this.tagEmbeddings.size} tag embeddings`);
				return true;
			}
		} catch (error) {
			log.error('[HED Embeddings] Failed to load pre-computed embeddings:', error);
		}

		log.info('[HED Embeddings] No pre-computed embeddings found');
		return false;
	}

	/**
	 * Save embeddings to file for faster future loads.
	 */
	async saveEmbeddings(schemaVersion: string): Promise<void> {
		const embeddingsPath = path.join(dataDir(), 'tag-embeddings.json');
		const outputDir = path.dirname(embeddingsPath);

		if (!fs.existsSync(outputDir)) {
			fs.mkdirSync(outputDir, { recursive: true });
		}

		const db: EmbeddingsDatabase = {
			version: '3.0',
			modelId: this.config.modelId,
			schemaVersion,
			dimensions: this.dimensions,
			tags: Array.from(this.tagEmbeddings.values()),
			keywords: this.keywordEmbeddings,
		};

		fs.writeFileSync(embeddingsPath, JSON.stringify(db));
		log.info(
			`[HED Embeddings] Saved ${this.tagEmbeddings.size} tag embeddings and ${this.keywordEmbeddings.length} keyword embeddings to disk`,
		);
	}

	/**
	 * Generate embedding for a single text. While embeddings are turned off (`setEnabled(false)`) the
	 * answer is null, also with the model loaded, and it does not count as a failure. With `onRequest`
	 * the setting does not matter; a model that is given up on answers null either way.
	 */
	async embed(text: string, onRequest = false): Promise<number[] | null> {
		if (!this.usable(onRequest)) {
			return null;
		}
		if (!this.modelLoaded) {
			const loaded = await this.initializeModel(onRequest);
			if (!loaded) {
				this.embedFailures++;
				return null;
			}
			if (!this.usable(onRequest)) {
				// Turned off while the model loaded.
				return null;
			}
		}

		try {
			const data = await this.embedOnWorker(text);

			// Convert to regular array
			const embedding = Array.from(data);
			return embedding.slice(0, this.dimensions);
		} catch (error) {
			this.embedFailures++;
			// The stop of the worker is logged once, where it is noticed.
			if (!(error instanceof WorkerStopped)) {
				log.error('[HED Embeddings] Embedding failed:', error);
			}
			return null;
		}
	}

	/** Run the pipeline on the worker and return its flat output. */
	private async embedOnWorker(input: string | string[]): Promise<Float32Array> {
		const response = await this.call({ type: 'embed', input, pooling: POOLING, normalize: NORMALIZE });
		if (response.type !== 'embedded') {
			throw new Error(`the embedding worker answered an embed with ${response.type}`);
		}
		this.workerStops = 0;
		return response.data;
	}

	/**
	 * Number of embed calls that failed since startup. Callers that must not score a
	 * silent failure (the eval harness) compare this before and after a run.
	 */
	embedFailureCount(): number {
		return this.embedFailures;
	}

	/**
	 * Generate embeddings for multiple texts (batch). Null while embeddings are turned off, as `embed`.
	 */
	async embedBatch(texts: string[]): Promise<number[][] | null> {
		if (!this.usable(false)) return null;
		if (!this.modelLoaded) {
			const loaded = await this.initializeModel();
			if (!loaded || !this.usable(false)) return null;
		}

		try {
			// Convert to array of arrays
			const data = Array.from(await this.embedOnWorker(texts));
			const embeddings: number[][] = [];

			for (let i = 0; i < texts.length; i++) {
				const start = i * this.dimensions;
				embeddings.push(data.slice(start, start + this.dimensions));
			}

			return embeddings;
		} catch (error) {
			if (!(error instanceof WorkerStopped)) {
				log.error('[HED Embeddings] Batch embedding failed:', error);
			}
			return null;
		}
	}

	/**
	 * Add a tag embedding to the database.
	 */
	addTagEmbedding(tag: string, longForm: string, prefix: string, vector: number[]): void {
		const key = `${prefix}${tag}`.toLowerCase();
		this.tagEmbeddings.set(key, { tag, longForm, prefix, vector });
	}

	/**
	 * Find tags matching a keyword from the deterministic index.
	 * Returns tags with boosted similarity (0.95) for exact keyword matches.
	 */
	findByKeyword(query: string): SemanticMatch[] {
		const normalizedQuery = query.toLowerCase().trim();
		// Try exact match first, then try with spaces converted to hyphens.
		// ANCHOR_KEYWORDS uses hyphens (e.g., "muscle-artifact") but callers may
		// pass spaces (e.g., "muscle artifact").
		const matchingTags =
			lookupOwn(ANCHOR_KEYWORDS, normalizedQuery) || lookupOwn(ANCHOR_KEYWORDS, normalizedQuery.replace(/\s+/g, '-'));

		if (!matchingTags) {
			return [];
		}

		const results: SemanticMatch[] = [];
		for (const tagName of matchingTags) {
			// Find the tag in our embeddings to get full info
			const key = tagName.toLowerCase();
			const entry = this.tagEmbeddings.get(key);
			if (entry) {
				results.push({
					tag: entry.tag,
					longForm: entry.longForm,
					prefix: entry.prefix,
					similarity: EXACT_KEYWORD_SIMILARITY,
				});
			}
		}

		return results;
	}

	/**
	 * Find semantically similar tags using dual-embedding architecture.
	 *
	 * Algorithm:
	 * 1. Search keyword embeddings - find similar keywords, collect votes for target tags
	 * 2. Search tag embeddings - find similar tags directly
	 * 3. Combine evidence: tags from BOTH sources get boosted confidence
	 *
	 * Example: Query "bird"
	 * - Keyword search finds "bird" close to "dog", "cat" → votes for Animal
	 * - Tag search finds "bird" close to "Animal" directly
	 * - Animal gets evidence from both sources → high confidence
	 *
	 * `cut` chooses which similarities count as evidence; see `SimilarityCut`. `onRequest` as in `embed`.
	 */
	async findSimilar(
		query: string,
		topK: number = 10,
		format: QueryFormat = DEFAULT_QUERY_FORMAT,
		cut: SimilarityCut = 'absolute',
		onRequest = false,
	): Promise<SemanticMatch[]> {
		// Try to load pre-computed embeddings first
		await this.loadEmbeddings();

		if (this.tagEmbeddings.size === 0) {
			log.info('[HED Embeddings] No embeddings available for search');
			return [];
		}

		// First, check deterministic keyword index for exact matches
		const exactKeywordMatches = this.findByKeyword(query);
		if (exactKeywordMatches.length > 0) {
			// Exact keyword match - return these with highest confidence
			return exactKeywordMatches.slice(0, topK);
		}

		// Generate query embedding for semantic search (lowercase)
		const queryEmbedding = await this.embed(formatQuery(query.toLowerCase(), format), onRequest);
		if (!queryEmbedding) {
			return [];
		}

		// ============ DUAL-EMBEDDING SEARCH ============

		const tagSimilarities = Array.from(this.tagEmbeddings.values(), (entry) => ({
			entry,
			similarity: this.cosineSimilarity(queryEmbedding, entry.vector),
		}));
		const cutValues = similarityCut(
			tagSimilarities.map((tag) => tag.similarity),
			cut,
		);

		// 1. Search KEYWORD embeddings - collect votes for tags
		const tagVotes: Map<string, { votes: number; maxSimilarity: number }> = new Map();
		const TOP_KEYWORDS = 10; // Number of similar keywords to consider

		if (this.keywordEmbeddings.length > 0) {
			// Find most similar keywords to query
			const keywordSimilarities: { keyword: KeywordEmbedding; similarity: number }[] = [];

			for (const kw of this.keywordEmbeddings) {
				const similarity = this.cosineSimilarity(queryEmbedding, kw.vector);
				if (similarity >= cutValues.keyword) {
					keywordSimilarities.push({ keyword: kw, similarity });
				}
			}

			// Sort by similarity and take top keywords
			keywordSimilarities.sort((a, b) => b.similarity - a.similarity);
			const topKeywords = keywordSimilarities.slice(0, TOP_KEYWORDS);

			// Each similar keyword votes for its target tags
			for (const { keyword, similarity } of topKeywords) {
				for (const targetTag of keyword.targets) {
					const existing = tagVotes.get(targetTag);
					if (existing) {
						existing.votes++;
						existing.maxSimilarity = Math.max(existing.maxSimilarity, similarity);
					} else {
						tagVotes.set(targetTag, { votes: 1, maxSimilarity: similarity });
					}
				}
			}
		}

		// 2. Search TAG embeddings - find directly similar tags
		const directMatches: Map<string, { entry: TagEmbedding; similarity: number }> = new Map();

		for (const { entry, similarity } of tagSimilarities) {
			if (similarity >= cutValues.tag) {
				directMatches.set(entry.tag, { entry, similarity });
			}
		}

		// 3. Combine evidence - union of keyword votes and direct matches
		const combinedScores: Map<
			string,
			{
				entry: TagEmbedding;
				keywordVotes: number;
				keywordSimilarity: number;
				directSimilarity: number;
				combinedScore: number;
			}
		> = new Map();

		// Add tags from keyword votes
		for (const [tagName, { votes, maxSimilarity }] of tagVotes) {
			const entry = this.tagEmbeddings.get(tagName.toLowerCase());
			if (entry) {
				const directMatch = directMatches.get(tagName);
				const directSim = directMatch?.similarity ?? 0;

				// Combined score: boost when evidence from both sources
				// Base: keyword similarity weighted by vote count
				// Boost: multiply by 1.5 if also matched directly
				const keywordScore = maxSimilarity * (1 + Math.log(votes + 1) * 0.2);
				const boostMultiplier = directSim > 0 ? 1.5 : 1.0;
				const combinedScore = keywordScore * boostMultiplier + directSim * 0.3;

				combinedScores.set(tagName, {
					entry,
					keywordVotes: votes,
					keywordSimilarity: maxSimilarity,
					directSimilarity: directSim,
					combinedScore,
				});
			}
		}

		// Add direct matches that weren't voted for
		for (const [tagName, { entry, similarity }] of directMatches) {
			if (!combinedScores.has(tagName)) {
				combinedScores.set(tagName, {
					entry,
					keywordVotes: 0,
					keywordSimilarity: 0,
					directSimilarity: similarity,
					combinedScore: similarity,
				});
			}
		}

		// Sort by combined score and create results
		const sortedResults = Array.from(combinedScores.entries())
			.sort((a, b) => b[1].combinedScore - a[1].combinedScore)
			.slice(0, topK);

		return sortedResults.map(([_tagName, data]) => ({
			tag: data.entry.tag,
			longForm: data.entry.longForm,
			prefix: data.entry.prefix,
			// Use combined score as similarity (capped at 0.95 since exact keyword would be 0.95)
			similarity: Math.min(data.combinedScore, 0.94),
		}));
	}

	/** Whether the model may be used: the setting is on, or it is asked for, and it is not given up on. */
	private usable(onRequest: boolean): boolean {
		return !this.failed && (this.config.enabled || onRequest);
	}

	/**
	 * Check if embeddings are available, with `onRequest` also while the setting is off.
	 */
	isAvailable(onRequest = false): boolean {
		return this.usable(onRequest) && (this.modelLoaded || this.embeddingsLoaded);
	}

	/**
	 * Check if model is loaded.
	 */
	isModelLoaded(): boolean {
		return this.modelLoaded;
	}

	/**
	 * Get the number of loaded tag embeddings.
	 */
	size(): number {
		return this.tagEmbeddings.size;
	}

	/**
	 * Get the number of loaded keyword embeddings.
	 */
	keywordCount(): number {
		return this.keywordEmbeddings.length;
	}

	/**
	 * Turn embeddings on or off, as the settings say. Turning them on also gives a model that was given
	 * up on another try. Off, only a call made `onRequest` uses the model.
	 */
	setEnabled(enabled: boolean): void {
		this.config.enabled = enabled;
		if (enabled) {
			this.failed = false;
		}
	}

	/**
	 * Get the cache directory path for the model.
	 */
	getCacheDir(): string {
		return modelCacheDir();
	}

	/**
	 * Delete the cached model to free up disk space.
	 * Returns true if deletion was successful.
	 */
	async deleteCache(cacheDir: string = this.getCacheDir()): Promise<boolean> {
		try {
			// Same layout isModelCached checks: <cacheDir>/<org>/<name>.
			const modelDir = path.join(cacheDir, ...this.config.modelId.split('/'));

			if (fs.existsSync(modelDir)) {
				fs.rmSync(modelDir, { recursive: true, force: true });
				log.info(`[HED Embeddings] Deleted cache: ${modelDir}`);
				// The worker holds the deleted model; the next load starts a new one.
				await this.shutdown();
				return true;
			}
			log.info('[HED Embeddings] No cache to delete');
			return false;
		} catch (error) {
			log.error('[HED Embeddings] Failed to delete cache:', error);
			return false;
		}
	}

	/**
	 * Check if the model is cached locally.
	 */
	isModelCached(): boolean {
		// transformers.js caches under <cacheDir>/<org>/<name>, not the Hub's models--org--name layout.
		const modelDir = path.join(this.getCacheDir(), ...this.config.modelId.split('/'));
		return fs.existsSync(modelDir);
	}

	/**
	 * Compute cosine similarity between two vectors.
	 */
	private cosineSimilarity(a: number[], b: number[]): number {
		if (a.length !== b.length) return 0;

		let dotProduct = 0;
		for (let i = 0; i < a.length; i++) {
			dotProduct += a[i] * b[i];
		}

		// Vectors are already normalized
		return dotProduct;
	}
}

// Export singleton instance
export const embeddingsManager = new EmbeddingsManager();
