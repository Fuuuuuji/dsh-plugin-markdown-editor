# DSH Markdown Editor

Edit Markdown directly in DSH's right-side preview. No external editor, no split view.

<p align="center">
  <a href="https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4"><img src="assets/demo.gif" width="100%" alt="DSH Markdown Editor demo"></a>
</p>

## Features

- **WYSIWYG editing** — headings, lists, tasks, quotes, inline formats, links, math and footnotes in place.
- **Default document title** — shows the file name or frontmatter `title` above the body, leaving Markdown H1 for sections.
- **Floating format bar** — selection reveals Markdown source and matching controls.
- **Quote to conversation** — send selected document or table text into the composer as a native quote.
- **Editable tables** — cells, alignment, row and column dragging.
- **Heading outline** — compact right-edge rail with hover preview and click-to-jump.
- **Files and attachments** — paste or drop files with ordered `<document>_<n>` names and native file cards that open with DSH.
- **Path organization** — move local assets into `assets/`, renumber, rewrite links and clean unused files.
- **Safe saving** — autosave, conflict prompts, BOM/CRLF preservation and rename-safe saves.

## Use

Open a `.md` file and edit directly. Use **路径整理**, and switch to **代码** for raw Markdown. New attachments are added by paste or drop.

Shortcuts: `⌘B` bold, `⌘I` italic, `⌘E` inline code, `⌘K` link, `⌘S` save.

## Install

```bash
git clone https://github.com/Fuuuuuji/dsh-plugin-markdown-editor.git
```

Add the directory in **DSH → Plugins → Add plugin** and enable **Markdown 编辑器**.

[GitHub](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor) · [Video](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4) · [Style](STYLE.md) · [Technical details](DETAIL.md)
