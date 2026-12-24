# HED Annotation Tools

[![CI](https://github.com/hed-standard/hed-lsp/actions/workflows/ci.yml/badge.svg)](https://github.com/hed-standard/hed-lsp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/neuromechanist.hed-lsp)](https://marketplace.visualstudio.com/items?itemName=neuromechanist.hed-lsp)

A VS Code extension for writing [HED (Hierarchical Event Descriptors)](https://www.hedtags.org/) annotations.
It checks the HED in your BIDS sidecars and event files as you type, and helps you find the right tag.

**Documentation:** [installation](docs/installation.md), a [quickstart](docs/quickstart.md), [using the extension](docs/user_guide.md), [choosing an engine](docs/engines_and_semantic_search.md), and [troubleshooting](docs/troubleshooting.md).

## Features

### Catch mistakes as you type

Invalid tags are underlined, with the reason and a link to its explanation.

![Validation Demo](images/validation.gif)

### Find the right tag

Type part of a tag, or a plain word such as `home`, and pick from the suggestions (`Building`).

![Autocomplete Demo](images/autocomplete.gif)

### Fix with one click

On an unknown tag, the Quick Fix (Ctrl+. or Cmd+.) offers **Replace with Building** or **Extend as Building/Home**, and the hover lists the top suggestions.

### Read about any tag

Hover to see a tag's description, its path in HED, and its attributes.

![Hover Demo](images/hover.gif)

### Jump to definitions

Press F12 on `Def/Name` to jump to its `Definition/Name`.

![Definition Tracking Demo](images/definitions.gif)

## Install

- **VS Code:** search for **HED Annotation Tools** in the Extensions view (Ctrl+Shift+X or Cmd+Shift+X) and select **Install**, or install it from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=neuromechanist.hed-lsp).
- **VSCodium, Cursor, and other Open VSX editors:** install it from [Open VSX](https://open-vsx.org/extension/neuromechanist/hed-lsp).
- **From a file:** download the `.vsix` for your platform from [GitHub Releases](https://github.com/hed-standard/hed-lsp/releases) and run `code --install-extension hed-lsp-<platform>-<version>.vsix`.

### Use with other editors and agents

Any Language Server Protocol client, such as Neovim, Helix, or the language server plugins of Claude Code and GitHub Copilot CLI, can run the server over stdio with Node.js 22 or later.
The `hed-lsp-server` package is not published on npm yet, so run it from a checkout, built with [Bun](https://bun.sh):

```bash
git clone https://github.com/hed-standard/hed-lsp.git
cd hed-lsp
bun install
bun run compile
node server/bin/hed-lsp-server.js
```

Without settings from the client it uses the local engine, so no HED string leaves your computer.
[Use with other editors and agents](docs/tools.md#use-with-other-editors-and-agents) shows how to install it from a packed tarball and how a client chooses the public engine.

## Get started

1. Open the folder of your BIDS dataset.
2. Open an events sidecar, such as `task-faces_events.json`.
3. Type in a `HED` value: problems are underlined as you type, and suggestions appear.

The HED version comes from `HEDVersion` in your `dataset_description.json`; without one, the extension uses HED 8.5.0.
The same works in the `HED` column of events `.tsv` files.

## Engine modes and privacy

The extension checks your annotations with a HED engine, chosen by `hed.engine.mode`:

| | Public engine (default, `remote`) | Local engine (`local`) |
|---|---|---|
| Where annotations are checked | hedtools.org | Your computer |
| Your HED strings leave your computer | **Yes**, to hedtools.org | No |
| Suggestions by meaning | From the engine; nothing to download | After a one-time download of about 600 MB |
| Speed while typing | 20 to 100 ms | 2 to 120 ms for most words |

The status bar shows which one is in use (`HED: hedtools.org` or `HED: local`).
To keep your annotations on your computer, set:

```json
{
  "hed.engine.mode": "local"
}
```

A project folder can switch the engine to `local` but never to `remote`, and `hed.engine.url` comes only from your user settings, so opening a project cannot send your annotations elsewhere.
When the public engine cannot answer, your computer checks instead, and the status bar says so.

[Choosing an engine](docs/engines_and_semantic_search.md) covers each option, including running your own engine for a lab, and [engine modes](docs/engine-modes.md) has the details of what is sent.

### Privacy statement of the public engine

> The daemon logs no request text and no Internet Protocol (IP) address.
> It keeps IP addresses only in memory, for the rate limiter, for up to 10 minutes after the last request.
> Apache keeps its standard `combined` access log for about 14 days: client IP address, time, method, path, status, bytes, referer, and user agent.
> Request bodies are never logged.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `hed.engine.mode` | `remote` | Where annotations are checked: `remote` or `local` |
| `hed.engine.url` | `https://hedtools.org/hed-lsp` | The engine used in `remote` mode; a user setting only |
| `hed.enableSemanticSearch` | `true` | Suggest tags by meaning, not only by name |
| `hed.schemaVersion` | `8.5.0` | The HED version when the dataset names none |
| `hed.validateOnChange` | `true` | Check while typing; when off, only on save |

All settings are in the [user guide](docs/user_guide.md#settings).

## For developers

The engine also runs as a command (`hed-suggest`) and as an HTTP daemon with a JSON API; see [Command line and HTTP engine](docs/tools.md) and the [HTTP daemon](docs/daemon.md) reference.

```bash
git clone https://github.com/hed-standard/hed-lsp.git
cd hed-lsp
bun install
bun run compile          # build the extension and server
cd server && bun run test
```

Press F5 in VS Code to launch an Extension Development Host.
`bun run package:platforms` builds one `.vsix` per platform into `dist/`, each with only its own ONNX Runtime binaries.
Suggestions by meaning on the user's computer work on darwin-arm64, linux-x64, linux-arm64, win32-x64, and win32-arm64; on darwin-x64 (Intel Macs) ONNX Runtime has no build, so validation, keyword suggestions, and the remote engine's suggestions work there.

The [developer documentation](docs/README.md) covers the architecture, completion, semantic search, the daemon, and its deployment.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md), and use the [issue templates](https://github.com/hed-standard/hed-lsp/issues/new/choose) for bug reports and feature requests.

## License

MIT License. See [LICENSE](LICENSE) for details.

## Related Projects

- [HED Resources](https://www.hedtags.org/hed-resources) - HED documentation and tutorials
- [hed-python](https://github.com/hed-standard/hed-python) - Python HED tools (`hedtools` on PyPI)
- [hed-javascript](https://github.com/hed-standard/hed-javascript) - JavaScript HED validator (`hed-validator` on npm)
- [hed-schemas](https://github.com/hed-standard/hed-schemas) - HED schema definitions

## Acknowledgments

Developed by [Seyed Yahya Shirazi](https://github.com/neuromechanist) for the [HED Working Group](https://github.com/hed-standard).
