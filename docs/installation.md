# Installation

**HED Annotation Tools** works in VS Code 1.100 or later on Windows, macOS, and Linux,
and in editors that use the Open VSX registry, such as VSCodium and Cursor.
There is nothing else to install: Hierarchical Event Descriptors (HED) checking works as soon as the extension is installed.

## Install in VS Code

1. Open the **Extensions** view: select the Extensions icon in the Activity Bar, or press Ctrl+Shift+X (Cmd+Shift+X on a Mac).
2. Search for **HED Annotation Tools**.
3. Select **Install**.

Or install it from its page on the
[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=neuromechanist.hed-lsp).

## Install in VSCodium, Cursor, and other editors

Search for **HED Annotation Tools** in the editor's Extensions view,
or install it from [Open VSX](https://open-vsx.org/extension/neuromechanist/hed-lsp).

## Install from a file

For a computer without access to an extension registry:

1. Download the `.vsix` file for your platform from the latest
   [GitHub release](https://github.com/hed-standard/hed-lsp/releases/latest),
   for example `hed-lsp-darwin-arm64-0.5.4.vsix` for an Apple silicon Mac.
2. In VS Code, open the Extensions view, select **...** at its top, and choose **Install from VSIX...**.
   Or run:

   ```bash
   code --install-extension hed-lsp-darwin-arm64-0.5.4.vsix
   ```

| Your computer | File |
|---|---|
| Mac with Apple silicon (M1 or later) | `darwin-arm64` |
| Mac with an Intel processor | `darwin-x64` |
| Windows | `win32-x64`, or `win32-arm64` on Arm |
| Linux | `linux-x64`, or `linux-arm64` on Arm |

## Check that it works

Open a folder with a BIDS events file, such as `task-rest_events.json`.
The status bar at the bottom of the window shows a HED item, such as `HED: hedtools.org`.
Type a few letters in a `HED` value and suggestions appear.

:::{note}
By default, the extension checks your HED strings with the public HED engine at hedtools.org,
so they are sent to that server.
To keep everything on your computer, see [Choosing an engine](engines_and_semantic_search.md).
:::

## Updates

VS Code updates extensions automatically.
To update by hand, open the Extensions view, find **HED Annotation Tools**, and select **Update**.
What changed in each release is in the
[changelog](https://github.com/hed-standard/hed-lsp/blob/main/CHANGELOG.md).

## Uninstall

Open the Extensions view, find **HED Annotation Tools**, and select **Uninstall**.

If you downloaded the local semantic search model (about 600 MB), delete its folder to free the space:
`~/.cache/huggingface/hub/neuromechanist/Qwen3-Embedding-0.6B-ONNX-Q8`
(on Windows, `%USERPROFILE%\.cache\huggingface\hub\neuromechanist\Qwen3-Embedding-0.6B-ONNX-Q8`).
