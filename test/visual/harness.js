import React from 'react'
import { createRoot } from 'react-dom/client'
import editorSource from './editor-artifact.js'
import demoDoc from '../../examples/demo.md'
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

const showcaseDoc = demoDoc.replace(/^# [^\n]*\n+/u, '').replace(/^## /gmu, '# ')
const doc = showcase ? showcaseDoc : defaultDoc

const registry = createExtraRegistry()

const runtime = {
  readFile: async () => ({ data: new TextEncoder().encode(doc), version: 'v1', bytes: doc.length }),
  statFile: async () => ({ version: 'v1', bytes: doc.length }),
  saveFile: async () => ({ ok: true, version: 'v2' }),
  createFile: async () => ({ ok: true, version: 'v2' }),
  listDirectory: async () => ({ entries: [] }),
  deleteAssets: async (request) => ({ ok: true, deleted: request.paths }),
  moveAsset: async (request) => {
    const extension = (request.sourcePath.match(/\.[^./\\]+$/) ?? ['.bin'])[0]
    const name = `${request.fileName}${extension}`
    window.__demoAssetMoves = [...(window.__demoAssetMoves ?? []), { source: request.sourcePath, path: `assets/${name}` }]
    return { ok: true, path: `assets/${name}`, name, moved: true }
  },
  insertQuote: (sessionId, text) => {
    window.__demoQuote?.(text)
    return true
  },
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

// Mock native document header for the standalone visual harness. Production
// uses the real `sidebar.right.tab.document.action` slot.
const headerStyle = document.createElement('style')
headerStyle.textContent = `
  #mock-native-header { position: fixed; inset: 0 0 auto 0; z-index: 1000; height: 42px; display: flex; align-items: center; gap: 10px; padding: 0 12px; background: #fff; border-bottom: 1px solid var(--dsw-alias-border-l1); font: 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; color: var(--dsw-alias-label-secondary); }
  #root { height: calc(100% - 42px) !important; margin-top: 42px; }
  .mock-native-path { color: var(--dsw-alias-label-primary); font-weight: 500; }
  .mock-native-spacer { flex: 1; }
  .mock-native-action { border: 0; border-radius: 5px; padding: 2px 6px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
  .mock-native-action:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
  .mock-native-count { color: var(--dsw-alias-label-secondary); }
`
document.head.append(headerStyle)
const headerHost = document.createElement('div')
headerHost.id = 'mock-native-header'
headerHost.innerHTML = '<span class="mock-native-path">/Notes/深度学习/Markdown 编辑器示例.md</span><span class="mock-native-spacer"></span><span id="mock-native-actions"></span><button class="mock-native-action">Markdown</button><button class="mock-native-action" title="刷新">↻</button>'
document.body.append(headerHost)
const headerBridge = exports.__internals.ensureHeaderBridge('visual-tab')
function MockHeaderActions() {
  const snapshot = React.useSyncExternalStore(headerBridge.subscribe, headerBridge.getSnapshot, headerBridge.getSnapshot)
  if (snapshot === null) return null
  return React.createElement(React.Fragment, null,
    React.createElement('button', { className: 'mock-native-action', type: 'button', onClick: snapshot.onOrganize }, snapshot.organizeText),
    React.createElement('span', { className: 'mock-native-count' }, snapshot.countText),
    React.createElement('span', { className: 'mock-native-count' }, snapshot.statusText))
}
createRoot(document.getElementById('mock-native-actions')).render(React.createElement(MockHeaderActions))

const root = createRoot(document.getElementById('root'))
const Toolbar = exports.__internals.SelectionToolbar
root.render(React.createElement(EditorBody, {
  content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
  resourceAddress: 'dsh-resource://file/session/s/notes/Markdown%20%E7%BC%96%E8%BE%91%E5%99%A8%E7%A4%BA%E4%BE%8B.md',
  t: (key) => showcase ? ({
    'viewer.label': 'Markdown 编辑器',
    'conflict.chars': '字',
    'save.manual': '保存',
    'image.organize': '路径整理',
    'file.insert': '插入文件',
    'status.ready': '就绪',
    'status.reading': '读取中…',
    'status.saved': '已保存',
    'status.unsaved': '未保存',
    'status.saving': '保存中…',
  })[key] ?? key : key,
  useTabInfo: () => ({ tab: { id: 'visual-tab', actions: { openResource() {} } } }),
  wrap: true,
  runtime,
  useResource: () => ({ status: 'live', value: { absolutePath: '/notes/Markdown 编辑器示例.md' } }),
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
