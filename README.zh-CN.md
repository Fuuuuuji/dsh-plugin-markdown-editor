# DSH Markdown 编辑器

[English](README.md) | 简体中文

**专为 DeepSeek Harness 设计的 Markdown 原生编辑器。** 打开右侧的 `.md` 文件即可直接编辑：排版、表格、目录、自动保存都在同一个视图完成。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Fuuuuuji/dsh-plugin-markdown-editor?color=5B5BD6)](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/releases)
![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.1-5B5BD6)
![CodeMirror 6](https://img.shields.io/badge/CodeMirror-6-1F2937)

## 目录

- [演示](#演示)
- [特点](#特点)
- [截图](#截图)
- [环境要求](#环境要求)
- [安装](#安装)
- [使用](#使用)
- [快捷键](#快捷键)
- [架构](#架构)
- [开发](#开发)
- [文档](#文档)
- [贡献](#贡献)
- [许可](#许可)

## 演示

<p align="center">
  <a href="docs/assets/demo.mp4"><img src="docs/assets/demo.gif" width="80%" alt="演示：编辑、排版、标题目录和表格拖动"></a>
</p>

▶ [播放 MP4 视频](https://github.com/Fuuuuuji/dsh-plugin-markdown-editor/blob/main/docs/assets/demo.mp4) · [打开示例文档](examples/demo.md)

## 特点

- **所见即所得编辑。** 标题、列表、任务、引用、加粗、斜体、下划线、删除线、行内代码、高亮、链接、公式、脚注都在排版视图中直接编辑。
- **浮动格式条。** 选中文字或把光标放进格式、标题、链接内部：显示源码标记，同时高亮对应的格式按钮。
- **引用到对话。** 在正文或表格单元格中选中文字后，点击浮动格式条中的引用按钮，会作为原生引用插入当前会话输入框。
- **表格编辑。** 编辑单元格、行列菜单、对齐方式，拖动行/列重排；目标位置用品牌色表格线标出。
- **路径整理。** 点击顶部「路径整理」，把文档中已有的本地图片和附件（SVG、ZIP、PDF、DOCX 等）移动同目录 `assets/`，按出现顺序命名为 `<文档名>_<序号>`，并重写链接；同目录 Markdown 都没引用的旧文件和目录会先清理，远程链接保持不变，不预览的文件显示为原生文件块。文件在工作区外时会先请求授权。
- **插入文件。** 点击顶部「插入文件」，或直接粘贴/拖入图片、附件，会按顺序保存为 `assets/<文档名>_<序号>.<扩展名>`；不预览的文件显示为原生文件块，点击使用 DSH 原生打开逻辑；剪贴板提供 SVG 源码时保留 SVG。
- **标题目录。** 右侧紧凑目录显示层级和当前章节，悬停预览，点击跳转。
- **自动保存与冲突保护。** 通过认证 Host 路由自动保存；外部修改会提示冲突，BOM/CRLF 原样保留。
- **重命名安全保存。** 文件在 DSH 外被重命名时，编辑器会跟随唯一匹配的新文件；无法匹配时保留当前内容，并提供重试和另存副本。
- **统一链接编辑。** 图片和文件块共用同一个编辑面板，显示当前文件名、显示文字和 Markdown 链接，新粘贴、已有和路径整理后的文件保持一致；面板可直接删除文档中的链接，不删除 assets 里的文件。
- **原生视觉。** 使用 DSH 主题 token，自动适配亮色和暗色。

## 截图

<p align="center">
  <a href="docs/assets/editor-overview.png"><img src="docs/assets/editor-overview.png" width="49%" alt="编辑器总览：标题、列表和表格"></a>
  <a href="docs/assets/format-source.png"><img src="docs/assets/format-source.png" width="49%" alt="聚焦加粗文字时显示源码和浮动格式条"></a>
</p>
<p align="center">
  <a href="docs/assets/table-drag.png"><img src="docs/assets/table-drag.png" width="49%" alt="拖动表格列并显示落点线"></a>
  <a href="docs/assets/outline.png"><img src="docs/assets/outline.png" width="49%" alt="右侧标题目录与悬停预览"></a>
</p>


### 文件块

本地非图片链接显示为原生文件块，不加载文件内容：

<p align="center">
  <img src="docs/assets/file-card.png" width="49%" alt="ZIP 附件显示为 DSH 原生文件块">
  <img src="docs/assets/file-link-editor.png" width="49%" alt="文件链接编辑面板显示文件名、显示文字和 Markdown 链接">
</p>

点击截图可查看大图。

## 环境要求

- DeepSeek Harness Web 或 Desktop `0.3.0-rc.1`。
- 一个包含 Markdown 文件的工作区。
- 仅从源码构建时需要 Node.js 20+ 和 pnpm 9+。

## 安装

### 从源码安装

```bash
git clone https://github.com/Fuuuuuji/dsh-plugin-markdown-editor.git
```

然后在 **DSH → 插件 → 添加插件** 中选择克隆目录，或通过 DSH 插件工具安装：

```text
plugin_manager install_bundle({ target: "/absolute/path/to/dsh-plugin-markdown-editor" })
```

启用 **Markdown 编辑器**，重新打开任意 `.md` 文件。仓库已包含浏览器构建产物，安装无需构建。

### 从源码构建

```bash
pnpm install
pnpm run build
```

## 使用

1. 在右侧预览中打开 Markdown 文件；
2. 直接在排版视图中编辑，修改会自动保存；
3. 选中文字或把光标放进语法单元，显示源码和格式条；
4. 悬停右侧标题横线查看目录，点击跳转；
5. 需要源码时在显示模式中选择「代码」。
6. 点击顶部「插入文件」添加新图片/附件，或点击「路径整理」整理已有文件。

## 快捷键

| 快捷键 | 操作 |
|---|---|
| `⌘B` / `Ctrl+B` | 加粗 |
| `⌘I` / `Ctrl+I` | 斜体 |
| `⌘E` / `Ctrl+E` | 行内代码 |
| `⌘K` / `Ctrl+K` | 链接 |
| `⌘⇧X` | 删除线 |
| `⌘1`–`⌘4` | 标题 1–4 |
| `⌘S` | 立即保存 |
| `Tab` / `Shift+Tab` | 列表缩进 / 取消缩进 |

## 架构

| 层 | 职责 |
|---|---|
| `src/main.js` → `client.js` | 渲染器注册、懒加载壳、快捷键接管、表格右键菜单桥、显示模式清理。 |
| `src/editor.js` → `client.editor.js` | CodeMirror surface、保存/草稿/冲突状态机、浮动编辑层、表格拖动、标题目录。 |
| `src/decorations.js` | 单次扫描实时预览：inline ViewPlugin + block StateField、源码显示、列表、脚注、widget。 |
| `src/extras.js` | 公式、Mermaid、表格、frontmatter 的 `markdownExtras` 注册表。 |
| `src/katex-chunk.js` / `src/mermaid-chunk.js` | 按需加载的 KaTeX 和 Mermaid chunk。 |
| `index.js` | Host：认证文本/图片写路由、版本令牌、workspace 边界和原子写。 |

## 开发

```bash
pnpm install
pnpm run build
pnpm test
node test/visual/build.mjs   # 可选视觉测试页
```

离线测试覆盖注册、chunk 加载、编码往返、实时预览装饰、表格操作、格式化、目录收集、图片路径整理和 Host 文本/图片写路由。

## 文档

- [中文介绍](docs/INTRO.md)
- [视觉与组件规范](docs/STYLE.md)
- [技术细节](docs/DETAIL.md)
- [更新日志](CHANGELOG.md)

## 贡献

欢迎提交 Issue 和 Pull Request。请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可

[MIT](LICENSE) © DSH Markdown Editor contributors.

基于 [CodeMirror 6](https://codemirror.net/)、[KaTeX](https://katex.org/) 和 [Mermaid](https://mermaid.js.org/) 构建。
