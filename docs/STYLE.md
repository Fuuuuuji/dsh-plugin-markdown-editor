# 视觉与组件规范

编辑器遵循 DSH 设计语言：原生主题 token、轻量浮层、克制的层级与一致的交互反馈。以下为样式文档，截图见 [assets](assets)。

## 主题与色彩

| Token | 用途 |
|---|---|
| `--dsw-alias-bg-base` | 编辑器/输入底色 |
| `--dsw-alias-bg-layer-1` / `layer-2` | 表头、代码块、悬停底色 |
| `--dsw-alias-bg-overlay` | 浮动面板、菜单、输入框 |
| `--dsw-alias-border-l1` / `l2` | 分隔线、面板/输入框边框 |
| `--dsw-alias-label-primary` / `secondary` | 正文、次要说明 |
| `--dsw-alias-brand-primary` | 当前章节、激活格式、拖动落点 |
| `--dsw-alias-state-warn/error/success-primary` | 冲突/失败/保存状态 |

亮暗色不写独立配色，全部走 token。

## 文档标题

- 正文上方默认显示文件名（`title` frontmatter 可覆盖），字号 28px / 行高 1.34 / 字重 700，与正文列对齐。
- 标题栏不参与 Markdown 大纲；正文可自由使用 H1。

## 字体与节奏

- UI 字体：系统无衬线（SF Pro / PingFang SC）。
- 等宽：`ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`，用于源码标记、代码、单元格源码。
- 正文：15px / 1.92，阅读列 960px。
- 标题字号：H1 1.88em、H2 1.56em、H3 1.3em、H4 1.15em、H5 1.05em、H6 0.96em。
- 标题节奏：标题使用更紧的 `line-height`（1.34–1.62）与 `padding-top/bottom` 形成层级留白，**不使用垂直 margin**，保证 CodeMirror 高度图与光标落点稳定。
- 表格/图片/文件卡：去掉源码中的空行视觉高度，用块级 `padding` 预留渲染间距；单元格 8px 内边距、1.62 行高。
- 源码标记 `.mde-source`：等宽、次要色、0.9em。

## 表面与控件

- 共用表面 `.mde-surface`：`bg-overlay` + `border-l2` + 8px 圆角 + 统一阴影。
- 浮动面板 `.mde-popover` / `.mde-field` / `.mde-popover-actions`：用于单元格编辑、脚注、图片编辑；输入框聚焦时边框用品牌色。
- 格式按钮：26px 方形、6px 圆角；激活态品牌色 + 13% 品牌底。
- 浮层层级：tooltip 90 / popover 95 / 格式条 96 / 图片预览 100。

## 状态

- **聚焦源码**：光标位于格式/标题/引用单元内时显示该单元源码标记（`.mde-source`），移出即收起；表格单元格本身即源码编辑。
- **当前章节**：右侧目录当前横线加长、使用 `label-primary`；悬停加长并显示预览卡。
- **拖动**：源行/列蓝色描边 + 浅蓝底 + 蓝色胶囊手柄；目标位置显示 3px 品牌色表格线；目标行/列浅蓝底。
- **悬停**：当前行列使用与表头一致的浅灰底，当前单元格使用浅黄底 + 1px 描边；表头行沿用最早的浅灰底色，正文首列不着色。
- **冲突/保存**：状态栏使用 warn/error/success token；冲突操作以原生按钮组呈现。

## 源码显示原则

- 只有“语法单元”级源码显示，不做整篇源码闪烁；
- 列表标记、任务复选框保持渲染（避免破坏缩进与光标坐标）；
- 表格、公式、图片等块的源码在点击进入后显示，离开恢复渲染。

## 截图

| ![编辑器总览](assets/editor-overview.png) | ![聚焦源码与格式条](assets/format-source.png) |
| :---: | :---: |
| ![表格拖动](assets/table-drag.png) | ![标题目录](assets/outline.png) |

点击截图可查看大图。
