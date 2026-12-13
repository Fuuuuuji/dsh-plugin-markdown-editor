# DSH Markdown Editor

> A native WYSIWYG Markdown editor built for DeepSeek Harness.  
> Edit beside the conversation — no external editor like Typora required.

The DSH Markdown Editor turns the right-side Markdown preview into an editable WYSIWYG editor. Open a `.md` file to edit, format, work with tables and navigate long notes; changes save automatically.

## Highlights

- **Read and write in one view** — the viewer menu keeps only this editor and Code.
- **Native editing feel** — CodeMirror 6 drives selection, undo, IME and shortcuts.
- **Formatting without interruption** — headings, lists, tasks, quotes, bold, italic, underline, strikethrough, inline code, highlight, links, math and footnotes are edited in place; focus reveals the source markers and the floating format bar.
- **Quote to conversation** — select text in the document or a table cell and use the quote action in the floating toolbar to insert it into the session composer as a native quote.
- **Spreadsheet-like tables** — edit cells, use row/column menus, alignment, drag rows/columns to reorder, with a drop-position line.
- **Insert files** — use **插入文件** or paste/drop; images and attachments are saved as `assets/<document>_<n>.<ext>`, with native file cards that open through DSH's desktop opener.
- **Path organization** — use **路径整理** in the editor header to move local images and attachments into the sibling `assets/` directory, rename them `<document>_<n>` in appearance order and rewrite their links; unreferenced files in assets are removed, non-previewable files render as native file cards and outside-workspace files ask for permission.
- **Unified link editing** — images and file cards share one editor showing the file name, label and Markdown destination.
- **Outline for long notes** — a compact right-edge heading rail with hierarchy, current-section highlight, hover preview and click-to-jump.
- **Safe writes** — authenticated Host route, version tokens and autosave; conflicts are surfaced instead of overwritten, BOM/CRLF preserved.
- **Native visuals** — DSH theme tokens for color, radius, elevation and surfaces; light and dark themes supported.

## Advantages

- Edit, format, navigate tables and long notes beside the conversation;
- Ready after installation; no external editor required;
- Math, Mermaid and code highlighting load on demand;
- Disabling the plugin restores the native DSH preview.

## Demo video

[▶ Watch the demo (MP4)](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4) · [Open the example document](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/examples/demo.md)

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
