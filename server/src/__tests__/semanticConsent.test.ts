/**
 * Semantic search local download consent and prompting logic, decided by the pure function in
 * client/src/semanticConsent.ts. The test loads the compiled client module, so it needs the root
 * `bun run compile` first, as CI runs it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

interface SemanticSearchLevels {
	globalValue?: boolean;
	workspaceValue?: boolean;
	workspaceFolderValue?: boolean;
}

interface SemanticConsent {
	explicitlyEnabled: boolean;
	explicitlyDisabled: boolean;
	localDownloadAllowed: boolean;
	shouldPromptLocalDownload: boolean;
}

interface SemanticConsentModule {
	semanticConsent(input: { levels?: SemanticSearchLevels; promptShown: boolean; isLocal: boolean }): SemanticConsent;
}

const compiled = path.join(__dirname, '..', '..', '..', 'client', 'out', 'semanticConsent.js');
if (!fs.existsSync(compiled)) {
	throw new Error(`${compiled} is missing; run "bun run compile" at the repository root first`);
}
const { semanticConsent } = require(compiled) as SemanticConsentModule;

describe('semanticConsent', () => {
	it('prompts once and blocks silent download in local mode when using the default', () => {
		expect(semanticConsent({ levels: {}, promptShown: false, isLocal: true })).toEqual({
			explicitlyEnabled: false,
			explicitlyDisabled: false,
			localDownloadAllowed: false,
			shouldPromptLocalDownload: true,
		});
		expect(semanticConsent({ levels: undefined, promptShown: false, isLocal: true })).toEqual({
			explicitlyEnabled: false,
			explicitlyDisabled: false,
			localDownloadAllowed: false,
			shouldPromptLocalDownload: true,
		});
	});

	it('neither prompts nor downloads in local mode on 0.5.0 upgrade after declining the prompt', () => {
		expect(semanticConsent({ levels: {}, promptShown: true, isLocal: true })).toEqual({
			explicitlyEnabled: false,
			explicitlyDisabled: false,
			localDownloadAllowed: false,
			shouldPromptLocalDownload: false,
		});
	});

	it('never prompts in remote mode regardless of default or promptShown', () => {
		expect(semanticConsent({ levels: {}, promptShown: false, isLocal: false })).toEqual({
			explicitlyEnabled: false,
			explicitlyDisabled: false,
			localDownloadAllowed: false,
			shouldPromptLocalDownload: false,
		});
		expect(semanticConsent({ levels: { globalValue: true }, promptShown: false, isLocal: false })).toEqual({
			explicitlyEnabled: true,
			explicitlyDisabled: false,
			localDownloadAllowed: true,
			shouldPromptLocalDownload: false,
		});
		expect(semanticConsent({ levels: { globalValue: false }, promptShown: false, isLocal: false })).toEqual({
			explicitlyEnabled: false,
			explicitlyDisabled: true,
			localDownloadAllowed: false,
			shouldPromptLocalDownload: false,
		});
	});

	it('allows local download and skips the prompt when explicitly enabled at any level', () => {
		for (const levels of [{ globalValue: true }, { workspaceValue: true }, { workspaceFolderValue: true }]) {
			expect(semanticConsent({ levels, promptShown: false, isLocal: true })).toEqual({
				explicitlyEnabled: true,
				explicitlyDisabled: false,
				localDownloadAllowed: true,
				shouldPromptLocalDownload: false,
			});
		}
	});

	it('blocks local download and skips the prompt when explicitly disabled at any level', () => {
		for (const levels of [{ globalValue: false }, { workspaceValue: false }, { workspaceFolderValue: false }]) {
			expect(semanticConsent({ levels, promptShown: false, isLocal: true })).toEqual({
				explicitlyEnabled: false,
				explicitlyDisabled: true,
				localDownloadAllowed: false,
				shouldPromptLocalDownload: false,
			});
		}
	});

	it('respects VS Code scope precedence: workspace folder > workspace > global', () => {
		// Workspace overrides global
		expect(
			semanticConsent({ levels: { globalValue: true, workspaceValue: false }, promptShown: false, isLocal: true }),
		).toEqual({
			explicitlyEnabled: false,
			explicitlyDisabled: true,
			localDownloadAllowed: false,
			shouldPromptLocalDownload: false,
		});
		expect(
			semanticConsent({ levels: { globalValue: false, workspaceValue: true }, promptShown: false, isLocal: true }),
		).toEqual({
			explicitlyEnabled: true,
			explicitlyDisabled: false,
			localDownloadAllowed: true,
			shouldPromptLocalDownload: false,
		});

		// Workspace folder overrides workspace and global
		expect(
			semanticConsent({
				levels: { globalValue: true, workspaceValue: true, workspaceFolderValue: false },
				promptShown: false,
				isLocal: true,
			}),
		).toEqual({
			explicitlyEnabled: false,
			explicitlyDisabled: true,
			localDownloadAllowed: false,
			shouldPromptLocalDownload: false,
		});
		expect(
			semanticConsent({
				levels: { globalValue: false, workspaceValue: false, workspaceFolderValue: true },
				promptShown: false,
				isLocal: true,
			}),
		).toEqual({
			explicitlyEnabled: true,
			explicitlyDisabled: false,
			localDownloadAllowed: true,
			shouldPromptLocalDownload: false,
		});
	});
});
