# Troubleshooting and FAQ

## Nothing happens when I type in a HED value

- Check that the file is a `.json` sidecar with a `HED` key, or a `.tsv` file with a `HED` column.
- Look for the HED item in the status bar at the bottom of the window.
  If it is missing, the extension is not running: check that **HED Annotation Tools** is installed and enabled in the Extensions view.
- Suggestions open as you type a tag, and after `,`, `(`, or `/`.
  Press Ctrl+Space to open them by hand.

## The first check takes several seconds

Newer schemas, such as HED 8.5.0 and the current library schemas, are downloaded from GitHub
the first time they are needed, usually soon after you open a HED file.
Each downloaded schema is kept in the `schemas` folder of the extension's global storage,
so later sessions load it without the network; the output log names the folder at startup.

## My tag is valid, but it is underlined

- Check the HED version: the extension uses the `HEDVersion` in your dataset's `dataset_description.json`,
  and a tag added in a later HED version is unknown in an earlier one.
- A tag from a library schema needs that library in `HEDVersion`, with its prefix, such as `sc:` for SCORE.

## The status bar says "local fallback"

The public engine could not answer, because you are offline, the engine is busy, or it was too slow.
Your computer checked the annotations instead, and the tooltip says why.
It goes back to the public engine on its own.
Offline, only the schemas included with the extension or downloaded before are available;
see [Working offline](engines_and_semantic_search.md#working-offline).

## I get no suggestions by meaning

- Check that `hed.enableSemanticSearch` is on.
- In local mode, the model must be downloaded first; see [Use the local engine](engines_and_semantic_search.md#use-the-local-engine).
- On an Intel Mac, the model cannot run on your computer; use the public engine.
- With the public engine, suggestions by meaning start from the third letter of a word.

## Are my annotations sent anywhere?

With the public engine (the default), the HED strings of the files you edit are sent to hedtools.org to be checked.
With the local engine, nothing is sent.
See [Choosing an engine](engines_and_semantic_search.md).

## How do I remove the downloaded model?

Delete its folder; see [Uninstall](installation.md#uninstall).

## How do I see what the extension is doing?

Open **View > Output** and choose **HED Language Server** in the list at the top right of the panel.
It records each check, the schemas it loads, and the state of the model.
For more detail, set `hed.trace.server` to `verbose`.

## Something else is wrong

Open an issue at [hed-lsp issues](https://github.com/hed-standard/hed-lsp/issues/new/choose),
with what you typed, what you expected, and the output log if you can.
Questions about HED itself are welcome in the [HED discussions](https://github.com/orgs/hed-standard/discussions).
