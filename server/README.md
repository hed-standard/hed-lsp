# hed-lsp-server

A language server for Hierarchical Event Descriptors (HED),
the vocabulary that describes the events of an experiment in Brain Imaging Data Structure (BIDS) datasets.
It checks `HED` values in events sidecars (`.json`) and events files (`.tsv`),
and offers completion, hover, Go to Definition, and Quick Fixes
in any Language Server Protocol (LSP) client.
In VS Code, use the [HED Annotation Tools](https://marketplace.visualstudio.com/items?itemName=neuromechanist.hed-lsp) extension, which carries this server.

## Install

The package needs Node.js 22 or later.
Build a tarball from a checkout of [hed-lsp](https://github.com/hed-standard/hed-lsp) with [Bun](https://bun.sh),
and install it in a directory of your choice:

```bash
git clone https://github.com/hed-standard/hed-lsp.git
cd hed-lsp
bun install
cd server
npm pack --pack-destination ~/hed-tools   # an existing directory
cd ~/hed-tools
npm install ./hed-lsp-server-*.tgz
```

The [changelog](https://github.com/hed-standard/hed-lsp/blob/main/CHANGELOG.md) says whether a version is on npm;
only then does `npm install hed-lsp-server` install it.

Install the package before you configure a client: the first install is large, about 287 MB for `onnxruntime-node` alone, which only semantic search uses.
On Linux x64 its install script also downloads CUDA libraries, unless `ONNXRUNTIME_NODE_INSTALL=skip` is set.

## Commands

| Command | What it does |
|---|---|
| `hed-lsp-server` | The language server, over stdio unless `--node-ipc`, `--socket=PORT`, or `--pipe=NAME` is given |
| `hed-suggest "button press"` | Suggests HED tags for words; `--help` lists the options |
| `hed-lsp-daemon` | An HTTP service that checks HED strings and suggests tags, on `127.0.0.1:38530` by default |

## Privacy

Without settings from the client, the server uses the local engine with semantic search off:
no HED string leaves the computer, and only the HED schemas are downloaded, from GitHub.
A client can choose the public engine, which receives the HED strings you edit, or semantic search;
see [Use with other editors and agents](https://github.com/hed-standard/hed-lsp/blob/main/docs/tools.md#use-with-other-editors-and-agents).
The daemon is described in [its own page](https://github.com/hed-standard/hed-lsp/blob/main/docs/daemon.md).
