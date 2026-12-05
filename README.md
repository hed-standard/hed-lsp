# HED Annotation Tools

[![CI](https://github.com/hed-standard/hed-lsp/actions/workflows/ci.yml/badge.svg)](https://github.com/hed-standard/hed-lsp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/neuromechanist.hed-lsp)](https://marketplace.visualstudio.com/items?itemName=neuromechanist.hed-lsp)

Language Server Protocol implementation for [HED (Hierarchical Event Descriptors)](https://www.hedtags.org/), providing intelligent editing support for annotating neuroimaging data in BIDS datasets.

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
code --install-extension hed-lsp-0.3.0.vsix
```

## Configuration

Configure the HED schema version in your VS Code settings:

```json
{
  "hed.schemaVersion": "8.3.0"
}
```

The extension automatically detects schema versions from `dataset_description.json` when present.

### Supported Schemas

- **Standard Schema**: HED 8.x (default: 8.3.0)
- **Library Schemas**: SCORE, LANG, and other HED libraries

## Usage

### Autocomplete

- Type `/` after a tag to see child tags
- Type `,` or `(` to see top-level tags
- Type natural language terms (e.g., "button press") for semantic suggestions
- After `Def/`, see definitions from the current document

### Validation

- Errors appear as red squiggles with diagnostic messages
- Warnings appear as yellow squiggles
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

# Package extension
bunx --package @vscode/vsce vsce package
```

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
│       ├── diagnostics.ts   # Validation to editor diagnostics
│       ├── completion.ts    # Autocomplete provider
│       ├── hover.ts         # Hover documentation
│       └── definitionProvider.ts
├── docs/                # Architecture documentation
└── .github/             # CI/CD workflows
```

## Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

### Reporting Issues

Use the [issue templates](https://github.com/hed-standard/hed-lsp/issues/new/choose) for bug reports and feature requests.

## License

MIT License. See [LICENSE](LICENSE) for details.

## Related Projects

- [HED Resources](https://www.hed-resources.org) - HED documentation and tutorials
- [hed-python](https://github.com/hed-standard/hed-python) - Python HED tools (`hedtools` on PyPI)
- [hed-javascript](https://github.com/hed-standard/hed-javascript) - JavaScript HED validator (`hed-validator` on npm)
- [hed-schemas](https://github.com/hed-standard/hed-schemas) - HED schema definitions

## Acknowledgments

Developed by [Seyed Yahya Shirazi](https://github.com/neuromechanist) for the [HED Working Group](https://github.com/hed-standard).
