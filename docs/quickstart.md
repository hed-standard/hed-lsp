# Quickstart

This walkthrough takes about five minutes.
It assumes **HED Annotation Tools** is [installed](installation.md)
and that you know what a Hierarchical Event Descriptors (HED) annotation is;
if not, start with the [HED annotation quickstart](https://www.hedtags.org/hed-resources/HedAnnotationQuickstart.html).

## 1. Open your dataset

Open the folder of your Brain Imaging Data Structure (BIDS) dataset with **File > Open Folder**.

The extension reads the HED version from `dataset_description.json`,
so it checks your annotations against the same schemas as your dataset:

```json
{
  "Name": "My experiment",
  "BIDSVersion": "1.10.0",
  "HEDVersion": "8.4.0"
}
```

No `HEDVersion`? The extension uses the latest HED, 8.5.0.

## 2. Open an events sidecar

Open a sidecar such as `task-faces_events.json`, or create one with this content:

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

## 3. See the problem

`Home` is underlined in red, because it is not a HED tag.
Hover over it: the error explains why, and **Did you mean** lists the tags HED suggests, starting with `Building`.

![Validation](https://raw.githubusercontent.com/hed-standard/hed-lsp/main/images/validation.gif)

## 4. Fix it

Put the cursor on `Home` and press Ctrl+. (Cmd+. on a Mac), or select the light bulb. Choose:

- **Replace with Building**, to use the HED tag, or
- **Extend as Building/Home**, to keep your word as a more specific kind of `Building`.

## 5. Find tags as you type

Start a new tag after a comma and type a few letters, or a plain word such as `button`.
A list of tags appears: tags whose names match first, then tags with a related meaning, marked `(semantic match)`.
Use the arrow keys and Enter to pick one.

![Autocomplete](https://raw.githubusercontent.com/hed-standard/hed-lsp/main/images/autocomplete.gif)

Type `/` after a tag, such as `Item/`, to see its more specific tags.

## 6. Learn about a tag

Hover over any tag, such as `Visual-presentation`, to read its description and where it sits in HED.

![Hover](https://raw.githubusercontent.com/hed-standard/hed-lsp/main/images/hover.gif)

## That is it

The same works in the `HED` column of events `.tsv` files.

:::{note}
By default, your HED strings are checked by the public HED engine at hedtools.org, which logs no request text.
The status bar shows `HED: hedtools.org`.
To keep everything on your computer, see [Choosing an engine](engines_and_semantic_search.md).
:::

## Next

- [Using the extension](user_guide.md): every feature and setting, by task.
- [Choosing an engine](engines_and_semantic_search.md): remote or local, and how fast each is.
- [Troubleshooting and FAQ](troubleshooting.md): when something does not work.
