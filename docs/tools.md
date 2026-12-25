# Command line and HTTP engine

This page is for scripts and servers; the extension does not need any of it.

The Hierarchical Event Descriptors (HED) engine behind the extension also runs without an editor:
as `hed-suggest`, a command that suggests tags,
and as a Hypertext Transfer Protocol (HTTP) daemon that checks strings and suggests tags for other programs.
Both need [Bun](https://bun.sh) to build and Node.js 22 or later to run.

## Use with other editors and agents

The language server also runs on its own, for any Language Server Protocol (LSP) client,
such as Neovim, Helix, or the language server plugins of Claude Code and GitHub Copilot CLI.
It needs Node.js 22 or later.
The `hed-lsp-server` package is not published on npm yet, so run the server from a checkout:

```bash
git clone https://github.com/hed-standard/hed-lsp.git
cd hed-lsp
bun install
bun run compile
node server/bin/hed-lsp-server.js
```

Or pack the checkout and install the tarball in a directory of your choice, which also gives you `hed-suggest` and `hed-lsp-daemon`:

```bash
cd server
mkdir -p ~/hed-tools
npm pack --pack-destination ~/hed-tools
cd ~/hed-tools
npm install ./hed-lsp-server-*.tgz
node_modules/.bin/hed-lsp-server
```

Install the package before you configure a client, because the first install is large and a client may give up waiting:
`onnxruntime-node`, which only semantic search uses, takes about 287 MB,
and on Linux x64 its install script also downloads CUDA libraries.
Set `ONNXRUNTIME_NODE_INSTALL=skip` during the install to leave them out;
semantic search runs on the processor and does not use them.

The command speaks LSP over stdio; `--node-ipc`, `--socket=PORT`, or `--pipe=NAME` chooses another transport.
Point the client at it for events sidecars (`.json`) and events files (`.tsv`):
it checks `HED` values, and offers completion, hover, Go to Definition, and Quick Fixes.

A client that sends no settings gets the defaults:
the local engine with semantic search off, so no HED string leaves the computer;
only the schemas are downloaded from GitHub.
A client chooses otherwise with a `hed` section, in its answer to the `workspace/configuration` request
or, if it does not support that request, by sending `workspace/didChangeConfiguration`.
Its keys are the extension's settings without the `hed.` prefix;
a key it leaves out or sends as null has its default, also when an earlier push set it.
For example, to use the public engine:

```json
{
  "settings": {
    "hed": {
      "engine": { "mode": "remote", "url": "https://hedtools.org/hed-lsp" }
    }
  }
}
```

In `remote` mode the HED strings you edit are sent to that engine; see [engine modes](engine-modes.md).
`"enableSemanticSearch": true` in local mode downloads the embedding model, about 600 MB, on first use.
The server keeps the schema files it downloads in `~/.cache/hed-lsp/schemas`,
or in the directory given in `initializationOptions.schemaCacheDir`, the only initialization option it reads.

## Build

```bash
git clone https://github.com/hed-standard/hed-lsp.git
cd hed-lsp
bun install
bun run compile
cd server
```

## Suggest tags from the command line

```bash
node out/cli.js "button press"
```

It prints `Mouse-button, Press, Push, Press-foot, Push-button`.

`bun link --global` in `server/` makes it available as `hed-suggest`.
It takes one or more queries:

```bash
hed-suggest --json --top 3 "button press" "visual flash"
```

```json
{
  "button press": ["Mouse-button", "Press", "Push"],
  "visual flash": ["Flickering", "Visual-presentation", "Visual-attribute"]
}
```

| Option | What it does |
|---|---|
| `-j`, `--json` | Print the results as JavaScript Object Notation (JSON), one list per query |
| `-s`, `--schema VER` | The schema version (default 8.5.0) |
| `-n`, `--top N` | The most suggestions per query (default 10) |
| `--semantic` | Add semantic matches from the embedding model, which is downloaded on first use (about 600 MB) |
| `-h`, `--help` | Show the help |

## The HTTP engine

The daemon serves the same engine over HTTP, with JSON requests and answers and no application programming interface (API) keys.
The public instance runs at `https://hedtools.org/hed-lsp`, and it is what the extension uses by default.

This command listens on `http://127.0.0.1:38530`:

```bash
node out/daemon/main.js
```

This one also serves every released schema, with semantic search:

```bash
HED_LSP_SCHEMAS=auto HED_LSP_SEMANTIC=1 node out/daemon/main.js
```

| Endpoint | What it does |
|---|---|
| `GET /v1/health` | Status, version, schemas, and the state of semantic search |
| `GET /v1/schemas` | The schema versions the engine serves |
| `POST /v1/validate` | Check HED strings against a schema |
| `POST /v1/suggest` | Suggest tags for words or phrases |

```bash
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"strings": ["Sensory-event, Home"], "schema": "8.4.0"}' \
  https://hedtools.org/hed-lsp/v1/validate
```

The answer lists a `TAG_INVALID` error for `Home`, with its position in the string.

```bash
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"queries": ["arm"], "schema": "8.4.0", "top": 3, "semantic": true}' \
  https://hedtools.org/hed-lsp/v1/suggest
```

To point the extension at your own daemon, see
[Run your own engine](engines_and_semantic_search.md#run-your-own-engine).
The [HTTP daemon](https://github.com/hed-standard/hed-lsp/blob/main/docs/daemon.md) reference covers every request and answer field, the limits,
what is logged, and the container image for servers.
