/**
 * Vitest setup file. The ESM build of hed-validator, which Vitest loads, reads `navigator` when it is
 * imported, and Node has that global only from version 21, so on Node 20 it is provided here. The
 * CommonJS build, which the compiled engine loads, does not need it.
 */

if (typeof globalThis.navigator === 'undefined') {
	// @ts-expect-error - only what the environment check reads
	globalThis.navigator = {
		userAgent: 'node',
	};
}
