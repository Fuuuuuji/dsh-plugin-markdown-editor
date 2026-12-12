# DSH Markdown Editor

**Native WYSIWYG Markdown editor for DeepSeek Harness.**  
Write, format and preview notes beside the conversation — no external editor like Typora required.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.1-5B5BD6)
![CodeMirror 6](https://img.shields.io/badge/CodeMirror-6-1F2937)
![Tests](https://img.shields.io/badge/tests-smoke%20passing-brightgreen)

[中文介绍](docs/INTRO.md) · [Visual style](docs/STYLE.md) · [Technical details](docs/DETAIL.md)

![Editor overview](docs/assets/editor-overview.png)

## Features

- **One view, read and write.** Opening a `.md` file shows the typeset editor; switch to Code only when you need raw source.
- **Native editing feel.** CodeMirror 6 powers selection, undo, IME input and keyboard shortcuts.
- **Format without context switching.** Headings, lists, tasks, quotes, bold, italic, underline, strikethrough, inline code, highlight, links, math and footnotes are editable in place. Focusing a syntax unit reveals its source markers and the floating format bar.
- **Spreadsheet-like tables.** Edit cells, open row/column menus, change alignment, and drag rows/columns to reorder with a drop-position line.
- **Outline for long notes.** A compact right-edge heading rail shows hierarchy and the current section, with hover preview and click-to-jump.
- **Safe autosave.** An authenticated Host write route, version tokens, conflict prompts and BOM/CRLF preservation.
- **Native DSH visuals.** Theme-token colors, surfaces and elevation; works in light and dark themes.

## Screenshots

<p align="center">
  <a href="docs/assets/editor-overview.png"><img src="docs/assets/editor-overview.png" width="49%" alt="Editor overview"></a>
  <a href="docs/assets/format-source.png"><img src="docs/assets/format-source.png" width="49%" alt="Focused source and format bar"></a>
</p>
<p align="center">
  <a href="docs/assets/table-drag.png"><img src="docs/assets/table-drag.png" width="49%" alt="Drag table columns"></a>
  <a href="docs/assets/outline.png"><img src="docs/assets/outline.png" width="49%" alt="Heading outline"></a>
</p>

Click a screenshot to open the full-size view.

## Requirements

- DeepSeek Harness Web/Desktop `0.3.0-rc.1` (declared in `engines.dsh`).
- A workspace containing Markdown files.
- Node.js 20+ and pnpm 9+ only when building from source.

## Installation

### From a clone (recommended)

```bash
git clone https://github.com/Fuuuuuji/dsh-plugin-markdown-editor.git
cd dsh-plugin-markdown-editor
```

Then either:

1. Open **DSH → Plugins → Add plugin** and select the cloned directory; or
2. Install the bundle through the DSH tool:

```text
plugin_manager install_bundle({ target: "/absolute/path/to/dsh-plugin-markdown-editor" })
```

Enable **Markdown 编辑器** in the plugin list and reopen any `.md` file. Built client artifacts are committed, so installing does not require a build.

### Build from source

```bash
pnpm install
pnpm run build
```

### Uninstall

Disable or remove the bundle in **Plugins**. The native Markdown viewer returns when the plugin is disabled.

## Usage

1. Open a Markdown file in the right-side preview.
2. Edit directly in the typeset view; changes autosave.
3. Select text or place the cursor inside a syntax unit to reveal its source and the format bar.
4. Hover the right-edge heading rail for the outline; click a tick to jump.
5. Use the **Code** option in the viewer menu for raw Markdown.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `⌘B` / `Ctrl+B` | Bold |
| `⌘I` / `Ctrl+I` | Italic |
| `⌘E` / `Ctrl+E` | Inline code |
| `⌘K` / `Ctrl+K` | Link |
| `⌘⇧X` | Strikethrough |
| `⌘1`–`⌘4` | Heading 1–4 |
| `⌘S` | Save now |
| `Tab` / `Shift+Tab` | Indent / outdent list item |

## Architecture

| Layer | Responsibility |
|---|---|
| `src/main.js` → `client.js` | Renderer registration, lazy editor shell, shortcut takeover, table context-menu bridge, viewer-menu cleanup. |
| `src/editor.js` → `client.editor.js` | CodeMirror surface, read/draft/autosave/conflict state machine, floating overlays, table model and drag, outline rail. |
| `src/decorations.js` | Single-pass live preview: inline ViewPlugin + block StateField, source reveal, lists, footnotes, widgets. |
| `src/extras.js` | `markdownExtras` registry for math, Mermaid, tables and frontmatter; overridable by other plugins. |
| `src/katex-chunk.js` / `src/mermaid-chunk.js` | On-demand KaTeX and Mermaid chunks. |
| `index.js` | Host: one authenticated save route with version tokens, workspace boundary and atomic writes. |

Core models: `parseBlockPrefix` (headings/lists/quotes), `inlineSpansAt`/`literalSpansAt` (inline syntax), `toggleWrappedText` (format toggles), `mutateTable`/`moveTableRow`/`moveTableColumn`, and `collectHeadings`.

## Project structure

```text
src/            client entry, editor, decorations, runtime, extras, lazy chunks
test/           offline smoke test and visual harness
docs/           INTRO, STYLE, DETAIL and screenshots
locale/         zh/en plugin metadata
index.js        Host half (save route)
client*.js      built browser artifacts
cordis.patch.yml
```

## Development

```bash
pnpm install
pnpm run build    # rebuild client.js and chunks
pnpm test         # offline smoke suite
node test/visual/build.mjs   # optional visual harness
```

The test suite covers registration, chunk loading, encoding round-trips, live-preview decorations, table operations, formatting, outline collection and the Host save route. The visual harness can be served or opened with a headless Chrome for layout checks.

## Compatibility

| DSH | Status |
|---|---|
| `0.3.0-rc.1` | Tested |
| Other versions | `engines.dsh` may refuse installation; verify before reporting issues |

## Roadmap

- Optional full outline panel and keyboard navigation.
- More table operations (sort, transpose).
- Additional locale files.
- Export to PDF/HTML (community contributions welcome).

## Contributing

Bug reports, feature requests and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first. For security issues use [SECURITY.md](SECURITY.md), not a public issue.

## License

[MIT](LICENSE) © DSH Markdown Editor contributors.

## Acknowledgements

Built on [CodeMirror 6](https://codemirror.net/), [KaTeX](https://katex.org/) and [Mermaid](https://mermaid.js.org/). DeepSeek Harness and its UI are products of DeepSeek.
