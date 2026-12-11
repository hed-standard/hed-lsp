/**
 * Semantic search download consent in local mode, from the inspected levels of
 * `hed.enableSemanticSearch`, whether the one-time prompt was already shown, and whether the
 * engine in effect is local. Pure and free of the VS Code API, so it is tested outside VS Code
 * (server/src/__tests__/semanticConsent.test.ts loads the compiled module).
 */

export interface SemanticSearchLevels {
	globalValue?: boolean;
	workspaceValue?: boolean;
	workspaceFolderValue?: boolean;
}

export interface SemanticConsentInput {
	/** Inspected user/workspace/folder levels of `hed.enableSemanticSearch`. */
	levels?: SemanticSearchLevels;
	/** Whether the one-time local download prompt has already been shown. */
	promptShown: boolean;
	/** Whether the engine in effect is `local`. */
	isLocal: boolean;
}

export interface SemanticConsent {
	/** Most-specific explicitly configured value is `true`. */
	explicitlyEnabled: boolean;
	/** Most-specific explicitly configured value is `false`. */
	explicitlyDisabled: boolean;
	/** Whether the server may download the ~600 MB local model in local mode. */
	localDownloadAllowed: boolean;
	/** Whether the extension should show the one-time local download prompt now. */
	shouldPromptLocalDownload: boolean;
}

/**
 * Decide whether local model download is allowed and whether to prompt the user.
 * Precedence follows VS Code settings resolution: workspace folder -> workspace -> user (global).
 */
export function semanticConsent(input: SemanticConsentInput): SemanticConsent {
	const { levels, promptShown, isLocal } = input;
	const explicit = levels?.workspaceFolderValue ?? levels?.workspaceValue ?? levels?.globalValue;
	const explicitlyEnabled = explicit === true;
	const explicitlyDisabled = explicit === false;
	return {
		explicitlyEnabled,
		explicitlyDisabled,
		localDownloadAllowed: explicitlyEnabled,
		shouldPromptLocalDownload: isLocal && explicit === undefined && !promptShown,
	};
}
