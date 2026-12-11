/**
 * The text and tooltip of the VS Code extension's engine indicator, decided by the pure function in
 * client/src/engineIndicator.ts. The test loads the compiled client module, so it needs the root
 * `bun run compile` first, as CI runs it; the status bar itself is checked by eye in VS Code.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

interface IndicatorView {
	text: string;
	tooltip: string;
	markdown: boolean;
}

interface IndicatorModule {
	PRIVACY_URL: string;
	engineHost(url: string): string;
	engineIndicator(state: {
		engine?: { mode: string; url: string };
		fallback?: { url: string; message: string };
	}): IndicatorView;
}

const compiled = path.join(__dirname, '..', '..', '..', 'client', 'out', 'engineIndicator.js');
if (!fs.existsSync(compiled)) {
	throw new Error(`${compiled} is missing; run "bun run compile" at the repository root first`);
}
const { PRIVACY_URL, engineHost, engineIndicator } = require(compiled) as IndicatorModule;

const PUBLIC = 'https://hedtools.org/hed-lsp';

describe('engine indicator', () => {
	it('shows the host of a remote engine, with the URL and the privacy statement in the tooltip', () => {
		const view = engineIndicator({ engine: { mode: 'remote', url: PUBLIC } });
		expect(view.text).toBe('$(cloud) HED: hedtools.org');
		expect(view.markdown).toBe(true);
		expect(view.tooltip).toContain(`sent to ${PUBLIC}`);
		expect(view.tooltip).toContain(`(${PRIVACY_URL})`);
		expect(view.tooltip).toContain('Click to open HED settings.');
		expect(engineIndicator({ engine: { mode: 'remote', url: 'http://127.0.0.1:38530' } }).text).toBe(
			'$(cloud) HED: 127.0.0.1:38530',
		);
	});

	it('shows local mode, saying nothing is sent', () => {
		const view = engineIndicator({ engine: { mode: 'local', url: PUBLIC } });
		expect(view.text).toBe('$(device-desktop) HED: local');
		expect(view.tooltip).toContain('no HED strings are sent');
		expect(view.markdown).toBe(false);
	});

	it('treats any mode other than remote as local, as the server does', () => {
		for (const mode of ['Remote', 'bogus', '']) {
			expect(engineIndicator({ engine: { mode, url: PUBLIC } }).text).toBe('$(device-desktop) HED: local');
		}
	});

	it('shows a fallback with the remote host, not as local mode, and the reason in the tooltip', () => {
		const view = engineIndicator({
			engine: { mode: 'remote', url: PUBLIC },
			fallback: { url: PUBLIC, message: 'the engine could not be reached' },
		});
		expect(view.text).toBe('$(cloud-offline) HED: hedtools.org (local fallback)');
		expect(view.tooltip).toContain('the engine could not be reached');
		expect(view.tooltip).toContain(PUBLIC);
	});

	it('ignores a fallback once the engine in effect is local', () => {
		const view = engineIndicator({
			engine: { mode: 'local', url: PUBLIC },
			fallback: { url: PUBLIC, message: 'x' },
		});
		expect(view.text).toBe('$(device-desktop) HED: local');
	});

	it('says the engine is unknown when the server could not say', () => {
		expect(engineIndicator({}).text).toBe('$(question) HED: engine unknown');
		expect(engineIndicator({ fallback: { url: PUBLIC, message: 'x' } }).text).toBe('$(question) HED: engine unknown');
	});

	it('falls back to the URL as written when it cannot be parsed', () => {
		expect(engineHost('not a url')).toBe('not a url');
		expect(engineHost('https://example.org:8443/path')).toBe('example.org:8443');
	});
});
