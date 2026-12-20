# DSH Markdown Editor

English | [简体中文](README.zh-CN.md)

Edit Markdown directly in DeepSeek Harness's right-side preview. No external editor, no split preview.

<p align="center">
  <a href="docs/assets/demo.mp4"><img src="docs/assets/demo.gif" width="82%" alt="Editing, formatting, tables, outline and file cards"></a>
</p>

▶ [Watch the demo](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4) · [Example document](examples/demo.md)

## Features

- **WYSIWYG editing** — headings, lists, tasks, quotes, inline formats, links, math and footnotes edit in the typeset view.
- **Default document title** — a title bar above the body shows the file name (or frontmatter `title`), leaving Markdown H1 for body sections.
- **Floating format bar** — selecting text reveals its Markdown source and the matching controls.
- **Quote to conversation** — send selected document or table text into the session composer as a native quote.
- **Editable tables** — edit cells, change alignment, and drag rows or columns to reorder.
- **Heading outline** — a compact right-edge rail with hover preview and click-to-jump.
- **Files and attachments** — paste or drop files, keep ordered `<document>_<n>` names, and open them as native file cards.
- **Path organization** — move used local assets into `assets/`, renumber them in document order, rewrite links and clean unused files.
- **Safe autosave** — content-aware version checks, serialized writes, conflict prompts, BOM/CRLF preservation and rename-safe saves.

## Install

```bash
git clone https://github.com/Fuuuuuji/dsh-plugin-markdown-editor.git
```

Add the directory in **DSH → Plugins → Add plugin**, enable **Markdown 编辑器**, then open any `.md` file. Built artifacts are included.

## Usage

Open a Markdown file in the right-side preview and edit directly. Paste or drop new attachments, use **路径整理** for existing local files, and switch the viewer menu to **代码** for raw Markdown.

| Shortcut | Action |
|---|---|
| `⌘B` / `Ctrl+B` | Bold |
| `⌘I` / `Ctrl+I` | Italic |
| `⌘E` / `Ctrl+E` | Inline code |
| `⌘K` / `Ctrl+K` | Link |
| `⌘⇧X` | Strikethrough |
| `⌘1`–`⌘4` | Heading 1–4 |
| `⌘S` | Save now |
| `Tab` / `Shift+Tab` | Indent / outdent list |

## Docs

- [中文功能说明](docs/INTRO.md)
- [Visual style](docs/STYLE.md)
- [Technical details](docs/DETAIL.md)
- [Changelog](CHANGELOG.md)

## Development

```bash
pnpm install
pnpm run build
pnpm test
```

## License

[MIT](LICENSE) © DSH Markdown Editor contributors.
