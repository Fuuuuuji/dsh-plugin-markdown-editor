import React from 'react'
import { createRoot } from 'react-dom/client'
import editorSource from './editor-artifact.js'
import { createExtraRegistry } from '../../src/extras.js'

const query = new URLSearchParams(location.search)
const e2e = query.has('e2e')
const showcase = query.has('showcase')

const defaultDoc = [
  '# 列表渲染测试',
  '',
  '## 紧凑列表',
  '',
  '- 这是一条很长的无序列表项，用来检查换行后的第二行是否与文字对齐，而不是顶到项目符号下面，同时检查多一行的问题是否还存在。',
  '- 短项目',
  '  - 嵌套的无序列表项，内容也比较长一些，看看缩进和换行是否正确处理，确保不会出现额外空行。',
  '',
  '## 松散列表（项之间有空行，参考真实笔记）',
  '',
  '- **风险与收益**：通常用方差来进行抽象 Var(r)，然后以标准差 Sd(r) 来建立与预期收益率 E(r) 的关系。',
  '',
  '- **风险厌恶程度**：',
  '',
  '- **风险组合**：考察国债与投资组合的最优风险组合，即为切点处。',
  '',
  '| 列 A | 列 B |',
  '| --- | --- |',
  '| 值 1 | 值 2 |',
  '| 值 3 | 值 4 |',
  '',
  '## 表格后标题',
  '',
  '$$',
  'a^2 + b^2 = c^2',
  '$$',
  '',
  '## 公式后标题',
  '',
  '## 有序与任务',
  '',
  '1. 一级一',
  '   1. 二级一',
  '   2. 二级二',
  '      1. 三级一',
  '2. 一级二',
  '10. 一级十',
  '',
  '- **层、块、模型都有相同的四大基本要素：**',
  '',
  '- [ ] 未完成任务',
  '- [x] 已完成任务',
  '',
  '> 引用块示例，检查引用样式。',
  '',
  '脚注引用[^1]和第二个脚注[^2]。',
  '',
  '[^1]: 第一条脚注的定义内容。',
  '[^2]: 第二条脚注的定义内容。',
  '',
  '普通段落，用于对比列表行的行高与换行。',
].join('\n')

const showcaseDoc = [
  '# 深度学习基础',
  '',
  '> 从层、块到模型——一份可以直接编辑、实时排版的 WYSIWYG 笔记。',
  '',
  '## 基本框架',
  '',
  '**层（Layer）**：神经网络的基本构建单元。',
  '',
  '**块（Block）**：由多个层组成的组件，比单个层大，但比整个模型小。',
  '',
  '**模型（Model）**：通过自由组合块形成的神经网络。',
  '',
  '## 网络架构',
  '',
  '| 技术方法 | 作用意义 | 具体实现 |',
  '| --- | --- | --- |',
  '| 数据增强 | 扩充数据集，提高鲁棒性 | 训练时实时数据增强 |',
  '| 卷积层 | 提取空间特征，保持平移不变性 | 大卷积核、多通道设计 |',
  '| 最大池化层 | 降维，保持特征不变性 | 3×3 窗口，stride=2 |',
  '| Dropout | 防止过拟合，提高泛化能力 | 全连接层 p=0.5 |',
  '',
  '## 计算性能',
  '',
  '- [x] 用 MFU 衡量算力利用率',
  '- [ ] 建立端到端吞吐基线',
  '',
  '> 设计空间不是越大越好，关键是让每一份算力都花在有效计算上。',
  '',
  '## 训练技巧',
  '',
  '1. 先小规模验证数据与损失函数',
  '2. 再逐步放大模型与批量大小',
  '3. 最后用学习率搜索收敛',
  '',
  '## 小结',
  '',
  '把层、块、模型逐级组合，再用表格记录每个技术选择的收益与代价。',
  '',
  '脚注示例[^1]。',
  '',
  '[^1]: 这是一条可以直接在文中编辑的脚注。',
].join('\n')
const doc = showcase ? showcaseDoc : defaultDoc

const registry = createExtraRegistry()

const runtime = {
  readFile: async () => ({ data: new TextEncoder().encode(doc), version: 'v1', bytes: doc.length }),
  statFile: async () => ({ version: 'v1', bytes: doc.length }),
  saveFile: async () => ({ ok: true, version: 'v2' }),
  createFile: async () => ({ ok: true, version: 'v2' }),
}

const registrations = {}
window.__ModuleLoader__ = {
  load(registration) {
    registrations[registration.chunk ?? registration.id] = registration
  },
}
// eslint-disable-next-line no-new-func
new Function(`${editorSource}\n//# sourceURL=client.editor.js`)()
const chunk = registrations['client.editor.js']
if (chunk === undefined) throw new Error('editor chunk did not register')
const requireStub = (specifier) => {
  if (specifier === 'react') return React
  throw new Error(`unexpected require: ${specifier}`)
}
const exports = chunk.factory(requireStub)
const EditorBody = exports.EditorBody

const root = createRoot(document.getElementById('root'))
const Toolbar = exports.__internals.SelectionToolbar
root.render(React.createElement(EditorBody, {
  content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
  resourceAddress: 'dsh-resource://file/session/s/notes/visual.md',
  t: (key) => showcase ? ({
    'viewer.label': 'Markdown 编辑器',
    'conflict.chars': '字',
    'save.manual': '保存',
    'status.ready': '就绪',
    'status.reading': '读取中…',
    'status.saved': '已保存',
    'status.unsaved': '未保存',
    'status.saving': '保存中…',
  })[key] ?? key : key,
  useTabInfo: () => ({ tab: { id: 'visual-tab', actions: { openResource() {} } } }),
  wrap: true,
  runtime,
  useResource: () => ({ status: 'live', value: { absolutePath: '/notes/visual.md' } }),
  extras: registry,
  loadChunk: async (specifier) => ({ renderTeX: (tex) => tex, source: specifier }),
  menuBridge: { open() {}, run: null },
  onEditorView: (view) => { window.__mdeView = view },
}))

if (!e2e && !showcase) {
// Render the redesigned floating toolbars for visual inspection.
const toolbarHost = document.createElement('div')
document.body.appendChild(toolbarHost)
createRoot(toolbarHost).render(React.createElement('div', null,
  React.createElement('div', { style: { position: 'fixed', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none' } },
    React.createElement(Toolbar, {
      bar: { left: 760, top: 320, placement: 'below' },
      onAction: () => {},
    }),
    React.createElement('div', { style: { position: 'absolute', left: '620px', top: '420px', fontSize: '11px', color: '#777' } }, '正文选区浮动条'),
    React.createElement(Toolbar, {
      bar: { left: 760, top: 560, placement: 'below' },
      onAction: () => {},
      showBlockType: false,
    }),
    React.createElement('div', { style: { position: 'absolute', left: '620px', top: '540px', fontSize: '11px', color: '#777' } }, '单元格浮动条'),
  ),
))
}


if (e2e) {
  setTimeout(() => {
    const view = window.__mdeView
    if (view == null) return
    view.focus()
    const text = view.state.doc.toString()
    const position = text.indexOf('四大基本要素')
    const anchor = position === -1 ? 0 : position
    view.dispatch({ selection: { anchor, head: anchor + 4 } })
  }, 700)
  setTimeout(() => {
    const button = document.querySelector('[data-action="footnote"]')
    if (button !== null) button.click()
    window.__e2eClicked = button !== null
  }, 1200)
  setTimeout(() => {
    const view = window.__mdeView
    if (view !== null) {
      const text = view.state.doc.toString()
      const position = text.indexOf('四大基本要素')
      view.focus()
      view.dispatch({ selection: { anchor: position === -1 ? 0 : position } })
    }
  }, 1400)
  setTimeout(() => {
    const refs = [...document.querySelectorAll('.mde-footnote-ref')].map((node) => node.textContent)
    const raw = document.querySelector('.cm-content')?.textContent ?? ''
    const marker = document.createElement('div')
    marker.id = 'e2e-result'
    marker.dataset.refs = JSON.stringify(refs)
    marker.dataset.raw = String(raw.includes('[^'))
    marker.dataset.clicked = String(window.__e2eClicked)
    marker.dataset.doc = JSON.stringify(window.__mdeView?.state.doc.toString() ?? '')
    document.body.appendChild(marker)
  }, 1800)
}


if (new URLSearchParams(location.search).has('diag')) {
  setTimeout(() => {
    const view = window.__mdeView
    const result = document.createElement('div')
    result.id = 'diag-result'
    if (view == null) {
      result.dataset.error = 'no view'
      document.body.appendChild(result)
      return
    }
    const lines = [...view.contentDOM.querySelectorAll('.cm-line')]
    const bad = []
    for (const line of lines.slice(0, 60)) {
      const rect = line.getBoundingClientRect()
      const expected = view.state.doc.lineAt(view.posAtDOM(line, 0)).number
      for (const fraction of [0.06, 0.5, 0.94]) {
        const x = rect.left + Math.max(3, Math.min(rect.width - 3, rect.width * fraction))
        const y = rect.top + rect.height / 2
        const pos = view.posAtCoords({ x, y })
        const actual = pos == null ? null : view.state.doc.lineAt(pos).number
        if (actual !== expected) bad.push({ expected, actual, fraction })
      }
    }
    result.dataset.lines = String(lines.length)
    result.dataset.samples = String(lines.length * 3)
    result.dataset.bad = String(bad.length)
    result.dataset.badList = JSON.stringify(bad.slice(0, 12))
    document.body.appendChild(result)
  }, 900)
}
