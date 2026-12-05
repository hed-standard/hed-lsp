/**
 * The text and tooltip of the engine indicator in the status bar, from the engine in effect and the
 * fallback state. Pure and free of the VS Code API, so it is tested outside VS Code
 * (server/src/__tests__/engineIndicator.test.ts loads the compiled module).
 */

/** The privacy statement of the public engine, in the README. */
export const PRIVACY_URL = 'https://github.com/hed-standard/hed-lsp#privacy-statement-of-the-public-engine';

export interface IndicatorState {
	/** The engine in effect, from the server's `hed/engineMode`; undefined when it could not be read. */
	engine?: { mode: string; url: string };
	/** The fallback the server reported, until it reports the recovery or the settings change. */
	fallback?: { url: string; message: string };
}

export interface IndicatorView {
	text: string;
	tooltip: string;
	/** Whether the tooltip is Markdown, with a link. */
	markdown: boolean;
}

/** The host of an engine URL, such as hedtools.org, or the URL itself when it cannot be parsed. */
export function engineHost(url: string): string {
	try {
		return new URL(url).host || url;
	} catch {
		return url;
	}
}

const SETTINGS_HINT = 'Click to open the engine settings.';

/**
 * What the indicator shows. Only the mode `remote` is remote, as in the server. A fallback is shown
 * only in remote mode, and still names the remote host: strings keep going there once it answers.
 */
export function engineIndicator(state: IndicatorState): IndicatorView {
	const { engine, fallback } = state;
	if (!engine) {
		return {
			text: '$(question) HED: engine unknown',
			tooltip: `The HED language server did not say which engine is in use; it may be starting or restarting. ${SETTINGS_HINT}`,
			markdown: false,
		};
	}
	if (engine.mode !== 'remote') {
		return {
			text: '$(device-desktop) HED: local',
			tooltip: `HED engine: local. Validation and tag suggestions run on this computer, and no HED strings are sent anywhere. ${SETTINGS_HINT}`,
			markdown: false,
		};
	}
	const host = engineHost(engine.url);
	if (fallback) {
		return {
			text: `$(cloud-offline) HED: ${host} (local fallback)`,
			tooltip: `HED engine: remote, at ${engine.url}. It could not answer (${fallback.message}), so the local engine answered instead. Remote requests resume on their own, and the HED strings you edit are sent there again when it answers. Details are in the "HED Language Server" output. ${SETTINGS_HINT}`,
			markdown: false,
		};
	}
	return {
		text: `$(cloud) HED: ${host}`,
		tooltip: `HED engine: **remote**. The HED strings in the files you edit are sent to ${engine.url} for validation and tag suggestions. See the [privacy statement](${PRIVACY_URL}). ${SETTINGS_HINT} Set \`hed.engine.mode\` to \`local\` to keep them on this computer.`,
		markdown: true,
	};
}
