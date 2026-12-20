# DSH Markdown 编辑器

[English](README.md) | 简体中文

在 DeepSeek Harness 右侧预览中直接编辑 Markdown。不打开外部编辑器，也不需要分屏预览。

<p align="center">
  <a href="docs/assets/demo.mp4"><img src="docs/assets/demo.gif" width="82%" alt="编辑、格式、表格、目录和文件卡演示"></a>
</p>

▶ [观看演示视频](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4) · [示例文档](examples/demo.md)

## 功能

- **所见即所得**：标题、列表、任务、引用、行内格式、链接、公式和脚注直接在排版视图中编辑。
- **默认文档标题**：正文上方默认显示文件名（或 frontmatter 的 `title`），Markdown 的一级标题可以留给正文章节。
- **浮动格式条**：选中文字即显示对应 Markdown 源码和格式按钮。
- **引用到对话**：正文或表格选中的文字可作为原生引用插入当前会话输入框。
- **表格编辑**：单元格编辑、对齐调整、行列拖动重排。
- **标题目录**：右侧紧凑目录，当前章节高亮，悬停预览，点击跳转。
- **文件与附件**：粘贴或拖入文件，按 `<文档名>_<序号>` 命名，以原生文件卡显示和打开。
- **路径整理**：本地附件移入 `assets/`，按文档顺序重命名，重写链接并清理未使用文件。
- **安全自动保存**：内容哈希修正版本漂移、同文件保存串行化、冲突提示、保留 BOM/CRLF，文件被重命名后仍能安全保存。

## 安装

```bash
git clone https://github.com/Fuuuuuji/dsh-plugin-markdown-editor.git
```

在 **DSH → 插件 → 添加插件** 中选择该目录，启用 **Markdown 编辑器**，然后打开任意 `.md` 文件。仓库已包含构建产物，无需额外构建。

## 使用

在右侧预览中打开 Markdown 文件即可直接编辑。新附件通过粘贴或拖入添加，**路径整理** 用于整理已有本地文件；查看器菜单切到 **代码** 可看原始 Markdown。

| 快捷键 | 功能 |
|---|---|
| `⌘B` / `Ctrl+B` | 加粗 |
| `⌘I` / `Ctrl+I` | 斜体 |
| `⌘E` / `Ctrl+E` | 行内代码 |
| `⌘K` / `Ctrl+K` | 链接 |
| `⌘⇧X` | 删除线 |
| `⌘1`–`⌘4` | 一级至四级标题 |
| `⌘S` | 立即保存 |
| `Tab` / `Shift+Tab` | 列表缩进 / 反缩进 |

## 文档

- [English introduction](docs/INTRO.en.md)
- [视觉与组件规范](docs/STYLE.md)
- [技术细节](docs/DETAIL.md)
- [更新日志](CHANGELOG.md)

## 开发

```bash
pnpm install
pnpm run build
pnpm test
```

## 许可

[MIT](LICENSE) © DSH Markdown Editor contributors。
