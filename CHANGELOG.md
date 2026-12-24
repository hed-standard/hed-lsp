# Changelog

All notable changes to the HED Language Support extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- In a daemon with `HED_LSP_ONNX_THREADS` above 1, the threads of the embedding model sleep instead of spinning while they wait for work, so they use less of a container's CPU quota. Suggestions and their scores are unchanged.

## [0.5.5]

### Added
- The `hed-lsp-server` npm package gets a `hed-lsp-server` command that starts the language server over stdio for any Language Server Protocol client, such as Neovim, Helix, or the language server plugins of Claude Code and GitHub Copilot CLI. The package needs Node.js 22 and is not published on npm yet; [Use with other editors and agents](docs/tools.md#use-with-other-editors-and-agents) shows how to run it from a checkout or a packed tarball. Without settings from the client it uses the local engine with semantic search off. The package carries the same server bundle as the extension, the `hed-suggest` and `hed-lsp-daemon` commands, and the compact embeddings; `scripts/npm-pack-smoke.ts` packs it, installs it, and checks that it answers over stdio.
- The semantic eval harness reports precision@5, and `--cut relative` compares a similarity cut computed for each query with the fixed thresholds. The relative cut did not clear its pre-registered gate, so suggestions are unchanged; see [the results](docs/semantic-search.md#pre-registered-experiment-relative-similarity-cut).

### Changed
- The embedding model runs on a worker thread, in the language server, the CLI, and the daemon, so an embedding no longer blocks typing or the daemon's other requests. Suggestions and their scores are unchanged. If the worker stops, the embedding in flight fails, the stop is logged as one error, and the next embedding starts a new worker. If it stops again before an embedding has succeeded, or the model cannot be loaded again, semantic search turns off; in the daemon, `semantic.state` is then `unavailable`, and the model is loaded again in the background. A process that ends, such as the daemon on SIGTERM, waits for the call of the model in progress.

### Fixed
- A client without `workspace/configuration` that pushed only some `hed` settings with `workspace/didChangeConfiguration` turned validation off, and one that pushed `settings: null` made the handler throw. The settings it leaves out now keep their defaults, and semantic search that an earlier push turned on goes off again and its download stops.
- A client with `workspace/configuration` that answered `null` for the `hed` section ended the server when a document was opened, and one that answered with only some settings turned validation off. The defaults now fill in the rest. A client that fails the request, or that refuses to register for configuration changes, no longer ends the server.
- `hed/suggest` with `semantic: true` downloaded the embedding model for a client that never turned semantic search on. The language server now downloads it only when the client's settings have `enableSemanticSearch: true` in local mode; without that, the request uses a model that is already cached, and otherwise answers with keywords and the schema.
- Turning `hed.enableSemanticSearch` off takes effect once the embedding model is loaded, too: completion no longer offers matches from the model, and turning it on again uses the loaded model. A `hed/suggest` request with `semantic: true` still uses a loaded or cached model while the setting is off, and does not turn it on for completion.
- Turning `hed.enableSemanticSearch` off, or switching to remote mode, in VS Code hides the progress of the model download that it stops, and a late progress message no longer brings it back. The language server ends a stopped load with the new `stopped` status of `hed/modelProgress`, and a cached model that finishes loading after semantic search was turned off no longer pops up as loaded.
- The language server keeps each released schema file it downloads from GitHub on disk, in the extension's global storage, or in `~/.cache/hed-lsp/schemas` for a client that passes no `initializationOptions.schemaCacheDir`, so a schema loaded in an earlier session needs no download in a new session, and loads during a GitHub outage. A damaged file is downloaded again. A fetch times out after 60 seconds, and a file that cannot be written is logged once and never fails the load.
- The schema that completion uses for a document loads early, once the document has HED content, instead of at the first completion: at once in local mode, where validation already loaded the document's schema shortly after the open, and in remote mode after the document's first validation has settled, or after 2 seconds, so that parsing it does not delay the first diagnostics.

## [0.5.4]

### Fixed
- Completion no longer ranks matches by embedding similarity alone above real tag names. For a short word nearly every tag scores alike, so `Arm` offered `Animal`, `Move` and `Sweet` first. Completion now ranks curated mappings and exact keyword matches (`arm` names `Upper-extremity`) above names that contain the word, names where the word starts a hyphenated part (`Upper-arm`) above names that only contain it (`Forearm`), and embedding-only matches last. A name the remote engine or a curated mapping suggests ranks at its suggested position.

### Added
- The hover of an unknown tag lists the first three suggested tags (`Did you mean: Upper-extremity, Forearm, Forearm-part`), from the same engine as the `TAG_INVALID` Quick Fixes.

## [0.5.3]

### Fixed
- Semantic completion now follows the whole word as you type. A completion list for a partial word is marked incomplete, so VS Code asks again on each keystroke instead of filtering the list it got for the first letter; before, a semantic match such as `Building` for `Home` was computed for `H` and then filtered out until a letter was deleted and typed again.
- Completion for a partial word ranks an exact name first, then names that start with the word, then semantic matches, then names that only contain the word, then extension suggestions, so `Home` offers `Building` first. Every item in such a list filters as the word typed, so VS Code keeps that order regardless of letter case.
- In `remote` mode, completion asks the remote engine for semantic matches from the third character of a word, and not for a word that is already a tag name, since it now asks on each keystroke.

## [0.5.2]

### Added
- Quick Fixes (`codeActionProvider`) for `TAG_INVALID` diagnostics: suggests replacing an unknown term with the closest matching HED tag (for example, `Replace with Building`) and, when the suggested tag allows extension, extending it (for example, `Extend as Building/Home`) at the exact diagnostic range.
- Remote semantic completion in `remote` mode: when `hed.enableSemanticSearch` is enabled and no local embedding model is loaded, autocomplete queries the remote engine's `/v1/suggest` endpoint (with an in-memory TTL cache and graceful fallback to local keyword mappings) without downloading the local model.

### Changed
- Updated `hed.enableSemanticSearch`'s description in `package.json` to explicitly include "embedding" so searching "embedding" in VS Code Settings surfaces the toggle.
- Clicking the HED engine status bar item now opens all HED extension settings (`@ext:neuromechanist.hed-lsp`) instead of filtering only to `hed.engine`.

## [0.5.1]

### Changed
- Enabled `hed.enableSemanticSearch` by default in the VS Code extension (`package.json`), now that the public engine at `https://hedtools.org/hed-lsp` runs with semantic search enabled (with zero local download in remote mode). Headless language server clients without engine settings keep `defaultSettings.enableSemanticSearch` set to `false` so local mode does not trigger a ~600 MB model download.
- Rebuilt the semantic embedding index (`server/data/tag-embeddings.compact.json`) against `8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0` (2,023 tags: 1,247 standard, 510 `sc:`, 251 `la:`, 15 `mo:`, plus 386 keywords) and added `(prefix, tag)` deduplication in `server/scripts/generateEmbeddings.ts`.

## [0.5.0]

Versions 0.3.4 and 0.4.0 were never published to the VS Code Marketplace, so 0.5.0 is the first release there after 0.3.3, and it includes their changes below.

### Added
- The extension (0.5.0) validates and suggests through the public engine at `https://hedtools.org/hed-lsp` by default. The new setting `hed.engine.mode` is `remote` (the default) or `local`, and `hed.engine.url` (a user setting only) points remote mode at another daemon, such as `http://127.0.0.1:38530`. In remote mode the language server sends the HED strings of the edited documents and their schema spec to `POST /v1/validate`, and `hed/suggest` queries to `POST /v1/suggest`; completion and hover keep using the local schema. When the engine is unreachable, does not answer within 5 seconds, answers 429 or 503, or does not serve the schema, the local engine answers that request, later requests wait before trying the engine again as the table in `docs/engine-modes.md` lists (the `Retry-After` of a 429 or 503, 30 seconds after no answer, 10 minutes for a schema the engine refuses), and the status bar says so, once per outage (`hed/engineFallback`). Requests stay within the daemon's batch and size limits, at most 3 run at once, one 5-second deadline covers each validation, and validation results are cached by schema and string. A workspace setting may choose `local` but never `remote` or another URL, and `hed.engine.url` is restricted in untrusted workspaces. The semantic-search model prompt appears only in local mode. A client that sends no engine settings, such as HEDit, keeps the local engine. The settings and the README carry the privacy note; see `docs/engine-modes.md`.
- An engine indicator in the status bar, shown while the extension is active: `HED: <host>` with a cloud in remote mode, whose tooltip names the URL the HED strings are sent to and links the privacy statement; `HED: local` in local mode; `HED: <host> (local fallback)` after a fallback, with the reason in the tooltip, until the server's `hed/engineRecovered` notification, sent when a whole remote call completes on an answer from the engine, or until the engine in use changes, with one notice per outage; and `HED: engine unknown` while the language server cannot say. It shows the mode the server uses (`hed/engineMode`), read again whenever the language server starts or restarts, so an ignored workspace `remote` never shows as remote.
- Semantic search in remote mode: with `hed.enableSemanticSearch` on, completion keeps using the local model if it is already loaded or every file of it is cached, and uses keywords if it is not; nothing is downloaded in remote mode, a download that local mode started stops on the switch, and `hed/suggest` asks the remote engine for semantic results. A user of 0.3.3 with semantic search on and the model downloaded keeps semantic completion after the update.
- Per-platform packages: `bun run package:platforms` (`scripts/package-vsix.sh`) builds one VSIX per target (darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64, win32-arm64), each with only its own native binaries (ONNX Runtime, and sharp's `@img` packages, which transformers.js needs to load), 32 to 59 MB instead of 129 MB, and checks each package. Local semantic search works on darwin-arm64, linux-x64, linux-arm64, win32-x64, and win32-arm64; on darwin-x64 (Intel Macs) it is unavailable, because ONNX Runtime 1.30 publishes no binary for it.
- Scheduled watch (`.github/workflows/watch.yml`): every 6 hours `scripts/watch-health.ts` checks `/v1/health` of the public daemon at hedtools.org and opens one `operations` issue while it fails, closing it when a later run passes; every Monday `scripts/watch-releases.ts` compares the hed-schemas releases with the static lists, loads each newer part with the built engine, and opens a pull request that raises the static floor, or an issue naming a part that does not load. See "Monitoring" in `docs/daemon.md`.
- Released schemas in the daemon (`HED_LSP_SCHEMAS=auto`, which the hedtools settings template sets): besides the six default schemas, any combination of released hed-schemas parts with any prefix of 1 to 8 lowercase letters is served, such as `8.5.0,lg:lang_1.2.0`, with at most one standard version and `HED_LSP_MAX_LIBRARIES` libraries. The released parts are discovered with one GitHub trees request at start and every `HED_LSP_SCHEMA_REFRESH_HOURS` (24), with a failed discovery retried after 5 minutes doubling (or as long as GitHub asks), so a new release is served within a day with no code change or deploy. Specs load on demand into a least-recently-used set of `HED_LSP_MAX_SCHEMAS` (8); a request that starts a load costs `HED_LSP_SCHEMA_LOAD_COST` (50) units of rate, and all clients together may start `HED_LSP_MAX_LOADS_PER_MINUTE` (6) loads a minute. A new part is served only after a canary validation, and `HED_LSP_DEFAULT_SCHEMA=auto` follows the newest promoted standard version of its major. Fetched schema files and the release list are kept in `HED_LSP_CACHE_DIR` (`~/.cache/hed-lsp`), so the daemon keeps serving them through a GitHub outage. Health and `/v1/schemas` add `source`, `checkedAt`, `lastError`, and `released`; the contract stays 1.0. An explicit list keeps the previous behavior. `deploy.sh` refuses `HED_LSP_SCHEMAS=auto` for an image without auto mode, such as a rollback to an older image.
- HTTP daemon, the third adapter over the engine (`server/src/daemon/`, run with `node out/daemon/main.js` or the `hed-lsp-daemon` command). Version 1 of the API has `GET /v1/health`, `GET /v1/schemas`, `POST /v1/validate`, and `POST /v1/suggest`, with one error envelope, CORS, and a request ID on every response. Every limit is a `HED_LSP_*` variable with a documented default: body size, batch sizes, string and query lengths, bounded validate output (issues per string, message length, and message text per response), per-client rates charged by the length of text, requests in flight and pending request bodies, timeouts for the body and for writing the answer, and a schema allowlist. Semantic search is off by default and is loaded in the background when enabled. The daemon logs no request text and no IP addresses. See `docs/daemon.md`.
- Container image for the daemon (`Dockerfile`): Bun build stage and Node 22 slim runtime, both pinned by digest, for `linux/amd64`, with a health check. A new `image` CI job builds it and runs `scripts/daemon-smoke.sh` for pull requests into `main` and pushes to `main`, once normally and once with no network. A `publish-image` job pushes the tested image to `ghcr.io/hed-standard/hed-lsp-daemon` from `main`, behind the `ghcr-publish` environment, tagged with the package version and `sha-<short commit>`.
- Deployment tooling for the hedtools host (`deploy/hedtools/`) and its runbook, `docs/deployment-hedtools.md`: `deploy.sh` (an image ID or digest, never a tag, with `--dry-run`) runs the container with fixed limits (0.5 CPUs, 1 GiB of memory, or 3 GiB with semantic search on, and 256 processes) on a dedicated network whose gateway the daemon trusts; `apache-hed-lsp.conf` is the `/hed-lsp/` route; `measure.sh` runs the S0 and S1 sequences with `neighbor-probe.sh` watching the other services on the host and stopping the run on harm; `check-client-key.sh` is the behavioral test of which address the daemon limits by; and `scripts/check-load-report.ts` judges a harness report against the acceptance criteria. The runbook records a measurement that decided the Apache snippet: with `disablereuse=On`, Apache answers 502 instead of the daemon's JSON 413 for an oversize body, and `LimitRequestBody` does not limit a proxied body.
- Load harness options `--semantic-top` and `--semantic-batch`, which set the `top` and the number of queries of each semantic request, and `--reach-check`, which reports the share of corpus queries that return fewer than `top` results with semantic search off, the queries that would reach the embedding model: 34.5% at `top` 10 and 97.1% at `top` 50 on the evaluation set.
- Load harness for the daemon (`node out/daemon/loadTest.js`): a weighted mix of suggest, validate, and semantic requests built from the evaluation set, with latency percentiles, error rate, 429 and 503 counts by error code, throughput, and health before and after.
- `schemaVersionUsed(spec)` in the engine facade reports the schema version that actually loaded, including when the bundled 8.4.0 stood in for 8.5.0, and `embeddingsManager.setRuntimeOptions` sets the embedding threads and whether the model may be downloaded. Defaults leave the language server and the CLI unchanged.
- Engine facade (`server/src/engine/index.ts`) with `validate(hed, { schema })`, which validates against an explicit schema version without changing global state. Engine modules have no language-server imports, enforced by a boundary test.
- Transport tests: the language server runs as a child process over JSON-RPC on stdio, and the CLI is checked for JSON-only stdout.
- Semantic-search eval set of 206 description-to-HED pairs from `hed-examples`, with a harness that reports hit@10, recall@10, and MRR against the raw baseline. The query-instruction experiment ran on the dev split and was negative under fixed thresholds. The verdict is unchanged, but this release regenerates the index and cuts anchor targets, so search results change. See `docs/semantic-search.md`.

### Changed
- The `image` CI job builds and labels the image with the head commit of a pull request instead of the synthetic merge commit, checks that commit out, saves and uploads the image tarball for pull requests as well as pushes (14 days), and prints the image ID in the job summary, so the host can load the tested image before the merge and compare its ID. It then runs the deploy scripts against that image on the Docker of the runner: `deploy.sh` (a first deploy, the same image again, a bad setting that must be refused before anything is stopped, a replacement, and the rollback), `check-client-key.sh direct`, a rehearsal of `measure.sh`, and the Docker branches of `neighbor-probe.sh`, and removes what they made.
- The library schemas are the current releases, SCORE 2.2.0, LANG 1.2.0, and MOUSE 1.0.0, all partnered with 8.5.0 and fetched from GitHub. The language server adds all three to a standard version given alone (the `hed-suggest` CLI uses 8.5.0 alone unless a schema is given), and the daemon allowlist is 8.5.0 alone, 8.5.0 with all three libraries, 8.5.0 with LANG, 8.5.0 with SCORE, 8.4.0, and 8.3.0. The 8.4.0 entry with SCORE 2.1.0 and LANG 1.1.0 is no longer in the default allowlist. When the language server cannot fetch a standard version with the current libraries, it falls back to the bundled SCORE 2.1.0 and LANG 1.1.0 (with the bundled 8.4.0 in place of 8.5.0) and logs one line naming what ran, so it keeps working offline; the daemon serves a spec exactly or reports it as failed. The embedding index is unchanged.
- The default HED schema is 8.5.0 (the `hed.schemaVersion` setting, the `hed-suggest` CLI, suggestions, and the embedding index). The version lives in one module, `server/src/engine/schemaVersion.ts`.
- The default schema is fetched from GitHub, because hed-validator 4.2.0 does not bundle 8.5.0. If the fetch fails, the server falls back to the bundled 8.4.0 and logs the reason, so validation works offline but lacks the 8.5.0 additions. Regenerating the embedding index and running the 8.5.0 contract tests need network access.
- The embedding model settings (model id, quantization, pooling, normalization) live in one module shared by the runtime and the generator, and a contract test records which model repositories publish the same weights.
- The embedding anchor keywords live in one file, `server/src/engine/anchorKeywords.ts`.
  The generator imports that file instead of keeping its own copy. A new
  contract test fails when the shipped keyword embeddings drift from it.

### Fixed
- An issue about a library tag, such as `TAG_INVALID` for `la:Nonexistent-tag`, marks the whole prefixed tag, in the language server and in the daemon's `bounds`. The validator names the tag without its prefix and gives no position, so the whole HED string was marked. The engine looks for the tag among the tags of the string (the text between commas and parentheses, so never inside a value), and when a name occurs more than once it marks only occurrences that fit the issue: one with the prefix the issue names, and, when there are more occurrences than issues, one that gives the issue when validated alone. When it still cannot tell, the whole string is marked rather than a wrong tag.
- Suggestions are checked against the requested schema (#70, #71, #88), in the `hed/suggest` request and editor completion of the language server, the CLI, and the daemon.
  Completion of a partly typed tag takes its schema-search matches and extension suggestions from the document's schema and checks its semantic and keyword matches against it; when that schema cannot be loaded, it uses the default schema and does not refetch the version for 60 seconds.
  Completion after `Term/` no longer offers `Term-#`.
  A semantic match for a library tag keeps its prefix, written the way the request loads that library (`sc:Modulator`, or `xs:Modulator` for `xs:score_2.2.0`), and a match whose tag or library the requested schema lacks is dropped; the index is not rebuilt, and the lookups use the cached schema.
  Keyword targets that the schema lacks, such as `Button` and `Eyes`, are no longer suggested, and a value child is suggested as its term (`sc:Intermittent-photic-stimulation`), never as `<term>-#`; some such terms need a value before they validate (`sc:Episode-event-count/3`, not `sc:Episode-event-count` alone).
  `Def`, `Def-expand`, and `Definition` are never suggested.
  A dropped match is not replaced, so a query can return fewer than `top` suggestions.
  In `hed/suggest`, the CLI, and the daemon, a schema that cannot be loaded now gives no suggestions rather than unchecked ones.
  The semantic-only evaluation scores are unchanged; the end-to-end dev scores rise (E0 hit@10 75.0% to 77.1%, recall@10 49.5% to 50.7%), because invalid tags no longer take places in the top 10.
- A repeated tag, such as `Sensory-event, Red, Red`, is reported with the validator's code (`TAG_EXPRESSION_REPEATED`) and message, not as an internal error.
  The validator throws this issue instead of returning it, and the engine used to label every thrown exception `INTERNAL_ERROR` with the text `Validation error: ...`.
  The engine now keeps the issue the validator threw, and other exceptions, such as a stack overflow, are still internal errors.
  This changes the diagnostics the language server shows for such strings, and the daemon's answer for them.
- A suggestion query that fails no longer empties the whole batch (#60). `suggestBatch`, and so `hed/suggest` and `hed-suggest`, log the failure and leave that query out, so the other queries return. An absent key means the query failed, and an empty list means it found no matches.
- Keyword anchors point only at HED schema tags. Anchor targets that were extension words (48 names) are removed, which drops 71 keywords that had no other target. A contract test enforces this.
- The harness counts embedding failures directly and refuses to score a run where any query failed. It no longer infers failures from empty results.
- `isModelCached` checks the transformers.js cache layout, where it previously checked the Hub layout.
- Suggestion lookups no longer throw for the queries `constructor` or `__proto__`.
  Completion on a HED value with either name and `hed-suggest` or `hed/suggest`
  with either name as a query now return normally.
- `hed/suggest` batch results keep a query named `__proto__` as a key.
- Suggestion requests that omit `top`, or send `null` or a blank value for an option, now use the default.
  Before, a missing `top` overrode the default and skipped the schema search, and a `null` `top` returned no results.
- `hed-suggest --semantic --json` wrote engine log lines to stdout, mixed into its JSON output.
  Engine logs now go to stderr. The language server's console output is unchanged: under `--stdio` the client receives it as log messages, and under IPC info lines go to stdout and error lines go to stderr.
- Concurrent requests for a schema version that is not cached share one load. A failed load is not kept, so the next request retries it.
- Engine messages that contain a percent sign, such as a file path, are no longer garbled when the language server logs them under IPC.

## [0.4.0] - 2026-05-21

### Added
- New `hed/suggest` JSON-RPC request on the LSP server. Long-running clients
  (editors, the HEDit backend) can hold one persistent connection and submit
  batched tag-suggestion queries instead of spawning the `hed-suggest` CLI
  per query. Request payload: `{queries: string[], schema?: string, top?:
  number, semantic?: boolean}`. Response: `Record<string, string[]>`,
  matching `hed-suggest --json` output shape.
- `server/src/suggestionEngine.ts`: shared module exporting `findSuggestions`
  and `suggestBatch`. Both the `hed-suggest` CLI and the `hed/suggest`
  request handler delegate to this module so they share the schema load and
  semantic-embedding warmup.

### Changed
- `cli.ts` now delegates to `suggestBatch`. CLI behavior is unchanged.

## [0.3.4] - 2026-02-18

### Fixed
- CLI `--semantic` flag now properly enables embeddings and initializes the model
- Compound query matching for `searchTagsContaining` (e.g., "muscle artifact" now finds "EMG-artifact")
- `findByKeyword` normalizes spaces to hyphens for KEYWORD_INDEX lookup

## [0.3.3] - 2025-12-29

### Changed
- Semantic search is now opt-in with a popup prompt (avoids unexpected 600MB download)
- Status bar shows model download progress when semantic search is enabled
- Cross-platform support for Windows, macOS, and Linux

### Fixed
- Extension now works correctly on fresh installs (was only working in debug mode)
- Bundled dependencies properly with esbuild

## [0.3.1] - 2025-12-29

### Changed
- Self-hosted embedding model at `neuromechanist/Qwen3-Embedding-0.6B-ONNX-Q8` for reliability
- Added demo GIFs and extension icon for VS Code Marketplace

### Fixed
- Excluded .env files from package

## [0.3.0] - 2025-12-29

### Added
- Definition tracking: autocomplete suggests defined names after `Def/` or `Def-expand/`
- Hover shows definition content when hovering over `Def/Name` references
- Go to Definition (F12) navigates from `Def/Name` to its `Definition/Name` declaration
- Support for placeholder definitions (`Definition/Name/#`)
- Unit tests with vitest (13 tests for definition extraction)
- GitHub Actions CI workflow (Node 20 and 22)
- Biome for linting and formatting
- cspell spell checking with scientific vocabulary
- Issue and PR templates

## [0.2.0] - 2025-12-28

### Added
- Dual-embedding semantic search architecture for intelligent tag suggestions
- 457 curated keyword mappings to HED tags
- SCORE library terms (EEG, sleep, clinical terminology)
- Spatial and temporal relation keywords
- Architecture documentation with Mermaid diagrams

### Changed
- Improved autocomplete ranking with semantic similarity scores

## [0.1.0] - 2025-12-27

### Added
- Initial release
- Real-time HED validation for JSON sidecars and TSV files
- Schema-aware autocomplete with fuzzy matching
- Hover documentation showing tag descriptions and full paths
- Semantic syntax highlighting for HED strings
- Library schema support (SCORE, LANG, etc.)
- Automatic schema detection from `dataset_description.json`
- Support for `{column}` placeholders in BIDS sidecars
- Configurable schema version per workspace

[0.3.3]: https://github.com/hed-standard/hed-lsp/releases/tag/v0.3.3
[0.3.1]: https://github.com/hed-standard/hed-lsp/releases/tag/v0.3.1
[0.3.0]: https://github.com/hed-standard/hed-lsp/releases/tag/v0.3.0
[0.2.0]: https://github.com/hed-standard/hed-lsp/releases/tag/v0.2.0
[0.1.0]: https://github.com/hed-standard/hed-lsp/releases/tag/v0.1.0
