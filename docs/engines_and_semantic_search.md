# Engines and semantic search

The extension checks your HED strings and suggests tags with a HED engine.
Two settings decide how:

- `hed.engine.mode` chooses **where the engine runs**: `remote`, the default, on a server;
  or `local`, on your computer.
- `hed.enableSemanticSearch` turns on **semantic search**, which suggests tags by meaning,
  so a plain word such as `home` finds `Building`. It is on by default.

This page explains what each choice gives you, how fast it is, and how to set it up.

## How tags are suggested

Completion and the suggestions for an unknown tag combine three sources, from the most to the least reliable:

1. **A curated keyword list.** Hand-written pairs of common words and tags,
   such as `arm` to `Upper-extremity`, `home` to `Building`, and `nrem` to the SCORE sleep stages.
   It is part of the extension and needs nothing else.
2. **Tag names.** Tags whose names contain the word, such as `Upper-arm` and `Forearm` for `arm`.
3. **An embedding model.** A language model that places words and tags by meaning
   ([Qwen3-Embedding-0.6B](https://huggingface.co/neuromechanist/Qwen3-Embedding-0.6B-ONNX-Q8), about 600 MB).
   It finds tags no list foresaw, such as `doorbell` to `Beep` and `Sound`, or `kitten` to `Animal`,
   but it is the least reliable of the three: for a short word it scores many unrelated tags alike.
   So the local model's matches rank after every tag name in completion.

Semantic search is the third source.
The model can run on the public engine, on your computer, or on a server you run.
The [user guide](user_guide.md#autocomplete) shows the order in which completion lists the results.

## The choices

|  | Remote engine (default) | Local engine | Your own engine |
|---|---|---|---|
| Where strings are checked | The public engine at hedtools.org | Your computer | A server you run |
| Your HED strings leave your computer | Yes, to hedtools.org | No | Only to your server |
| Semantic search | The engine's model; nothing to download | The model on your computer, after a one-time download of about 600 MB | Your server's model |
| Works offline | No; when the engine cannot answer, the local engine does | Yes, once schemas and the model are downloaded | If the server is reachable |
| Setup | None | One setting and the download | Run the daemon, then one setting |

When the remote engine cannot answer (no network, a timeout, or a busy server),
the local engine answers that request instead, and the status bar says so once.
So remote mode keeps working offline, with keyword suggestions instead of semantic ones.

## Speed

Measured on one Apple silicon laptop with the extension's language server, for single words.
Remote times depend on your connection to the engine.

| Setup | Typical time for a completion | Notes |
|---|---|---|
| Remote engine | 20 to 100 ms | One request per keystroke, from the third letter of a word, with a 500 ms limit; repeated words are cached. |
| Local model | 2 to 120 ms for most words; 300 to 900 ms for a word the model has not seen | No network. The model loads in about 4 seconds when the language server starts. |
| Curated list and tag names only | under 10 ms | No model and no network. |

Both are fast enough to keep up with typing.
The remote engine is usually as fast as the local model, and its answer does not depend on your computer,
so for speed alone the default is a good choice.
The local model is the choice when your annotations must stay on your computer, or when you work offline.

The slowest moment is usually the first check of a session in a dataset whose schema is not bundled,
such as 8.5.0 or a current library schema:
the language server downloads it from GitHub when it first needs it after starting,
which can take several seconds on a slow connection.

## Set it up

### Use the public engine (the default)

Nothing to do.
Validation and semantic suggestions come from hedtools.org, and nothing is downloaded to your computer.
The status bar shows `HED: hedtools.org`.

The engine logs no request text.
The web server in front of it keeps a standard access log (Internet Protocol (IP) address, time, and path, never the request body) for about 14 days;
see the [privacy statement](https://github.com/hed-standard/hed-lsp#privacy-statement-of-the-public-engine).

### Keep everything on your computer

Set the engine to local in your user settings (**File > Preferences > Settings**, search for `hed.engine.mode`),
or in `settings.json`:

```json
{
  "hed.engine.mode": "local"
}
```

The status bar shows `HED: local`.
The first time, the extension offers to download the semantic search model (about 600 MB).
Select **Enable** to download it; the status bar shows its progress, and semantic suggestions start when it is loaded.
Without the model, local mode suggests tags from the curated list and tag names.

To download the model without the prompt, also set `"hed.enableSemanticSearch": true` in your user settings:
the extension downloads the model only when semantic search is turned on explicitly, never because of the default.

The model is cached in `~/.cache/huggingface/hub/neuromechanist/Qwen3-Embedding-0.6B-ONNX-Q8`.
Local semantic search runs on Apple silicon Macs, Linux (x64 and Arm), and Windows (x64 and Arm).
It is not available on Intel Macs, where the model's runtime has no build;
there, use the remote engine for semantic suggestions.

### Remote validation with local semantic suggestions

In remote mode, completion uses the local model whenever it is already on your computer,
and asks the remote engine only when it is not.
To get semantic completion without a request per word:
download the model once in local mode (above), then set `hed.engine.mode` back to `remote`.
Validation, Quick Fixes, and hover suggestions still come from the remote engine.
Remote mode never downloads the model itself, and switching to remote stops a download in progress.

To go back to the engine's suggestions, delete the model folder above and reload the VS Code window (**Developer: Reload Window**).

### Run your own engine

A lab or a team can run the same engine on its own server, or on a laptop,
and keep annotations inside its network.
The engine is an HTTP daemon in this repository:

```bash
git clone https://github.com/hed-standard/hed-lsp.git
cd hed-lsp
bun install
bun run compile
cd server
HED_LSP_SEMANTIC=1 node out/daemon/main.js
```

It listens on `http://127.0.0.1:38530`.
With `HED_LSP_SEMANTIC=1` it downloads the model on its first start and serves semantic search once it is loaded.
Then point the extension at it in your **user** settings:

```json
{
  "hed.engine.mode": "remote",
  "hed.engine.url": "http://127.0.0.1:38530"
}
```

The status bar shows the engine's host.
A container image, `ghcr.io/hed-standard/hed-lsp-daemon`, is published for servers;
see the [HTTP daemon](daemon.md) for its settings, limits, and how to run the image behind a proxy.

### Turn semantic search off

```json
{
  "hed.enableSemanticSearch": false
}
```

Completion and Quick Fixes then suggest tags from the curated list and tag names only,
in either mode, and nothing is downloaded.

## Privacy

- In remote mode, the HED strings of the files you edit are sent to `hed.engine.url`,
  with the schema version they are checked against.
- `hed.engine.url` is read only from your user settings,
  and a workspace can choose `local` but not `remote`,
  so a project you open cannot send your annotations elsewhere.
- In local mode, no HED strings leave your computer.
  Schemas that are not bundled are still downloaded from GitHub, and the model from Hugging Face;
  those downloads carry no HED strings.

[Engine modes and privacy](engine-modes.md) gives the details: what each request contains,
when the local engine answers instead, and what the public engine logs.
