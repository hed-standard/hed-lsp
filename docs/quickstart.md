# Quickstart

This page takes you from installing the extension to your first validated annotation.
It takes about five minutes.

## Install the extension

The extension is called **HED Annotation Tools**.

- **VS Code:** open the Extensions view (Ctrl+Shift+X, or Cmd+Shift+X on a Mac),
  search for "HED Annotation Tools", and select **Install**.
  It is also on the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=neuromechanist.hed-lsp).
- **VSCodium, Cursor, and other editors that use Open VSX:** install it from
  [Open VSX](https://open-vsx.org/extension/neuromechanist/hed-lsp).
- **From a file:** download the `.vsix` for your platform from
  [GitHub Releases](https://github.com/hed-standard/hed-lsp/releases) and run

  ```bash
  code --install-extension hed-lsp-<platform>-<version>.vsix
  ```

VS Code 1.100 or later is required.

## Open a dataset

Open the folder of a BIDS dataset (**File > Open Folder**).
The extension reads the HED version from the `HEDVersion` field of `dataset_description.json`,
so it validates against the schemas your dataset names, library schemas included:

```json
{
  "Name": "My experiment",
  "BIDSVersion": "1.10.0",
  "HEDVersion": ["8.4.0", "sc:score_2.1.0"]
}
```

Without a `HEDVersion`, it uses the `hed.schemaVersion` setting, 8.5.0 by default.

## Annotate a sidecar

Open an events sidecar such as `task-faces_events.json` and start a `HED` value:

```json
{
  "trial_type": {
    "HED": {
      "face": "Sensory-event, Visual-presentation, (Image, Face)",
      "house": "Sensory-event, Visual-presentation, (Image, Home)"
    }
  }
}
```

As you type:

- **Validation.** `Home` is underlined, because it is not a HED tag.
  Hover over it to see the error and the tags HED suggests instead (`Building`).

  ![Validation](../images/validation.gif)

- **Autocomplete.** Type a tag name or a plain word.
  Tag names come first; then tags that mean the same thing, marked `(semantic match)`.
  Type `Home` and `Building` is offered first.

  ![Autocomplete](../images/autocomplete.gif)

- **Quick Fixes.** Put the cursor on `Home` and press Ctrl+. (Cmd+. on a Mac)
  for **Replace with Building** or **Extend as Building/Home**.

- **Definitions.** Press F12 on a `Def/Name` to jump to its `Definition/Name`.

  ![Definition tracking](../images/definitions.gif)

The same features work in the `HED` column of events `.tsv` files.

## Where your annotations go

By default, the extension checks your HED strings with the public HED engine at
[hedtools.org](https://hedtools.org/hed-lsp/v1/health).
**The HED strings in the files you edit are sent to that server.**
It logs no request text.
The status bar shows which engine is in use: `HED: hedtools.org` for the public engine,
`HED: local` when everything stays on your computer.

To keep your annotations on your computer, add this to your user settings:

```json
{
  "hed.engine.mode": "local"
}
```

[Engines and semantic search](engines_and_semantic_search.md) explains the choices,
including how to get the fastest suggestions.

## Next steps

- The [user guide](user_guide.md) covers every feature and setting.
- [Engines and semantic search](engines_and_semantic_search.md) compares the remote and local engines
  and shows how to set up each.
- New to HED? Start with the [introduction to HED](https://www.hedtags.org/hed-resources/IntroductionToHed.html)
  and the [HED annotation quickstart](https://www.hedtags.org/hed-resources/HedAnnotationQuickstart.html).
