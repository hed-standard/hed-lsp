# Choosing an engine

**HED Annotation Tools** checks your Hierarchical Event Descriptors (HED) annotations and suggests tags with a HED engine.
The engine can be the public one at hedtools.org (the default), one on your own computer, or one your lab runs.
All three check annotations the same way, with the official HED validator.
They differ in where your annotations go, what you need to download, and how suggestions by meaning work.

## Which should I use?

| If you want to | Use | Setup |
|---|---|---|
| Start right away | The **public engine** (default) | Nothing |
| Keep your annotations on your computer | The **local engine** | One setting, and an optional 600 MB download |
| Share one private engine across a lab | **Your own engine** | Run it on a server, then one setting |

Most people can keep the default.
Choose the local engine if your annotations should not leave your computer,
for example before a dataset is public.

## Speed

Suggestions keep up with typing in every setup.
Measured on an Apple silicon laptop, for a suggestion while typing a word:

| Setup | Typical time | Good to know |
|---|---|---|
| Public engine | 20 to 100 ms | Depends on your connection; repeated words are remembered. |
| Local engine with the model | 2 to 120 ms for most words, up to about 900 ms for some | No network needed. The model takes about 4 seconds to load when VS Code starts. |
| Without suggestions by meaning | under 10 ms | Tag names and a built-in keyword list only. |

The public engine is about as fast as the local model,
so choose between them for privacy, not for speed.

:::{tip}
The slowest moment is usually the **first check after VS Code starts**, in a dataset that uses HED 8.5.0 or a current library schema.
These newer schemas are downloaded from GitHub the first time they are needed, which can take several seconds on a slow connection.
Each one is downloaded once and kept on your computer, so later sessions need no download.
:::

## Use the public engine (default)

There is nothing to set up.
The status bar shows `HED: hedtools.org`.

Your HED strings are sent to hedtools.org to be checked.
The engine logs no request text;
the web server in front of it keeps a standard access log (Internet Protocol (IP) address, time, and path) for about 14 days.
See the [privacy statement](https://github.com/hed-standard/hed-lsp#privacy-statement-of-the-public-engine).

## Use the local engine

1. Open **File > Preferences > Settings** (Ctrl+, or Cmd+, on a Mac) and search for `hed.engine.mode`.
2. Set it to **local**.
   The status bar now shows `HED: local`, and nothing is sent anywhere.
3. The extension offers to download the model for suggestions by meaning (about 600 MB).
   Select **Enable**.
   The status bar shows the download, and suggestions by meaning start once it is loaded.
   Select **Not Now** to skip it: you still get suggestions from tag names and the keyword list.

Or add this to your `settings.json`, which also starts the download without asking:

```json
{
  "hed.engine.mode": "local",
  "hed.enableSemanticSearch": true
}
```

:::{note}
Suggestions by meaning on your computer work on Apple silicon Macs, Windows, and Linux, but not on Intel Macs.
On an Intel Mac, use the public engine for them.
:::

## Use the local model with the public engine

If the model is on your computer, the extension uses it for suggestions while you type, even with the public engine,
so typing needs no network request; checking and Quick Fixes still use the public engine.
This helps on a slow or unreliable connection.

1. Download the model once in local mode, as above.
2. Set `hed.engine.mode` back to **remote**.

To go back, delete the model's folder (see [Uninstall](installation.md#uninstall))
and run **Developer: Reload Window** from the Command Palette.

## Run your own engine

A lab can run the engine on its own server and keep annotations inside its network.
It needs [Bun](https://bun.sh) and Node.js 22 or later:

```bash
git clone https://github.com/hed-standard/hed-lsp.git
cd hed-lsp
bun install
bun run compile
cd server
HED_LSP_SCHEMAS=auto HED_LSP_SEMANTIC=1 node out/daemon/main.js
```

It listens on `http://127.0.0.1:38530`.
`HED_LSP_SCHEMAS=auto` serves every released HED schema, as the public engine does,
and `HED_LSP_SEMANTIC=1` turns on suggestions by meaning.
The first start needs the network, to download the schemas and the model.

Then point the extension at it in your **user** settings:

```json
{
  "hed.engine.mode": "remote",
  "hed.engine.url": "http://127.0.0.1:38530"
}
```

For a server, use the container image `ghcr.io/hed-standard/hed-lsp-daemon`;
the [HTTP daemon](https://github.com/hed-standard/hed-lsp/blob/main/docs/daemon.md) guide covers its settings and how to run it behind a proxy.

## Turn off suggestions by meaning

```json
{
  "hed.enableSemanticSearch": false
}
```

Suggestions then come from tag names and the keyword list only, and nothing is downloaded.

## Working offline

Without a network, the extension checks your annotations on your computer, in either mode,
and the status bar shows `(local fallback)` in remote mode.
The schemas available offline are those included with the extension (HED 8.4.0 and older, SCORE 2.1.0, and LANG 1.1.0)
and those it has downloaded before.
If 8.5.0 is not among them, a dataset without a `HEDVersion` is checked with 8.4.0 instead;
a dataset that names a schema you do not have yet, such as `["8.5.0", "sc:score_2.2.0"]`, cannot be checked until you are online.

## Where suggestions come from

Suggestions combine three sources, from the most to the least reliable:

1. **A keyword list** that pairs common words with tags:
   `arm` with `Upper-extremity`, `home` with `Building`, `nrem` with the sleep stages of the
   SCORE library schema (Standardized Computer-based Organized Reporting of EEG).
2. **Tag names** that contain the word: `Upper-arm` and `Forearm` for `arm`.
3. **A language model** that matches by meaning
   ([Qwen3-Embedding-0.6B](https://huggingface.co/neuromechanist/Qwen3-Embedding-0.6B-ONNX-Q8)):
   `doorbell` finds `Beep` and `Sound`, `kitten` finds `Animal`.
   It finds what no list foresaw, but it also suggests unrelated tags for some words,
   so the local model's matches are listed last.

With the public engine and no local model, the engine ranks its own answers, so a suggested tag can come before a tag that only contains your word.

## Privacy in short

- **Public engine or your own:** the HED strings of the files you edit are sent to that engine, with their HED version.
- **Local engine:** no HED strings leave your computer.
  The newer schemas still come from GitHub, and the model from Hugging Face, without any of your annotations.
- **Opening someone else's project** cannot send your annotations elsewhere:
  a project can switch to `local` but not to `remote`, and the engine address comes only from your own settings.

[Engine modes and privacy](https://github.com/hed-standard/hed-lsp/blob/main/docs/engine-modes.md) has the details for developers.
