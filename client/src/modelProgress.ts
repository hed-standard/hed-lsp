/**
 * What the status bar shows for a progress message of the embedding model (`hed/modelProgress`). A
 * message can arrive after the user has turned semantic search off or switched to remote mode, because
 * the load it is about ends a moment later, so the settings decide with the message. Pure and free of the
 * VS Code API, so it is tested outside VS Code (server/src/__tests__/modelProgress.test.ts loads the
 * compiled module).
 */

/** Progress update from the server. `stopped` ends a load that was stopped, or whose model is not used. */
export interface ModelProgress {
	status: 'downloading' | 'loading' | 'ready' | 'error' | 'stopped';
	message: string;
	progress?: number;
}

export interface ModelProgressSettings {
	/** Whether `hed.enableSemanticSearch` is on. */
	semanticSearch: boolean;
	/** Whether the server may download the model: in local mode, with semantic search explicitly on. */
	downloadAllowed: boolean;
}

export interface ModelProgressView {
	text: string;
	tooltip: string;
	/** Hide the item again after this time. */
	hideAfterMs?: number;
	popup?: { severity: 'info' | 'error'; message: string };
}

/** The view of a message, or undefined when the item is hidden and nothing pops up. */
export function modelProgressView(
	progress: ModelProgress,
	settings: ModelProgressSettings,
): ModelProgressView | undefined {
	if (!settings.semanticSearch) {
		return undefined;
	}
	switch (progress.status) {
		case 'downloading':
			// Without the permission the server has stopped the download, so the message is a late one.
			return settings.downloadAllowed
				? { text: `$(sync~spin) HED: ${progress.message}`, tooltip: 'Downloading semantic search model...' }
				: undefined;
		case 'loading':
			return { text: '$(sync~spin) HED: Loading model...', tooltip: progress.message };
		case 'ready':
			return {
				text: '$(check) HED: Semantic search ready',
				tooltip: 'Semantic search is ready to use',
				hideAfterMs: 5000,
				popup: { severity: 'info', message: 'HED semantic search model loaded successfully!' },
			};
		case 'error':
			return {
				text: '$(error) HED: Model error',
				tooltip: progress.message,
				popup: { severity: 'error', message: `HED semantic search error: ${progress.message}` },
			};
		default:
			return undefined;
	}
}
