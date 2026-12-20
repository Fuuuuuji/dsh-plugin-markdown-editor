# DSH Markdown 编辑器

在 DSH 右侧预览中直接编辑 Markdown：不打开外部编辑器，不分屏。

<p align="center">
  <a href="https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4"><img src="assets/demo.gif" width="100%" alt="DSH Markdown 编辑器功能演示"></a>
</p>

## 功能

- **所见即所得**：标题、列表、任务、引用、行内格式、链接、公式、脚注直接在排版视图编辑。
- **默认标题栏**：正文上方显示文件名或 frontmatter `title`，Markdown 一级标题留给正文章节。
- **浮动格式条**：选中文字显示 Markdown 源码和对应格式按钮。
- **引用到对话**：正文或表格中选中的文字可作为原生引用插入当前会话输入框。
- **表格编辑**：单元格编辑、对齐调整、行列拖动重排。
- **标题目录**：右侧紧凑目录，当前章节高亮，悬停预览，点击跳转。
- **文件与附件**：粘贴或拖入附件；按 `<文档名>_<序号>` 命名，以原生文件卡显示和打开。
- **路径整理**：本地附件移入 `assets/`，按顺序重命名、重写链接并清理未使用文件。
- **安全保存**：自动保存、版本冲突提示、保留 BOM/CRLF，文件重命名后仍可保存。

## 使用

打开 `.md` 文件即可编辑；顶部 **路径整理**，查看器菜单切到 **代码** 查看源码。

快捷键：`⌘B` 加粗、`⌘I` 斜体、`⌘E` 行内代码、`⌘K` 链接、`⌘S` 保存。

## 安装

```bash
git clone https://github.com/Fuuuuuji/dsh-plugin-markdown-editor.git
```

在 **DSH → 插件 → 添加插件** 中选择目录，启用 **Markdown 编辑器**。

[GitHub](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor) · [视频](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4) · [视觉规范](STYLE.md) · [技术细节](DETAIL.md)
