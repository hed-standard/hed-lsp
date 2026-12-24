/**
 * Fault injection for the embedding worker. The real worker runs; it is sent one message more than the
 * engine sends, which is not a request, so it throws outside a call and its thread ends, as in a crash.
 */

import { Worker } from 'node:worker_threads';

/** Stop the worker in every embed from now on, before it answers. Returns the function that ends this. */
export function stopWorkerOnEveryEmbed(): () => void {
	const original = Worker.prototype.postMessage;
	Worker.prototype.postMessage = function (this: Worker, value: unknown, ...rest: never[]): void {
		original.call(this, value, ...rest);
		if ((value as { type?: string } | null)?.type === 'embed') {
			original.call(this, null);
		}
	};
	return () => {
		Worker.prototype.postMessage = original;
	};
}
