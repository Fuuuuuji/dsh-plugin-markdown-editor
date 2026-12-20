# Markdown 编辑器

专为 DeepSeek Harness 设计的 Markdown 原生编辑器，所见即所得。无需打开 Typora 等外部编辑器，一边聊天一边编辑，沉浸式丝滑体验。

把原生 Markdown 阅读器变成可直接编辑、所见即所得的笔记编辑器。

## 能力

- **统一读写**：打开 `.md` 即进入可编辑的排版视图；光标所在语法单元临时露出源码标记，失焦即恢复纯阅读外观（P1 起）。
- **自动保存**：空闲 1200 ms 落盘，失焦 / 切标签页 / `⌘S` 立即保存；同一文件的保存最小间隔受控，适配 iCloud。
- **版本协调**：保存同时携带版本令牌和内容哈希。版本令牌变化但内容未变时由 Host 自动 rebase；同文件写入串行化，重复内容按幂等成功处理；缓冲区与磁盘内容一致时自动同步版本，不再误报冲突。真正的外部编辑仍进入三选一冲突处理。
- **显示模式**：预览工具栏下拉只保留本编辑器和「代码」；插件停用后恢复产品自带的 Markdown/纯文本选项。
- **文档标题栏**：正文上方渲染文件名（优先 frontmatter `title`）作为默认标题，不写入正文；因此 Markdown H1 可用于正文一级章节。
- **原生标题栏**：不再绘制第二层标题栏；字数、路径整理和保存/载入状态通过 `sidebar.right.tab.document.action` 注入原生文档头部。外部载入、触碰同步、整理结果等状态都只更新标题栏状态，不在正文上方插入提示条；同时向原生预览回报已采用的磁盘版本，并隐藏 Markdown 渲染器下的原生“文件已更新/重新载入”横幅，避免重复提示和闪烁。未保存时点击状态即可保存。
- **图片选择**：范围选择包含图片时保持预览渲染，不做整段源码化；只有折叠光标进入图片语法内部才显示源码，插入后默认就是预览。
- **可扩展渲染**：LaTeX、Mermaid、表格、图片等按"渲染器注册表"实现，支持第三方覆盖与逐项开关（P2 起）。

## 版本状态（P1）

P1 起是统一读写编辑器：

- CodeMirror 6 承载源码，装饰层把源码渲染成排版（标题、粗体、斜体、行内代码、删除线、高亮、
  链接、图片、任务复选框、引用、代码围栏、表格、frontmatter）；
- 失焦时全部语法标记收起（纯阅读态），光标所在语法单元临时露出标记；
- 自动保存、版本令牌、iCloud 触碰不算冲突、真冲突三选项（载入外部 / 备份后覆盖 / 另存副本）、
  localStorage 草稿兜底。

快捷键刻意避开 DSH 应用占用的组合（Desktop 的原生快捷键在页面之前消费）：粗体 `⌘⇧B`、斜体 `⌘I`、行内代码 `⌘E`、删除线 `⌘⇧X`、链接 `⌘⇧K`、保存 `⌘S`；工具栏另有 B / I / 代码 / 链接按钮。

表格（P2.5/P2.6，已完成）：单元格内渲染粗体/斜体/行内代码/删除线/高亮/`<u>`/`<br>`/链接/图片/行内公式；
表格常驻渲染，点击单元格浮出**多行编辑器**（自动增高；Enter 换行、⌘Enter 提交、Tab 跳格、Esc 取消），
换行以 `<br>` 落盘并回填还原；**右键调用 DSH 原生 contextMenus**（主包注册 `md-table` target + bridge 路由到
对应 tab 的编辑器实例），支持上下/左右插入行列、对齐子菜单、清除本行、复制 Markdown/TSV、源码切换、删除行列
（表头/最后一列保护）；原右上角悬浮工具条已移除；TSV 粘贴扩展保留；全部编辑走 CodeMirror transaction。

表格行列把手（P2.7，已完成，Apple Numbers 风格）：悬停表格时左侧出现当前行把手 `⋯`、顶部出现当前列把手 `⋯`，
所在行/列以琥珀色高亮；点把手通过原生 contextMenus 弹出仅含行或列动作的菜单（在上面/下面添加行、删除 1 行；
在前面/后面添加列、删除 1 列），provider 用 target.axis 过滤；左下 `+` 末尾加行、右上 `+` 末尾加列，
点击走 CodeMirror transaction。顶部工具栏移除了格式按钮与换行开关（换行常开），单元格内选中文字复用同一套
选区浮动格式条（隐藏块类型，锚定鼠标/选区位置）。

表格拖动渲染同步（P2.37，已完成）：行/列重排通常保持表格源码总长度不变，`ExtraWidget` 的 key
（renderer + from + to）不变；此前 `eq` 只比较 key，CodeMirror 复用旧表格 DOM，导致 Markdown 已变但
界面看起来没动。现在 `eq` 同时比较 `request.code`，同长度重排也会替换 widget；单测直接断言
`moveTableColumn` 后渲染后的表头/单元格顺序。

拖动健壮性（P2.36，已完成）：拖动监听从手柄本身提升到 document（pointermove/up/cancel + mousemove/up），
pointer capture 只作为加速；兼容 PointerEvent 缺失或被吞掉的环境。手柄扩大到 24px 并提示“拖动调整顺序”，
避免小目标拖不中；点击仍打开菜单。

表格拖放指示线（P2.35，已完成）：拖动时根据指针在目标单元格前半/后半计算插入槽位，
用 `.mde-table-drop-line` 在目标列左/右边缘或目标行上/下边缘画 3px 品牌色表格线（带轻微外发光），
源行/列仍保留蓝色描边与胶囊手柄；释放时用 `finalIndexAfterMove` 把原槽位换算成移动后的最终下标，
再调用行/列重排，保证“指示线所在位置 = 松手后的落点”。

表格拖动（P2.34，已完成）：行/列手柄支持 Pointer 拖动（4px 阈值，避免与点击菜单冲突）；
拖动中源行/列加蓝色边框与浅色底、目标行列浅蓝提示、手柄变蓝色胶囊；释放调用
`moveTableRow`/`moveTableColumn` 通过 `mutateTable` 重写整块 Markdown，表头固定、列对齐随列移动。
手柄点击在拖动后 400ms 内被抑制，避免误开行列菜单；表头行不可拖动，拖到表头等价插入数据行顶部。

标题层级节奏（P2.38，已完成）：标题行使用可被 CodeMirror 高度图精确测量的 `line-height`
（H1 1.63、H2 1.6、H3 1.615、H4 1.637、H5 1.731、H6 1.822，对应约 44/36/31/28/27/26.25px 线框），
给不同层级标题前后自然留白；不改用垂直 margin/padding，保持光标点击与高度图稳定。浏览器验证
H1→H2→H2 连续标题的间距，以及点击标题行时光标落点正确。

右侧标题目录（P2.32，已完成）：按对话右侧 TurnNavigator 的样式改为紧凑固定 10px 间距的
标记列（frame 垂直居中、最多 420px 高、内部滚动、无滚动条），标记为 20×2 的右侧缩略横线：
默认 scaleX(.6)/`border-l4`，当前项 scaleX(1)/`label-primary`，悬停项 scaleX(.9) 并显示原生风格
预览卡（标题 + 级别，`bg-layer-1`、面板阴影、圆角），点击跳转。横线按标题层级递进：
H1 20px、H2 16px、H3 12px、H4 9px、H5/H6 7px，透明度同步递减；当前项使用各级更长一档的宽度，
层级在折叠态和激活态都保持可读。`collectHeadings` 仍作为唯一标题来源，
滚动时自动跟随当前标记，标题更多时只在栏内滚动，不散布到整个文档高度。

右侧标题目录（P2.31，已完成）：`collectHeadings` 扫描 ATX/setext 标题（跳过 frontmatter 与 fenced code，
标题文本剥掉行内标记）；`OutlineRail` 把标题按文档布局比例画成右缘缩略横线，当前章节用
`activeHeadingIndex`（滚动锚点）高亮；悬停展开标题面板，点击调用 `EditorView.scrollIntoView` 跳转。
面板/横线只使用 DSH 原生主题 token，样式与原生浮层一致；窄窗口自动隐藏。

CJK 标点边界（P2.29，已完成）：`stabilizeWrapRange` 按 CommonMark 左右 flanking 规则检查加粗/
斜体/删除线的落点；当选区以标点开头或结尾、紧邻文字会导致标记无法解析时，向相邻词扩展选区再包裹，
不再产出 `模型**（Model）**：` 这类原样显示 `**` 的 Markdown。正文与表格单元格共用该规则。

架构收敛（P2.28，已完成）：块级解析统一为 `parseBlockPrefix`（标题/列表/引用/前缀长度/正文），
块状态、标题切换、标题输入和列表续行全部复用；行内格式统一为 `literalSpansAt` + `inlineSpansAt`
（活动检测、Enter 闭合标记位置、表格单元格），切换统一为 `toggleWrappedText`。标题输入不再有
“起点/内容起点”两个方向分支：在已有标题前缀内输入 `#` 一律替换前缀为单个 `#`，继续输入自然升级，
因此一级/二级/任意级之间可双向转换；`withHeadingPrefix` 负责保留引用并处理列表转换。

格式交互（P2.27，已完成）：`activeInlineActions`/`activeCellActions` 统一检测光标处的格式，
正文与表格单元格共用 `toggleWrappedText`/`wrappedBreakAt`（再次点击取消、Enter 把闭合标记留在本行，列表/引用继续生成下一项前缀）；
浮动工具条按激活状态高亮，标题内显示当前级别，块类型菜单扩展为 1–4 级；标题行开头输入 `#`+空格
会替换原级别（`headingInputTransaction`）。表格单元格与正文格式行为保持一致。

光标定位（P2.25/P2.26，已完成）：block widget 的上下间距只能用 padding，垂直 margin 不进入
CodeMirror 的高度图，会让下方标题/正文的点击坐标整体偏移；表格与扩展块已改为 padding。异步内容
（公式/Mermaid/表格/图片）用 `ResizeObserver` + `view.requestMeasure()` 刷新高度图，`ImageWidget` 在
load/error 后重测；`handleGutterMouseDown` 捕获行左侧 padding 内的点击并固定到所点行行首；
标题/引用/加粗等标记在光标离开后收起；光标落在语法单元内时显示源码标记，并与浮动格式条联动。

图片交互（P2.7/P2.9/P2.14，已完成）：主文档渲染图片单击打开沉浸式全屏预览——暗色模糊背景、多级缩放
（40%–600%，滚轮与 ± 按钮，缩放锚点跟随鼠标停留位置）、放大后拖拽平移、底部工具栏百分比/适应窗口、左下缩略图 + 当前可见区域黄框
（点击缩略图定位）；Esc/关闭按钮退出。双击文档图片打开浮层编辑器修改替代文字与链接并写回源码；单击放大
有 320ms 防抖，第二次 click(detail≥2) 取消缩放；预览中也可通过「编辑链接」进入编辑。表格单元格内图片单击放大。

显示模式精简（P2.24，已完成）：主包在 `ctx.documentPreviews` 注入回调里注册自身渲染器后，通过注册表实例的
运行时 `registered` Map 临时移除 `@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown`（产品自带 Markdown），
保留 `.../code`；注册表无公开移除 API，因此用防御式访问（非 Map/publish 缺失则跳过）、订阅后续变更以隐藏迟到的注册，
插件 dispose 时把保存的原始 definition 重新 register 恢复；纯文本 renderer 不隐藏，避免影响其它文本文件。

脚注（P2.17，已完成）：GFM 解析器没有脚注节点，装饰器逐行识别 `[^label]` 引用与 `[^label]: ` 定义——
注意 GFM 会把 `[^1]文字[^2]` 整体解析成一个 Link（`Superscript` 节点），Link 分支会给它加 `.mde-link` 并隐藏 label，
导致脚注引用被遮住、需要点击（Link 变为 active）才显示；现在 Link 分支检测 `linkSource` 以 `[^label]` 开头且不含
`](` 时直接跳过装饰，交给脚注扫描处理。
引用始终渲染为 `<sup>` 上标 widget（不再因为光标在引用旁而显示原始 `[^n]`，保证刚插入的脚注立即可见）；
StrongEmphasis/Emphasis/Strikethrough/InlineCode 的标记采用聚焦源码规则：光标在单元内部时显示源码标记（`.mde-source`），离开后隐藏。
显示序号由 `displayNumbers` 按正文首次出现顺序计算（定义行除外，重复引用共享同一序号），定义行 `FootnoteDefWidget`
用同一映射显示编号，因此在前方插入新角标会让后续序号整体重排；`footnoteDisplayLabel` 在插入后计算新角标序号。`mouseenter` 通过 env `onFootnoteOpen` 让 React 层显示富文本悬浮气泡（`FootnoteTooltip`，
内容用 `renderInline` 渲染）；`click` 携带 `EditorView.scrollIntoView` 跳到定义行；`dblclick` 通过 `onFootnoteEdit`
打开 `FootnoteEditor` 浮层编辑定义内容，保存经 `commitFootnote` 原地改写 `[^label]:` 行（不存在则追加）。定义行
标记替换为可点击的 `FootnoteDefWidget`（`[n]`，绝对定位在左侧 padding），单击回到第一个引用，实现双向跳转；定义行隐藏标记并在左侧 padding 中用 `::before`
显示蓝色 `[label]`。`insertFootnote` 自动取最大编号+1、在光标插入引用、文末补定义，并返回元数据供 toolbar 立即
打开 FootnoteEditor。选区浮动条改为两行统一描边图标
（24px 图标栅格、26px 按钮）：第一行段落类型/引用/三种列表，第二行加粗/斜体/下划线/删除线/代码/公式/链接/高亮/脚注；
单元格版只显示第二行。`toggleQuote` 支持对选中行加/去 `> `。下划线继续用 `<u>`，阅读态由 HTMLTag 配对隐藏标签。

列表与任务（P2.12/P2.13，已完成）：ListMark 始终被替换成渲染 widget——无序列表按深度显示
`•/◦/▪`，有序列表从父 OrderedList 的起始编号连续计数；嵌套缩进按祖先 ListItem 数量 × 1.5em，标记槽 1.35em
（有序编号按 label 长度自适应，`white-space: nowrap` 防止两位数内部换行）；
待办项隐藏 `-` 用 0 宽占位，TaskMarker 继续由 TaskWidget 渲染复选框（0.95em，右 margin 0.4em），与符号列对齐；
列表标记改为行 `::before` 伪元素绘制：行设置 `padding-left = depth×1.5em + 槽宽`，
伪元素绝对定位在左侧 padding 内并读取 `--li-marker-left/--li-marker-width`，标记不占文本流，文本列宽与实际换行宽度一致，
因此不会多换一行；任务复选框在 `.mde-li-line` 内改为绝对定位对齐到同一标记列。Tab/Shift+Tab 通过 `indentListSelection`
对选中行整体 ±2 空格缩进（非列表返回 false，保留原生 Tab）。列表标记始终渲染（不揭开原始标记，避免
padding 消失导致整行重新换行）；松散列表中两个列表项之间的空行用 6px 高的 `ListGapWidget` 块装饰替换，视觉上折叠
为一小段间距。有序编号按深度循环：偶数层数字（1.）、奇数层字母（a.），深层再回到数字；只有顶层列表沿用源码起始编号，嵌套层一律从 1/a 独立计数（缩进后带过来的源码编号不会导致从 b. 开始）。选区浮动条新增
无序/有序/任务列表三个按钮（`toggleList` 对选中行整体前后缀转换，再次点击同类型取消），单元格浮动条通过
showBlockType=false 隐藏这些块级按钮。

阅读版式（P2.9/P2.10，已完成）：`.cm-content` 宽 `min(100%, 960px)` 且水平居中，左右 padding 44px（≤820px 窗口降为 22px）。
注意 CodeMirror base theme 把 `.cm-content` 设为 `flex-grow: 2` 的 flex 子项，单纯 width/margin 会被撑满；需要用
`flex-grow: 0 !important` + `margin-left/right: auto !important` 才真正居中，且不影响 CM 的 DOM 测量与光标定位；
表格单元格 `min-width: 88px; height: 34px`，新增行列尺寸稳定。

图片单击修复（P2.10）：文档图片 widget 的 `onImageOpen/onImageEdit` 之前只挂在 renderer context 上，
createLivePreview 的 env 顶层缺少这两个回调，导致正文图片单击无响应；现已补齐并增加 EditorBody 级端到端测试
（挂载真实 body → 点图片 → 出现 lightbox → 关闭）。图片 widget 记录源码 from/to，双击编辑时按位置
重新校验 Image 节点，失效则安全忽略。

选区浮动格式条（P2.6，已完成）：CM 选区非空且聚焦时在选区上方/下方浮出 React 工具条（普通文本/标题1-3、
B/I/U/S/代码/公式/链接/高亮）；mousedown 不抢选区；下划线用 `<u>…</u>`，主编辑器通过 decoration 隐藏标签并
加下划线（HTMLTag 节点配对），表格行内渲染白名单支持 `u`/`br`；隐藏/定位逻辑处理滚动、焦点、Esc。

P2 已完成：扩展语法通过可覆盖的 `ctx.markdownExtras` 注册表渲染——行内/块级公式（KaTeX，懒加载 262 KB chunk）、
Mermaid 图表（懒加载 5.4 MB chunk，跟随深浅色主题）、GFM 表格 widget、frontmatter 属性面板；
渲染块不保留卡片边框，点击任意渲染块即进入源码编辑、移开恢复渲染。
代码围栏按语言区分：` ```python ` 等 20 余种常见语言保持代码块样式（等宽 + 底色 + 圆角 + 语言标签）并做语法高亮，只有 ` ```mermaid `
（或 `mmd`）渲染为图表（跟随 DSH 主题；语法错误时抑制 Mermaid 自带的红色错误插画，只在块内显示错误信息与源码）；未声明/未知语言保持等宽纯文本块；阅读态隐藏围栏反引号（仅留语言标签），把光标移进块内即恢复围栏源码；
代码块底色由主题色混合生成，浅色主题下也可见；语言声明写在开围栏之后，`markdownExtras` 可注册新的 fence 渲染器接管任意语言。
链接以主题色加下划线呈现，悬停显示目标地址。
输入分层补齐：行首 `$`×2 生成 `$$` 数学块、反引号/波浪号×3 生成代码 fence（光标停在开围栏后可输入语言，如 ```python）；
行内 `$`/`` ` ``/`*`/`~`/`[`/`(` 成对补齐、
光标居中；已有未配对开符时只补单个闭合符；已存在闭合符时跳过而非嵌套（代码块/数学块内、单词中间、
选区替换、`$5` 这类数字前不补齐）；空对 Backspace 删除两半。
后续：设置页（渲染器开关/字号/EOL）、图片粘贴上传、callout 与 wiki link。

## 安全与边界

- 写路由位于 DSH 的 `/api` 认证围栏内，只有本机 owner 连接可达。
- 图片资源走单独的 `/api/markdown-editor.asset`：只接受 PNG/JPEG/GIF/WebP/AVIF 魔数，限制 16 MB，写入文档同目录 `assets/`，文件名使用内容哈希避免冲突。
- 只允许写当前会话 workspace 根目录内的文件；路径经 `fs.resolve` + `contains` 校验。
- 写入受当前会话沙箱策略约束（只读模式下保存会失败并提示）。
- 单次保存正文上限 4 MB；只处理 UTF-8 文本。

## 限制

- 通过 `dsh-resource://file/absolute/...` 打开的 `.md` 没有所属会话，只能只读。
- 非 UTF-8 文件不会被改写。
- 编辑器保存不进 session log，AI 侧不会自动获知；需要时让 AI 重新读文件。
- 关闭标签页无拦截钩子，依赖自动保存与卸载 flush。
