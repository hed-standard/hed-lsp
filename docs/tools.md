# Command line and HTTP engine

This page is for scripts and servers; the extension does not need any of it.

The Hierarchical Event Descriptors (HED) engine behind the extension also runs without an editor:
as `hed-suggest`, a command that suggests tags,
and as a Hypertext Transfer Protocol (HTTP) daemon that checks strings and suggests tags for other programs.
Both need [Bun](https://bun.sh) to build and Node.js 20 or later to run.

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
# Mouse-button, Press, Push, Press-foot, Push-button
```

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

```bash
node out/daemon/main.js            # listens on http://127.0.0.1:38530
HED_LSP_SCHEMAS=auto HED_LSP_SEMANTIC=1 node out/daemon/main.js   # every released schema, with semantic search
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
