/**
 * Live-preview decorations for the Markdown editor.
 *
 * The document text is the only source of truth. This module renders that text
 * as typeset Markdown: syntax markers are hidden and the content is styled while
 * the syntax unit does not contain the cursor, and the raw markers reappear for
 * the unit being edited (Typora behaviour). Heavy nodes become widgets: images
 * and task checkboxes.
 *
 * Everything is recomputed from the syntax tree on transaction or focus change;
 * documents are notes, not logs, so a full pass is affordable and far simpler
 * than incremental mapping.
 */
import { RangeSet, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'

/** Hidden marker text. */
const HIDE = Decoration.replace({})

/** Inline and line classes shared with the editor stylesheet. */
const MARK_STRONG = Decoration.mark({ class: 'mde-strong' })
const MARK_EM = Decoration.mark({ class: 'mde-em' })
const MARK_CODE = Decoration.mark({ class: 'mde-inlinecode' })
const MARK_STRIKE = Decoration.mark({ class: 'mde-strike' })
const MARK_UNDERLINE = Decoration.mark({ class: 'mde-u' })
const MARK_LINK = Decoration.mark({ class: 'mde-link' })
const MARK_HIGHLIGHT = Decoration.mark({ class: 'mde-highlight' })
const MARK_SOURCE = Decoration.mark({ class: 'mde-source' })
const MARK_LISTMARK = Decoration.mark({ class: 'mde-listmark' })
const MARK_TABLEDELIM = Decoration.mark({ class: 'mde-tabledelim' })
const MARK_FENCE_INFO = Decoration.mark({ class: 'mde-fenceinfo' })

/** A line that contains only one image; rendered as a centered block image. */
const IMAGE_ONLY_LINE = /^\s*!\[[^\]]*\]\((?:[^()\s]|\([^)]*\))*\)\s*$/u
/** A line that contains only one link; file cards also arrive through this shape. */
const FILE_ONLY_LINE = /^\s*\[[^\]]*\]\((?:[^()\s]|\([^)]*\))*\)\s*$/u
/** A pipe-wrapped table source line. */
const TABLE_LINE = /^\s*\|.*\|\s*$/u

/**
 * One rendered inline image.
 */
class ImageWidget extends WidgetType {
  /**
   * @param {string} src - resolved image URL.
   * @param {string} alt - alt text.
   * @param {string} title - hover title.
   * @param {string} destination - authored Markdown destination.
   * @param {number} from - image syntax start.
   * @param {number} to - image syntax end.
   * @param {object} env - live-preview environment with image callbacks.
   */
  constructor(src, alt, title, destination, from, to, env) {
    super()
    this.src = src
    this.alt = alt
    this.title = title
    this.destination = destination
    this.from = from
    this.to = to
    this.env = env
    /** @type {ReturnType<typeof setTimeout> | undefined} single-click timer. */
    this.timer = undefined
  }

  /**
   * @param {ImageWidget} other - another widget.
   * @returns {boolean} whether both render the same image.
   */
  eq(other) {
    return other.src === this.src && other.alt === this.alt && other.title === this.title
      && other.destination === this.destination
      && other.from === this.from && other.to === this.to
  }

  /**
   * @param {EditorView} view - owning editor view.
   * @returns {HTMLElement} the image element.
   */
  toDOM(view) {
    const wrap = document.createElement('span')
    wrap.className = 'mde-image'
    if (this.title.length > 0) wrap.title = this.title
    const img = document.createElement('img')
    img.src = this.src
    img.alt = this.alt
    img.loading = 'lazy'
    img.draggable = false
    // The intrinsic image height arrives after insertion; CodeMirror must
    // remeasure or clicks below the image land on the wrong line.
    const remeasure = () => {
      if (view.contentDOM.isConnected) view.requestMeasure()
    }
    img.addEventListener('load', remeasure)
    img.addEventListener('error', remeasure)
    const rectOf = () => {
      const rect = img.getBoundingClientRect()
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    }
    img.addEventListener('mousedown', (event) => { event.preventDefault() })
    img.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      // The second click of a double-click must never zoom.
      if (event.detail >= 2) {
        clearTimeout(this.timer)
        return
      }
      clearTimeout(this.timer)
      // Delay longer than a fast double-click so the double-click gesture can
      // cancel the zoom and open the link editor instead.
      this.timer = setTimeout(() => {
        this.env?.onImageOpen?.({
          src: this.src,
          alt: this.alt,
          destination: this.destination,
          from: this.from,
          to: this.to,
          rect: rectOf(),
        })
      }, 320)
    })
    img.addEventListener('dblclick', (event) => {
      event.preventDefault()
      event.stopPropagation()
      clearTimeout(this.timer)
      this.env?.onImageEdit?.({
        from: this.from,
        to: this.to,
        src: this.src,
        alt: this.alt,
        destination: this.destination,
        rect: rectOf(),
      })
    })
    wrap.appendChild(img)
    return wrap
  }

  /** @returns {void} clear the pending single-click timer. */
  destroy() {
    clearTimeout(this.timer)
  }

  /** @returns {boolean} let clicks through to the image itself. */
  ignoreEvent() {
    return true
  }
}

/**
 * Read one local file-link destination into its display name and extension.
 * Remote URLs, fragments, directories and other Markdown notes are not files.
 * @param {string} destination - Markdown link destination.
 * @returns {{ name: string, extension: string } | undefined} the file description.
 */
function localFileInfo(destination) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(destination)) return undefined
  let path
  try {
    path = decodeURIComponent(destination.replace(/[?#].*$/u, ''))
  } catch {
    return undefined
  }
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return undefined
  const extension = name.slice(dot + 1).toLowerCase()
  if (!/^[a-z0-9]{1,12}$/u.test(extension) || /^(?:md|markdown|mdown|mkd)$/u.test(extension)) return undefined
  return { name, extension }
}

/**
 * A DSH-native file card replacing one local file link. Contents are never
 * rendered; the card shows the file name and extension and opens the file.
 */
class FileWidget extends WidgetType {
  /**
   * @param {string} href - resolved file URL.
   * @param {string} name - basename.
   * @param {string} extension - lower-case extension.
   * @param {string} label - original link label, used as a tooltip.
   * @param {string} destination - authored Markdown destination.
   * @param {number} from - link start.
   * @param {number} to - link end.
   * @param {object} env - live-preview environment.
   */
  constructor(href, name, extension, label, destination, from, to, env) {
    super()
    this.href = href
    this.name = name
    this.extension = extension
    this.label = label
    this.destination = destination
    this.from = from
    this.to = to
    this.env = env
    this.timer = undefined
  }

  /** @param {FileWidget} other - another card. @returns {boolean} whether both cards match. */
  eq(other) {
    return other.href === this.href && other.name === this.name
      && other.extension === this.extension && other.label === this.label
      && other.destination === this.destination && other.from === this.from && other.to === this.to
  }

  /** @returns {HTMLElement} the file card. */
  toDOM() {
    const wrap = document.createElement('span')
    wrap.className = 'mde-file'
    wrap.title = this.label.length > 0 ? `${this.label} · ${this.name}` : this.name
    wrap.setAttribute('role', 'link')
    wrap.tabIndex = 0
    const icon = document.createElement('span')
    icon.className = 'mde-file-icon'
    const iconStyle = {
      js: ['#1a1a1a', '#f7df1e'],
      json: ['#6b5200', '#f7df1e'],
      ts: ['#ffffff', '#3178c6'],
      md: ['#ffffff', '#5b5bd6'],
      pdf: ['#ffffff', '#dc2626'],
      zip: ['#ffffff', '#6b7280'],
      rar: ['#ffffff', '#6b7280'],
      '7z': ['#ffffff', '#6b7280'],
      doc: ['#ffffff', '#2563eb'],
      docx: ['#ffffff', '#2563eb'],
      xls: ['#ffffff', '#15803d'],
      xlsx: ['#ffffff', '#15803d'],
      ppt: ['#ffffff', '#c2410c'],
      pptx: ['#ffffff', '#c2410c'],
    }[this.extension] ?? ['var(--dsw-alias-label-secondary)', 'var(--dsw-alias-bg-layer-2)']
    icon.style.color = iconStyle[0]
    icon.style.background = iconStyle[1]
    icon.textContent = (this.extension || 'file').slice(0, 5).toUpperCase()
    const body = document.createElement('span')
    body.className = 'mde-file-body'
    const name = document.createElement('span')
    name.className = 'mde-file-name'
    name.textContent = this.name
    const meta = document.createElement('span')
    meta.className = 'mde-file-meta'
    meta.textContent = this.extension === undefined ? '文件' : `${this.extension.toUpperCase()} 文件`
    body.append(name, meta)
    wrap.append(icon, body)
    const open = () => {
      if (typeof this.env?.onFileOpen === 'function') {
        this.env.onFileOpen(this.href, this.destination)
        return
      }
      if (this.href.length > 0) globalThis.open?.(this.href, '_blank', 'noopener,noreferrer')
    }
    const onClick = (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.detail >= 2) {
        clearTimeout(this.timer)
        return
      }
      clearTimeout(this.timer)
      this.timer = setTimeout(open, 300)
    }
    wrap.addEventListener('mousedown', (event) => { event.preventDefault() })
    wrap.addEventListener('click', onClick)
    wrap.addEventListener('dblclick', (event) => {
      event.preventDefault()
      event.stopPropagation()
      clearTimeout(this.timer)
      const rect = wrap.getBoundingClientRect()
      this.env?.onFileEdit?.({
        from: this.from,
        to: this.to,
        destination: this.destination,
        label: this.label,
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      })
    })
    wrap.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); open() }
    })
    return wrap
  }

  /** @returns {void} clear the pending single-click timer. */
  destroy() {
    clearTimeout(this.timer)
  }

  /** @returns {boolean} let clicks through to the card itself. */
  ignoreEvent() {
    return true
  }
}

/**
 * Tiny spacer replacing a blank line between two list items, so a "loose list"
 * in the source reads as comfortable item spacing instead of a full empty line.
 */
class ListGapWidget extends WidgetType {
  /** @returns {HTMLElement} the spacer. */
  toDOM() {
    const gap = document.createElement('div')
    gap.className = 'mde-list-gap'
    return gap
  }

  /** @returns {number} measured height hint for CodeMirror. */
  get estimatedHeight() {
    return 6
  }

  /** @returns {boolean} spacer is decoration only. */
  ignoreEvent() {
    return true
  }
}

/**
 * Clickable `[n]` label at the start of a footnote definition line; clicking it
 * jumps back to the first reference with the same label.
 */
class FootnoteDefWidget extends WidgetType {
  /**
   * @param {string} label - footnote label.
   * @param {number | undefined} referenceFrom - first reference position.
   */
  constructor(label, referenceFrom) {
    super()
    this.label = label
    this.referenceFrom = referenceFrom
  }

  /**
   * @param {FootnoteDefWidget} other - another definition marker.
   * @returns {boolean} whether both render the same marker.
   */
  eq(other) {
    return other.label === this.label && other.referenceFrom === this.referenceFrom
  }

  /**
   * @param {EditorView} view - owning editor view.
   * @returns {HTMLElement} clickable label.
   */
  toDOM(view) {
    const marker = document.createElement('span')
    marker.className = 'mde-footnote-marker'
    marker.textContent = `[${this.label}]`
    marker.title = '回到引用'
    marker.addEventListener('mousedown', (event) => { event.preventDefault(); event.stopPropagation() })
    marker.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (typeof this.referenceFrom !== 'number') return
      view.dispatch({
        selection: { anchor: this.referenceFrom },
        effects: EditorView.scrollIntoView(this.referenceFrom, { y: 'center' }),
      })
      view.focus()
    })
    return marker
  }

  /** @returns {boolean} marker owns its interaction. */
  ignoreEvent() {
    return true
  }
}

/**
 * Inline superscript footnote reference; clicking it jumps to the definition.
 */
class FootnoteRefWidget extends WidgetType {
  /**
   * @param {string} label - footnote label.
   * @param {number | undefined} definitionFrom - definition line start.
   * @param {string} content - definition text without the marker.
   * @param {object} env - live-preview environment with footnote callbacks.
   */
  constructor(label, display, definitionFrom, content, env) {
    super()
    this.label = label
    this.display = display
    this.definitionFrom = definitionFrom
    this.content = content
    this.env = env
  }

  /**
   * @param {FootnoteRefWidget} other - another reference.
   * @returns {boolean} whether both render the same reference.
   */
  eq(other) {
    return other.label === this.label && other.display === this.display
      && other.definitionFrom === this.definitionFrom && other.content === this.content
  }

  /** @returns {object} payload shared by hover and click. */
  payload() {
    const rect = this.element?.getBoundingClientRect()
    return {
      label: this.label,
      display: this.display,
      from: this.definitionFrom,
      content: this.content,
      rect: rect === undefined
        ? { left: 0, top: 0, width: 0, height: 0 }
        : { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    }
  }

  /**
   * @param {EditorView} view - owning editor view.
   * @returns {HTMLElement} superscript label.
   */
  toDOM(view) {
    const sup = document.createElement('sup')
    sup.className = 'mde-footnote-ref'
    sup.textContent = this.display
    sup.title = `脚注 ${this.display}：单击跳到定义，双击编辑`
    this.element = sup
    sup.addEventListener('mousedown', (event) => { event.preventDefault(); event.stopPropagation() })
    sup.addEventListener('mouseenter', () => { this.env?.onFootnoteOpen?.(this.payload()) })
    sup.addEventListener('mouseleave', () => { this.env?.onFootnoteClose?.() })
    sup.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      this.env?.onFootnoteClose?.()
      if (typeof this.definitionFrom !== 'number') return
      view.dispatch({
        selection: { anchor: this.definitionFrom },
        effects: EditorView.scrollIntoView(this.definitionFrom, { y: 'center' }),
      })
      view.focus()
    })
    sup.addEventListener('dblclick', (event) => {
      event.preventDefault()
      event.stopPropagation()
      this.env?.onFootnoteEdit?.(this.payload())
    })
    return sup
  }

  /** @returns {boolean} reference is decoration only. */
  ignoreEvent() {
    return true
  }
}

/**
 * Rendered list marker for the WYSIWYG view: a bullet, an ordered number, or
 * an indent spacer for task items (whose checkbox is a separate widget).
 */
class ListMarkerWidget extends WidgetType {
  /**
   * @param {{ kind: 'bullet'|'ordered'|'task', depth: number, label: string }} options - marker identity.
   */
  constructor(options) {
    super()
    this.kind = options.kind
    this.depth = options.depth
    this.label = options.label
  }

  /**
   * @param {ListMarkerWidget} other - another marker.
   * @returns {boolean} whether both render the same marker.
   */
  eq(other) {
    return other.kind === this.kind && other.depth === this.depth && other.label === this.label
  }

  /**
   * @returns {HTMLElement} the indent + marker slot.
   */
  toDOM() {
    const slot = document.createElement('span')
    slot.className = 'mde-li-marker'
    slot.dataset.kind = this.kind
    slot.contentEditable = 'false'
    const indent = this.depth * 1.5
    const markerWidth = this.kind === 'task' ? 0 : this.kind === 'ordered'
      ? Math.max(1.35, Math.round((this.label.length * 0.6 + 0.55) * 100) / 100)
      : 1.35
    slot.style.width = `calc(${indent}em + ${markerWidth}em)`
    if (this.label.length > 0) slot.textContent = this.label
    return slot
  }

  /** @returns {boolean} marker is decoration only, not editable content. */
  ignoreEvent() {
    return true
  }
}

/**
 * One clickable task checkbox bound to its `[ ]` marker range.
 */
class TaskWidget extends WidgetType {
  /**
   * @param {boolean} checked - current state.
   * @param {number} from - marker start in the document.
   * @param {number} to - marker end in the document.
   */
  constructor(checked, from, to) {
    super()
    this.checked = checked
    this.from = from
    this.to = to
  }

  /**
   * @param {TaskWidget} other - another widget.
   * @returns {boolean} whether both render the same checkbox.
   */
  eq(other) {
    return other.checked === this.checked && other.from === this.from && other.to === this.to
  }

  /**
   * @param {EditorView} view - owning editor view.
   * @returns {HTMLElement} the checkbox.
   */
  toDOM(view) {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = this.checked
    box.className = 'mde-task'
    box.setAttribute('aria-label', this.checked ? 'done' : 'todo')
    box.addEventListener('mousedown', (event) => { event.preventDefault() })
    box.addEventListener('click', (event) => {
      event.preventDefault()
      view.dispatch({ changes: { from: this.from, to: this.to, insert: this.checked ? '[ ]' : '[x]' } })
    })
    return box
  }
}

/**
 * Inline control shown at the start of a source-mode table: switches the table
 * back to its rendered widget.
 */
class TableSourceToggleWidget extends WidgetType {
  /**
   * @param {number} from - table block start.
   */
  constructor(from) {
    super()
    this.from = from
  }

  /**
   * @param {TableSourceToggleWidget} other - another widget.
   * @returns {boolean} whether both address the same table.
   */
  eq(other) {
    return other.from === this.from
  }

  /**
   * @param {EditorView} view - owning editor view.
   * @returns {HTMLElement} the toggle button.
   */
  toDOM(view) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'mde-table-source-toggle'
    button.textContent = '表格'
    button.title = '回到表格渲染'
    button.setAttribute('aria-label', 'render table')
    button.addEventListener('mousedown', (event) => { event.preventDefault() })
    button.addEventListener('click', () => {
      view.dispatch({ effects: toggleBlockSource.of(this.from) })
      view.focus()
    })
    return button
  }
}

/**
 * One extended-syntax rendering owned by a `markdownExtras` renderer.
 *
 * The widget mounts a container immediately, dispatches the renderer, and fills
 * the container when the renderer resolves (KaTeX/Mermaid load their chunk
 * first). Block widgets carry a small header with the syntax name and a
 * "source" button that moves the cursor into the block, which reveals the raw
 * Markdown through the normal active-range rule.
 */
class ExtraWidget extends WidgetType {
  /**
   * @param {object} definition - registry renderer entry.
   * @param {object} request - renderer request with source and coordinates.
   * @param {boolean} block - block widget or inline widget.
   */
  constructor(definition, request, block) {
    super()
    this.definition = definition
    this.request = request
    this.block = block
    this.key = request.key
    /** @type {ResizeObserver | undefined} async renderer height observer. */
    this.resizeObserver = undefined
  }

  /**
   * @param {ExtraWidget} other - another widget.
   * @returns {boolean} whether both render the same syntax at the same place.
   */
  eq(other) {
    // Reordering table rows/columns keeps the source range length, so the key is
    // unchanged; compare the payload as well or CodeMirror reuses the old DOM
    // and the rendered table appears not to move.
    return other.key === this.key && other.block === this.block && other.request.code === this.request.code
  }

  /**
   * @param {EditorView} view - owning editor view.
   * @returns {HTMLElement} the widget shell.
   */
  toDOM(view) {
    const host = document.createElement(this.block ? 'div' : 'span')
    host.className = this.block ? 'mde-extra mde-extra-block' : 'mde-extra mde-extra-inline'
    host.dataset.extra = this.definition.id
    host.dataset.state = 'loading'
    if (this.block && this.definition.behavior !== 'persistent') {
      host.title = `${this.request.name ?? this.request.language ?? this.definition.id} · 点击编辑源码`
      // Clicking rendered extended syntax puts the cursor at its source start,
      // so the active-range rule reveals the raw Markdown.
      host.addEventListener('mousedown', (event) => {
        const target = event.target
        // Keep interactive content (links, embedded controls) usable.
        if (target !== null && typeof target === 'object' && typeof target.closest === 'function'
          && target.closest('a, button, input, textarea, select') !== null) return
        event.preventDefault()
        view.dispatch({ selection: { anchor: this.request.from } })
        view.focus()
      })
    }
    const body = document.createElement('div')
    body.className = 'mde-extra-body'
    body.textContent = '…'
    host.append(body)
    // Rendered content (KaTeX, Mermaid, images, tables) can change height after
    // the widget is measured. Keep CodeMirror's height map in sync or clicks on
    // the lines below drift.
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => {
        if (host.isConnected && view.contentDOM.isConnected) view.requestMeasure()
      })
      this.resizeObserver.observe(host)
    }
    Promise.resolve(this.definition.render({ ...this.request, view })).then(
      (result) => {
        if (!host.isConnected) return
        body.replaceChildren()
        if (result !== null && typeof result === 'object' && typeof result.nodeType === 'number') body.append(result)
        else body.textContent = String(result ?? '')
        host.dataset.state = 'ready'
        view.requestMeasure()
      },
      (error) => {
        if (!host.isConnected) return
        host.dataset.state = 'error'
        body.replaceChildren()
        const message = document.createElement('div')
        message.className = 'mde-extra-error'
        message.textContent = `${this.request.name ?? this.request.language ?? this.definition.id}: ${String(error?.message ?? error)}`
        const source = document.createElement('pre')
        source.className = 'mde-extra-source'
        source.textContent = this.request.code
        body.append(message, source)
        view.requestMeasure()
      },
    )
    return host
  }

  /** @returns {void} stop observing async renderer height changes. */
  destroy() {
    this.resizeObserver?.disconnect()
    this.resizeObserver = undefined
  }
}

/**
 * Find the leading YAML frontmatter block, which the Markdown parser reads as a
 * horizontal rule plus a setext heading.
 * @param {import('@codemirror/state').Text} doc - document text.
 * @returns {{ from: number, to: number } | undefined} the block range.
 */
export function frontmatterRange(doc) {
  if (doc.lines < 2) return undefined
  const first = doc.line(1)
  if (first.text.trim() !== '---') return undefined
  for (let number = 2; number <= doc.lines; number += 1) {
    const line = doc.line(number)
    if (line.text.trim() === '---') return { from: first.from, to: line.to }
    if (/^[A-Za-z0-9_-]+\s*:/.test(line.text) === false && line.text.trim() !== '') {
      // A frontmatter block only holds mapping lines and comments.
      if (!/^\s*(#|- |[A-Za-z0-9_-]+\s*:)/.test(line.text)) return undefined
    }
  }
  return undefined
}

/**
 * Whether one selection range overlaps a document range.
 * @param {import('@codemirror/state').EditorSelection} selection - current selection.
 * @param {number} from - range start.
 * @param {number} to - range end.
 * @returns {boolean} whether the cursor or selection touches the range.
 */
function selectionTouches(selection, from, to) {
  return selection.ranges.some((range) => range.from <= to && range.to >= from)
}

/**
 * Scan the document once and split decorations into the two sets CodeMirror
 * requires: inline decorations may come from a ViewPlugin, block widgets must
 * come from a StateField (the view rejects block decorations from plugins).
 * @param {import('@codemirror/state').EditorState} state - editor state.
 * @param {boolean} focused - whether the editor currently owns focus.
 * @param {{ resolveImage: (destination: string) => string | undefined, resolveFile?: (destination: string) => string | undefined, extras?: object, getRenderContext?: () => object }} env - rendering environment.
 * @returns {{ inline: import('@codemirror/state').Range<Decoration>[], block: import('@codemirror/state').Range<Decoration>[] }} ranges by kind.
 */
export function scanDocument(state, focused, env) {
  const doc = state.doc
  const selection = state.selection
  const frontmatter = frontmatterRange(doc)
  const inFrontmatter = (position) => frontmatter !== undefined && position >= frontmatter.from && position <= frontmatter.to
  const active = (from, to) => focused && selectionTouches(selection, from, to)
  /** An image reveals its source only for a collapsed caret strictly inside it. */
  const imageEditing = (from, to) => focused && selection.ranges.some((range) => range.empty && range.from > from && range.from < to)

  /** @type {import('@codemirror/state').Range<Decoration>[]} */
  const ranges = []
  /** @type {import('@codemirror/state').Range<Decoration>[]} */
  const blockRanges = []
  /** @type {Array<{ from: number, to: number }>} ranges whose lines are code/frontmatter and skip inline regex passes. */
  const opaque = []

  const lineClass = (position, className) => {
    const line = doc.lineAt(position)
    ranges.push(Decoration.line({ class: className }).range(line.from))
  }
  const hide = (from, to) => {
    if (from < to) ranges.push(HIDE.range(from, to))
  }
  const mark = (decoration, from, to) => {
    if (from < to) ranges.push(decoration.range(from, to))
  }
  const hideChildren = (node, names) => {
    for (let child = node.node.firstChild; child !== null; child = child.nextSibling) {
      if (names.includes(child.name)) {
        // Nested handling for marks inside links: hide every occurrence.
        hide(child.from, child.to)
      }
    }
  }
  /** Show marker text as edit source while the caret is inside the unit. */
  const sourceMark = (from, to) => {
    if (from < to) ranges.push(MARK_SOURCE.range(from, to))
  }
  const revealChildren = (node, names) => {
    for (let child = node.node.firstChild; child !== null; child = child.nextSibling) {
      if (names.includes(child.name)) sourceMark(child.from, child.to)
    }
  }

  /** Resolve one overridable renderer, when a registry is present. */
  const resolveExtra = (query) => {
    const registry = env?.extras
    if (registry === undefined || registry === null || typeof registry.resolve !== 'function') return undefined
    return registry.resolve(query)
  }
  /** Fresh render context (theme, chunk loader) for one widget. */
  const extraContext = () => (typeof env.getRenderContext === 'function' ? env.getRenderContext() : {})
  /** Build one renderer request. */
  const extraRequest = (definition, query, code, from, to) => {
    const context = extraContext()
    return {
      kind: query.kind,
      name: query.name,
      language: query.language,
      code,
      from,
      to,
      theme: context.theme,
      loadChunk: context.loadChunk,
      resolveImage: context.resolveImage,
      openUrl: context.openUrl,
      onTableEdit: context.onTableEdit,
      onTableMenu: context.onTableMenu,
      onImageOpen: context.onImageOpen,
      key: `${definition.id}:${from}:${to}`,
    }
  }
  /** Replace one whole block with a renderer widget (state-field owned). */
  const blockExtra = (definition, query, code, from, to) => {
    blockRanges.push(Decoration.replace({
      block: true,
      widget: new ExtraWidget(definition, extraRequest(definition, query, code, from, to), true),
    }).range(from, to))
  }
  /** Replace one inline range with a renderer widget. */
  const inlineExtra = (definition, query, code, from, to) => {
    ranges.push(Decoration.replace({
      widget: new ExtraWidget(definition, extraRequest(definition, query, code, from, to), false),
    }).range(from, to))
  }
  /** Replace one inline range with a plain widget decoration. */
  const inlineWidget = (from, to, widget) => {
    if (from < to) ranges.push(Decoration.replace({ widget }).range(from, to))
  }
  /** Whether a range intersects an opaque (source-only) region. */
  const overlapsOpaque = (from, to) => opaque.some((range) => from < range.to && to > range.from)

  if (frontmatter !== undefined) {
    const definition = resolveExtra({ kind: 'block', name: 'frontmatter' })
    const firstLine = doc.lineAt(frontmatter.from)
    const lastLine = doc.lineAt(frontmatter.to)
    const inner = lastLine.number > firstLine.number ? doc.sliceString(firstLine.to + 1, lastLine.from) : ''
    if (definition !== undefined && !active(frontmatter.from, frontmatter.to)) {
      blockExtra(definition, { kind: 'block', name: 'frontmatter' }, inner, frontmatter.from, frontmatter.to)
    } else {
      for (let position = frontmatter.from; position <= frontmatter.to;) {
        const line = doc.lineAt(position)
        ranges.push(Decoration.line({ class: 'mde-frontmatter' }).range(line.from))
        if (line.number >= doc.lines) break
        position = doc.line(line.number + 1).from
      }
    }
    opaque.push(frontmatter)
  }

  // Display math blocks (`$$ … $$`): the Markdown parser only sees paragraphs,
  // so the block shapes are detected from lines before the syntax-tree pass.
  const mathBlockDefinition = resolveExtra({ kind: 'block', name: 'math-block' })
  if (mathBlockDefinition !== undefined) {
    for (let number = 1; number <= doc.lines; number += 1) {
      const line = doc.line(number)
      const trimmed = line.text.trim()
      if (!trimmed.startsWith('$$') || trimmed.length < 2) continue
      if (overlapsOpaque(line.from, line.to)) continue
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        const code = trimmed.slice(2, -2)
        if (!active(line.from, line.to)) {
          blockExtra(mathBlockDefinition, { kind: 'block', name: 'math-block' }, code, line.from, line.to)
        }
        opaque.push({ from: line.from, to: line.to })
        continue
      }
      if (trimmed !== '$$') continue
      let closing = -1
      for (let next = number + 1; next <= doc.lines; next += 1) {
        if (doc.line(next).text.trim() === '$$') {
          closing = next
          break
        }
      }
      if (closing === -1) continue
      const closeLine = doc.line(closing)
      const from = line.from
      const to = closeLine.to
      const code = doc.sliceString(line.to + 1, closeLine.from)
      if (!active(from, to)) {
        blockExtra(mathBlockDefinition, { kind: 'block', name: 'math-block' }, code, from, to)
      }
      opaque.push({ from, to })
      number = closing
    }
  }

  /** Open `<u>` tag end while pairing inline underline HTML tags. */
  let underlineOpen = null

  // Loose lists: a blank line between two list items would read as a full empty
  // line in the source. Collapse it to a small gap like rendered Markdown.
  {
    const listLine = /^\s*(?:[-+*]|\d+[.)])\s+/u
    const blank = (line) => line.text.trim().length === 0
    for (let number = 2; number < doc.lines; number += 1) {
      const line = doc.line(number)
      if (!blank(line)) continue
      const previous = doc.line(number - 1)
      const next = doc.line(number + 1)
      if (!listLine.test(previous.text) || !listLine.test(next.text)) continue
      if (overlapsOpaque(line.from, line.to)) continue
      blockRanges.push(Decoration.replace({
        block: true,
        widget: new ListGapWidget(),
      }).range(line.from, line.to))
      opaque.push({ from: line.from, to: line.to })
    }
  }

  syntaxTree(state).iterate({
    from: 0,
    to: doc.length,
    enter(node) {
      // The Document node itself starts at 0; skipping it would skip everything.
      if (node.name !== 'Document' && inFrontmatter(node.from)) return false
      if (node.name !== 'Document' && overlapsOpaque(node.from, node.to) && !opaque.some((range) => node.from < range.from && node.to > range.to)) return false
      const name = node.name
      switch (name) {
        case 'ATXHeading1':
        case 'ATXHeading2':
        case 'ATXHeading3':
        case 'ATXHeading4':
        case 'ATXHeading5':
        case 'ATXHeading6': {
          const level = name.slice(-1)
          lineClass(node.from, `mde-h${level}`)
          if (active(node.from, node.to)) revealChildren(node, ['HeaderMark'])
          else hideChildren(node, ['HeaderMark'])
          return
        }
        case 'SetextHeading1':
        case 'SetextHeading2': {
          const level = name.slice(-1)
          lineClass(node.from, `mde-h${level}`)
          if (active(node.from, node.to)) revealChildren(node, ['HeaderMark'])
          else hideChildren(node, ['HeaderMark'])
          return
        }
        case 'StrongEmphasis':
          mark(MARK_STRONG, node.from, node.to)
          if (active(node.from, node.to)) revealChildren(node, ['EmphasisMark'])
          else hideChildren(node, ['EmphasisMark'])
          return
        case 'Emphasis':
          mark(MARK_EM, node.from, node.to)
          if (active(node.from, node.to)) revealChildren(node, ['EmphasisMark'])
          else hideChildren(node, ['EmphasisMark'])
          return
        case 'InlineCode':
          opaque.push({ from: node.from, to: node.to })
          mark(MARK_CODE, node.from, node.to)
          if (active(node.from, node.to)) revealChildren(node, ['CodeMark'])
          else hideChildren(node, ['CodeMark'])
          return
        case 'Strikethrough':
          mark(MARK_STRIKE, node.from, node.to)
          if (active(node.from, node.to)) revealChildren(node, ['StrikethroughMark'])
          else hideChildren(node, ['StrikethroughMark'])
          return
        case 'Link': {
          // With GFM, `[^1]和文字[^2]` parses as a Link whose label contains
          // footnote markers. Footnote rendering owns those ranges; applying a
          // link mark/hiding its label here would hide the superscripts until
          // the cursor touches the link.
          const linkSource = doc.sliceString(node.from, node.to)
          if (/^\[\^[^\]\s]+\]/u.test(linkSource) && !/\]\(/u.test(linkSource)) return
          if (active(node.from, node.to)) { sourceMark(node.from, node.to); return }
          // Keep the destination on the element so the rendered link reads as a
          // link (underline + tooltip) without showing the URL inline.
          const urlNode = node.node.getChild('URL')
          const href = urlNode === null ? '' : doc.sliceString(urlNode.from, urlNode.to)
          const file = localFileInfo(href)
          if (file !== undefined && typeof env.resolveFile === 'function') {
            const target = env.resolveFile(href)
            if (target !== undefined) {
              const marks = []
              for (let child = node.node.firstChild; child !== null; child = child.nextSibling) {
                if (child.name === 'LinkMark') marks.push(child)
              }
              const label = marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from) : file.name
              ranges.push(Decoration.replace({
                widget: new FileWidget(target, file.name, file.extension, label, href, node.from, node.to, env),
              }).range(node.from, node.to))
              return
            }
          }
          ranges.push(Decoration.mark({
            class: 'mde-link',
            ...(href.length === 0 ? {} : { attributes: { title: href, 'data-href': href } }),
          }).range(node.from, node.to))
          hideChildren(node, ['LinkMark', 'URL', 'LinkLabel'])
          return
        }
        case 'Image': {
          if (imageEditing(node.from, node.to)) { sourceMark(node.from, node.to); return }
          const urlNode = node.node.getChild('URL')
          const destination = urlNode === null ? '' : doc.sliceString(urlNode.from, urlNode.to)
          const source = destination.length === 0 ? undefined : env.resolveImage(destination)
          if (source === undefined) return
          const file = localFileInfo(destination)
          if (file !== undefined && typeof env.resolveFile === 'function'
            && !/^(?:png|jpe?g|gif|webp|avif|svg|bmp|ico)$/u.test(file.extension)) {
            const target = env.resolveFile(destination)
            if (target !== undefined) {
              ranges.push(Decoration.replace({
                widget: new FileWidget(target, file.name, file.extension, destination, destination, node.from, node.to, env),
              }).range(node.from, node.to))
              return
            }
          }
          const marks = []
          for (let child = node.node.firstChild; child !== null; child = child.nextSibling) {
            if (child.name === 'LinkMark') marks.push(child)
          }
          const alt = marks.length >= 2
            ? doc.sliceString(marks[0].to, marks[1].from)
            : destination
          const title = doc.sliceString(marks[0]?.to ?? node.from, marks[1]?.from ?? node.to)
          ranges.push(Decoration.replace({
            widget: new ImageWidget(source, alt, title === alt ? '' : '', destination, node.from, node.to, env),
          }).range(node.from, node.to))
          return
        }
        case 'TaskMarker': {
          const text = doc.sliceString(node.from, node.to)
          const checked = /\[[xX]\]/.test(text)
          ranges.push(Decoration.replace({ widget: new TaskWidget(checked, node.from, node.to) }).range(node.from, node.to))
          return
        }
        case 'Blockquote': {
          for (let position = node.from; position <= node.to;) {
            const line = doc.lineAt(position)
            lineClass(position, 'mde-quote')
            if (line.number >= doc.lines || line.to >= node.to) break
            position = doc.line(line.number + 1).from
          }
          return
        }
        case 'QuoteMark': {
          const line = doc.lineAt(node.from)
          if (active(line.from, line.to)) sourceMark(node.from, node.to)
          else hide(node.from, node.to)
          return
        }
        case 'FencedCode': {
          const info = node.node.getChild('CodeInfo')
          const language = info === null ? '' : doc.sliceString(info.from, info.to).trim()
          const definition = language.length === 0 ? undefined : resolveExtra({ kind: 'fence', language })
          if (definition !== undefined && !active(node.from, node.to)) {
            const firstLine = doc.lineAt(node.from)
            const lastLine = doc.lineAt(node.to)
            const code = doc.sliceString(firstLine.to + 1, lastLine.from)
            blockExtra(definition, { kind: 'fence', language }, code, node.from, node.to)
            opaque.push({ from: node.from, to: node.to })
            return false
          }
          const firstLine = doc.lineAt(node.from)
          const lastLine = doc.lineAt(node.to)
          // With the cursor outside the fence, hide the backtick/tilde markers and
          // keep only the language tag: the code reads as a rendered block instead
          // of raw Markdown. Editing inside the block shows the markers again.
          if (!active(node.from, node.to)) {
            for (let child = node.node.firstChild; child !== null; child = child.nextSibling) {
              if (child.name === 'CodeMark') hide(child.from, child.to)
            }
          }
          for (let position = node.from; position <= node.to;) {
            const line = doc.lineAt(position)
            const isFirst = line.number === firstLine.number
            const isLast = line.number === lastLine.number
            const fence = /^\s*(```|~~~)/u.test(line.text)
            lineClass(position, [
              'mde-codeblock',
              fence ? 'mde-fence' : '',
              isFirst ? 'mde-codeblock-first' : '',
              isLast ? 'mde-codeblock-last' : '',
              isFirst && !isLast ? 'mde-fence-open' : isLast && !isFirst ? 'mde-fence-close' : '',
            ].filter((name) => name.length > 0).join(' '))
            if (line.number >= doc.lines || line.to >= node.to) break
            position = doc.line(line.number + 1).from
          }
          opaque.push({ from: node.from, to: node.to })
          return
        }
        case 'HTMLTag': {
          const tag = doc.sliceString(node.from, node.to)
          if (/^<u>$/iu.test(tag)) {
            // The pair is not complete yet: decide hide/reveal at the closing tag.
            underlineOpen = { from: node.from, to: node.to, content: node.to }
            return
          }
          if (/^<\/u>$/iu.test(tag)) {
            if (underlineOpen !== null && underlineOpen.content <= node.from) {
              if (active(underlineOpen.from, node.to)) {
                sourceMark(underlineOpen.from, underlineOpen.to)
                sourceMark(node.from, node.to)
              } else {
                hide(underlineOpen.from, underlineOpen.to)
                hide(node.from, node.to)
              }
              mark(MARK_UNDERLINE, underlineOpen.content, node.from)
            }
            underlineOpen = null
            return
          }
          return
        }
        case 'CodeInfo':
          mark(MARK_FENCE_INFO, node.from, node.to)
          return
        case 'HorizontalRule':
          lineClass(node.from, 'mde-rule')
          return
        case 'ListMark': {
          const listItem = node.node.parent
          const listNode = listItem === null ? null : listItem.parent
          if (listItem === null || listNode === null) {
            mark(MARK_LISTMARK, node.from, node.to)
            return
          }
          const line = doc.lineAt(node.from)
          // Markers stay rendered even with the cursor on them: revealing the
          // raw marker would remove the line padding and re-wrap the item.
          let depth = 0
          for (let parent = listItem.parent; parent !== null; parent = parent.parent) {
            if (parent.name === 'ListItem') depth += 1
          }
          const task = listItem.getChild('Task') !== null
          let kind = task ? 'task' : 'bullet'
          let label = ''
          if (!task && listNode.name === 'OrderedList') {
            kind = 'ordered'
            let start = 1
            const firstItem = listNode.firstChild
            const firstMark = firstItem === null ? null : firstItem.getChild('ListMark')
            if (firstMark !== null) {
              const source = doc.sliceString(firstMark.from, firstMark.to)
              const match = /^(\d+)/u.exec(source)
              if (match !== null) start = Number(match[1])
            }
            let index = 0
            for (let child = listNode.firstChild; child !== null; child = child.nextSibling) {
              if (child.name !== 'ListItem') continue
              if (child.from === listItem.from) break
              index += 1
            }
            // Each nested level numbers independently from 1/a: the source
            // number of a nested item is often inherited while indenting and
            // must not shift the whole level. Only a top-level list honours
            // its explicit start number.
            const number = depth === 0 ? start + index : index + 1
            if (depth % 2 === 0) {
              label = `${number}.`
            } else {
              label = `${String.fromCharCode(97 + ((number - 1) % 26))}.`
            }
          } else if (kind === 'bullet') {
            label = ['•', '◦', '▪'][depth % 3]
          }
          const markerWidth = kind === 'ordered'
            ? Math.max(1.35, Math.round((label.length * 0.6 + 0.55) * 100) / 100)
            : 1.35
          const markerLeft = Math.round(depth * 1.5 * 100) / 100
          const totalIndent = Math.round((markerLeft + markerWidth) * 100) / 100
          // The marker is drawn by a ::before pseudo-element inside the line's
          // left padding: unlike an inline widget it consumes no inline space,
          // so text wrapping is exactly the wrapped text column (wrapped lines
          // align with the text, no extra visual line).
          ranges.push(Decoration.line({
            class: 'mde-li-line',
            attributes: {
              'data-li-label': label,
              'data-li-kind': kind,
              style: `padding-left:${totalIndent}em;--li-marker-left:${markerLeft}em;--li-marker-width:${markerWidth}em;`,
            },
          }).range(line.from))
          // Hide the marker plus the space after it; the pseudo-element owns
          // the gutter, so no inline node competes for width.
          let markerEnd = node.to
          if (doc.sliceString(markerEnd, markerEnd + 1) === ' ') markerEnd += 1
          hide(line.from, markerEnd)
          return
        }
        case 'TableDelimiter':
          mark(MARK_TABLEDELIM, node.from, node.to)
          return
        case 'Table': {
          const definition = resolveExtra({ kind: 'block', name: 'table' })
          const persistent = definition !== undefined && definition.behavior === 'persistent'
          const sourceMode = persistent && isSourceBlock(state, node.from)
          const rendered = definition !== undefined && (persistent ? !sourceMode : !active(node.from, node.to))
          if (rendered) {
            blockExtra(definition, { kind: 'block', name: 'table' }, doc.sliceString(node.from, node.to), node.from, node.to)
            opaque.push({ from: node.from, to: node.to })
            return false
          }
          for (let position = node.from; position <= node.to;) {
            const line = doc.lineAt(position)
            lineClass(position, 'mde-tableline')
            if (line.number >= doc.lines || line.to >= node.to) break
            position = doc.line(line.number + 1).from
          }
          if (persistent) {
            ranges.push(Decoration.widget({ widget: new TableSourceToggleWidget(node.from) })
              .range(doc.lineAt(node.from).from))
          }
          return
        }
        default:
          return
      }
    },
  })

  // `==highlight==` has no Markdown parser node, so it is scanned per line.
  for (let number = 1; number <= doc.lines; number += 1) {
    const line = doc.line(number)
    if (opaque.some((range) => line.from >= range.from && line.from <= range.to)) continue
    const text = line.text
    const pattern = /==([^=\n]+)==/g
    let match
    while ((match = pattern.exec(text)) !== null) {
      const from = line.from + match.index
      const to = from + match[0].length
      mark(MARK_HIGHLIGHT, from, to)
      if (active(from, to)) {
        sourceMark(from, from + 2)
        sourceMark(to - 2, to)
      } else {
        hide(from, from + 2)
        hide(to - 2, to)
      }
    }
  }

  // Footnotes: `[^label]` references and `[^label]: definition` lines. GFM in
  // this parser has no footnote node, so both shapes are scanned per line.
  {
    const definitionPattern = /^(\s*)\[\^([^\]]+)\]:[ \t]?/u
    const referencePatternAll = /\[\^([^\]\s]+)\]/gu
    const referencePositions = new Map()
    const displayNumbers = new Map()
    let displayOrder = 0
    for (let number = 1; number <= doc.lines; number += 1) {
      const line = doc.line(number)
      if (definitionPattern.test(line.text)) continue
      referencePatternAll.lastIndex = 0
      let match
      while ((match = referencePatternAll.exec(line.text)) !== null) {
        if (!referencePositions.has(match[1])) {
          referencePositions.set(match[1], line.from + match.index)
          displayOrder += 1
          displayNumbers.set(match[1], displayOrder)
        }
      }
    }
    const definitionInfo = new Map()
    for (let number = 1; number <= doc.lines; number += 1) {
      const line = doc.line(number)
      if (overlapsOpaque(line.from, line.to)) continue
      const match = definitionPattern.exec(line.text)
      if (match === null) continue
      const label = match[2]
      const markerEnd = line.from + match[0].length
      definitionInfo.set(label, { from: line.from, content: line.text.slice(match[0].length) })
      ranges.push(Decoration.replace({
        widget: new FootnoteDefWidget(String(displayNumbers.get(label) ?? label), referencePositions.get(label)),
      }).range(line.from, markerEnd))
      ranges.push(Decoration.line({
        class: 'mde-footnote-def',
        attributes: { 'data-footnote-label': label, style: 'padding-left:2.4em;' },
      }).range(line.from))
    }
    const referencePattern = /\[\^([^\]\s]+)\]/gu
    for (let number = 1; number <= doc.lines; number += 1) {
      const line = doc.line(number)
      if (overlapsOpaque(line.from, line.to)) continue
      const definitionMatch = definitionPattern.exec(line.text)
      let match
      referencePattern.lastIndex = 0
      while ((match = referencePattern.exec(line.text)) !== null) {
        if (definitionMatch !== null && match.index < definitionMatch[0].length) continue
        const from = line.from + match.index
        const to = from + match[0].length
        // Render the superscript even while the cursor is next to it: newly
        // inserted references must show their number immediately.
        if (overlapsOpaque(from, to)) continue
        const info = definitionInfo.get(match[1])
        inlineWidget(from, to, new FootnoteRefWidget(match[1], String(displayNumbers.get(match[1]) ?? match[1]), info?.from, info?.content ?? '', env))
      }
    }
  }

  // Inline math `$…$` (the parser has no node for it). Display math blocks were
  // already replaced above and their lines are opaque.
  const mathInlineDefinition = resolveExtra({ kind: 'inline', name: 'math' })
  if (mathInlineDefinition !== undefined) {
    for (let number = 1; number <= doc.lines; number += 1) {
      const line = doc.line(number)
      if (overlapsOpaque(line.from, line.to)) continue
      const pattern = /(^|[^\\$])\$([^$\n]+)\$/g
      let match
      while ((match = pattern.exec(line.text)) !== null) {
        const prefix = match[1]
        const from = line.from + match.index + prefix.length
        const to = from + match[0].length - prefix.length
        if (overlapsOpaque(from, to) || active(from, to)) continue
        inlineExtra(mathInlineDefinition, { kind: 'inline', name: 'math' }, match[2], from, to)
      }
    }
  }


  // Mark block media rows and the blank source lines around them. The blank
  // lines collapse visually; the block padding reserves the rhythm instead.
  const visualBlock = (text) => IMAGE_ONLY_LINE.test(text) || FILE_ONLY_LINE.test(text) || TABLE_LINE.test(text)
  for (let number = 1; number <= doc.lines; number += 1) {
    const line = doc.line(number)
    if (overlapsOpaque(line.from, line.to)) continue
    const text = line.text
    if (IMAGE_ONLY_LINE.test(text)) {
      ranges.push(Decoration.line({ class: 'mde-image-line' }).range(line.from))
      continue
    }
    if (FILE_ONLY_LINE.test(text)) {
      ranges.push(Decoration.line({ class: 'mde-file-line' }).range(line.from))
      continue
    }
    if (text.trim().length !== 0) continue
    let previous = number - 1
    while (previous >= 1 && doc.line(previous).text.trim().length === 0) previous -= 1
    let next = number + 1
    while (next <= doc.lines && doc.line(next).text.trim().length === 0) next += 1
    const around = (previous >= 1 && visualBlock(doc.line(previous).text))
      || (next <= doc.lines && visualBlock(doc.line(next).text))
    if (around) ranges.push(Decoration.line({ class: 'mde-flow-gap' }).range(line.from))
  }

  return { inline: ranges, block: blockRanges }
}

/**
 * Combined read-only decoration set, used by diagnostics and tests; a live view
 * splits the two sets because plugins may not carry block decorations.
 * @param {EditorView} view - owning editor view.
 * @param {object} env - rendering environment.
 * @returns {RangeSet<Decoration>} every decoration.
 */
export function buildDecorations(view, env) {
  const scanned = scanDocument(view.state, view.hasFocus, env)
  return Decoration.set([...scanned.inline, ...scanned.block], true)
}

/** Focus changes flow through a state effect so decorations can read them. */
const SET_FOCUS = StateEffect.define()

/** Flip one block between rendered and raw-source mode. */
export const toggleBlockSource = StateEffect.define()

/** Block starts currently forced to source mode ("源码" button on persistent blocks). */
const SOURCE_BLOCKS = StateField.define({
  create: () => new Set(),
  update(value, transaction) {
    let next = value
    if (transaction.docChanged) {
      const mapped = new Set()
      for (const position of value) mapped.add(transaction.changes.mapPos(position, 1))
      next = mapped
    }
    for (const effect of transaction.effects) {
      if (!effect.is(toggleBlockSource)) continue
      if (next === value) next = new Set(value)
      if (next.has(effect.value)) next.delete(effect.value)
      else next.add(effect.value)
    }
    return next
  },
})

/**
 * Whether one block was forced to source mode.
 * @param {import('@codemirror/state').EditorState} state - editor state.
 * @param {number} position - block start.
 * @returns {boolean} whether the block renders as source.
 */
function isSourceBlock(state, position) {
  const blocks = state.field(SOURCE_BLOCKS, false)
  return blocks !== undefined && blocks.has(position)
}

/** Whether the editor owns DOM focus. */
const focusField = StateField.define({
  create: () => false,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(SET_FOCUS)) return effect.value
    }
    return value
  },
})

/**
 * Build the live-preview extension and its mutable rendering environment.
 * @param {{ resolveImage: (destination: string) => string | undefined, resolveFile?: (destination: string) => string | undefined }} env - initial environment.
 * @returns {{ extension: import('@codemirror/state').Extension, setEnv: (next: object) => void, refresh: (view: EditorView) => void }} the extension and its controls.
 */
export function createLivePreview(env) {
  const holder = { env }
  const focusEffect = EditorView.focusChangeEffect.of((_state, focusing) => SET_FOCUS.of(focusing))

  const plugin = ViewPlugin.fromClass(class {
    /**
     * @param {EditorView} view - owning editor view.
     */
    constructor(view) {
      this.decorations = Decoration.set(scanDocument(view.state, view.state.field(focusField), holder.env).inline, true)
    }

    /**
     * @param {import('@codemirror/view').ViewUpdate} update - one view update.
     * @returns {void}
     */
    update(update) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.transactions.length > 0) {
        this.decorations = Decoration.set(scanDocument(update.state, update.state.field(focusField), holder.env).inline, true)
      }
    }
  }, { decorations: (value) => value.decorations })

  const blockField = StateField.define({
    create(state) {
      return Decoration.set(scanDocument(state, state.field(focusField), holder.env).block, true)
    },
    update(value, transaction) {
      const focusChanged = transaction.effects.some((effect) => effect.is(SET_FOCUS))
      // Selection and any decoration-shaping effect (focus, source toggle) may
      // change which blocks render.
      if (!transaction.docChanged && !transaction.selection && !focusChanged && transaction.effects.length === 0) return value
      return Decoration.set(scanDocument(transaction.state, transaction.state.field(focusField), holder.env).block, true)
    },
    provide: (field) => EditorView.decorations.from(field),
  })

  return {
    extension: [focusEffect, focusField, SOURCE_BLOCKS, plugin, blockField],
    setEnv(next) {
      holder.env = { ...holder.env, ...next }
    },
    refresh(view) {
      view.dispatch({})
    },
  }
}
