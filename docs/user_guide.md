# User guide

The HED language server checks and completes Hierarchical Event Descriptors (HED) annotations
in the files of a Brain Imaging Data Structure (BIDS) dataset.
This guide covers what it does in the editor and every setting.
For the choice between the remote and local engines, see
[Engines and semantic search](engines_and_semantic_search.md).

## Files it reads

- **JSON sidecars**, such as `task-faces_events.json`.
  Every value under a `HED` key is a HED string:
  a string directly (`"HED": "Sensory-event, Red"`),
  or each string of an object of levels (`"HED": {"go": "...", "stop": "..."}`).
- **TSV files**, such as `sub-01_task-faces_events.tsv`.
  The values of the `HED` column are HED strings.

`{column}` placeholders in a sidecar are kept as they are: they are not checked as tags.

## Schema versions

The schema of a file comes from the `HEDVersion` of the `dataset_description.json` at the root of its dataset,
so a sidecar is checked against the versions its dataset names,
library schemas included (`["8.4.0", "sc:score_2.1.0"]`).
When there is no `HEDVersion`, the `hed.schemaVersion` setting applies, 8.5.0 by default.
A standard version given alone, in `HEDVersion` or in the setting,
also loads the library schemas SCORE 2.2.0, LANG 1.2.0, and MOUSE 1.0.0,
with the prefixes `sc:`, `la:`, and `mo:`, so their tags complete too.

Older releases are bundled with the extension.
Newer ones, such as 8.5.0 and the current library releases, are downloaded from GitHub
the first time the language server needs them after it starts,
so the first check or completion in a session can take several seconds.

## Validation

HED strings are checked as you type, after a pause of `hed.debounceMs` (300 ms),
and again when you save.
Errors are underlined in red and warnings in yellow,
with the HED error code (such as `TAG_INVALID`) and a link to its explanation in the
[HED specification](https://www.hedtags.org/hed-specification).
A file shows at most `hed.maxNumberOfProblems` problems (100).
Set `hed.validateOnChange` to `false` to check only on save.

## Autocomplete

Completion opens as you type a tag, and after `,`, `(`, `/`, or a space.

- **After `/`**: the children of the tag before it, so `Item/` lists the kinds of items.
- **After `,` or `(`**: top-level tags.
- **After `Def/`**: the definitions in the file.
- **In the middle of a word**: tags that match the word, by name and by meaning.

For a word, the list is ordered from the most to the least likely:

| Order | What | Example for `arm` |
|---|---|---|
| 1 | The tag with exactly that name | (none: `Arm` is not a HED tag) |
| 2 | Tags whose name starts with the word | |
| 3 | Suggested tags: a curated keyword list, and the engine's semantic matches | `Upper-extremity` |
| 4 | Tags with a later part that starts with the word | `Upper-arm`, `Upper-arm-part` |
| 5 | Other tags that contain the word | `Forearm`, `Alarm-sound` |
| 6 | Matches by the embedding model alone | `Animal`, `Move` |
| 7 | An extension of a tag that allows one, offered when few tags match the word | (none for `arm`) |

Suggested tags are marked `(semantic match)`.
In remote mode without the local model, the engine's answers set the order of row 3,
and a tag it suggests moves up to that row (`Forearm`, for `arm`).
A plain word works too: `home` suggests `Building`, `nrem` suggests the SCORE sleep stages.
Where the suggestions come from, and how to make them faster, is the subject of
[Engines and semantic search](engines_and_semantic_search.md).

## Hover

Hover over a tag to see its description, full path, attributes, children, and suggested tags.
For a tag with a value or an extension, such as `Duration/3 s` or `Label/MyThing`,
the hover describes the tag (`Duration`, `Label`).
For a tag the schema does not have, the hover lists the three tags HED suggests instead:

```text
Unknown Tag: Arm
Did you mean: Upper-extremity, Forearm, Forearm-part
```

Hovering over a `Def/Name` shows its definition.

![Hover](../images/hover.gif)

## Quick Fixes

On a `TAG_INVALID` error, press Ctrl+. (Cmd+. on a Mac), or select the light bulb, for fixes:

- **Replace with** a suggested tag, such as **Replace with Building** for `Home`.
- **Extend as** a suggested tag that allows extension, such as **Extend as Building/Home**,
  which keeps your word as an extension of the tag.

## Definitions

- **Go to Definition** (F12) on `Def/Name` or `Def-expand/Name` jumps to its `Definition/Name` in the same file.
- After `Def/`, completion lists the definitions of the file.

## The status bar

The status bar shows which engine checks your strings:

| Indicator | Meaning |
|---|---|
| A cloud icon and `HED: hedtools.org` | Remote mode: your HED strings are sent to that engine. |
| A computer icon and `HED: local` | Local mode: nothing is sent. |
| A crossed-out cloud and `HED: hedtools.org (local fallback)` | Remote mode, but the engine could not answer, so the local engine did; the tooltip gives the reason. |
| A question mark and `HED: engine unknown` | The language server has not said, for example while it restarts. |

Select it to open the HED settings.

## Settings

Open them with **File > Preferences > Settings** and search for `hed`, or select the status bar item.

| Setting | Default | What it does |
|---|---|---|
| `hed.engine.mode` | `remote` | Where strings are checked and suggestions computed: `remote` or `local`. See [Engines and semantic search](engines_and_semantic_search.md). |
| `hed.engine.url` | `https://hedtools.org/hed-lsp` | The engine used in `remote` mode. A user setting only. |
| `hed.enableSemanticSearch` | `true` | Suggest tags by meaning, not only by name. |
| `hed.schemaVersion` | `8.5.0` | The schema for a file whose dataset has no `HEDVersion`. |
| `hed.validateOnChange` | `true` | Check while typing; when `false`, only on save. |
| `hed.debounceMs` | `300` | How long to wait after typing stops before checking, in milliseconds. |
| `hed.maxNumberOfProblems` | `100` | The most problems shown for one file. |
| `hed.trace.server` | `off` | Log the messages between VS Code and the language server (`messages` or `verbose`), for troubleshooting. |

A workspace can make the extension more private but never less:
a workspace may set `hed.engine.mode` to `local`, but a workspace value of `remote` is ignored,
and `hed.engine.url` is read only from your user settings.
So a project you open cannot send your annotations to another server.

## Troubleshooting

- **No suggestions or checks.** Look for the HED item in the status bar; without it, the extension is not active for the file.
  The extension starts for JSON and TSV files.
- **The language server log.** Open **View > Output** and choose **HED Language Server**.
  It records every request to the engine, schema loads, and the state of the semantic model.
- **The first check of a session is slow.** A schema that is not bundled is downloaded when it is first needed;
  see [Schema versions](#schema-versions).
- **Report a problem.** Open an issue at [hed-lsp issues](https://github.com/hed-standard/hed-lsp/issues/new/choose),
  with the log if you can.
