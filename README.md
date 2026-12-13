# HED Annotation Tools

[![CI](https://github.com/hed-standard/hed-lsp/actions/workflows/ci.yml/badge.svg)](https://github.com/hed-standard/hed-lsp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/neuromechanist.hed-lsp)](https://marketplace.visualstudio.com/items?itemName=neuromechanist.hed-lsp)

Language Server Protocol implementation for [HED (Hierarchical Event Descriptors)](https://www.hedtags.org/), providing intelligent editing support for annotating neuroimaging data in BIDS datasets.

**Documentation:** [www.hedtags.org/hed-lsp](https://www.hedtags.org/hed-lsp/), with a [quickstart](https://www.hedtags.org/hed-lsp/quickstart.html), the [user guide](https://www.hedtags.org/hed-lsp/user_guide.html), and [engines and semantic search](https://www.hedtags.org/hed-lsp/engines_and_semantic_search.html) (remote or local, and how to get the fastest suggestions).

## Features

### Real-time Validation

Validates HED strings against the official HED schema with inline error and warning markers.

![Validation Demo](images/validation.gif)

### Schema-aware Autocomplete

Context-aware tag suggestions from the HED hierarchy with semantic search.

![Autocomplete Demo](images/autocomplete.gif)

### Definition Tracking

Navigate from `Def/Name` references to their `Definition/Name` declarations with Go to Definition (F12).

![Definition Tracking Demo](images/definitions.gif)

### Hover Documentation

View tag descriptions, full paths, and related tags on hover.

![Hover Demo](images/hover.gif)

### Semantic Search & Warnings

Type natural language terms to find relevant HED tags. Warnings help catch deviations from HED, like tag extension.

![Semantic Search and Warnings Demo](images/semantic-warning.gif)

## Supported File Types

- **JSON sidecars** (`*_events.json`, `dataset_description.json`)
- **TSV files** (`*_events.tsv`)

## Installation

### From VS Code Marketplace

1. Open VS Code
2. Go to Extensions (Ctrl+Shift+X / Cmd+Shift+X)
3. Search for "HED Language Support"
4. Click Install

### From VSIX

Download the `.vsix` file from [GitHub Releases](https://github.com/hed-standard/hed-lsp/releases) and install:

```bash
code --install-extension hed-lsp-<platform>-<version>.vsix
```

## Configuration

Configure the HED schema version in your VS Code settings:

```json
{
  "hed.schemaVersion": "8.5.0"
}
```

The extension automatically detects schema versions from `dataset_description.json` when present.

| Setting | Default | Meaning |
|---|---|---|
| `hed.engine.mode` | `remote` | Where validation and suggestions run; see [Engine modes and privacy](#engine-modes-and-privacy) |
| `hed.engine.url` | `https://hedtools.org/hed-lsp` | The engine used in `remote` mode; a user setting only |
| `hed.schemaVersion` | `8.5.0` | The schema when there is no `HEDVersion` in `dataset_description.json` |
| `hed.enableSemanticSearch` | `true` | Semantic search: the engine's in `remote` mode (no local download), the local model in `local` mode |

### Supported Schemas

- **Standard Schema**: HED 8.x (default: 8.5.0)
- **Library Schemas**: SCORE 2.2.0, LANG 1.2.0, and MOUSE 1.0.0, added to a standard version given alone

## Engine modes and privacy

The extension validates HED strings and suggests tags with a HED engine, and `hed.engine.mode` chooses which one.

- **`remote`, the default.**
  Diagnostics and tag suggestions come from the engine at `hed.engine.url`, by default the public engine at `https://hedtools.org/hed-lsp`.
  **In this mode the HED strings in the files you edit are sent to that server**, with the schema version they are validated against.
  When the engine cannot answer, because it cannot be reached, does not answer within 5 seconds, is busy, asks to slow down, or does not serve the schema, the local engine answers that request instead, and the status bar says so, once per outage.
- **`local`.**
  Everything runs on your computer, and no HED strings leave it.
  Schemas that are not bundled, such as 8.5.0 and the current library releases, are still downloaded from GitHub the first time they are needed; those downloads carry no HED strings.

Hover and Go to Definition always use the local schema, in both modes; the suggestions that the hover of an unknown tag lists come from the same engine as the Quick Fixes.
In `remote` mode with `hed.enableSemanticSearch` enabled, `TAG_INVALID` Quick Fixes and those hover suggestions query the remote engine's `/v1/suggest` endpoint, and autocomplete does too when the local embedding model is not loaded.

The status bar always shows which engine is in use, while the extension is active:

| Indicator | Meaning |
|---|---|
| A cloud icon and `HED: hedtools.org` | Remote mode; the host of the engine your HED strings are sent to. The tooltip names the full URL and links the privacy statement. |
| A computer icon and `HED: local` | Local mode; nothing is sent. |
| A crossed-out cloud icon and `HED: hedtools.org (local fallback)` | Remote mode, but the engine could not answer, so the local engine answered; the tooltip gives the reason. Strings still go to the engine once it answers. The indicator returns to the remote text when the engine answers a whole request again, or when the engine in use changes; a later failure shows the fallback again (one notice per outage). |
| A question mark icon and `HED: engine unknown` | The language server did not say which engine is in use, for example while it restarts. |

The indicator shows the mode the language server actually uses, so a workspace setting of `remote` that is ignored (see below) never shows as remote, and it is read again whenever the language server starts or restarts.
Click it to open HED settings.

To keep your annotations on your computer, set:

```json
{
  "hed.engine.mode": "local"
}
```

To use your own engine, run the daemon (see [HTTP Daemon](#http-daemon)) and point the extension at it:

```json
{
  "hed.engine.url": "http://127.0.0.1:38530"
}
```

A workspace can only lower the privacy risk.
A workspace or folder setting may set `hed.engine.mode` to `local`, but a workspace value of `remote` is ignored: only your user setting, or the default, sends strings to an engine.
`hed.engine.url` comes only from your user settings, so a project you open cannot send your HED strings to another server.
In an untrusted workspace (Restricted Mode), VS Code also ignores the workspace's value of `hed.engine.url`; a workspace's `hed.engine.mode` still applies there, because it can only choose `local`.
The language server makes its requests directly; it does not use the VS Code proxy settings, so behind a proxy that blocks direct connections the local engine answers.

Semantic search (`hed.enableSemanticSearch`) depends on the mode.
In `local` mode, the extension offers the local model download (about 600 MB) once unless `hed.enableSemanticSearch` is explicitly enabled in your settings; completion uses the local model once cached or explicitly enabled (and keywords otherwise), and `hed/suggest` uses it when `semantic: true` is requested.
In `remote` mode (the default) nothing is ever downloaded, and switching to it stops a download that local mode started: completion uses the local model if it is already loaded or every file of it is cached, from local mode or an earlier version, and otherwise queries the remote engine's `/v1/suggest` endpoint for semantic suggestions (falling back to keywords if the engine cannot answer).
In `remote` mode, `TAG_INVALID` Quick Fixes and tag suggestions through `hed/suggest` also ask the remote engine for semantic results; the public engine serves semantic search using the pre-computed index for 8.5.0, SCORE 2.2.0, LANG 1.2.0, and MOUSE 1.0.0.

### Privacy statement of the public engine

> The daemon logs no request text and no Internet Protocol (IP) address.
> It keeps IP addresses only in memory, for the rate limiter, for up to 10 minutes after the last request.
> Apache keeps its standard `combined` access log for about 14 days: client IP address, time, method, path, status, bytes, referer, and user agent.
> Request bodies are never logged.

See [docs/engine-modes.md](docs/engine-modes.md) for what is sent, when the local engine answers, and what the extension logs.

## Usage

### Autocomplete

- Type `/` after a tag to see child tags
- Type `,` or `(` to see top-level tags
- Type natural language terms (e.g., "button press") for semantic suggestions
- After `Def/`, see definitions from the current document

### Validation & Quick Fixes

- Errors appear as red squiggles with diagnostic messages
- Warnings appear as yellow squiggles
- Quick Fixes on `TAG_INVALID` diagnostics offer to replace an unknown term with a matching HED tag or extend an extensible parent tag (for example, `Building` or `Building/Home` for `Home`)
- `{column}` placeholders are automatically skipped during validation

### Navigation

- **Hover**: View tag documentation
- **Go to Definition** (F12): Jump from `Def/Name` to `Definition/Name`

## CLI Tool

The `hed-suggest` CLI provides HED tag suggestions for external tools and scripts.

### Installation

```bash
cd server
bun install
bun run compile

# Option 1: Use directly with node
node ./out/cli.js "button press"

# Option 2: Install globally
bun link --global  # Makes hed-suggest available in PATH
```

### Usage

```bash
# Basic usage
hed-suggest "button press"
# Mouse-button, Press, Push, Press-foot, Push-button

# Multiple queries
hed-suggest "button" "stimulus" "response"

# JSON output for programmatic use
hed-suggest --json "button press" "visual flash"
# {"button press": ["Mouse-button", ...], "visual flash": ["Flickering", ...]}

# Limit results
hed-suggest --top 5 "stimulus"

# Use specific schema version
hed-suggest --schema 8.3.0 "response"

# Enable semantic search (requires model download on first use)
hed-suggest --semantic "participant action"
```

### Options

| Option | Description |
|--------|-------------|
| `-j, --json` | Output results as JSON |
| `-s, --schema VER` | Use specific schema version (default: 8.5.0) |
| `-n, --top N` | Return top N suggestions (default: 10) |
| `--semantic` | Use semantic search with embeddings |
| `-h, --help` | Show help message |

## HTTP Daemon

The same engine is available over HTTP, for editors, web pages, and services that cannot run a language server.
`GET /v1/health`, `GET /v1/schemas`, `POST /v1/validate`, and `POST /v1/suggest` return JSON, with public limits and no API keys.

```bash
cd server
bun run compile
node out/daemon/main.js   # listens on 127.0.0.1:38530
```

A container image is built by CI for `linux/amd64`.
See [docs/daemon.md](docs/daemon.md) for the API reference, the limits, what is logged, and how to run the image.

## Development

```bash
# Clone the repository
git clone https://github.com/hed-standard/hed-lsp.git
cd hed-lsp

# Install dependencies
bun install

# Compile
bun run compile

# Run tests
cd server && bun run test

# Package extension (one VSIX for every platform)
bunx --package @vscode/vsce vsce package --no-dependencies

# Package one VSIX per platform into dist/, each with only its own ONNX Runtime binaries
bun run package:platforms
```

`bun run package:platforms` runs `scripts/package-vsix.sh`, which builds `dist/hed-lsp-<target>-<version>.vsix` for darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64, and win32-arm64, or for the targets given as arguments.
The Marketplace serves each platform its own package; publish them with `vsce publish --packagePath dist/*.vsix`.
Each package carries the runtime of local semantic search for its platform: transformers.js, ONNX Runtime, and sharp with its `@img` binaries, which the script fetches for each target; it then unpacks every package, checks the files, and imports them for the platform it runs on.
Local semantic search works on darwin-arm64 (Apple silicon Macs), linux-x64, linux-arm64, win32-x64, and win32-arm64.
On darwin-x64 (Intel Macs) it is unavailable, because ONNX Runtime 1.30 publishes no binary for it; validation, completion with keywords, and semantic suggestions from the remote engine work there.

## Project Structure

```
hed-lsp/
├── client/              # VS Code extension client
│   └── src/
│       └── extension.ts
├── server/              # LSP server implementation
│   └── src/
│       ├── engine/          # Pure engine (no LSP imports): validation, suggestions, schema, embeddings
│       ├── server.ts        # LSP connection and handlers
│       ├── cli.ts           # hed-suggest CLI tool
│       ├── daemon/          # HTTP daemon: v1 API, limits, load harness
│       ├── remoteEngine.ts  # Remote engine client for remote mode, with local fallback
│       ├── diagnostics.ts   # Validation to editor diagnostics
│       ├── completion.ts    # Autocomplete provider
│       ├── hover.ts         # Hover documentation
│       └── definitionProvider.ts
├── docs/                # Documentation site (Sphinx): user guide and architecture
└── .github/             # CI/CD workflows
```

## Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

### Reporting Issues

Use the [issue templates](https://github.com/hed-standard/hed-lsp/issues/new/choose) for bug reports and feature requests.

## License

MIT License. See [LICENSE](LICENSE) for details.

## Related Projects

- [HED Resources](https://www.hedtags.org/hed-resources) - HED documentation and tutorials
- [hed-python](https://github.com/hed-standard/hed-python) - Python HED tools (`hedtools` on PyPI)
- [hed-javascript](https://github.com/hed-standard/hed-javascript) - JavaScript HED validator (`hed-validator` on npm)
- [hed-schemas](https://github.com/hed-standard/hed-schemas) - HED schema definitions

## Acknowledgments

Developed by [Seyed Yahya Shirazi](https://github.com/neuromechanist) for the [HED Working Group](https://github.com/hed-standard).
