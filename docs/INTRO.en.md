# DSH Markdown Editor

> A native WYSIWYG Markdown editor built for DeepSeek Harness.  
> Edit beside the conversation — no external editor like Typora required.

Open any `.md` file and edit it in its typeset form: write, format and edit tables in place, with autosave. Switch to the Code view whenever you want the source. Markdown remains the single source of truth.

## Highlights

- **Read and write in one view** — the viewer menu keeps only this editor and Code.
- **Native editing feel** — CodeMirror 6 drives selection, undo, IME and shortcuts.
- **Formatting without interruption** — headings, lists, tasks, quotes, bold, italic, underline, strikethrough, inline code, highlight, links, math and footnotes are edited in place; focus reveals the source markers and the floating format bar.
- **Spreadsheet-like tables** — edit cells, use row/column menus, alignment, drag rows/columns to reorder, with a drop-position line.
- **Outline for long notes** — a compact right-edge heading rail with hierarchy, current-section highlight, hover preview and click-to-jump.
- **Safe writes** — authenticated Host route, version tokens and autosave; conflicts are surfaced instead of overwritten, BOM/CRLF preserved.
- **Native visuals** — DSH theme tokens for color, radius, elevation and surfaces; light and dark themes supported.

## Why it fits

- No context switch to Typora/Obsidian while chatting;
- Markdown stays portable and editable;
- Light main bundle; math, Mermaid and code highlighting load on demand;
- Install and enable; disabling restores the native DSH preview.

## Screens

| ![Editor overview](assets/editor-overview.png) | ![Focused source and format bar](assets/format-source.png) |
| :---: | :---: |
| ![Dragging a table column](assets/table-drag.png) | ![Heading outline](assets/outline.png) |

Click any screenshot to open the full-size view.

- **Focused source and format bar**: focus a format or heading to reveal its source and the linked toolbar;
- **Table row/column drag**: the source is outlined and a grid line marks the drop position;
- **Heading outline**: current section highlight, hover preview and click-to-jump.

## Quick start

1. Enable the plugin.
2. Open any `.md` file.
3. Edit in place; autosave is on.
4. Switch to Code view for raw source.

See [DETAIL.md](DETAIL.md) for implementation notes and [STYLE.md](STYLE.md) for the visual system.
