# DSH Markdown Editor

English | [简体中文](README.zh-CN.md)

**A native WYSIWYG Markdown editor for DeepSeek Harness.** Open a `.md` file in the right-side preview and edit it directly — formatting, tables, outline and autosave included.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Fuuuuuji/dsh-plugin-markdown-editor?color=5B5BD6)](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/releases)
![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.1-5B5BD6)
![CodeMirror 6](https://img.shields.io/badge/CodeMirror-6-1F2937)

## Contents

- [Demo](#demo)
- [Features](#features)
- [Screenshots](#screenshots)
- [Requirements](#requirements)
- [Installation](#installation)
- [Usage](#usage)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Architecture](#architecture)
- [Development](#development)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Demo

<p align="center">
  <a href="docs/assets/demo.mp4"><img src="docs/assets/demo.gif" width="80%" alt="Demo: editing, formatting, heading outline and table drag"></a>
</p>

▶ [Watch the MP4 demo](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4) · [Open the example document](examples/demo.md)

## Features

- **WYSIWYG editing.** Headings, lists, tasks, quotes, bold, italic, underline, strikethrough, inline code, highlight, links, math and footnotes edit directly in the typeset view.
- **Floating format bar.** Select text or place the cursor inside a format, heading or link: its source markers appear and the matching toolbar actions are active.
- **Quote to conversation.** Select text in the document or in a table cell and use the quote action in the floating toolbar to insert it into the session composer as a native quote.
- **Editable tables.** Edit cells, open row/column menus, change alignment, and drag rows or columns to reorder. A colored grid line marks the drop position.
- **Path organization.** Use **路径整理** in the editor header to move the document's local images and attachments (SVG, ZIP, PDF, DOCX, etc.) into the sibling `assets/` directory, rename them `<document>_<n>` in appearance order, and rewrite their links. Files and directories in `assets/` that no Markdown note in the same directory references are removed first; remote links are left untouched, and outside-workspace files ask for permission.
- **Insert files.** Use **插入文件** or paste/drop an image or attachment; it is saved as `<document>_<n>.<ext>` under `assets/`. Non-previewable files render as native file cards, and clicking one uses the DSH desktop opener (with a browser fallback). SVG clipboard markup is preserved when the clipboard provides it.
- **Heading outline.** A compact rail on the right shows the heading hierarchy and the current section; hover reveals a preview and clicking jumps to the heading.
- **Autosave with conflict protection.** Changes save automatically through an authenticated Host route with version tokens. External edits produce a conflict prompt; BOM and CRLF are preserved.
- **Rename-safe saves.** If a note is renamed outside DSH, the editor follows a unique renamed sibling; otherwise it preserves the buffer and lets you save it as a copy.
- **Unified link editing.** Images and file cards share one editor that shows the current file name, label and Markdown destination, whether the file was just pasted, already in the note or produced by path organization. The same panel can remove the link without deleting the asset file.
- **Native DSH visuals.** The editor uses DSH theme tokens for surfaces, borders, color and elevation, in light and dark themes.

## Screenshots

<p align="center">
  <a href="docs/assets/editor-overview.png"><img src="docs/assets/editor-overview.png" width="49%" alt="Editor overview with headings, lists and a table"></a>
  <a href="docs/assets/format-source.png"><img src="docs/assets/format-source.png" width="49%" alt="Focused bold text with source markers and the floating format bar"></a>
</p>
<p align="center">
  <a href="docs/assets/table-drag.png"><img src="docs/assets/table-drag.png" width="49%" alt="Dragging a table column with a drop-position line"></a>
  <a href="docs/assets/outline.png"><img src="docs/assets/outline.png" width="49%" alt="Compact heading outline with hover preview"></a>
</p>


### File cards

Local non-image links render as native file cards; their contents are not loaded into the editor:

<p align="center">
  <img src="docs/assets/file-card.png" width="49%" alt="A ZIP attachment rendered as a native DSH file card">
  <img src="docs/assets/file-link-editor.png" width="49%" alt="File link editor showing file name, label and Markdown destination">
</p>

Click any screenshot for the full-size image.

## Requirements

- DeepSeek Harness Web or Desktop `0.3.0-rc.1`.
- A workspace with Markdown files.
- Node.js 20+ and pnpm 9+ only when building from source.

## Installation

### From source

```bash
git clone https://github.com/Fuuuuuji/dsh-plugin-markdown-editor.git
```

Then add the cloned directory in **DSH → Plugins → Add plugin**, or install it through the DSH plugin tool:

```text
plugin_manager install_bundle({ target: "/absolute/path/to/dsh-plugin-markdown-editor" })
```

Enable **Markdown 编辑器** and reopen any `.md` file. Built browser artifacts are included; installation does not need a build step.

### Build from source

```bash
pnpm install
pnpm run build
```

## Usage

1. Open a Markdown file in the right-side preview.
2. Edit directly in the typeset view; changes autosave.
3. Select text or place the cursor inside a syntax unit to show its source and the format bar.
4. Hover the right-edge heading rail for the outline; click a tick to jump.
5. Choose **Code** in the viewer menu for raw Markdown.
6. Use **插入文件** to add a new image or attachment, or **路径整理** to move existing local files into `assets/` with ordered names.

## Keyboard shortcuts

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
| `src/extras.js` | `markdownExtras` registry for math, Mermaid, tables and frontmatter. |
| `src/katex-chunk.js` / `src/mermaid-chunk.js` | On-demand KaTeX and Mermaid chunks. |
| `index.js` | Host: authenticated save and image-asset routes with version tokens, workspace boundary and atomic writes. |

## Development

```bash
pnpm install
pnpm run build
pnpm test
node test/visual/build.mjs   # optional visual harness
```

The smoke suite covers registration, chunk loading, encoding round-trips, live-preview decorations, table operations, formatting, outline collection, image path organization and the Host save/asset routes.

## Documentation

- [Chinese introduction](docs/INTRO.md)
- [Visual and component style](docs/STYLE.md)
- [Technical details](docs/DETAIL.md)
- [Changelog](CHANGELOG.md)

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues through [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © DSH Markdown Editor contributors.

Built on [CodeMirror 6](https://codemirror.net/), [KaTeX](https://katex.org/) and [Mermaid](https://mermaid.js.org/).
