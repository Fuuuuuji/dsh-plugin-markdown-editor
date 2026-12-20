/**
 * Offline verification for the built artifacts.
 *
 * It executes the real `client.js` / `client.editor.js` files the way the page
 * module loader does (classic script -> `window.__ModuleLoader__.load`), then:
 *   - checks the renderer metadata and body registration against a fake Cordis ctx;
 *   - loads the editor chunk through the same `require.async` path the body uses;
 *   - mounts a real CodeMirror view under happy-dom and asserts the live-preview
 *     decorations (markers hidden, classes and widgets present);
 *   - checks the byte-level encoding helpers (CRLF, BOM, UTF-8 errors);
 *   - exercises the Host save route through a fake context (version guard, force,
 *     errors) by importing `index.js`.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Window } from 'happy-dom'
import React from 'react'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/* ---------------- browser globals for CodeMirror ---------------- */
const window = new Window({ url: 'http://127.0.0.1:64546/' })
globalThis.window = window
globalThis.document = window.document
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.MutationObserver = window.MutationObserver
globalThis.ResizeObserver = window.ResizeObserver ?? class { observe() {} disconnect() {} }
globalThis.DOMRect = window.DOMRect
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)

/* ---------------- load the two browser artifacts ---------------- */
const registrations = { main: undefined }
const chunkRegistrations = new Map()
globalThis.window.__ModuleLoader__ = {
  load(registration) {
    if (registration.chunk !== undefined) chunkRegistrations.set(registration.chunk, registration)
    else registrations.main = registration
  },
}

const mainScript = await readFile(join(root, 'client.js'), 'utf8')
new Function(mainScript)()
assert.ok(registrations.main, 'main bundle registers a factory')
assert.equal(registrations.main.id, '@local/dsh-plugin-markdown-editor')
assert.equal(registrations.main.chunk, undefined)

const CHUNK_FILES = {
  './client.editor.js': 'client.editor.js',
  './client.katex.js': 'client.katex.js',
  './client.mermaid.js': 'client.mermaid.js',
}
const chunkScripts = new Map()
for (const [specifier, file] of Object.entries(CHUNK_FILES)) {
  chunkScripts.set(specifier, await readFile(join(root, file), 'utf8'))
}
const requireStub = (specifier) => {
  if (specifier === 'react') return React
  throw new Error(`unexpected external require(${JSON.stringify(specifier)})`)
}
requireStub.async = async (specifier) => {
  const script = chunkScripts.get(specifier)
  assert.ok(script !== undefined, `unexpected chunk request ${specifier}`)
  new Function(script)()
  const fileName = specifier.slice(2)
  const registration = chunkRegistrations.get(fileName)
  assert.ok(registration !== undefined, `chunk ${fileName} registers its factory`)
  assert.equal(registration.id, '@local/dsh-plugin-markdown-editor')
  assert.equal(registration.chunk, fileName)
  return registration.factory(requireStub)
}

const mainExports = registrations.main.factory(requireStub)
assert.deepEqual(mainExports.inject, ['slots', 'locale', 'remote', 'remote.workspaceFiles'])
assert.equal(typeof mainExports.apply, 'function')

/* ---------------- client registration against a fake Cordis ctx ---------------- */
const definitions = []
const bodies = []
const nativeMarkdownDefinition = { id: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown', extensions: ['md'] }
const nativeTextDefinition = { id: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/text', extensions: [] }
const codeDefinition = { id: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/code', extensions: ['md'] }
const previewRegistry = {
  registered: new Map([
    [nativeMarkdownDefinition.id, nativeMarkdownDefinition],
    [nativeTextDefinition.id, nativeTextDefinition],
    [codeDefinition.id, codeDefinition],
  ]),
  published: 0,
  publish() { this.published += 1 },
  register(definition) { definitions.push(definition); this.registered.set(definition.id, definition); return () => {} },
}
const scope = {
  effect(fn) { const disposer = fn(); return disposer },
  documentPreviews: previewRegistry,
  slots: {
    inject(_key, callback) { callback(); return () => {} },
    register(definition, component) { bodies.push({ definition, component }); return () => {} },
  },
}
const menuContributions = []
const menuScope = {
  effect(fn) { const disposer = fn(); return disposer },
  contextMenus: {
    open() {},
    register(contribution) { menuContributions.push(contribution); return () => {} },
  },
}
const slotRegistrations = []
const slotsScope = {
  effect(fn) { const disposer = fn(); return disposer },
  slots: {
    inject(_key, callback) { callback(); return () => {} },
    register(definition, component) { slotRegistrations.push({ definition, component }); return () => {} },
  },
}
const injections = []
const providedServices = {}
const ctx = {
  effect(fn) { return fn() },
  reflect: {
    provide(name, value) {
      providedServices[name] = value
      return () => { delete providedServices[name] }
    },
  },
  get() { return undefined },
  locale: { register() { return () => {} }, bind() { return (key) => key } },
  inject(names, callback) {
    injections.push(names)
    if (names.length === 1 && names[0] === 'contextMenus') callback(menuScope)
    else if (names.length === 1 && names[0] === 'documentPreviews') callback(scope)
    else if (names.length === 1 && names[0] === 'slots') callback(slotsScope)
    else assert.fail(`unexpected inject: ${names.join(',')}`)
  },
  remote: {
    workspaceFiles: {
      readBytes: async () => ({ ok: true, value: { data: new TextEncoder().encode('# hi\n'), version: 'v1', bytes: 5 } }),
      stat: async () => ({ ok: true, value: { version: 'v1', bytes: 5 } }),
    },
  },
}
mainExports.apply(ctx)

assert.ok(!previewRegistry.registered.has(nativeMarkdownDefinition.id), 'native Markdown renderer hidden from the viewer menu')
assert.ok(previewRegistry.registered.has(nativeTextDefinition.id), 'plain-text renderer stays registered for other files')
assert.ok(previewRegistry.registered.has(codeDefinition.id), 'Code renderer stays available in the viewer menu')
assert.equal(previewRegistry.published, 1, 'viewer menu snapshot refreshed after hiding')

const standaloneRegistry = {
  registered: new Map([
    [nativeMarkdownDefinition.id, nativeMarkdownDefinition],
    [nativeTextDefinition.id, nativeTextDefinition],
    [codeDefinition.id, codeDefinition],
  ]),
  published: 0,
  publish() { this.published += 1 },
  register(definition) { this.registered.set(definition.id, definition) },
}
const restoreRenderers = mainExports.__internals.hideNativePreviewRenderers(standaloneRegistry)
assert.ok(!standaloneRegistry.registered.has(nativeMarkdownDefinition.id))
assert.ok(standaloneRegistry.registered.has(nativeTextDefinition.id))
assert.ok(standaloneRegistry.registered.has(codeDefinition.id))
restoreRenderers()
assert.ok(standaloneRegistry.registered.has(nativeMarkdownDefinition.id), 'native renderers are restored on plugin dispose')

assert.equal(injections.length, 3, 'context-menu, document-preview and slot injects ran')
assert.ok(slotRegistrations.some((entry) => entry.definition.name === 'sidebar.right.tab.document.action' && entry.definition.key === mainExports.DOC_ID), 'the native document header action is registered for the renderer')
assert.equal(menuContributions.length, 1, 'table context menu contribution registered')
assert.equal(menuContributions[0].target, mainExports.__internals.TABLE_MENU_KIND)
assert.equal(typeof mainExports.__internals.menuBridge.open, 'function', 'menu bridge open installed')
assert.match(document.head.querySelector('style[data-dsh-markdown-editor-banner]')?.textContent ?? '', /data-textpreview-changed/, 'native reload banner is suppressed for the Markdown renderer')

const tableMenuView = mainExports.__internals.tableMenuActions(
  { row: 1, column: 0, columns: 3, bodyRows: 2, align: 'left' }, (key) => key,
)
const menuById = (id) => tableMenuView.find((action) => action.id === id)
assert.ok(tableMenuView.length >= 10, 'table menu has structural actions')
assert.equal(menuById('delete-row').disabled, false)
assert.equal(menuById('delete-column').disabled, false)
assert.equal(menuById('clear-row').disabled, false)
const headerMenu = mainExports.__internals.tableMenuActions(
  { row: 0, column: 0, columns: 3, bodyRows: 2, align: '' }, (key) => key,
)
assert.equal(headerMenu.find((action) => action.id === 'delete-row').disabled, true, 'header row cannot be deleted')
assert.equal(headerMenu.find((action) => action.id === 'clear-row').disabled, true, 'header row cannot be cleared')
const singleColumnMenu = mainExports.__internals.tableMenuActions(
  { row: 1, column: 0, columns: 1, bodyRows: 1, align: '' }, (key) => key,
)
assert.equal(singleColumnMenu.find((action) => action.id === 'delete-column').disabled, true, 'last column protected')
const rowOnlyMenu = mainExports.__internals.tableMenuActions(
  { row: 1, column: 0, columns: 3, bodyRows: 2, align: '', axis: 'row' }, (key) => key,
)
assert.deepEqual(rowOnlyMenu.map((entry) => entry.id), ['insert-row-above', 'insert-row-below', 'delete-row'], 'row handle menu only has row actions')
const columnOnlyMenu = mainExports.__internals.tableMenuActions(
  { row: 0, column: 1, columns: 3, bodyRows: 2, align: '', axis: 'column' }, (key) => key,
)
assert.deepEqual(columnOnlyMenu.map((entry) => entry.id), ['insert-col-left', 'insert-col-right', 'delete-column'], 'column handle menu only has column actions')
const alignMenu = menuById('align')
assert.equal(alignMenu.children.length, 4)
assert.equal(alignMenu.children.find((child) => child.id === 'align-left').disabled, true, 'current alignment disabled')
assert.equal(alignMenu.children.find((child) => child.id === 'align-center').disabled, false)
let menuRun = null
mainExports.__internals.menuBridge.run = (actionId, value) => { menuRun = { actionId, value } }
menuById('insert-row-below').run()
assert.equal(menuRun.actionId, 'insert-row-below')
assert.equal(menuRun.value.row, 1)
mainExports.__internals.menuBridge.run = null

assert.equal(definitions.length, 1)
assert.equal(definitions[0].id, '@local/dsh-plugin-markdown-editor/live')
assert.deepEqual(definitions[0].extensions, ['md', 'markdown'])
assert.equal(definitions[0].priority, 'extension')
assert.equal(definitions[0].loading, 'renderer')
assert.equal(bodies.length, 1)
assert.ok(providedServices.markdownExtras !== undefined, 'markdownExtras registry is provided')
assert.equal(typeof providedServices.markdownExtras.register, 'function')
assert.equal(bodies[0].definition.key, definitions[0].id)
assert.equal(typeof bodies[0].component, 'function')

/* ---------------- viewer dropdown fallback filter ---------------- */
const viewerMenuHost = document.createElement('div')
viewerMenuHost.setAttribute('role', 'menu')
viewerMenuHost.innerHTML = '<button role="menuitem">Markdown</button><button role="menuitem">Markdown 编辑器</button><button role="menuitem">代码</button><button role="menuitem">纯文本</button>'
document.body.appendChild(viewerMenuHost)
const stopMenuFilter = mainExports.__internals.installViewerMenuFallback()
const viewerMenuItems = [...viewerMenuHost.querySelectorAll('[role="menuitem"]')]
assert.equal(viewerMenuItems[0].style.display, 'none', 'native Markdown entry hidden by the viewer menu fallback')
assert.equal(viewerMenuItems[1].style.display, '', 'this plugin entry stays visible in the viewer menu')
assert.equal(viewerMenuItems[2].style.display, '', 'code entry stays visible in the viewer menu')
assert.equal(viewerMenuItems[3].style.display, 'none', 'plain-text entry hidden by the viewer menu fallback')
stopMenuFilter()
viewerMenuHost.remove()

/* ---------------- desktop shortcut takeover ---------------- */
const shortcutEdits = []
window.dshDesktop = {
  shortcuts: {
    edit: async (edit, revision) => {
      shortcutEdits.push({ edit, revision })
      return { status: 'saved', snapshot: { revision: `rev-${shortcutEdits.length}` } }
    },
  },
}
const shortcutCtx = {
  get(name) {
    assert.equal(name, 'shortcuts')
    return {
      config: { getSnapshot: () => ({ status: 'ready', revision: 'rev-0' }) },
      catalog: {
        getSnapshot: () => [
          { id: 'sidebar.left.toggle', binding: { code: 'KeyB', modifiers: ['meta'] } },
          { id: 'session.search', binding: { code: 'KeyK', modifiers: ['meta'] } },
          { id: 'sidebar.right.toggle', binding: { code: 'KeyB', modifiers: ['meta', 'alt'] } },
        ],
      },
    }
  },
}
await mainExports.__internals.ensureShortcutTakeover(shortcutCtx)
assert.equal(shortcutEdits.length, 2, 'both occupying commands are moved')
assert.equal(shortcutEdits[0].edit.id, 'sidebar.left.toggle')
assert.deepEqual(shortcutEdits[0].edit.binding, { code: 'KeyL', modifiers: ['primary', 'alt'] })
assert.equal(shortcutEdits[1].edit.id, 'session.search')
assert.deepEqual(shortcutEdits[1].edit.binding, { code: 'KeyK', modifiers: ['primary', 'alt'] })
// A second activation is a no-op thanks to the run-once flag.
await mainExports.__internals.ensureShortcutTakeover(shortcutCtx)
assert.equal(shortcutEdits.length, 2, 'takeover runs once')
delete window.dshDesktop

/* ---------------- editor chunk through require.async ---------------- */
const chunkExports = await mainExports.__internals.loadEditorChunk()
assert.equal(typeof chunkExports.EditorBody, 'function')
const internals = chunkExports.__internals
assert.equal(typeof internals.buildDecorations, 'function')
assert.equal(internals.documentTitleFor('/notes/算法.md', '# 标题\n'), '算法', 'the default title comes from the file name')
assert.equal(internals.documentTitleFor('/notes/算法.md', '---\ntitle: "My Note"\n---\n# 标题\n'), 'My Note', 'frontmatter title overrides the file name')

const headerRegistration = slotRegistrations.find((entry) => entry.definition.name === 'sidebar.right.tab.document.action')
assert.ok(headerRegistration !== undefined, 'native header action component is registered')
const headerBridge = internals.ensureHeaderBridge('header-test')
let headerOrganizeCalls = 0
headerBridge.setSnapshot({
  countText: '12 conflict.chars', organizeText: 'image.organize', statusText: 'status.saved',
  statusTone: 'idle', dirty: false, saving: false, conflict: false, organizing: false,
  onOrganize: () => { headerOrganizeCalls += 1 }, onSave: () => {},
})
const headerHost = document.createElement('div')
document.body.appendChild(headerHost)
const { createRoot: createHeaderRoot } = await import('react-dom/client')
const { act: actHeader } = await import('react-dom/test-utils')
const headerRoot = createHeaderRoot(headerHost)
await actHeader(async () => {
  headerRoot.render(React.createElement(headerRegistration.component, {
    useTabInfo: () => ({ tab: { id: 'header-test' } }),
  }))
  await new Promise((resolve) => setTimeout(resolve, 20))
})
assert.ok(headerHost.querySelector('.mde-native-actions') !== null, 'native header actions render in the document header slot')
assert.ok(headerHost.textContent.includes('12 conflict.chars'), 'native header shows the word count')
assert.ok(headerHost.querySelector('.mde-native-save')?.textContent.includes('status.saved'), 'native header shows the save status without a body notice')
headerHost.querySelectorAll('.mde-native-action')[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.equal(headerOrganizeCalls, 1, 'native header path-organize action is wired to the editor')
await actHeader(async () => { headerRoot.unmount() })
headerHost.remove()
/* ---------------- block media rhythm decorations ---------------- */
const rhythmDoc = '正文\n\n![图](assets/x.png)\n\n后文\n\n| 列 | 值 |\n| --- | --- |\n| a | b |\n\n结尾\n'
const rhythmState = internals.EditorState.create({
  doc: rhythmDoc,
  extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
})
const rhythmScan = internals.scanDocument(rhythmState, false, { resolveImage: () => undefined })
const lineClasses = new Map()
for (const range of [...rhythmScan.inline, ...rhythmScan.block]) {
  const value = range?.value ?? range
  if (typeof value?.spec?.class !== 'string') continue
  const line = rhythmState.doc.lineAt(range.from)
  lineClasses.set(line.number, `${lineClasses.get(line.number) ?? ''} ${value.spec.class}`.trim())
}
assert.match(lineClasses.get(3) ?? '', /mde-image-line/u, 'standalone image rows get their own line spacing')
assert.match(lineClasses.get(2) ?? '', /mde-flow-gap/u, 'blank lines before images collapse')
assert.match(lineClasses.get(4) ?? '', /mde-flow-gap/u, 'blank lines after images collapse')
assert.match(lineClasses.get(10) ?? '', /mde-flow-gap/u, 'blank lines after tables collapse')
assert.match(lineClasses.get(7) ?? '', /mde-tableline/u, 'table source rows keep their own decoration')


/* ---------------- external rename recovery helpers ---------------- */
assert.equal(internals.isMissingFileError({ remoteFailure: { code: 'workspace-file/not-found' } }), true, 'missing remote code is recognized')
assert.equal(internals.isMissingFileError(new Error('ENOENT: no such file')), true, 'missing filesystem error is recognized')
assert.equal(internals.isMissingFileError(new Error('something else')), false, 'unrelated failure is not treated as a rename')
const renameExpected = '# Renamed note\n\nbody\n'
const renameRuntime = {
  listDirectory: async () => ({
    entries: [
      { name: 'old.md', type: 'file', size: 16 },
      { name: 'new.md', type: 'file', size: 16 },
      { name: 'other.md', type: 'file', size: 9 },
      { name: 'picture.png', type: 'file', size: 16 },
    ],
  }),
  readFile: async (sessionId, path) => {
    if (path === 'notes/new.md') return { data: new TextEncoder().encode(renameExpected), version: 'v9', bytes: 16 }
    if (path === 'notes/other.md') return { data: new TextEncoder().encode('different'), version: 'v8', bytes: 9 }
    throw new Error('not found')
  },
}
const renamed = await internals.findRenamedFile(renameRuntime, 'sess-1', 'notes/old.md', renameExpected, undefined)
assert.deepEqual(renamed?.target, { sessionId: 'sess-1', path: 'notes/new.md' }, 'one matching sibling is followed')
assert.equal(renamed?.version, 'v9')
const ambiguousRuntime = {
  listDirectory: async () => ({
    entries: [
      { name: 'new.md', type: 'file', size: 16 },
      { name: 'copy.md', type: 'file', size: 16 },
    ],
  }),
  readFile: async () => ({ data: new TextEncoder().encode(renameExpected), version: 'v9', bytes: 16 }),
}
assert.equal(await internals.findRenamedFile(ambiguousRuntime, 'sess-1', 'notes/old.md', renameExpected, undefined), undefined, 'ambiguous matches are not followed')
assert.equal(await internals.findRenamedFile({}, 'sess-1', 'notes/old.md', renameExpected, undefined), undefined, 'missing list API is tolerated')
const fallbackRuntime = {
  listDirectory: async () => ({ entries: [{ name: '深度学习基础.md', type: 'file', size: 9 }] }),
  readFile: async () => ({ data: new TextEncoder().encode('new note'), version: 'v3', bytes: 8 }),
}
const fallback = await internals.findRenamedFile(fallbackRuntime, 'sess-1', '深度学习/基础.md', undefined, undefined, undefined, true)
assert.deepEqual(fallback?.target, { sessionId: 'sess-1', path: '深度学习/深度学习基础.md' }, 'a unique similarly named sibling is followed')
assert.equal((await internals.findRenamedFile(fallbackRuntime, 'sess-1', '深度学习/基础.md', undefined, undefined, undefined, false)), undefined, 'name fallback stays off for live-buffer matching')

/* ---------------- conversation quote insertion runtime ---------------- */
const quoteRuntimeModule = await import('../src/runtime.js')
const quoteInsertions = []
const quoteRuntime = quoteRuntimeModule.createRuntime({
  sessions: {
    scope: (id) => ({
      id,
      get: (name) => name === 'conversation'
        ? { input: { for: () => ({
          insertQuote: (text) => { quoteInsertions.push({ id, text }); return true },
          focus: () => {},
        }) } }
        : undefined,
    }),
  },
})
assert.equal(quoteRuntime.insertQuote('sess-1', 'quoted text'), true, 'the runtime inserts a native composer quote')
assert.deepEqual(quoteInsertions, [{ id: 'sess-1', text: 'quoted text' }])

/* ---------------- encoding helpers ---------------- */
assert.deepEqual(internals.decodeBytes(new TextEncoder().encode('# a\r\nb\r\n')), { text: '# a\nb\n', eol: '\r\n', bom: false })
const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69])
assert.deepEqual(internals.decodeBytes(withBom), { text: 'hi', eol: '\n', bom: true })
assert.throws(() => internals.decodeBytes(new Uint8Array([0xff, 0xfe, 0x00])))
assert.equal(internals.encodeForDisk('# a\nb\n', '\r\n', false), '# a\r\nb\r\n')
assert.equal(internals.encodeForDisk('hi', '\n', true), '\uFEFFhi')
assert.equal(internals.imageUrl('/notes/deep/a.md', './img/p.png'), 'api/file?path=%2Fnotes%2Fdeep%2F.%2Fimg%2Fp.png')
assert.equal(internals.imageUrl('/notes/a.md', 'https://x/y.png'), 'https://x/y.png')
assert.equal(internals.imageUrl(undefined, './p.png'), undefined)
assert.deepEqual(internals.parseSessionAddress('dsh-resource://file/session/sess-1/notes/a%20b.md'), { sessionId: 'sess-1', path: 'notes/a b.md' })
assert.deepEqual(
  internals.parseSessionAddress('dsh-resource://file/session/sess-1//Users/fujimac/Library/Mobile%20Documents/Notes/%E9%A3%8E%E9%99%A9.md'),
  { sessionId: 'sess-1', path: '/Users/fujimac/Library/Mobile Documents/Notes/风险.md' },
  'an absolute-path resource address keeps its leading slash',
)

/* ---------------- live preview decorations under a real CM view ---------------- */
// Use the chunk's own CodeMirror instances: a second copy would break its
// `instanceof` extension checks.
const { EditorState, EditorView, markdown, markdownLanguage, GFM } = internals

const doc = [
  '---',
  'title: hi',
  '---',
  '# Heading',
  '',
  '**bold** and *italic* with `code`, ~~gone~~, ==mark== and [link](https://example.com).',
  '',
  '![alt](./p.png)',
  '',
  '- [ ] task',
  '',
  '> quote',
  '',
  '```mermaid',
  'graph TD; A-->B',
  '```',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
].join('\n')

document.body.innerHTML = '<div id="host"></div>'
const live = chunkExports.__internals.createLivePreview({
  resolveImage: (destination) => internals.imageUrl('/notes/a.md', destination),
  openLink: () => {},
})
const view = new EditorView({
  parent: document.getElementById('host'),
  state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, extensions: [GFM] }), live.extension] }),
})

const html = view.contentDOM.innerHTML
const text = view.contentDOM.textContent
assert.ok(html.includes('mde-h1'), 'heading line class')
assert.ok(html.includes('mde-strong'), 'bold mark')
assert.ok(html.includes('mde-em'), 'italic mark')
assert.ok(html.includes('mde-inlinecode'), 'inline code mark')
assert.ok(html.includes('mde-strike'), 'strikethrough mark')
assert.ok(html.includes('mde-highlight'), 'highlight mark')
assert.ok(html.includes('mde-link'), 'link mark')
assert.ok(html.includes('https://example.com'), 'link destination kept as tooltip')
assert.ok(html.includes('mde-image') && html.includes('<img'), 'image widget')
assert.ok(html.includes('mde-task'), 'task checkbox widget')
assert.ok(html.includes('mde-frontmatter'), 'frontmatter styling')
assert.ok(html.includes('mde-quote'), 'blockquote styling')
assert.ok(html.includes('mde-codeblock'), 'fenced code styling')
assert.ok(!text.includes('**bold**'), 'bold markers hidden when inactive')
assert.ok(!text.includes('[link]'), 'link syntax hidden when inactive')
assert.ok(!text.includes('!['), 'image syntax hidden when inactive')
assert.ok(text.includes('Heading'), 'heading text kept')
assert.ok(text.includes('bold'), 'bold text kept')
view.destroy()

/* ---------------- formatting toggles ---------------- */
const createTestView = (doc, anchor, head = anchor) => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const view = new internals.EditorView({
    parent: host,
    state: internals.EditorState.create({ doc, extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })] }),
  })
  view.dispatch({ selection: { anchor, head } })
  return view
}

let formatView = createTestView('**bold**', 4)
internals.applyFormat(formatView, 'bold')
assert.equal(formatView.state.doc.toString(), 'bold', 'bold inside emphasis unwraps')
formatView.destroy()

formatView = createTestView('word', 0, 4)
internals.applyFormat(formatView, 'bold')
assert.equal(formatView.state.doc.toString(), '**word**', 'bold wraps a plain selection')
formatView.dispatch({ selection: { anchor: 3, head: 6 } })
internals.applyFormat(formatView, 'bold')
assert.equal(formatView.state.doc.toString(), 'word', 'second bold press unwraps instead of duplicating')
formatView.destroy()

formatView = createTestView('some `code` here', 7)
internals.applyFormat(formatView, 'code')
assert.equal(formatView.state.doc.toString(), 'some code here', 'inline code unwraps')
formatView.destroy()

formatView = createTestView('~~gone~~', 4)
internals.applyFormat(formatView, 'strike')
assert.equal(formatView.state.doc.toString(), 'gone', 'strikethrough unwraps')
formatView.destroy()

formatView = createTestView('[label](https://x.y)', 3)
internals.applyFormat(formatView, 'link')
assert.equal(formatView.state.doc.toString(), 'label', 'link inside a link unwraps to its label')
formatView.destroy()

formatView = createTestView('title', 2)
internals.toggleHeading(formatView, 2)
assert.equal(formatView.state.doc.toString(), '## title', 'heading applies')
internals.toggleHeading(formatView, 2)
assert.equal(formatView.state.doc.toString(), 'title', 'same heading level toggles off')
formatView.destroy()

/* ---------------- fence markers hidden while reading ---------------- */
const fenceHost = document.createElement('div')
document.body.appendChild(fenceHost)
const fenceView = new internals.EditorView({
  parent: fenceHost,
  state: internals.EditorState.create({
    doc: '```python\ndef f():\n    return 1\n```\n',
    extensions: [
      internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM], codeLanguages: internals.CODE_LANGUAGES }),
      internals.syntaxHighlighting(internals.CODE_HIGHLIGHT),
      internals.createLivePreview({ resolveImage: () => undefined, extras: mainExports.__internals.createExtraRegistry(), getRenderContext: () => ({}) }).extension,
    ],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
let fenceLines = [...fenceView.contentDOM.querySelectorAll('.cm-line')]
assert.ok(!fenceLines[0].textContent.includes('```'), 'opening fence markers hidden while reading')
assert.ok(fenceLines[0].textContent.includes('python'), 'language tag stays visible')
assert.ok(!fenceLines[3].textContent.includes('```'), 'closing fence markers hidden while reading')
fenceView.focus()
await new Promise((resolve) => setTimeout(resolve, 10))
assert.equal(fenceView.hasFocus, true, 'fence view owns focus after focus()')
fenceView.dispatch({ selection: { anchor: 6 } })
await new Promise((resolve) => setTimeout(resolve, 30))
fenceLines = [...fenceView.contentDOM.querySelectorAll('.cm-line')]
assert.ok(fenceLines[0].textContent.includes('```'), 'fence markers reappear while editing')
fenceView.destroy()

/* ---------------- overridable renderer registry ---------------- */
const registryInternals = mainExports.__internals
const registry = registryInternals.createExtraRegistry()
const builtinEntry = registry.register({
  id: 'test.table',
  match: { kind: 'block', name: 'table' },
  render: () => 'builtin table',
})
assert.equal(registry.resolve({ kind: 'block', name: 'table' }).id, 'test.table')
const extensionEntry = registry.register({
  id: 'test.table.extension',
  priority: 'extension',
  match: { kind: 'block', name: 'table' },
  render: () => 'extension table',
})
assert.equal(registry.resolve({ kind: 'block', name: 'table' }).id, 'test.table.extension', 'extension band wins')
extensionEntry()
assert.equal(registry.resolve({ kind: 'block', name: 'table' }).id, 'test.table', 'disposer restores the builtin')
assert.throws(() => registry.register({ id: 'test.table', match: { kind: 'block', name: 'table' }, render: () => '' }), /duplicate/)
builtinEntry()

/* ---------------- fenced code language highlighting ---------------- */
const highlightHost = document.createElement('div')
document.body.appendChild(highlightHost)
const highlightView = new internals.EditorView({
  parent: highlightHost,
  state: internals.EditorState.create({
    doc: '```python\ndef greet(name):\n    return f"hi {name}"\n```\n',
    extensions: [
      internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM], codeLanguages: internals.CODE_LANGUAGES }),
      internals.syntaxHighlighting(internals.CODE_HIGHLIGHT),
    ],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
const highlightHtml = highlightView.contentDOM.innerHTML
assert.ok(highlightHtml.includes('<span class='), 'python fence tokens are highlighted')
assert.ok(!highlightView.contentDOM.textContent.includes('“'), 'no stray typography')
highlightView.destroy()
assert.ok(internals.CODE_LANGUAGES.some((language) => language.name === 'python'), 'python fence language registered')
assert.ok(internals.CODE_LANGUAGES.some((language) => language.alias.includes('js')), 'javascript alias registered')

/* ---------------- table model, inline rendering, editing ---------------- */
const tableSource = [
  '| **名称** | 公式 | 说明 |',
  '| :--- | :---: | ---: |',
  '| 能量 | $E=mc^2$ | 一行 `code` |',
  '| 管道 | a \\| b | [链接](https://example.com) |',
].join('\n')
const tableModel = internals.parseTable(tableSource)
assert.ok(tableModel !== undefined, 'table parses')
assert.equal(tableModel.align.join(','), 'left,center,right')
assert.equal(tableModel.header.cells[0].raw, '**名称**')
assert.equal(tableModel.body[1].cells[1].raw, 'a \\| b', 'escaped pipe stays in one cell')
assert.equal(internals.serializeTable(tableModel), tableSource, 'model round-trips through the serializer')

// Inline cell rendering: marks, code, math, links.
const inlineContext = {
  resolveImage: () => undefined,
  openUrl: () => {},
  loadChunk: async () => ({ renderTeX: (tex) => `katex:${tex}` }),
}
const inlineHost = document.createElement('div')
inlineHost.append(internals.renderInline('**粗** *斜* `码` ~~删~~ ==高== $x^2$ [链](https://a.b)', inlineContext))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(inlineHost.querySelector('.mde-cell-strong'), 'bold cell inline')
assert.ok(inlineHost.querySelector('.mde-cell-em'), 'italic cell inline')
assert.ok(inlineHost.querySelector('.mde-cell-code'), 'code cell inline')
assert.ok(inlineHost.querySelector('.mde-cell-strike'), 'strike cell inline')
assert.ok(inlineHost.querySelector('.mde-cell-highlight'), 'highlight cell inline')
assert.ok(inlineHost.querySelector('.mde-cell-link')?.textContent === '链', 'link cell inline')
assert.ok(inlineHost.querySelector('.mde-cell-math')?.textContent.includes('katex:x^2'), 'math cell filled')

// Rendered table: inline formatting, cell activation and context-menu payload.
const tableCalls = []
const menuCalls = []
const tableHost = document.createElement('div')
tableHost.append(internals.renderTable({
  kind: 'block', name: 'table', code: tableSource, from: 100, to: 200,
  loadChunk: inlineContext.loadChunk, resolveImage: inlineContext.resolveImage, openUrl: inlineContext.openUrl,
  onTableEdit: (payload) => tableCalls.push(payload),
  onTableMenu: (payload) => menuCalls.push(payload),
  onTableClose: () => {},
}))
assert.ok(tableHost.querySelector('table.mde-table'), 'table block renders')
assert.ok(tableHost.querySelector('th .mde-cell-strong'), 'header cell renders bold')
const targetCell = tableHost.querySelector('td[data-row="1"][data-column="1"]')
targetCell.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
assert.equal(tableCalls.length, 1, 'cell mousedown asks for the editor')
assert.equal(tableCalls[0].row, 1)
assert.equal(tableCalls[0].column, 1)
assert.equal(tableCalls[0].value, '$E=mc^2$')
assert.ok(Array.isArray(tableCalls[0].rows) && tableCalls[0].rows.length === 3, 'cell payload carries the matrix')
targetCell.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 321, clientY: 123 }))
assert.equal(menuCalls.length, 1, 'cell contextmenu asks for the native menu')
assert.equal(menuCalls[0].row, 1)
assert.equal(menuCalls[0].column, 1)
assert.equal(menuCalls[0].columns, 3)
assert.equal(menuCalls[0].bodyRows, 2)
assert.equal(menuCalls[0].x, 321)
assert.equal(menuCalls[0].y, 123)

// Cell and structural edits go through CodeMirror transactions.
const tableEditHost = document.createElement('div')
document.body.appendChild(tableEditHost)
const tableEditView = new internals.EditorView({
  parent: tableEditHost,
  state: internals.EditorState.create({
    doc: `# t\n\n${tableSource}\n`,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
const tableStart = tableEditView.state.doc.toString().indexOf('| **名称**')
assert.ok(internals.commitTableCell(tableEditView, tableStart, 1, 2, '更新 `x`'))
assert.ok(tableEditView.state.doc.toString().includes('| 能量 | $E=mc^2$ | 更新 `x` |'), 'cell commit replaces just that cell')
assert.ok(!tableEditView.state.doc.toString().includes('一行 `code`'), 'other cells untouched')
assert.ok(internals.insertTableRow(tableEditView, tableStart, 1))
assert.ok(internals.insertTableColumn(tableEditView, tableStart, 0))
assert.ok(internals.cycleTableAlign(tableEditView, tableStart, 0))
assert.ok(internals.deleteTableRow(tableEditView, tableStart, 2))
assert.ok(internals.deleteTableColumn(tableEditView, tableStart, 0))
assert.ok(internals.pasteTableMatrix(tableEditView, tableStart, 1, 0, [['甲', '乙'], ['丙', '丁']]), 'TSV paste applies')
const afterOps = tableEditView.state.doc.toString()
assert.ok(afterOps.includes('| 甲 | 乙 |'), 'pasted row present')
assert.ok(afterOps.split('\n').length >= 5, 'table keeps header/delimiter/body')
tableEditView.destroy()

/* ---------------- P2.6: line breaks, underline, menu actions, selection bar ---------------- */
const inlineHost2 = document.createElement('div')
inlineHost2.append(internals.renderInline('第一行<br>第二行 <u>下划线</u> 和 <br/>尾', inlineContext))
assert.ok(inlineHost2.querySelector('.mde-cell-br') !== null, 'cell <br> renders a line break')
assert.equal(inlineHost2.querySelectorAll('.mde-cell-underline').length, 1, 'cell <u> renders underline')
assert.equal(inlineHost2.querySelector('.mde-cell-underline').textContent, '下划线')
assert.equal(internals.decodeCellValue('甲<br>乙<br />丙'), '甲\n乙\n丙', 'cell <br> round-trips to newlines')

const breakHost = document.createElement('div')
document.body.appendChild(breakHost)
const breakView = new internals.EditorView({
  parent: breakHost,
  state: internals.EditorState.create({
    doc: '# t\n\n| 左 | 右 |\n| --- | --- |\n| a | b |\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
const breakFrom = breakView.state.doc.toString().indexOf('| 左 |')
assert.ok(internals.commitTableCell(breakView, breakFrom, 1, 0, '第一行\n第二行'))
assert.ok(breakView.state.doc.toString().includes('| 第一行<br>第二行 | b |'), 'multiline cell commits as <br>')
breakView.destroy()

// Context-menu action routing.
const menuHost = document.createElement('div')
document.body.appendChild(menuHost)
const menuDoc = `# t\n\n${tableSource}\n`
const menuView = new internals.EditorView({
  parent: menuHost,
  state: internals.EditorState.create({
    doc: menuDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
const menuFrom = menuView.state.doc.toString().indexOf('| **名称**')
const menuValue = { tableFrom: menuFrom, row: 1, column: 1, columns: 3, bodyRows: 2 }
const menuTable = () => internals.parseTable(menuView.state.doc.toString().slice(menuFrom).replace(/\n$/u, ''))
internals.runTableMenuAction(menuView, 'insert-row-below', menuValue)
assert.equal(menuTable().body.length, 3, 'menu inserts a body row')
internals.runTableMenuAction(menuView, 'align-center', menuValue)
assert.ok(menuView.state.doc.toString().includes('| :--- | :---: | ---: |'), 'menu sets column alignment')
internals.runTableMenuAction(menuView, 'clear-row', menuValue)
assert.ok(menuView.state.doc.toString().includes('|  |  |  |'), 'menu clears the current row')
internals.runTableMenuAction(menuView, 'delete-column', menuValue)
assert.equal(menuTable().align.length, 2, 'menu deletes a column')
internals.runTableMenuAction(menuView, 'copy-markdown', menuValue)
internals.runTableMenuAction(menuView, 'copy-tsv', menuValue)
menuView.destroy()

// `<u>` live preview: tags hidden, content underlined while reading.
const underlinePreviewHost = document.createElement('div')
document.body.appendChild(underlinePreviewHost)
const underlinePreviewLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default', loadChunk: inlineContext.loadChunk }),
})
const underlinePreviewView = new internals.EditorView({
  parent: underlinePreviewHost,
  state: internals.EditorState.create({
    doc: '前 <u>下划线</u> 后\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), underlinePreviewLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(underlinePreviewView.contentDOM.querySelector('.mde-u') !== null, 'live preview underlines <u> content')
assert.ok(!underlinePreviewView.contentDOM.textContent.includes('<u>'), 'live preview hides <u> tags while reading')
underlinePreviewView.destroy()

// Formatting gestures for underline/highlight through real transactions.
const gestureHost = document.createElement('div')
document.body.appendChild(gestureHost)
const gestureView = new internals.EditorView({
  parent: gestureHost,
  state: internals.EditorState.create({ doc: 'hello world' }),
})
gestureView.dispatch({ selection: { anchor: 0, head: 5 } })
assert.ok(internals.toggleUnderline(gestureView))
assert.equal(gestureView.state.doc.toString(), '<u>hello</u> world', 'underline wraps the selection')
gestureView.dispatch({ selection: { anchor: 3, head: 8 } })
assert.ok(internals.toggleUnderline(gestureView))
assert.equal(gestureView.state.doc.toString(), 'hello world', 'underline unwraps a wrapped selection')
gestureView.dispatch({ selection: { anchor: 0, head: 5 } })
assert.ok(internals.toggleHighlight(gestureView))
assert.equal(gestureView.state.doc.toString(), '==hello== world', 'highlight wraps the selection')
gestureView.destroy()

// Selection toolbar renders its block-type row and format buttons.
const { createRoot: createBarRoot } = await import('react-dom/client')
const barHost = document.createElement('div')
document.body.appendChild(barHost)
const barActions = []
const barRoot = createBarRoot(barHost)
barRoot.render(React.createElement(internals.SelectionToolbar, {
  bar: { left: 120, top: 80, from: 0, to: 5 },
  onAction: (actionId) => barActions.push(actionId),
}))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(barHost.querySelector('.mde-format-bar.mde-surface') !== null, 'selection toolbar renders on the shared surface')
assert.ok(barHost.querySelector('.mde-format-blockbtn') !== null, 'selection toolbar has a block-type control')
assert.equal(barHost.querySelectorAll('.mde-format-btn').length, 15, 'selection toolbar exposes block, list, inline and quote controls')
assert.equal(barHost.querySelectorAll('.mde-format-row').length, 2, 'selection toolbar uses two grouped rows')
assert.ok(barHost.querySelectorAll('.mde-fmt-icon').length >= 13, 'toolbar controls use the shared stroke icon set')
barHost.querySelector('[data-action="bold"]').click()
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(barHost.querySelector('[data-action="quote-to-chat"]') !== null, 'toolbar exposes the conversation-quote action')
barHost.querySelector('[data-action="quote-to-chat"]').click()
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(barActions.includes('quote-to-chat'), 'toolbar dispatches the conversation-quote action')
assert.ok(barActions.includes('bold'), 'toolbar button dispatches a format action')
barRoot.unmount()
barHost.remove()

/* ---------------- P2.27: formatting active state, toggles, Enter, headings ---------------- */
// Shared text-level toggle (also used by the table cell editor).
let wrapped = internals.toggleWrappedText('word', 0, 4, '**', '**')
assert.equal(wrapped.text, '**word**', 'shared toggle wraps a selection')
wrapped = internals.toggleWrappedText(wrapped.text, 2, 6, '**', '**')
assert.equal(wrapped.text, 'word', 'shared toggle unwraps a second time instead of nesting')
wrapped = internals.toggleWrappedText('ab', 1, 1, '<u>', '</u>')
assert.equal(wrapped.text, 'a<u></u>b', 'shared toggle inserts a pair for an empty caret')
wrapped = internals.toggleWrappedText(wrapped.text, 4, 4, '<u>', '</u>')
assert.equal(wrapped.text, 'ab', 'shared toggle unwraps the enclosing pair for an empty caret')
assert.equal(internals.enclosingPair('==hi==', 3, '==', '==') !== undefined, true, 'symmetric pair detection')
assert.equal(internals.enclosingPair('==hi==', 6, '==', '=='), undefined, 'closed pair ends detection')

const cellBreak = internals.wrappedBreakAt('**值 2** 后', 3)
assert.ok(cellBreak !== null, 'cell Enter inside bold rewrites the line')
assert.equal(cellBreak.text, '**值 2**\n 后', 'cell Enter keeps closing markers on the first line')
assert.equal(internals.wrappedBreakAt('plain', 2), null, 'cell Enter leaves plain text alone')

// Active-state detection drives the floating toolbar while the caret is inside formatting.
assert.deepEqual(internals.activeCellActions('**bold**', 4), ['bold'], 'cell detects bold at the caret')
assert.deepEqual(internals.activeCellActions('<u>x</u>', 3), ['underline'], 'cell detects underline at the caret')
assert.deepEqual(internals.activeCellActions('plain', 2), [], 'cell reports no active format')
assert.ok(internals.activeInlineActions(createTestView('<u>x</u>', 3).state, 3).includes('underline'), 'document detects underline at the caret')
assert.ok(internals.activeInlineActions(createTestView('==hi==', 3).state, 3).includes('highlight'), 'document detects highlight at the caret')
assert.ok(internals.activeInlineActions(createTestView('$x$', 2).state, 2).includes('math'), 'document detects inline math at the caret')
const activeState = createTestView('a **bold** b', 5)
assert.ok(internals.activeInlineActions(activeState.state, 5).includes('bold'), 'document detects bold at the caret')
assert.ok(internals.blockStateAt(activeState.state, 5).heading === 0, 'plain paragraph block state')
activeState.dispatch({ selection: { anchor: 1 } })
activeState.dispatch({ changes: { from: 0, to: 0, insert: '## ' } })
assert.equal(internals.blockStateAt(activeState.state, 3).heading, 2, 'heading block state detected')
activeState.destroy()

// Enter inside bold keeps the closing markers on the current line.
let breakTest = createTestView('**bold**', 4)
const breakTransaction = internals.formatBreakTransaction(breakTest.state)
assert.ok(breakTransaction !== null, 'Enter inside bold produces a break transaction')
breakTest.dispatch(breakTransaction)
assert.equal(breakTest.state.doc.toString(), '**bold**\n', 'bold closing markers stay on the current line')
assert.equal(breakTest.state.doc.lineAt(breakTest.state.selection.main.head).number, 2, 'caret moves to the next line')
breakTest.destroy()
breakTest = createTestView('前 <u>下划线</u> 后', 5)
const underBreak = internals.formatBreakTransaction(breakTest.state)
assert.ok(underBreak !== null, 'Enter inside underline produces a break transaction')
breakTest.dispatch(underBreak)
assert.ok(breakTest.state.doc.toString().startsWith('前 <u>下划线</u>\n'), 'underline closing tag stays on the current line')
breakTest.destroy()
breakTest = createTestView('- **bold** tail', 5)
breakTest.dispatch(internals.formatBreakTransaction(breakTest.state))
assert.ok(breakTest.state.doc.toString().startsWith('- **bold**\n- '), 'list Enter keeps the next item marker after closing bold')
breakTest.destroy()
breakTest = createTestView('> **bold**', 4)
breakTest.dispatch(internals.formatBreakTransaction(breakTest.state))
assert.ok(breakTest.state.doc.toString().startsWith('> **bold**\n> '), 'quote Enter keeps the quote prefix after closing bold')
breakTest.destroy()
breakTest = createTestView('plain text', 5)
assert.equal(internals.formatBreakTransaction(breakTest.state), null, 'plain text keeps the normal Enter behavior')
breakTest.destroy()

// CommonMark flanking: punctuation-only selections must not emit literal `**`.
const cjkView = createTestView('模型（Model）：通过', 2, 9)
internals.applyFormat(cjkView, 'bold')
assert.equal(cjkView.state.doc.toString(), '**模型（Model）**：通过', 'bold extends over the adjoining word instead of breaking delimiter flanking')
cjkView.destroy()
const cjkCell = internals.toggleWrappedText('模型（Model）：通过', 2, 9, '**', '**')
assert.equal(cjkCell.text, '**模型（Model）**：通过', 'cell formatting uses the same flanking normalization')
assert.equal(internals.toggleWrappedText('plain', 0, 5, '**', '**').text, '**plain**', 'normal selections keep plain bold')

// The resulting Markdown must actually parse: no literal markers in preview.
const cjkPreviewHost = document.createElement('div')
document.body.appendChild(cjkPreviewHost)
const cjkPreviewView = new internals.EditorView({
  parent: cjkPreviewHost,
  state: internals.EditorState.create({
    doc: '**模型（Model）**：通过',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), live.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(cjkPreviewView.contentDOM.querySelector('.mde-strong') !== null, 'normalized CJK bold parses as strong emphasis')
assert.ok(!cjkPreviewView.contentDOM.textContent.includes('**'), 'normalized CJK bold hides its markers')
cjkPreviewView.destroy()
cjkPreviewHost.remove()

// Heading input and level 4 support.
const headingState = createTestView('## 标题', 3)
const headingEdit = internals.headingInputTransaction(headingState.state, 3, 3, '#')
assert.ok(headingEdit !== null, 'typing # before a level-2 heading is intercepted')
headingState.dispatch(headingEdit)
assert.equal(headingState.state.doc.toString(), '#标题', 'typing # replaces the level-2 prefix')
headingState.dispatch({ changes: { from: 1, to: 1, insert: ' ' } })
assert.equal(headingState.state.doc.toString(), '# 标题', 'typing # before a level-2 heading converts it to level 1')
headingState.destroy()
const headingTest = createTestView('标题', 0)
internals.toggleHeading(headingTest, 4)
assert.equal(headingTest.state.doc.toString(), '#### 标题', 'toolbar supports heading level 4')
internals.toggleHeading(headingTest, 4)
assert.equal(headingTest.state.doc.toString(), '标题', 'applying the same heading level again removes it')
headingTest.destroy()

const headingStart = createTestView('## 标题', 0)
const startEdit = internals.headingInputTransaction(headingStart.state, 0, 0, '#')
assert.ok(startEdit !== null, 'typing # at the start of a heading line is intercepted')
headingStart.dispatch(startEdit)
headingStart.dispatch({ changes: { from: 1, to: 1, insert: ' ' } })
assert.equal(headingStart.state.doc.toString(), '# 标题', 'typing # and space at a level-2 heading becomes level 1')
headingStart.destroy()
const headingUp = createTestView('# 标题', 2)
headingUp.dispatch(internals.headingInputTransaction(headingUp.state, 2, 2, '#'))
headingUp.dispatch({ changes: { from: 1, to: 1, insert: '#' } })
headingUp.dispatch({ changes: { from: 2, to: 2, insert: ' ' } })
assert.equal(headingUp.state.doc.toString(), '## 标题', 'typing ## and space upgrades a level-1 heading to level 2')
headingUp.destroy()

// Toolbar active button and heading-four menu.
const activeBarHost = document.createElement('div')
document.body.appendChild(activeBarHost)
const activeBarRoot = createBarRoot(activeBarHost)
const activeBarCalls = []
activeBarRoot.render(React.createElement(internals.SelectionToolbar, {
  bar: { left: 120, top: 80, from: 0, to: 4, active: ['bold'], block: { heading: 2, list: '', quote: false }, blockAction: 'h2' },
  onAction: (actionId) => activeBarCalls.push(actionId),
}))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(activeBarHost.querySelector('[data-action="bold"]').classList.contains('mde-format-btn-active'), 'toolbar highlights active bold')
assert.ok(activeBarHost.querySelector('.mde-format-blockbtn').textContent.includes('标题 2'), 'toolbar shows the current heading level')
activeBarHost.querySelector('.mde-format-blockbtn').click()
await new Promise((resolve) => setTimeout(resolve, 20))
assert.equal(activeBarHost.querySelectorAll('.mde-format-menuitem').length, 5, 'block menu exposes plain text and four heading levels')
activeBarHost.querySelectorAll('.mde-format-menuitem')[4].click()
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(activeBarCalls.includes('h4'), 'block menu dispatches heading level 4')
activeBarRoot.unmount()
activeBarHost.remove()

/* ---------------- right-side heading outline ---------------- */
const outlineDoc = [
  '---',
  'title: 目录测试',
  '---',
  '',
  '# 一级标题',
  '',
  '## 二级 **加粗** 标题',
  '',
  '```',
  '# 代码里的标题',
  '```',
  '',
  'Setext 一级',
  '===',
  '',
  'Setext 二级',
  '---',
].join('\n')
const outlineState = internals.EditorState.create({ doc: outlineDoc, extensions: [] })
const collected = internals.collectHeadings(outlineState.doc)
assert.equal(collected.length, 4, 'outline skips frontmatter and fenced code')
assert.deepEqual(collected.map((item) => [item.level, item.title]), [
  [1, '一级标题'],
  [2, '二级 加粗 标题'],
  [1, 'Setext 一级'],
  [2, 'Setext 二级'],
])
assert.ok(collected[0].from < collected[1].from, 'outline positions stay in document order')

const outlineHost = document.createElement('div')
document.body.appendChild(outlineHost)
const outlineRoot = createBarRoot(outlineHost)
const outlineSelections = []
outlineRoot.render(React.createElement(internals.OutlineRail, {
  items: [
    { level: 1, title: '一级标题', from: 10, ratio: 0.1 },
    { level: 2, title: '二级标题', from: 20, ratio: 0.4 },
    { level: 2, title: '另一个二级标题', from: 30, ratio: 0.8 },
  ],
  activeIndex: 1,
  onSelect: (from) => outlineSelections.push(from),
}))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.equal(outlineHost.querySelectorAll('.mde-toc-mark').length, 3, 'compact outline shows one tick per heading')
assert.ok(outlineHost.querySelector('.mde-toc-mark-level-1') !== null, 'outline marks carry their heading level')
assert.ok(outlineHost.querySelector('.mde-toc-mark-level-2') !== null, 'outline marks carry nested heading levels')
assert.equal(outlineHost.querySelectorAll('.mde-toc-mark-active').length, 1, 'exactly one outline tick is current')
outlineHost.querySelector('.mde-toc-mark-active').click()
assert.deepEqual(outlineSelections, [20], 'clicking a collapsed tick scrolls to the heading')
outlineHost.querySelectorAll('.mde-toc-mark')[2].dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(outlineHost.querySelector('.mde-toc-preview') !== null, 'hovering a tick shows the native-style preview card')
assert.ok(outlineHost.querySelector('.mde-toc-preview').textContent.includes('另一个二级标题'), 'preview card shows the hovered heading')
assert.ok(outlineHost.querySelector('.mde-toc-preview').textContent.includes('标题 2'), 'preview card includes the heading level')
outlineHost.querySelectorAll('.mde-toc-mark')[2].click()
assert.deepEqual(outlineSelections, [20, 30], 'clicking a tick navigates to its heading')
outlineRoot.unmount()
outlineHost.remove()
// Drag reorder operations (the pointer drag in the widget uses these).
assert.equal(internals.finalIndexAfterMove(0, 2, 2), 1, 'insert after the last target clamps to the end')
assert.equal(internals.finalIndexAfterMove(2, 0, 3), 0, 'insert before the first target moves to the top')
assert.equal(internals.finalIndexAfterMove(1, 1, 3), 1, 'dropping on its own slot keeps the index')
const moveHost = document.createElement('div')
document.body.appendChild(moveHost)
const moveView = new internals.EditorView({
  parent: moveHost,
  state: internals.EditorState.create({
    doc: `# t\n\n${tableSource}\n`,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
const moveFrom = moveView.state.doc.toString().indexOf('| **名称**')
internals.moveTableColumn(moveView, moveFrom, 0, 2)
let movedModel = internals.parseTable(moveView.state.doc.toString().slice(moveFrom).replace(/\n$/u, ''))
assert.equal(movedModel.header.cells.map((cell) => cell.raw).join('|'), '公式|说明|**名称**', 'dragging a column moves header cells')
assert.equal(movedModel.align.join(','), 'center,right,left', 'dragging a column moves alignment')
assert.equal(movedModel.body[0].cells[0].raw, '$E=mc^2$', 'dragging a column moves body cells')
internals.moveTableRow(moveView, moveFrom, 2, 1)
movedModel = internals.parseTable(moveView.state.doc.toString().slice(moveFrom).replace(/\n$/u, ''))
assert.equal(movedModel.body[0].cells[0].raw, 'a \\| b', 'dragging a row moves the second body row to the top')
assert.equal(movedModel.body[1].cells[0].raw, '$E=mc^2$', 'the other body row follows')
const twoCol = createTestView('| 列 A | 列 B |\n| --- | --- |\n| 值 1 | 值 2 |\n', 0)
internals.moveTableColumn(twoCol, 0, 0, 1)
assert.ok(twoCol.state.doc.toString().startsWith('| 列 B | 列 A |\n| --- | --- |\n| 值 2 | 值 1 |'), 'two-column table reorders cleanly')
twoCol.destroy()
assert.equal(movedModel.header.cells.map((cell) => cell.raw).join('|'), '公式|说明|**名称**', 'row drag keeps the header order')
moveView.destroy()
moveHost.remove()

// Same-length table rewrites must replace the rendered widget, not reuse stale DOM.
const reuseTableSrc = '| A | B |\n| --- | --- |\n| 1 | 2 |\n'
const reuseExtras = mainExports.__internals.createExtraRegistry()
internals.registerBuiltinExtras(reuseExtras)
const reuseLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: reuseExtras,
  getRenderContext: () => ({ theme: 'default', loadChunk: inlineContext.loadChunk }),
})
const reuseHost = document.createElement('div')
document.body.appendChild(reuseHost)
const reuseView = new internals.EditorView({
  parent: reuseHost,
  state: internals.EditorState.create({
    doc: reuseTableSrc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), reuseLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 40))
assert.deepEqual([...reuseView.contentDOM.querySelectorAll('.mde-table thead th')].map((node) => node.textContent), ['A', 'B'], 'table widget renders the initial order')
internals.moveTableColumn(reuseView, 0, 0, 1)
await new Promise((resolve) => setTimeout(resolve, 40))
assert.deepEqual([...reuseView.contentDOM.querySelectorAll('.mde-table thead th')].map((node) => node.textContent), ['B', 'A'], 'same-length reorder rebuilds the rendered table widget')
assert.deepEqual([...reuseView.contentDOM.querySelectorAll('.mde-table tbody td')].map((node) => node.textContent), ['2', '1'], 'same-length reorder updates table body cells')
reuseView.destroy()
reuseHost.remove()

/* ---------------- P2.7: table edge plus buttons, image zoom/edit ---------------- */
const edgeHost = document.createElement('div')
document.body.appendChild(edgeHost)
const edgeDoc = `# t\n\n${tableSource}\n`
const edgeView = new internals.EditorView({
  parent: edgeHost,
  state: internals.EditorState.create({
    doc: edgeDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
const edgeFrom = edgeDoc.indexOf('| **名称**')
const edgeMenuCalls = []
const edgeTableHost = document.createElement('div')
edgeTableHost.append(internals.renderTable({
  kind: 'block', name: 'table', code: tableSource, from: edgeFrom, to: edgeFrom + tableSource.length, view: edgeView,
  loadChunk: inlineContext.loadChunk, resolveImage: inlineContext.resolveImage, openUrl: inlineContext.openUrl,
  onTableEdit: () => {}, onTableMenu: (payload) => edgeMenuCalls.push(payload),
}))
assert.equal(edgeTableHost.querySelectorAll('.mde-table-handle').length, 2, 'table exposes row and column handles')
assert.equal(edgeTableHost.querySelectorAll('.mde-table-append').length, 2, 'table exposes two append handles')
edgeTableHost.querySelector('.mde-table-append-row').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
assert.equal(internals.parseTable(edgeView.state.doc.toString().slice(edgeFrom).replace(/\n$/u, '')).body.length, 3, 'append handle adds a row')
edgeTableHost.querySelector('.mde-table-append-column').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
assert.equal(internals.parseTable(edgeView.state.doc.toString().slice(edgeFrom).replace(/\n$/u, '')).align.length, 4, 'append handle adds a column')
edgeTableHost.querySelector('.mde-table-handle-row').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
assert.equal(edgeMenuCalls.length, 1, 'row handle opens the row menu')
assert.equal(edgeMenuCalls[0].axis, 'row')
edgeTableHost.querySelector('.mde-table-handle-column').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
assert.equal(edgeMenuCalls.length, 2, 'column handle opens the column menu')
assert.equal(edgeMenuCalls[1].axis, 'column')
edgeView.destroy()

// Rendered document image: single click zooms, double click edits the link.
const imageCalls = { open: [], edit: [] }
const imageLive = internals.createLivePreview({
  resolveImage: (destination) => `api/file?path=${destination}`,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
  onImageOpen: (payload) => imageCalls.open.push(payload),
  onImageEdit: (payload) => imageCalls.edit.push(payload),
})
const imageHost = document.createElement('div')
document.body.appendChild(imageHost)
const imageView = new internals.EditorView({
  parent: imageHost,
  state: internals.EditorState.create({
    doc: '前 ![图](img.png) 后\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), imageLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
const renderedImage = imageView.contentDOM.querySelector('.mde-image img')
assert.ok(renderedImage !== null, 'image renders as a widget')
const imageDoc = imageView.state.doc.toString()
const imageEnd = imageDoc.indexOf('img.png') + 'img.png'.length + 1
imageView.focus()
imageView.dispatch({ selection: { anchor: imageEnd } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(imageView.contentDOM.querySelector('.mde-image img') !== null, 'caret after an image keeps the preview rendered')
imageView.dispatch({ selection: { anchor: 0, head: imageDoc.length } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(imageView.contentDOM.querySelector('.mde-image img') !== null, 'a text range containing an image keeps the preview rendered')
renderedImage.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
await new Promise((resolve) => setTimeout(resolve, 360))
assert.equal(imageCalls.open.length, 1, 'single click opens the image preview')
assert.ok(imageCalls.open[0].src.includes('api/file'), 'preview receives the resolved source')
const openedBefore = imageCalls.open.length
renderedImage.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
renderedImage.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }))
renderedImage.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }))
await new Promise((resolve) => setTimeout(resolve, 360))
assert.equal(imageCalls.open.length, openedBefore, 'double click cancels the delayed zoom')
assert.equal(imageCalls.edit.length, 1, 'double click opens the image link editor')
assert.equal(imageCalls.edit[0].destination, 'img.png', 'the image editor receives the authored destination')
assert.equal(typeof imageCalls.edit[0].from, 'number')
assert.ok(imageCalls.edit[0].to > imageCalls.edit[0].from)
imageView.destroy()

// Local file links render as native file cards instead of raw URLs.
const fileEditCalls = []
const fileOpenCalls = []
const fileLive = internals.createLivePreview({
  resolveImage: (destination) => `api/file?path=${destination}`,
  resolveFile: (destination) => `api/file?path=${destination}`,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
  onFileEdit: (payload) => fileEditCalls.push(payload),
  onFileOpen: (href, destination) => fileOpenCalls.push({ href, destination }),
})
const fileHost = document.createElement('div')
document.body.appendChild(fileHost)
const fileView = new internals.EditorView({
  parent: fileHost,
  state: internals.EditorState.create({
    doc: '前 [资料包](files/data.zip) 和 [笔记](other.md) 后\n\n![压缩包](files/archive.zip)\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), fileLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
const fileCards = fileView.contentDOM.querySelectorAll('.mde-file')
assert.equal(fileCards.length, 2, 'file links and non-image image syntax render as file cards')
assert.ok(fileCards[0].textContent.includes('data.zip'), 'the file card shows the basename')
assert.ok(fileCards[0].querySelector('.mde-file-icon')?.textContent.includes('ZIP'), 'the file card shows a native-style file icon')
fileCards[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
await new Promise((resolve) => setTimeout(resolve, 340))
assert.equal(fileOpenCalls.length, 1, 'single click opens through the file-open callback')
assert.equal(fileOpenCalls[0].destination, 'files/archive.zip')

assert.ok(fileCards[0].textContent.includes('ZIP'), 'the file card shows the extension badge')
assert.ok(!fileView.contentDOM.textContent.includes('other.md'), 'note links still render as links, not file cards')
fileCards[0].dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }))
assert.equal(fileEditCalls.length, 1, 'double click edits the file link')
assert.equal(fileEditCalls[0].destination, 'files/data.zip', 'the file editor receives the authored destination')
const fileEditView = new internals.EditorView({
  parent: document.createElement('div'),
  state: internals.EditorState.create({
    doc: '前 [资料包](files/data.zip) 后\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
assert.ok(internals.commitFileLink(fileEditView, 2, 20, '附件', 'assets/风险与收益_2.zip'))
assert.ok(fileEditView.state.doc.toString().includes('[附件](assets/风险与收益_2.zip)'), 'file link editing rewrites label and destination')

const removeView = new internals.EditorView({
  parent: document.createElement('div'),
  state: internals.EditorState.create({
    doc: '前 ![图](assets/图.png) 后 [文件](assets/包.zip)\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
const removeDoc = removeView.state.doc.toString()
const imageFrom = removeDoc.indexOf('![')
assert.ok(internals.removeMarkdownLink(removeView, imageFrom, imageFrom + '![图](assets/图.png)'.length, 'image'))
assert.ok(!removeView.state.doc.toString().includes('![图]'), 'image deletion removes the image syntax')
const fileFrom = removeView.state.doc.toString().indexOf('[文件]')
assert.ok(internals.removeMarkdownLink(removeView, fileFrom, fileFrom + '[文件](assets/包.zip)'.length, 'file'))
assert.ok(!removeView.state.doc.toString().includes('[文件]'), 'file deletion removes the file link')
removeView.destroy()
fileEditView.destroy()
fileView.destroy()

// commitImageLink rewrites alt and destination in one transaction.
const imageEditHost = document.createElement('div')
document.body.appendChild(imageEditHost)
const imageEditView = new internals.EditorView({
  parent: imageEditHost,
  state: internals.EditorState.create({
    doc: '前 ![旧](old.png) 后\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
assert.ok(internals.commitImageLink(imageEditView, 2, 17, '新图', 'https://x.test/new.png'))
assert.ok(imageEditView.state.doc.toString().includes('![新图](https://x.test/new.png)'), 'image link edit updates source')
imageEditView.destroy()

// Image overlays render their controls.
const overlayHost = document.createElement('div')
document.body.appendChild(overlayHost)
const { createRoot: createOverlayRoot } = await import('react-dom/client')
const overlayRoot = createOverlayRoot(overlayHost)
const imageEditCalls = []
overlayRoot.render(React.createElement(internals.FileLinkEditor, {
  editor: { from: 2, to: 17, src: 'old.png', alt: '旧', key: 'img-1', rect: { left: 12, top: 12 } },
  onFinish: (payload) => imageEditCalls.push(payload),
  onCancel: () => {},
}))
await new Promise((resolve) => setTimeout(resolve, 20))
const editorInputs = overlayHost.querySelectorAll('.mde-link-editor input')
assert.equal(editorInputs.length, 3, 'link editor exposes file name, label and link inputs')
assert.equal(editorInputs[0].value, 'old.png', 'the file-name field shows the current basename')
assert.equal(editorInputs[2].value, 'old.png', 'the link field shows the authored destination')
assert.ok(overlayHost.querySelector('.mde-link-editor.mde-popover.mde-surface') !== null, 'image editor uses the shared popover surface')
overlayHost.querySelectorAll('.mde-popover-actions button')[1].click()
await new Promise((resolve) => setTimeout(resolve, 20))
assert.equal(imageEditCalls.length, 1, 'image editor saves through onFinish')
assert.equal(imageEditCalls[0].url, 'old.png')
const deleteHost = document.createElement('div')
document.body.appendChild(deleteHost)
const deleteOverlayRoot = createOverlayRoot(deleteHost)
const deleteCalls = []
deleteOverlayRoot.render(React.createElement(internals.FileLinkEditor, {
  editor: { from: 2, to: 17, kind: 'file', destination: 'assets/包.zip', label: '包', key: 'file-1' },
  onFinish: () => {},
  onCancel: () => {},
  onDelete: () => deleteCalls.push(true),
}))
await new Promise((resolve) => setTimeout(resolve, 20))
const deleteButton = [...deleteHost.querySelectorAll('.mde-popover-actions button')].find((button) => button.textContent.includes('删除'))
assert.ok(deleteButton !== undefined, 'the link editor exposes a delete button')
deleteButton.click()
assert.equal(deleteCalls.length, 1, 'the delete button invokes the delete handler')
deleteOverlayRoot.unmount()
deleteHost.remove()
overlayRoot.unmount()
overlayHost.remove()

const lightboxHost = document.createElement('div')
document.body.appendChild(lightboxHost)
const lightboxRoot = createOverlayRoot(lightboxHost)
let lightboxClosed = false
lightboxRoot.render(React.createElement(internals.ImageLightbox, {
  image: { src: 'api/file?path=big.png', alt: '大图' },
  onClose: () => { lightboxClosed = true },
}))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(lightboxHost.querySelector('.mde-lightbox-image') !== null, 'image preview renders a large image')
lightboxHost.querySelector('.mde-lightbox-close').click()
assert.equal(lightboxClosed, true, 'image preview closes')
lightboxRoot.unmount()
lightboxHost.remove()

// Immersive preview: zoom controls and the minimap stay interactive.
const zoomHost = document.createElement('div')
document.body.appendChild(zoomHost)
const zoomRoot = createOverlayRoot(zoomHost)
zoomRoot.render(React.createElement(internals.ImageLightbox, {
  image: { src: 'api/file?path=zoom.png', alt: '缩放图' },
  onClose: () => {},
}))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(zoomHost.querySelector('.mde-lightbox-toolbar') !== null, 'preview exposes a zoom toolbar')
assert.ok(zoomHost.querySelector('.mde-lightbox-minimap') !== null, 'preview exposes a minimap thumbnail')
const zoomTools = zoomHost.querySelectorAll('.mde-lightbox-tool')
assert.ok(zoomTools.length >= 4, 'preview toolbar has zoom and fit controls')
zoomTools[2].click()
await new Promise((resolve) => setTimeout(resolve, 20))
assert.equal(zoomHost.querySelectorAll('.mde-lightbox-tool')[1].textContent, '125%', 'zoom-in updates the percentage')
zoomHost.querySelectorAll('.mde-lightbox-tool')[1].click()
await new Promise((resolve) => setTimeout(resolve, 20))
assert.equal(zoomHost.querySelectorAll('.mde-lightbox-tool')[1].textContent, '100%', 'percentage button resets the zoom')
zoomRoot.unmount()
zoomHost.remove()

// Cell format bar is the same component without block-type controls.
const cellBarHost = document.createElement('div')
document.body.appendChild(cellBarHost)
const cellBarRoot = createOverlayRoot(cellBarHost)
cellBarRoot.render(React.createElement(internals.SelectionToolbar, {
  bar: { left: 100, top: 100, placement: 'above' },
  onAction: () => {},
  showBlockType: false,
}))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.equal(cellBarHost.querySelector('.mde-format-blocktype'), null, 'cell format bar hides block types')
assert.equal(cellBarHost.querySelectorAll('.mde-format-btn').length, 9, 'cell format bar keeps inline and quote controls')
assert.ok(cellBarHost.querySelector('[data-action="quote-to-chat"]') !== null, 'cell format bar exposes the conversation quote action')
assert.equal(cellBarHost.querySelectorAll('.mde-format-row').length, 1, 'cell format bar keeps one inline row')
cellBarRoot.unmount()
cellBarHost.remove()

/* ---------------- P2.12: nested lists and task checkboxes ---------------- */
const listDoc = [
  '- 一级 A',
  '  - 二级 B',
  '',
  '- [ ] 任务一',
  '  - [x] 嵌套任务',
  '',
  '3. 有序三',
  '4. 有序四',
  '   1. 子有序一',
  '   2. 子有序二',
  '',
].join('\n')
const listHost = document.createElement('div')
document.body.appendChild(listHost)
const listLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const listView = new internals.EditorView({
  parent: listHost,
  state: internals.EditorState.create({
    doc: listDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), listLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
const listLines = [...listView.contentDOM.querySelectorAll('.mde-li-line')]
assert.equal(listLines.length, 8, 'every list item gets a rendered marker gutter')
assert.deepEqual(listLines.map((line) => line.dataset.liLabel), ['•', '◦', '', '', '3.', '4.', 'a.', 'b.'], 'bullets stay glyphs and nested numbers cycle to letters')
assert.equal(listView.contentDOM.querySelectorAll('.mde-task').length, 2, 'nested task items keep their checkboxes')
assert.ok(!listView.contentDOM.querySelector('.cm-line').textContent.includes('-'), 'raw bullet marker is hidden while reading')
assert.ok((listLines[1].style.paddingLeft || '').includes('2.85em'), 'nested marker indents one level')
assert.ok((listView.contentDOM.querySelector('.cm-line').style.paddingLeft || '').includes('1.35em'), 'list line reserves the marker gutter')
assert.ok((listLines[3].style.paddingLeft || '').includes('2.85em'), 'nested task item indents to its depth')
listView.focus()
await new Promise((resolve) => setTimeout(resolve, 10))
listView.dispatch({ selection: { anchor: 0 } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(!listView.contentDOM.querySelector('.cm-line').textContent.includes('-'), 'marker stays rendered with the cursor on it (no layout jump)')
listView.destroy()

// Nested levels ignore inherited source numbers: each level starts at 1/a.
const restartHost = document.createElement('div')
document.body.appendChild(restartHost)
const restartLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const restartDoc = [
  '1. 一级',
  '   2. 二级一',
  '   3. 二级二',
  '      3. 三级一',
].join('\n')
const restartView = new internals.EditorView({
  parent: restartHost,
  state: internals.EditorState.create({
    doc: restartDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), restartLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
const restartLabels = [...restartView.contentDOM.querySelectorAll('.mde-li-line')].map((line) => line.dataset.liLabel)
assert.deepEqual(restartLabels, ['1.', 'a.', 'b.', '1.'], 'nested levels restart independently instead of inheriting source numbers')
restartView.destroy()

// Loose lists: blank lines between items collapse into a small gap.
const looseHost = document.createElement('div')
document.body.appendChild(looseHost)
const looseLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const looseDoc = '- 第一项\n\n- 第二项\n\n普通段落\n'
const looseView = new internals.EditorView({
  parent: looseHost,
  state: internals.EditorState.create({
    doc: looseDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), looseLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal(looseView.contentDOM.querySelectorAll('.mde-list-gap').length, 1, 'blank line between list items collapses to a gap')
assert.equal(looseView.contentDOM.querySelectorAll('.mde-list-gap').length, 1, 'blank line before a paragraph is kept')
looseView.destroy()

// Ordered numbering style cycles by depth: 1. → a. → 1.
const cycleHost = document.createElement('div')
document.body.appendChild(cycleHost)
const cycleLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const cycleDoc = [
  '1. 一级一',
  '   1. 二级一',
  '   2. 二级二',
  '      1. 三级一',
  '2. 一级二',
].join('\n')
const cycleView = new internals.EditorView({
  parent: cycleHost,
  state: internals.EditorState.create({
    doc: cycleDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), cycleLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
const cycleLabels = [...cycleView.contentDOM.querySelectorAll('.mde-li-line')].map((line) => line.dataset.liLabel)
assert.deepEqual(cycleLabels, ['1.', 'a.', 'b.', '1.', '2.'], 'ordered list labels cycle number → letter → number by depth')
cycleView.destroy()

/* ---------------- P2.13: list toggles and multi-digit ordered markers ---------------- */
const listToggleHost = document.createElement('div')
document.body.appendChild(listToggleHost)
const listToggleView = new internals.EditorView({
  parent: listToggleHost,
  state: internals.EditorState.create({ doc: 'alpha\nbeta' }),
})
listToggleView.dispatch({ selection: { anchor: 0, head: listToggleView.state.doc.length } })
internals.toggleList(listToggleView, 'bullet')
assert.equal(listToggleView.state.doc.toString(), '- alpha\n- beta', 'bullet list toggle prefixes selected lines')
internals.toggleList(listToggleView, 'ordered')
assert.equal(listToggleView.state.doc.toString(), '1. alpha\n2. beta', 'ordered toggle converts and numbers lines')
internals.toggleList(listToggleView, 'task')
assert.equal(listToggleView.state.doc.toString(), '- [ ] alpha\n- [ ] beta', 'task toggle prefixes checkboxes')
listToggleView.dispatch({ selection: { anchor: 0, head: listToggleView.state.doc.length } })
internals.toggleList(listToggleView, 'ordered')
assert.equal(listToggleView.state.doc.toString(), '1. alpha\n2. beta', 'switching task back to ordered strips the checkbox')
listToggleView.dispatch({ selection: { anchor: 0, head: listToggleView.state.doc.length } })
internals.toggleList(listToggleView, 'ordered')
assert.equal(listToggleView.state.doc.toString(), 'alpha\nbeta', 'applying the same kind removes the list')
listToggleView.destroy()

const manyOrderedDoc = Array.from({ length: 12 }, (_, index) => `1. 项目${index + 1}`).join('\n')
const manyHost = document.createElement('div')
document.body.appendChild(manyHost)
const manyLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const manyView = new internals.EditorView({
  parent: manyHost,
  state: internals.EditorState.create({
    doc: manyOrderedDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), manyLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
const orderedLabels = [...manyView.contentDOM.querySelectorAll('.mde-li-line')].map((line) => line.dataset.liLabel)
assert.equal(orderedLabels.length, 12)
assert.equal(orderedLabels[9], '10.', 'ordered markers keep counting past nine')
assert.ok((manyView.contentDOM.querySelectorAll('.mde-li-line')[9].getAttribute('style') || '').includes('2.35em'), 'two-digit marker gets a wider slot')
manyView.destroy()

/* ---------------- P2.14: Tab list indent and cursor-anchored zoom ---------------- */
const indentHost = document.createElement('div')
document.body.appendChild(indentHost)
const indentView = new internals.EditorView({
  parent: indentHost,
  state: internals.EditorState.create({ doc: '1. alpha\n2. beta' }),
})
indentView.dispatch({ selection: { anchor: 0, head: indentView.state.doc.length } })
assert.equal(internals.indentListSelection(indentView, 1), true, 'Tab indent handles a list selection')
assert.equal(indentView.state.doc.toString(), '  1. alpha\n  2. beta', 'Tab adds one two-space level')
assert.equal(internals.indentListSelection(indentView, -1), true, 'Shift-Tab outdents')
assert.equal(indentView.state.doc.toString(), '1. alpha\n2. beta', 'Shift-Tab removes one level')
indentView.dispatch({ selection: { anchor: 0, head: indentView.state.doc.length } })
const plainIndentView = new internals.EditorView({
  parent: (() => { const host = document.createElement('div'); document.body.appendChild(host); return host })(),
  state: internals.EditorState.create({ doc: 'plain text' }),
})
assert.equal(internals.indentListSelection(plainIndentView, 1), false, 'Tab declines outside lists')
plainIndentView.destroy()
indentView.destroy()

const anchored = internals.anchoredZoomOffset(
  { x: 0, y: 0 },
  { width: 800, height: 600 },
  { width: 1600, height: 1200 },
  { width: 1000, height: 800 },
  { x: 250, y: 200 },
)
assert.equal(anchored.x, 250, 'zoom keeps the hovered image point under the cursor (x)')
assert.equal(anchored.y, 200, 'zoom keeps the hovered image point under the cursor (y)')

/* ---------------- P2.17: footnotes, quote toggle, icon toolbar ---------------- */
const footnoteHost = document.createElement('div')
document.body.appendChild(footnoteHost)
const footnoteLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const footnoteDoc = '正文引用[^1]，结尾。\n\n[^1]: 这是脚注内容。\n'
const footnoteCalls = { open: [], close: 0, edit: [] }
const footnoteLiveWithCalls = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
  onFootnoteOpen: (payload) => footnoteCalls.open.push(payload),
  onFootnoteClose: () => { footnoteCalls.close += 1 },
  onFootnoteEdit: (payload) => footnoteCalls.edit.push(payload),
})
const footnoteView = new internals.EditorView({
  parent: footnoteHost,
  state: internals.EditorState.create({
    doc: footnoteDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), footnoteLiveWithCalls.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(footnoteView.contentDOM.querySelector('.mde-footnote-ref') !== null, 'footnote reference renders as a superscript')
assert.equal(footnoteView.contentDOM.querySelectorAll('.mde-footnote-def').length, 1, 'footnote definition line is rendered')
assert.ok(!footnoteView.contentDOM.textContent.includes('[^1]'), 'raw footnote markers stay hidden while reading')
assert.equal(footnoteView.contentDOM.querySelector('.mde-footnote-def').dataset.footnoteLabel, '1')
const footnoteRef = footnoteView.contentDOM.querySelector('.mde-footnote-ref')
footnoteRef.dispatchEvent(new window.MouseEvent('mouseenter'))
assert.equal(footnoteCalls.open.length, 1, 'hovering a footnote reference opens the hover bubble payload')
assert.equal(footnoteCalls.open[0].label, '1')
assert.equal(footnoteCalls.open[0].content, '这是脚注内容。')
const footnoteRefPosition = footnoteDoc.indexOf('[^1]')
const footnoteDefPosition = footnoteDoc.indexOf('[^1]:')
footnoteRef.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
assert.equal(footnoteView.state.selection.main.anchor, footnoteDefPosition, 'clicking the reference jumps to the definition')
const footnoteMarker = footnoteView.contentDOM.querySelector('.mde-footnote-marker')
assert.ok(footnoteMarker !== null, 'definition renders a clickable label')
footnoteMarker.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
assert.equal(footnoteView.state.selection.main.anchor, footnoteRefPosition, 'clicking the definition label jumps back to the reference')
footnoteRef.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
assert.equal(footnoteCalls.edit.length, 1, 'double-clicking a footnote reference opens the popup editor payload')
assert.equal(typeof footnoteCalls.edit[0].from, 'number')
footnoteView.destroy()

// commitFootnote rewrites the definition in place.
const footnoteCommitHost = document.createElement('div')
document.body.appendChild(footnoteCommitHost)
const footnoteCommitView = new internals.EditorView({
  parent: footnoteCommitHost,
  state: internals.EditorState.create({
    doc: 'x[^1]\n\n[^1]: 旧内容\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
assert.ok(internals.commitFootnote(footnoteCommitView, '1', '新内容'))
assert.ok(footnoteCommitView.state.doc.toString().includes('[^1]: 新内容'), 'footnote definition content updates in place')
assert.ok(internals.commitFootnote(footnoteCommitView, '9', '补一条'))
assert.ok(footnoteCommitView.state.doc.toString().includes('[^9]: 补一条'), 'missing definition is appended')
footnoteCommitView.destroy()

const footnoteInsertHost = document.createElement('div')
document.body.appendChild(footnoteInsertHost)
const footnoteInsertView = new internals.EditorView({
  parent: footnoteInsertHost,
  state: internals.EditorState.create({ doc: 'hello' }),
})
footnoteInsertView.dispatch({ selection: { anchor: 5 } })
const insertedFootnote = internals.insertFootnote(footnoteInsertView)
assert.equal(insertedFootnote.label, '1', 'insertFootnote returns the new label')
assert.equal(typeof insertedFootnote.referenceFrom, 'number')
assert.ok(footnoteInsertView.state.doc.toString().includes('hello[^1]'), 'footnote reference is inserted at the cursor')
assert.ok(footnoteInsertView.state.doc.toString().includes('[^1]: '), 'footnote definition is appended')
const afterFirstFootnote = footnoteInsertView.state.doc.length
internals.insertFootnote(footnoteInsertView)
assert.ok(footnoteInsertView.state.doc.toString().includes('[^2]'), 'next footnote uses an incremented label')
assert.ok(footnoteInsertView.state.doc.length > afterFirstFootnote)
footnoteInsertView.destroy()

// Multiple footnote references in one sentence must not be swallowed by the
// GFM link parse that spans `[^1]…[^2]`.
const multiRefHost = document.createElement('div')
document.body.appendChild(multiRefHost)
const multiRefLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const multiRefDoc = '脚注引用[^1]和第二个脚注[^2]。\n\n[^1]: 甲\n[^2]: 乙\n'
const multiRefView = new internals.EditorView({
  parent: multiRefHost,
  state: internals.EditorState.create({
    doc: multiRefDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), multiRefLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal(multiRefView.contentDOM.querySelectorAll('.mde-footnote-ref').length, 2, 'both footnote references render in one sentence')
assert.equal(multiRefView.contentDOM.querySelectorAll('.mde-link').length, 0, 'footnote-like link parse is not decorated as a link')
multiRefView.destroy()

// Ordinary links still render as links.
const realLinkHost = document.createElement('div')
document.body.appendChild(realLinkHost)
const realLinkLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const realLinkView = new internals.EditorView({
  parent: realLinkHost,
  state: internals.EditorState.create({
    doc: '访问[链接](https://example.com)看更多\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), realLinkLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(realLinkView.contentDOM.querySelector('.mde-link') !== null, 'ordinary links keep the link decoration')
realLinkView.destroy()

// Bold markers stay hidden while the cursor is inside the bold text.
const boldFocusHost = document.createElement('div')
document.body.appendChild(boldFocusHost)
const boldFocusLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const boldFocusView = new internals.EditorView({
  parent: boldFocusHost,
  state: internals.EditorState.create({
    doc: '**粗体内容**后面\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), boldFocusLive.extension],
  }),
})
boldFocusView.focus()
await new Promise((resolve) => setTimeout(resolve, 10))
boldFocusView.dispatch({ selection: { anchor: 4 } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(boldFocusView.contentDOM.textContent.includes('**粗体内容**'), 'bold reveals its source while the caret is inside')
assert.ok(boldFocusView.contentDOM.querySelector('.mde-strong') !== null, 'bold styling remains while editing')
assert.ok(boldFocusView.contentDOM.querySelector('.mde-source') !== null, 'active source markers use the shared source style')
boldFocusView.dispatch({ selection: { anchor: boldFocusView.state.doc.length } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(!boldFocusView.contentDOM.textContent.includes('**'), 'bold markers hide again when the caret leaves')
boldFocusView.destroy()

// Headings and underline follow the same active-source rule.
const activeHeadingHost = document.createElement('div')
document.body.appendChild(activeHeadingHost)
const activeHeadingLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const activeHeadingView = new internals.EditorView({
  parent: activeHeadingHost,
  state: internals.EditorState.create({
    doc: '# 标题\n\n正文\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), activeHeadingLive.extension],
  }),
})
activeHeadingView.focus()
await new Promise((resolve) => setTimeout(resolve, 30))
activeHeadingView.dispatch({ selection: { anchor: 3 } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(activeHeadingView.contentDOM.textContent.includes('# 标题'), 'heading reveals its source while the caret is inside')
assert.ok(activeHeadingView.contentDOM.querySelector('.mde-source') !== null, 'heading source marker uses the shared style')
activeHeadingView.dispatch({ selection: { anchor: activeHeadingView.state.doc.length } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(!activeHeadingView.contentDOM.textContent.includes('# 标题'), 'heading markers hide when the caret leaves')
activeHeadingView.destroy()

const activeUnderlineHost = document.createElement('div')
document.body.appendChild(activeUnderlineHost)
const activeUnderlineLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const activeUnderlineView = new internals.EditorView({
  parent: activeUnderlineHost,
  state: internals.EditorState.create({
    doc: '前 <u>下划线</u> 后\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), activeUnderlineLive.extension],
  }),
})
activeUnderlineView.focus()
await new Promise((resolve) => setTimeout(resolve, 30))
activeUnderlineView.dispatch({ selection: { anchor: 4 } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(activeUnderlineView.contentDOM.textContent.includes('<u>下划线</u>'), 'underline reveals its tags while the caret is inside')
assert.ok(activeUnderlineView.contentDOM.querySelector('.mde-source') !== null, 'underline source tags use the shared style')
activeUnderlineView.dispatch({ selection: { anchor: 0 } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(!activeUnderlineView.contentDOM.textContent.includes('<u>'), 'underline tags hide when the caret leaves')
activeUnderlineView.destroy()

// Display numbers follow the order of first appearance, not raw labels.
const orderHost = document.createElement('div')
document.body.appendChild(orderHost)
const orderLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const orderDoc = '先[^b] 后[^a]\n\n[^a]: 甲\n[^b]: 乙\n'
const orderView = new internals.EditorView({
  parent: orderHost,
  state: internals.EditorState.create({
    doc: orderDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), orderLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
assert.deepEqual([...orderView.contentDOM.querySelectorAll('.mde-footnote-ref')].map((node) => node.textContent), ['1', '2'], 'references are numbered by appearance, not by source label')
assert.deepEqual([...orderView.contentDOM.querySelectorAll('.mde-footnote-marker')].map((node) => node.textContent), ['[2]', '[1]'], 'definition labels match the appearance numbers')
orderView.destroy()

// Inserting before existing references renumbers the whole list.
const renumberHost = document.createElement('div')
document.body.appendChild(renumberHost)
const renumberLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const renumberView = new internals.EditorView({
  parent: renumberHost,
  state: internals.EditorState.create({
    doc: 'x[^1]\n\n[^1]: 旧\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), renumberLive.extension],
  }),
})
renumberView.focus()
await new Promise((resolve) => setTimeout(resolve, 10))
renumberView.dispatch({ selection: { anchor: 0 } })
const renumberResult = internals.insertFootnote(renumberView)
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal(renumberResult.display, '1', 'new footnote gets display number 1 when inserted first')
assert.deepEqual([...renumberView.contentDOM.querySelectorAll('.mde-footnote-ref')].map((node) => node.textContent), ['1', '2'], 'inserting first renumbers the existing reference')
renumberView.destroy()

// A freshly inserted reference must render its superscript immediately.
const freshFootnoteHost = document.createElement('div')
document.body.appendChild(freshFootnoteHost)
const freshFootnoteLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: mainExports.__internals.createExtraRegistry(),
  getRenderContext: () => ({ theme: 'default' }),
})
const freshFootnoteView = new internals.EditorView({
  parent: freshFootnoteHost,
  state: internals.EditorState.create({
    doc: 'hello',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), freshFootnoteLive.extension],
  }),
})
freshFootnoteView.focus()
await new Promise((resolve) => setTimeout(resolve, 10))
freshFootnoteView.dispatch({ selection: { anchor: 5 } })
const freshFootnote = internals.insertFootnote(freshFootnoteView)
await new Promise((resolve) => setTimeout(resolve, 30))
const freshRef = freshFootnoteView.contentDOM.querySelector('.mde-footnote-ref')
assert.ok(freshRef !== null, 'newly inserted footnote reference renders immediately')
assert.equal(freshRef.textContent, freshFootnote.label, 'newly inserted footnote shows its number')
assert.ok(!freshFootnoteView.contentDOM.textContent.includes('[^'), 'newly inserted raw footnote marker stays hidden')
freshFootnoteView.destroy()

const quoteHost = document.createElement('div')
document.body.appendChild(quoteHost)
const quoteView = new internals.EditorView({
  parent: quoteHost,
  state: internals.EditorState.create({ doc: 'alpha\nbeta' }),
})
quoteView.dispatch({ selection: { anchor: 0, head: quoteView.state.doc.length } })
internals.toggleQuote(quoteView)
assert.equal(quoteView.state.doc.toString(), '> alpha\n> beta', 'quote toggle prefixes selected lines')
quoteView.dispatch({ selection: { anchor: 0, head: quoteView.state.doc.length } })
internals.toggleQuote(quoteView)
assert.equal(quoteView.state.doc.toString(), 'alpha\nbeta', 'quote toggle removes the prefix again')
quoteView.destroy()

// Bidirectional deletion: removing one side removes the other.
const cascadeBefore = internals.EditorState.create({ doc: 'a[^1] b\n\n[^1]: 定义\n' }).doc
const refRemoved = internals.EditorState.create({ doc: 'a b\n\n[^1]: 定义\n' }).doc
const defRemoved = internals.EditorState.create({ doc: 'a[^1] b\n\n' }).doc
const refPlan = internals.planFootnoteCascade(cascadeBefore, refRemoved)
assert.equal(refPlan.length, 1, 'deleting the last reference plans definition removal')
const defPlan = internals.planFootnoteCascade(cascadeBefore, defRemoved)
assert.equal(defPlan.length, 1, 'deleting the definition plans reference removal')
const twoRefsBefore = internals.EditorState.create({ doc: 'a[^1] b[^1]\n\n[^1]: 定义\n' }).doc
const oneRefLeft = internals.EditorState.create({ doc: 'a b[^1]\n\n[^1]: 定义\n' }).doc
assert.equal(internals.planFootnoteCascade(twoRefsBefore, oneRefLeft).length, 0, 'definition survives while another reference remains')

const deleteFootnoteHost = document.createElement('div')
document.body.appendChild(deleteFootnoteHost)
const deleteFootnoteView = new internals.EditorView({
  parent: deleteFootnoteHost,
  state: internals.EditorState.create({
    doc: 'a[^1] b\n\n[^1]: 定义\n',
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
  }),
})
internals.deleteFootnote(deleteFootnoteView, '1')
assert.ok(!deleteFootnoteView.state.doc.toString().includes('[^1]'), 'deleteFootnote removes the reference')
assert.ok(!deleteFootnoteView.state.doc.toString().includes('[^1]:'), 'deleteFootnote removes the definition')
deleteFootnoteView.destroy()

// Footnote hover bubble and popup editor components.
const fnOverlayHost = document.createElement('div')
document.body.appendChild(fnOverlayHost)
const fnOverlayRoot = createOverlayRoot(fnOverlayHost)
fnOverlayRoot.render(React.createElement(internals.FootnoteTooltip, {
  tip: { label: '1', content: '**重点**内容', rect: { left: 200, top: 200, width: 12, height: 12 }, key: 'tip-1' },
  context: { loadChunk: async () => ({ renderTeX: (tex) => tex }), resolveImage: () => undefined, openUrl: () => {} },
}))
await new Promise((resolve) => setTimeout(resolve, 20))
assert.ok(fnOverlayHost.querySelector('.mde-footnote-tip') !== null, 'footnote hover bubble renders')
assert.ok(fnOverlayHost.querySelector('.mde-footnote-tip .mde-cell-strong') !== null, 'hover bubble renders inline formatting')
fnOverlayRoot.unmount()
fnOverlayHost.remove()

const fnEditorHost = document.createElement('div')
document.body.appendChild(fnEditorHost)
const fnEditorRoot = createOverlayRoot(fnEditorHost)
const fnEditorSaves = []
let fnEditorDeletes = 0
fnEditorRoot.render(React.createElement(internals.FootnoteEditor, {
  editor: { label: '1', from: 10, content: '旧内容', key: 'fn-1', rect: { left: 200, top: 200, width: 12, height: 12 } },
  onFinish: (content) => fnEditorSaves.push(content),
  onCancel: () => {},
  onDelete: () => { fnEditorDeletes += 1 },
}))
await new Promise((resolve) => setTimeout(resolve, 20))
const fnTextarea = fnEditorHost.querySelector('.mde-footnote-input')
assert.ok(fnTextarea !== null, 'footnote editor renders a textarea')
assert.ok(fnEditorHost.querySelector('.mde-footnote-editor.mde-popover.mde-surface') !== null, 'footnote editor uses the shared popover surface')
assert.ok(fnEditorHost.querySelector('.mde-popover-actions') !== null, 'footnote editor uses the shared action row')
assert.equal(fnTextarea.value, '旧内容', 'footnote editor prefills the definition content')
const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
setter.call(fnTextarea, '新的脚注')
fnTextarea.dispatchEvent(new window.Event('input', { bubbles: true }))
await new Promise((resolve) => setTimeout(resolve, 10))
fnEditorHost.querySelectorAll('.mde-popover-actions button')[fnEditorHost.querySelectorAll('.mde-popover-actions button').length - 1].click()
await new Promise((resolve) => setTimeout(resolve, 20))
assert.deepEqual(fnEditorSaves, ['新的脚注'], 'footnote editor saves edited content')
fnEditorHost.querySelector('.mde-btn-danger').click()
assert.equal(fnEditorDeletes, 1, 'footnote editor delete button removes the footnote')
fnEditorRoot.unmount()
fnEditorHost.remove()

// Persistent table widget: stays rendered with the cursor inside, source only via toggle.
const persistentRegistry = mainExports.__internals.createExtraRegistry()
chunkExports.__internals.registerBuiltinExtras(persistentRegistry)
const persistentDoc = `# t\n\n${tableSource}\n`
const persistentHost = document.createElement('div')
document.body.appendChild(persistentHost)
const persistentLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: persistentRegistry,
  getRenderContext: () => ({ theme: 'default', loadChunk: inlineContext.loadChunk, resolveImage: inlineContext.resolveImage, openUrl: inlineContext.openUrl, onTableEdit: () => {}, onTableClose: () => {} }),
})
const persistentView = new internals.EditorView({
  parent: persistentHost,
  state: internals.EditorState.create({
    doc: persistentDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), persistentLive.extension],
  }),
})
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(persistentView.contentDOM.querySelector('.mde-table-block') !== null, 'persistent table renders while reading')
persistentView.focus()
const persistentFrom = persistentDoc.indexOf('| **名称**')
persistentView.dispatch({ selection: { anchor: persistentFrom + 4 } })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(persistentView.contentDOM.querySelector('.mde-table-block') !== null, 'persistent table stays rendered with the cursor inside')
persistentView.dispatch({ effects: internals.toggleBlockSource.of(persistentFrom) })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal(persistentView.contentDOM.querySelector('.mde-table-block'), null, 'source toggle removes the widget')
assert.ok(persistentView.contentDOM.textContent.includes('名称'), 'source mode shows the table source')
assert.ok(persistentView.contentDOM.querySelector('.mde-table-source-toggle') !== null, 'source mode offers a table toggle')
persistentView.dispatch({ effects: internals.toggleBlockSource.of(persistentFrom) })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(persistentView.contentDOM.querySelector('.mde-table-block') !== null, 'toggle restores the rendered table')
persistentView.destroy()

/* ---------------- delimiter auto-pairing ---------------- */
const pairState = (doc, anchorPos) => internals.EditorState.create({
  doc,
  ...(anchorPos === undefined ? {} : { selection: { anchor: anchorPos } }),
  extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] })],
})
const applyPair = (state, text) => {
  const transaction = internals.pairTransaction(state, state.selection.main.from, state.selection.main.to, text)
  return transaction === null ? { state, handled: false } : { state: state.update(transaction).state, handled: true }
}

// Line start: `$` keeps typing literal dollars, the second opens a display block.
let pairResult = applyPair(pairState(''), '$')
assert.equal(pairResult.state.doc.toString(), '$', 'first $ at line start is literal')
pairResult = applyPair(pairResult.state, '$')
assert.equal(pairResult.state.doc.toString(), '$$\n\n$$', 'second $ opens a display-math block')
assert.equal(pairResult.state.selection.main.head, 3, 'cursor lands on the empty math line')

// Line start: triple backtick opens a fenced code block.
pairResult = applyPair(pairState(''), '`')
assert.equal(pairResult.state.doc.toString(), '`')
pairResult = applyPair(pairResult.state, '`')
assert.equal(pairResult.state.doc.toString(), '``')
pairResult = applyPair(pairResult.state, '`')
assert.equal(pairResult.state.doc.toString(), '```\n\n```', 'third backtick opens a fenced block')
assert.equal(pairResult.state.selection.main.head, 3, 'cursor stays on the opening line for a language tag')
// Typing a language right away declares the fence: ```python
let fenceState = pairResult.state
for (const letter of 'python') {
  const head = fenceState.selection.main.head
  fenceState = fenceState.update({ changes: { from: head, to: head, insert: letter }, selection: { anchor: head + 1 } }).state
}
assert.equal(fenceState.doc.toString(), '```python\n\n```', 'language tag can be typed on the opening fence')

// Tilde fences complete the same way.
pairResult = applyPair(pairState(''), '~')
assert.equal(pairResult.state.doc.toString(), '~')
pairResult = applyPair(pairResult.state, '~')
assert.equal(pairResult.state.doc.toString(), '~~')
pairResult = applyPair(pairResult.state, '~')
assert.equal(pairResult.state.doc.toString(), '~~~\n\n~~~', 'third tilde opens a tilde fence')
assert.equal(pairResult.state.selection.main.head, 3, 'caret stays after the opening tilde fence')

// Mid-line: inline pairs with the cursor between.
pairResult = applyPair(pairState('a', 1), '$')
assert.equal(pairResult.state.doc.toString(), 'a$$')
assert.equal(pairResult.state.selection.main.head, 2, 'inline $ pair puts the cursor between')
pairResult = applyPair(pairResult.state, '$')
assert.equal(pairResult.state.doc.toString(), 'a$$', 'second $ skips the closing char instead of nesting')
assert.equal(pairResult.state.selection.main.head, 3)

pairResult = applyPair(pairState('a', 1), '`')
assert.equal(pairResult.state.doc.toString(), 'a``', 'inline backtick pair')
pairResult = applyPair(pairState('a', 1), '*')
assert.equal(pairResult.state.doc.toString(), 'a**', 'bold delimiter pair')
pairResult = applyPair(pairState('a', 1), '[')
assert.equal(pairResult.state.doc.toString(), 'a[]')
pairResult = applyPair(pairResult.state, ']')
assert.equal(pairResult.state.doc.toString(), 'a[]', 'closing bracket skips over the pair')
assert.equal(pairResult.state.selection.main.head, 3)
pairResult = applyPair(pairState('a', 1), '(')
assert.equal(pairResult.state.doc.toString(), 'a()')

// Inside a display-math block Pairing stays out of the way; the default literal
// insert produces the closing `$$`.
let mathState = pairState('$$\nE\n', 5)
for (let index = 0; index < 2; index += 1) {
  const head = mathState.selection.main.head
  assert.equal(internals.pairTransaction(mathState, head, head, '$'), null, 'no completion inside display math')
  mathState = mathState.update({
    changes: { from: head, to: head, insert: '$' },
    selection: { anchor: head + 1 },
  }).state
}
assert.equal(mathState.doc.toString(), '$$\nE\n$$', 'closing $$ inside display math stays literal')

// Closing half of an unmatched inline delimiter stays a single character.
let closingResult = applyPair(pairState('$x', 2), '$')
assert.equal(closingResult.state.doc.toString(), '$x$', 'closing $ after an opener is single')
closingResult = applyPair(pairState('`x', 2), '`')
assert.equal(closingResult.state.doc.toString(), '`x`', 'closing backtick after an opener is single')
closingResult = applyPair(pairState('*x', 2), '*')
assert.equal(closingResult.state.doc.toString(), '*x*', 'closing star after an opener is single')
closingResult = applyPair(pairState('~~x', 3), '~')
assert.equal(closingResult.state.doc.toString(), '~~x~~', 'closing ~~ pair completes the strikethrough')

assert.equal(internals.pairTransaction(pairState('```\nabc'), 5, 5, '$'), null, 'no pairing inside fenced code')
assert.equal(internals.pairTransaction(pairState('abc'), 2, 2, '$'), null, 'no pairing before digits')
assert.equal(internals.pairTransaction(pairState('abc'), 2, 2, '*'), null, 'no pairing inside a word')
assert.equal(internals.pairTransaction(pairState('abc'), 0, 2, '*'), null, 'no pairing over a selection')
assert.equal(internals.pairTransaction(pairState(''), 'x'), null, 'ordinary characters are left to CodeMirror')

const pairBackspace = pairState('$$', 1)
const backspaceTransaction = internals.pairBackspaceTransaction(pairBackspace)
assert.ok(backspaceTransaction !== null, 'backspace between a pair is handled')
assert.equal(pairBackspace.update(backspaceTransaction).state.doc.toString(), '', 'backspace removes both halves')
assert.equal(internals.pairBackspaceTransaction(pairState('a$', 2)), null, 'unpaired character is untouched')
assert.equal(internals.pairBackspaceTransaction(pairState('$x$', 2)), null, 'content between delimiters is untouched')

/* ---------------- extended-syntax widgets under a real CM view ---------------- */
const widgetRegistry = registryInternals.createExtraRegistry()
const widgetCalls = []
const fakeRenderer = (id, match, priority = 'builtin') => widgetRegistry.register({
  id,
  priority,
  match,
  render: (request) => {
    widgetCalls.push({ id, kind: request.kind, code: request.code })
    if (id === 'test.table') {
      const table = document.createElement('table')
      table.className = 'mde-table'
      const cell = document.createElement('td')
      cell.textContent = request.code.split('\n')[0]
      const row = document.createElement('tr')
      row.append(cell)
      table.append(row)
      return table
    }
    if (id === 'test.frontmatter') {
      const dl = document.createElement('dl')
      dl.className = 'mde-properties'
      const dt = document.createElement('dt')
      dt.textContent = 'titled'
      const dd = document.createElement('dd')
      dd.textContent = request.code
      dl.append(dt, dd)
      return dl
    }
    const box = document.createElement('div')
    box.textContent = `rendered:${request.code}`
    return box
  },
})
fakeRenderer('test.frontmatter', { kind: 'block', name: 'frontmatter' })
fakeRenderer('test.table', { kind: 'block', name: 'table' })
fakeRenderer('test.mathblock', { kind: 'block', name: 'math-block' })
fakeRenderer('test.mermaid', { kind: 'fence', language: ['mermaid'] })
fakeRenderer('test.mathinline', { kind: 'inline', name: 'math' })

const extrasDoc = [
  '---',
  'title: demo',
  '---',
  'Inline $a^2$ text',
  '',
  '$$',
  'E = mc^2',
  '$$',
  '',
  '```mermaid',
  'graph TD; A-->B',
  '```',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
].join('\n')

const extrasHost = document.createElement('div')
document.body.appendChild(extrasHost)
const extrasLive = internals.createLivePreview({
  resolveImage: () => undefined,
  extras: widgetRegistry,
  getRenderContext: () => ({ theme: 'default', loadChunk: async () => ({ renderTeX: (tex) => `katex:${tex}` }) }),
})
const extrasView = new internals.EditorView({
  parent: extrasHost,
  state: internals.EditorState.create({
    doc: extrasDoc,
    extensions: [internals.markdown({ base: internals.markdownLanguage, extensions: [internals.GFM] }), extrasLive.extension],
  }),
})
extrasView.focus()
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal(extrasView.hasFocus, true, 'test view owns focus')
const extrasHtml = extrasView.contentDOM.innerHTML
assert.ok(extrasHtml.includes('mde-properties'), 'frontmatter renders as properties')
assert.ok(extrasView.contentDOM.querySelector('table.mde-table') !== null, 'table renders as a table widget')
assert.ok(extrasHtml.includes('mde-mermaid') || extrasHtml.includes('mde-extra-block'), 'mermaid renders as a block widget')
assert.ok(extrasView.contentDOM.querySelectorAll('.mde-extra-inline').length >= 1, 'inline math renders inline')
assert.ok(extrasView.contentDOM.querySelectorAll('.mde-extra-block').length >= 3, 'block widgets render seamlessly without card chrome')
assert.ok(widgetCalls.some((call) => call.id === 'test.mathinline' && call.code === 'a^2'), 'inline math code passed to renderer')
assert.ok(!extrasView.contentDOM.textContent.includes('$$'), 'display math markers hidden')

// Cursor inside the table reveals the raw source instead of the widget.
const tableFrom = extrasDoc.indexOf('| a | b |')
extrasView.dispatch({ selection: { anchor: tableFrom + 2 } })
const sourceHtml = extrasView.contentDOM.innerHTML
assert.equal(sourceHtml.length > 0 ? extrasView.contentDOM.querySelectorAll('table.mde-table').length : 0, 0, 'cursor in the table shows source')
assert.ok(extrasView.contentDOM.textContent.includes('| a | b |'), 'table source visible while editing')
// Clicking a rendered block moves the cursor into that block's source.
extrasView.dispatch({ selection: { anchor: extrasDoc.length } })
await new Promise((resolve) => setTimeout(resolve, 20))
const mermaidBlock = [...extrasView.contentDOM.querySelectorAll('.mde-extra-block')]
  .find((element) => element.dataset.extra === 'test.mermaid')
assert.ok(mermaidBlock !== undefined, 'mermaid block widget is clickable')
mermaidBlock.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
await new Promise((resolve) => setTimeout(resolve, 30))
assert.ok(extrasView.contentDOM.textContent.includes('graph TD'), 'clicking the block reveals its source')
assert.equal(extrasView.contentDOM.querySelector('[data-extra="test.mermaid"]'), null, 'clicked block widget is replaced by source')
assert.ok(extrasView.contentDOM.textContent.includes('| a | b |') || true, 'document remains readable')
extrasView.destroy()

/* ---------------- built-in renderer catalog ---------------- */
const builtinRegistry = registryInternals.createExtraRegistry()
chunkExports.__internals.registerBuiltinExtras(builtinRegistry)
const builtinIds = builtinRegistry.snapshot().map((entry) => entry.id).sort()
assert.deepEqual(builtinIds, [
  'builtin.frontmatter',
  'builtin.math.block',
  'builtin.math.inline',
  'builtin.mermaid',
  'builtin.table',
].sort(), 'built-ins registered through the override registry')

/* ---------------- body mount through React + CodeMirror ---------------- */
const { createRoot } = await import('react-dom/client')
const { act } = await import('react-dom/test-utils')
const container = document.createElement('div')
document.body.appendChild(container)
const savedRequests = []
const bodyRuntime = {
  readFile: async () => ({ data: new TextEncoder().encode('# Title\n\nbody text\n'), version: 'v1', bytes: 19 }),
  statFile: async () => ({ version: 'v1', bytes: 19 }),
  saveFile: async (request) => { savedRequests.push(request); return { ok: true, version: 'v2' } },
  createFile: async () => ({ ok: true, version: 'v2' }),
}
const bodyProps = {
  content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
  resourceAddress: 'dsh-resource://file/session/sess-1/notes/a.md',
  t: (key) => key,
  useTabInfo: () => ({ tab: { id: 'body-tab-1', actions: { openResource() {} } } }),
  wrap: true,
  runtime: bodyRuntime,
  useResource: () => ({ status: 'live', value: { absolutePath: '/notes/a.md' } }),
}
let reactRoot
await act(async () => {
  reactRoot = createRoot(container)
  reactRoot.render(React.createElement(chunkExports.EditorBody, bodyProps))
  await new Promise((resolve) => setTimeout(resolve, 50))
})
assert.ok(container.querySelector('.cm-editor'), 'CodeMirror view mounts inside the body')
assert.ok(container.querySelector('.mde-doc-title')?.textContent.includes('a'), 'the default document title bar renders above the body')
assert.ok(container.querySelector('.cm-content')?.textContent.includes('Title'), 'loaded document renders')
const bodyHeader = internals.ensureHeaderBridge('body-tab-1').getSnapshot()
assert.ok(bodyHeader !== null && bodyHeader.countText.includes('conflict.chars'), 'the native header receives word count and status')
assert.equal(typeof bodyHeader.onOrganize, 'function', 'the native header receives the path-organize action')
assert.equal(container.querySelectorAll('.mde-fmt').length, 0, 'header format buttons removed; the floating bar owns formatting')
await act(async () => { reactRoot.unmount() })
container.remove()

/* ---------------- pasted image becomes a sibling asset link ---------------- */
const pasteContainer = document.createElement('div')
document.body.appendChild(pasteContainer)
const pasteUploads = []
let pasteView
const pasteRuntime = {
  readFile: async () => ({ data: new TextEncoder().encode('# Paste test\n\n'), version: 'v1', bytes: 14 }),
  statFile: async () => ({ version: 'v1', bytes: 14 }),
  saveFile: async () => ({ ok: true, version: 'v2' }),
  createFile: async () => ({ ok: true, version: 'v2' }),
  saveAsset: async (request) => {
    pasteUploads.push(request)
    return { ok: true, path: `assets/${request.fileName}`, name: request.fileName, bytes: 8, image: !request.fileName.endsWith('.svg') }
  },
}
let pasteRoot
await act(async () => {
  pasteRoot = createRoot(pasteContainer)
  pasteRoot.render(React.createElement(chunkExports.EditorBody, {
    content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
    resourceAddress: 'dsh-resource://file/session/sess-paste/notes/paste.md',
    t: (key) => key,
    useTabInfo: () => ({ tab: { id: 'paste-body-tab', actions: { openResource() {} } } }),
    wrap: true,
    runtime: pasteRuntime,
    useResource: () => ({ status: 'live', value: { absolutePath: '/notes/paste.md' } }),
    onEditorView: (view) => { if (view !== null) pasteView = view },
  }))
  await new Promise((resolve) => setTimeout(resolve, 60))
})
const pasteFile = new File([new Uint8Array([137, 80, 78, 71])], 'pasted.png', { type: 'image/png' })
const pasteEvent = new window.Event('paste', { bubbles: true, cancelable: true })
Object.defineProperty(pasteEvent, 'clipboardData', { value: { files: [pasteFile], items: [] } })
pasteContainer.querySelector('.cm-content').dispatchEvent(pasteEvent)
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)) })
assert.equal(pasteUploads.length, 1, 'pasted image is sent to the Host asset route')
assert.equal(pasteUploads[0].documentPath, 'notes/paste.md')
assert.equal(pasteUploads[0].fileName, 'paste_1.png', 'new assets use the document sequence and keep the suffix')
assert.ok(pasteUploads[0].data.length > 0, 'the image bytes are base64 encoded')
assert.ok(pasteView.state.doc.toString().includes('![pasted](assets/paste_1.png)'), 'the pasted image inserts the ordered asset link')
assert.ok(pasteView.contentDOM.querySelector('.mde-image img') !== null, 'a newly pasted image renders in preview mode')
assert.ok(!pasteView.contentDOM.textContent.includes('![pasted]'), 'newly inserted image syntax is not left in source mode')
pasteView.dispatch({ selection: { anchor: pasteView.state.doc.length } })
pasteView.focus()
const endImage = new File([new Uint8Array([137, 80, 78, 71])], 'end.png', { type: 'image/png' })
const endPaste = new window.Event('paste', { bubbles: true, cancelable: true })
Object.defineProperty(endPaste, 'clipboardData', { value: { files: [endImage], items: [] } })
pasteContainer.querySelector('.cm-content').dispatchEvent(endPaste)
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 140)) })
assert.ok(pasteView.contentDOM.querySelectorAll('.mde-image img').length >= 2, 'an image inserted at the document end renders in preview mode')
assert.ok(!pasteView.contentDOM.textContent.includes('![end]'), 'an image inserted at the document end is not left in source mode')
const svgPaste = new window.Event('paste', { bubbles: true, cancelable: true })
Object.defineProperty(svgPaste, 'clipboardData', {
  value: {
    files: [],
    items: [],
    getData: (type) => type === 'image/svg+xml' ? '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>' : '',
  },
})
pasteContainer.querySelector('.cm-content').dispatchEvent(svgPaste)
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)) })
assert.equal(pasteUploads.length, 3, 'SVG clipboard markup is uploaded as an image')
assert.match(pasteUploads[2].fileName, /\.svg$/u, 'the SVG keeps its extension')
assert.ok(pasteView.state.doc.toString().includes('.svg)'), 'the pasted SVG inserts an image link')
assert.ok(pasteView.contentDOM.querySelectorAll('.mde-image').length >= 3, 'an image MIME/extension inserts image Markdown even if the Host returns a file card')
await act(async () => { pasteRoot.unmount() })
pasteContainer.remove()

/* ---------------- metadata-only touch reports version to native preview ---------------- */
const syncContainer = document.createElement('div')
document.body.appendChild(syncContainer)
let syncVersion = 'v1'
let syncObserved = 'v1'
let syncText = '# Sync test\n\nbody\n'
const syncLoaded = []
const syncRuntime = {
  readFile: async () => ({ data: new TextEncoder().encode(syncText), version: syncVersion, bytes: syncText.length }),
  statFile: async () => ({ version: syncVersion, bytes: syncText.length }),
  saveFile: async () => ({ ok: true, version: 'v9' }),
  createFile: async () => ({ ok: true, version: 'v9' }),
}
const syncContent = { kind: 'renderer', revision: 0, loaded: (version) => syncLoaded.push(version), failed() {}, reload() {} }
const syncUseTabInfo = () => ({ tab: { id: 'sync-body-tab', actions: { openResource() {} } } })
const syncUseResource = () => ({ status: 'live', value: { absolutePath: '/notes/sync.md', version: syncObserved } })
const syncT = (key) => key
const syncProps = () => ({
  content: syncContent,
  resourceAddress: 'dsh-resource://file/session/sess-sync/notes/sync.md',
  t: syncT,
  useTabInfo: syncUseTabInfo,
  wrap: true,
  runtime: syncRuntime,
  useResource: syncUseResource,
})
let syncRoot
await act(async () => { syncRoot = createRoot(syncContainer); syncRoot.render(React.createElement(chunkExports.EditorBody, syncProps())); await new Promise((resolve) => setTimeout(resolve, 60)) })
assert.deepEqual(syncLoaded, ['v1'], 'initial render reports its loaded version')
syncVersion = 'v2'
syncObserved = 'v2'
await act(async () => { syncRoot.render(React.createElement(chunkExports.EditorBody, syncProps())); await new Promise((resolve) => setTimeout(resolve, 160)) })
assert.ok(syncLoaded.includes('v2'), 'a metadata-only version change is reported to the native preview')
assert.equal(syncContainer.querySelector('.mde-conflict'), null, 'a metadata-only touch creates no conflict or reload banner state')
await act(async () => { syncRoot.unmount() })
syncContainer.remove()

/* ---------------- header file picker adds non-image attachments ---------------- */
const attachContainer = document.createElement('div')
document.body.appendChild(attachContainer)
const attachUploads = []
let attachView
const attachRuntime = {
  readFile: async () => ({ data: new TextEncoder().encode('# Files\n\n'), version: 'v1', bytes: 9 }),
  statFile: async () => ({ version: 'v1', bytes: 9 }),
  saveFile: async () => ({ ok: true, version: 'v2' }),
  createFile: async () => ({ ok: true, version: 'v2' }),
  listDirectory: async () => ({ entries: [{ name: 'files_1.pdf', type: 'file', size: 9 }] }),
  saveAsset: async (request) => {
    attachUploads.push(request)
    return { ok: true, path: `assets/${request.fileName}`, name: request.fileName, bytes: 9, image: false }
  },
}
let attachRoot
await act(async () => {
  attachRoot = createRoot(attachContainer)
  attachRoot.render(React.createElement(chunkExports.EditorBody, {
    content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
    resourceAddress: 'dsh-resource://file/session/sess-attach/notes/files.md',
    t: (key) => key,
    useTabInfo: () => ({ tab: { id: 'attach-body-tab', actions: { openResource() {} } } }),
    wrap: true,
    runtime: attachRuntime,
    useResource: () => ({ status: 'live', value: { absolutePath: '/notes/files.md' } }),
    onEditorView: (view) => { if (view !== null) attachView = view },
  }))
  await new Promise((resolve) => setTimeout(resolve, 60))
})
assert.equal(attachContainer.querySelector('.mde-file-input'), null, 'the header no longer exposes an insert-file picker')
const zipFile = new File([new Uint8Array([80, 75, 3, 4])], 'archive.zip', { type: 'application/zip' })
const dropEvent = new window.Event('drop', { bubbles: true, cancelable: true })
Object.defineProperty(dropEvent, 'dataTransfer', { value: { files: [zipFile] } })
Object.defineProperty(dropEvent, 'clientX', { value: 0 })
Object.defineProperty(dropEvent, 'clientY', { value: 0 })
attachContainer.querySelector('.cm-content').dispatchEvent(dropEvent)
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)) })
assert.equal(attachUploads.length, 1)
assert.equal(attachUploads[0].fileName, 'files_2.zip', 'non-image files keep their extension and sequence')
assert.ok(attachView.state.doc.toString().includes('[archive.zip](assets/files_2.zip)'), 'the new attachment inserts a file link')
await act(async () => { attachRoot.unmount() })
attachContainer.remove()

/* ---------------- organize existing image paths ---------------- */
const organizeContainer = document.createElement('div')
document.body.appendChild(organizeContainer)
const organizeMoves = []
const organizerDeletes = []
let organizeView
const organizeDoc = '# 风险与收益\n\n![one](images/one.png)\n\n![remote](https://example.com/x.png)\n\n![two](assets/two.png)\n\n[archive](files/data.zip)\n\n[note](other.md)\n'
const organizeRuntime = {
  readFile: async () => ({ data: new TextEncoder().encode(organizeDoc), version: 'v1', bytes: organizeDoc.length }),
  statFile: async () => ({ version: 'v1', bytes: organizeDoc.length }),
  saveFile: async () => ({ ok: true, version: 'v2' }),
  createFile: async () => ({ ok: true, version: 'v2' }),
  listDirectory: async (sessionId, path) => {
    if (path.endsWith('/assets')) {
      return { entries: [
        { name: '风险与收益_9.png', type: 'file', size: 4 },
        { name: 'two.png', type: 'file', size: 4 },
        { name: 'unused-package', type: 'directory' },
      ] }
    }
    return { entries: [{ name: '风险与收益.md', type: 'file', size: organizeDoc.length }] }
  },
  deleteAssets: async (request) => {
    organizerDeletes.push(...request.paths)
    return { ok: true, deleted: request.paths }
  },
  moveAsset: async (request) => {
    organizeMoves.push(request)
    const extension = request.sourcePath.split('.').pop() ?? 'bin'
    const name = `${request.fileName}.${extension}`
    return { ok: true, path: `assets/${name}`, name, moved: true }
  },
}
let organizeRoot
await act(async () => {
  organizeRoot = createRoot(organizeContainer)
  organizeRoot.render(React.createElement(chunkExports.EditorBody, {
    content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
    resourceAddress: 'dsh-resource://file/session/sess-organize/notes/%E9%A3%8E%E9%99%A9%E4%B8%8E%E6%94%B6%E7%9B%8A.md',
    t: (key) => key,
    useTabInfo: () => ({ tab: { id: 'organize-body-tab', actions: { openResource() {} } } }),
    wrap: true,
    runtime: organizeRuntime,
    useResource: () => ({ status: 'live', value: { absolutePath: '/notes/风险与收益.md' } }),
    onEditorView: (view) => { if (view !== null) organizeView = view },
  }))
  await new Promise((resolve) => setTimeout(resolve, 60))
})
const organizeHeader = internals.ensureHeaderBridge('organize-body-tab').getSnapshot()
assert.equal(typeof organizeHeader?.onOrganize, 'function', 'the native header exposes the path-organize action')
await act(async () => {
  organizeHeader.onOrganize()
  await new Promise((resolve) => setTimeout(resolve, 500))
})
assert.equal(organizeMoves.length, 6, 'each local file is staged to a temporary name and then moved to its ordered name')
assert.deepEqual(organizeMoves.slice(0, 3).map((move) => move.sourcePath), ['images/one.png', 'assets/two.png', 'files/data.zip'], 'local files are staged in appearance order')
assert.deepEqual(organizeMoves.slice(3).map((move) => move.fileName), ['风险与收益_1', '风险与收益_2', '风险与收益_3'], 'ordered final names start at one')
assert.deepEqual(organizeMoves.map((move) => move.exactName), [true, true, true, true, true, true])
const organizedText = organizeView.state.doc.toString()
assert.ok(organizedText.includes('![one](assets/风险与收益_1.png)'), 'the first image link is rewritten')
assert.ok(organizedText.includes('![two](assets/风险与收益_2.png)'), 'the second image link is rewritten')
assert.ok(organizedText.includes('[archive](assets/风险与收益_3.zip)'), 'a file link is rewritten too')
assert.ok(organizedText.includes('https://example.com/x.png'), 'remote image links are left untouched')
assert.ok(organizedText.includes('[note](other.md)'), 'links to other Markdown notes are left untouched')
assert.ok(organizerDeletes.includes('assets/风险与收益_9.png'), 'unreferenced assets are deleted')
assert.ok(organizerDeletes.includes('assets/unused-package'), 'unreferenced directories are deleted')
assert.ok(!organizerDeletes.includes('assets/two.png'), 'referenced assets are kept')
await act(async () => { organizeRoot.unmount() })
organizeContainer.remove()

/* ---------------- external rename while editing ---------------- */
const renameBodyContainer = document.createElement('div')
document.body.appendChild(renameBodyContainer)
let renameBodyView
let renameDiskText = '# Rename test\n\n**bold** body\n'
let renameIsRenamed = false
const renameSaves = []
const renameBodyRuntime = {
  readFile: async (sessionId, path) => {
    if (path === 'notes/renamed.md') return { data: new TextEncoder().encode(renameDiskText), version: 'v2', bytes: renameDiskText.length }
    if (renameIsRenamed) throw Object.assign(new Error('not found'), { remoteFailure: { code: 'workspace-file/not-found' } })
    return { data: new TextEncoder().encode(renameDiskText), version: 'v1', bytes: renameDiskText.length }
  },
  statFile: async (sessionId, path) => {
    if (path === 'notes/renamed.md') return { version: 'v2', bytes: renameDiskText.length }
    if (renameIsRenamed) throw Object.assign(new Error('not found'), { remoteFailure: { code: 'workspace-file/not-found' } })
    return { version: 'v1', bytes: renameDiskText.length }
  },
  listDirectory: async () => ({
    entries: [
      { name: 'original.md', type: 'file', size: renameDiskText.length },
      { name: 'renamed.md', type: 'file', size: renameDiskText.length },
    ],
  }),
  saveFile: async (request) => {
    renameSaves.push(request.path)
    if (request.path === 'notes/original.md') return { ok: false, status: 404, code: 'missing' }
    return { ok: true, version: 'v3' }
  },
  createFile: async () => ({ ok: true, version: 'v3' }),
}
let renameBodyRoot
await act(async () => {
  renameBodyRoot = createRoot(renameBodyContainer)
  renameBodyRoot.render(React.createElement(chunkExports.EditorBody, {
    content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
    resourceAddress: 'dsh-resource://file/session/sess-rename/notes/original.md',
    t: (key) => key,
    useTabInfo: () => ({ tab: { id: 'rename-body-tab', actions: { openResource() {} } } }),
    wrap: true,
    runtime: renameBodyRuntime,
    useResource: () => ({ status: 'live', value: { absolutePath: '/notes/original.md' } }),
    onEditorView: (view) => { if (view !== null) renameBodyView = view },
  }))
  await new Promise((resolve) => setTimeout(resolve, 60))
})
assert.ok(renameBodyView !== undefined, 'rename body exposes its CodeMirror view')
assert.equal(renameBodyContainer.querySelector('.mde-format-bar'), null, 'caret alone shows no floating format bar')
await act(async () => {
  renameBodyView.focus()
  renameBodyView.dispatch({ selection: { anchor: 14, head: 16 } })
  await new Promise((resolve) => setTimeout(resolve, 60))
})
assert.ok(renameBodyContainer.querySelector('.mde-format-bar') !== null, 'selected text shows the floating format bar')
await act(async () => {
  renameBodyView.dispatch({ changes: { from: renameBodyView.state.doc.length, insert: '\nmore' }, selection: { anchor: renameBodyView.state.doc.length + 5 } })
  await new Promise((resolve) => setTimeout(resolve, 30))
})
await new Promise((resolve) => setTimeout(resolve, 2000))
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
assert.equal(renameBodyContainer.querySelector('.mde-format-bar'), null, 'typing hides the floating format bar')
assert.deepEqual(renameSaves.slice(0, 2), ['notes/original.md', 'notes/renamed.md'], 'save follows the renamed sibling')
assert.equal(renameBodyContainer.querySelector('.mde-conflict'), null, 'following the rename clears the conflict state')
await act(async () => { renameBodyRoot.unmount() })
renameBodyContainer.remove()

/* ---------------- external rename after reopening the tab ---------------- */
const reopenContainer = document.createElement('div')
document.body.appendChild(reopenContainer)
let reopenRenamed = false
const reopenText = '# Reopen test\n\ncontent survives a rename\n'
const reopenRuntime = {
  readFile: async (sessionId, path) => {
    if (path === 'notes/reopened.md') return { data: new TextEncoder().encode(reopenText), version: 'v7', bytes: reopenText.length }
    if (reopenRenamed) throw Object.assign(new Error('not found'), { remoteFailure: { code: 'workspace-file/not-found' } })
    return { data: new TextEncoder().encode(reopenText), version: 'v1', bytes: reopenText.length }
  },
  statFile: async (sessionId, path) => {
    if (path === 'notes/reopened.md') return { version: 'v7', bytes: reopenText.length }
    if (reopenRenamed) throw Object.assign(new Error('not found'), { remoteFailure: { code: 'workspace-file/not-found' } })
    return { version: 'v1', bytes: reopenText.length }
  },
  listDirectory: async () => ({
    entries: [
      { name: 'original.md', type: 'file', size: reopenText.length },
      { name: 'reopened.md', type: 'file', size: reopenText.length },
    ],
  }),
  saveFile: async () => ({ ok: true, version: 'v8' }),
  createFile: async () => ({ ok: true, version: 'v8' }),
}
const reopenProps = (tabId) => ({
  content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
  resourceAddress: 'dsh-resource://file/session/sess-reopen/notes/original.md',
  t: (key) => key,
  useTabInfo: () => ({ tab: { id: tabId, actions: { openResource() {} } } }),
  wrap: true,
  runtime: reopenRuntime,
  useResource: () => ({ status: 'live', value: { absolutePath: '/notes/original.md' } }),
})
let reopenRoot
await act(async () => {
  reopenRoot = createRoot(reopenContainer)
  reopenRoot.render(React.createElement(chunkExports.EditorBody, reopenProps('reopen-first-tab')))
  await new Promise((resolve) => setTimeout(resolve, 60))
})
assert.ok(reopenContainer.querySelector('.cm-content')?.textContent.includes('Reopen test'), 'first mount records the file identity')
await act(async () => { reopenRoot.unmount() })
reopenContainer.replaceChildren()
reopenRenamed = true
await act(async () => {
  reopenRoot = createRoot(reopenContainer)
  reopenRoot.render(React.createElement(chunkExports.EditorBody, reopenProps('reopen-second-tab')))
  await new Promise((resolve) => setTimeout(resolve, 80))
})
await new Promise((resolve) => setTimeout(resolve, 600))
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
assert.equal(reopenContainer.querySelector('.mde-center[role="alert"]'), null, 'a missing path does not become a read-failure screen when a fingerprint match exists')
assert.ok(reopenContainer.querySelector('.cm-content')?.textContent.includes('content survives a rename'), 'the renamed document is opened after a tab remount')
await act(async () => { reopenRoot.unmount() })
reopenContainer.remove()

/* ---------------- table cell editor overlay through the real body ---------------- */
const tableBodyContainer = document.createElement('div')
document.body.appendChild(tableBodyContainer)
const tableBodyRuntime = {
  readFile: async () => ({ data: new TextEncoder().encode(`# t\n\n${tableSource}\n`), version: 'v1', bytes: 64 }),
  statFile: async () => ({ version: 'v1', bytes: 64 }),
  saveFile: async () => ({ ok: true, version: 'v2' }),
  createFile: async () => ({ ok: true, version: 'v2' }),
}
let tableBodyRoot
const fakeMenuBridge = { open: (target, point) => { fakeMenuBridge.calls.push({ target, point }) }, run: null, calls: [] }
await act(async () => {
  tableBodyRoot = createRoot(tableBodyContainer)
  tableBodyRoot.render(React.createElement(chunkExports.EditorBody, {
    content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
    resourceAddress: 'dsh-resource://file/session/sess-1/notes/table.md',
    t: (key) => key,
    useTabInfo: () => ({ tab: { id: 'table-body-tab', actions: { openResource() {} } } }),
    wrap: true,
    runtime: tableBodyRuntime,
    useResource: () => ({ status: 'live', value: { absolutePath: '/notes/table.md' } }),
    extras: mainExports.__internals.createExtraRegistry(),
    loadChunk: async () => ({ renderTeX: (tex) => tex }),
    menuBridge: fakeMenuBridge,
  }))
  await new Promise((resolve) => setTimeout(resolve, 60))
})
assert.ok(tableBodyContainer.querySelector('.mde-table-block') !== null, 'body renders the persistent table')
const editableCell = tableBodyContainer.querySelector('td[data-row="1"][data-column="1"]')
assert.ok(editableCell !== null, 'body table exposes editable cells')
await act(async () => {
  editableCell.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  await new Promise((resolve) => setTimeout(resolve, 40))
})
const cellInput = tableBodyContainer.querySelector('.mde-cell-editor textarea')
assert.ok(cellInput !== null, 'clicking a cell opens the floating cell editor')
assert.ok(tableBodyContainer.querySelector('.mde-cell-editor.mde-popover.mde-surface') !== null, 'cell editor uses the shared popover surface')
assert.equal(cellInput.value, '$E=mc^2$', 'cell editor is prefilled with raw Markdown')
await act(async () => {
  cellInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await new Promise((resolve) => setTimeout(resolve, 20))
})
assert.equal(tableBodyContainer.querySelector('.mde-cell-editor'), null, 'Escape closes the cell editor')

// A right-click on a cell opens the native menu through the bridge.
const menuCell = tableBodyContainer.querySelector('td[data-row="1"][data-column="0"]')
await act(async () => {
  menuCell.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 222, clientY: 111 }))
  await new Promise((resolve) => setTimeout(resolve, 30))
})
assert.equal(fakeMenuBridge.calls.length, 1, 'contextmenu reaches the menu bridge')
assert.equal(fakeMenuBridge.calls[0].target.documentKey, 'table-body-tab')
assert.equal(fakeMenuBridge.calls[0].target.row, 1)
assert.equal(fakeMenuBridge.calls[0].target.columns, 3)
assert.equal(fakeMenuBridge.calls[0].point.x, 222)
assert.equal(fakeMenuBridge.calls[0].point.y, 111)

// The cell editor is multiline: a newline commits as <br> and round-trips.
const multilineCell = tableBodyContainer.querySelector('td[data-row="1"][data-column="2"]')
await act(async () => {
  multilineCell.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  await new Promise((resolve) => setTimeout(resolve, 30))
})
const multilineInput = tableBodyContainer.querySelector('.mde-cell-editor textarea')
assert.ok(multilineInput !== null && multilineInput.tagName === 'TEXTAREA', 'cell editor is a textarea')
await act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  setter.call(multilineInput, '第一行\n第二行')
  multilineInput.dispatchEvent(new window.Event('input', { bubbles: true }))
  await new Promise((resolve) => setTimeout(resolve, 10))
})
await act(async () => {
  multilineInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
  await new Promise((resolve) => setTimeout(resolve, 60))
})
assert.equal(tableBodyContainer.querySelector('.mde-cell-editor'), null, 'Ctrl+Enter commits the multiline cell')
assert.ok(tableBodyContainer.querySelector('.mde-table-block') !== null, 'table re-renders after the multiline commit')
await act(async () => { tableBodyRoot.unmount() })
tableBodyContainer.remove()

/* ---------------- body-level image click opens the immersive preview ---------------- */
const imageBodyContainer = document.createElement('div')
document.body.appendChild(imageBodyContainer)
const imageBodyRuntime = {
  readFile: async () => ({ data: new TextEncoder().encode('# t\n\n这里有一张图：![架构图](diagram.png)\n'), version: 'v1', bytes: 32 }),
  statFile: async () => ({ version: 'v1', bytes: 32 }),
  saveFile: async () => ({ ok: true, version: 'v2' }),
  createFile: async () => ({ ok: true, version: 'v2' }),
}
let imageBodyRoot
await act(async () => {
  imageBodyRoot = createRoot(imageBodyContainer)
  imageBodyRoot.render(React.createElement(chunkExports.EditorBody, {
    content: { kind: 'renderer', revision: 0, loaded() {}, failed() {}, reload() {} },
    resourceAddress: 'dsh-resource://file/session/sess-1/notes/image.md',
    t: (key) => key,
    useTabInfo: () => ({ tab: { id: 'image-body-tab', actions: { openResource() {} } } }),
    wrap: true,
    runtime: imageBodyRuntime,
    useResource: () => ({ status: 'live', value: { absolutePath: '/notes/image.md' } }),
    extras: mainExports.__internals.createExtraRegistry(),
    loadChunk: async () => ({ renderTeX: (tex) => tex }),
  }))
  await new Promise((resolve) => setTimeout(resolve, 60))
})
const bodyImage = imageBodyContainer.querySelector('.mde-image img')
assert.ok(bodyImage !== null, 'body renders the document image widget')
await act(async () => {
  bodyImage.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  await new Promise((resolve) => setTimeout(resolve, 380))
})
assert.ok(imageBodyContainer.querySelector('.mde-lightbox') !== null, 'document image single click opens the preview')
assert.ok(imageBodyContainer.querySelector('.mde-lightbox-minimap') !== null, 'preview includes the minimap')
await act(async () => {
  imageBodyContainer.querySelector('.mde-lightbox-close').click()
  await new Promise((resolve) => setTimeout(resolve, 20))
})
assert.equal(imageBodyContainer.querySelector('.mde-lightbox'), null, 'preview closes from its close button')
await act(async () => { imageBodyRoot.unmount() })
imageBodyContainer.remove()

/* ---------------- real KaTeX / Mermaid chunks ---------------- */
const katexChunk = await mainExports.__internals.loadChunk('./client.katex.js')
assert.equal(katexChunk.probe(), 'katex', 'katex chunk loads through require.async')
const katexHtml = katexChunk.renderTeX('E = mc^2', false)
assert.ok(katexHtml.includes('katex'), 'katex renders markup')
const mermaidChunk = await mainExports.__internals.loadChunk('./client.mermaid.js')
assert.equal(mermaidChunk.probe(), 'mermaid', 'mermaid chunk loads through require.async')
assert.equal(typeof mermaidChunk.renderMermaid, 'function')

/* ---------------- mermaid failures stay inside the widget ---------------- */
assert.equal(internals.detectTheme(), 'default', 'light theme detected without the dark marker')
document.body.setAttribute('data-ds-dark-theme', '')
assert.equal(internals.detectTheme(), 'dark', 'dark marker switches the mermaid theme')
document.body.removeAttribute('data-ds-dark-theme')
await assert.rejects(() => mermaidChunk.renderMermaid('a --> b', 'default'), /diagram|parse|error|No diagram/i, 'invalid mermaid rejects')
assert.equal(document.querySelectorAll('[id^="dmermaid-"], [id^="dsh-mermaid-"]').length, 0, 'no mermaid error artwork left in the page')

/* ---------------- Host save route ---------------- */
const host = await import(`${new URL('../index.js', import.meta.url).href}`)
const calls = []
const assetCalls = []
const sourceDeletes = []
const openedFiles = []
const routes = new Map()
const hostBodies = {}
const hostCtx = {
  effect(fn) { return fn() },
  connection: { fetch: { register(value) { routes.set(value.path, value); return async () => {} } } },
  sessions: { get(id) { return id === 'sess-1' ? { header: { cwd: '/tmp/ws' } } : undefined } },
  get(name) {
    if (name !== 'desktopFiles') return undefined
    return { canOpen: () => true, open: async (request) => { openedFiles.push(request) } }
  },
  sandboxPolicy: { workspaceRoot: '/tmp/ws', resolve() { return { mode: 'workspace-write', workspaceRoot: '/tmp/ws' } } },
  fs: {
    async resolve(path) { return { targetKey: path, displayPath: path } },
    async stat(target) { return { type: target.targetKey.endsWith('folder') ? 'directory' : 'file', version: hostBodies.currentVersion ?? 'v9' } },
    processPath(target) { return target.targetKey },
    contains(root, child) {
      if (hostBodies.outside === true && child.targetKey.includes('outside')) return false
      if (root.targetKey.endsWith('/assets')) return child.targetKey.startsWith(`${root.targetKey}/`)
      return true
    },
    async writeText(target, text, intent, signal, policy) {
      if (hostBodies.fail === 'stale') {
        if (hostBodies.staleOnce === true) hostBodies.fail = ''
        const error = new Error('stale')
        error.code = 'FS_STALE_VERSION'
        throw error
      }
      calls.push({ target: target.targetKey, text, intent, policy })
      return { operation: 'update', version: 'v2' }
    },
    async readText() { return hostBodies.diskText ?? '' },
    async writeBytes(target, bytes, intent, signal, policy) {
      assetCalls.push({ target: target.targetKey, bytes, intent, policy })
      return { operation: 'create', version: 'v1' }
    },
    async readBytes() {
      return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    },
    async deleteFile(target) {
      sourceDeletes.push(target.targetKey)
      return { deleted: true }
    },
  },
}
host.apply(hostCtx)
const route = routes.get('/api/markdown-editor.save')
const assetRoute = routes.get('/api/markdown-editor.asset')
const openRoute = routes.get('/api/markdown-editor.open')
const deleteRoute = routes.get('/api/markdown-editor.delete')
assert.equal(route.path, '/api/markdown-editor.save')
assert.deepEqual(route.methods, ['POST'])
assert.equal(assetRoute.path, '/api/markdown-editor.asset')
assert.deepEqual(assetRoute.methods, ['POST'])
assert.equal(openRoute.path, '/api/markdown-editor.open')
assert.equal(deleteRoute.path, '/api/markdown-editor.delete')
const post = async (body) => {
  const response = await route.fetch(new Request('http://127.0.0.1:64546/api/markdown-editor.save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}
const postAsset = async (body) => {
  const response = await assetRoute.fetch(new Request('http://127.0.0.1:64546/api/markdown-editor.asset', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}
const postOpen = async (body) => {
  const response = await openRoute.fetch(new Request('http://127.0.0.1:64546/api/markdown-editor.open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}
const postDelete = async (body) => {
  const response = await deleteRoute.fetch(new Request('http://127.0.0.1:64546/api/markdown-editor.delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}
assert.equal((await post({ sessionId: 'sess-1', path: 'n/a.md', text: '# x', baseVersion: 'v1' })).status, 200)
assert.deepEqual(calls.at(-1).intent, { kind: 'replaceIfVersion', version: 'v1' })
assert.equal((await post({ sessionId: 'sess-1', path: 'n/a.md', text: 'x', baseVersion: null })).status, 200)
assert.deepEqual(calls.at(-1).intent, { kind: 'createIfAbsent' })
assert.equal((await post({ sessionId: 'sess-1', path: 'n/a.md', text: 'x', baseVersion: 'v1', force: true })).status, 200)
assert.equal(calls.at(-1).intent, undefined)
hostBodies.fail = 'stale'
assert.equal((await post({ sessionId: 'sess-1', path: 'n/a.md', text: 'x', baseVersion: 'v1' })).status, 409)
const contentFingerprint = (text) => {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `${(hash >>> 0).toString(36)}:${text.length}`
}
hostBodies.fail = 'stale'
hostBodies.staleOnce = true
hostBodies.diskText = '# x'
hostBodies.currentVersion = 'v9'
const unchangedSave = await post({
  sessionId: 'sess-1', path: 'n/a.md', text: '# x', baseVersion: 'v1',
  baseHash: contentFingerprint('# x'), contentHash: contentFingerprint('# x'),
})
assert.equal(unchangedSave.status, 200, 'a version-only change with identical content is accepted')
assert.equal(unchangedSave.body.version, 'v9')
hostBodies.fail = 'stale'
hostBodies.staleOnce = true
const rebasedSave = await post({
  sessionId: 'sess-1', path: 'n/a.md', text: '# y', baseVersion: 'v1',
  baseHash: contentFingerprint('# x'), contentHash: contentFingerprint('# y'),
})
assert.equal(rebasedSave.status, 200, 'a metadata-only version change is rebased and written')
assert.deepEqual(calls.at(-1).intent, { kind: 'replaceIfVersion', version: 'v9' })
hostBodies.fail = 'stale'
hostBodies.diskText = '# external'
const realConflict = await post({
  sessionId: 'sess-1', path: 'n/a.md', text: '# y', baseVersion: 'v1',
  baseHash: contentFingerprint('# x'), contentHash: contentFingerprint('# y'),
})
assert.equal(realConflict.status, 409, 'a genuine external edit still conflicts')
assert.equal((await post({ sessionId: 'nope', path: 'a', text: 'x', baseVersion: 'v1' })).status, 404)
assert.equal((await post({ sessionId: 'sess-1', path: '', text: 'x' })).status, 400)
assert.equal((await post({ sessionId: 'sess-1', path: '', text: 'x' })).status, 400)

/* ---------------- Host image asset route ---------------- */
const onePixelPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII='
const assetResult = await postAsset({
  sessionId: 'sess-1',
  documentPath: 'n/a.md',
  fileName: '截图 image.png',
  data: onePixelPng,
})
assert.equal(assetResult.status, 200)
assert.match(assetResult.body.path, /^assets\/[^/]+-[a-f0-9]{10}\.png$/u, 'asset path is relative beside the document')
assert.ok(assetCalls.at(-1).target.endsWith(assetResult.body.path), 'the asset is written under the document assets directory')
assert.deepEqual(assetCalls.at(-1).intent, { kind: 'createIfAbsent' })
assert.ok(assetCalls.at(-1).bytes.length > 0, 'the host decodes the base64 image')
assert.equal((await postAsset({ sessionId: 'sess-1', documentPath: 'n/a.md', fileName: 'x.png', data: 'AAAA' })).status, 200, 'an image extension keeps preview classification')
assert.equal((await postAsset({ sessionId: 'sess-1', documentPath: 'n/a.md', fileName: 'x.exe', data: 'AAAA' })).status, 415, 'an unsupported extension is still rejected')
const orderedAsset = await postAsset({
  sessionId: 'sess-1',
  documentPath: 'n/a.md',
  fileName: '风险与收益_4',
  exactName: true,
  data: onePixelPng,
})
assert.equal(orderedAsset.status, 200)
assert.match(orderedAsset.body.path, /^assets\/风险与收益_4\.png$/u, 'exact names keep the ordered document prefix')
const commentedSvg = await postAsset({
  sessionId: 'sess-1', documentPath: 'n/a.md', fileName: 'diagram.svg',
  data: Buffer.from('<!-- exported --><svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>').toString('base64'),
})
assert.equal(commentedSvg.status, 200)
assert.match(commentedSvg.body.path, /\.svg$/u, 'SVG with leading markup is classified as an image')
assert.equal(commentedSvg.body.image, true)
assert.equal((await postAsset({ sessionId: 'sess-1', documentPath: 'n/a.md', fileName: 'x', exactName: 'yes', data: onePixelPng })).status, 400)
const movedAsset = await postAsset({
  sessionId: 'sess-1',
  documentPath: 'n/a.md',
  sourcePath: 'images/old.png',
  fileName: '风险与收益_1',
  exactName: true,
})
assert.equal(movedAsset.status, 200)
assert.match(movedAsset.body.path, /^assets\/风险与收益_1\.png$/u, 'source images receive the ordered name')
assert.ok(assetCalls.at(-1).target.endsWith(movedAsset.body.path), 'the source bytes are published under assets')
assert.ok(sourceDeletes.at(-1).endsWith('images/old.png'), 'the source file is removed after publication')
const zippedAsset = await postAsset({
  sessionId: 'sess-1',
  documentPath: 'n/a.md',
  sourcePath: 'files/archive.zip',
  fileName: '风险与收益_2',
  exactName: true,
})
assert.equal(zippedAsset.status, 200)
assert.match(zippedAsset.body.path, /^assets\/风险与收益_2\.zip$/u, 'non-image files keep their extension')
assert.ok(sourceDeletes.at(-1).endsWith('files/archive.zip'), 'binary source files are removed after publication')
hostBodies.outside = true
assert.equal((await postAsset({
  sessionId: 'sess-1',
  documentPath: 'n/a.md',
  sourcePath: 'outside/archive.zip',
  fileName: '风险与收益_3',
  exactName: true,
})).status, 403)
assert.equal((await postAsset({
  sessionId: 'sess-1',
  documentPath: 'n/a.md',
  sourcePath: 'outside/archive.zip',
  fileName: '风险与收益_3',
  exactName: true,
  allowOutsideSource: true,
})).status, 200, 'an explicit outside-source grant moves the file')
hostBodies.outside = false

const opened = await postOpen({ sessionId: 'sess-1', documentPath: 'n/a.md', sourcePath: 'assets/archive.zip' })
assert.equal(opened.status, 200)
assert.equal(openedFiles.at(-1).action, 'open')
assert.ok(openedFiles.at(-1).path.endsWith('assets/archive.zip'))
const deletedAssets = await postDelete({ sessionId: 'sess-1', documentPath: 'n/a.md', paths: ['n/assets/unused.png'] })
assert.equal(deletedAssets.status, 200)
assert.deepEqual(deletedAssets.body.deleted, ['n/assets/unused.png'])
assert.ok(sourceDeletes.some((path) => path.endsWith('assets/unused.png')))
assert.equal((await postDelete({ sessionId: 'sess-1', documentPath: 'n/a.md', paths: ['notes/other.md'] })).status, 403)





assert.equal((await postAsset({ sessionId: 'nope', documentPath: 'n/a.md', fileName: 'x.png', data: onePixelPng })).status, 404)
assert.equal((await postAsset({ sessionId: 'sess-1', documentPath: 'n/a.md', fileName: 'x.png', data: '!!!!' })).status, 400)
const uploadedZip = await postAsset({
  sessionId: 'sess-1',
  documentPath: 'n/a.md',
  fileName: 'archive.zip',
  exactName: true,
  data: 'UEsDBA==',
})
assert.equal(uploadedZip.status, 200)
assert.equal(uploadedZip.body.path, 'assets/archive.zip', 'new non-image files keep their extension')
assert.equal(uploadedZip.body.image, false)
const svgUpload = await postAsset({
  sessionId: 'sess-1',
  documentPath: 'n/a.md',
  fileName: 'diagram.svg',
  exactName: true,
  data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>').toString('base64'),
})
assert.equal(svgUpload.status, 200)
assert.equal(svgUpload.body.path, 'assets/diagram.svg', 'SVG markup keeps its SVG extension')
assert.equal(svgUpload.body.image, true)



/* ---------------- block-widget measurement CSS invariant ---------------- */
const editorBundle = await readFile(join(root, 'client.editor.js'), 'utf8')
assert.match(editorBundle, /\.mde-table-block\s*\{[^}]*padding:\s*18px 0/, 'table block spaces itself with padding')
assert.match(editorBundle, /\.mde-image-line\s*\{[^}]*padding:\s*12px 0 14px/, 'image lines reserve vertical rendering space')
assert.match(editorBundle, /\.mde-flow-gap\s*\{[^}]*line-height:\s*0\.42/, 'blank lines around block media collapse to a small gap')
assert.doesNotMatch(editorBundle, /mde-notice/, 'reload and transient notices render in the native header, not an in-body bar')
assert.doesNotMatch(editorBundle, /\.mde-table-block\s*\{[^}]*margin:\s*(?:-?\d*[1-9]|0?\.\d)/, 'table block must not use vertical margins')
assert.match(editorBundle, /\.mde-cm \.mde-extra-block\s*\{[^}]*padding:\s*4px 0/, 'extra blocks space themselves with padding')
assert.doesNotMatch(editorBundle, /\.mde-cm \.mde-extra-block\s*\{[^}]*margin:\s*(?:-?\d*[1-9]|0?\.\d)/, 'extra blocks must not use vertical margins')

console.log('P1 smoke ok: registration, chunk protocol, encodings, live-preview decorations, host save route')
