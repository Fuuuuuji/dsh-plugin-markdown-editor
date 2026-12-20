/**
 * Browser half entry: registers the `.md` document renderer and boots the
 * CodeMirror editor lazily.
 *
 * The document renderer metadata must exist at activation, but the editor
 * itself is larger than the rest of this plugin, so it lives in the
 * package-local chunk `client.editor.js` and is loaded with
 * `require.async('./client.editor.js')` the first time a Markdown tab opens.
 */
import { Component, createElement as h, useEffect, useState, useSyncExternalStore } from 'react'
import { EN, ZH } from './copy.js'
import { createExtraRegistry } from './extras.js'
import { createRuntime } from './runtime.js'
import { ensureHeaderBridge } from './header.js'

/** Document renderer identity, also the keyed document slot key. */
export const DOC_ID = '@local/dsh-plugin-markdown-editor/live'
/** Locale namespace of this plugin. */
export const NS = 'markdownEditor'
/** Package-local editor chunk, loaded through the module loader's chunk protocol. */
const EDITOR_CHUNK = './client.editor.js'

/** Native composer InputActions captured from the mounted conversation dock, by Session id. */
const quoteActionsBySession = new Map()

/**
 * Keep each mounted Session's composer action face where the lazy editor chunk
 * can reach it through the runtime bridge.
 * @param {object} props - dock slot props carrying the Session identity and actions.
 * @returns {null} no rendered content.
 */
function QuoteActionsBridge(props) {
  const { sessionId, inputActions } = props
  useEffect(() => {
    if (typeof sessionId !== 'string' || inputActions === undefined) return undefined
    quoteActionsBySession.set(sessionId, inputActions)
    return () => {
      if (quoteActionsBySession.get(sessionId) === inputActions) quoteActionsBySession.delete(sessionId)
    }
  }, [sessionId, inputActions])
  return null
}

/** Target kind of the Markdown table context menu (declaration-free at runtime). */
export const TABLE_MENU_KIND = 'md-table'

/**
 * Bridge between the global context-menu service (main bundle) and the lazy
 * editor chunk (which owns the CodeMirror views): the editor fills `run` and
 * `open` is called from the table widget.
 */
export const menuBridge = {
  /** @type {null | ((target: object, point: { x: number, y: number }) => void)} */
  open: null,
  /** @type {null | ((actionId: string, target: object) => void)} */
  run: null,
}

/**
 * Build the table context-menu actions for one captured target.
 * @param {object} value - `{ row, column, columns, bodyRows, align, sourceMode }`.
 * @param {(key: string) => string} t - locale lookup.
 * @returns {Array<object>} menu actions.
 */
export function tableMenuActions(value, t) {
  const row = Number(value?.row ?? 0)
  const column = Number(value?.column ?? 0)
  const columns = Number(value?.columns ?? 1)
  const bodyRows = Number(value?.bodyRows ?? 0)
  const align = typeof value?.align === 'string' ? value.align : ''
  const run = (actionId) => () => { menuBridge.run?.(actionId, value) }
  const action = (id, label, extra = {}) => ({ id, label, run: run(id), ...extra })
  const alignAction = (id, label, alignment) => action(`align-${id}`, label, { disabled: align === alignment })
  const rowInsertAbove = action('insert-row-above', t('tableMenu.insertRowAbove'))
  const rowInsertBelow = action('insert-row-below', t('tableMenu.insertRowBelow'))
  const columnInsertLeft = action('insert-col-left', t('tableMenu.insertColLeft'))
  const columnInsertRight = action('insert-col-right', t('tableMenu.insertColRight'))
  const deleteRow = action('delete-row', t('tableMenu.deleteRow'), { disabled: row <= 0 || bodyRows <= 1, danger: true, separatorBefore: true })
  const deleteColumn = action('delete-column', t('tableMenu.deleteColumn'), { disabled: columns <= 1, danger: true, separatorBefore: true })
  if (value?.axis === 'row') return [rowInsertAbove, rowInsertBelow, deleteRow]
  if (value?.axis === 'column') return [columnInsertLeft, columnInsertRight, deleteColumn]
  return [
    rowInsertAbove,
    rowInsertBelow,
    columnInsertLeft,
    columnInsertRight,
    {
      id: 'align',
      label: t('tableMenu.align'),
      children: [
        alignAction('default', t('tableMenu.alignDefault'), ''),
        alignAction('left', t('tableMenu.alignLeft'), 'left'),
        alignAction('center', t('tableMenu.alignCenter'), 'center'),
        alignAction('right', t('tableMenu.alignRight'), 'right'),
      ],
    },
    action('clear-row', t('tableMenu.clearRow'), { disabled: row <= 0, separatorBefore: true }),
    action('copy-markdown', t('tableMenu.copyMarkdown')),
    action('copy-tsv', t('tableMenu.copyTsv')),
    action('toggle-source', t(value?.sourceMode === true ? 'tableMenu.render' : 'tableMenu.source'), { separatorBefore: true }),
    deleteRow,
    deleteColumn,
  ]
}

/** Services this client plugin needs. */
export const inject = ['slots', 'locale', 'remote', 'remote.workspaceFiles']

/** @type {Promise<any> | undefined} one in-flight editor chunk load. */
let chunkPromise

/**
 * Load the editor chunk once; a failed attempt is retried by the next mount.
 * `__MDE_ASYNC__` is injected by the bundle wrapper and forwards to the module
 * loader's `require.async`.
 * @returns {Promise<any>} the chunk's exports.
 */
function loadEditorChunk() {
  if (chunkPromise === undefined) {
    chunkPromise = loadChunk(EDITOR_CHUNK).catch((error) => {
      chunkPromise = undefined
      throw error
    })
  }
  return chunkPromise
}

/** @type {Map<string, Promise<any>>} package-local chunks by specifier. */
const chunkCache = new Map()

/**
 * Load one package-local chunk through the module loader's chunk protocol.
 * The main bundle owns this scope: a chunk's own `require.async` cannot load
 * sibling chunks, so the loader is handed to the editor body instead.
 * @param {string} specifier - `./client.<name>.js`.
 * @returns {Promise<any>} the chunk's exports.
 */
function loadChunk(specifier) {
  let pending = chunkCache.get(specifier)
  if (pending === undefined) {
    pending = __MDE_ASYNC__(specifier).catch((error) => {
      chunkCache.delete(specifier)
      throw error
    })
    chunkCache.set(specifier, pending)
  }
  return pending
}

/**
 * Keep one body crash from blanking the document seat.
 */
class EditorErrorBoundary extends Component {
  /**
   * @param {object} props - `{ label, retry, children }`.
   */
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  /**
   * @param {unknown} error - the thrown value.
   * @returns {{ error: unknown }} the new state.
   */
  static getDerivedStateFromError(error) {
    return { error }
  }

  /**
   * @param {unknown} error - the thrown value.
   * @param {object} info - React component stack.
   * @returns {void}
   */
  componentDidCatch(error, info) {
    console.error('markdown-editor: body crashed', error, info)
  }

  /**
   * @returns {import('react').ReactNode} the crash card or the children.
   */
  render() {
    if (this.state.error !== null) {
      return h('div', { className: 'mde-root', 'data-markdown-editor': 'crashed' },
        h('style', null, BASE_CSS),
        h('div', { className: 'mde-center', role: 'alert' },
          `${String(this.props.label)}: ${String(this.state.error?.message ?? this.state.error)}`),
        h('div', { className: 'mde-center' },
          h('button', {
            className: 'mde-btn',
            type: 'button',
            onClick: () => { this.setState({ error: null }) },
          }, String(this.props.retry))))
    }
    return this.props.children
  }
}

/** Minimal surface styles for the loading/failure shells before the editor chunk lands. */
const BASE_CSS = `
.mde-root { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.mde-center { flex: 1 1 auto; display: flex; align-items: center; justify-content: center; padding: 24px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.mde-btn { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 6px; padding: 2px 8px; font-size: 12px; cursor: pointer; }
.mde-stack { display: flex; flex-direction: column; gap: 8px; align-items: center; }
`

/**
 * Document body shell: shows a loader until the editor chunk is available.
 * @param {object} props - document slot props plus this plugin's runtime face.
 * @returns {import('react').ReactNode} the editor surface.
 */
function LazyEditorBody(props) {
  const [chunk, setChunk] = useState(null)
  const [failure, setFailure] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const { t } = props

  useEffect(() => {
    let live = true
    setFailure(null)
    loadEditorChunk().then(
      (module) => { if (live) setChunk(module) },
      (error) => { if (live) setFailure(error) },
    )
    return () => { live = false }
  }, [attempt])

  if (failure !== null) {
    return h('div', { className: 'mde-root' },
      h('style', null, BASE_CSS),
      h('div', { className: 'mde-center' },
        h('div', { className: 'mde-stack' },
          h('span', { role: 'alert' }, `${String(t('error.editorLoad'))}: ${String(failure?.message ?? failure)}`),
          h('button', {
            className: 'mde-btn',
            type: 'button',
            onClick: () => { setChunk(null); setFailure(null); setAttempt((value) => value + 1) },
          }, String(t('action.retry'))))))
  }
  if (chunk === null || typeof chunk.EditorBody !== 'function') {
    return h('div', { className: 'mde-root' },
      h('style', null, BASE_CSS),
      h('div', { className: 'mde-center', role: 'status' }, String(t('editor.loading'))))
  }
  return h(chunk.EditorBody, props)
}

/**
 * LS key remembering that the editor already claimed the Markdown-editor keys,
 * so the takeover runs once and never fights a later user customization.
 */
const SHORTCUT_FLAG = 'dsh.markdown-editor.shortcuts.v1'

/**
 * Commands that own the editor's conventional keys on Desktop, and the bindings
 * they are moved to. Session search moves to the combo the Web runtime already
 * uses for it; the left sidebar moves to a free `⌘⌥L`.
 */
const SHORTCUT_MOVES = [
  { id: 'sidebar.left.toggle', code: 'KeyB', binding: { code: 'KeyL', modifiers: ['primary', 'alt'] } },
  { id: 'session.search', code: 'KeyK', binding: { code: 'KeyK', modifiers: ['primary', 'alt'] } },
]

/**
 * Whether one effective catalog row currently owns a plain primary combination.
 * @param {object | undefined} row - catalog row.
 * @param {string} code - physical key code.
 * @returns {boolean} whether the row is bound to primary+code alone.
 */
function ownsPrimary(row, code) {
  if (row === undefined || row.binding === null || row.binding === undefined) return false
  if (row.binding.code !== code) return false
  const modifiers = Array.isArray(row.binding.modifiers) ? row.binding.modifiers : []
  return !modifiers.includes('shift') && !modifiers.includes('alt') && !modifiers.includes('control')
}

/**
 * Give the Markdown editor the conventional `⌘B`/`⌘K` on Desktop by moving the
 * two application commands that occupy them in its place, once, through the
 * product's own shortcut preference file (so Settings → Shortcuts stays the
 * owner and can undo it). Falls back to the editor's secondary bindings when
 * the takeover cannot run.
 * @param {import('@deepseek-ai/cordis').Context} ctx - client plugin context.
 * @returns {Promise<void>}
 */
async function ensureShortcutTakeover(ctx) {
  try {
    const bridge = globalThis.window?.dshDesktop?.shortcuts
    if (bridge === undefined) return
    const shortcuts = ctx.get('shortcuts')
    if (shortcuts === undefined) return
    try {
      if (globalThis.window?.localStorage?.getItem(SHORTCUT_FLAG) === 'done') return
    } catch {
      // A missing/denied storage only costs the run-once guard.
    }
    // The catalog loads asynchronously from the preference file.
    let rows = []
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const config = shortcuts.config.getSnapshot()
      if (config.status === 'ready') {
        rows = shortcuts.catalog.getSnapshot()
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    if (rows.length === 0) return
    let revision = shortcuts.config.getSnapshot().revision
    let changed = false
    for (const move of SHORTCUT_MOVES) {
      const row = rows.find((candidate) => candidate.id === move.id)
      if (!ownsPrimary(row, move.code)) continue
      const occupied = rows.some((candidate) => candidate.id !== move.id
        && candidate.binding !== null && candidate.binding !== undefined
        && candidate.binding.code === move.binding.code
        && (candidate.binding.modifiers ?? []).slice().sort().join() === move.binding.modifiers.slice().sort().join())
      if (occupied) continue
      const result = await bridge.edit({ type: 'set', id: move.id, binding: move.binding }, revision)
      if (result.status !== 'saved') continue
      changed = true
      revision = result.snapshot.revision
    }
    if (changed) {
      try {
        globalThis.window?.localStorage?.setItem(SHORTCUT_FLAG, 'done')
      } catch {
        // Ignore storage failure: the next activation simply re-checks the bindings.
      }
    }
  } catch {
    // Shortcut preferences are an enhancement; the editor's secondary keys remain usable.
  }
}

/**
 * Native renderer hidden so the Markdown viewer menu only offers this plugin and
 * Code. Only the Markdown entry is removed: the plain-text renderer must stay
 * registered for other text files.
 */
const HIDDEN_NATIVE_RENDERERS = [
  '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown',
]

/**
 * Remove the product's own Markdown/plain-text renderer registrations so the
 * viewer dropdown keeps only this plugin's renderer and the Code renderer.
 * The document-preview registry exposes registration only; its live map is
 * used defensively and the original definitions are restored on dispose.
 * @param {object} registry - `ctx.documentPreviews`.
 * @returns {() => void} restoration disposer.
 */
export function hideNativePreviewRenderers(registry) {
  const registered = registry === null || registry === undefined ? undefined : registry.registered
  if (!(registered instanceof Map) || typeof registry.publish !== 'function') return () => {}
  const saved = []
  let hiding = false
  let disposed = false
  const hide = () => {
    if (hiding || disposed) return
    hiding = true
    let removed = false
    try {
      for (const id of HIDDEN_NATIVE_RENDERERS) {
        const definition = registered.get(id)
        if (definition === undefined) continue
        if (!saved.some((candidate) => candidate.id === id)) saved.push(definition)
        registered.delete(id)
        removed = true
      }
      if (removed) registry.publish()
    } finally {
      hiding = false
    }
  }
  hide()
  // A late registration of the native renderer is hidden on the next change.
  const unsubscribe = typeof registry.subscribe === 'function'
    ? registry.subscribe(() => { hide() })
    : undefined
  // Registration order differs between cold starts and hot plugin reloads.
  const retries = [setTimeout(hide, 0), setTimeout(hide, 120), setTimeout(hide, 600)]
  return () => {
    disposed = true
    for (const timer of retries) clearTimeout(timer)
    if (unsubscribe !== undefined) unsubscribe()
    for (const definition of saved) {
      if (registered.has(definition.id)) continue
      try {
        registry.register(definition)
      } catch {
        // The original owner may have retired it meanwhile.
      }
    }
  }
}

/** Labels the viewer dropdown fallback hides when the registry cannot be edited. */
const NATIVE_VIEWER_LABELS = ['Markdown', '纯文本', 'Plain text']

/**
 * Last-resort DOM filter for the viewer dropdown: even if the registry instance
 * shape changes, hide the product Markdown/plain-text entries inside the open
 * menu. Only exact labels inside role="menu" are touched, so unrelated menus
 * keep working; this plugin's "Markdown 编辑器" label does not match.
 * @returns {() => void} observer disposer.
 */
export function installViewerMenuFallback() {
  if (typeof document === 'undefined' || document.body === null) return () => {}
  const hide = () => {
    for (const menu of document.querySelectorAll('[role="menu"]')) {
      for (const item of menu.querySelectorAll('[role="menuitem"], [role="option"], [data-menu-item], li, button')) {
        if (item.dataset.mdeViewerHidden === '1') continue
        const label = (item.textContent ?? '').trim()
        if (!NATIVE_VIEWER_LABELS.includes(label)) continue
        item.style.display = 'none'
        item.dataset.mdeViewerHidden = '1'
      }
    }
  }
  const observer = new MutationObserver(hide)
  observer.observe(document.body, { childList: true, subtree: true })
  hide()
  return () => { observer.disconnect() }
}

/**
 * Register the renderer metadata and the lazy body.
 * @param {import('@deepseek-ai/cordis').Context} ctx - client plugin context.
 * @returns {void}
 */
/**
 * Native document-header contribution for one Markdown tab: word count,
 * path-organization action and save status. The editor publishes this through
 * the header bridge, so the custom in-body title bar is gone.
 * @param {object} props - injected slot props carrying the tab hook.
 * @returns {import('react').ReactNode} compact header controls.
 */
function MarkdownHeaderActions({ useTabInfo }) {
  const { tab } = useTabInfo()
  const bridge = ensureHeaderBridge(tab.id)
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot)
  if (snapshot === null) return null
  return h('div', { className: 'mde-native-actions', 'data-markdown-editor-actions': '' },
    h('style', null, `
      .mde-native-actions { display: inline-flex; order: -1; align-items: center; gap: 2px; min-width: 0; color: var(--dsw-alias-label-secondary); font: 12px/1.4 var(--mde-native-font, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif); white-space: nowrap; }
      .mde-native-count { padding: 0 4px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
      .mde-native-action { border: 0; border-radius: 5px; background: transparent; color: inherit; font: inherit; padding: 2px 6px; cursor: pointer; }
      .mde-native-save { max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mde-native-action:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
      .mde-native-action:disabled { opacity: .5; cursor: default; }
      span.mde-native-action { cursor: default; }
      span.mde-native-action:hover { background: transparent; color: inherit; }
      .mde-native-save[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary); }
      .mde-native-save[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
      @media (max-width: 900px) { .mde-native-count { display: none; } }
    `),
    h('button', {
      className: 'mde-native-action',
      type: 'button',
      disabled: snapshot.saving || snapshot.organizing || snapshot.conflict,
      onClick: snapshot.onOrganize,
    }, snapshot.organizeText),
    h('span', { className: 'mde-native-count' }, snapshot.countText),
    snapshot.dirty && !snapshot.saving && !snapshot.conflict
      ? h('button', {
        className: 'mde-native-action mde-native-save',
        type: 'button',
        'data-tone': snapshot.statusTone,
        title: snapshot.statusText,
        onClick: snapshot.onSave,
      }, snapshot.statusText)
      : h('span', {
        className: 'mde-native-action mde-native-save',
        'data-tone': snapshot.statusTone,
        role: 'status',
        title: snapshot.statusText,
      }, snapshot.statusText),
  )
}

/**
 * Hide DSH's generic stale-file banner for this renderer only. The editor
 * reports adopted versions back to the preview and surfaces reload/touch state
 * in the native header status, so the banner would only duplicate it and flash
 * the layout.
 * @returns {() => void} style cleanup.
 */
function suppressNativeStaleBanner() {
  if (typeof document === 'undefined' || document.head === null) return () => {}
  const attr = 'data-dsh-markdown-editor-banner'
  let style = document.head.querySelector(`style[${attr}]`)
  if (style === null) {
    style = document.createElement('style')
    style.setAttribute(attr, '')
    style.textContent = `[data-document-preview="${DOC_ID}"] [data-textpreview-changed] { display: none !important; }`
    document.head.append(style)
  }
  return () => { style.remove() }
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'markdown-editor: dictionaries')
  const t = ctx.locale.bind(NS)
  const runtime = createRuntime(ctx, { quoteActions: quoteActionsBySession })
  ctx.effect(() => suppressNativeStaleBanner(), 'markdown-editor: native stale banner suppression')
  // Extended-syntax renderers live in a registry owned by this plugin and
  // provided as `ctx.markdownExtras`, so other plugins can override any of them.
  const extras = createExtraRegistry()
  const disposeExtras = ctx.reflect.provide('markdownExtras', extras)
  ctx.effect(() => disposeExtras, 'markdown-editor: extras service')
  ctx.effect(() => installViewerMenuFallback(), 'markdown-editor: viewer menu filter')
  ctx.inject(['slots'], (scope) => {
    scope.effect(() => scope.slots.inject('conversation.input.dock', () => scope.slots.register({
      name: 'conversation.input.dock',
      id: 'markdown-editor.quote-bridge',
      order: 1000,
    }, (props) => h(QuoteActionsBridge, props))), 'markdown-editor: quote action bridge')
    scope.effect(() => scope.slots.inject('sidebar.right.tab.document.action', () => scope.slots.register({
      name: 'sidebar.right.tab.document.action',
      key: DOC_ID,
    }, (props) => h(MarkdownHeaderActions, props))), 'markdown-editor: native document header actions')
  })
  void ensureShortcutTakeover(ctx)

  // Native context menu for tables: registered on the client context so the
  // global popup owns positioning, keyboard and theming. Absent service simply
  // leaves the bridge unfilled and the editor falls back to no menu.
  ctx.inject(['contextMenus'], (scope) => {
    menuBridge.open = (target, point) => {
      scope.contextMenus.open({ kind: TABLE_MENU_KIND, value: target }, point)
    }
    scope.effect(() => scope.contextMenus.register({
      id: 'markdown-editor.table',
      target: TABLE_MENU_KIND,
      order: 100,
      resolve: (value) => tableMenuActions(value, t),
    }), 'markdown-editor: table context menu')
  })

  ctx.inject(['documentPreviews'], (scope) => {
    scope.effect(() => scope.documentPreviews.register({
      id: DOC_ID,
      extensions: ['md', 'markdown'],
      priority: 'extension',
      title: () => t('viewer.label'),
      loading: 'renderer',
    }), 'markdown-editor: document metadata')

    // The viewer menu should offer this plugin and plain Code only; hide the
    // product Markdown/plain-text implementations while this plugin is active.
    scope.effect(
      () => hideNativePreviewRenderers(scope.documentPreviews),
      'markdown-editor: single markdown viewer',
    )

    scope.effect(() => scope.slots.inject('sidebar.right.tab.document', () => scope.slots.register({
      name: 'sidebar.right.tab.document',
      key: DOC_ID,
      locale: NS,
      inject: () => ({ runtime, extras, loadChunk, menuBridge }),
    }, (props) => h(EditorErrorBoundary, {
      label: props.t('error.crash'),
      retry: props.t('action.retry'),
    }, h(LazyEditorBody, props)))), 'markdown-editor: document body')
  })
}

/** Exposed for the offline smoke test; not part of the plugin contract. */
export const __internals = { LazyEditorBody, EditorErrorBoundary, loadEditorChunk, loadChunk, createExtraRegistry, ensureShortcutTakeover, TABLE_MENU_KIND, menuBridge, tableMenuActions, hideNativePreviewRenderers, installViewerMenuFallback }
