/**
 * How a client's `hed` section becomes the settings in effect. The invariant: whatever is missing, null,
 * or malformed, the engine is the local one and semantic search is off, so nothing leaves the machine
 * and nothing large is downloaded unless the client asked for it. What VS Code sends passes unchanged.
 */

import { describe, expect, it } from 'vitest';
import { effectiveEngineSettings } from '../remoteEngine.js';
import { defaultSettings, settingsFrom } from '../types.js';

describe('settingsFrom', () => {
	it.each([
		['undefined', undefined],
		['null', null],
		['a string', 'remote'],
		['a number', 1],
		['an array', [{ engine: { mode: 'remote' }, enableSemanticSearch: true }]],
		['an empty section', {}],
		['null values', { enableSemanticSearch: null, validateOnChange: null, schemaVersion: null, engine: null }],
		['undefined values', { enableSemanticSearch: undefined, validateOnChange: undefined }],
	])('gives the defaults and the local engine for %s', (_name, section) => {
		const settings = settingsFrom(section);
		expect(settings).toEqual(defaultSettings);
		expect(effectiveEngineSettings(settings).mode).toBe('local');
	});

	it.each([
		['an engine that is a string', { engine: 'remote' }],
		['an engine with a URL only', { engine: { url: 'http://127.0.0.1:1' } }],
		['an unknown mode', { engine: { mode: 'REMOTE' } }],
		['levels that are empty', { engine: { mode: 'remote' }, engineLevels: {} }],
		['levels with null entries', { engine: { mode: 'remote' }, engineLevels: { mode: null, url: null } }],
	])('stays on the local engine for %s', (_name, section) => {
		const settings = settingsFrom(section);
		expect(effectiveEngineSettings(settings).mode).toBe('local');
		expect(settings.enableSemanticSearch).toBe(false);
		expect(settings.validateOnChange).toBe(true);
	});

	it('passes the full section of the VS Code extension through unchanged', () => {
		const section = {
			schemaVersion: '8.4.0',
			maxNumberOfProblems: 7,
			validateOnChange: false,
			debounceMs: 0,
			enableSemanticSearch: true,
			engine: { mode: 'remote', url: 'http://127.0.0.1:1' },
			engineLevels: { mode: { defaultValue: 'remote' }, url: { defaultValue: 'http://127.0.0.1:1' } },
			localSemanticDownloadAllowed: false,
		};
		expect(settingsFrom(section)).toEqual(section);
		expect(effectiveEngineSettings(settingsFrom(section))).toEqual({ mode: 'remote', url: 'http://127.0.0.1:1' });
	});
});
