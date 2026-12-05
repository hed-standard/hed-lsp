# Engine Modes

The VS Code extension runs the language server on the user's computer in both modes.
The `hed.engine.mode` setting decides where two of its features are computed: the diagnostics of a document, and the answers to the `hed/suggest` request.
Completion, hover, Go to Definition, and semantic tokens always use the local schema.

| Setting | Default | Meaning |
|---|---|---|
| `hed.engine.mode` | `remote` | `remote`: diagnostics and `hed/suggest` come from the engine at `hed.engine.url`; `local`: from the engine inside the language server |
| `hed.engine.url` | `https://hedtools.org/hed-lsp` | The base URL of a HED-LSP daemon (see [HTTP Daemon](./daemon.md)); scope `machine`, so a workspace cannot change it |

A language server client that sends no `engine` settings, such as the HEDit backend or another editor, gets the local engine.
Only the extension asks for `remote`, through the default of its setting, and that setting's description carries the privacy note.

## What is sent

In remote mode the language server sends, for each document it validates, the HED strings of the document that it has not validated yet with the same schema, and the schema spec, to `POST /v1/validate`.
For `hed/suggest` it sends the queries, the schema spec, `top`, and `semantic` to `POST /v1/suggest`.
Nothing else is sent: no file names, paths, or other content of the document.

The schema spec is the one the local engine would use for the document: the `HEDVersion` of the nearest `dataset_description.json`, or `hed.schemaVersion`, with the library schemas added to a standard version given alone, as the local engine adds them.
For the default settings that is `8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0`, which the public engine serves.

What the public engine keeps is in its privacy statement, in the [README](../README.md#privacy-statement-of-the-public-engine) and in the [hedtools runbook](./deployment-hedtools.md#the-privacy-statement).

## When the local engine answers

A request in remote mode is answered by the local engine when the remote engine cannot answer it:

| Reason | What happened | Next remote request |
|---|---|---|
| `unreachable` | The connection failed, or a proxy in front of the engine answered 502 or 504 | After 30 seconds |
| `timeout` | No answer within 5 seconds | After 30 seconds |
| `rate-limited` | 429 | After the `Retry-After` of the answer |
| `overloaded` | 503 (`STARTING`, `OVERLOADED`, `SEMANTIC_BUSY`, `TIMEOUT`) | After the `Retry-After` of the answer |
| `unknown-schema` | 400 `UNKNOWN_SCHEMA`: the engine does not serve the schema | That schema after 10 minutes; other schemas at once |
| `schema-unavailable` | 503 `SCHEMA_UNAVAILABLE`: the engine could not load the schema | That schema after the `Retry-After`; other schemas at once |
| `schema-substituted` | The engine ran a bundled stand-in for the schema, as its `schema.used` says | That schema after 10 minutes; other schemas at once |
| `unsupported-request` | A `hed/suggest` request with a `top` outside 1 to 50, which the engine would refuse; nothing is sent | At once |
| `bad-response` | Any other answer, such as a 500 or a body this version does not understand | After 30 seconds |
| `invalid-url` | `hed.engine.url` is not an `http` or `https` URL | Never, until the setting changes |

While a pause lasts, requests go to the local engine without touching the network, so editing never waits for a timeout at every keystroke.
A `Retry-After` is honored up to 10 minutes.

The language server sends the client one `hed/engineFallback` notification per session, with `url`, `reason`, and `message`, the first time the local engine answers in remote mode.
The extension shows it in the status bar for a minute; clicking it opens the engine settings.

Inside a remote answer, a string the engine did not validate in full is validated locally: a string longer than the 4096 characters the daemon accepts, an item that failed on its own, or an item whose issues the daemon cut to its output limits.
A suggestion query that is blank or longer than 512 characters, or that failed on its own, is answered locally too.
The local engine answers suggestions in remote mode with keywords and the schema only, because the embedding model is never loaded in remote mode.

## Limits and caching

Requests stay within the daemon's default limits: at most 100 strings or 50 queries (20 with `semantic`) per request, and a body below 512 KiB, so a large document is split into several requests.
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

In local mode, `hed.enableSemanticSearch` loads the embedding model in the language server, a download of about 600 MB on first use, and the extension offers it once.
In remote mode the model is never loaded, and the setting asks the remote engine for semantic results (`semantic: true`).
The public engine runs with semantic search off for now and answers with keyword suggestions.
