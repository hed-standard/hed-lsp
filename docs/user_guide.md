# Using the extension

This page shows how to do each task with **HED Annotation Tools**,
the Hierarchical Event Descriptors (HED) extension for VS Code,
and ends with a reference of its settings.
New to the extension? Start with the [quickstart](quickstart.md).

## Which files are checked

- **Sidecars**: every value under a `HED` key of a `.json` file, such as `task-faces_events.json`.
  Both forms work: `"HED": "Sensory-event, Red"`, and one string per level, `"HED": {"go": "...", "stop": "..."}`.
- **Events files**: the `HED` column of a `.tsv` file, such as `sub-01_task-faces_events.tsv`.

`{column}` placeholders in a sidecar are left alone.

## Check your annotations

Annotations are checked as you type and when you save.

- A **red** underline is an error, such as an unknown tag (`TAG_INVALID`).
- A **yellow** underline is a warning, such as an extension of a tag that is new to HED.
- Hover over an underline to read the problem, with a link to its explanation in the
  [HED specification](https://www.hedtags.org/hed-specification).
- **View > Problems** (Ctrl+Shift+M, or Cmd+Shift+M on a Mac) lists every problem in your open files.

### Which HED version is used

The extension uses the `HEDVersion` in your dataset's `dataset_description.json`,
library schemas included, such as `["8.4.0", "sc:score_2.1.0"]`.
Without one, it uses HED 8.5.0, set by `hed.schemaVersion`.
A HED version given alone also loads the SCORE, LANG, and MOUSE library schemas,
so their tags (`sc:`, `la:`, `mo:`) are suggested too.

## Find the right tag

Suggestions open as you type a tag, and after `,`, `(`, or `/`.
Pick one with the arrow keys and Enter.

- **Type part of a tag name**, such as `Sens`, for the tags that match, such as `Sensory-event`.
- **Type a plain word**, such as `home`, `button`, or `arm`.
  Besides the tags that contain it, you get tags with a related meaning,
  marked `(semantic match)`: `Building` for `home`, `Upper-extremity` for `arm`.
- **Type `/` after a tag** for its more specific tags: `Item/` lists kinds of items.
- **Type `Def/`** for the definitions in the file.

The best matches come first: the exact tag, then tags that start with what you typed,
then suggested tags, then other tags that contain it.
[Choosing an engine](engines_and_semantic_search.md) explains where the suggestions come from.

## Fix an unknown tag

When a tag is underlined as unknown (`TAG_INVALID`), put the cursor on it and press Ctrl+. (Cmd+. on a Mac),
or select the light bulb:

- **Replace with** a suggested tag, such as **Replace with Building** for `Home`.
- **Extend as** a suggested tag that allows it, such as **Extend as Building/Home**,
  which keeps your word as a more specific kind of `Building`.

Hovering over the unknown tag also lists the top three suggestions:

```text
Unknown Tag: Arm
Did you mean: Upper-extremity, Forearm, Forearm-part
```

## Read about a tag

Hover over a tag to see its description, its full path in HED, its attributes, and its children.
For a tag with a value, such as `Duration/3 s`, the hover describes `Duration`.
Hover over `Def/Name` to see that definition.

## Work with definitions

- Press F12 on `Def/Name` or `Def-expand/Name` to jump to its `Definition/Name` in the same file.
- After `Def/`, the suggestions list the definitions of the file.

## The status bar

The HED item in the status bar shows where your annotations are checked.
Select it to open the HED settings.

| You see | It means |
|---|---|
| `HED: hedtools.org` with a cloud | Checked by the public HED engine; your HED strings are sent to it. |
| `HED: local` with a computer | Checked on your computer; nothing is sent. |
| `HED: hedtools.org (local fallback)` | The engine could not answer, so your computer checked instead; the tooltip says why. |

## Settings

Open **File > Preferences > Settings** (Ctrl+, or Cmd+, on a Mac) and search for `hed`,
or select the HED item in the status bar.

| Setting | Default | What it does |
|---|---|---|
| `hed.engine.mode` | `remote` | Where annotations are checked: `remote` (the public engine) or `local` (your computer). See [Choosing an engine](engines_and_semantic_search.md). |
| `hed.engine.url` | `https://hedtools.org/hed-lsp` | The engine used in `remote` mode, such as your own. |
| `hed.enableSemanticSearch` | `true` | Suggest tags by meaning, not only by name. |
| `hed.schemaVersion` | `8.5.0` | The HED version when the dataset names none. |
| `hed.validateOnChange` | `true` | Check while typing; when off, only on save. |
| `hed.debounceMs` | `300` | How long to wait after you stop typing before checking, in milliseconds. |
| `hed.maxNumberOfProblems` | `100` | The most problems shown for one file. |
| `hed.trace.server` | `off` | Record the extension's messages, for troubleshooting. |

:::{note}
For your safety, a project folder can switch the engine to `local` but never to `remote`,
and `hed.engine.url` is read only from your own user settings.
So opening someone else's project cannot send your annotations to another server.
:::
