# Engine Modes

The VS Code extension runs the language server on the user's computer in both modes.
The `hed.engine.mode` setting decides where validation, `TAG_INVALID` Quick Fixes, remote semantic completion, and the answers to the `hed/suggest` request are computed.
Hover, Go to Definition, and semantic tokens always use the local schema, and direct schema completion uses the local schema as well.
The language server loads the schema of a document that has HED content before the first completion asks for it.
In local mode it does so at once, as validation does shortly after the document opens;
in remote mode it waits until the document's first validation has settled, or for 2 seconds, because parsing a schema would delay the first diagnostics.
It keeps each released schema file it downloads from GitHub on disk, so a later session needs no download:
in the extension's global storage (`schemas/`), or in `~/.cache/hed-lsp/schemas` for a client that names no directory in `initializationOptions.schemaCacheDir`.

| Setting | Default | Meaning |
|---|---|---|
| `hed.engine.mode` | `remote` | `remote`: diagnostics, `TAG_INVALID` Quick Fixes, remote semantic completion, and `hed/suggest` use the engine at `hed.engine.url`; `local`: everything runs inside the language server |
| `hed.engine.url` | `https://hedtools.org/hed-lsp` | The base URL of a HED-LSP daemon (see [HTTP Daemon](./daemon.md)); scope `machine` |

A language server client that sends no `engine` settings, such as the HEDit backend or another editor, gets the local engine.
Only the extension asks for `remote`, through the default of its setting, and that setting's description carries the privacy note.
Only the value `remote` means remote, in the server and the extension alike; any other value means local.

## A workspace can only lower the privacy risk

A workspace's `.vscode/settings.json` must not be able to send a user's HED strings away.
The extension therefore adds to every `hed` section the server reads an `engineLevels` object: the values of `hed.engine.mode` and `hed.engine.url` at each level, as `WorkspaceConfiguration.inspect` gives them.
The server decides from it (`effectiveEngineSettings` in `server/src/remoteEngine.ts`):

- The mode is `remote` only when the user's setting, or the default when the user has none, is `remote`, and neither the workspace nor the folder says `local`.
  A workspace may choose `local`; a workspace value of `remote` is ignored.
- The URL is the user's setting, or the default; a workspace value is ignored.

The extension asks the server for the mode in effect (`hed/engineMode`) before it offers the model download, so the two always agree.
`hed.engine.url` is in `capabilities.untrustedWorkspaces.restrictedConfigurations`, so in Restricted Mode VS Code ignores its workspace value as well.
`hed.engine.mode` is not restricted: a workspace's `local` must still apply in Restricted Mode, and the server ignores a workspace's `remote` in every workspace.

## What is sent

In remote mode the language server sends, for each document it validates, the HED strings of the document that it has not validated yet with the same schema, and the schema spec, to `POST /v1/validate`.
For `hed/suggest`, `TAG_INVALID` Quick Fixes, and remote semantic completion (when `hed.enableSemanticSearch` is on and no local embedding model is loaded) it sends the query, the schema spec, `top`, and `semantic` to `POST /v1/suggest`.
Nothing else is sent: no file names, paths, or other content of the document.

The schema spec is the one the local engine would use for the document: the `HEDVersion` of the nearest `dataset_description.json`, or `hed.schemaVersion`, with the library schemas added to a standard version given alone, as the local engine adds them.
For the default settings that is `8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0`, which the public engine serves.

What the public engine keeps is in its privacy statement, in the [README](https://github.com/hed-standard/hed-lsp#privacy-statement-of-the-public-engine) and in the [hedtools runbook](./deployment-hedtools.md#the-privacy-statement).

## When the local engine answers

A request in remote mode is answered by the local engine when the remote engine cannot answer it:

| Reason | What happened | Next remote request |
|---|---|---|
| `unreachable` | The connection failed, or a proxy in front of the engine answered 502 or 504 | After 30 seconds |
| `timeout` | No answer within 5 seconds | After 30 seconds |
| `rate-limited` | 429 | After the `Retry-After` of the answer |
| `overloaded` | 503 (`STARTING`, `OVERLOADED`, `SEMANTIC_BUSY`, `TIMEOUT`) | After the `Retry-After` of the answer |
| `unknown-schema` | 400 `UNKNOWN_SCHEMA`: the engine does not serve the schema (rare on an engine with `HED_LSP_SCHEMAS=auto`, which serves every released combination) | That schema after 10 minutes; other schemas at once |
| `schema-unavailable` | 503 `SCHEMA_UNAVAILABLE`: the engine could not load the schema, or it has started as many schema loads this minute as its load budget allows | That schema after the `Retry-After`; other schemas at once |
| `schema-substituted` | The engine ran a bundled stand-in for the schema, as its `schema.used` says | That schema after 10 minutes; other schemas at once |
| `unsupported-request` | A `hed/suggest` request with a `top` outside 1 to 50, which the engine would refuse; nothing is sent, and the status bar says nothing | At once |
| `bad-response` | Any other answer, such as a 500 or a body this version does not understand | After 30 seconds |
| `invalid-url` | `hed.engine.url` is not an `http` or `https` URL | Never, until the setting changes |

While a pause lasts, requests go to the local engine without touching the network, so editing never waits for a timeout at every keystroke.
A `Retry-After` is honored up to 10 minutes.
Pauses are kept per route, `/v1/validate` and `/v1/suggest`, and per schema for the schema reasons, so a refused suggestion request, such as one that meets a busy semantic queue or a semantic rate limit, never pauses validation.

The language server sends the client one notice per outage: one `hed/engineFallback` notification, with `url`, `reason`, and `message`, the first time the local engine answers in remote mode, and later failures of the same outage are in the log only.
The outage ends when a whole remote call completes without falling back and the engine answered it over the network, never from the cache alone, and not when only some requests of a call were answered; the server then sends one `hed/engineRecovered` notification, with `url`, and the next failure is a new outage with its own notice.
A change of the engine in effect (its mode or URL) also ends the outage, without a recovery notification: a failure of the new engine is a new outage.
The extension's status bar indicator, which always shows the engine in use (from `hed/engineMode`), switches to `HED: <host> (local fallback)` on the fallback, and back to the remote text on the recovery, on a change of the engine in effect, or on a restart of the language server, the same moments at which the server starts its notices over; clicking it opens HED settings.

Inside a remote answer, a string the engine did not validate in full is validated locally: a string longer than the 4096 characters the daemon accepts, an item that failed on its own, or an item whose issues the daemon cut to its output limits.
A suggestion query that is blank or longer than 512 characters, or that failed on its own, is answered locally too.
The local engine answers suggestions in remote mode with keywords and the schema only, because the embedding model is never downloaded in remote mode, and this fallback does not use it.

## Limits and caching

Requests stay within the daemon's default limits: at most 100 strings or 50 queries (20 with `semantic`) per request, and a body below 512 KiB, so a large document is split into several requests.
At most 3 requests run at once, below the daemon's 4 per client, which leaves room for a suggestion request while many documents are validated, for example after a settings change.
A validation that waits for a free slot is not sent if its document has changed by then.
One deadline of 5 seconds covers a whole validation or suggestion call, its requests and any wait for a slot included; when it passes, the local engine answers, and the engine is paused only if a request was actually in flight.
The diagnostics are debounced as in local mode, by `hed.debounceMs`.
The validation results of the last 5000 strings are kept by schema, so an edit sends only the strings that changed.
Diagnostics that arrive after a newer edit of the document are dropped.

## What the extension logs

Each remote request writes one line to the "HED Language Server" output: the URL, the status and error code, the time, the number of items, the schema spec, and the daemon's request ID.

```text
[HED] engine POST https://hedtools.org/hed-lsp/v1/validate: 200 in 112 ms, 3 items, schema 8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0, request 6f1c...
[HED] engine https://hedtools.org/hed-lsp: the engine did not answer within 5 seconds; validation ran on the local engine
```

The lines never contain HED strings or queries.

## Semantic search

`hed.enableSemanticSearch` is on by default in the VS Code extension, and the public engine at `hedtools.org` runs with semantic search enabled.
A language server client that sends no settings keeps `enableSemanticSearch` off (`defaultSettings.enableSemanticSearch` is `false`), so headless clients in local mode do not download the local model.
For such a client, `hed/suggest` with `semantic: true` uses the model only if it is already cached; to let the server download it, send `enableSemanticSearch: true`.
Such a request does not turn semantic search on: completion, hover, and Quick Fixes go on following the setting.

| `hed.enableSemanticSearch` on | Completion | `TAG_INVALID` Quick Fixes | `hed/suggest` |
|---|---|---|---|
| Local mode | The local model once cached or explicitly enabled; otherwise keywords until the user accepts the one-time download prompt (about 600 MB) | The local model if already loaded; otherwise local keyword and schema search (never downloads) | With `semantic: true`, the local model, downloaded if needed when `hed.enableSemanticSearch` is explicitly on; otherwise only a model that is already cached, else keywords and the schema |
| Remote mode, model loaded or every file of it cached | That model; a cached one is loaded with downloads turned off | The remote engine, with `semantic: true` | The remote engine, with `semantic: true` |
| Remote mode, model not fully cached | The remote engine (`/v1/suggest` with `semantic: true`, cached in memory), falling back to keywords on error | The remote engine, with `semantic: true` (falling back to local keyword and schema search) | The remote engine, with `semantic: true` |

Nothing is downloaded in remote mode, and in local mode nothing is downloaded unless `hed.enableSemanticSearch` is explicitly set to `true` (for example, by accepting the one-time download prompt, which appears only in local mode).
Switching to remote mode stops a download that local mode started, even a file in flight (`embeddingsManager.stopDownloads`), and the model is not used until it is complete.
The cache counts as complete when the configuration, the tokenizer files, and the weights are all there; transformers.js writes each file under a temporary name and renames it when it is complete, so a file present is a whole file.
A user of an earlier version who turned semantic search on and downloaded the model keeps semantic completion in remote mode.
When the remote engine cannot answer a `hed/suggest` request, the local engine answers with keywords and the schema, without the model.
The public engine runs with semantic search enabled and returns semantic suggestions when `semantic: true` is sent.
