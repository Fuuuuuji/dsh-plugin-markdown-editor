/**
 * Lazy editor chunk: the unified read/write Markdown surface.
 *
 * One CodeMirror 6 view renders the Markdown source as typeset content and
 * edits that same source in place (see `decorations.js`). The document text
 * stays the only truth: formatting commands splice markers, images and task
 * boxes are widgets over unchanged text, and the save layer sends the exact
 * text back through the Host's guarded route.
 *
 * Conflict and iCloud policy lives in `MarkdownEditorBody`:
 *   - every read records the disk text, its version token, and its encoding;
 *   - saves are guarded by that token and stale tokens re-read the file first;
 *   - a metadata-only touch (iCloud materialization) is not a conflict;
 *   - a real external edit while dirty is, and it never auto-overwrites;
 *   - unsaved text is mirrored to localStorage as a crash net.
 */
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EditorSelection, EditorState, Compartment, Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { searchKeymap } from '@codemirror/search'
import { HighlightStyle, LanguageDescription, LanguageSupport, StreamLanguage, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { python } from '@codemirror/legacy-modes/mode/python'
import { javascript, json as legacyJson, typescript } from '@codemirror/legacy-modes/mode/javascript'
import { html as legacyHtml, xml as legacyXml } from '@codemirror/legacy-modes/mode/xml'
import { css as legacyCss } from '@codemirror/legacy-modes/mode/css'
import { standardSQL as legacySql } from '@codemirror/legacy-modes/mode/sql'
import { shell as legacyShell } from '@codemirror/legacy-modes/mode/shell'
import { yaml as legacyYaml } from '@codemirror/legacy-modes/mode/yaml'
import { toml as legacyToml } from '@codemirror/legacy-modes/mode/toml'
import { go as legacyGo } from '@codemirror/legacy-modes/mode/go'
import { rust as legacyRust } from '@codemirror/legacy-modes/mode/rust'
import { c as legacyC, cpp as legacyCpp, java as legacyJava, csharp as legacyCsharp, kotlin as legacyKotlin } from '@codemirror/legacy-modes/mode/clike'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { lua } from '@codemirror/legacy-modes/mode/lua'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { GFM } from '@lezer/markdown'
import { buildDecorations, createLivePreview, frontmatterRange, scanDocument, toggleBlockSource } from './decorations.js'
import { ensureHeaderBridge } from './header.js'

/* ------------------------------------------------------------------ */
/* Constants                                                          */
/* ------------------------------------------------------------------ */

/** Idle window before an edit is written. */
const AUTOSAVE_IDLE_MS = 1200
/** Minimum gap between two writes of the same file (iCloud version throttling). */
const MIN_SAVE_INTERVAL_MS = 2500
/** Retries of one save after a stale version whose disk content is unchanged. */
const MAX_STALE_RETRIES = 2
/** localStorage namespace for unsaved drafts. */
const DRAFT_PREFIX = 'dsh.markdown-editor.draft:'
/** Shared facet key toggling line wrapping per view. */
const WRAP_COMPARTMENT = new Compartment()

/* ------------------------------------------------------------------ */
/* Addresses, paths, encodings                                        */
/* ------------------------------------------------------------------ */

/**
 * Read a Session file address into its Session and workspace-relative path.
 * @param {string} address - complete `dsh-resource://file/...` address.
 * @returns {{ sessionId: string, path: string } | undefined} the coordinates.
 */
function parseSessionAddress(address) {
  let url
  try {
    url = new URL(address)
  } catch {
    return undefined
  }
  if (url.protocol !== 'dsh-resource:' || url.hostname !== 'file') return undefined
  const parts = url.pathname.split('/')
  if (parts[0] !== '' || parts[1] !== 'session' || parts.length < 4) return undefined
  try {
    // The address's fourth segment is empty when the tab was opened with an
    // absolute path (`.../session/<id>//Users/...`); keep that leading slash.
    const absolute = parts[3] === ''
    const rest = parts.slice(absolute ? 4 : 3)
    if (rest.length === 0 || (absolute && rest.every((part) => part.length === 0))) return undefined
    const path = rest.map((part) => decodeURIComponent(part)).join('/')
    return {
      sessionId: decodeURIComponent(parts[2]),
      path: absolute ? `/${path}` : path,
    }
  } catch {
    return undefined
  }
}

/**
 * Split a workspace path into its directory and file parts.
 * @param {string} path - workspace path.
 * @returns {{ dir: string, base: string, stem: string, ext: string }} the parts.
 */
function splitPath(path) {
  const clean = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const slash = clean.lastIndexOf('/')
  const base = slash === -1 ? clean : clean.slice(slash + 1)
  const dot = base.lastIndexOf('.')
  return {
    dir: slash === -1 ? '' : clean.slice(0, slash),
    base,
    stem: dot <= 0 ? base : base.slice(0, dot),
    ext: dot <= 0 ? '' : base.slice(dot),
  }
}

/**
 * Join a workspace directory with one file name.
 * @param {string} dir - directory, empty for the workspace root.
 * @param {string} name - file name.
 * @returns {string} the joined path.
 */
function joinPath(dir, name) {
  return dir.length === 0 ? name : `${dir}/${name}`
}

/** Extensions that can hold a Markdown document when its name changes outside the editor. */
const MARKDOWN_FILE = /\.(?:md|markdown|mdown|mkd)$/iu
/** Candidate reads are bounded so a large directory cannot stall recovery. */
const MAX_RENAME_CANDIDATES = 40
/** Last-known content fingerprint per file, used to find a renamed document after a reload. */
const FILE_IDENTITY_PREFIX = 'dsh.markdown-editor.identity:'

/**
 * A compact content fingerprint for rename recovery.
 * @param {string} text - document text.
 * @returns {string} FNV-1a hash plus the character length.
 */
function textFingerprint(text) {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `${(hash >>> 0).toString(36)}:${text.length}`
}

/**
 * Remember the content identity of the file at one path.
 * @param {{ sessionId: string, path: string }} target - file coordinates.
 * @param {string} text - disk text.
 * @param {number | undefined} bytes - byte size when known.
 * @returns {void}
 */
function rememberFileIdentity(target, text, bytes) {
  try {
    globalThis.localStorage?.setItem(`${FILE_IDENTITY_PREFIX}${target.sessionId}:${target.path}`, JSON.stringify({
      hash: textFingerprint(text),
      ...(typeof bytes === 'number' ? { bytes } : {}),
      savedAt: Date.now(),
    }))
  } catch {
    // Identity caching is optional; rename recovery still works from the live buffer.
  }
}

/**
 * Read the remembered content identity of the file at one path.
 * @param {{ sessionId: string, path: string }} target - file coordinates.
 * @returns {{ hash: string, bytes?: number } | undefined} the identity.
 */
function readFileIdentity(target) {
  try {
    const raw = globalThis.localStorage?.getItem(`${FILE_IDENTITY_PREFIX}${target.sessionId}:${target.path}`)
    if (raw === null || raw === undefined) return undefined
    const parsed = JSON.parse(raw)
    if (typeof parsed?.hash !== 'string') return undefined
    return { hash: parsed.hash, bytes: typeof parsed.bytes === 'number' ? parsed.bytes : undefined }
  } catch {
    return undefined
  }
}

/**
 * Wait for a short recovery delay, honoring an abort signal.
 * @param {number} ms - delay.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<void>} resolves after the delay.
 */
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new DOMException('aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(new DOMException('aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Whether a failed read/stat/save means the path no longer exists.
 * @param {unknown} error - the caught value.
 * @returns {boolean} whether the document may have been renamed or moved.
 */
function isMissingFileError(error) {
  const remote = typeof error === 'object' && error !== null ? error.remoteFailure : undefined
  const code = typeof remote === 'object' && remote !== null && typeof remote.code === 'string'
    ? remote.code
    : ''
  if (/not-found|missing|enoent/iu.test(code)) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /not-found|not found|enoent|missing/iu.test(message)
}

/**
 * Find one sibling Markdown file that is the renamed document. A live buffer
 * matches by exact text; a reloaded editor matches the remembered content
 * fingerprint; when neither exists, a unique similarly named candidate is used.
 * The editor follows only when exactly one file qualifies.
 * @param {{ listDirectory: Function, readFile: Function }} runtime - editor runtime.
 * @param {string} sessionId - authorizing Session.
 * @param {string} oldPath - workspace path that disappeared.
 * @param {string | undefined} expectedText - disk text before the rename, when known.
 * @param {AbortSignal} signal - cancellation.
 * @param {{ hash: string, bytes?: number } | undefined} identity - remembered content fingerprint.
 * @param {boolean} allowNameFallback - use a unique similarly named sibling when no content matches.
 * @returns {Promise<{ target: { sessionId: string, path: string }, version: string, bytes: number, text: string, eol: string, bom: boolean } | undefined>} the renamed document.
 */
async function findRenamedFile(runtime, sessionId, oldPath, expectedText, signal, identity, allowNameFallback = false) {
  if (typeof expectedText !== 'string' && identity === undefined && !allowNameFallback) return undefined
  if (typeof runtime?.listDirectory !== 'function' || typeof runtime?.readFile !== 'function') return undefined
  const parts = splitPath(oldPath)
  let listing
  try {
    listing = await runtime.listDirectory(sessionId, parts.dir, signal)
  } catch {
    return undefined
  }
  const entries = Array.isArray(listing?.entries) ? listing.entries : undefined
  if (entries === undefined) return undefined
  const matches = []
  const candidates = []
  const similar = []
  let inspected = 0
  for (const entry of entries) {
    if (inspected >= MAX_RENAME_CANDIDATES) break
    if (entry === null || typeof entry !== 'object' || entry.type !== 'file') continue
    if (typeof entry.name !== 'string' || entry.name === parts.base) continue
    const extensionMatches = parts.ext.length === 0
      ? MARKDOWN_FILE.test(entry.name)
      : entry.name.endsWith(parts.ext) || MARKDOWN_FILE.test(entry.name)
    if (!extensionMatches) continue
    if (typeof entry.size === 'number' && entry.size > 4 * 1024 * 1024) continue
    inspected += 1
    try {
      const path = joinPath(parts.dir, entry.name)
      const file = await runtime.readFile(sessionId, path, signal)
      const decoded = decodeBytes(file.data)
      const bytes = typeof file.bytes === 'number' ? file.bytes : (file.data?.byteLength ?? 0)
      const candidate = {
        target: { sessionId, path },
        version: file.version,
        bytes,
        text: decoded.text,
        eol: decoded.eol,
        bom: decoded.bom,
      }
      candidates.push(candidate)
      const contentMatches = typeof expectedText === 'string'
        ? decoded.text === expectedText
        : identity !== undefined
          && textFingerprint(decoded.text) === identity.hash
          && (identity.bytes === undefined || identity.bytes === bytes)
      if (contentMatches) {
        matches.push(candidate)
      } else if (allowNameFallback) {
        const oldStem = parts.stem.replace(/\s+/gu, ' ').trim().toLocaleLowerCase()
        const candidateStem = splitPath(entry.name).stem.replace(/\s+/gu, ' ').trim().toLocaleLowerCase()
        if (oldStem.length >= 2 && (candidateStem.includes(oldStem) || oldStem.includes(candidateStem))) {
          similar.push(candidate)
        }
      }
    } catch {
      // A concurrent rename or unreadable candidate simply does not match.
    }
    if (matches.length > 1) break
  }
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) return undefined
  if (!allowNameFallback) return undefined
  if (similar.length === 1) return similar[0]
  if (similar.length > 1) return undefined
  return candidates.length === 1 ? candidates[0] : undefined
}

/**
 * A compact timestamp for conflict-copy file names.
 * @returns {string} `YYYYMMDD-HHmmss`.
 */
function timeStamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * Human-readable failure text for a thrown value.
 * @param {unknown} error - the caught value.
 * @returns {string} the message.
 */
function messageOf(error) {
  if (error instanceof Error) {
    const remote = error.remoteFailure
    if (remote !== undefined && typeof remote === 'object' && typeof remote.code === 'string') {
      return typeof remote.message === 'string' && remote.message.length > 0
        ? `${remote.code}: ${remote.message}`
        : remote.code
    }
    return error.message
  }
  return String(error)
}

/**
 * Decode one file's bytes into editor text plus the facts needed to write it back.
 * @param {Uint8Array} bytes - complete file bytes.
 * @returns {{ text: string, eol: string, bom: boolean }} decoded content.
 * @throws when the bytes are not valid UTF-8.
 */
function decodeBytes(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const bom = data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
  return {
    text: text.replace(/\r\n?/g, '\n'),
    eol: text.includes('\r\n') ? '\r\n' : '\n',
    bom,
  }
}

/**
 * Re-encode editor text for disk, restoring the file's line endings and BOM.
 * @param {string} text - editor text (LF line endings).
 * @param {string} eol - original line ending.
 * @param {boolean} bom - whether the file starts with a UTF-8 BOM.
 * @returns {string} the disk text.
 */
function encodeForDisk(text, eol, bom) {
  const body = eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text
  return (bom ? '\uFEFF' : '') + body
}

/**
 * Resolve one authored Markdown image destination to a loadable URL.
 * @param {string | undefined} absolutePath - absolute path of the previewed file.
 * @param {string} destination - authored destination.
 * @returns {string | undefined} the URL, or undefined when it cannot be resolved.
 */
function imageUrl(absolutePath, destination) {
  if (destination.length === 0) return undefined
  if (/^[a-z][a-z\d+.-]*:/iu.test(destination) || destination.startsWith('//')) return destination
  let path
  try {
    path = decodeURIComponent(destination.search(/[?#]/u) === -1 ? destination : destination.slice(0, destination.search(/[?#]/u)))
  } catch {
    return undefined
  }
  if (path.length === 0) return undefined
  let resolved
  if (path.startsWith('/') || /^[a-z]:[/\\]/iu.test(path)) {
    resolved = path
  } else {
    if (absolutePath === undefined) return undefined
    const slash = absolutePath.lastIndexOf('/')
    resolved = `${slash === -1 ? '' : absolutePath.slice(0, slash + 1)}${path}`
  }
  return `api/file?path=${encodeURIComponent(resolved)}`
}

/**
 * Collect files from one clipboard or drop transfer.
 * @param {DataTransfer | null | undefined} transfer - the event transfer.
 * @returns {File[]} files, in transfer order.
 */
function filesOf(transfer) {
  if (transfer === null || transfer === undefined) return []
  const files = []
  for (const file of Array.from(transfer.files ?? [])) {
    if (file instanceof File && file.size > 0) files.push(file)
  }
  if (files.length > 0) return files
  for (const item of Array.from(transfer.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file !== null && file.size > 0) files.push(file)
  }
  return files
}
/**
 * Read SVG markup directly from the clipboard. Browsers that rasterize a copied
 * SVG file often expose only a PNG preview; copying SVG source text still
 * preserves the vector document through this path.
 * @param {DataTransfer | null | undefined} transfer - the clipboard transfer.
 * @returns {string | undefined} SVG source markup.
 */
function svgMarkupOf(transfer) {
  if (transfer === null || transfer === undefined) return undefined
  for (const type of ['image/svg+xml', 'text/plain', 'text/html']) {
    let value = ''
    try { value = transfer.getData(type) } catch { continue }
    if (typeof value !== 'string' || !/<svg[\s>]/iu.test(value)) continue
    return value
  }
  return undefined
}


/**
 * Encode one byte array as base64 for the asset route.
 * @param {Uint8Array} bytes - image bytes.
 * @returns {string} base64.
 */
function bytesToBase64(bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

/**
 * Insert one uploaded image on its own line and return the new cursor.
 * @param {EditorView} view - editor view.
 * @param {number} at - insertion position.
 * @param {string} path - document-relative asset path.
 * @param {string} alt - image alternative text.
 * @returns {number} cursor after the inserted Markdown.
 */
function insertImageMarkdown(view, at, path, alt) {
  const doc = view.state.doc
  const pos = Math.max(0, Math.min(at, doc.length))
  const line = doc.lineAt(pos)
  const prefix = pos > line.from ? '\n' : ''
  // Always put the caret on a fresh line after a block image. This keeps the
  // image previewed immediately instead of revealing its source at the syntax
  // boundary, and also makes a following paragraph easy to start.
  const suffix = '\n'
  const snippet = `${prefix}![${alt}](${path})${suffix}`
  view.dispatch({ changes: { from: pos, to: pos, insert: snippet }, selection: { anchor: pos + snippet.length } })
  return pos + snippet.length
}

/**
 * Insert one uploaded non-image file link on its own line.
 * @param {EditorView} view - editor view.
 * @param {number} at - insertion position.
 * @param {string} path - document-relative file path.
 * @param {string} label - link label.
 * @returns {number} cursor after the inserted Markdown.
 */
function insertFileMarkdown(view, at, path, label) {
  const doc = view.state.doc
  const pos = Math.max(0, Math.min(at, doc.length))
  const line = doc.lineAt(pos)
  const prefix = pos > line.from ? '\n' : ''
  const suffix = pos < line.to ? '\n' : ''
  const safeLabel = String(label ?? '').replace(/[\[\]\r\n]+/gu, ' ').trim() || '文件'
  const snippet = `${prefix}[${safeLabel}](${path})${suffix}`
  view.dispatch({ changes: { from: pos, to: pos, insert: snippet }, selection: { anchor: pos + snippet.length } })
  return pos + snippet.length
}

/**
 * Resolve the default document title: frontmatter `title`, else the file stem.
 * The title renders above the editable body, leaving Markdown H1 for sections.
 * @param {string | undefined} absolutePath - file path shown by the preview.
 * @param {string} text - current document source.
 * @returns {string} display title, empty when none can be derived.
 */
function documentTitleFor(absolutePath, text) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)
  if (frontmatter !== null) {
    const match = /^title\s*:\s*(.+?)\s*$/mu.exec(frontmatter[1])
    if (match !== null) {
      let value = match[1].trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1).trim()
      }
      if (value.length > 0) return value
    }
  }
  const base = String(absolutePath ?? '').replace(/\\/gu, '/').split('/').pop() ?? ''
  const stem = base.replace(/\.[^.]+$/u, '').trim()
  return stem.length > 0 ? stem : ''
}

/**
 * A readable alt label for one pasted/dropped image.
 * @param {File} file - source file.
 * @returns {string} alt text.
 */
function imageAltOf(file) {
  const stem = String(file.name ?? '').replace(/\.[^.]*$/u, '').replace(/[[\]\r\n]+/gu, ' ').trim()
  return stem.length > 0 ? stem : '图片'
}
/** Extensions the browser can preview inline. */
const PREVIEWABLE_IMAGE = /^[.](?:png|jpe?g|gif|webp|avif|svg|bmp|ico)$/iu

/**
 * Whether a picked file is intended as an image, including when the Host
 * classifies it as a generic attachment (for example an SVG variant).
 * @param {File} file - picked or pasted file.
 * @returns {boolean} whether to insert image Markdown.
 */
function isPreviewableImageFile(file) {
  return String(file.type ?? '').startsWith('image/') || PREVIEWABLE_IMAGE.test(fileExtensionOf(file))
}

/**
 * Filename-safe extension of one picked file, preserving archive/document
 * suffixes for the Host asset route.
 * @param {File} file - selected file.
 * @returns {string} `.ext`, or `.bin` when the name has no usable extension.
 */
function fileExtensionOf(file) {
  const name = String(file.name ?? '')
  const dot = name.lastIndexOf('.')
  const extension = dot < 0 ? '' : name.slice(dot).toLowerCase().replace(/[^.a-z0-9]/gu, '')
  return /^\.[a-z0-9]{1,12}$/u.test(extension) ? extension : '.bin'
}

/**
 * The document stem used for ordered `<document>_<n>` asset names.
 * @param {string} path - document path.
 * @returns {string} a file-name-safe stem.
 */
function assetStemForDocument(path) {
  const stem = splitPath(path).stem.normalize('NFC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 60)
  return stem.length > 0 ? stem : 'image'
}

/**
 * Human-readable reason for one failed file move.
 * @param {(key: string) => string} t - translator.
 * @param {{ code?: string, message?: string } | undefined} failure - Host failure.
 * @returns {string} reason text.
 */
function organizeFailureReason(t, failure) {
  const key = {
    missing: 'image.reason.missing',
    denied: 'image.reason.denied',
    exists: 'image.reason.exists',
    unsupported: 'image.reason.unsupported',
    'too-large': 'image.reason.tooLarge',
    offline: 'image.reason.offline',
  }[failure?.code]
  if (key !== undefined) return t(key)
  return failure?.message ?? failure?.code ?? t('image.reason.other')
}

/**
 * Decode one authored local image destination. Remote images, fragments and
 * data URIs return undefined because there is no file to move.
 * @param {string} destination - Markdown destination.
 * @returns {string | undefined} the local path.
 */
function localFilePath(destination) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(destination)) return undefined
  const clean = destination.replace(/[?#].*$/u, '')
  if (clean.length === 0) return undefined
  try {
    const decoded = decodeURIComponent(clean)
    return decoded.length > 0 ? decoded : undefined
  } catch {
    return undefined
  }
}

/**
 * Find the next `<document>_<n>` sequence in the sibling assets directory.
 * @param {{ listDirectory?: Function }} runtime - editor runtime.
 * @param {{ sessionId: string, path: string }} target - document coordinates.
 * @param {string} stem - document stem.
 * @returns {Promise<number>} the next 1-based sequence.
 */
async function nextAssetSequence(runtime, target, stem) {
  if (typeof runtime.listDirectory !== 'function') return 1
  const parts = splitPath(target.path)
  let listing
  try {
    listing = await runtime.listDirectory(target.sessionId, joinPath(parts.dir, 'assets'))
  } catch {
    return 1
  }
  const entries = Array.isArray(listing?.entries) ? listing.entries : []
  const prefix = `${stem}_`
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(\\d+)(?:\\.[^.]+)?$`, 'u')
  let next = 1
  for (const entry of entries) {
    if (typeof entry?.name !== 'string') continue
    const match = pattern.exec(entry.name)
    if (match !== null) next = Math.max(next, Number(match[1]) + 1)
  }
  return next
}

/**
 * Collect local image and file destinations in appearance order. Fenced code
 * and frontmatter are skipped; Markdown links to remote URLs or to other notes
 * are not candidates.
 * @param {string} text - Markdown source.
 * @returns {Array<{ from: number, to: number, destination: string, alt: string }>} occurrences.
 */
function collectDocumentFiles(text) {
  const files = []
  let offset = 0
  let frontmatter = false
  let fenced = false
  for (const [index, line] of text.split('\n').entries()) {
    const trimmed = line.trim()
    if (index === 0 && trimmed === '---') {
      frontmatter = true
      offset += line.length + 1
      continue
    }
    if (frontmatter) {
      if (trimmed === '---') frontmatter = false
      offset += line.length + 1
      continue
    }
    if (/^(?:```|~~~)/u.test(trimmed)) {
      fenced = !fenced
      offset += line.length + 1
      continue
    }
    if (!fenced) {
      const pattern = /(!?)\[([^\]\n]*)\]\(([^)\s]+)\)/gu
      let match
      while ((match = pattern.exec(line)) !== null) {
        const image = match[1] === '!'
        const destination = match[3]
        const source = localFilePath(destination)
        if (source === undefined) continue
        if (!image) {
          const extension = /\.([^./\\]+)$/u.exec(source)?.[1] ?? ''
          if (extension.length === 0 || /^(?:md|markdown|mdown|mkd)$/iu.test(extension)) continue
        }
        const destinationStart = match.index + match[0].lastIndexOf(destination)
        files.push({
          from: offset + destinationStart,
          to: offset + destinationStart + destination.length,
          destination,
          alt: match[2],
        })
      }
    }
    offset += line.length + 1
  }
  return files
}

/**
 * Collect the basenames of every local image/file reference in one Markdown
 * document. Used to protect assets that are still referenced by a sibling note.
 * @param {string} text - Markdown source.
 * @returns {Set<string>} referenced asset basenames.
 */
function collectAssetReferences(text) {
  const names = new Set()
  const pattern = /!?\[[^\]\n]*\]\(([^)\s]+)\)/gu
  let match
  while ((match = pattern.exec(text)) !== null) {
    const path = localFilePath(match[1])
    if (path === undefined) continue
    const name = path.replace(/\\/gu, '/').split('/').pop()
    if (name !== undefined && name.length > 0) names.add(name)
  }
  return names
}
/**
 * Collect top-level directories under the sibling assets directory that a
 * document references, so shared directories are never removed.
 * @param {string} text - Markdown source.
 * @returns {Set<string>} referenced directory names.
 */
function collectAssetDirectories(text) {
  const directories = new Set()
  const pattern = /!?\[[^\]\n]*\]\(([^)\s]+)\)/gu
  let match
  while ((match = pattern.exec(text)) !== null) {
    const path = localFilePath(match[1])
    if (path === undefined) continue
    const normalized = path.replace(/\\/gu, '/').replace(/^\.\//u, '')
    const marker = normalized.lastIndexOf('/assets/')
    const relative = normalized.startsWith('assets/')
      ? normalized.slice('assets/'.length)
      : marker === -1 ? '' : normalized.slice(marker + '/assets/'.length)
    const slash = relative.indexOf('/')
    if (slash > 0) directories.add(relative.slice(0, slash))
  }
  return directories
}

/* ------------------------------------------------------------------ */
/* Drafts (localStorage)                                              */
/* ------------------------------------------------------------------ */

/**
 * The localStorage key of one file's unsaved draft.
 * @param {{ sessionId: string, path: string }} target - file coordinates.
 * @returns {string} the draft key.
 */
function draftKey(target) {
  return `${DRAFT_PREFIX}${target.sessionId}:${target.path}`
}

/**
 * Read one saved draft.
 * @param {string} key - draft key.
 * @returns {{ text: string, eol: string, bom: boolean, baseVersion: string | null } | undefined} the draft.
 */
function readDraft(key) {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    if (raw === null || raw === undefined) return undefined
    const parsed = JSON.parse(raw)
    if (typeof parsed?.text !== 'string') return undefined
    return {
      text: parsed.text,
      eol: parsed.eol === '\r\n' ? '\r\n' : '\n',
      bom: parsed.bom === true,
      baseVersion: typeof parsed.baseVersion === 'string' ? parsed.baseVersion : null,
    }
  } catch {
    return undefined
  }
}

/**
 * Persist one draft; storage failures are non-fatal.
 * @param {string} key - draft key.
 * @param {{ text: string, eol: string, bom: boolean, baseVersion: string | null }} value - draft value.
 * @returns {void}
 */
function writeDraft(key, value) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify({
      text: value.text,
      eol: value.eol,
      bom: value.bom,
      baseVersion: value.baseVersion,
      savedAt: Date.now(),
    }))
  } catch {
    // A full or unavailable storage loses only the crash-safety net.
  }
}

/**
 * Drop one draft.
 * @param {string} key - draft key.
 * @returns {void}
 */
function clearDraft(key) {
  try {
    globalThis.localStorage?.removeItem(key)
  } catch {
    // Ignore an unavailable storage.
  }
}

/* ------------------------------------------------------------------ */
/* Per-tab state                                                      */
/* ------------------------------------------------------------------ */

/** @type {Map<string, Record<string, unknown>>} state that must outlive the mounted body. */
const BUCKETS = new Map()
/** @type {Map<string, { from: { sessionId: string, path: string }, to: { sessionId: string, path: string } }>} paths followed after an external rename, per tab. */
const TARGET_OVERRIDES = new Map()

/** Latest saved text and version per file, shared by duplicate editor tabs. */
const SHARED_VERSIONS = new Map()
/** Per-file save promise chains, so duplicate tabs cannot race writes. */
const SAVE_QUEUES = new Map()

/**
 * Shared identity of one file.
 * @param {{ sessionId: string, path: string }} target - file coordinates.
 * @returns {string} the map key.
 */
function fileKeyOf(target) {
  return `${target.sessionId}:${target.path}`
}

/**
 * Serialize one file write behind any write already in flight for the same file.
 * @param {string} key - file key.
 * @param {() => Promise<object>} run - write operation.
 * @returns {Promise<object>} the operation result.
 */
function serializeFileWrite(key, run) {
  const previous = SAVE_QUEUES.get(key) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(run)
  SAVE_QUEUES.set(key, current)
  return current.finally(() => {
    if (SAVE_QUEUES.get(key) === current) SAVE_QUEUES.delete(key)
  })
}

/**
 * The empty editor state for one tab.
 * @returns {Record<string, unknown>} fresh state.
 */
function freshState() {
  return {
    phase: 'idle',
    targetKey: '',
    text: '',
    savedText: '',
    baseVersion: null,
    eol: '\n',
    bom: false,
    bytes: 0,
    dirty: false,
    saving: false,
    conflict: false,
    conflictKind: 'external',
    externalText: null,
    externalVersion: null,
    replaceToken: 0,
    message: '',
    notice: '',
    savedAt: 0,
  }
}

/**
 * Read or create one tab's retained state.
 * @param {string} tabId - owning tab identity.
 * @returns {Record<string, unknown>} the tab's state.
 */
function bucketFor(tabId) {
  let state = BUCKETS.get(tabId)
  if (state === undefined) {
    state = freshState()
    BUCKETS.set(tabId, state)
  }
  return state
}

/* ------------------------------------------------------------------ */
/* Styles                                                             */
/* ------------------------------------------------------------------ */

const CSS_TEXT = `
.mde-root {
  --mde-font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --mde-font-mono: var(--mde-font-mono);
  --mde-radius: 8px;
  --mde-panel-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
  --mde-z-tooltip: 90;
  --mde-z-popover: 95;
  --mde-z-format: 96;
  display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
}
.mde-surface { background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--mde-radius); box-shadow: var(--mde-panel-shadow); }
.mde-popover { position: fixed; z-index: var(--mde-z-popover); display: flex; flex-direction: column; gap: 6px; padding: 8px; max-width: calc(100vw - 24px); }
.mde-popover-actions { display: flex; align-items: center; gap: 6px; }
.mde-popover-title { font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.mde-field { box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 1.55; padding: 5px 7px; outline: none; }
.mde-field:focus { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent); }
.mde-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent); }
.mde-spacer { flex: 1 1 auto; }
.mde-fmt { padding: 1px 6px; line-height: 1.4; }
.mde-btn { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 6px; padding: 2px 8px; font-size: 12px; cursor: pointer; }
.mde-btn:disabled { opacity: 0.45; cursor: default; }
.mde-conflict { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); font-size: 12px; color: var(--dsw-alias-state-warn-primary); }
.mde-center { flex: 1 1 auto; display: flex; align-items: center; justify-content: center; padding: 24px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.mde-cm-wrap { position: relative; display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.mde-cm { flex: 1 1 auto; min-height: 0; overflow: hidden; }
/* Right-edge heading outline: native DSH surface/menu tokens, no custom palette. */
/* Compact heading rail matching the conversation TurnNavigator: fixed pitch,
   internally scrolling frame, native ticks and native preview card. */
.mde-toc { position: absolute; z-index: 24; top: 50%; right: 12px; width: 28px; transform: translateY(-50%); }
.mde-toc-scroller { max-height: min(60vh, 420px); overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none; }
.mde-toc-scroller::-webkit-scrollbar { display: none; }
.mde-toc-marks { position: relative; padding: 6px 0; }
.mde-toc-mark { position: relative; display: block; width: 28px; height: 10px; padding: 0; border: 0; border-radius: 8px; background: transparent; cursor: pointer; }
.mde-toc-mark::before { position: absolute; top: 50%; right: 0; width: 20px; height: 2px; border-radius: 2px; background: var(--dsw-alias-border-l4, color-mix(in srgb, var(--dsw-alias-label-secondary) 38%, transparent)); content: ''; transform: translateY(-50%) scaleX(0.6); transform-origin: right center; transition: transform 140ms ease, background-color 140ms ease; }
.mde-toc-mark-level-1::before { width: 20px; }
.mde-toc-mark-level-2::before { width: 16px; opacity: 0.82; }
.mde-toc-mark-level-3::before { width: 12px; opacity: 0.72; }
.mde-toc-mark-level-4::before { width: 9px; opacity: 0.62; }
.mde-toc-mark-level-5::before, .mde-toc-mark-level-6::before { width: 7px; opacity: 0.55; }
.mde-toc-mark-active.mde-toc-mark-level-3::before { width: 14px; }
.mde-toc-mark-active.mde-toc-mark-level-4::before { width: 12px; }
.mde-toc-mark-active.mde-toc-mark-level-5::before, .mde-toc-mark-active.mde-toc-mark-level-6::before { width: 10px; }
.mde-toc-mark-preview::before { transform: translateY(-50%) scaleX(0.9); background: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); opacity: 1; }
.mde-toc-mark-active::before { transform: translateY(-50%) scaleX(1); background: var(--dsw-alias-label-primary); opacity: 1; }
.mde-toc-mark:focus-visible { outline: none; }
.mde-toc-mark:focus-visible::before { transform: translateY(-50%) scaleX(1); background: var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); }
.mde-toc-preview { position: absolute; right: calc(100% + 10px); width: max-content; max-width: min(280px, 48vw); padding: 8px 10px; border: 0; border-radius: var(--dsw-radius-lg, 8px); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-overlay)); box-shadow: var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, 0.18)); pointer-events: none; transform: translateY(-50%); animation: mde-toc-preview-enter 120ms ease-out; }
.mde-toc-preview-title { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; font: var(--dsw-font-xs-strong-13, 600 13px/18px var(--mde-font-ui)); }
.mde-toc-preview-meta { margin-top: 3px; color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary)); font: var(--dsw-font-xxs-12, 400 12px/16px var(--mde-font-ui)); }
@keyframes mde-toc-preview-enter { from { opacity: 0; transform: translate(4px, -50%); } to { opacity: 1; transform: translate(0, -50%); } }
@media (max-width: 900px) { .mde-toc { display: none; } }

.mde-doc-titlebar { flex: 0 0 auto; padding: 22px 0 8px; }
.mde-doc-title { box-sizing: border-box; width: min(100%, 960px); margin: 0 auto; padding: 0 44px; color: var(--dsw-alias-label-primary); font-size: 28px; line-height: 1.34; font-weight: 700; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.mde-root[data-has-doc-title="true"] .mde-cm .cm-content { padding-top: 14px; }
@media (max-width: 820px) { .mde-doc-title { padding: 0 22px; font-size: 24px; } }
.mde-cm .cm-editor { height: 100%; background: transparent; }
.mde-cm .cm-editor.cm-focused { outline: none; }
.mde-cm .cm-scroller { overflow: auto; font-family: var(--mde-font-ui); }
/* CodeMirror's base theme makes .cm-content a flex child with flex-grow: 2,
   so a plain width/margin cannot cap and center the reading column. Zero the
   grow and center with auto margins; the editor still measures the same DOM. */
.mde-cm .cm-content { box-sizing: border-box; flex-grow: 0 !important; flex-shrink: 0 !important; width: min(100%, 960px) !important; margin-left: auto !important; margin-right: auto !important; padding: 30px 44px 30vh; font-size: 15px; line-height: 1.92; letter-spacing: 0.004em; caret-color: var(--dsw-alias-brand-primary); }
@media (max-width: 820px) { .mde-cm .cm-content { padding-left: 22px; padding-right: 22px; } }
.mde-cm .cm-line { margin: 0; padding: 0; }
/* Line spacing must never use vertical margins: CodeMirror measures line boxes
   from their DOM rects, margins are excluded, and the height map then drifts
   with every line (the caret/cursor ends up lower than the click). */
.mde-cm .cm-cursor { border-left-color: var(--dsw-alias-brand-primary); }
.mde-cm .cm-selectionBackground, .mde-cm .cm-editor ::selection { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent) !important; }
.mde-cm .cm-activeLine { background: transparent; }
/* Headings get tighter line boxes and vertical padding for hierarchy. Padding
   is measured by CodeMirror; vertical margins would be excluded. */
.mde-cm .mde-h1 { font-size: 1.88em; line-height: 1.34; font-weight: 700; padding: 0.52em 0 0.2em; }
.mde-cm .mde-h2 { font-size: 1.56em; line-height: 1.38; font-weight: 700; padding: 0.55em 0 0.16em; }
.mde-cm .mde-h3 { font-size: 1.3em; line-height: 1.43; font-weight: 650; padding: 0.45em 0 0.12em; }
.mde-cm .mde-h4 { font-size: 1.15em; line-height: 1.5; font-weight: 650; padding: 0.36em 0 0.08em; }
.mde-cm .mde-h5 { font-size: 1.05em; line-height: 1.56; font-weight: 650; padding: 0.28em 0 0.05em; }
.mde-cm .mde-h6 { font-size: 0.96em; line-height: 1.62; font-weight: 650; padding: 0.22em 0 0.04em; color: var(--dsw-alias-label-secondary); }
.mde-cm .mde-strong { font-weight: 700; }
.mde-cm .mde-em { font-style: italic; }
.mde-cm .mde-strike { text-decoration: line-through; color: var(--dsw-alias-label-secondary); }
.mde-cm .mde-u { text-decoration: underline; text-underline-offset: 2px; }
.mde-cm .mde-highlight { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 22%, transparent); border-radius: 3px; padding: 0 1px; }
.mde-cm .mde-inlinecode { font-family: var(--mde-font-mono); font-size: 0.88em; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); border-radius: 4px; padding: 0.05em 0.3em; }
.mde-cm .mde-link { color: var(--dsw-alias-brand-primary); text-decoration: underline; text-decoration-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent); text-underline-offset: 2px; cursor: pointer; }
.mde-cm .mde-link:hover { text-decoration-color: currentColor; }
.mde-cm .mde-source { color: var(--dsw-alias-label-secondary); font-family: var(--mde-font-mono); font-size: 0.9em; font-weight: 500; letter-spacing: 0; }
.mde-cm .mde-quote { border-left: 3px solid var(--dsw-alias-border-l2); padding-left: 14px; color: var(--dsw-alias-label-secondary); font-style: italic; line-height: 1.92; }
/* The code block tint is derived from the label colour so it stays visible in
   both the light (white surfaces) and dark themes. */
.mde-cm .mde-codeblock { background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, var(--dsw-alias-bg-base)); border-left: 3px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); padding-left: 12px; font-family: var(--mde-font-mono); font-size: 0.9em; line-height: 1.8; }
.mde-cm .mde-codeblock-first { border-top-left-radius: 6px; border-top-right-radius: 6px; }
.mde-cm .mde-codeblock-last { border-bottom-left-radius: 6px; border-bottom-right-radius: 6px; }
.mde-cm .mde-fence { color: var(--dsw-alias-label-secondary); font-size: 0.82em; line-height: 2.13; }
.mde-cm .mde-fenceinfo { color: var(--dsw-alias-brand-primary); font-size: 0.78em; line-height: 2.24; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-base)); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); border-radius: 4px; padding: 0 5px; }
.mde-cm .mde-listmark { color: var(--dsw-alias-label-secondary); font-family: var(--mde-font-mono); }
.mde-cm .mde-tableline { background: var(--dsw-alias-bg-layer-1); font-family: var(--mde-font-mono); font-size: 0.9em; line-height: 1.8; }
.mde-cm .mde-tabledelim { color: var(--dsw-alias-label-secondary); }
.mde-cm .mde-rule { color: var(--dsw-alias-border-l2); letter-spacing: 0.15em; }
.mde-cm .mde-frontmatter { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-family: var(--mde-font-mono); font-size: 0.82em; line-height: 2.13; border-left: 3px solid var(--dsw-alias-border-l1); padding-left: 10px; }
.mde-cm .mde-image-line { padding: 12px 0 14px; text-align: center; }
.mde-cm .mde-image img { max-width: 100%; border-radius: 6px; vertical-align: bottom; cursor: zoom-in; }
.mde-cm .mde-file-line { padding: 4px 0; }
.mde-cm .mde-flow-gap { line-height: 0.42; }
.mde-cm .mde-flow-gap::before { content: none; }
.mde-file { display: flex; align-items: center; gap: 10px; width: 100%; max-width: none; box-sizing: border-box; margin: 4px 0; padding: 8px 12px 8px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); cursor: pointer; }
.mde-file:hover { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); }
.mde-file:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset: 2px; }
.mde-file-icon { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 7px; font: 700 10px/1 var(--mde-font-ui); letter-spacing: .02em; }
.mde-file-body { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.mde-file-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 1.3; }
.mde-file-meta { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font: 400 11px/1.2 var(--mde-font-ui); }
/* Extended-syntax widgets render seamlessly in the document flow: no card
   chrome. Clicking one reveals its source (extra widgets dispatch the cursor). */
.mde-cm .mde-extra { white-space: normal; cursor: text; }
/* Block widgets are measured by CodeMirror: vertical margins are excluded from
   the measured height and make every line below drift. Always use padding. */
.mde-cm .mde-extra-block { margin: 0; padding: 4px 0; border-radius: 6px; }
.mde-cm .mde-extra-block:hover { background: var(--dsw-alias-bg-layer-1); }
.mde-cm .mde-extra-body { overflow: visible; }
.mde-cm .mde-extra-body > table, .mde-cm .mde-extra-body > dl { margin: 2px 0; }
.mde-cm .mde-math-block { overflow-x: auto; }
.mde-cm .mde-mermaid { display: flex; justify-content: center; overflow-x: auto; }
.mde-cm .mde-extra-inline { display: inline-block; vertical-align: baseline; }
.mde-cm .mde-extra-error { color: var(--dsw-alias-state-warn-primary); font-size: 12px; }
.mde-cm .mde-extra-source { font-family: var(--mde-font-mono); font-size: 12px; white-space: pre-wrap; margin: 4px 0 0; }
.mde-cm .mde-mermaid svg { max-width: 100%; height: auto; }
/* Same invariant as .mde-extra-block: padding, never vertical margin. */
.mde-table-block { position: relative; padding: 18px 0; }
.mde-table-handle { width: 24px; height: 24px; cursor: grab; }
.mde-table-handle, .mde-table-append { position: absolute; z-index: 3; display: flex; align-items: center; justify-content: center; padding: 0; border-radius: 50%; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1; cursor: pointer; opacity: 0; transition: opacity 0.12s ease, color 0.12s ease, border-color 0.12s ease, background 0.12s ease; }
.mde-table-block:hover .mde-table-handle, .mde-table-block:hover .mde-table-append { opacity: 0.95; }
.mde-table-handle:hover, .mde-table-append:hover { color: #fff; background: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
.mde-table-block.mde-table-dragging { cursor: grabbing; }
.mde-table-block.mde-table-dragging .mde-table { user-select: none; }
.mde-table-block.mde-table-dragging .mde-table-handle { opacity: 1; }
.mde-table-handle.mde-table-handle-dragging { width: 30px; height: 22px; border-radius: 11px; color: #fff; background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); box-shadow: 0 3px 10px rgba(0, 0, 0, 0.22); letter-spacing: 1px; cursor: grabbing; }
.mde-table-handle.mde-table-handle-static { cursor: pointer; }
.mde-table-drag-target { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent) !important; }
.mde-table-drop-line { position: absolute; z-index: 5; border-radius: 2px; background: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 1px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); pointer-events: none; }
.mde-table-drop-line-column { width: 3px; transform: translateX(-50%); }
.mde-table-drop-line-row { height: 3px; transform: translateY(-50%); }
.mde-table-block.mde-table-drag-axis-column .mde-table-drag-source { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, transparent) !important; box-shadow: inset 2px 0 0 var(--dsw-alias-brand-primary), inset -2px 0 0 var(--dsw-alias-brand-primary); }
.mde-table-block.mde-table-drag-axis-column thead th.mde-table-drag-source { box-shadow: inset 2px 0 0 var(--dsw-alias-brand-primary), inset -2px 0 0 var(--dsw-alias-brand-primary), inset 0 2px 0 var(--dsw-alias-brand-primary); }
.mde-table-block.mde-table-drag-axis-column tbody tr:last-child td.mde-table-drag-source { box-shadow: inset 2px 0 0 var(--dsw-alias-brand-primary), inset -2px 0 0 var(--dsw-alias-brand-primary), inset 0 -2px 0 var(--dsw-alias-brand-primary); }
.mde-table-block.mde-table-drag-axis-row .mde-table-drag-source { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, transparent) !important; box-shadow: inset 0 2px 0 var(--dsw-alias-brand-primary), inset 0 -2px 0 var(--dsw-alias-brand-primary); }
.mde-table-block.mde-table-drag-axis-row .mde-table-drag-source:first-child { box-shadow: inset 0 2px 0 var(--dsw-alias-brand-primary), inset 0 -2px 0 var(--dsw-alias-brand-primary), inset 2px 0 0 var(--dsw-alias-brand-primary); }
.mde-table-block.mde-table-drag-axis-row .mde-table-drag-source:last-child { box-shadow: inset 0 2px 0 var(--dsw-alias-brand-primary), inset 0 -2px 0 var(--dsw-alias-brand-primary), inset -2px 0 0 var(--dsw-alias-brand-primary); }
.mde-table-handle-row { left: -24px; }
.mde-table-handle-column { top: 0; transform: translateX(-50%); }
.mde-table-append-row { left: -24px; bottom: 0; }
.mde-table-append-column { right: -24px; top: 0; }
.mde-cm .mde-table thead th { background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, var(--dsw-alias-bg-base)) !important; font-weight: 650; }
.mde-table-hover-row > td,
.mde-table-hover-col { background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, var(--dsw-alias-bg-base)) !important; }
.mde-table-hover-row > td.mde-table-hover-cell { background: color-mix(in srgb, #facc15 22%, var(--dsw-alias-bg-base)) !important; box-shadow: inset 0 0 0 1px color-mix(in srgb, #eab308 36%, transparent); }
.mde-table-source-toggle { margin: 0 6px 0 0; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); border-radius: 4px; padding: 0 6px; font-size: 11px; line-height: 1.7; cursor: pointer; vertical-align: middle; }
.mde-cm .mde-table { border-collapse: collapse; font-size: 13px; width: 100%; table-layout: auto; }
.mde-cm .mde-table th, .mde-cm .mde-table td { border: 1px solid var(--dsw-alias-border-l1); padding: 8px 12px; min-width: 88px; height: auto; box-sizing: border-box; vertical-align: top; text-align: left; white-space: normal; line-height: 1.62; }
.mde-cm .mde-table th { background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, var(--dsw-alias-bg-base)); font-weight: 650; }
.mde-cm .mde-table tbody tr:hover td { background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, var(--dsw-alias-bg-base)); }
.mde-cm .mde-table th:hover, .mde-cm .mde-table td:hover { outline: 2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, transparent); outline-offset: -2px; cursor: text; }
.mde-cell-strong { font-weight: 700; }
.mde-cell-em { font-style: italic; }
.mde-cell-strike { text-decoration: line-through; color: var(--dsw-alias-label-secondary); }
.mde-cell-highlight { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 22%, transparent); border-radius: 3px; padding: 0 1px; }
.mde-cell-code { font-family: var(--mde-font-mono); font-size: 0.88em; background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, var(--dsw-alias-bg-base)); border-radius: 4px; padding: 0.05em 0.3em; }
.mde-cell-link { color: var(--dsw-alias-brand-primary); text-decoration: underline; text-decoration-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent); text-underline-offset: 2px; }
.mde-cell-image { max-height: 22px; max-width: 100%; vertical-align: middle; border-radius: 3px; }
.mde-cell-math { font-size: 1em; }
.mde-cell-editor { gap: 3px; padding: 3px; border-radius: 6px; }
.mde-cell-input { width: 100%; min-height: 26px; max-height: 220px; resize: none; overflow-y: auto; font-family: var(--mde-font-mono); font-size: 13px; line-height: 1.5; padding: 3px 6px; }
.mde-cell-underline { text-decoration: underline; text-underline-offset: 2px; }
.mde-cell-br { line-height: 0; }
.mde-lightbox { position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center; overflow: hidden; background: rgba(0, 0, 0, 0.86); backdrop-filter: blur(6px); }
.mde-lightbox-stage { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; touch-action: none; }
.mde-lightbox-image { user-select: none; border-radius: 6px; background: transparent; box-shadow: 0 24px 80px rgba(0, 0, 0, 0.5); transition: transform 0.08s ease-out; will-change: transform; }
.mde-lightbox-toolbar { position: absolute; bottom: 26px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 4px; padding: 4px 6px; border-radius: 10px; background: rgba(30, 30, 32, 0.82); border: 1px solid rgba(255, 255, 255, 0.14); backdrop-filter: blur(10px); }
.mde-lightbox-tool { min-width: 30px; height: 26px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: #f2f2f3; font-size: 12px; line-height: 1; cursor: pointer; }
.mde-lightbox-tool:hover { background: rgba(255, 255, 255, 0.16); }
.mde-lightbox-minimap { position: absolute; left: 22px; bottom: 22px; width: 128px; border-radius: 8px; overflow: hidden; border: 1px solid rgba(255, 255, 255, 0.22); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45); cursor: crosshair; background: rgba(0, 0, 0, 0.3); }
.mde-lightbox-minimap-image { display: block; width: 100%; height: auto; opacity: 0.82; }
.mde-lightbox-minimap-viewport { position: absolute; border: 1.5px solid var(--dsw-alias-state-warn-primary); border-radius: 3px; box-shadow: 0 0 0 999px rgba(0, 0, 0, 0.28); pointer-events: none; }
.mde-lightbox-close { position: absolute; top: 16px; right: 20px; width: 34px; height: 34px; border-radius: 50%; border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(30, 30, 32, 0.72); color: #fff; font-size: 20px; line-height: 1; cursor: pointer; backdrop-filter: blur(8px); }
.mde-lightbox-close:hover { background: rgba(255, 255, 255, 0.2); }
.mde-footnote-tip { position: fixed; z-index: var(--mde-z-tooltip); max-width: 360px; padding: 7px 10px; font-size: 12px; line-height: 1.65; color: var(--dsw-alias-label-primary); pointer-events: none; }
.mde-footnote-tip-label { color: var(--dsw-alias-brand-primary); font-weight: 650; margin-right: 4px; }
.mde-footnote-editor { width: 340px; }

.mde-footnote-input { width: 100%; min-height: 62px; max-height: 180px; resize: vertical; }
.mde-link-editor { width: 380px; }
.mde-field-row { display: flex; align-items: center; gap: 8px; }
.mde-field-label { flex: 0 0 56px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.mde-link-editor-input { flex: 1 1 auto; min-width: 0; }
.mde-format-bar { position: fixed; z-index: var(--mde-z-format); transform: translate(-50%, -100%); display: flex; flex-direction: column; gap: 2px; padding: 4px; }
.mde-format-row { display: flex; align-items: center; gap: 1px; }
.mde-format-btn { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 1; cursor: pointer; white-space: nowrap; }
.mde-format-btn:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); }
.mde-format-btn.mde-format-btn-active { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 13%, transparent); }
.mde-format-menuitem-active { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent); }
.mde-fmt-icon { display: block; width: 15px; height: 15px; }
.mde-format-sep { width: 1px; height: 16px; background: var(--dsw-alias-border-l2); margin: 0 3px; }
.mde-format-blockbtn { width: auto; padding: 0 7px; gap: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.mde-format-blockbtn:hover { color: var(--dsw-alias-label-primary); }
.mde-format-blocktype { position: relative; }
.mde-format-caret { margin-left: 3px; font-size: 9px; opacity: 0.7; }
.mde-format-menu { position: absolute; top: calc(100% + 5px); left: 0; display: flex; flex-direction: column; min-width: 116px; padding: 3px; border-radius: 6px; }
.mde-format-menuitem { text-align: left; border: 0; background: transparent; color: var(--dsw-alias-label-primary); padding: 5px 8px; font-size: 12px; border-radius: 4px; cursor: pointer; }
.mde-format-menuitem:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); }
.mde-cm .mde-properties { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0; font-size: 12px; }
.mde-cm .mde-properties dt { color: var(--dsw-alias-label-secondary); }
.mde-cm .mde-properties dd { margin: 0; white-space: pre-wrap; word-break: break-word; }
.mde-cm .mde-list-gap { height: 6px; }
.mde-cm .mde-footnote-ref { color: var(--dsw-alias-brand-primary); font-size: 0.72em; font-weight: 650; vertical-align: super; line-height: 0; cursor: pointer; }
.mde-cm .mde-footnote-ref:hover { text-decoration: underline; }
.mde-cm .mde-footnote-def { position: relative; color: var(--dsw-alias-label-secondary); font-size: 0.94em; }
.mde-cm .mde-footnote-marker { position: absolute; left: 0; top: 0.18em; font-size: 0.72em; font-weight: 650; color: var(--dsw-alias-brand-primary); cursor: pointer; white-space: nowrap; }
.mde-cm .mde-footnote-marker:hover { text-decoration: underline; }
.mde-cm .mde-li-line { position: relative; }
.mde-cm .mde-li-line::before { content: attr(data-li-label); position: absolute; top: 0; left: var(--li-marker-left); width: var(--li-marker-width); box-sizing: border-box; padding-right: 0.5em; text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; color: color-mix(in srgb, var(--dsw-alias-label-primary) 60%, transparent); pointer-events: none; }
.mde-cm .mde-li-line[data-li-kind="bullet"]::before { font-weight: 700; }
.mde-cm .mde-task { width: 0.95em; height: 0.95em; margin: 0 0.4em 0 0; vertical-align: -0.06em; accent-color: var(--dsw-alias-brand-primary); }
.mde-cm .mde-li-line .mde-task { position: absolute; left: var(--li-marker-left); top: 0.4em; width: 0.95em; height: 0.95em; margin: 0; }
`

/* ------------------------------------------------------------------ */
/* Extended-syntax renderers (overridable through ctx.markdownExtras)  */
/* ------------------------------------------------------------------ */

/** Registries that already received the built-ins; the registry itself lives in main. */
const builtinExtrasSeen = new WeakSet()

/**
 * Detect the active colour scheme from the shell's base background token.
 * @returns {'default' | 'dark'} mermaid theme name.
 */
function detectTheme() {
  try {
    const body = document.body
    // The shell marks the dark theme on the body element; this is the theme the
    // app actually renders, unlike the OS preference.
    if (body !== null && body.hasAttribute('data-ds-dark-theme')) return 'dark'
    if (body !== null) {
      const scheme = getComputedStyle(body).colorScheme ?? ''
      if (scheme.includes('dark') && !scheme.includes('light')) return 'dark'
      if (scheme.includes('light') && !scheme.includes('dark')) return 'default'
    }
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--dsw-alias-bg-base').trim()
    const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/u.exec(raw)
    if (match !== null) {
      const luminance = (0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3])) / 255
      return luminance < 0.5 ? 'dark' : 'default'
    }
  } catch {
    // Fall through to the media query.
  }
  // Only trust the OS preference when the app exposes no explicit theme.
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true ? 'dark' : 'default'
}

/* ------------------------------------------------------------------ */
/* GFM tables: model, inline cell rendering, editing operations        */
/* ------------------------------------------------------------------ */

/**
 * Split one table row into cells, keeping each cell's source offsets so an
 * edit can replace exactly that cell. Escaped pipes (`\|`) and pipes inside
 * inline code do not split.
 * @param {string} line - one table row line.
 * @returns {Array<{ raw: string, from: number, to: number }>} cells.
 */
function tableRowCells(line) {
  const cells = []
  const length = line.length
  const firstNonSpace = line.search(/\S/u)
  const hasLeadingPipe = firstNonSpace !== -1 && line[firstNonSpace] === '|'
  let start = hasLeadingPipe ? firstNonSpace + 1 : 0
  let index = start
  const push = (from, to) => {
    let begin = from
    let finish = to
    while (begin < finish && /\s/u.test(line[begin])) begin += 1
    while (finish > begin && /\s/u.test(line[finish - 1])) finish -= 1
    cells.push({ raw: line.slice(begin, finish), from: begin, to: finish })
  }
  while (index < length) {
    const character = line[index]
    if (character === '\\') {
      index += 2
      continue
    }
    if (character === '`') {
      let run = 1
      while (line[index + run] === '`') run += 1
      const close = line.indexOf('`'.repeat(run), index + run)
      index = close === -1 ? index + run : close + run
      continue
    }
    if (character === '|') {
      push(start, index)
      index += 1
      start = index
      continue
    }
    index += 1
  }
  push(start, length)
  const trailing = line.replace(/\s+$/u, '')
  if (cells.length > 1 && trailing.endsWith('|') && cells[cells.length - 1].raw === '') cells.pop()
  return cells
}

/**
 * @param {{ raw: string }} cell - one delimiter cell.
 * @returns {boolean} whether the cell is a GFM alignment marker.
 */
function isDelimiterCell(cell) {
  return /^:?-+:?$/u.test(cell.raw)
}

/**
 * @param {{ raw: string }} cell - one delimiter cell.
 * @returns {'' | 'left' | 'center' | 'right'} alignment.
 */
function alignmentOf(cell) {
  if (cell === undefined) return ''
  const left = cell.raw.startsWith(':')
  const right = cell.raw.endsWith(':')
  return left && right ? 'center' : right ? 'right' : left ? 'left' : ''
}

/**
 * Parse a table block into rows of cells with offsets.
 * @param {string} code - table source.
 * @returns {object | undefined} the model, or undefined when the block is not a GFM table.
 */
function parseTable(code) {
  const lines = code.split('\n')
  if (lines.length < 2) return undefined
  const headerCells = tableRowCells(lines[0])
  const delimiterCells = tableRowCells(lines[1])
  if (delimiterCells.length === 0 || !delimiterCells.every(isDelimiterCell)) return undefined
  if (headerCells.length === 0) return undefined
  const columns = headerCells.length
  const align = []
  for (let index = 0; index < columns; index += 1) align.push(alignmentOf(delimiterCells[index]))
  const padCells = (cells) => {
    const result = cells.slice(0, columns)
    while (result.length < columns) result.push({ raw: '', from: 0, to: 0 })
    return result
  }
  const header = { cells: padCells(headerCells), lineStart: 0 }
  const body = []
  let offset = lines[0].length + 1 + lines[1].length + 1
  for (const line of lines.slice(2)) {
    body.push({ cells: padCells(tableRowCells(line)), lineStart: offset })
    offset += line.length + 1
  }
  return { align, header, body }
}

/**
 * Serialize a table model back to canonical GFM source.
 * @param {object} model - parsed table model.
 * @returns {string} table source.
 */
function serializeTable(model) {
  const cells = (row) => model.align.map((_, index) => row.cells[index]?.raw ?? '')
  const rowText = (row) => `| ${cells(row).join(' | ')} |`
  const delimiter = `| ${model.align.map((alignment) => alignment === 'center' ? ':---:' : alignment === 'right' ? '---:' : alignment === 'left' ? ':---' : '---').join(' | ')} |`
  return [rowText(model.header), delimiter, ...model.body.map(rowText)].join('\n')
}

/**
 * Escape one cell value for table source: pipes are separators and rows are
 * single-line, so both are normalised here.
 * @param {string} value - raw cell value.
 * @returns {string} escaped cell text.
 */
function escapeCellText(value) {
  const lines = String(value ?? '').replace(/\r\n?/gu, '\n').split('\n').map((line) => line.trim())
  return lines.join('<br>').replace(/(?<!\\)\|/gu, '\\|')
}

/**
 * Decode one cell value for the cell editor: `<br>` becomes a newline.
 * @param {string} raw - cell source.
 * @returns {string} editable text.
 */
function decodeCellValue(raw) {
  return String(raw ?? '').replace(/<br\s*\/?>/giu, '\n')
}

/**
 * Locate the table node around one block start.
 * @param {import('@codemirror/state').EditorState} state - editor state.
 * @param {number} hint - previous table start.
 * @returns {any | null} the syntax node.
 */
function locateTable(state, hint) {
  const position = Math.max(0, Math.min(hint + 1, state.doc.length))
  for (let node = syntaxTree(state).resolveInner(position, 1); node !== null; node = node.parent) {
    if (node.name === 'Table') return node
  }
  return null
}

/**
 * Replace one cell of the current table with new raw text.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - known table start.
 * @param {number} rowIndex - 0 = header, 1+ = body row.
 * @param {number} columnIndex - cell column.
 * @param {string} value - new cell text.
 * @returns {boolean} whether the change was dispatched.
 */
function commitTableCell(view, tableFrom, rowIndex, columnIndex, value) {
  const node = locateTable(view.state, tableFrom)
  if (node === null) return false
  const model = parseTable(view.state.sliceDoc(node.from, node.to))
  if (model === undefined) return false
  const row = rowIndex === 0 ? model.header : model.body[rowIndex - 1]
  if (row === undefined) return false
  const cell = row.cells[columnIndex]
  if (cell === undefined) return false
  const insert = escapeCellText(value)
  if (cell.from === cell.to && insert.length === 0) return true
  view.dispatch({
    changes: { from: node.from + row.lineStart + cell.from, to: node.from + row.lineStart + cell.to, insert },
  })
  return true
}

/**
 * Run one structural table mutation and rewrite the whole table block.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - known table start.
 * @param {(model: object) => boolean | void} mutate - mutation; return false to abort.
 * @returns {boolean} whether the change was dispatched.
 */
function mutateTable(view, tableFrom, mutate) {
  const node = locateTable(view.state, tableFrom)
  if (node === null) return false
  const model = parseTable(view.state.sliceDoc(node.from, node.to))
  if (model === undefined) return false
  if (mutate(model) === false) return false
  view.dispatch({ changes: { from: node.from, to: node.to, insert: serializeTable(model) } })
  return true
}

/** @returns {object} one empty body row with the model's width. */
function emptyRow(model) {
  return { cells: model.align.map(() => ({ raw: '', from: 0, to: 0 })), lineStart: 0 }
}

/**
 * Insert one body row after the given display row (0 = header).
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} rowIndex - display row index.
 * @returns {boolean} whether the change was dispatched.
 */
function insertTableRow(view, tableFrom, rowIndex) {
  return mutateTable(view, tableFrom, (model) => {
    const at = Math.min(Math.max(rowIndex, 0), model.body.length)
    model.body.splice(at, 0, emptyRow(model))
  })
}

/**
 * Final index after removing one item and inserting it at a slot measured in
 * the original list. Shared by row and column drop handling.
 * @param {number} source - original source index.
 * @param {number} slot - insertion slot in the original list.
 * @param {number} length - list length.
 * @returns {number} final index.
 */
function finalIndexAfterMove(source, slot, length) {
  return Math.max(0, Math.min(length - 1, slot - (source < slot ? 1 : 0)))
}

/**
 * Move one body row to another display position. The header stays the header;
 * dropping onto the header inserts at the top of the body.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} fromRow - source display row (1-based body).
 * @param {number} toRow - target display row (0 = header).
 * @returns {boolean} whether the change was dispatched.
 */
function moveTableRow(view, tableFrom, fromRow, toRow) {
  if (fromRow <= 0 || fromRow === toRow) return false
  return mutateTable(view, tableFrom, (model) => {
    const from = fromRow - 1
    if (from < 0 || from >= model.body.length) return false
    const target = toRow <= 0 ? 0 : Math.min(model.body.length - 1, toRow - 1)
    const [row] = model.body.splice(from, 1)
    model.body.splice(target, 0, row)
  })
}

/**
 * Move one column (alignment, header and every body cell) to another index.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} fromColumn - source column.
 * @param {number} toColumn - target column.
 * @returns {boolean} whether the change was dispatched.
 */
function moveTableColumn(view, tableFrom, fromColumn, toColumn) {
  if (fromColumn === toColumn) return false
  return mutateTable(view, tableFrom, (model) => {
    if (fromColumn < 0 || fromColumn >= model.align.length || toColumn < 0 || toColumn >= model.align.length) return false
    const move = (list) => {
      const [item] = list.splice(fromColumn, 1)
      list.splice(toColumn, 0, item)
    }
    move(model.align)
    move(model.header.cells)
    for (const row of model.body) move(row.cells)
  })
}

/**
 * Delete one body row; the header row cannot be deleted.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} rowIndex - display row index.
 * @returns {boolean} whether the change was dispatched.
 */
function deleteTableRow(view, tableFrom, rowIndex) {
  if (rowIndex <= 0) return false
  return mutateTable(view, tableFrom, (model) => {
    if (model.body.length <= 1) return false
    model.body.splice(rowIndex - 1, 1)
  })
}

/**
 * Insert one column after the given column.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} columnIndex - column index.
 * @returns {boolean} whether the change was dispatched.
 */
function insertTableColumn(view, tableFrom, columnIndex) {
  return mutateTable(view, tableFrom, (model) => {
    const at = Math.min(Math.max(columnIndex + 1, 0), model.align.length)
    model.align.splice(at, 0, '')
    model.header.cells.splice(at, 0, { raw: '', from: 0, to: 0 })
    for (const row of model.body) row.cells.splice(at, 0, { raw: '', from: 0, to: 0 })
  })
}

/**
 * Delete one column; the last remaining column cannot be deleted.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} columnIndex - column index.
 * @returns {boolean} whether the change was dispatched.
 */
function deleteTableColumn(view, tableFrom, columnIndex) {
  return mutateTable(view, tableFrom, (model) => {
    if (model.align.length <= 1) return false
    if (columnIndex < 0 || columnIndex >= model.align.length) return false
    model.align.splice(columnIndex, 1)
    model.header.cells.splice(columnIndex, 1)
    for (const row of model.body) row.cells.splice(columnIndex, 1)
  })
}

/**
 * Cycle one column's alignment: default → left → center → right → default.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} columnIndex - column index.
 * @returns {boolean} whether the change was dispatched.
 */
function cycleTableAlign(view, tableFrom, columnIndex) {
  return mutateTable(view, tableFrom, (model) => {
    if (columnIndex < 0 || columnIndex >= model.align.length) return false
    const order = ['', 'left', 'center', 'right']
    model.align[columnIndex] = order[(order.indexOf(model.align[columnIndex]) + 1) % order.length]
  })
}

/**
 * Paste a matrix (TSV) into the table starting at one cell.
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} rowIndex - display row index.
 * @param {number} columnIndex - column index.
 * @param {string[][]} matrix - pasted cells.
 * @returns {boolean} whether the change was dispatched.
 */
function pasteTableMatrix(view, tableFrom, rowIndex, columnIndex, matrix) {
  if (!Array.isArray(matrix) || matrix.length === 0) return false
  return mutateTable(view, tableFrom, (model) => {
    const width = Math.max(...matrix.map((row) => row.length))
    while (model.align.length < columnIndex + width) {
      model.align.push('')
      model.header.cells.push({ raw: '', from: 0, to: 0 })
      for (const row of model.body) row.cells.push({ raw: '', from: 0, to: 0 })
    }
    const neededRows = rowIndex === 0 ? Math.max(0, matrix.length - 1) : rowIndex - 1 + matrix.length
    while (model.body.length < neededRows) model.body.push(emptyRow(model))
    matrix.forEach((row, rowOffset) => {
      const displayRow = rowIndex + rowOffset
      const target = displayRow === 0 ? model.header : model.body[displayRow - 1]
      if (target === undefined) return
      row.forEach((cellValue, columnOffset) => {
        while (target.cells.length <= columnIndex + columnOffset) target.cells.push({ raw: '', from: 0, to: 0 })
        target.cells[columnIndex + columnOffset] = { raw: escapeCellText(cellValue), from: 0, to: 0 }
      })
    })
  })
}

/**
 * Render one inline Markdown fragment for a table cell: bold, italic, inline
 * code, strikethrough, highlight, links, images, inline math, `<br>` line
 * breaks and `<u>` underline. Built as DOM nodes (never innerHTML) so cell text
 * cannot inject markup; the two allowed inline HTML tags are `br` and `u`.
 * @param {string} raw - cell source.
 * @param {object} context - renderer request (resolveImage/openUrl/loadChunk).
 * @param {number} depth - recursion depth guard.
 * @returns {DocumentFragment} rendered inline content.
 */
function renderInline(raw, context, depth = 0) {
  const fragment = document.createDocumentFragment()
  const text = String(raw ?? '')
  if (depth > 6) {
    fragment.append(document.createTextNode(text))
    return fragment
  }
  const pattern = /(?<tick>`+)(?<code>[\s\S]*?)\k<tick>|!\[(?<imageAlt>[^\]]*)\]\((?<imageUrl>[^)\s]*)\)|\[(?<linkLabel>[^\]]*)\]\((?<linkUrl>[^)\s]*)\)|<u>(?<underline>[\s\S]*?)<\/u>|<br\s*\/?>|\$(?<math>[^$\n]+)\$|\*\*(?<bold>[\s\S]+?)\*\*|~~(?<strike>[\s\S]+?)~~|==(?<highlight>[^=\n]+)==|\*(?<em>[^*\n]+?)\*|\\(?<escaped>[\\`*_{}\[\]()#+.!~$>|<])/giu
  let last = 0
  let match
  while ((match = pattern.exec(text)) !== null) {
    const groups = match.groups ?? {}
    if (match.index > last) fragment.append(document.createTextNode(text.slice(last, match.index)))
    last = pattern.lastIndex
    if (groups.code !== undefined && groups.tick !== undefined) {
      const code = document.createElement('code')
      code.className = 'mde-cell-code'
      code.textContent = groups.code
      fragment.append(code)
    } else if (groups.imageAlt !== undefined) {
      const href = groups.imageUrl
      const source = context.resolveImage?.(href)
      if (source !== undefined && source !== null) {
        const image = document.createElement('img')
        image.className = 'mde-cell-image'
        image.src = source
        image.alt = groups.imageAlt
        image.loading = 'lazy'
        image.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          const rect = image.getBoundingClientRect()
          context.onImageOpen?.({
            src: source,
            alt: groups.imageAlt,
            rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          })
        })
        fragment.append(image)
      } else {
        fragment.append(document.createTextNode(groups.imageAlt))
      }
    } else if (groups.linkLabel !== undefined) {
      const href = groups.linkUrl
      const safe = /^(https?:|dsh-resource:)/iu.test(href)
      if (safe) {
        const link = document.createElement('a')
        link.className = 'mde-cell-link'
        link.href = href
        link.title = href
        link.append(renderInline(groups.linkLabel, context, depth + 1))
        link.addEventListener('mousedown', (event) => {
          event.preventDefault()
          event.stopPropagation()
          context.openUrl?.(href)
        })
        fragment.append(link)
      } else {
        fragment.append(renderInline(groups.linkLabel, context, depth + 1))
      }
    } else if (groups.underline !== undefined) {
      const underline = document.createElement('u')
      underline.className = 'mde-cell-underline'
      underline.append(renderInline(groups.underline, context, depth + 1))
      fragment.append(underline)
    } else if (match[0].toLowerCase().startsWith('<br')) {
      const br = document.createElement('br')
      br.className = 'mde-cell-br'
      fragment.append(br)
    } else if (groups.math !== undefined) {
      const tex = groups.math
      const math = document.createElement('span')
      math.className = 'mde-cell-math'
      math.textContent = `$${tex}$`
      if (typeof context.loadChunk === 'function') {
        context.loadChunk('./client.katex.js').then((katex) => {
          math.innerHTML = katex.renderTeX(tex, false)
        }, () => {})
      }
      fragment.append(math)
    } else if (groups.bold !== undefined) {
      const span = document.createElement('span')
      span.className = 'mde-cell-strong'
      span.append(renderInline(groups.bold, context, depth + 1))
      fragment.append(span)
    } else if (groups.strike !== undefined) {
      const span = document.createElement('span')
      span.className = 'mde-cell-strike'
      span.append(renderInline(groups.strike, context, depth + 1))
      fragment.append(span)
    } else if (groups.highlight !== undefined) {
      const span = document.createElement('span')
      span.className = 'mde-cell-highlight'
      span.append(renderInline(groups.highlight, context, depth + 1))
      fragment.append(span)
    } else if (groups.em !== undefined) {
      const span = document.createElement('span')
      span.className = 'mde-cell-em'
      span.append(renderInline(groups.em, context, depth + 1))
      fragment.append(span)
    } else if (groups.escaped !== undefined) {
      fragment.append(document.createTextNode(groups.escaped))
    }
  }
  if (last < text.length) fragment.append(document.createTextNode(text.slice(last)))
  return fragment
}

/**
 * Build the interactive table widget: rendered cells with inline formatting,
 * a hover toolbar for structural edits, and cell clicks that ask the editor
 * shell to open a cell editor.
 * @param {object} request - markdownExtras renderer request.
 * @returns {HTMLElement} the table block.
 */
function renderTable(request) {
  const model = parseTable(request.code)
  if (model === undefined) {
    const pre = document.createElement('pre')
    pre.textContent = request.code
    return pre
  }
  const view = request.view
  const wrapper = document.createElement('div')
  wrapper.className = 'mde-table-block'
  wrapper.dataset.tableBlock = String(request.from)
  const rows = [
    model.header.cells.map((cell) => decodeCellValue(cell.raw)),
    ...model.body.map((row) => row.cells.map((cell) => decodeCellValue(cell.raw))),
  ]
  const active = { row: 0, column: 0 }

  const table = document.createElement('table')
  table.className = 'mde-table'
  const head = document.createElement('thead')
  const headerRow = document.createElement('tr')
  const cellsOf = (row, count) => Array.from({ length: count }, (_, index) => row.cells[index] ?? { raw: '', from: 0, to: 0 })
  cellsOf(model.header, model.align.length).forEach((cell, column) => {
    const th = document.createElement('th')
    if (model.align[column] !== '') th.style.textAlign = model.align[column]
    th.dataset.row = '0'
    th.dataset.column = String(column)
    th.append(renderInline(cell.raw, request))
    headerRow.append(th)
  })
  head.append(headerRow)
  table.append(head)
  const body = document.createElement('tbody')
  model.body.forEach((row, rowIndex) => {
    const tr = document.createElement('tr')
    cellsOf(row, model.align.length).forEach((cell, column) => {
      const td = document.createElement('td')
      if (model.align[column] !== '') td.style.textAlign = model.align[column]
      td.dataset.row = String(rowIndex + 1)
      td.dataset.column = String(column)
      td.append(renderInline(cell.raw, request))
      tr.append(td)
    })
    body.append(tr)
  })
  table.append(body)
  table.addEventListener('mouseover', (event) => {
    const target = event.target
    const cell = target !== null && typeof target === 'object' && typeof target.closest === 'function'
      ? target.closest('th, td') : null
    if (cell === null || !table.contains(cell)) return
    active.row = Number(cell.dataset.row ?? '0')
    active.column = Number(cell.dataset.column ?? '0')
  })
  const cellAt = (event) => {
    const target = event.target
    return target !== null && typeof target === 'object' && typeof target.closest === 'function'
      ? target.closest('th, td') : null
  }
  table.addEventListener('mousedown', (event) => {
    const target = event.target
    const cell = cellAt(event)
    if (cell === null) return
    // Links and images keep their own behaviour; the cell itself enters edit.
    if (target !== null && typeof target === 'object' && typeof target.closest === 'function' && target.closest('a, img') !== null) return
    event.preventDefault()
    const row = Number(cell.dataset.row ?? '0')
    const column = Number(cell.dataset.column ?? '0')
    active.row = row
    active.column = column
    const rect = cell.getBoundingClientRect()
    request.onTableEdit?.({
      tableFrom: request.from,
      row,
      column,
      value: rows[row]?.[column] ?? '',
      rows,
      align: model.align,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    })
  })
  table.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    event.stopPropagation()
    const cell = cellAt(event)
    const row = cell === null ? 0 : Number(cell.dataset.row ?? '0')
    const column = cell === null ? 0 : Number(cell.dataset.column ?? '0')
    active.row = row
    active.column = column
    request.onTableMenu?.({
      tableFrom: request.from,
      row,
      column,
      columns: model.align.length,
      bodyRows: model.body.length,
      align: model.align[column] ?? '',
      x: event.clientX,
      y: event.clientY,
    })
  })
  wrapper.append(table)
  const hovered = { row: 0, column: 0 }

  let suppressClickUntil = 0
  const handleButton = (kind) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `mde-table-handle mde-table-handle-${kind}`
    button.textContent = '⋮'
    button.title = kind === 'row' ? '拖动调整行顺序；点击打开菜单' : '拖动调整列顺序；点击打开菜单'
    button.addEventListener('mousedown', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (Date.now() < suppressClickUntil) return
      const rect = button.getBoundingClientRect()
      request.onTableMenu?.({
        tableFrom: request.from,
        row: kind === 'row' ? hovered.row : 0,
        column: kind === 'column' ? hovered.column : 0,
        columns: model.align.length,
        bodyRows: model.body.length,
        align: model.align[kind === 'column' ? hovered.column : 0] ?? '',
        axis: kind === 'row' ? 'row' : 'column',
        x: rect.left,
        y: rect.top + rect.height,
      })
    })
    wrapper.append(button)
    return button
  }
  const rowHandle = handleButton('row')
  const colHandle = handleButton('column')
  rowHandle.textContent = '⋯'
  colHandle.textContent = '⋯'

  const appendButton = (kind, action) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `mde-table-append mde-table-append-${kind}`
    button.textContent = '+'
    button.title = kind === 'row' ? '在末尾添加行' : '在末尾添加列'
    button.addEventListener('mousedown', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      action()
    })
    wrapper.append(button)
    return button
  }
  appendButton('row', () => { if (view) insertTableRow(view, request.from, model.body.length) })
  appendButton('column', () => { if (view) insertTableColumn(view, request.from, model.align.length - 1) })

  /** Highlight the hovered row/column like a spreadsheet header selection. */
  const highlight = (cell) => {
    const row = Number(cell.dataset.row ?? '0')
    const column = Number(cell.dataset.column ?? '0')
    hovered.row = row
    hovered.column = column
    rowHandle.title = row === 0 ? '表头行固定；点击打开菜单' : '拖动调整行顺序；点击打开菜单'
    rowHandle.classList.toggle('mde-table-handle-static', row === 0)
    for (const element of table.querySelectorAll('.mde-table-hover-row, .mde-table-hover-col, .mde-table-hover-cell')) {
      element.classList.remove('mde-table-hover-row', 'mde-table-hover-col', 'mde-table-hover-cell')
    }
    const tr = cell.parentElement
    if (tr !== null) tr.classList.add('mde-table-hover-row')
    for (const element of table.querySelectorAll(`[data-column="${column}"]`)) {
      element.classList.add('mde-table-hover-col')
    }
    cell.classList.add('mde-table-hover-cell')
    const wrapRect = wrapper.getBoundingClientRect()
    if (tr !== null) {
      const trRect = tr.getBoundingClientRect()
      rowHandle.style.top = `${trRect.top - wrapRect.top + trRect.height / 2 - 12}px`
    }
    const cellRect = cell.getBoundingClientRect()
    colHandle.style.left = `${cellRect.left - wrapRect.left + cellRect.width / 2 - 12}px`
  }
  const dragState = {
    active: false, axis: '', from: 0, target: -1, after: false, moved: false,
    startX: 0, startY: 0, pointerId: -1, handle: null, line: null,
  }
  const removeDragClasses = () => {
    for (const element of table.querySelectorAll('.mde-table-drag-source, .mde-table-drag-target')) {
      element.classList.remove('mde-table-drag-source', 'mde-table-drag-target')
    }
    wrapper.classList.remove('mde-table-dragging', 'mde-table-drag-axis-row', 'mde-table-drag-axis-column')
    rowHandle.classList.remove('mde-table-handle-dragging')
    colHandle.classList.remove('mde-table-handle-dragging')
    dragState.line?.remove()
    dragState.line = null
  }
  const markDragAxis = (axis, index, className) => {
    const selector = axis === 'row' ? `[data-row="${index}"]` : `[data-column="${index}"]`
    for (const element of table.querySelectorAll(selector)) element.classList.add(className)
  }
  /** Draw the emphasized grid line where the dragged row/column will land. */
  const updateDropLine = (axis, target, after) => {
    if (target < 0) return
    if (dragState.line === null) {
      dragState.line = document.createElement('div')
      wrapper.append(dragState.line)
    }
    const wrapRect = wrapper.getBoundingClientRect()
    const tableRect = table.getBoundingClientRect()
    const line = dragState.line
    line.className = `mde-table-drop-line mde-table-drop-line-${axis}`
    if (axis === 'column') {
      const cell = table.querySelector(`[data-column="${target}"]`)
      if (cell === null) return
      const cellRect = cell.getBoundingClientRect()
      line.style.left = `${cellRect.left - wrapRect.left + (after ? cellRect.width : 0)}px`
      line.style.top = `${tableRect.top - wrapRect.top}px`
      line.style.height = `${tableRect.height}px`
      line.style.width = ''
    } else {
      const row = table.querySelector(`[data-row="${target}"]`)
      if (row === null) return
      const rowRect = row.getBoundingClientRect()
      const belowHeader = target === 0
      line.style.left = `${tableRect.left - wrapRect.left}px`
      line.style.top = `${rowRect.top - wrapRect.top + (belowHeader || after ? rowRect.height : 0)}px`
      line.style.width = `${tableRect.width}px`
      line.style.height = ''
    }
  }
  const beginDrag = (kind, event) => {
    if (event.button !== 0 || view === undefined || view === null) return
    const source = kind === 'row' ? hovered.row : hovered.column
    if (kind === 'row' && source === 0) return
    if (dragState.active) return
    event.preventDefault()
    event.stopPropagation()
    dragState.active = true
    dragState.axis = kind
    dragState.from = source
    dragState.target = source
    dragState.moved = false
    dragState.startX = event.clientX
    dragState.startY = event.clientY
    dragState.pointerId = event.pointerId
    dragState.handle = kind === 'row' ? rowHandle : colHandle
    wrapper.classList.add('mde-table-dragging', kind === 'row' ? 'mde-table-drag-axis-row' : 'mde-table-drag-axis-column')
    dragState.handle.classList.add('mde-table-handle-dragging')
    for (const element of table.querySelectorAll('.mde-table-hover-row, .mde-table-hover-col, .mde-table-hover-cell')) {
      element.classList.remove('mde-table-hover-row', 'mde-table-hover-col', 'mde-table-hover-cell')
    }
    markDragAxis(kind, source, 'mde-table-drag-source')
    if (typeof event.pointerId === 'number') {
      try { dragState.handle.setPointerCapture(event.pointerId) } catch {}
    }
    // Document-level listeners are the fallback when pointer capture is lost or
    // unavailable; mouse events cover environments without PointerEvent.
    document.addEventListener('pointermove', moveDrag, true)
    document.addEventListener('pointerup', endDrag, true)
    document.addEventListener('pointercancel', cancelDrag, true)
    document.addEventListener('mousemove', moveDrag, true)
    document.addEventListener('mouseup', endDrag, true)
    window.addEventListener('blur', cancelDrag)
  }
  /** Find the cell under a viewport point by geometry, not by hit-testing:
   * CodeMirror overlay layers can sit above the table and swallow
   * elementFromPoint during a drag. */
  const cellAtPoint = (x, y) => {
    for (const cell of table.querySelectorAll('th, td')) {
      const rect = cell.getBoundingClientRect()
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return cell
    }
    return null
  }
  const moveDrag = (event) => {
    if (!dragState.active) return
    if (!dragState.moved) {
      if (Math.hypot(event.clientX - dragState.startX, event.clientY - dragState.startY) < 4) return
      dragState.moved = true
    }
    event.preventDefault()
    const cell = cellAtPoint(event.clientX, event.clientY)
    if (cell === null) return
    const next = Number(cell.dataset[dragState.axis === 'row' ? 'row' : 'column'] ?? -1)
    if (!Number.isFinite(next)) return
    const rect = cell.getBoundingClientRect()
    const after = dragState.axis === 'row'
      ? event.clientY > rect.top + rect.height / 2
      : event.clientX > rect.left + rect.width / 2
    if (next === dragState.target && after === dragState.after) return
    for (const element of table.querySelectorAll('.mde-table-drag-target')) element.classList.remove('mde-table-drag-target')
    dragState.target = next
    dragState.after = after
    markDragAxis(dragState.axis, next, 'mde-table-drag-target')
    updateDropLine(dragState.axis, next, after)
  }
  const removeDragListeners = () => {
    document.removeEventListener('pointermove', moveDrag, true)
    document.removeEventListener('pointerup', endDrag, true)
    document.removeEventListener('pointercancel', cancelDrag, true)
    document.removeEventListener('mousemove', moveDrag, true)
    document.removeEventListener('mouseup', endDrag, true)
    window.removeEventListener('blur', cancelDrag)
  }
  const cancelDrag = () => {
    if (!dragState.active) return
    dragState.active = false
    removeDragListeners()
    removeDragClasses()
    try { dragState.handle?.releasePointerCapture?.(dragState.pointerId) } catch {}
  }
  const endDrag = () => {
    if (!dragState.active) return
    const state = { ...dragState }
    dragState.active = false
    removeDragListeners()
    removeDragClasses()
    try { state.handle?.releasePointerCapture(state.pointerId) } catch {}
    if (!state.moved) return
    suppressClickUntil = Date.now() + 400
    if (state.target < 0) return
    if (state.axis === 'row') {
      const slot = state.target <= 0 ? 0 : state.target - 1 + (state.after ? 1 : 0)
      const insert = finalIndexAfterMove(state.from - 1, slot, model.body.length)
      moveTableRow(view, request.from, state.from, insert + 1)
    } else {
      const slot = state.target + (state.after ? 1 : 0)
      const insert = finalIndexAfterMove(state.from, slot, model.align.length)
      moveTableColumn(view, request.from, state.from, insert)
    }
  }
  for (const [kind, handle] of [['row', rowHandle], ['column', colHandle]]) {
    handle.addEventListener('pointerdown', (event) => { beginDrag(kind, event) })
    // Mouse fallback for environments where PointerEvent is absent or its
    // pointerdown is swallowed; any movement is handled by document listeners.
    handle.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return
      if (dragState.active) return
      beginDrag(kind, event)
    })
  }

  table.addEventListener('mousemove', (event) => {
    if (dragState.active) return
    const target = event.target
    const cell = target !== null && typeof target === 'object' && typeof target.closest === 'function'
      ? target.closest('th, td') : null
    if (cell === null || !table.contains(cell)) return
    highlight(cell)
  })
  wrapper.addEventListener('mouseleave', () => {
    for (const element of table.querySelectorAll('.mde-table-hover-row, .mde-table-hover-col, .mde-table-hover-cell')) {
      element.classList.remove('mde-table-hover-row', 'mde-table-hover-col', 'mde-table-hover-cell')
    }
  })
  return wrapper
}

/**
 * Parse the frontmatter block into a key/value panel.
 * @param {string} code - frontmatter lines without the `---` fences.
 * @returns {HTMLElement} the panel.
 */
function renderFrontmatter(code) {
  const list = document.createElement('dl')
  list.className = 'mde-properties'
  for (const line of code.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const colon = trimmed.indexOf(':')
    const dt = document.createElement('dt')
    const dd = document.createElement('dd')
    if (colon === -1) {
      dt.textContent = trimmed
      dd.textContent = ''
    } else {
      dt.textContent = trimmed.slice(0, colon).trim()
      dd.textContent = trimmed.slice(colon + 1).trim()
    }
    list.append(dt, dd)
  }
  if (list.childNodes.length === 0) {
    const pre = document.createElement('pre')
    pre.textContent = code
    return pre
  }
  return list
}

/**
 * Register the built-in extra renderers once per plugin generation.
 * @param {object} extras - the plugin's `markdownExtras` registry.
 * @returns {void}
 */
function registerBuiltinExtras(extras) {
  if (extras === undefined || extras === null || typeof extras.register !== 'function') return
  if (builtinExtrasSeen.has(extras)) return
  builtinExtrasSeen.add(extras)

  extras.register({
    id: 'builtin.math.inline',
    priority: 'builtin',
    match: { kind: 'inline', name: 'math' },
    render: async (request) => {
      const katex = await request.loadChunk('./client.katex.js')
      const span = document.createElement('span')
      span.className = 'mde-math'
      span.innerHTML = katex.renderTeX(request.code, false)
      return span
    },
  })

  extras.register({
    id: 'builtin.math.block',
    priority: 'builtin',
    match: { kind: 'block', name: 'math-block' },
    render: async (request) => {
      const katex = await request.loadChunk('./client.katex.js')
      const box = document.createElement('div')
      box.className = 'mde-math-block'
      box.innerHTML = katex.renderTeX(request.code, true)
      return box
    },
  })

  extras.register({
    id: 'builtin.mermaid',
    priority: 'builtin',
    match: { kind: 'fence', language: ['mermaid', 'mmd'] },
    render: async (request) => {
      const mermaid = await request.loadChunk('./client.mermaid.js')
      const svg = await mermaid.renderMermaid(request.code, request.theme === 'dark' ? 'dark' : 'default')
      const box = document.createElement('div')
      box.className = 'mde-mermaid'
      box.innerHTML = svg
      return box
    },
  })

  extras.register({
    id: 'builtin.table',
    priority: 'builtin',
    behavior: 'persistent',
    match: { kind: 'block', name: 'table' },
    render: (request) => renderTable(request),
  })

  extras.register({
    id: 'builtin.frontmatter',
    priority: 'builtin',
    match: { kind: 'block', name: 'frontmatter' },
    render: (request) => renderFrontmatter(request.code),
  })
}

/* ------------------------------------------------------------------ */
/* Markdown delimiter auto-pairing                                    */
/* ------------------------------------------------------------------ */

/** Delimiters that insert their own closing character, cursor between. */
const AUTO_PAIRS = new Map([
  ['$', '$'],
  ['`', '`'],
  ['*', '*'],
  ['~', '~'],
  ['[', ']'],
  ['(', ')'],
])

/** Characters that skip over an already typed closing character. */
const SKIP_CLOSERS = new Set(['$', '`', '*', '~', ']', ')'])

/** Matching pairs whose pair backspace removes both halves. */
const BACKSPACE_PAIRS = new Map([
  ['$', '$'],
  ['`', '`'],
  ['*', '*'],
  ['~', '~'],
  ['[', ']'],
  ['(', ')'],
])

/**
 * Whether a document position sits inside a Markdown code construct.
 * @param {EditorState} state - editor state.
 * @param {number} position - document position.
 * @returns {boolean} whether delimiter completion must stay literal.
 */
function insideCode(state, position) {
  for (let node = syntaxTree(state).resolveInner(position, -1); node !== null; node = node.parent) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'InlineCode') return true
  }
  return false
}

/**
 * Whether a line sits inside an open `$$` display-math block, which the parser
 * only sees as ordinary paragraphs.
 * @param {EditorState} state - editor state.
 * @param {number} lineNumber - 1-based current line number.
 * @returns {boolean} whether the line is inside display math.
 */
function insideDisplayMath(state, lineNumber) {
  let open = false
  for (let number = 1; number < lineNumber; number += 1) {
    const text = state.doc.line(number).text.trim()
    if (text === '$$') open = !open
  }
  return open
}

/**
 * Build a plain single-character insert transaction.
 * @param {EditorState} state - editor state.
 * @param {number} position - insertion position.
 * @param {string} text - inserted text.
 * @param {number} caret - caret offset inside the inserted text.
 * @returns {import('@codemirror/state').Transaction} the transaction.
 */
function insertText(state, position, text, caret = text.length) {
  return state.update({
    changes: { from: position, to: position, insert: text },
    selection: { anchor: position + caret },
  })
}

/**
 * Line-start compound completions:
 *   `$` -> inline pair, `$$` -> display-math block (`$$\n\n$$`)
 *   backtick -> inline pair, triple backtick -> fenced block.
 * @param {EditorState} state - editor state.
 * @param {number} from - insertion position.
 * @param {string} text - typed character.
 * @returns {import('@codemirror/state').Transaction | null} the transaction, or
 *   null when the normal pair/skip rules should decide.
 */
function lineStartCompletion(state, from, text) {
  if (text !== '$' && text !== '`' && text !== '~') return null
  const line = state.doc.lineAt(from)
  const before = state.sliceDoc(line.from, from)
  const trimmed = before.trim()
  if (trimmed !== '' && trimmed !== '$' && trimmed !== '`' && trimmed !== '``' && trimmed !== '~' && trimmed !== '~~') return null
  if (insideCode(state, from)) return null
  if (insideDisplayMath(state, line.number)) return null

  if (text === '$') {
    if (trimmed === '') return insertText(state, from, '$')
    // A second `$` on its own line opens a display-math block.
    if (trimmed === '$') {
      return state.update({
        changes: { from, to: from, insert: '$\n\n$$' },
        selection: { anchor: from + 2 },
      })
    }
    return null
  }
  if (text === '~') {
    // Tilde fences mirror backtick fences (~~~ only; ~~ mid-line stays strike).
    if (trimmed === '' || trimmed === '~') return insertText(state, from, '~')
    if (trimmed === '~~') {
      return state.update({
        changes: { from, to: from, insert: '~\n\n~~~' },
        selection: { anchor: from + 1 },
      })
    }
    return null
  }
  // Backtick line starts build toward a fenced code block.
  if (trimmed === '' || trimmed === '`') return insertText(state, from, '`')
  if (trimmed === '``') {
    // Complete the fence but keep the caret on the opening line so a language
    // can be declared right away: ```python<Enter>code<...>. The closing fence
    // is inserted below and the caret sits after the opening backticks.
    return state.update({
      changes: { from, to: from, insert: '`\n\n```' },
      selection: { anchor: from + 1 },
    })
  }
  return null
}

/**
 * Whether the cursor position allows auto-pairing.
 * @param {EditorState} state - editor state.
 * @param {number} position - insertion position.
 * @param {string} opening - typed opening character.
 * @returns {boolean} whether to complete the delimiter.
 */
function canAutoPair(state, position, opening) {
  if (position > 0 && state.sliceDoc(position - 1, position) === '\\') return false
  if (insideCode(state, position)) return false
  if (opening === '$' && insideDisplayMath(state, state.doc.lineAt(position).number)) return false
  // Do not pair immediately before a word (typing in the middle of text).
  const next = state.sliceDoc(position, position + 1)
  if (opening !== '[' && opening !== '(' && /[\w\u4e00-\u9fff]/.test(next)) return false
  // Currency-like `$5` stays literal.
  if (opening === '$' && /[0-9]/.test(next)) return false
  return true
}

/**
 * Build the transaction for one typed character: compound line-start
 * completion, skip an existing closing character, insert a completed pair, or
 * decline so the default insert runs. Returning `null` means "leave it to
 * CodeMirror".
 * @param {EditorState} state - editor state.
 * @param {number} from - selection start.
 * @param {number} to - selection end.
 * @param {string} text - typed text.
 * @returns {import('@codemirror/state').Transaction | null} the transaction.
 */
export function pairTransaction(state, from, to, text) {
  if (from !== to || text.length !== 1) return null
  const compound = lineStartCompletion(state, from, text)
  if (compound !== null) return compound
  const next = state.sliceDoc(from, from + 1)
  // Typed the closing character of an existing empty pair: move over it.
  if (next === text && SKIP_CLOSERS.has(text)) {
    return state.update({ selection: { anchor: from + 1 } })
  }
  const closing = AUTO_PAIRS.get(text)
  if (closing === undefined) return null
  if (!canAutoPair(state, from, text)) return null
  // A symmetric delimiter with an unmatched opener earlier on the line is a
  // closing character: insert it alone instead of opening a second pair.
  if (closing === text) {
    const line = state.doc.lineAt(from)
    const before = state.sliceDoc(line.from, from)
    let count = 0
    for (let index = 0; index < before.length; index += 1) {
      if (before[index] !== text) continue
      if (index > 0 && before[index - 1] === '\\') continue
      count += 1
    }
    if (count % 2 === 1) return insertText(state, from, text)
  }
  return state.update({
    changes: { from, to: from, insert: text + closing },
    selection: { anchor: from + 1 },
  })
}

/**
 * Build the transaction that deletes both halves of an empty delimiter pair.
 * @param {EditorState} state - editor state.
 * @returns {import('@codemirror/state').Transaction | null} the transaction.
 */
export function pairBackspaceTransaction(state) {
  const range = state.selection.main
  if (!range.empty || range.from === 0) return null
  const before = state.sliceDoc(range.from - 1, range.from)
  const after = state.sliceDoc(range.from, range.from + 1)
  if (BACKSPACE_PAIRS.get(before) !== after) return null
  return state.update({
    changes: [{ from: range.from - 1, to: range.from }, { from: range.from, to: range.from + 1 }],
    selection: { anchor: range.from - 1 },
  })
}

/* ------------------------------------------------------------------ */
/* Inline formatting toggles                                          */
/* ------------------------------------------------------------------ */

/** Inline formats and the syntax nodes/marks each one owns. */
const INLINE_FORMATS = {
  bold: { marker: '**', nodes: ['StrongEmphasis'], marks: ['EmphasisMark'] },
  italic: { marker: '*', nodes: ['Emphasis'], marks: ['EmphasisMark'] },
  code: { marker: '`', nodes: ['InlineCode'], marks: ['CodeMark'] },
  strike: { marker: '~~', nodes: ['Strikethrough'], marks: ['StrikethroughMark'] },
}

/** Marker pairs for the toolbar's inline actions (also used by the cell editor). */
const MARKER_PAIRS = {
  bold: ['**', '**'],
  italic: ['*', '*'],
  underline: ['<u>', '</u>'],
  strike: ['~~', '~~'],
  code: ['`', '`'],
  math: ['$', '$'],
  link: ['[', '](url)'],
  highlight: ['==', '=='],
}

/** Syntax nodes that represent one inline toolbar action. */
const INLINE_NODE_ACTIONS = {
  StrongEmphasis: 'bold',
  Emphasis: 'italic',
  Strikethrough: 'strike',
  InlineCode: 'code',
  Link: 'link',
}

/**
 * Find the literal marker pair enclosing one position. Symmetric markers are
 * paired by parity so `==a==` is not mistaken for a pair around unrelated text.
 * @param {string} text - flat document text.
 * @param {number} position - caret position.
 * @param {string} before - opening marker.
 * @param {string} after - closing marker.
 * @returns {{openStart:number,openEnd:number,closeStart:number,closeEnd:number}|undefined} the pair.
 */
function enclosingPair(text, position, before, after) {
  if (text.length === 0) return undefined
  let open = -1
  if (before === after) {
    let index = text.indexOf(before)
    let active = -1
    while (index !== -1 && index < position) {
      if (index > 0 && text[index - 1] === '\\') { index = text.indexOf(before, index + before.length); continue }
      active = active === -1 ? index : -1
      index = text.indexOf(before, index + before.length)
    }
    open = active
  } else {
    open = text.lastIndexOf(before, Math.max(0, position - 1))
    if (open > 0 && text[open - 1] === '\\') open = -1
  }
  if (open === -1) return undefined
  const close = text.indexOf(after, Math.max(position, open + before.length))
  if (close === -1) return undefined
  const openEnd = open + before.length
  if (position < openEnd || position > close) return undefined
  if (text.slice(openEnd, close).includes('\n')) return undefined
  return { openStart: open, openEnd, closeStart: close, closeEnd: close + after.length }
}

/** Markers whose CommonMark delimiter flanking depends on neighbouring text. */
const EMPHASIS_MARKERS = new Set(['**', '*', '~~'])

/** Whether one character counts as a CommonMark word character. @param {string} char */
function isWordChar(char) {
  return /\p{L}|\p{N}/u.test(char)
}

/** Whether one character counts as CommonMark punctuation. @param {string} char */
function isPunctuationChar(char) {
  return /\p{P}|\p{S}/u.test(char)
}

/** Whether one character is whitespace. @param {string|undefined} char */
function isSpaceChar(char) {
  return char === undefined || /\s/u.test(char)
}

/**
 * Whether a `**`/`*`/`~~` run at `position` can open emphasis. Wrapping a
 * punctuation-only selection (common in Chinese labels such as （Model）) can
 * otherwise produce `模型**（Model）**：`, which CommonMark does not parse.
 * @param {string} text - flat text.
 * @param {number} position - index directly before the opening marker.
 * @returns {boolean} whether it can open.
 */
function canOpenEmphasis(text, position) {
  const before = text[position - 1]
  const after = text[position]
  return !isSpaceChar(after)
    && (!isPunctuationChar(after) || isSpaceChar(before) || isPunctuationChar(before))
}

/** Whether a marker run at `position` (after the closing marker) can close emphasis. */
function canCloseEmphasis(text, position) {
  const before = text[position - 1]
  const after = text[position]
  return !isSpaceChar(before)
    && (!isPunctuationChar(before) || isSpaceChar(after) || isPunctuationChar(after))
}

/**
 * Widen a selection so emphasis markers actually parse. Punctuation at both
 * boundaries is legal only when the delimiter is next to whitespace/other
 * punctuation on the outside, so extend over the adjoining word instead of
 * silently emitting literal `**` text.
 * @param {string} text - flat text.
 * @param {number} from - selection start.
 * @param {number} to - selection end.
 * @param {string} before - opening marker.
 * @returns {{from:number,to:number}} stabilized selection.
 */
function stabilizeWrapRange(text, from, to, before) {
  if (!EMPHASIS_MARKERS.has(before)) return { from, to }
  // Formatting should not swallow surrounding spaces.
  while (from < to && isSpaceChar(text[from])) from += 1
  while (to > from && isSpaceChar(text[to - 1])) to -= 1
  if (from === to) return { from, to }
  for (let guard = 0; guard < 256; guard += 1) {
    const openOk = canOpenEmphasis(text, from)
    const closeOk = canCloseEmphasis(text, to)
    if (openOk && closeOk) return { from, to }
    let changed = false
    if (!openOk && from > 0 && isWordChar(text[from - 1])) {
      while (from > 0 && isWordChar(text[from - 1])) from -= 1
      changed = true
    }
    if (!closeOk && to < text.length && isWordChar(text[to])) {
      while (to < text.length && isWordChar(text[to])) to += 1
      changed = true
    }
    if (!changed) break
  }
  return { from, to }
}

/**
 * Toggle a marker pair around a text selection (or caret) without CodeMirror.
 * This is the one implementation shared by the cell editor and literal formats
 * in the main editor, so a second click always unwraps.
 * @param {string} text - current text.
 * @param {number} from - selection start.
 * @param {number} to - selection end.
 * @param {string} before - opening marker.
 * @param {string} after - closing marker.
 * @returns {{text:string,from:number,to:number,removed:boolean}} the edit result.
 */
function toggleWrappedText(text, from, to, before, after) {
  const selected = text.slice(from, to)
  if (from === to) {
    const pair = enclosingPair(text, from, before, after)
    if (pair !== undefined) {
      const next = text.slice(0, pair.openStart) + text.slice(pair.openEnd, pair.closeStart) + text.slice(pair.closeEnd)
      const caret = Math.max(pair.openStart, from - before.length)
      return { text: next, from: caret, to: caret, removed: true }
    }
    const caret = from + before.length
    return { text: text.slice(0, from) + before + after + text.slice(to), from: caret, to: caret, removed: false }
  }
  const beforeText = text.slice(Math.max(0, from - before.length), from)
  const afterText = text.slice(to, Math.min(text.length, to + after.length))
  if (beforeText === before && afterText === after) {
    const next = text.slice(0, from - before.length) + selected + text.slice(to + after.length)
    return { text: next, from: from - before.length, to: to - before.length, removed: true }
  }
  if (selected.length >= before.length + after.length && selected.startsWith(before) && selected.endsWith(after)) {
    const inner = selected.slice(before.length, selected.length - after.length)
    return { text: text.slice(0, from) + inner + text.slice(to), from, to: from + inner.length, removed: true }
  }
  const stable = stabilizeWrapRange(text, from, to, before)
  const stableText = text.slice(stable.from, stable.to)
  return {
    text: text.slice(0, stable.from) + before + stableText + after + text.slice(stable.to),
    from: stable.from + before.length,
    to: stable.to + before.length,
    removed: false,
  }
}

/**
 * Plain-text version of the closing-marker line break: keep the pair's closing
 * markers on the current line. Used by the table cell textarea (same rule as
 * Enter in the CodeMirror surface).
 * @param {string} value - cell text.
 * @param {number} position - caret position.
 * @returns {{text:string,caret:number}|null} the edited text and caret, or null.
 */
function wrappedBreakAt(value, position) {
  let insertAt = -1
  for (const span of literalSpansAt(value, position)) insertAt = Math.max(insertAt, span.closeEnd)
  if (insertAt <= position) return null
  return {
    text: value.slice(0, insertAt) + '\n' + value.slice(insertAt),
    caret: insertAt + 1,
  }
}

/**
 * Literal marker spans enclosing one position in plain text.
 * @param {string} text - text to scan.
 * @param {number} position - caret position.
 * @returns {Array<{action:string,openFrom:number,openTo:number,closeFrom:number,closeTo:number}>} spans.
 */
function literalSpansAt(text, position) {
  const spans = []
  for (const [action, [before, after]] of Object.entries(MARKER_PAIRS)) {
    const pair = enclosingPair(text, position, before, after)
    if (pair !== undefined) spans.push({ action, ...pair })
  }
  return spans
}

/**
 * All inline formatting spans around one document position: Markdown syntax
 * nodes and the literal underline/highlight/math pairs. One model drives both
 * the toolbar's active state and the closing-marker line break.
 * @param {import('@codemirror/state').EditorState} state - editor state.
 * @param {number} position - caret position.
 * @returns {Array<{action:string,openFrom:number,openTo:number,closeFrom:number,closeTo:number}>} spans.
 */
function inlineSpansAt(state, position) {
  const spans = []
  for (let node = syntaxTree(state).resolveInner(position, -1); node !== null; node = node.parent) {
    if (node.name === 'Link') {
      spans.push({ action: 'link', openFrom: node.from, openTo: node.from, closeFrom: node.to, closeTo: node.to })
      continue
    }
    const action = INLINE_NODE_ACTIONS[node.name]
    if (action === undefined || action === 'link') continue
    const format = Object.values(INLINE_FORMATS).find((candidate) => candidate.nodes.includes(node.name))
    if (format === undefined) continue
    const marks = markerChildren(node, format.marks)
    if (marks.length < 2) continue
    const first = marks[0]
    const last = marks[marks.length - 1]
    spans.push({ action, openFrom: first.from, openTo: first.to, closeFrom: last.from, closeTo: last.to })
  }
  const line = state.doc.lineAt(position)
  for (const span of literalSpansAt(state.sliceDoc(line.from, line.to), position - line.from)) {
    spans.push({
      ...span,
      openFrom: line.from + span.openStart,
      openTo: line.from + span.openEnd,
      closeFrom: line.from + span.closeStart,
      closeTo: line.from + span.closeEnd,
    })
  }
  return spans
}

/**
 * Inline actions active at one plain-text position (table cell editor).
 * @param {string} value - cell text.
 * @param {number} position - caret position.
 * @returns {string[]} active action ids.
 */
function activeCellActions(value, position) {
  return literalSpansAt(value, position).map((span) => span.action)
}

/**
 * Inline actions active at one editor position: syntax-tree emphasis/code/link
 * plus the literal underline/highlight/math pairs.
 * @param {import('@codemirror/state').EditorState} state - editor state.
 * @param {number} position - caret or head position.
 * @returns {string[]} active action ids.
 */
function activeInlineActions(state, position) {
  return [...new Set(inlineSpansAt(state, position).map((span) => span.action))]
}

/**
 * Split one line into its Markdown block prefix and content. This is the single
 * parser behind block-state display, heading toggles, heading typing and list
 * continuation, so those paths cannot disagree about what a prefix is.
 * @param {string} text - one line of Markdown.
 * @returns {{quote:string,heading:number,prefixLength:number,body:string,list:({indent:string,marker:string,task:boolean}|null)}} parsed prefix.
 */
function parseBlockPrefix(text) {
  const quote = /^(\s*>\s?)/.exec(text)?.[1] ?? ''
  const rest = text.slice(quote.length)
  const headingMatch = /^(#{1,6})[ \t]+/.exec(rest)
  if (headingMatch !== null) {
    return {
      quote,
      heading: headingMatch[1].length,
      prefixLength: quote.length + headingMatch[0].length,
      body: rest.slice(headingMatch[0].length),
      list: null,
    }
  }
  const listMatch = /^(\s*)([-+*]|\d+[.)])[ \t]+(\[[ xX]\][ \t]+)?/.exec(rest)
  if (listMatch !== null) {
    return {
      quote,
      heading: 0,
      prefixLength: quote.length + listMatch[0].length,
      body: rest.slice(listMatch[0].length),
      list: { indent: listMatch[1], marker: listMatch[2], task: listMatch[3] !== undefined },
    }
  }
  return { quote, heading: 0, prefixLength: quote.length, body: rest, list: null }
}

/**
 * Rewrite one line's heading prefix while keeping quote context and content.
 * A heading action converts a list item by replacing the list marker with the
 * heading prefix; choosing plain text leaves the list untouched.
 * @param {string} text - one line of Markdown.
 * @param {number} level - heading level, or 0 for plain text.
 * @returns {{text:string,contentStart:number}} the rewritten line and body offset.
 */
function withHeadingPrefix(text, level) {
  const parsed = parseBlockPrefix(text)
  // "Plain text" leaves a list item alone; a heading action converts it.
  if (parsed.list !== null && level === 0) return { text, contentStart: parsed.prefixLength }
  const nextPrefix = parsed.quote + (level > 0 ? `${'#'.repeat(level)} ` : '')
  return { text: nextPrefix + parsed.body, contentStart: nextPrefix.length }
}

/**
 * One line's block-level state, used by the toolbar block-type label/menu.
 * @param {import('@codemirror/state').EditorState} state - editor state.
 * @param {number} position - caret or head position.
 * @returns {{heading:number,list:string,quote:boolean}} block state.
 */
function blockStateAt(state, position) {
  const parsed = parseBlockPrefix(state.doc.lineAt(position).text)
  const list = parsed.list === null
    ? ''
    : parsed.list.task ? 'task' : /^\d/.test(parsed.list.marker) ? 'ordered' : 'bullet'
  return { heading: parsed.heading, list, quote: parsed.quote.length > 0 }
}

/**
 * Prefix for the line created by Enter inside a list/quote item, mirroring what
 * Markdown's own continuation would insert (but after we close the inline span).
 * @param {string} text - current line text.
 * @returns {string} the next line's block prefix.
 */
function continuationPrefix(text) {
  const parsed = parseBlockPrefix(text)
  if (parsed.list === null) return parsed.quote
  const { indent, marker, task } = parsed.list
  if (task) return `${parsed.quote}${indent}- [ ] `
  if (/^\d/.test(marker)) {
    const number = Number.parseInt(marker, 10) + 1
    return `${parsed.quote}${indent}${number}${marker.endsWith(')') ? ')' : '.'} `
  }
  return `${parsed.quote}${indent}${marker} `
}

/**
 * Build the Enter transaction for a caret inside an inline format: the closing
 * markers stay on the current line, so `**bold|**` + Enter becomes
 * `**bold**\n` instead of carrying `**` to the next line and breaking the style.
 * @param {import('@codemirror/state').EditorState} state - editor state.
 * @returns {import('@codemirror/state').TransactionSpec|null} the break transaction.
 */
function formatBreakTransaction(state) {
  const range = state.selection.main
  if (!range.empty) return null
  const position = range.head
  const line = state.doc.lineAt(position)
  const prefix = continuationPrefix(line.text)
  let insertAt = -1
  for (const span of inlineSpansAt(state, position)) {
    if (span.closeTo > position) insertAt = Math.max(insertAt, span.closeTo)
  }
  if (insertAt <= position) return null
  return {
    changes: { from: insertAt, to: insertAt, insert: `\n${prefix}` },
    selection: { anchor: insertAt + 1 + prefix.length },
  }
}

/**
 * Handle typing `#` at a heading boundary: replace the existing heading prefix
 * instead of prepending to it, so `## 标题` + `#` + space becomes `# 标题`.
 * @param {import('@codemirror/state').EditorState} state - editor state.
 * @param {number} from - selection start.
 * @param {number} to - selection end.
 * @param {string} text - typed text.
 * @returns {import('@codemirror/state').TransactionSpec|null} the heading edit.
 */
function headingInputTransaction(state, from, to, text) {
  if (text !== '#' || from !== to) return null
  const line = state.doc.lineAt(from)
  const parsed = parseBlockPrefix(line.text)
  if (parsed.heading === 0) return null
  // A hash typed anywhere in the existing heading prefix (including its end)
  // replaces that prefix with one hash; further hashes extend the new level.
  // The same rule therefore supports H2→H1 and H1→H2.
  const start = line.from + parsed.quote.length
  const end = line.from + parsed.prefixLength
  if (from < start || from > end) return null
  const caret = start + 1
  return {
    changes: { from: start, to: end, insert: '#' },
    selection: { anchor: caret },
  }
}

/**
 * Collect the marker children of one syntax node.
 * @param {any} node - syntax node ref.
 * @param {readonly string[]} names - marker node names.
 * @returns {Array<{ from: number, to: number }>} marker ranges.
 */
function markerChildren(node, names) {
  const marks = []
  for (let child = node.node.firstChild; child !== null; child = child.nextSibling) {
    if (names.includes(child.name)) marks.push({ from: child.from, to: child.to })
  }
  return marks
}

/**
 * Dispatch one toggle edit and restore editing focus.
 * @param {EditorView} view - editor view.
 * @param {import('@codemirror/state').ChangeSpec} changes - document change.
 * @param {number} anchor - selection anchor after the change.
 * @param {number} head - selection head after the change.
 * @returns {void}
 */
function commitToggle(view, changes, anchor, head = anchor) {
  view.dispatch({ changes, selection: EditorSelection.range(anchor, head) })
  view.focus()
}

/**
 * Toggle one inline format: unwrap when the selection (or cursor) is already
 * inside that syntax, otherwise wrap it. A repeated key therefore removes the
 * markers instead of nesting another pair.
 * @param {EditorView} view - editor view.
 * @param {{ marker: string, nodes: readonly string[], marks: readonly string[] }} format - format behaviour.
 * @returns {void}
 */
function toggleInline(view, format) {
  const state = view.state
  const range = state.selection.main
  const marker = format.marker
  const before = state.sliceDoc(Math.max(0, range.from - marker.length), range.from)
  const after = state.sliceDoc(range.to, Math.min(state.doc.length, range.to + marker.length))
  if (before === marker && after === marker) {
    commitToggle(view, [
      { from: range.from - marker.length, to: range.from },
      { from: range.to, to: range.to + marker.length },
    ], range.from - marker.length, range.to - marker.length)
    return
  }
  const text = state.sliceDoc(range.from, range.to)
  if (text.length > marker.length * 2 && text.startsWith(marker) && text.endsWith(marker)) {
    const inner = text.slice(marker.length, text.length - marker.length)
    commitToggle(view, { from: range.from, to: range.to, insert: inner }, range.from, range.from + inner.length)
    return
  }
  for (let node = syntaxTree(state).resolveInner(range.from, -1); node !== null; node = node.parent) {
    if (!format.nodes.includes(node.name)) continue
    const marks = markerChildren(node, format.marks)
    if (marks.length < 2) break
    const first = marks[0]
    const last = marks[marks.length - 1]
    let removedBefore = 0
    if (first.to <= range.from) removedBefore += first.to - first.from
    if (last.from < range.from) removedBefore += last.to - last.from
    commitToggle(view, [{ from: first.from, to: first.to }, { from: last.from, to: last.to }],
      range.from - removedBefore, range.to - removedBefore)
    return
  }
  const stable = stabilizeWrapRange(state.doc.toString(), range.from, range.to, marker)
  const stableText = state.sliceDoc(stable.from, stable.to)
  commitToggle(view,
    { from: stable.from, to: stable.to, insert: `${marker}${stableText}${marker}` },
    stable.from + marker.length, stable.to + marker.length)
}

/**
 * Toggle a Markdown link: unwrap to its label inside a link, wrap otherwise.
 * @param {EditorView} view - editor view.
 * @returns {void}
 */
function toggleLink(view) {
  const state = view.state
  const range = state.selection.main
  for (let node = syntaxTree(state).resolveInner(range.from, -1); node !== null; node = node.parent) {
    if (node.name !== 'Link') continue
    const marks = markerChildren(node, ['LinkMark'])
    if (marks.length < 2) break
    const label = state.sliceDoc(marks[0].to, marks[1].from)
    const offset = Math.min(Math.max(range.from - marks[0].to, 0), label.length)
    commitToggle(view, { from: node.from, to: node.to, insert: label }, node.from + offset)
    return
  }
  const selected = state.sliceDoc(range.from, range.to)
  const insert = `[${selected}](url)`
  commitToggle(view, { from: range.from, to: range.to, insert }, range.from + selected.length + 3)
}

/**
 * Apply one formatting gesture to the current selection.
 * @param {EditorView} view - editor view.
 * @param {'bold'|'italic'|'code'|'strike'|'link'} kind - gesture.
 * @returns {void}
 */
function applyFormat(view, kind) {
  if (kind === 'link') return toggleLink(view)
  return toggleInline(view, INLINE_FORMATS[kind])
}

/**
 * Toggle one ATX heading level on the line holding the main cursor.
 * @param {EditorView} view - editor view.
 * @param {number} level - heading level 1-6, or 0 for plain text.
 * @returns {void}
 */
function toggleHeading(view, level) {
  const state = view.state
  const head = state.selection.main.head
  const line = state.doc.lineAt(head)
  const parsed = parseBlockPrefix(line.text)
  const target = parsed.heading === level ? 0 : level
  const next = withHeadingPrefix(line.text, target)
  if (next.text === line.text) return
  const offset = Math.min(Math.max(head - line.from - parsed.prefixLength, 0), parsed.body.length)
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: next.text },
    selection: { anchor: line.from + next.contentStart + offset },
  })
  view.focus()
}

/**
 * Wrap/unwrap the selection with a literal marker pair (`==`, `<u>`/`</u>`).
 * Works outside the Markdown syntax tree, which is what underline and highlight
 * need because neither is a CommonMark construct.
 * @param {EditorView} view - editor view.
 * @param {string} before - opening marker.
 * @param {string} after - closing marker.
 * @returns {boolean} whether a change was dispatched.
 */
function toggleLiteralWrap(view, before, after) {
  const state = view.state
  const range = state.selection.main
  const result = toggleWrappedText(state.doc.toString(), range.from, range.to, before, after)
  view.dispatch({
    changes: { from: 0, to: state.doc.length, insert: result.text },
    selection: EditorSelection.range(result.from, result.to),
  })
  return true
}

/**
 * Toggle `<u>…</u>` underline over the selection.
 * @param {EditorView} view - editor view.
 * @returns {boolean} whether a change was dispatched.
 */
function toggleUnderline(view) {
  return toggleLiteralWrap(view, '<u>', '</u>')
}

/**
 * Toggle `==…==` highlight over the selection.
 * @param {EditorView} view - editor view.
 * @returns {boolean} whether a change was dispatched.
 */
function toggleHighlight(view) {
  return toggleLiteralWrap(view, '==', '==')
}

/** Recognise one line's list kind. */
function listKindOf(text) {
  if (/^\s*[-+*]\s+\[[ xX]\]\s+/u.test(text)) return 'task'
  if (/^\s*[-+*]\s+/u.test(text)) return 'bullet'
  if (/^\s*\d+[.)]\s+/u.test(text)) return 'ordered'
  return ''
}

/** Remove one leading list marker (bullet, ordered, task checkbox). */
function stripListPrefix(text) {
  return text.replace(/^\[[ xX]\]\s*/u, '')
}

/**
 * Convert the selected lines to (or away from) one list kind. Applies the same
 * kind again to remove it; conversions strip any existing marker first so
 * bullet → ordered → task never nests markers.
 * @param {EditorView} view - editor view.
 * @param {'bullet'|'ordered'|'task'} kind - list kind.
 * @returns {void}
 */
function toggleList(view, kind) {
  const state = view.state
  const selection = state.selection.main
  const first = state.doc.lineAt(selection.from)
  const last = state.doc.lineAt(selection.to)
  const lines = []
  for (let number = first.number; number <= last.number; number += 1) lines.push(state.doc.line(number))
  if (lines.length === 0) return
  const allMatch = lines.every((line) => listKindOf(line.text) === kind)
  const changes = []
  const nextTexts = []
  lines.forEach((line, index) => {
    const indent = /^(\s*)/u.exec(line.text)[1]
    let body = line.text.slice(indent.length)
    body = body.replace(/^[-+*]\s+/u, '').replace(/^\d+[.)]\s+/u, '')
    body = stripListPrefix(body)
    if (allMatch) {
      nextTexts.push(indent + body)
    } else {
      const marker = kind === 'bullet' ? '- ' : kind === 'ordered' ? `${index + 1}. ` : '- [ ] '
      nextTexts.push(indent + marker + body)
    }
    changes.push({ from: line.from, to: line.to, insert: nextTexts[nextTexts.length - 1] })
  })
  const head = first.from + nextTexts.join('\n').length
  view.dispatch({ changes, selection: { anchor: first.from, head } })
}

/**
 * Indent (Tab) or outdent (Shift-Tab) the selected Markdown list lines.
 * Only lines that already carry a list marker move; the handler declines
 * (return false) when the selection has no list lines so Tab keeps its normal
 * behavior elsewhere.
 * @param {EditorView} view - editor view.
 * @param {1 | -1} direction - indent or outdent.
 * @returns {boolean} whether the gesture was handled.
 */
function indentListSelection(view, direction) {
  const state = view.state
  const selection = state.selection.main
  const first = state.doc.lineAt(selection.from)
  const last = state.doc.lineAt(selection.to)
  const listLines = []
  for (let number = first.number; number <= last.number; number += 1) {
    const line = state.doc.line(number)
    if (listKindOf(line.text) !== '') listLines.push(line)
  }
  if (listLines.length === 0) return false
  const changes = []
  for (const line of listLines) {
    if (direction > 0) {
      changes.push({ from: line.from, to: line.from, insert: '  ' })
    } else {
      const match = /^(?:\t| {1,2})/u.exec(line.text)
      if (match !== null) changes.push({ from: line.from, to: line.from + match[0].length, insert: '' })
    }
  }
  if (changes.length === 0) return true
  view.dispatch({ changes })
  return true
}

/**
 * Display number of one footnote label: the order of its first reference in
 * the document (definitions excluded). New references inserted before existing
 * ones therefore renumber the whole list.
 * @param {import('@codemirror/state').Text} doc - document.
 * @param {string} label - raw footnote label.
 * @returns {string} display number, or the raw label when unreferenced.
 */
function footnoteDisplayLabel(doc, label) {
  const defPattern = /^[ \t]*\[\^([^\]\s]+)\]:/u
  const refPattern = /\[\^([^\]\s]+)\]/gu
  const seen = new Set()
  for (let number = 1; number <= doc.lines; number += 1) {
    const line = doc.line(number)
    if (defPattern.test(line.text)) continue
    refPattern.lastIndex = 0
    let match
    while ((match = refPattern.exec(line.text)) !== null) {
      if (seen.has(match[1])) continue
      seen.add(match[1])
      if (match[1] === label) return String(seen.size)
    }
  }
  return String(label)
}

/**
 * Insert a footnote reference at the cursor and a matching definition at the
 * end of the document, then put the caret into the definition.
 * @param {EditorView} view - editor view.
 * @returns {void}
 */
function insertFootnote(view) {
  const state = view.state
  const selection = state.selection.main
  const pattern = /\[\^([^\]\s]+)\]/gu
  let nextLabel = 1
  let match
  while ((match = pattern.exec(state.doc.toString())) !== null) {
    const value = Number(match[1])
    if (Number.isFinite(value) && value >= nextLabel) nextLabel = value + 1
  }
  const label = String(nextLabel)
  const reference = `[^${label}]`
  const definition = `[^${label}]: `
  const end = state.doc.length
  const tail = state.sliceDoc(Math.max(0, end - 2), end)
  const gap = end === 0 ? '' : tail.endsWith('\n\n') ? '' : tail.endsWith('\n') ? '\n' : '\n\n'
  let referenceFrom
  let definitionFrom
  if (selection.to === end) {
    const insert = reference + gap + definition
    referenceFrom = end
    definitionFrom = end + reference.length + gap.length
    view.dispatch({
      changes: { from: end, to: end, insert },
      selection: { anchor: end + reference.length },
    })
  } else {
    referenceFrom = selection.to
    definitionFrom = end + reference.length + gap.length
    view.dispatch({
      changes: [
        { from: selection.to, to: selection.to, insert: reference },
        { from: end, to: end, insert: gap + definition },
      ],
      selection: { anchor: selection.to + reference.length },
    })
  }
  view.focus()
  return {
    label,
    display: footnoteDisplayLabel(view.state.doc, label),
    referenceFrom,
    definitionFrom,
  }
}

/**
 * Escape one footnote label for use inside a RegExp.
 * @param {string} label - footnote label.
 * @returns {string} escaped label.
 */
function escapeFootnoteLabel(label) {
  return String(label).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Overwrite (or create) one footnote definition's content.
 * @param {EditorView} view - editor view.
 * @param {string} label - footnote label.
 * @param {string} content - new definition text (single line).
 * @returns {boolean} whether a change was dispatched.
 */
function commitFootnote(view, label, content) {
  const state = view.state
  const pattern = new RegExp(`^(\\s*)\\[\\^${escapeFootnoteLabel(label)}\\]:[ \\t]?`, 'u')
  const text = String(content ?? '').replace(/\r?\n/gu, ' ').trim()
  for (let number = 1; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number)
    const match = pattern.exec(line.text)
    if (match === null) continue
    view.dispatch({
      changes: { from: line.from + match[0].length, to: line.to, insert: text },
    })
    return true
  }
  const end = state.doc.length
  const tail = state.sliceDoc(Math.max(0, end - 2), end)
  const gap = end === 0 ? '' : tail.endsWith('\n\n') ? '' : tail.endsWith('\n') ? '\n' : '\n\n'
  view.dispatch({ changes: { from: end, to: end, insert: `${gap}[^${label}]: ${text}` } })
  return true
}

/**
 * Prefix or remove `> ` on the selected lines (blockquote toggle).
 * @param {EditorView} view - editor view.
 * @returns {void}
 */
function toggleQuote(view) {
  const state = view.state
  const selection = state.selection.main
  const first = state.doc.lineAt(selection.from)
  const last = state.doc.lineAt(selection.to)
  const lines = []
  for (let number = first.number; number <= last.number; number += 1) lines.push(state.doc.line(number))
  const allQuoted = lines.every((line) => /^\s*>\s?/u.test(line.text))
  const changes = []
  const texts = []
  for (const line of lines) {
    const indent = /^(\s*)/u.exec(line.text)[1]
    let body = line.text.slice(indent.length)
    body = body.replace(/^>\s?/u, '')
    const next = indent + (allQuoted ? '' : '> ') + body
    texts.push(next)
    changes.push({ from: line.from, to: line.to, insert: next })
  }
  view.dispatch({
    changes,
    selection: { anchor: first.from, head: first.from + texts.join('\n').length },
  })
  view.focus()
}

/**
 * Map a mousedown in a line's left gutter (list/quote/code-block padding) to the
 * line start. CodeMirror's coordinate search can otherwise pick a position on
 * the previous line when the click is left of the line's first text node.
 * @param {EditorView} view - editor view.
 * @param {MouseEvent} event - pointer event.
 * @returns {boolean} whether the event was handled.
 */
function handleGutterMouseDown(view, event) {
  if (event.button !== 0) return false
  const target = event.target
  if (target === null || typeof target !== 'object' || typeof target.closest !== 'function') return false
  if (target.closest('input, button, a, textarea, select, .mde-footnote-marker') !== null) return false
  const line = target.closest('.cm-line')
  if (line === null) return false
  const padding = Number.parseFloat(getComputedStyle(line).paddingLeft ?? '0') || 0
  if (padding <= 0) return false
  const rect = line.getBoundingClientRect()
  if (event.clientX >= rect.left + padding - 0.5) return false
  event.preventDefault()
  event.stopPropagation()
  const position = view.posAtDOM(line, 0)
  view.dispatch({ selection: { anchor: position } })
  view.focus()
  return true
}

/**
 * Find the link destination under one document position.
 * @param {EditorState} state - editor state.
 * @param {number} position - document position.
 * @returns {string | undefined} the destination.
 */
function linkAt(state, position) {
  let node = syntaxTree(state).resolveInner(position, 1)
  for (let current = node; current !== null; current = current.parent) {
    if (current.name === 'Link') {
      const url = current.getChild('URL')
      if (url !== null) return state.sliceDoc(url.from, url.to)
      const label = current.getChild('LinkLabel')
      if (label !== null) return state.sliceDoc(label.from, label.to)
    }
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* Fenced-code language highlighting                                  */
/* ------------------------------------------------------------------ */

/**
 * Build one lazy language description for a legacy stream mode.
 * @param {string} name - canonical language name.
 * @param {string[]} alias - accepted info-string aliases.
 * @param {object} mode - legacy stream parser.
 * @returns {LanguageDescription} the description loaded on first use.
 */
function legacyLanguage(name, alias, mode) {
  // Preloaded support: lang-markdown's async loader path does not reparse an
  // already-mounted fence when the description resolves later, so the fence
  // languages ship with the editor chunk and apply synchronously.
  return LanguageDescription.of({
    name,
    alias,
    support: new LanguageSupport(StreamLanguage.define(mode)),
  })
}

/** Fence info strings the editor highlights; everything else stays plain code. */
const CODE_LANGUAGES = [
  legacyLanguage('python', ['py', 'python3'], python),
  legacyLanguage('javascript', ['js', 'jsx', 'mjs', 'cjs', 'node'], javascript),
  legacyLanguage('typescript', ['ts', 'tsx'], typescript),
  legacyLanguage('json', ['jsonc'], legacyJson),
  legacyLanguage('html', ['htm'], legacyHtml),
  legacyLanguage('xml', ['svg', 'plist'], legacyXml),
  legacyLanguage('css', ['scss', 'less'], legacyCss),
  legacyLanguage('sql', ['mysql', 'postgres', 'postgresql', 'sqlite'], legacySql),
  legacyLanguage('shell', ['sh', 'bash', 'zsh', 'console'], legacyShell),
  legacyLanguage('yaml', ['yml'], legacyYaml),
  legacyLanguage('toml', [], legacyToml),
  legacyLanguage('go', ['golang'], legacyGo),
  legacyLanguage('rust', ['rs'], legacyRust),
  legacyLanguage('c', ['h'], legacyC),
  legacyLanguage('cpp', ['c++', 'cc', 'cxx', 'hpp'], legacyCpp),
  legacyLanguage('java', [], legacyJava),
  legacyLanguage('csharp', ['cs', 'c#'], legacyCsharp),
  legacyLanguage('kotlin', ['kt'], legacyKotlin),
  legacyLanguage('dockerfile', ['docker'], dockerFile),
  legacyLanguage('lua', [], lua),
  legacyLanguage('ruby', ['rb'], ruby),
]

/** Token colours for code fences, expressed with the shell's theme tokens. */
const CODE_HIGHLIGHT = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.operatorKeyword], color: 'var(--dsw-alias-brand-primary)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--dsw-alias-state-success-primary)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--dsw-alias-state-warn-primary)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--dsw-alias-label-secondary)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.variableName)], color: 'var(--dsw-alias-state-warn-primary)' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: 'var(--dsw-alias-brand-primary)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--dsw-alias-label-primary)' },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: 'var(--dsw-alias-label-secondary)' },
  { tag: [tags.tagName, tags.angleBracket], color: 'var(--dsw-alias-brand-primary)' },
])

/**
 * Set one column's alignment directly (context-menu submenu).
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} columnIndex - column index.
 * @param {'' | 'left' | 'center' | 'right'} alignment - target alignment.
 * @returns {boolean} whether the change was dispatched.
 */
function setTableAlign(view, tableFrom, columnIndex, alignment) {
  return mutateTable(view, tableFrom, (model) => {
    if (columnIndex < 0 || columnIndex >= model.align.length) return false
    if (model.align[columnIndex] === alignment) return false
    model.align[columnIndex] = alignment
  })
}

/**
 * Clear every cell of one row (header excluded by the menu).
 * @param {EditorView} view - editor view.
 * @param {number} tableFrom - table start.
 * @param {number} rowIndex - display row index.
 * @returns {boolean} whether the change was dispatched.
 */
function clearTableRow(view, tableFrom, rowIndex) {
  if (rowIndex <= 0) return false
  return mutateTable(view, tableFrom, (model) => {
    const row = model.body[rowIndex - 1]
    if (row === undefined) return false
    for (const cell of row.cells) {
      cell.raw = ''
    }
  })
}

/**
 * Reduce one cell's source to plain text for spreadsheet export.
 * @param {string} raw - cell source.
 * @returns {string} plain text.
 */
function stripInlineMarkdown(raw) {
  return String(raw ?? '')
    .replace(/<br\s*\/?>/giu, ' ')
    .replace(/<[^>]+>/gu, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\$\$?([^$]*)\$\$?/gu, '$1')
    .replace(/[*~=]/gu, '')
    .replace(/`/gu, '')
    .replace(/\\\|/gu, '|')
    .trim()
}

/**
 * Write text to the clipboard, falling back to a temporary textarea.
 * @param {string} text - text to copy.
 * @returns {Promise<void>} completion.
 */
async function writeClipboardText(text) {
  try {
    if (navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fall through to the legacy path.
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  try {
    document.execCommand?.('copy')
  } finally {
    area.remove()
  }
}

/** Per-tab menu handlers: one shared bridge dispatcher routes by document key. */
const tableMenuHandlers = new Map()

/**
 * Point the menu bridge's `run` at the router that knows every open editor tab.
 * @param {object} bridge - main-bundle menu bridge.
 * @returns {void}
 */
function installTableMenuDispatcher(bridge) {
  if (bridge === null || bridge === undefined) return
  if (bridge.run !== bridge.__markdownEditorDispatcher) {
    const dispatcher = (actionId, value) => {
      tableMenuHandlers.get(value?.documentKey)?.(actionId, value)
    }
    bridge.__markdownEditorDispatcher = dispatcher
    bridge.run = dispatcher
  }
}

/**
 * Execute one table context-menu action against the current document.
 * @param {EditorView | null} view - editor view.
 * @param {string} actionId - menu action id.
 * @param {object} value - captured menu target.
 * @param {() => void} closeCell - close the floating cell editor.
 * @returns {void}
 */
function runTableMenuAction(view, actionId, value, closeCell = () => {}) {
  if (view === null || view === undefined) return
  const tableFrom = Number(value?.tableFrom ?? 0)
  const row = Number(value?.row ?? 0)
  const column = Number(value?.column ?? 0)
  switch (actionId) {
    case 'insert-row-above':
      insertTableRow(view, tableFrom, Math.max(0, row - 1))
      break
    case 'insert-row-below':
      insertTableRow(view, tableFrom, row)
      break
    case 'insert-col-left':
      insertTableColumn(view, tableFrom, Math.max(0, column - 1))
      break
    case 'insert-col-right':
      insertTableColumn(view, tableFrom, column)
      break
    case 'align-default':
      setTableAlign(view, tableFrom, column, '')
      break
    case 'align-left':
      setTableAlign(view, tableFrom, column, 'left')
      break
    case 'align-center':
      setTableAlign(view, tableFrom, column, 'center')
      break
    case 'align-right':
      setTableAlign(view, tableFrom, column, 'right')
      break
    case 'clear-row':
      clearTableRow(view, tableFrom, row)
      break
    case 'delete-row':
      deleteTableRow(view, tableFrom, row)
      break
    case 'delete-column':
      deleteTableColumn(view, tableFrom, column)
      break
    case 'toggle-source':
      closeCell()
      view.dispatch({ effects: toggleBlockSource.of(tableFrom) })
      view.focus()
      break
    case 'copy-markdown': {
      const node = locateTable(view.state, tableFrom)
      if (node !== null) void writeClipboardText(view.state.sliceDoc(node.from, node.to))
      break
    }
    case 'copy-tsv': {
      const node = locateTable(view.state, tableFrom)
      if (node === null) break
      const model = parseTable(view.state.sliceDoc(node.from, node.to))
      if (model === undefined) break
      const lines = [model.header, ...model.body].map((line) => line.cells.map((cell) => stripInlineMarkdown(cell.raw)).join('\t'))
      void writeClipboardText(lines.join('\n'))
      break
    }
    default:
      break
  }
}

/**
 * Shared floating-panel frame: one surface, radius, shadow and title style for
 * every editor popover (cell, image, footnote).
 * @param {object} props - `{ base, title, style, children }`.
 * @returns {import('react').ReactNode} the panel.
 */
function PopoverFrame(props) {
  const { base, title, style, children } = props
  return h('div', { className: `mde-popover mde-surface ${base}`, style },
    title === undefined ? null : h('div', { className: 'mde-popover-title' }, title),
    children)
}

/**
 * Right-aligned action row shared by every popover.
 * @param {object} props - `{ children }`.
 * @returns {import('react').ReactNode} the row.
 */
function PopoverActions(props) {
  return h('div', { className: 'mde-popover-actions' }, props.children)
}

/**
 * Collect document headings for the outline rail. Fenced code and frontmatter
 * are skipped; ATX and setext headings are supported and inline markup is
 * stripped for a readable label.
 * @param {import('@codemirror/state').Text} doc - editor document.
 * @returns {Array<{level:number,from:number,line:number,title:string}>} headings in document order.
 */
function collectHeadings(doc) {
  const headings = []
  let fenced = false
  let frontmatter = doc.lines > 0 && doc.line(1).text.trim() === '---'
  for (let number = 1; number <= doc.lines; number += 1) {
    const line = doc.line(number)
    const text = line.text
    if (frontmatter) {
      if (number > 1 && text.trim() === '---') frontmatter = false
      continue
    }
    const trimmed = text.trim()
    if (/^(?:```|~~~)/u.test(trimmed)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const atx = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/u.exec(text)
    if (atx !== null) {
      const title = stripInlineMarkdown(atx[2])
      if (title.length > 0) headings.push({ level: atx[1].length, from: line.from, line: number, title })
      continue
    }
    if (number >= doc.lines) continue
    const next = doc.line(number + 1).text.trim()
    if (text.trim().length > 0 && /^=+$/u.test(next)) {
      headings.push({ level: 1, from: line.from, line: number, title: stripInlineMarkdown(text) })
      number += 1
      continue
    }
    if (text.trim().length > 0 && /^-+$/u.test(next)) {
      headings.push({ level: 2, from: line.from, line: number, title: stripInlineMarkdown(text) })
      number += 1
    }
  }
  return headings
}

/** Shared 24px-grid stroke icons for the formatting toolbar. */
const FORMAT_ICONS = {
  bold: ['M7 5h5a4 4 0 0 1 0 8H7z', 'M7 13h6a4 4 0 0 1 0 8H7z'],
  italic: ['M10 4h8', 'M6 20h8', 'M15 4l-5 16'],
  underline: ['M6 4v6a6 6 0 0 0 12 0V4', 'M4 20h16'],
  strike: ['M4 12h16', 'M16 4H9a3 3 0 0 0-2.7 4', 'M8 20h7a3 3 0 0 0 2.7-4'],
  code: ['m16 18 6-6-6-6', 'M8 6 2 12l6 6'],
  math: ['M18 7V4H6l6 8-6 8h12v-3'],
  link: ['M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7', 'M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7'],
  highlight: ['m9 11-6 6v3h9l3-3', 'M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4'],
  bullet: ['M9 6h12', 'M9 12h12', 'M9 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
  ordered: ['M10 6h11', 'M10 12h11', 'M10 18h11', 'M4 6h1v4', 'M4 10h2', 'M4 18H3c0-.8 2-1.6 2-2.7 0-.8-.7-1.3-1.4-1.3-.6 0-1.1.3-1.4.8'],
  task: ['M11 6h10', 'M11 12h10', 'M11 18h10', 'M3 6l1.8 1.8L8 4.6', 'M3 12l1.8 1.8L8 10.6', 'M3 18l1.8 1.8L8 16.6'],
  quote: ['M5 11c0-3 1.1-5 4-6v2.5c-1 .5-1.5 1.3-1.6 2.5H9v4.5H5z', 'M15 11c0-3 1.1-5 4-6v2.5c-1 .5-1.5 1.3-1.6 2.5H19v4.5h-4z'],
  footnote: ['M4 4h10v16H4z', 'M16 7h2.8M17.4 7v5M15.3 12h4.2'],
  chatQuote: ['M4 4h16v12H9l-5 4V4z', 'M8 8h8', 'M8 11h5'],
}

/**
 * One stroke icon in the formatting toolbar.
 * @param {string} name - key in FORMAT_ICONS.
 * @returns {import('react').ReactNode} the SVG icon.
 */
function FormatIcon(name) {
  const paths = FORMAT_ICONS[name] ?? []
  return h('svg', {
    className: 'mde-fmt-icon',
    viewBox: '0 0 24 24',
    width: 15,
    height: 15,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }, paths.map((path, index) => h('path', { key: index, d: path })))
}

/**
 * Floating formatting toolbar shown above a non-empty editor selection. A
 * uniform stroke-icon system keeps inline marks, lists and block styles in one
 * visual language; the cell editor variant renders only the inline row.
 * @param {object} props - `{ bar, onAction, showBlockType }`.
 * @returns {import('react').ReactNode} the toolbar.
 */
/**
 * Current heading for the outline rail: the last heading at or above the reader
 * anchor (a little below the viewport top).
 * @param {EditorView} view - editor view.
 * @param {Array<{from:number}>} items - outline items in document order.
 * @returns {number} active item index.
 */
function activeHeadingIndex(view, items) {
  if (items.length === 0) return 0
  const anchor = view.scrollDOM.scrollTop + 24
  let active = 0
  for (let index = 0; index < items.length; index += 1) {
    if (view.lineBlockAt(items[index].from).top <= anchor) active = index
    else break
  }
  return active
}

/**
 * Compact right-edge heading rail, matching the conversation turn rail: fixed
 * 10px pitch inside a centered, internally scrolling frame. Hovering a mark
 * shows a native-style preview card; the current section mark is highlighted.
 * @param {object} props - `{ items, activeIndex, onSelect }`.
 * @returns {import('react').ReactNode} the outline overlay.
 */
function OutlineRail(props) {
  const { items, activeIndex, onSelect } = props
  const [previewIndex, setPreviewIndex] = useState(null)
  const [previewTop, setPreviewTop] = useState(24)
  const scrollerRef = useRef(null)
  const markRefs = useRef([])
  const preview = previewIndex === null ? undefined : items[previewIndex]

  /** Keep the preview card vertically aligned with its mark, clamped to the frame. */
  const placePreview = useCallback((index) => {
    const mark = markRefs.current[index]
    const scroller = scrollerRef.current
    if (mark === undefined || mark === null || scroller === null) return
    const markBox = mark.getBoundingClientRect()
    const frameBox = scroller.getBoundingClientRect()
    const center = markBox.top + markBox.height / 2 - frameBox.top
    const half = Math.min(34, Math.max(22, frameBox.height / 2 - 8))
    setPreviewTop(Math.max(half, Math.min(frameBox.height - half, center)))
  }, [])

  useEffect(() => {
    if (previewIndex !== null) placePreview(previewIndex)
  }, [previewIndex, items, placePreview])

  // Follow the active heading without moving the rail under the pointer.
  useEffect(() => {
    if (previewIndex !== null) return
    const scroller = scrollerRef.current
    const mark = markRefs.current[activeIndex]
    if (scroller === null || mark === undefined || mark === null) return
    const top = mark.offsetTop
    const bottom = top + mark.offsetHeight
    if (top < scroller.scrollTop) scroller.scrollTop = top - 6
    else if (bottom > scroller.scrollTop + scroller.clientHeight) {
      scroller.scrollTop = bottom - scroller.clientHeight + 6
    }
  }, [activeIndex, previewIndex, items])

  if (items.length < 2) return null
  return h('div', { className: 'mde-toc' },
    h('div', {
      className: 'mde-toc-scroller',
      ref: scrollerRef,
      onScroll: () => { if (previewIndex !== null) placePreview(previewIndex) },
    },
    h('div', { className: 'mde-toc-marks', role: 'navigation', 'aria-label': '文档目录' },
      items.map((item, index) => h('button', {
        key: item.from,
        ref: (node) => { markRefs.current[index] = node },
        type: 'button',
        className: `mde-toc-mark mde-toc-mark-level-${Math.min(6, Math.max(1, item.level))}${index === activeIndex ? ' mde-toc-mark-active' : ''}${index === previewIndex ? ' mde-toc-mark-preview' : ''}`,
        title: item.title,
        'data-level': item.level,
        'aria-label': item.title,
        'aria-current': index === activeIndex ? 'location' : undefined,
        onMouseEnter: () => { setPreviewIndex(index); placePreview(index) },
        onMouseLeave: () => { setPreviewIndex(null) },
        onFocus: () => { setPreviewIndex(index); placePreview(index) },
        onBlur: () => { setPreviewIndex(null) },
        onMouseDown: (event) => { event.preventDefault() },
        onClick: () => { onSelect(item.from); setPreviewIndex(null) },
      })))),
    preview === undefined
      ? null
      : h('div', {
        className: 'mde-toc-preview',
        style: { top: `${previewTop}px` },
        role: 'status',
      },
      h('div', { className: 'mde-toc-preview-title' }, preview.title),
      h('div', { className: 'mde-toc-preview-meta' }, `标题 ${preview.level}`)))
}


function SelectionToolbar(props) {
  const { bar, onAction, showBlockType = true } = props
  const [blockMenuOpen, setBlockMenuOpen] = useState(false)
  const active = Array.isArray(bar.active) ? bar.active : []
  const block = bar.block ?? { heading: 0, list: '', quote: false }
  const button = (icon, title, actionId) => h('button', {
    type: 'button',
    className: `mde-format-btn${active.includes(actionId) ? ' mde-format-btn-active' : ''}`,
    title,
    'data-action': actionId,
    'aria-pressed': active.includes(actionId) ? 'true' : 'false',
    onMouseDown: (event) => { event.preventDefault() },
    onClick: () => { onAction(actionId) },
  }, FormatIcon(icon))
  const blockButton = (actionId, label, icon) => h('button', {
    type: 'button',
    className: `mde-format-btn${active.includes(actionId) ? ' mde-format-btn-active' : ''}`,
    title: label,
    'data-action': actionId,
    'aria-pressed': active.includes(actionId) ? 'true' : 'false',
    onMouseDown: (event) => { event.preventDefault() },
    onClick: () => { onAction(actionId) },
  }, icon === undefined ? label : FormatIcon(icon))
  const separator = () => h('span', { className: 'mde-format-sep' })
  const blockLabel = block.heading > 0 ? `标题 ${block.heading}` : '普通文本'
  const menuItems = [
    ['plain', '普通文本'],
    ['h1', '标题 1'],
    ['h2', '标题 2'],
    ['h3', '标题 3'],
    ['h4', '标题 4'],
  ]
  return h('div', {
    className: 'mde-surface mde-format-bar',
    style: {
      left: `${bar.left}px`,
      top: `${bar.top}px`,
      transform: bar.placement === 'below' ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
    },
    onMouseDown: (event) => { event.preventDefault() },
  },
  showBlockType
    ? h('div', { className: 'mde-format-row' },
      h('div', { className: 'mde-format-blocktype' },
        h('button', {
          type: 'button',
          className: 'mde-format-btn mde-format-blockbtn',
          title: '段落类型',
          onMouseDown: (event) => { event.preventDefault() },
          onClick: () => { setBlockMenuOpen((open) => !open) },
        }, blockLabel, h('span', { className: 'mde-format-caret' }, '▾')),
        blockMenuOpen
          ? h('div', { className: 'mde-surface mde-format-menu' },
            menuItems.map(([actionId, label]) => h('button', {
              type: 'button',
              className: `mde-format-menuitem${bar.blockAction === actionId ? ' mde-format-menuitem-active' : ''}`,
              'data-action': actionId,
              onMouseDown: (event) => { event.preventDefault() },
              onClick: () => { setBlockMenuOpen(false); onAction(actionId) },
            }, label)))
          : null),
      separator(),
      blockButton('quote', '引用', 'quote'),
      blockButton('bullet-list', '无序列表', 'bullet'),
      blockButton('ordered-list', '有序列表', 'ordered'),
      blockButton('task-list', '任务列表', 'task'))
    : null,
  h('div', { className: 'mde-format-row' },
    button('bold', '加粗 ⌘B', 'bold'),
    button('italic', '斜体 ⌘I', 'italic'),
    button('underline', '下划线', 'underline'),
    button('strike', '删除线 ⌘⇧X', 'strike'),
    separator(),
    button('code', '行内代码 ⌘E', 'code'),
    button('math', '行内公式', 'math'),
    button('link', '链接 ⌘K', 'link'),
    button('highlight', '高亮', 'highlight'),
    button('chatQuote', '引用到对话', 'quote-to-chat'),
    showBlockType ? button('footnote', '插入脚注', 'footnote') : null))
}

/** Clamp a zoom multiplier into the supported range. */
function clampZoom(value) {
  return Math.min(6, Math.max(0.4, value))
}

/** Keep the image pan inside sane bounds for the current displayed size. */
function clampImageOffset(offset, displayed, viewport) {
  const maxX = Math.max(0, (displayed.width - viewport.width) / 2 + 48)
  const maxY = Math.max(0, (displayed.height - viewport.height) / 2 + 48)
  return {
    x: Math.min(maxX, Math.max(-maxX, offset.x)),
    y: Math.min(maxY, Math.max(-maxY, offset.y)),
  }
}

/**
 * Offset that keeps the image point under `anchor` fixed while zooming.
 * @param {{x:number,y:number}} previous - old translation.
 * @param {{width:number,height:number}} displayed - old displayed size.
 * @param {{width:number,height:number}} next - new displayed size.
 * @param {{width:number,height:number}} viewport - window size.
 * @param {{x:number,y:number}} anchor - cursor position in viewport coordinates.
 * @returns {{x:number,y:number}} the new translation.
 */
function anchoredZoomOffset(previous, displayed, next, viewport, anchor) {
  if (displayed.width <= 0 || displayed.height <= 0 || next.width <= 0 || next.height <= 0) return previous
  const imageLeft = viewport.width / 2 - displayed.width / 2 + previous.x
  const imageTop = viewport.height / 2 - displayed.height / 2 + previous.y
  const fractionX = (anchor.x - imageLeft) / displayed.width
  const fractionY = (anchor.y - imageTop) / displayed.height
  return {
    x: anchor.x - fractionX * next.width - (viewport.width / 2 - next.width / 2),
    y: anchor.y - fractionY * next.height - (viewport.height / 2 - next.height / 2),
  }
}

/**
 * Immersive image preview: fit-to-window, zoom buttons/wheel anchored at the
 * cursor, drag to pan, and a minimap thumbnail showing the visible region.
 * @param {object} props - `{ image, onClose, onEdit }`.
 * @returns {import('react').ReactNode} the overlay.
 */
function ImageLightbox(props) {
  const { image, onClose, onEdit } = props
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [viewport, setViewport] = useState(() => ({
    width: globalThis.innerWidth ?? 1200,
    height: globalThis.innerHeight ?? 800,
  }))
  const [natural, setNatural] = useState({ width: 0, height: 0 })
  const dragRef = useRef(null)
  const pointerRef = useRef({ x: viewport.width / 2, y: viewport.height / 2 })

  const fit = natural.width > 0
    ? (() => {
      const factor = Math.min((viewport.width * 0.91) / natural.width, (viewport.height * 0.85) / natural.height)
      return { width: natural.width * factor, height: natural.height * factor }
    })()
    : { width: 0, height: 0 }
  const displayed = { width: fit.width * scale, height: fit.height * scale }

  const applyZoom = (factor, point) => {
    const next = clampZoom(scale * factor)
    setScale(next)
    setOffset((previous) => clampImageOffset(
      anchoredZoomOffset(previous, displayed, { width: fit.width * next, height: fit.height * next }, viewport,
        point ?? { x: viewport.width / 2, y: viewport.height / 2 }),
      { width: fit.width * next, height: fit.height * next },
      viewport,
    ))
  }
  const resetZoom = () => { setScale(1); setOffset({ x: 0, y: 0 }) }
  const applyButtonZoom = (factor) => applyZoom(factor, pointerRef.current)

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') { onClose(); return }
      if (event.key === '+' || event.key === '=') { event.preventDefault(); applyZoom(1.25); return }
      if (event.key === '-') { event.preventDefault(); applyZoom(0.8); return }
      if (event.key === '0') { event.preventDefault(); resetZoom() }
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  })

  useEffect(() => {
    const onResize = () => setViewport({ width: globalThis.innerWidth ?? 1200, height: globalThis.innerHeight ?? 800 })
    window.addEventListener('resize', onResize)
    return () => { window.removeEventListener('resize', onResize) }
  }, [])

  useEffect(() => {
    const move = (event) => {
      const drag = dragRef.current
      if (drag === null) return
      const displayedSize = { width: drag.fit.width * scale, height: drag.fit.height * scale }
      setOffset(clampImageOffset({
        x: drag.offset.x + event.clientX - drag.x,
        y: drag.offset.y + event.clientY - drag.y,
      }, displayedSize, viewport))
    }
    const up = () => { dragRef.current = null }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
  }, [scale, viewport])

  const onPointerDown = (event) => {
    if (scale <= 1) return
    event.preventDefault()
    dragRef.current = { x: event.clientX, y: event.clientY, offset, fit }
  }

  const visible = (() => {
    if (displayed.width === 0 || displayed.height === 0) return { left: 0, top: 0, width: 1, height: 1 }
    const imageLeft = viewport.width / 2 - displayed.width / 2 + offset.x
    const imageTop = viewport.height / 2 - displayed.height / 2 + offset.y
    const left = Math.max(0, imageLeft)
    const top = Math.max(0, imageTop)
    const right = Math.min(viewport.width, imageLeft + displayed.width)
    const bottom = Math.min(viewport.height, imageTop + displayed.height)
    return {
      left: (left - imageLeft) / displayed.width,
      top: (top - imageTop) / displayed.height,
      width: Math.max(0.02, (right - left) / displayed.width),
      height: Math.max(0.02, (bottom - top) / displayed.height),
    }
  })()

  const minimapWidth = 128
  const minimapHeight = natural.width > 0 ? Math.max(40, (minimapWidth * natural.height) / natural.width) : 80
  const minimapClick = (event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const fractionX = (event.clientX - rect.left) / rect.width
    const fractionY = (event.clientY - rect.top) / rect.height
    setOffset(clampImageOffset({
      x: -(fractionX - 0.5) * displayed.width,
      y: -(fractionY - 0.5) * displayed.height,
    }, displayed, viewport))
  }

  return h('div', { className: 'mde-lightbox', role: 'dialog', 'aria-label': '图片预览' },
  h('div', {
    className: 'mde-lightbox-stage',
    onPointerMove: (event) => { pointerRef.current = { x: event.clientX, y: event.clientY } },
  },
  h('img', {
    className: 'mde-lightbox-image',
    src: image.src,
    alt: image.alt ?? '',
    draggable: false,
    onLoad: (event) => setNatural({
      width: event.currentTarget.naturalWidth || 0,
      height: event.currentTarget.naturalHeight || 0,
    }),
    onPointerDown,
    onDoubleClick: (event) => {
      event.preventDefault()
      if (onEdit !== undefined) onEdit()
      else if (scale > 1) resetZoom()
      else applyZoom(2.2, { x: event.clientX, y: event.clientY })
    },
    onWheel: (event) => {
      event.preventDefault()
      applyZoom(event.deltaY < 0 ? 1.14 : 0.88, { x: event.clientX, y: event.clientY })
    },
    style: {
      width: fit.width > 0 ? `${fit.width}px` : undefined,
      height: fit.height > 0 ? `${fit.height}px` : undefined,
      transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
      cursor: scale > 1 ? 'grab' : 'zoom-in',
    },
  })),
  h('div', { className: 'mde-lightbox-toolbar' },
    h('button', { className: 'mde-lightbox-tool', type: 'button', title: '缩小（−）', onClick: () => { applyButtonZoom(0.8) } }, '−'),
    h('button', { className: 'mde-lightbox-tool', type: 'button', title: '重置（0）', onClick: () => { resetZoom() } }, `${Math.round(scale * 100)}%`),
    h('button', { className: 'mde-lightbox-tool', type: 'button', title: '放大（+）', onClick: () => { applyButtonZoom(1.25) } }, '+'),
    h('button', { className: 'mde-lightbox-tool', type: 'button', title: '适应窗口', onClick: () => { resetZoom() } }, '适应'),
    onEdit === undefined ? null : h('button', { className: 'mde-lightbox-tool', type: 'button', title: '编辑图片链接', onClick: () => onEdit() }, '编辑链接')),
  h('div', { className: 'mde-lightbox-minimap', title: '点击缩略图定位', onClick: minimapClick },
    h('img', { className: 'mde-lightbox-minimap-image', src: image.src, alt: '', width: minimapWidth, height: minimapHeight }),
    h('span', {
      className: 'mde-lightbox-minimap-viewport',
      style: {
        left: `${visible.left * 100}%`,
        top: `${visible.top * 100}%`,
        width: `${visible.width * 100}%`,
        height: `${visible.height * 100}%`,
      },
    })),
  h('button', { className: 'mde-lightbox-close', type: 'button', title: '关闭（Esc）', onClick: onClose }, '×'))
}

/**
 * Small editor for one image's or file's label and Markdown destination,
 * opened by a double click on the rendered image or file card.
 * @param {object} props - `{ editor, onFinish, onCancel }`.
 * @returns {import('react').ReactNode} the floating editor.
 */
function FileLinkEditor(props) {
  const { editor, onFinish, onCancel, onDelete } = props
  const [alt, setAlt] = useState(editor.alt ?? editor.label ?? '')
  const [url, setUrl] = useState(editor.destination ?? editor.src ?? '')
  const urlRef = useRef(null)
  const finishedRef = useRef(false)
  const isFile = editor.kind === 'file'
  const fileName = String(url).replace(/[?#].*$/u, '').split('/').pop() ?? ''
  useEffect(() => {
    const input = urlRef.current
    if (input !== null) {
      input.focus()
      input.select()
    }
  }, [editor.key])
  const finish = () => {
    if (finishedRef.current) return
    finishedRef.current = true
    onFinish({ alt, url })
  }
  const onKeyDown = (event) => {
    if (event.nativeEvent !== undefined && event.nativeEvent.isComposing) return
    if (event.key === 'Enter') { event.preventDefault(); finish(); return }
    if (event.key === 'Escape') { event.preventDefault(); onCancel(); return }
  }
  const rect = editor.rect ?? { left: 80, top: 80 }
  return h(PopoverFrame, {
    base: 'mde-link-editor',
    style: {
      left: `${Math.max(12, Math.min(rect.left, (globalThis.innerWidth ?? 1200) - 400))}px`,
      top: `${Math.max(12, rect.top)}px`,
    },
  },
  h('div', { className: 'mde-field-row' },
    h('span', { className: 'mde-field-label' }, '文件名'),
    h('input', { className: 'mde-field mde-link-editor-input', value: fileName, readOnly: true, tabIndex: -1 })),
  h('div', { className: 'mde-field-row' },
    h('span', { className: 'mde-field-label' }, isFile ? '链接文字' : '替代文字'),
    h('input', { className: 'mde-field mde-link-editor-input', value: alt, onChange: (event) => { setAlt(event.target.value) }, onKeyDown, spellCheck: false })),
  h('div', { className: 'mde-field-row' },
    h('span', { className: 'mde-field-label' }, 'Markdown 链接'),
    h('input', { ref: urlRef, className: 'mde-field mde-link-editor-input', value: url, onChange: (event) => { setUrl(event.target.value) }, onKeyDown, spellCheck: false })),
  h(PopoverActions, null,
    onDelete === undefined
      ? null
      : h('button', {
        className: 'mde-btn mde-btn-danger',
        type: 'button',
        title: '从文档中删除这个链接',
        onMouseDown: (event) => { event.preventDefault() },
        onClick: onDelete,
      }, isFile ? '删除文件链接' : '删除图片'),
    h('span', { className: 'mde-spacer' }),
    h('button', { className: 'mde-btn', type: 'button', onClick: onCancel }, '取消'),
    h('button', { className: 'mde-btn', type: 'button', onClick: finish }, '保存')))
}

/**
 * Rewrite one Markdown image destination/alt text.
 * @param {EditorView} view - editor view.
 * @param {number} from - image syntax start.
 * @param {number} to - image syntax end.
 * @param {string} alt - new alt text.
 * @param {string} url - new destination.
 * @returns {boolean} whether the change was dispatched.
 */
function commitImageLink(view, from, to, alt, url) {
  const state = view.state
  let range = { from, to }
  if (!state.sliceDoc(from, to).startsWith('![')) {
    let node = syntaxTree(state).resolveInner(Math.min(Math.max(from, 0), state.doc.length), 1)
    while (node !== null && node.name !== 'Image') node = node.parent
    if (node === null) return false
    range = { from: node.from, to: node.to }
  }
  const safeAlt = String(alt ?? '').replace(/[\r\n]+/gu, ' ').trim()
  const safeUrl = String(url ?? '').trim() || 'url'
  view.dispatch({ changes: { from: range.from, to: range.to, insert: `![${safeAlt}](${safeUrl})` } })
  return true
}

/**
 * Rewrite one Markdown file link's label and destination.
 * @param {EditorView} view - editor view.
 * @param {number} from - link start.
 * @param {number} to - link end.
 * @param {string} label - new link label.
 * @param {string} url - new destination.
 * @returns {boolean} whether the change was dispatched.
 */
function commitFileLink(view, from, to, label, url) {
  const state = view.state
  let range = { from, to }
  if (!state.sliceDoc(from, to).startsWith('[')) {
    let node = syntaxTree(state).resolveInner(Math.min(Math.max(from, 0), state.doc.length), 1)
    while (node !== null && node.name !== 'Link') node = node.parent
    if (node === null) return false
    range = { from: node.from, to: node.to }
  }
  const safeLabel = String(label ?? '').replace(/[\r\n]+/gu, ' ').trim()
  const safeUrl = String(url ?? '').trim() || 'file'
  view.dispatch({ changes: { from: range.from, to: range.to, insert: `[${safeLabel}](${safeUrl})` } })
  return true
}

/**
 * Remove one image or file link from the document without touching the asset
 * file itself.
 * @param {EditorView} view - editor view.
 * @param {number} from - link start.
 * @param {number} to - link end.
 * @param {'image' | 'file'} kind - expected syntax kind.
 * @returns {boolean} whether the removal was dispatched.
 */
function removeMarkdownLink(view, from, to, kind) {
  const state = view.state
  let range = { from, to }
  const source = state.sliceDoc(from, to)
  const expected = kind === 'image' ? '![' : '['
  if (!source.startsWith(expected)) {
    let node = syntaxTree(state).resolveInner(Math.min(Math.max(from, 0), state.doc.length), 1)
    const target = kind === 'image' ? 'Image' : 'Link'
    while (node !== null && node.name !== target) node = node.parent
    if (node === null) return false
    range = { from: node.from, to: node.to }
  }
  view.dispatch({ changes: { from: range.from, to: range.to, insert: '' } })
  view.focus()
  return true
}

/**
 * Collect footnote labels from one document snapshot.
 * @param {import('@codemirror/state').Text} doc - document.
 * @returns {{ refs: Set<string>, defs: Set<string> }} labels present.
 */
function collectFootnotes(doc) {
  const text = doc.toString()
  const refs = new Set()
  const defs = new Set()
  const refPattern = /\[\^([^\]\s]+)\]/gu
  const defPattern = /^[ \t]*\[\^([^\]\s]+)\]:/gmu
  let match
  while ((match = defPattern.exec(text)) !== null) defs.add(match[1])
  const definitionLines = new Set()
  for (const line of text.split('\n')) {
    if (/^[ \t]*\[\^([^\]\s]+)\]:/u.test(line)) definitionLines.add(line)
  }
  for (const line of text.split('\n')) {
    if (definitionLines.has(line)) continue
    refPattern.lastIndex = 0
    while ((match = refPattern.exec(line)) !== null) refs.add(match[1])
  }
  return { refs, defs }
}

/**
 * Plan the compensating changes for one-sided footnote deletion:
 * - a definition that disappeared removes every reference with that label;
 * - the last reference that disappeared removes its definition line.
 * @param {import('@codemirror/state').Text} before - document before the edit.
 * @param {import('@codemirror/state').Text} after - document after the edit.
 * @returns {Array<{from: number, to: number, insert: string}>} changes against `after`.
 */
function planFootnoteCascade(before, after) {
  const previous = collectFootnotes(before)
  const current = collectFootnotes(after)
  const removedDefs = [...previous.defs].filter((label) => !current.defs.has(label) && current.refs.has(label))
  const removedRefs = [...previous.refs].filter((label) => !current.refs.has(label) && current.defs.has(label))
  if (removedDefs.length === 0 && removedRefs.length === 0) return []
  /** @type {Array<{from: number, to: number, insert: string}>} */
  const changes = []
  const text = after.toString()
  for (const label of removedDefs) {
    const pattern = new RegExp(`\\[\\^${escapeFootnoteLabel(label)}\\]`, 'gu')
    let match
    while ((match = pattern.exec(text)) !== null) {
      if (text.slice(match.index + match[0].length).startsWith(':')) continue
      changes.push({ from: match.index, to: match.index + match[0].length, insert: '' })
    }
  }
  for (const label of removedRefs) {
    const pattern = new RegExp(`^[ \\t]*\\[\\^${escapeFootnoteLabel(label)}\\]:.*(?:\\n|$)`, 'gmu')
    let match
    while ((match = pattern.exec(text)) !== null) {
      changes.push({ from: match.index, to: match.index + match[0].length, insert: '' })
    }
  }
  return changes.sort((left, right) => left.from - right.from)
}

/** Guard so the compensating dispatch does not cascade again. */
let footnoteCascadeBusy = false

/**
 * Apply the compensating footnote deletion changes for one document edit.
 * @param {EditorView} view - editor view.
 * @param {import('@codemirror/state').EditorState} startState - state before the edit.
 * @returns {void}
 */
function cascadeFootnoteDeletion(view, startState) {
  if (footnoteCascadeBusy) return
  const changes = planFootnoteCascade(startState.doc, view.state.doc)
  if (changes.length === 0) return
  footnoteCascadeBusy = true
  try {
    view.dispatch({ changes })
  } finally {
    footnoteCascadeBusy = false
  }
}

/**
 * Delete one footnote completely: its definition line and every reference.
 * @param {EditorView} view - editor view.
 * @param {string} label - footnote label.
 * @returns {void}
 */
function deleteFootnote(view, label) {
  const state = view.state
  const text = state.doc.toString()
  const changes = []
  const refPattern = new RegExp(`\\[\\^${escapeFootnoteLabel(label)}\\]`, 'gu')
  let match
  while ((match = refPattern.exec(text)) !== null) {
    if (text.slice(match.index + match[0].length).startsWith(':')) continue
    changes.push({ from: match.index, to: match.index + match[0].length, insert: '' })
  }
  const defPattern = new RegExp(`^[ \\t]*\\[\\^${escapeFootnoteLabel(label)}\\]:.*(?:\\n|$)`, 'gmu')
  while ((match = defPattern.exec(text)) !== null) {
    changes.push({ from: match.index, to: match.index + match[0].length, insert: '' })
  }
  if (changes.length === 0) return
  changes.sort((left, right) => left.from - right.from)
  view.dispatch({ changes })
}

/**
 * Hover bubble for a footnote reference: renders the definition content with
 * the same inline rules as table cells.
 * @param {object} props - `{ tip, context }`.
 * @returns {import('react').ReactNode} the tooltip.
 */
function FootnoteTooltip(props) {
  const { tip, context } = props
  const bodyRef = useRef(null)
  useEffect(() => {
    const host = bodyRef.current
    if (host === null) return
    host.replaceChildren(renderInline(tip.content, context))
  }, [tip.key, tip.content, context])
  const above = (tip.rect?.top ?? 0) > 96
  return h('div', {
    className: 'mde-surface mde-footnote-tip',
    style: {
      left: `${Math.max(90, Math.min((globalThis.innerWidth ?? 1200) - 90, (tip.rect?.left ?? 120) + (tip.rect?.width ?? 0) / 2))}px`,
      top: above ? `${(tip.rect?.top ?? 120) - 8}px` : `${(tip.rect?.top ?? 120) + (tip.rect?.height ?? 0) + 8}px`,
      transform: above ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
    },
  },
  h('span', { className: 'mde-footnote-tip-label' }, `[${tip.display ?? tip.label}]`),
  h('span', { className: 'mde-footnote-tip-body', ref: bodyRef }))
}

/**
 * Popup editor for one footnote definition, opened by clicking its reference.
 * Saving rewrites the definition line in place; no cursor jump to the end.
 * @param {object} props - `{ editor, onFinish, onCancel }`.
 * @returns {import('react').ReactNode} the editor.
 */
function FootnoteEditor(props) {
  const { editor, onFinish, onCancel, onDelete } = props
  const [content, setContent] = useState(editor.content ?? '')
  const inputRef = useRef(null)
  const finishedRef = useRef(false)
  useEffect(() => {
    finishedRef.current = false
    setContent(editor.content ?? '')
    const area = inputRef.current
    if (area !== null) {
      area.focus()
      const end = area.value.length
      area.setSelectionRange(end, end)
    }
  }, [editor.key])
  const finish = () => {
    if (finishedRef.current) return
    finishedRef.current = true
    onFinish(content)
  }
  const onKeyDown = (event) => {
    if (event.nativeEvent !== undefined && event.nativeEvent.isComposing) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); finish(); return }
    if (event.key === 'Escape') { event.preventDefault(); onCancel(); return }
  }
  const rect = editor.rect ?? { left: 120, top: 120 }
  return h(PopoverFrame, {
    base: 'mde-footnote-editor',
    title: `脚注 [${editor.display ?? editor.label}]`,
    style: {
      left: `${Math.max(12, Math.min(rect.left ?? 120, (globalThis.innerWidth ?? 1200) - 360))}px`,
      top: `${Math.max(12, (rect.top ?? 120) + (rect.height ?? 0) + 8)}px`,
    },
  },
  h('textarea', {
    ref: inputRef,
    className: 'mde-field mde-footnote-input',
    rows: 3,
    value: content,
    spellCheck: false,
    placeholder: '输入脚注内容，支持行内格式…',
    onChange: (event) => { setContent(event.target.value) },
    onKeyDown,
    onBlur: () => { finish() },
  }),
  h(PopoverActions, null,
    onDelete === undefined
      ? null
      : h('button', {
        className: 'mde-btn mde-btn-danger',
        type: 'button',
        title: '删除引用和文末定义',
        onMouseDown: (event) => { event.preventDefault() },
        onClick: onDelete,
      }, '删除脚注'),
    h('span', { className: 'mde-spacer' }),
    h('button', { className: 'mde-btn', type: 'button', onMouseDown: (event) => { event.preventDefault() }, onClick: onCancel }, '取消'),
    h('button', { className: 'mde-btn', type: 'button', onMouseDown: (event) => { event.preventDefault() }, onClick: finish }, '保存')))
}

/**
 * Parse clipboard text into a TSV matrix; a single cell is not a matrix.
 * @param {string} text - clipboard text.
 * @returns {string[][] | undefined} rows of cells.
 */
function parseClipboardMatrix(text) {
  const rows = String(text).replace(/\r\n?/gu, '\n').replace(/\n$/u, '').split('\n').map((line) => line.split('\t'))
  if (rows.length === 1 && rows[0].length === 1) return undefined
  return rows
}

/**
 * Floating single-line editor for one table cell. It is rendered by the React
 * shell rather than inside the CodeMirror widget, so decoration rebuilds (doc
 * changes) never steal the input focus.
 * @param {object} props - `{ editor, onFinish, onCancel, onValueChange, onRectRefresh }`.
 * @returns {import('react').ReactNode} the floating editor.
 */
function TableCellEditorOverlay(props) {
  const { editor, onFinish, onCancel, onValueChange, onRectRefresh, onQuote } = props
  const [value, setValue] = useState(editor.value)
  const [bar, setBar] = useState(null)
  const inputRef = useRef(null)
  const valueRef = useRef(editor.value)
  const finishedRef = useRef(false)

  const update = (next) => {
    valueRef.current = next
    setValue(next)
    onValueChange(next)
  }

  useEffect(() => {
    finishedRef.current = false
    valueRef.current = editor.value
    setValue(editor.value)
    onValueChange(editor.value)
    const input = inputRef.current
    if (input !== null) {
      input.focus()
      input.select()
    }
  }, [editor.key])

  // Grow the textarea with its content, up to the capped height; the cell itself
  // stays single-line in the document, so long cells need this room to edit.
  useEffect(() => {
    const input = inputRef.current
    if (input === null) return
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight + 2, 220)}px`
  }, [value])

  useEffect(() => {
    const refresh = () => onRectRefresh()
    window.addEventListener('scroll', refresh, true)
    window.addEventListener('resize', refresh)
    return () => {
      window.removeEventListener('scroll', refresh, true)
      window.removeEventListener('resize', refresh)
    }
  }, [editor.key, onRectRefresh])

  /** Position the shared format bar at the current textarea selection/caret. */
  const updateCellBar = (event) => {
    const input = inputRef.current
    if (input === null) {
      setBar(null)
      return
    }
    const start = input.selectionStart ?? 0
    const end = input.selectionEnd ?? start
    if (start === end) {
      setBar(null)
      return
    }
    const active = activeCellActions(valueRef.current, end)
    const rect = input.getBoundingClientRect()
    const viewport = globalThis.innerWidth ?? 1200
    const clientX = typeof event?.clientX === 'number' && event.clientX > 0 ? event.clientX : rect.left + Math.min(rect.width - 12, 72)
    const clientY = typeof event?.clientY === 'number' && event.clientY > 0 ? event.clientY : rect.top
    setBar({
      left: Math.max(90, Math.min(viewport - 90, clientX)),
      top: Math.max(8, clientY - 12),
      placement: 'above',
      active,
    })
  }

  /** Toggle one format around the textarea selection (the same rule as the document). */
  const applyCellAction = (actionId) => {
    const input = inputRef.current
    if (actionId === 'quote-to-chat') {
      if (input === null) return
      const start = input.selectionStart ?? 0
      const end = input.selectionEnd ?? start
      const text = value.slice(start, end)
      if (text.trim().length > 0) onQuote?.(text)
      return
    }
    const pair = MARKER_PAIRS[actionId]
    if (pair === undefined || input === null) return
    const start = input.selectionStart ?? 0
    const end = input.selectionEnd ?? start
    const result = toggleWrappedText(value, start, end, pair[0], pair[1])
    update(result.text)
    requestAnimationFrame(() => {
      input.focus()
      input.setSelectionRange(result.from, result.to)
      updateCellBar()
    })
  }

  const finish = (payload) => {
    if (finishedRef.current) return
    finishedRef.current = true
    onFinish(payload)
  }

  const onKeyDown = (event) => {
    if (event.nativeEvent !== undefined && event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      const input = inputRef.current
      if (input !== null && input.selectionStart === input.selectionEnd) {
        const broken = wrappedBreakAt(valueRef.current, input.selectionStart ?? 0)
        if (broken !== null) {
          event.preventDefault()
          update(broken.text)
          requestAnimationFrame(() => {
            input.focus()
            input.setSelectionRange(broken.caret, broken.caret)
            updateCellBar()
          })
          return
        }
      }
    }
    if (event.metaKey || event.ctrlKey) {
      const key = String(event.key).toLowerCase()
      if (key === 'b') { event.preventDefault(); applyCellAction('bold'); return }
      if (key === 'i') { event.preventDefault(); applyCellAction('italic'); return }
      if (key === 'e') { event.preventDefault(); applyCellAction('code'); return }
      if (key === 'k') { event.preventDefault(); applyCellAction('link'); return }
      // ⌘/Ctrl+Enter commits and stays; plain Enter inserts a newline.
      if (event.key === 'Enter') { event.preventDefault(); finish({ value, navigate: 'none' }); return }
    }
    if (event.key === 'Tab') { event.preventDefault(); finish({ value, navigate: event.shiftKey ? 'back' : 'tab' }); return }
    if (event.key === 'Escape') { event.preventDefault(); onCancel(); return }
  }

  const rect = editor.rect ?? { left: 0, top: 0, width: 160, height: 28 }
  const style = {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${Math.min(Math.max(rect.width, 260), Math.max(260, (globalThis.innerWidth ?? 1200) - 24))}px`,
  }
  return h(PopoverFrame, { base: 'mde-cell-editor', style },
    bar !== null ? h(SelectionToolbar, { bar, onAction: applyCellAction, showBlockType: false }) : null,
    h('textarea', {
      ref: inputRef,
      className: 'mde-field mde-cell-input',
      value,
      rows: 1,
      spellCheck: false,
      onChange: (event) => { update(event.target.value); requestAnimationFrame(() => { updateCellBar() }) },
      onSelect: () => { updateCellBar() },
      onMouseUp: (event) => { updateCellBar(event.nativeEvent ?? event) },
      onKeyUp: () => { updateCellBar() },
      onKeyDown,
      onBlur: () => { finish({ value, navigate: 'none' }) },
      onPaste: (event) => {
        const text = event.clipboardData?.getData('text/plain') ?? ''
        const matrix = parseClipboardMatrix(text)
        if (matrix !== undefined) {
          event.preventDefault()
          finish({ value, navigate: 'none', paste: text })
        }
      },
    }))
}

/**
 * One CodeMirror surface: creates the view once, then reacts to wrap, image
 * base, and external document replacement through effects.
 * @param {object} props - surface props.
 * @returns {import('react').ReactNode} the host element.
 */
function EditorSurface(props) {
  const { initialText, wrap, replaceToken, externalTextRef, onChange, onSave, absolutePath, openUrl, onViewReady, extras, loadChunk, menuBridge, documentKey, onImportFiles, onFileOpen, onQuote } = props
  const hostRef = useRef(null)
  const viewRef = useRef(null)
  const liveRef = useRef(null)
  const replacingRef = useRef(false)
  const initialRef = useRef(initialText)
  const [cellEditor, setCellEditor] = useState(null)
  const cellEditRef = useRef(null)
  cellEditRef.current = cellEditor
  const cellValueRef = useRef('')
  const [selectionBar, setSelectionBar] = useState(null)
  const [imagePreview, setImagePreview] = useState(null)
  const [imageEditor, setImageEditor] = useState(null)
  const imageEditorRef = useRef(null)
  imageEditorRef.current = imageEditor
  const [footnoteTip, setFootnoteTip] = useState(null)
  const [footnoteEditor, setFootnoteEditor] = useState(null)
  const footnoteEditorRef = useRef(null)
  footnoteEditorRef.current = footnoteEditor
  const [outline, setOutline] = useState({ items: [], activeIndex: 0 })
  const outlineItemsRef = useRef([])

  /** Recompute the selection toolbar anchor; it is visible only for selected text. */
  const syncSelectionBar = useCallback(() => {
    const view = viewRef.current
    if (view === null) {
      setSelectionBar(null)
      return
    }
    const selection = view.state.selection.main
    if (!view.hasFocus || selection.empty) {
      setSelectionBar(null)
      return
    }
    const active = activeInlineActions(view.state, selection.head)
    const block = blockStateAt(view.state, selection.head)
    const start = view.coordsAtPos(selection.from)
    if (start === null || start === undefined) return
    const end = view.coordsAtPos(selection.to, -1) ?? start
    const viewport = globalThis.innerWidth ?? 1200
    const above = Math.min(start.top, end.top) > 84
    const blockActions = []
    if (block.heading > 0) blockActions.push(`h${block.heading}`)
    if (block.list !== '') blockActions.push(`${block.list}-list`)
    if (block.quote) blockActions.push('quote')
    setSelectionBar({
      top: above ? Math.min(start.top, end.top) - 10 : Math.max(start.bottom, end.bottom) + 10,
      left: Math.max(80, Math.min(viewport - 80, (start.left + end.left) / 2)),
      placement: above ? 'above' : 'below',
      from: selection.from,
      to: selection.to,
      active: [...new Set([...active, ...blockActions])],
      block,
      blockAction: block.heading > 0 ? `h${block.heading}` : 'plain',
    })
  }, [])

  /** Hide the selection toolbar without disturbing the selection. */
  const hideSelectionBar = useCallback(() => {
    setSelectionBar(null)
  }, [])

  /** Rebuild outline positions after document changes or layout changes. */
  const rebuildOutline = useCallback((view) => {
    const height = Math.max(1, view.contentHeight)
    const items = collectHeadings(view.state.doc).map((heading) => ({
      ...heading,
      ratio: Math.min(1, Math.max(0, view.lineBlockAt(heading.from).top / height)),
    }))
    outlineItemsRef.current = items
    setOutline({ items, activeIndex: activeHeadingIndex(view, items) })
  }, [])

  /** Update only the highlighted heading while scrolling. */
  const refreshOutlineActive = useCallback((view) => {
    const items = outlineItemsRef.current
    if (items.length === 0) return
    const activeIndex = activeHeadingIndex(view, items)
    setOutline((previous) => (previous.activeIndex === activeIndex ? previous : { ...previous, activeIndex }))
  }, [])

  /** Scroll the editor to one outline heading. */
  const selectOutlineHeading = useCallback((from) => {
    const view = viewRef.current
    if (view === null) return
    view.dispatch({
      selection: { anchor: from },
      effects: EditorView.scrollIntoView(from, { y: 'start', yMargin: 24 }),
    })
    setOutline((previous) => {
      const activeIndex = previous.items.findIndex((item) => item.from === from)
      return activeIndex < 0 ? previous : { ...previous, activeIndex }
    })
    view.focus()
  }, [])

  /** Apply one selection-toolbar gesture, then hide the toolbar. */
  const applySelectionAction = useCallback((actionId) => {
    const view = viewRef.current
    if (view === null) return
    switch (actionId) {
      case 'plain': toggleHeading(view, 0); break
      case 'h1': toggleHeading(view, 1); break
      case 'h2': toggleHeading(view, 2); break
      case 'h3': toggleHeading(view, 3); break
      case 'h4': toggleHeading(view, 4); break
      case 'bold': applyFormat(view, 'bold'); break
      case 'italic': applyFormat(view, 'italic'); break
      case 'strike': applyFormat(view, 'strike'); break
      case 'code': applyFormat(view, 'code'); break
      case 'link': applyFormat(view, 'link'); break
      case 'underline': toggleUnderline(view); break
      case 'highlight': toggleHighlight(view); break
      case 'math': toggleLiteralWrap(view, '$', '$'); break
      case 'bullet-list': toggleList(view, 'bullet'); break
      case 'ordered-list': toggleList(view, 'ordered'); break
      case 'task-list': toggleList(view, 'task'); break
      case 'quote': toggleQuote(view); break
      case 'quote-to-chat': {
        const selected = view.state.selection.main
        const text = view.state.sliceDoc(selected.from, selected.to)
        if (text.length > 0 && typeof latest.current.onQuote === 'function') {
          latest.current.onQuote(text)
          setSelectionBar(null)
        }
        return
      }
      case 'footnote': {
        const result = insertFootnote(view)
        setSelectionBar(null)
        if (result !== null && result !== undefined) {
          const coords = view.coordsAtPos(result.referenceFrom)
          openFootnoteEditor({
            label: result.label,
            display: result.display,
            from: result.definitionFrom,
            content: '',
            rect: coords === null || coords === undefined
              ? { left: 160, top: 120, width: 0, height: 0 }
              : {
                left: coords.left,
                top: coords.top,
                width: Math.max(2, coords.right - coords.left),
                height: Math.max(2, coords.bottom - coords.top),
              },
          })
        }
        break
      }
      default: break
    }
    // Keep the bar visible while text stays selected; a collapsed selection
    // hides it through syncSelectionBar().
    globalThis.setTimeout(() => { syncSelectionBar() }, 0)
  }, [syncSelectionBar])
  const documentKeyRef = useRef(documentKey)
  documentKeyRef.current = documentKey

  /** Show the hover bubble for one footnote reference. */
  const openFootnoteTip = useCallback((payload) => { setFootnoteTip(payload) }, [])
  /** Hide the footnote hover bubble. */
  const closeFootnoteTip = useCallback(() => { setFootnoteTip(null) }, [])
  /** Open the footnote definition editor (no cursor jump to the end). */
  const openFootnoteEditor = useCallback((payload) => {
    setFootnoteTip(null)
    setFootnoteEditor({ ...payload, key: `${payload.label}:${payload.from ?? 'new'}` })
  }, [])
  /** Save the footnote definition content through one transaction. */
  const finishFootnoteEditor = useCallback((content) => {
    const edit = footnoteEditorRef.current
    const view = viewRef.current
    if (edit !== null && view !== null) commitFootnote(view, edit.label, content)
    setFootnoteEditor(null)
  }, [])

  /** Open the floating cell editor, committing any previous cell first. */
  const openCellEditor = useCallback((payload) => {
    const previous = cellEditRef.current
    const view = viewRef.current
    if (previous !== null && view !== null) {
      commitTableCell(view, previous.tableFrom, previous.row, previous.column, cellValueRef.current)
    }
    cellValueRef.current = payload.value
    setCellEditor({ ...payload, key: `${payload.tableFrom}:${payload.row}:${payload.column}` })
  }, [])

  /** Close the floating cell editor without committing. */
  const closeCellEditor = useCallback(() => {
    cellEditRef.current = null
    setCellEditor(null)
  }, [])

  /** Keep the floating editor glued to its cell while the page scrolls. */
  const refreshCellRect = useCallback(() => {
    const edit = cellEditRef.current
    const view = viewRef.current
    if (edit === null || view === null) return
    const cell = view.contentDOM.querySelector(`[data-table-block="${edit.tableFrom}"] [data-row="${edit.row}"][data-column="${edit.column}"]`)
    if (cell === null) return
    const rect = cell.getBoundingClientRect()
    setCellEditor((previous) => previous === null ? previous : {
      ...previous,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    })
  }, [])

  /** Commit the cell value and optionally move to the next cell. */
  const finishCellEditor = useCallback((payload) => {
    const edit = cellEditRef.current
    const view = viewRef.current
    if (edit === null || view === null) {
      closeCellEditor()
      return
    }
    if (payload.paste !== undefined) {
      const matrix = parseClipboardMatrix(payload.paste)
      if (matrix !== undefined) {
        pasteTableMatrix(view, edit.tableFrom, edit.row, edit.column, matrix)
        closeCellEditor()
        return
      }
    }
    commitTableCell(view, edit.tableFrom, edit.row, edit.column, payload.value)
    if (payload.navigate === 'none') {
      closeCellEditor()
      return
    }
    const rows = edit.rows
    const columns = edit.align.length
    const total = rows.length * columns
    let index = edit.row * columns + edit.column
    if (payload.navigate === 'enter') {
      index = Math.min(index + columns, total - 1)
    } else if (payload.navigate === 'tab') {
      index = (index + 1) % total
    } else if (payload.navigate === 'back') {
      index = (index - 1 + total) % total
    }
    const nextRow = Math.floor(index / columns)
    const nextColumn = index % columns
    const nextValue = rows[nextRow]?.[nextColumn] ?? ''
    const nextKey = `${edit.tableFrom}:${nextRow}:${nextColumn}`
    requestAnimationFrame(() => {
      const cell = view.contentDOM.querySelector(`[data-table-block="${edit.tableFrom}"] [data-row="${nextRow}"][data-column="${nextColumn}"]`)
      if (cell === null) {
        closeCellEditor()
        return
      }
      const rect = cell.getBoundingClientRect()
      cellValueRef.current = nextValue
      setCellEditor({ ...edit, row: nextRow, column: nextColumn, value: nextValue, rows, key: nextKey, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } })
    })
  }, [closeCellEditor])

  /** Open the enlarged image preview from a rendered image click. */
  const openImagePreview = useCallback((payload) => {
    setImageEditor(null)
    setSelectionBar(null)
    setImagePreview(payload)
  }, [])

  /** Open the image link editor from a rendered image double click. */
  const openImageEditor = useCallback((payload) => {
    setImagePreview(null)
    setSelectionBar(null)
    setImageEditor({ ...payload, kind: 'image', key: `${payload.from}:${payload.to}` })
  }, [])

  /** Open the same link editor for a rendered file card. */
  const openFileEditor = useCallback((payload) => {
    setImagePreview(null)
    setSelectionBar(null)
    setImageEditor({ ...payload, kind: 'file', key: `${payload.from}:${payload.to}` })
  }, [])

  /** Save one image's alt text and destination into the document. */
  const finishImageEditor = useCallback((payload) => {
    const editor = imageEditorRef.current
    const view = viewRef.current
    if (editor !== null && view !== null) {
      if (editor.kind === 'file') commitFileLink(view, editor.from, editor.to, payload.alt, payload.url)
      else commitImageLink(view, editor.from, editor.to, payload.alt, payload.url)
    }
    setImageEditor(null)
  }, [])

  /** Remove the current image/file link from the document. */
  const removeImageEditor = useCallback(() => {
    const editor = imageEditorRef.current
    const view = viewRef.current
    if (editor !== null && view !== null) {
      removeMarkdownLink(view, editor.from, editor.to, editor.kind === 'file' ? 'file' : 'image')
    }
    setImageEditor(null)
  }, [])

  /** Open the native context menu for one table cell. */
  const openTableMenu = useCallback((payload) => {
    const bridge = latest.current.menuBridge
    if (bridge === null || bridge === undefined || typeof bridge.open !== 'function') return
    const previous = cellEditRef.current
    if (previous !== null) {
      const view = viewRef.current
      if (view !== null) commitTableCell(view, previous.tableFrom, previous.row, previous.column, cellValueRef.current)
      closeCellEditor()
    }
    bridge.open({
      documentKey: documentKeyRef.current,
      tableFrom: payload.tableFrom,
      row: payload.row,
      column: payload.column,
      columns: payload.columns,
      bodyRows: payload.bodyRows,
      align: payload.align,
      axis: payload.axis,
      sourceMode: false,
    }, { x: payload.x, y: payload.y })
  }, [closeCellEditor])

  const latest = useRef({ onChange, onSave, absolutePath, openUrl, externalTextRef, onViewReady, extras, loadChunk, menuBridge, onImportFiles, onTableEdit: openCellEditor, onTableClose: closeCellEditor, onTableMenu: openTableMenu, onSelectionChange: syncSelectionBar, hideSelectionBar, onImageOpen: openImagePreview, onImageEdit: openImageEditor, onFileEdit: openFileEditor, onFileOpen, onQuote, onFootnoteOpen: openFootnoteTip, onFootnoteClose: closeFootnoteTip, onFootnoteEdit: openFootnoteEditor, onOutlineChange: () => { const view = viewRef.current; if (view !== null) rebuildOutline(view) } })
  latest.current = { onChange, onSave, absolutePath, openUrl, externalTextRef, onViewReady, extras, loadChunk, menuBridge, onImportFiles, onTableEdit: openCellEditor, onTableClose: closeCellEditor, onTableMenu: openTableMenu, onSelectionChange: syncSelectionBar, hideSelectionBar, onImageOpen: openImagePreview, onImageEdit: openImageEditor, onFileEdit: openFileEditor, onFileOpen, onQuote, onFootnoteOpen: openFootnoteTip, onFootnoteClose: closeFootnoteTip, onFootnoteEdit: openFootnoteEditor, onOutlineChange: () => { const view = viewRef.current; if (view !== null) rebuildOutline(view) } }

  // Route menu actions back into this surface's CodeMirror view. The map holds
  // every open tab, so the shared menu bridge can dispatch to the right one.
  useEffect(() => {
    if (menuBridge === null || menuBridge === undefined) return undefined
    installTableMenuDispatcher(menuBridge)
    const key = documentKey
    const handler = (actionId, value) => {
      if (value?.documentKey !== key) return
      runTableMenuAction(viewRef.current, actionId, value, closeCellEditor)
    }
    tableMenuHandlers.set(key, handler)
    return () => {
      if (tableMenuHandlers.get(key) === handler) tableMenuHandlers.delete(key)
    }
  }, [menuBridge, documentKey, closeCellEditor])

  useEffect(() => {
    // Register the built-in extended-syntax renderers before the first
    // decoration build so opening a note never flashes raw source.
    registerBuiltinExtras(latest.current.extras)
    const live = createLivePreview({
      resolveImage: (destination) => imageUrl(latest.current.absolutePath, destination),
      resolveFile: (destination) => imageUrl(latest.current.absolutePath, destination),
      extras: latest.current.extras,
      // Document image widgets call these directly; table cell images go
      // through the renderer context below.
      onImageOpen: (payload) => latest.current.onImageOpen?.(payload),
      onImageEdit: (payload) => latest.current.onImageEdit?.(payload),
      onFileEdit: (payload) => latest.current.onFileEdit?.(payload),
      onFileOpen: (href, destination) => { void latest.current.onFileOpen?.(href, destination) },
      onFootnoteOpen: (payload) => latest.current.onFootnoteOpen?.(payload),
      onFootnoteClose: () => latest.current.onFootnoteClose?.(),
      onFootnoteEdit: (payload) => latest.current.onFootnoteEdit?.(payload),
      getRenderContext: () => ({
        theme: detectTheme(),
        loadChunk: latest.current.loadChunk,
        resolveImage: (destination) => imageUrl(latest.current.absolutePath, destination),
        openUrl: (href) => latest.current.openUrl(href),
        onTableEdit: (payload) => latest.current.onTableEdit?.(payload),
        onTableMenu: (payload) => latest.current.onTableMenu?.(payload),
        onImageOpen: (payload) => latest.current.onImageOpen?.(payload),
        onTableClose: () => latest.current.onTableClose?.(),
      }),
    })
    liveRef.current = live
    // Bindings avoid the application's native shortcuts: on Desktop the shell
    // consumes its own commands before the page sees keydown (⌘B sidebar, ⌘K
    // session search, ⌘/ shortcut reference, ⌘P files, …), so the editor uses
    // free combinations and the toolbar offers click targets as well.
    const formatKeys = [
      // Conventional Markdown-editor keys. On Desktop the activation hook moves
      // the two application commands that occupied them (left sidebar / session
      // search); the Shift variants below keep working if that takeover cannot run.
      { key: 'Mod-b', run: (view) => { applyFormat(view, 'bold'); return true } },
      { key: 'Mod-i', run: (view) => { applyFormat(view, 'italic'); return true } },
      { key: 'Mod-e', run: (view) => { applyFormat(view, 'code'); return true } },
      { key: 'Mod-Shift-x', run: (view) => { applyFormat(view, 'strike'); return true } },
      { key: 'Mod-k', run: (view) => { applyFormat(view, 'link'); return true } },
      { key: 'Mod-Shift-b', run: (view) => { applyFormat(view, 'bold'); return true } },
      { key: 'Mod-Shift-k', run: (view) => { applyFormat(view, 'link'); return true } },
      { key: 'Mod-1', run: (view) => { toggleHeading(view, 1); return true } },
      { key: 'Mod-2', run: (view) => { toggleHeading(view, 2); return true } },
      { key: 'Mod-3', run: (view) => { toggleHeading(view, 3); return true } },
      { key: 'Mod-4', run: (view) => { toggleHeading(view, 4); return true } },
      { key: 'Mod-5', run: (view) => { toggleHeading(view, 5); return true } },
      { key: 'Mod-6', run: (view) => { toggleHeading(view, 6); return true } },
      { key: 'Mod-0', run: (view) => { toggleHeading(view, 0); return true } },
      { key: 'Mod-s', run: () => { latest.current.onSave(); return true } },
      { key: 'Tab', run: (view) => indentListSelection(view, 1) },
      { key: 'Shift-Tab', run: (view) => indentListSelection(view, -1) },
    ]
    // ⌘/ belongs to the application's keyboard reference; keep it out of the
    // editor so a native handler never eats a plain text gesture.
    const safeDefaultKeys = defaultKeymap.filter((binding) => binding.key !== 'Mod-/')
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: initialRef.current,
        extensions: [
          history(),
          markdown({ base: markdownLanguage, extensions: [GFM], codeLanguages: CODE_LANGUAGES }),
          // Must outrank the Markdown language's list/quote continuation, which
          // otherwise inserts its own break before the closing-marker fix runs.
          Prec.highest(keymap.of([{ key: 'Enter', run: (view) => {
            const transaction = formatBreakTransaction(view.state)
            if (transaction === null) return false
            view.dispatch(transaction)
            return true
          } }])),
          syntaxHighlighting(CODE_HIGHLIGHT, { fallback: true }),
          keymap.of([
            ...formatKeys,
            { key: 'Backspace', run: (view) => {
              const transaction = pairBackspaceTransaction(view.state)
              if (transaction === null) return false
              view.dispatch(transaction)
              return true
            } },
            ...safeDefaultKeys, ...historyKeymap, ...searchKeymap,
          ]),
          EditorView.inputHandler.of((view, from, to, text) => {
            const heading = headingInputTransaction(view.state, from, to, text)
            if (heading !== null) {
              view.dispatch(heading)
              return true
            }
            const transaction = pairTransaction(view.state, from, to, text)
            if (transaction === null) return false
            view.dispatch(transaction)
            return true
          }),
          live.extension,
          WRAP_COMPARTMENT.of(wrap ? EditorView.lineWrapping : []),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onOutlineChange?.()
            if (update.docChanged && !replacingRef.current) {
              latest.current.onChange(update.state.doc.toString())
              cascadeFootnoteDeletion(update.view, update.startState)
            }
            if (update.selectionSet || update.focusChanged) latest.current.onSelectionChange()
          }),
          EditorView.domEventHandlers({
            mousedown: (event) => {
              if (!(event.metaKey || event.ctrlKey)) return false
              const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
              if (position === null) return false
              const href = linkAt(view.state, position)
              if (href === undefined) return false
              event.preventDefault()
              latest.current.openUrl(href)
              return true
            },
            keydown: (event) => {
              if (event.key === 'Escape') latest.current.hideSelectionBar()
              return false
            },
            paste: (event, view) => {
              if (typeof latest.current.onImportFiles !== 'function') return false
              const files = filesOf(event.clipboardData)
              const svgMarkup = svgMarkupOf(event.clipboardData)
              const svg = svgMarkup !== undefined
                && (files.length === 0 || files.every((file) => file.type === 'image/png'))
                ? svgMarkup
                : undefined
              if (svg !== undefined) {
                event.preventDefault()
                const file = new File([svg], 'image.svg', { type: 'image/svg+xml' })
                void latest.current.onImportFiles([file], view, view.state.selection.main.from)
                return true
              }
              if (files.length === 0) return false
              event.preventDefault()
              void latest.current.onImportFiles(files, view, view.state.selection.main.from)
              return true
            },
            dragover: (event) => {
              const files = filesOf(event.dataTransfer)
              if (files.length === 0) return false
              event.preventDefault()
              if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
              return true
            },
            drop: (event, view) => {
              const files = filesOf(event.dataTransfer)
              if (files.length === 0 || typeof latest.current.onImportFiles !== 'function') return false
              event.preventDefault()
              const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.from
              void latest.current.onImportFiles(files, view, pos)
              return true
            },
          }),
        ],
      }),
    })
    viewRef.current = view
    // Gutter clicks must target the clicked line, not the previous one (CM's
    // coordinate search is unstable left of a line's first text node).
    const gutterListener = (event) => { handleGutterMouseDown(view, event) }
    view.contentDOM.addEventListener('mousedown', gutterListener, true)
    latest.current.onViewReady?.(view)
    rebuildOutline(view)
    let outlineFrame = 0
    const scheduleOutline = () => {
      if (outlineFrame !== 0) return
      outlineFrame = requestAnimationFrame(() => {
        outlineFrame = 0
        const current = viewRef.current
        if (current !== null) refreshOutlineActive(current)
      })
    }
    const rebuildFrame = requestAnimationFrame(() => {
      if (viewRef.current !== null) rebuildOutline(view)
    })
    view.scrollDOM.addEventListener('scroll', scheduleOutline, { passive: true })
    window.addEventListener('resize', scheduleOutline)
    let resizeFrame = 0
    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
        if (resizeFrame !== 0) return
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = 0
          if (viewRef.current !== null) rebuildOutline(view)
        })
      })
      : undefined
    resizeObserver?.observe(view.contentDOM)
    return () => {
      latest.current.onViewReady?.(null)
      cancelAnimationFrame(rebuildFrame)
      if (outlineFrame !== 0) cancelAnimationFrame(outlineFrame)
      if (resizeFrame !== 0) cancelAnimationFrame(resizeFrame)
      resizeObserver?.disconnect()
      view.scrollDOM.removeEventListener('scroll', scheduleOutline)
      window.removeEventListener('resize', scheduleOutline)
      view.contentDOM.removeEventListener('mousedown', gutterListener, true)
      view.destroy()
      viewRef.current = null
      liveRef.current = null
    }
    // The view is created once; later inputs flow through the refs above.
  }, [])

  // Line wrapping follows the preview toolbar's shared wrap preference.
  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    view.dispatch({ effects: WRAP_COMPARTMENT.reconfigure(wrap ? EditorView.lineWrapping : []) })
  }, [wrap])

  // Keep the selection toolbar glued to the selection while the editor scrolls.
  useEffect(() => {
    if (selectionBar === null) return undefined
    const view = viewRef.current
    if (view === null) return undefined
    const reposition = () => syncSelectionBar()
    view.scrollDOM.addEventListener('scroll', reposition, { capture: true, passive: true })
    window.addEventListener('resize', reposition)
    return () => {
      view.scrollDOM.removeEventListener('scroll', reposition, { capture: true })
      window.removeEventListener('resize', reposition)
    }
  }, [selectionBar, syncSelectionBar])

  // Registry changes (an override registered later) rebuild the widgets.
  useEffect(() => {
    if (extras === undefined || typeof extras.subscribe !== 'function') return undefined
    const unsubscribe = extras.subscribe(() => {
      const view = viewRef.current
      if (view !== null && liveRef.current !== null) liveRef.current.refresh(view)
    })
    return unsubscribe
  }, [extras])

  // A new absolute path changes how relative images resolve: rebuild widgets.
  useEffect(() => {
    const view = viewRef.current
    if (view === null || liveRef.current === null) return
    liveRef.current.setEnv({
      resolveImage: (destination) => imageUrl(absolutePath, destination),
      resolveFile: (destination) => imageUrl(absolutePath, destination),
    })
    liveRef.current.refresh(view)
  }, [absolutePath])

  // External document replacement (load external, draft restore, conflict reload).
  const tokenRef = useRef(replaceToken)
  useEffect(() => {
    if (replaceToken === tokenRef.current) return
    tokenRef.current = replaceToken
    const view = viewRef.current
    if (view === null) return
    const next = latest.current.externalTextRef.current
    if (typeof next !== 'string' || next === view.state.doc.toString()) return
    const currentLength = view.state.doc.length
    replacingRef.current = true
    view.dispatch({
      changes: { from: 0, to: currentLength, insert: next },
      selection: { anchor: 0 },
    })
    replacingRef.current = false
  }, [replaceToken])

  return h('div', { className: 'mde-cm-wrap' },
    h('div', { className: 'mde-cm', ref: hostRef, 'data-markdown-editor': 'surface' }),
    h(OutlineRail, { items: outline.items, activeIndex: outline.activeIndex, onSelect: selectOutlineHeading }),
    footnoteEditor !== null
      ? h(FootnoteEditor, {
        key: footnoteEditor.key,
        editor: footnoteEditor,
        onFinish: finishFootnoteEditor,
        onCancel: () => { setFootnoteEditor(null) },
        onDelete: () => {
          const view = viewRef.current
          if (view !== null) deleteFootnote(view, footnoteEditor.label)
          setFootnoteEditor(null)
        },
      })
      : null,
    footnoteTip !== null
      ? h(FootnoteTooltip, {
        tip: footnoteTip,
        context: {
          loadChunk: latest.current.loadChunk,
          resolveImage: (destination) => imageUrl(latest.current.absolutePath, destination),
          openUrl: (href) => latest.current.openUrl(href),
        },
      })
      : null,
    imageEditor !== null
      ? h(FileLinkEditor, {
        key: imageEditor.key,
        editor: imageEditor,
        onFinish: finishImageEditor,
        onCancel: () => { setImageEditor(null) },
        onDelete: removeImageEditor,
      })
      : null,
    imagePreview !== null
      ? h(ImageLightbox, {
        image: imagePreview,
        onClose: () => { setImagePreview(null) },
        onEdit: typeof imagePreview.from === 'number'
          ? () => {
            const edit = imagePreview
            setImagePreview(null)
            setImageEditor({ from: edit.from, to: edit.to, destination: edit.destination, src: edit.src, alt: edit.alt, rect: edit.rect, key: `${edit.from}:${edit.to}` })
          }
          : undefined,
      })
      : null,
    cellEditor !== null
      ? h(TableCellEditorOverlay, {
        key: cellEditor.key,
        editor: cellEditor,
        onFinish: finishCellEditor,
        onCancel: closeCellEditor,
        onValueChange: (value) => { cellValueRef.current = value },
        onRectRefresh: refreshCellRect,
        onQuote: (text) => latest.current.onQuote?.(text),
      })
      : selectionBar !== null
        ? h(SelectionToolbar, { bar: selectionBar, onAction: applySelectionAction })
        : null)
}

/* ------------------------------------------------------------------ */
/* Body                                                               */
/* ------------------------------------------------------------------ */

/**
 * The unified document body for one Markdown tab.
 * @param {object} props - document slot props plus this plugin's runtime face.
 * @returns {import('react').ReactNode} the editor surface.
 */
export function EditorBody(props) {
  const { content, resourceAddress, t, useTabInfo, wrap, runtime, useResource, extras, loadChunk, menuBridge, onEditorView } = props
  const { tab } = useTabInfo()
  const [state, setState] = useState(() => bucketFor(tab.id))
  const stateRef = useRef(state)
  stateRef.current = state
  const contentRef = useRef(content)
  contentRef.current = content
  const readAbort = useRef(undefined)
  const mounted = useRef(true)
  const draftTimer = useRef(undefined)
  const lastAttemptAt = useRef(0)
  const externalTextRef = useRef('')
  const cmViewRef = useRef(null)
  const [organizing, setOrganizing] = useState(false)

  const target = useMemo(() => {
    const parsed = parseSessionAddress(resourceAddress)
    const override = TARGET_OVERRIDES.get(tab.id)
    if (override === undefined || parsed === undefined) return parsed
    return override.from.sessionId === parsed.sessionId && override.from.path === parsed.path
      ? override.to
      : parsed
  }, [resourceAddress, tab.id])
  const targetRef = useRef(target)
  targetRef.current = target

  // `useResource` is a hook: one call per resource address (the 'file'
  // protocol is a compile-time type argument, not a runtime argument).
  const fileMeta = typeof useResource === 'function' ? useResource(resourceAddress) : undefined
  const absolutePath = typeof fileMeta?.value?.absolutePath === 'string' ? fileMeta.value.absolutePath : undefined
  const resourceVersion = typeof fileMeta?.value?.version === 'string' ? fileMeta.value.version : undefined
  const docTitle = useMemo(() => documentTitleFor(absolutePath, state.text), [absolutePath, state.text])
  const absolutePathRef = useRef(absolutePath)
  absolutePathRef.current = absolutePath

  const headerBridge = useMemo(() => ensureHeaderBridge(tab.id), [tab.id])

  const patch = useCallback((next) => {
    const merged = { ...stateRef.current, ...next }
    stateRef.current = merged
    BUCKETS.set(tab.id, merged)
    setState(merged)
  }, [tab.id])

  const persistDraft = useCallback((value) => {
    const current = targetRef.current
    if (current === undefined) return
    clearTimeout(draftTimer.current)
    draftTimer.current = setTimeout(() => { writeDraft(draftKey(current), value) }, 400)
  }, [])

  /**
   * Read the current disk state, retrying when a materialization moves the
   * version between the read and its metadata check.
   * @param {AbortSignal} signal - cancellation.
   * @returns {Promise<{ text: string, version: string, bytes: number, eol: string, bom: boolean }>} the disk state.
   */
  const readDisk = useCallback(async (signal) => {
    const current = targetRef.current
    if (current === undefined) throw new Error('not a session file address')
    let last
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const file = await runtime.readFile(current.sessionId, current.path, signal)
      if (signal !== undefined && signal.aborted) throw new DOMException('aborted', 'AbortError')
      let decoded
      try {
        decoded = decodeBytes(file.data)
      } catch (error) {
        throw new Error('unsupported-encoding', { cause: error })
      }
      const stat = await runtime.statFile(current.sessionId, current.path, signal)
      last = {
        text: decoded.text,
        eol: decoded.eol,
        bom: decoded.bom,
        version: stat.version,
        bytes: typeof file.bytes === 'number' ? file.bytes : (file.data?.byteLength ?? 0),
      }
      if (stat.version === file.version) return last
    }
    return last
  }, [runtime])

  /**
   * Read the document with short retries for transient missing paths, such as
   * an iCloud materialization or a rename still settling on disk.
   * @param {AbortSignal} signal - cancellation.
   * @returns {Promise<{ text: string, version: string, bytes: number, eol: string, bom: boolean }>} the disk state.
   */
  const readDiskWithRetry = useCallback(async (signal) => {
    let last
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await readDisk(signal)
      } catch (error) {
        last = error
        if (!isMissingFileError(error) || attempt === 2) throw error
        await wait(120 * (attempt + 1), signal)
      }
    }
    throw last
  }, [readDisk])

  /**
   * Follow a document renamed outside the editor when its old path is gone.
   * Only a unique sibling with the same disk text is adopted.
   * @param {{ sessionId: string, path: string }} current - the old coordinates.
   * @param {string} expectedText - disk text before the rename.
   * @param {AbortSignal} signal - cancellation.
   * @returns {Promise<{ target: { sessionId: string, path: string }, version: string, bytes: number } | undefined>} the new coordinates.
   */
  const followRenamed = useCallback(async (current, expectedText, signal) => {
    const found = await findRenamedFile(runtime, current.sessionId, current.path, expectedText, signal)
    if (found === undefined || !mounted.current) return undefined
    return found
  }, [runtime])

  /**
   * Adopt a followed rename and keep saving to the new path.
   * @param {object} current - the old coordinates, for draft cleanup.
   * @param {{ target: { sessionId: string, path: string }, version: string, bytes: number }} followed - the new coordinates.
   * @returns {void}
   */
  const adoptRenamed = useCallback((current, followed) => {
    TARGET_OVERRIDES.set(tab.id, { from: { ...current }, to: { ...followed.target } })
    targetRef.current = followed.target
    clearDraft(draftKey(current))
    patch({
      targetKey: `${followed.target.sessionId}:${followed.target.path}`,
      baseVersion: followed.version,
      bytes: followed.bytes,
      saving: false,
      conflict: false,
      conflictKind: 'external',
      externalText: null,
      externalVersion: null,
      message: '',
        notice: t('external.renamed'),
    })
    if (typeof stateRef.current.savedText === 'string') {
      rememberFileIdentity(followed.target, stateRef.current.savedText, followed.bytes)
    }
    contentRef.current.loaded(followed.version)
  }, [patch, tab.id, t])

  /** Replace the buffer from disk, honoring a restored draft when requested. */
  const loadFromDisk = useCallback(async (options) => {
    const current = targetRef.current
    if (current === undefined) {
      patch({ phase: 'unsupported', message: t('unsupported.absolute') })
      contentRef.current.failed()
      return
    }
    readAbort.current?.abort()
    const ctrl = new AbortController()
    readAbort.current = ctrl
    patch({ phase: 'reading', message: '', notice: '' })
    try {
      const disk = await readDiskWithRetry(ctrl.signal)
      if (ctrl.signal.aborted) return
      SHARED_VERSIONS.set(fileKeyOf(current), { version: disk.version, savedText: disk.text })
      const key = draftKey(current)
      const draft = options?.restoreDraft === true ? readDraft(key) : undefined
      const restore = draft !== undefined && (draft.text !== disk.text || draft.eol !== disk.eol || draft.bom !== disk.bom)
      patch({
        phase: 'ready',
        targetKey: `${current.sessionId}:${current.path}`,
        text: restore ? draft.text : disk.text,
        savedText: disk.text,
        baseVersion: disk.version,
        eol: restore ? draft.eol : disk.eol,
        bom: restore ? draft.bom : disk.bom,
        bytes: disk.bytes,
        dirty: restore,
        // A restored draft never overwrites silently: it enters the conflict
        // path so the user reviews the difference first.
        conflict: restore,
        conflictKind: 'draft',
        externalText: restore ? disk.text : null,
        externalVersion: restore ? disk.version : null,
        replaceToken: stateRef.current.replaceToken + 1,
        message: '',
            notice: restore ? t('draft.restored') : '',
      })
      if (!restore) clearDraft(key)
      rememberFileIdentity(current, disk.text, disk.bytes)
      contentRef.current.loaded(disk.version)
    } catch (error) {
      if (ctrl.signal.aborted) return
      if (error instanceof Error && error.message === 'unsupported-encoding') {
        patch({ phase: 'unsupported', message: t('unsupported.encoding') })
      } else if (isMissingFileError(error)) {
        const key = draftKey(current)
        const draft = options?.restoreDraft === true ? readDraft(key) : undefined
        const identity = readFileIdentity(current)
        const followed = await findRenamedFile(
          runtime,
          current.sessionId,
          current.path,
          undefined,
          ctrl.signal,
          identity,
          true,
        )
        if (followed !== undefined) {
          TARGET_OVERRIDES.set(tab.id, { from: { ...current }, to: { ...followed.target } })
          targetRef.current = followed.target
          const restore = draft !== undefined
            && (draft.text !== followed.text || draft.eol !== followed.eol || draft.bom !== followed.bom)
          patch({
            phase: 'ready',
            targetKey: `${followed.target.sessionId}:${followed.target.path}`,
            text: restore ? draft.text : followed.text,
            savedText: followed.text,
            baseVersion: followed.version,
            eol: restore ? draft.eol : followed.eol,
            bom: restore ? draft.bom : followed.bom,
            bytes: followed.bytes,
            dirty: restore,
            conflict: restore,
            conflictKind: restore ? 'draft' : 'external',
            externalText: restore ? followed.text : null,
            externalVersion: restore ? followed.version : null,
            replaceToken: stateRef.current.replaceToken + 1,
            message: '',
                    notice: restore ? t('draft.restored') : t('external.renamed'),
          })
          rememberFileIdentity(followed.target, followed.text, followed.bytes)
          if (!restore) clearDraft(key)
          contentRef.current.loaded(followed.version)
        } else if (draft !== undefined) {
          patch({
            phase: 'ready',
            targetKey: `${current.sessionId}:${current.path}`,
            text: draft.text,
            savedText: '',
            baseVersion: null,
            eol: draft.eol,
            bom: draft.bom,
            bytes: 0,
            dirty: true,
            conflict: true,
            conflictKind: 'missing',
            externalText: null,
            externalVersion: null,
            replaceToken: stateRef.current.replaceToken + 1,
            message: '',
                    notice: t('draft.restored'),
          })
          contentRef.current.loaded('')
        } else {
          patch({ phase: 'error', message: t('error.readMissing') })
          contentRef.current.failed()
        }
      } else {
        patch({ phase: 'error', message: `${t('error.read')}: ${messageOf(error)}` })
        contentRef.current.failed()
      }
    }
  }, [patch, readDisk, readDiskWithRetry, runtime, t, tab.id])

  /**
   * Reconcile one external change: a metadata touch is not a conflict, and a
   * real external edit only conflicts while the buffer is dirty.
   * @returns {Promise<void>}
   */
  const reconcile = useCallback(async () => {
    const current = targetRef.current
    if (current === undefined || stateRef.current.phase !== 'ready') return
    if (stateRef.current.saving || stateRef.current.conflict) return
    try {
      const signal = readAbort.current?.signal
      const meta = await runtime.statFile(current.sessionId, current.path, signal)
      if (!mounted.current) return
      if (meta.version === stateRef.current.baseVersion) return
      const disk = await readDisk(signal)
      if (!mounted.current) return
      const snap = stateRef.current
      const key = fileKeyOf(current)
      if (disk.text === snap.text) {
        SHARED_VERSIONS.set(key, { version: disk.version, savedText: disk.text })
        patch({
          baseVersion: disk.version,
          savedText: disk.text,
          bytes: disk.bytes,
          dirty: false,
          conflict: false,
          conflictKind: 'external',
          externalText: null,
          externalVersion: null,
          notice: t('external.loaded'),
        })
        contentRef.current.loaded(disk.version)
        return
      }
      if (disk.text === snap.savedText) {
        SHARED_VERSIONS.set(key, { version: disk.version, savedText: disk.text })
        patch({
          baseVersion: disk.version,
          bytes: disk.bytes,
          notice: snap.dirty ? t('external.touched') : snap.notice,
        })
        contentRef.current.loaded(disk.version)
        return
      }
      if (!snap.dirty) {
        SHARED_VERSIONS.set(key, { version: disk.version, savedText: disk.text })
        patch({
          text: disk.text,
          savedText: disk.text,
          baseVersion: disk.version,
          eol: disk.eol,
          bom: disk.bom,
          bytes: disk.bytes,
          replaceToken: snap.replaceToken + 1,
          notice: t('external.loaded'),
        })
        contentRef.current.loaded(disk.version)
        return
      }
      writeDraft(draftKey(current), { text: snap.text, eol: snap.eol, bom: snap.bom, baseVersion: snap.baseVersion })
      patch({
        conflict: true,
        conflictKind: 'external',
        externalText: disk.text,
        externalVersion: disk.version,
        message: '',
        notice: '',
      })
      // Our conflict bar owns the choice; reporting the observed version here
      // keeps DSH's generic stale-file banner from duplicating it.
      contentRef.current.loaded(disk.version)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      const snap = stateRef.current
      if (isMissingFileError(error) && snap.phase === 'ready') {
        const followed = await followRenamed(current, snap.savedText, readAbort.current?.signal)
        if (followed !== undefined) {
          adoptRenamed(current, followed)
          return
        }
        if (snap.dirty) {
          writeDraft(draftKey(current), {
            text: snap.text,
            eol: snap.eol,
            bom: snap.bom,
            baseVersion: snap.baseVersion,
          })
        }
        patch({
          conflict: true,
          conflictKind: 'missing',
          externalText: null,
          externalVersion: null,
          message: '',
          notice: '',
        })
        return
      }
      // A transient re-read failure keeps the current content; the next change retries.
    }
  }, [adoptRenamed, followRenamed, patch, readDisk, runtime, t])

  // Built-in extended-syntax renderers are registered once for this plugin
  // generation; other plugins may replace them through `ctx.markdownExtras`.
  useEffect(() => {
    registerBuiltinExtras(extras)
  }, [extras])

  // Initial read on first mount; a remount with a live buffer revalidates instead.
  useEffect(() => {
    mounted.current = true
    const existing = BUCKETS.get(tab.id)
    const key = target === undefined ? undefined : `${target.sessionId}:${target.path}`
    if (existing !== undefined && existing.phase === 'ready' && key !== undefined && existing.targetKey === key) {
      stateRef.current = existing
      setState(existing)
      contentRef.current.loaded(existing.baseVersion)
      void reconcile()
    } else {
      void loadFromDisk({ restoreDraft: true })
    }
    return () => {
      mounted.current = false
      readAbort.current?.abort()
      clearTimeout(draftTimer.current)
    }
  }, [loadFromDisk, reconcile, tab.id, target])

  const revision = content.kind === 'renderer' ? content.revision : 0
  const revisionRef = useRef(revision)
  useEffect(() => {
    if (revision === revisionRef.current) return
    revisionRef.current = revision
    void reconcile()
  }, [reconcile, revision])

  // DSH's native preview watches file metadata independently. When its
  // observed version advances, reconcile against disk and report the adopted
  // version back, so the native "file changed / reload" banner stays hidden.
  useEffect(() => {
    if (resourceVersion === undefined) return
    const snap = stateRef.current
    if (snap.phase !== 'ready' || snap.saving || snap.conflict) return
    if (resourceVersion === snap.baseVersion) return
    void reconcile()
  }, [reconcile, resourceVersion])

  /**
   * Write the buffer through the Host route, retrying a stale version once when
   * the disk content did not actually change.
   * @param {{ force?: boolean, retries?: number }} options - overwrite switch and retry budget.
   * @returns {Promise<void>}
   */
  const saveNow = useCallback(async (options) => {
    const snap = stateRef.current
    const current = targetRef.current
    if (current === undefined || snap.phase !== 'ready' || snap.saving) return
    if (snap.conflict && options?.force !== true) return
    const force = options?.force === true
    const retries = options?.retries ?? 0
    const text = snap.text
    const diskText = encodeForDisk(text, snap.eol, snap.bom)
    const diskBytes = new TextEncoder().encode(diskText).byteLength
    const key = fileKeyOf(current)
    const shared = SHARED_VERSIONS.get(key)
    const baseVersion = shared !== undefined && shared.savedText === snap.savedText
      ? shared.version
      : snap.baseVersion
    lastAttemptAt.current = Date.now()
    patch({ saving: true, message: '' })
    try {
      const result = await serializeFileWrite(key, () => runtime.saveFile({
        sessionId: current.sessionId,
        path: current.path,
        text: diskText,
        baseVersion,
        baseHash: textFingerprint(snap.savedText),
        contentHash: textFingerprint(text),
        force,
      }))
      if (result.ok) {
        const latest = stateRef.current
        const stillDirty = latest.text !== text
        SHARED_VERSIONS.set(key, { version: result.version, savedText: text })
        patch({
          saving: false,
          baseVersion: result.version,
          savedText: text,
          dirty: stillDirty,
          conflict: false,
          conflictKind: 'external',
          externalText: null,
          externalVersion: null,
          savedAt: Date.now(),
          message: '',
          notice: '',
        })
        if (!stillDirty) clearDraft(draftKey(current))
        rememberFileIdentity(current, text, diskBytes)
        contentRef.current.loaded(result.version)
        if (stillDirty) persistDraft({ text: latest.text, eol: latest.eol, bom: latest.bom, baseVersion: result.version })
        return
      }
      if (result.status === 409 && result.code === 'stale') {
        const disk = await readDisk(readAbort.current?.signal)
        if (disk.text === text) {
          const latest = stateRef.current
          SHARED_VERSIONS.set(key, { version: disk.version, savedText: disk.text })
          patch({
            saving: false,
            baseVersion: disk.version,
            savedText: disk.text,
            dirty: latest.text !== text,
            conflict: false,
            conflictKind: 'external',
            externalText: null,
            externalVersion: null,
            savedAt: Date.now(),
            notice: t('external.loaded'),
            message: '',
          })
          contentRef.current.loaded(disk.version)
          if (latest.text === text) {
            clearDraft(draftKey(current))
          } else if (latest.text !== undefined) {
            persistDraft({ text: latest.text, eol: latest.eol, bom: latest.bom, baseVersion: disk.version })
          }
          return
        }
        if (disk.text === snap.savedText) {
          SHARED_VERSIONS.set(key, { version: disk.version, savedText: disk.text })
          patch({ baseVersion: disk.version })
          contentRef.current.loaded(disk.version)
          if (retries < MAX_STALE_RETRIES) {
            patch({ saving: false })
            await saveNow({ retries: retries + 1 })
            return
          }
        } else {
          writeDraft(draftKey(current), { text, eol: snap.eol, bom: snap.bom, baseVersion: snap.baseVersion })
          patch({
            saving: false,
            conflict: true,
            conflictKind: 'external',
            externalText: disk.text,
            externalVersion: disk.version,
            message: '',
          })
          return
        }
      }
      if (result.status === 404 && result.code === 'missing') {
        const followed = await followRenamed(current, snap.savedText, readAbort.current?.signal)
        if (followed !== undefined) {
          adoptRenamed(current, followed)
          await saveNow({ retries })
          return
        }
        writeDraft(draftKey(current), { text, eol: snap.eol, bom: snap.bom, baseVersion: snap.baseVersion })
        patch({
          saving: false,
          conflict: true,
          conflictKind: 'missing',
          externalText: null,
          externalVersion: null,
          message: '',
          notice: '',
        })
        return
      }
      patch({ saving: false, message: `${t('error.save')}: ${String(result.code ?? result.status ?? 'error')}` })
    } catch (error) {
      patch({ saving: false, message: `${t('error.save')}: ${messageOf(error)}` })
    }
  }, [adoptRenamed, followRenamed, patch, persistDraft, readDisk, runtime, t])

  // Debounced autosave, throttled for iCloud.
  useEffect(() => {
    if (state.phase !== 'ready' || !state.dirty || state.saving || state.conflict) return undefined
    const elapsed = Date.now() - lastAttemptAt.current
    const delay = Math.max(AUTOSAVE_IDLE_MS, MIN_SAVE_INTERVAL_MS - elapsed)
    const timer = setTimeout(() => { void saveNow() }, delay)
    return () => { clearTimeout(timer) }
  }, [saveNow, state.conflict, state.dirty, state.phase, state.saving, state.text])

  // Mirror unsaved text into localStorage so a reload cannot lose it.
  useEffect(() => {
    const current = targetRef.current
    if (current === undefined || state.phase !== 'ready' || !state.dirty) return
    persistDraft({ text: state.text, eol: state.eol, bom: state.bom, baseVersion: state.baseVersion })
  }, [persistDraft, state.baseVersion, state.bom, state.dirty, state.eol, state.phase, state.text])

  // Flush on page hide; drafts are the crash net, this is the happy path.
  useEffect(() => {
    const flush = () => {
      const snap = stateRef.current
      if (snap.dirty && snap.phase === 'ready' && !snap.conflict) void saveNow()
    }
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibility)
      flush()
    }
  }, [saveNow])

  const onDocChange = useCallback((text) => {
    patch({ text, dirty: text !== stateRef.current.savedText, notice: '' })
  }, [patch])

  /**
   * Upload pasted/dropped image files beside the document and insert their
   * relative Markdown links at the requested position.
   * @param {File[]} files - image files.
   * @param {EditorView} view - current editor view.
   * @param {number} at - insertion position.
   * @returns {Promise<void>} completion.
   */
  const importFiles = useCallback(async (files, view, at) => {
    const current = targetRef.current
    if (current === undefined || typeof runtime.saveAsset !== 'function') return
    const stem = assetStemForDocument(current.path)
    let sequence = await nextAssetSequence(runtime, current, stem)
    let cursor = at
    try {
      for (const file of files) {
        if (file.size > 16 * 1024 * 1024) throw new Error('file exceeds 16 MB')
        const buffer = await file.arrayBuffer()
        let result
        for (let attempt = 0; attempt < 8; attempt += 1) {
          result = await runtime.saveAsset({
            sessionId: current.sessionId,
            documentPath: current.path,
            fileName: `${stem}_${sequence}${fileExtensionOf(file)}`,
            exactName: true,
            data: bytesToBase64(new Uint8Array(buffer)),
          })
          if (result.ok || result.code !== 'exists') break
          sequence += 1
        }
        if (!result?.ok) throw new Error(result?.code ?? String(result?.status ?? 'upload failed'))
        sequence += 1
        cursor = result.image === true || isPreviewableImageFile(file)
          ? insertImageMarkdown(view, cursor, result.path, imageAltOf(file))
          : insertFileMarkdown(view, cursor, result.path, file.name)
      }
      patch({ message: '', notice: t('image.saved') })
      view.focus()
    } catch (error) {
      patch({ message: `${t('image.uploadFailed')}: ${messageOf(error)}`, notice: '' })
    }
  }, [patch, runtime, t])

  /**
   * Delete files in the document's sibling assets directory that no Markdown
   * document in the same directory references.
   * @param {{ sessionId: string, path: string }} current - document coordinates.
   * @param {string} text - current document source.
   * @returns {Promise<{ deleted: number, failed: boolean }>} cleanup outcome.
   */
  const cleanupUnusedAssets = useCallback(async (current, text) => {
    if (typeof runtime.listDirectory !== 'function' || typeof runtime.deleteAssets !== 'function') {
      return { deleted: 0, failed: false }
    }
    const parts = splitPath(current.path)
    const references = collectAssetReferences(text)
    const directories = collectAssetDirectories(text)
    try {
      const files = await runtime.listDirectory(current.sessionId, parts.dir)
      let scanned = 0
      for (const entry of Array.isArray(files?.entries) ? files.entries : []) {
        if (scanned >= 100) break
        if (entry.type !== 'file' || entry.name === parts.base || !/\.(?:md|markdown)$/iu.test(entry.name)) continue
        scanned += 1
        const sibling = await runtime.readFile(current.sessionId, joinPath(parts.dir, entry.name))
        const decoded = decodeBytes(sibling.data)
        for (const name of collectAssetReferences(decoded.text)) references.add(name)
        for (const name of collectAssetDirectories(decoded.text)) directories.add(name)
      }
      const assets = await runtime.listDirectory(current.sessionId, joinPath(parts.dir, 'assets'))
      const unused = (Array.isArray(assets?.entries) ? assets.entries : [])
        .filter((entry) => typeof entry.name === 'string' && !entry.name.startsWith('.'))
        .filter((entry) => entry.type === 'directory'
          ? !directories.has(entry.name)
          : entry.type === 'file' && !references.has(entry.name))
        .map((entry) => `assets/${entry.name}`)
      if (unused.length === 0) return { deleted: 0, failed: false }
      const result = await runtime.deleteAssets({
        sessionId: current.sessionId,
        documentPath: current.path,
        paths: unused,
      })
      return result.ok
        ? { deleted: result.deleted.length, failed: false }
        : { deleted: 0, failed: true }
    } catch {
      return { deleted: 0, failed: true }
    }
  }, [runtime])

  /**
   * Move the document's local images and files into its assets directory,
   * rename them in appearance order, and rewrite their links in one transaction.
   * @returns {Promise<void>} completion.
   */
  const organizeImages = useCallback(async () => {
    const view = cmViewRef.current
    const current = targetRef.current
    if (view === null || current === undefined || typeof runtime.moveAsset !== 'function') return
    setOrganizing(true)
    try {
      const stem = assetStemForDocument(current.path)
      const cleanup = await cleanupUnusedAssets(current, view.state.doc.toString())
      const sourceOrder = []
      const seenSources = new Set()
      const occurrences = collectDocumentFiles(view.state.doc.toString())
      for (const occurrence of occurrences) {
        const source = localFilePath(occurrence.destination)
        if (source === undefined || seenSources.has(source)) continue
        seenSources.add(source)
        sourceOrder.push(source)
      }
      const replacements = []
      const failures = []
      let outsideAsked = false
      const move = async (sourcePath, fileName, allowOutside = false) => {
        let result = await runtime.moveAsset({
          sessionId: current.sessionId,
          documentPath: current.path,
          sourcePath,
          fileName,
          exactName: true,
          ...(allowOutside ? { allowOutsideSource: true } : {}),
        })
        if (!result.ok && result.code === 'denied' && !outsideAsked
          && typeof globalThis.confirm === 'function'
          && globalThis.confirm(t('image.outsideConfirm')) === true) {
          outsideAsked = true
          result = await runtime.moveAsset({
            sessionId: current.sessionId,
            documentPath: current.path,
            sourcePath,
            fileName,
            exactName: true,
            allowOutsideSource: true,
          })
        }
        return result
      }
      // Stage every referenced source under a unique temporary name first, so
      // an existing canonical name never blocks the appearance-order rename.
      const runTag = Date.now().toString(36)
      const staged = []
      for (const [index, source] of sourceOrder.entries()) {
        let stagedResult
        for (let attempt = 0; attempt < 8; attempt += 1) {
          stagedResult = await move(source, `${stem}_tmp_${runTag}_${index + 1}${attempt === 0 ? '' : `_${attempt}`}`)
          if (stagedResult.ok || stagedResult.code !== 'exists') break
        }
        if (!stagedResult?.ok) {
          failures.push({ source, code: stagedResult?.code, message: stagedResult?.message })
          continue
        }
        staged.push({ source, index, path: stagedResult.path })
      }
      const finalPaths = new Map()
      for (const entry of staged) {
        const result = await move(entry.path, `${stem}_${entry.index + 1}`)
        if (!result.ok) {
          failures.push({ source: entry.source, code: result?.code, message: result?.message })
          finalPaths.set(entry.source, entry.path)
          continue
        }
        finalPaths.set(entry.source, result.path)
      }
      for (const occurrence of occurrences) {
        const source = localFilePath(occurrence.destination)
        const finalPath = source === undefined ? undefined : finalPaths.get(source)
        if (finalPath === undefined) continue
        if (finalPath !== occurrence.destination) {
          replacements.push({ from: occurrence.from, to: occurrence.to, insert: finalPath })
        }
      }
      if (replacements.length > 0) {
        view.dispatch({ changes: replacements.sort((left, right) => right.from - left.from) })
      }
      const cleaned = cleanup.deleted > 0 ? `；${t('image.cleaned')}${cleanup.deleted}` : ''
      if (failures.length === 0) {
        const done = replacements.length > 0 ? `${t('image.organized')}${replacements.length}` : ''
        patch({ message: '', notice: `${done}${cleaned}` || t('image.organizeNone') })
      } else {
        const details = failures.slice(0, 3)
          .map((failure) => `${failure.source}（${organizeFailureReason(t, failure)}）`)
          .join('；')
        const suffix = failures.length > 3 ? `；等 ${failures.length} 个` : ''
        patch({
          message: `${t('image.organizeFailed')}：${failures.length}`,
          notice: `${t('image.unmoved')}${details}${suffix}${cleaned}`,
        })
      }
    } catch (error) {
      patch({ message: `${t('image.organizeFailed')}: ${messageOf(error)}`, notice: '' })
    } finally {
      setOrganizing(false)
    }
  }, [cleanupUnusedAssets, patch, runtime, t])

  /** Discard local edits and adopt what is on disk. */
  const loadExternal = useCallback(async () => {
    const current = targetRef.current
    const missing = stateRef.current.conflictKind === 'missing'
    if (current !== undefined && !missing) clearDraft(draftKey(current))
    patch({ conflict: false, conflictKind: 'external', externalText: null, externalVersion: null })
    await loadFromDisk({ restoreDraft: missing })
  }, [loadFromDisk, patch])

  /**
   * Back up the external version beside the file, then overwrite it with the
   * buffer. A failed backup never overwrites.
   * @returns {Promise<void>}
   */
  const backupAndOverwrite = useCallback(async () => {
    const snap = stateRef.current
    const current = targetRef.current
    if (current === undefined || !snap.conflict) return
    let external = snap.externalText
    if (typeof external !== 'string') {
      try {
        const disk = await readDisk(readAbort.current?.signal)
        external = disk.text
      } catch (error) {
        patch({ message: `${t('conflict.backupFailed')} (${messageOf(error)})` })
        return
      }
    }
    const parts = splitPath(current.path)
    const backupName = `${parts.stem}.conflict-${timeStamp()}${parts.ext}`
    const backupPath = joinPath(parts.dir, backupName)
    const backup = await runtime.createFile({
      sessionId: current.sessionId,
      path: backupPath,
      text: encodeForDisk(external, snap.eol, snap.bom),
    })
    if (!backup.ok) {
      patch({ message: t('conflict.backupFailed') })
      return
    }
    patch({ notice: `${t('conflict.backup')}${backupName}`, conflict: false, conflictKind: 'external', externalText: null, externalVersion: null })
    await saveNow({ force: true })
  }, [patch, readDisk, runtime, saveNow, t])

  /** Save the buffer as a sibling copy; the original conflict stays unresolved. */
  const saveCopy = useCallback(async () => {
    const snap = stateRef.current
    const current = targetRef.current
    if (current === undefined) return
    const parts = splitPath(current.path)
    const copyName = `${parts.stem}.copy-${timeStamp()}${parts.ext}`
    const copyPath = joinPath(parts.dir, copyName)
    const result = await runtime.createFile({
      sessionId: current.sessionId,
      path: copyPath,
      text: encodeForDisk(snap.text, snap.eol, snap.bom),
    })
    if (result.ok && snap.conflictKind === 'missing') {
      const copyTarget = { sessionId: current.sessionId, path: copyPath }
      targetRef.current = copyTarget
      clearDraft(draftKey(current))
      patch({
        targetKey: `${copyTarget.sessionId}:${copyTarget.path}`,
        baseVersion: result.version,
        savedText: snap.text,
        dirty: false,
        conflict: false,
        conflictKind: 'external',
        externalText: null,
        externalVersion: null,
        savedAt: Date.now(),
            message: '',
        notice: `${t('copy.saved')}${copyName}`,
      })
      rememberFileIdentity(copyTarget, snap.text, new TextEncoder().encode(encodeForDisk(snap.text, snap.eol, snap.bom)).byteLength)
      contentRef.current.loaded(result.version)
      return
    }
    patch({
      message: result.ok ? '' : `${t('error.save')}: ${String(result.code ?? result.status ?? 'error')}`,
      notice: result.ok ? `${t('copy.saved')}${copyName}` : snap.notice,
    })
  }, [patch, runtime, t])

  const openUrl = useCallback((href) => {
    if (/^https?:/iu.test(href)) {
      window.open(href, '_blank', 'noopener,noreferrer')
      return
    }
    if (href.startsWith('dsh-resource://')) {
      try {
        tab.actions?.openResource?.(href)
        return
      } catch {
        // Fall through to the plain URL.
      }
    }
    if (href.startsWith('#')) return
    if (/^[a-z][a-z\d+.-]*:/iu.test(href)) window.open(href, '_blank', 'noopener,noreferrer')
  }, [tab])

  /**
   * Insert selected editor text into the Session composer as a native quote.
   * @param {string} text - selected editor text.
   * @returns {void}
   */
  const quoteToChat = useCallback((text) => {
    const current = targetRef.current
    if (current === undefined || typeof runtime.insertQuote !== 'function') return
    if (!runtime.insertQuote(current.sessionId, text)) {
      patch({ message: t('quote.failed'), notice: '' })
    }
  }, [patch, runtime, t])

  /**
   * Open one local attachment through the Host's native desktop opener, with
   * the browser file route as a fallback.
   * @param {string} href - resolved api/file URL.
   * @param {string} destination - authored Markdown destination.
   * @returns {Promise<void>} completion.
   */
  const openFileLink = useCallback(async (href, destination) => {
    const current = targetRef.current
    if (current !== undefined && typeof runtime.openFilePath === 'function') {
      try {
        const result = await runtime.openFilePath({
          sessionId: current.sessionId,
          documentPath: current.path,
          sourcePath: destination,
        })
        if (result.ok) return
      } catch {
        // Fall back to the browser file route.
      }
    }
    if (typeof href === 'string' && href.length > 0) {
      window.open(href, '_blank', 'noopener,noreferrer')
    }
  }, [runtime])

  const status = useMemo(() => {
    if (state.saving) return { text: t('status.saving'), tone: 'idle' }
    if (state.conflict) {
      const text = state.conflictKind === 'draft'
        ? t('conflict.draft')
        : state.conflictKind === 'missing'
          ? t('conflict.missing')
          : t('status.conflict')
      return { text, tone: 'warn' }
    }
    if (state.message.length > 0) return { text: state.message, tone: 'error' }
    if (state.dirty) return { text: t('status.unsaved'), tone: 'warn' }
    if (state.savedAt > 0) return { text: `${t('status.saved')} ${new Date(state.savedAt).toLocaleTimeString()}`, tone: 'idle' }
    if (state.phase === 'reading') return { text: t('status.reading'), tone: 'idle' }
    return { text: t('status.ready'), tone: 'idle' }
  }, [state, t])

  // Publish the native-header controls for this tab. The header lives in a
  // different React root and subscribes through this bridge.
  useEffect(() => {
    if (state.phase !== 'ready') return undefined
    headerBridge.setSnapshot({
      countText: `${state.text.length} ${t('conflict.chars')}`,
      organizeText: organizing ? t('image.organizing') : t('image.organize'),
      statusText: state.notice.length > 0 && !state.conflict ? state.notice : status.text,
      statusTone: state.notice.length > 0 && !state.conflict ? 'idle' : status.tone,
      dirty: state.dirty,
      saving: state.saving,
      conflict: state.conflict,
      organizing,
      onOrganize: () => { void organizeImages() },
      onSave: () => { void saveNow() },
    })
    return undefined
  }, [headerBridge, organizing, organizeImages, saveNow, state.conflict, state.dirty, state.notice, state.phase, state.saving, state.text, status, t])

  useEffect(() => () => { headerBridge.setSnapshot(null) }, [headerBridge])

  externalTextRef.current = typeof state.externalText === 'string' ? state.externalText : ''

  if (state.phase === 'unsupported' || state.phase === 'error') {
    return h('div', { className: 'mde-root', 'data-markdown-editor': 'blocked' },
      h('style', null, CSS_TEXT),
      h('div', { className: 'mde-center', role: 'alert' }, state.message),
      h('div', { className: 'mde-center' },
        h('button', { className: 'mde-btn', type: 'button', onClick: () => { void loadFromDisk({ restoreDraft: true }) } }, t('action.retry'))))
  }

  const externalBytes = typeof state.externalText === 'string' ? state.externalText.length : 0

  return h('div', { className: 'mde-root', 'data-markdown-editor': 'p1', 'data-has-doc-title': docTitle.length > 0 ? 'true' : undefined },
    h('style', null, CSS_TEXT),
    docTitle.length > 0
      ? h('div', { className: 'mde-doc-titlebar' },
        h('div', { className: 'mde-doc-title', role: 'heading', 'aria-level': 1 }, docTitle))
      : null,
    state.conflict
      ? h('div', { className: 'mde-conflict', role: 'alert' },
        h('span', null, `${state.conflictKind === 'draft'
          ? t('conflict.draft')
          : state.conflictKind === 'missing'
            ? t('conflict.missing')
            : t('status.conflict')}${externalBytes > 0 ? ` · ${externalBytes} ${t('conflict.chars')}` : ''}`),
        h('button', {
          className: 'mde-btn',
          type: 'button',
          onClick: () => { void loadExternal() },
        }, state.conflictKind === 'missing' ? t('action.retry') : t('action.reload')),
        state.conflictKind === 'missing'
          ? null
          : h('button', { className: 'mde-btn', type: 'button', onClick: () => { void backupAndOverwrite() } }, t('action.overwrite')),
        h('button', { className: 'mde-btn', type: 'button', onClick: () => { void saveCopy() } }, t('action.copy')))
      : null,
    state.phase === 'reading' || state.phase === 'idle'
      ? h('div', { className: 'mde-center', role: 'status' }, t('status.reading'))
      : h(EditorSurface, {
        initialText: state.text,
        wrap: wrap !== false,
        replaceToken: state.replaceToken,
        externalTextRef,
        onChange: onDocChange,
        onSave: saveNow,
        absolutePath,
        openUrl,
        extras,
        loadChunk,
        menuBridge,
        documentKey: tab.id,
        onImportFiles: importFiles,
        onFileOpen: openFileLink,
        onQuote: quoteToChat,
        onViewReady: (view) => { cmViewRef.current = view; onEditorView?.(view) },
      }))
}

/** Exposed for the offline smoke test; not part of the plugin contract. */
export const __internals = {
  decodeBytes,
  encodeForDisk,
  imageUrl,
  parseSessionAddress,
  findRenamedFile,
  isMissingFileError,
  EditorBody,
  applyFormat,
  toggleHeading,
  toggleUnderline,
  toggleHighlight,
  toggleList,
  indentListSelection,
  insertFootnote,
  toggleQuote,
  registerBuiltinExtras,
  parseTable,
  serializeTable,
  tableRowCells,
  renderInline,
  renderTable,
  decodeCellValue,
  commitImageLink,
  commitFileLink,
  removeMarkdownLink,
  SelectionToolbar,
  OutlineRail,
  collectHeadings,
  ImageLightbox,
  FileLinkEditor,
  ensureHeaderBridge,
  documentTitleFor,
  FootnoteTooltip,
  FootnoteEditor,
  commitFootnote,
  footnoteDisplayLabel,
  collectFootnotes,
  planFootnoteCascade,
  deleteFootnote,
  anchoredZoomOffset,
  commitTableCell,
  insertTableRow,
  deleteTableRow,
  moveTableRow,
  moveTableColumn,
  finalIndexAfterMove,
  insertTableColumn,
  deleteTableColumn,
  cycleTableAlign,
  pasteTableMatrix,
  setTableAlign,
  clearTableRow,
  stripInlineMarkdown,
  runTableMenuAction,
  toggleBlockSource,
  pairTransaction,
  pairBackspaceTransaction,
  toggleWrappedText,
  enclosingPair,
  activeInlineActions,
  activeCellActions,
  blockStateAt,
  formatBreakTransaction,
  headingInputTransaction,
  TableCellEditorOverlay,
  wrappedBreakAt,
  renderFrontmatter,
  detectTheme,
  createLivePreview,
  buildDecorations,
  scanDocument,
  frontmatterRange,
  EditorState,
  EditorView,
  markdown,
  markdownLanguage,
  GFM,
  CODE_LANGUAGES,
  CODE_HIGHLIGHT,
  syntaxHighlighting,
  StreamLanguage,
  python,
}
