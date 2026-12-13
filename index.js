/**
 * Host half of the markdown editor bundle.
 *
 * The browser half is the editor; the one thing it cannot do itself is write a
 * workspace file (the installed Harness exposes no Client-callable write RPC).
 * This half registers one exact route inside Connection's `/api` authentication
 * fence, so only an owner peer reaches it, and performs a single bounded,
 * version-guarded, atomically published write through the composed filesystem.
 *
 * Route: POST /api/markdown-editor.save
 *   body: { sessionId, path, text, baseVersion, baseHash?, contentHash? }
 *   200:  { operation, version }
 *   409:  { code: 'stale' }            the file changed since baseVersion
 *   403:  { code: 'denied' }           sandbox policy or path outside the workspace
 *   404:  { code: 'missing' }          session or file not found
 *   413:  { code: 'too-large' }        body above MAX_TEXT_BYTES
 *   400/500 on malformed input or an unexpected failure.
 *
 * Route: POST /api/markdown-editor.asset
 *   body: { sessionId, documentPath, fileName, data (base64) } for a new image,
 *         or { sessionId, documentPath, fileName, sourcePath, exactName,
 *         allowOutsideSource? } to move any file beside the document.
 *   200:  { ok: true, path: 'assets/<name>', name, bytes?, moved }
 *   403:  { code: 'denied' }           document/assets outside the workspace
 *   404:  { code: 'missing' }          session not found
 *   413:  { code: 'too-large' }        above MAX_ASSET_BYTES or body cap
 *   415:  { code: 'unsupported' }      bytes are not a supported image
 *
 * Route: POST /api/markdown-editor.open
 *   body: { sessionId, documentPath, sourcePath }
 *   200:  { ok: true }                 handed to the Host desktop's default app
 *   503:  { code: 'unavailable' }      deployment cannot open native paths
 *
 * Route: POST /api/markdown-editor.delete
 *   body: { sessionId, documentPath, paths[] }
 *   200:  { ok: true, deleted: string[] }
 *   Only files under the document's sibling assets/ directory are accepted.
 */

import { createHash } from 'node:crypto'
import { dirname, extname, join } from 'node:path'
import { rm } from 'node:fs/promises'

/** Host capabilities this route needs. */
export const inject = ['connection', 'fs', 'sandboxPolicy', 'sessions']

/** Authenticated exact route for one editor save. */
const SAVE_PATH = '/api/markdown-editor.save'
/** Authenticated exact route for one image asset beside a document. */
const ASSET_PATH = '/api/markdown-editor.asset'
/** Authenticated exact route for opening one local attachment on the Host desktop. */
const OPEN_PATH = '/api/markdown-editor.open'
/** Authenticated exact route for deleting unreferenced files under assets/. */
const DELETE_PATH = '/api/markdown-editor.delete'

/** Largest UTF-8 document this route will publish. */
const MAX_TEXT_BYTES = 4 * 1024 * 1024
/** Largest decoded image this route will write beside a document. */
const MAX_ASSET_BYTES = 16 * 1024 * 1024
/** Largest existing workspace file this route will copy into assets/. */
const MAX_SOURCE_BYTES = 128 * 1024 * 1024
/** File extensions accepted for non-image pasted/dropped attachments. */
const ATTACHMENT_EXTENSIONS = new Set([
  'zip', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'json',
  'md', 'markdown', 'rtf', 'odt', 'ods', 'odp', 'tar', 'gz', 'tgz', '7z', 'rar',
  'mp3', 'wav', 'm4a', 'mp4', 'mov', 'webm', 'ogg', 'svg', 'eps', 'ai', 'psd', 'fig', 'sketch', 'bin',
])
/** Image extensions that insert as Markdown images even when magic sniffing is inconclusive. */
const PREVIEWABLE_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico'])

/**
 * Register the save route for the plugin's lifetime.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @returns {void}
 */
export function apply(ctx) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: SAVE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => save(ctx, request),
  }), 'markdown-editor: save route')
  ctx.effect(() => ctx.connection.fetch.register({
    path: ASSET_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => saveAsset(ctx, request),
  }), 'markdown-editor: asset route')
  ctx.effect(() => ctx.connection.fetch.register({
    path: OPEN_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => openLinkedFile(ctx, request),
  }), 'markdown-editor: open route')
  ctx.effect(() => ctx.connection.fetch.register({
    path: DELETE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => deleteAssets(ctx, request),
  }), 'markdown-editor: delete assets route')
}

/**
 * Build one JSON response with no-store caching.
 * @param {number} status - HTTP status.
 * @param {Record<string, unknown>} body - response payload.
 * @returns {Response} the response.
 */
function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

/**
 * Translate one filesystem failure into the stable editor vocabulary.
 * @param {unknown} error - the caught value.
 * @returns {{ status: number, code: string, message: string }} the client-facing failure.
 */
/**
 * A compact content fingerprint shared with the editor, used to distinguish a
 * metadata-only version change from a real external edit.
 * @param {string} text - normalized document text.
 * @returns {string} FNV-1a hash plus the character length.
 */
function contentFingerprint(text) {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `${(hash >>> 0).toString(36)}:${text.length}`
}

/**
 * Normalize disk text for content comparisons.
 * @param {string} text - raw UTF-8 text.
 * @returns {string} text without BOM and with LF line endings.
 */
function normalizedContent(text) {
  return text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
}

function failureOf(error) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  const message = error instanceof Error ? error.message : String(error)
  switch (code) {
    case 'FS_STALE_VERSION':
      return { status: 409, code: 'stale', message }
    case 'FS_ALREADY_EXISTS':
    case 'FS_NOT_OBSERVED':
      return { status: 409, code: 'exists', message }
    case 'FS_PERMISSION_DENIED':
    case 'FS_SANDBOX_DENIED':
      return { status: 403, code: 'denied', message }
    case 'FS_NOT_FOUND':
    case 'FS_NOT_DIRECTORY':
    case 'FS_NOT_REGULAR_FILE':
      return { status: 404, code: 'missing', message }
    case 'FS_TOO_LARGE':
      return { status: 413, code: 'too-large', message }
    case 'FS_ABORTED':
      return { status: 499, code: 'aborted', message }
    default:
      return { status: 500, code: 'internal', message }
  }
}

/**
 * Save one UTF-8 document inside the addressing Session's workspace.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Request} request - authenticated exact-route request.
 * @returns {Promise<Response>} the save outcome.
 */
async function save(ctx, request) {
  let body
  try {
    body = await request.json()
  } catch {
    return json(400, { code: 'bad-request', message: 'expected a JSON body' })
  }
  if (typeof body !== 'object' || body === null) {
    return json(400, { code: 'bad-request', message: 'expected a JSON object' })
  }
  const { sessionId, path, text, baseVersion, force, baseHash, contentHash } = body
  if (typeof sessionId !== 'string' || sessionId.length === 0
    || typeof path !== 'string' || path.length === 0
    || typeof text !== 'string') {
    return json(400, { code: 'bad-request', message: 'sessionId, path, and text are required' })
  }
  if (force !== undefined && typeof force !== 'boolean') {
    return json(400, { code: 'bad-request', message: 'force must be a boolean' })
  }
  if (baseVersion !== null && baseVersion !== undefined && typeof baseVersion !== 'string') {
    return json(400, { code: 'bad-request', message: 'baseVersion must be a string or null' })
  }
  if (baseHash !== undefined && typeof baseHash !== 'string') {
    return json(400, { code: 'bad-request', message: 'baseHash must be a string' })
  }
  if (contentHash !== undefined && typeof contentHash !== 'string') {
    return json(400, { code: 'bad-request', message: 'contentHash must be a string' })
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    return json(413, { code: 'too-large', message: `document exceeds ${MAX_TEXT_BYTES} bytes` })
  }

  const session = ctx.sessions.get(sessionId)
  if (session === undefined) {
    return json(404, { code: 'missing', message: 'session not found' })
  }
  const signal = request.signal
  const cwd = session.header.cwd ?? ctx.sandboxPolicy.workspaceRoot

  try {
    const root = await ctx.fs.resolve(cwd, { signal })
    const target = await ctx.fs.resolve(path, { cwd, signal })
    // The editor writes workspace files only: a UI save must never become an
    // arbitrary-path write primitive.
    if (target.targetKey !== root.targetKey && !ctx.fs.contains(root, target)) {
      return json(403, { code: 'denied', message: 'path is outside the workspace root' })
    }
    const sandboxPolicy = ctx.sandboxPolicy.resolve({ session })
    // `force` is the user's explicit "keep mine and overwrite" after a conflict;
    // everything else is guarded by the version the editor loaded.
    const intent = force === true
      ? undefined
      : baseVersion === undefined || baseVersion === null
        ? { kind: 'createIfAbsent' }
        : { kind: 'replaceIfVersion', version: baseVersion }
    let outcome
    try {
      outcome = await ctx.fs.writeText(target, text, intent, signal, sandboxPolicy)
    } catch (error) {
      if (!force && typeof baseHash === 'string' && typeof contentHash === 'string'
        && typeof error === 'object' && error !== null && error.code === 'FS_STALE_VERSION') {
        const currentText = normalizedContent(await ctx.fs.readText(target, signal))
        const currentVersion = (await ctx.fs.stat(target, signal))?.version
        const currentHash = contentFingerprint(currentText)
        if (currentVersion !== undefined && currentHash === contentHash) {
          return json(200, { operation: 'unchanged', version: currentVersion })
        }
        if (currentVersion !== undefined && currentHash === baseHash) {
          outcome = await ctx.fs.writeText(
            target,
            text,
            { kind: 'replaceIfVersion', version: currentVersion },
            signal,
            sandboxPolicy,
          )
        } else {
          throw error
        }
      } else {
        throw error
      }
    }
    return json(200, { operation: outcome.operation, version: outcome.version })
  } catch (error) {
    const failure = failureOf(error)
    return json(failure.status, { code: failure.code, message: failure.message })
  }
}

/**
 * Detect one supported image from its magic bytes. The declared filename and
 * media type are display hints only; the bytes decide the extension.
 * @param {Uint8Array} bytes - decoded upload.
 * @returns {string | undefined} `png`, `jpg`, `gif`, `webp` or `avif`.
 */
function imageExtension(bytes) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length >= 6) {
    const head = Buffer.from(bytes.subarray(0, 6)).toString('ascii')
    if (head === 'GIF87a' || head === 'GIF89a') return 'gif'
  }
  if (bytes.length >= 12
    && Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF'
    && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP') return 'webp'
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(4, 8)).toString('ascii') === 'ftyp') {
    const brand = Buffer.from(bytes.subarray(8, 12)).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return 'avif'
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp'
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return 'ico'
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 4096))).toString('utf8').trimStart()
  if (/<svg(?:\s|:)/iu.test(head)) return 'svg'
  return undefined
}

/**
 * Sanitize an uploaded image's base name for a sibling `assets/` file.
 * @param {unknown} value - original file name.
 * @returns {string} a safe stem without extension or path separators.
 */
function assetStem(value) {
  const name = typeof value === 'string' ? value : ''
  const base = name.replace(/\\/gu, '/').split('/').pop() ?? ''
  const stem = base.replace(/\.[^.]*$/u, '')
  const cleaned = stem.normalize('NFC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 60)
  return cleaned.length > 0 ? cleaned : 'image'
}

/**
 * Write one pasted/dropped image into the document's sibling `assets/`
 * directory. The returned path is relative to the document.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Request} request - authenticated exact-route request.
 * @returns {Promise<Response>} the asset write outcome.
 */
async function saveAsset(ctx, request) {
  let body
  try {
    body = await request.json()
  } catch {
    return json(400, { code: 'bad-request', message: 'expected a JSON body' })
  }
  if (typeof body !== 'object' || body === null) {
    return json(400, { code: 'bad-request', message: 'expected a JSON object' })
  }
  const { sessionId, documentPath, fileName, data, exactName, sourcePath, allowOutsideSource } = body
  const hasSource = typeof sourcePath === 'string' && sourcePath.length > 0
  if (typeof sessionId !== 'string' || sessionId.length === 0
    || typeof documentPath !== 'string' || documentPath.length === 0) {
    return json(400, { code: 'bad-request', message: 'sessionId and documentPath are required' })
  }
  if (hasSource ? typeof data === 'string' : (typeof data !== 'string' || data.length === 0)) {
    return json(400, { code: 'bad-request', message: 'provide either data or sourcePath' })
  }
  if (hasSource && typeof data === 'string') {
    return json(400, { code: 'bad-request', message: 'provide either data or sourcePath, not both' })
  }
  if (!hasSource && data.length > MAX_ASSET_BYTES * 2) {
    return json(413, { code: 'too-large', message: `asset exceeds ${MAX_ASSET_BYTES} bytes` })
  }
  if (exactName !== undefined && typeof exactName !== 'boolean') {
    return json(400, { code: 'bad-request', message: 'exactName must be a boolean' })
  }
  if (allowOutsideSource !== undefined && typeof allowOutsideSource !== 'boolean') {
    return json(400, { code: 'bad-request', message: 'allowOutsideSource must be a boolean' })
  }

  const session = ctx.sessions.get(sessionId)
  if (session === undefined) {
    return json(404, { code: 'missing', message: 'session not found' })
  }
  const signal = request.signal
  const cwd = session.header.cwd ?? ctx.sandboxPolicy.workspaceRoot
  try {
    const root = await ctx.fs.resolve(cwd, { signal })
    const documentTarget = await ctx.fs.resolve(documentPath, { cwd, signal })
    if (documentTarget.targetKey !== root.targetKey && !ctx.fs.contains(root, documentTarget)) {
      return json(403, { code: 'denied', message: 'document is outside the workspace root' })
    }
    const documentDirectory = dirname(ctx.fs.processPath(documentTarget))
    const stem = assetStem(fileName)
    const sandboxPolicy = ctx.sandboxPolicy.resolve({ session })
    if (hasSource) {
      if (exactName !== true) {
        return json(400, { code: 'bad-request', message: 'source moves require exactName' })
      }
      const sourceTarget = await ctx.fs.resolve(sourcePath, { cwd: documentDirectory, signal })
      if (allowOutsideSource !== true
        && sourceTarget.targetKey !== root.targetKey
        && !ctx.fs.contains(root, sourceTarget)) {
        return json(403, { code: 'denied', message: 'source file is outside the workspace root' })
      }
      const extension = extname(ctx.fs.processPath(sourceTarget)).toLowerCase().replace(/[^.a-z0-9]/gu, '').slice(0, 16)
      const name = `${stem}${extension}`
      const relativePath = `assets/${name}`
      const assetTarget = await ctx.fs.resolve(join(documentDirectory, 'assets', name), { signal })
      if (assetTarget.targetKey !== root.targetKey && !ctx.fs.contains(root, assetTarget)) {
        return json(403, { code: 'denied', message: 'asset is outside the workspace root' })
      }
      if (assetTarget.targetKey === sourceTarget.targetKey) {
        return json(200, { ok: true, path: relativePath, name, moved: false })
      }
      // `ctx.fs.moveFile` is text-oriented and rejects binary files. Read the
      // bytes, publish them under assets/, then remove the source only after the
      // destination is committed.
      const bytes = Buffer.from(await ctx.fs.readBytes(sourceTarget, signal, MAX_SOURCE_BYTES))
      try {
        await ctx.fs.writeBytes(assetTarget, bytes, { kind: 'createIfAbsent' }, signal, sandboxPolicy)
      } catch (error) {
        const collision = typeof error === 'object' && error !== null
          && (error.code === 'FS_ALREADY_EXISTS' || error.code === 'FS_NOT_OBSERVED')
        if (collision) return json(409, { code: 'exists', message: 'asset name already exists' })
        throw error
      }
      let moved = false
      try {
        await ctx.fs.deleteFile(sourceTarget, undefined, signal, allowOutsideSource === true ? undefined : sandboxPolicy)
        moved = true
      } catch {
        // The asset is already published; keeping the source is safer than
        // failing the link rewrite.
      }
      return json(200, { ok: true, path: relativePath, name, moved })
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(data)) {
      return json(400, { code: 'bad-request', message: 'data must be base64' })
    }
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length === 0) {
      return json(400, { code: 'bad-request', message: 'image is empty' })
    }
    if (bytes.length > MAX_ASSET_BYTES) {
      return json(413, { code: 'too-large', message: `asset exceeds ${MAX_ASSET_BYTES} bytes` })
    }
    const sniffedImage = imageExtension(bytes)
    const originalExtension = extname(String(fileName ?? '')).toLowerCase().replace(/[^.a-z0-9]/gu, '').slice(0, 16)
    const extensionKey = originalExtension.replace(/^\./u, '')
    const imageExtensionValue = sniffedImage
      ?? (PREVIEWABLE_IMAGE_EXTENSIONS.has(extensionKey) ? extensionKey : undefined)
    if (imageExtensionValue === undefined && !ATTACHMENT_EXTENSIONS.has(extensionKey)) {
      return json(415, { code: 'unsupported', message: 'unsupported attachment type' })
    }
    const extension = imageExtensionValue === undefined ? originalExtension : `.${imageExtensionValue}`
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 10)
    const name = exactName === true ? `${stem}${extension}` : `${stem}-${digest}${extension}`
    const relativePath = `assets/${name}`
    const assetTarget = await ctx.fs.resolve(join(documentDirectory, 'assets', name), { signal })
    if (assetTarget.targetKey !== root.targetKey && !ctx.fs.contains(root, assetTarget)) {
      return json(403, { code: 'denied', message: 'asset is outside the workspace root' })
    }
    try {
      await ctx.fs.writeBytes(assetTarget, bytes, { kind: 'createIfAbsent' }, signal, sandboxPolicy)
    } catch (error) {
      const collision = typeof error === 'object' && error !== null
        && (error.code === 'FS_ALREADY_EXISTS' || error.code === 'FS_NOT_OBSERVED')
      if (exactName === true && collision) {
        return json(409, { code: 'exists', message: 'asset name already exists' })
      }
      if (!collision) throw error
    }
    return json(200, {
      ok: true,
      path: relativePath,
      name,
      bytes: bytes.length,
      moved: false,
      image: imageExtensionValue !== undefined,
    })
  } catch (error) {
    const failure = failureOf(error)
    return json(failure.status, { code: failure.code, message: failure.message })
  }
}

/**
 * Open one local attachment through the Host desktop's verified native-open
 * service. The browser gets an acknowledgement only after the native handoff.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Request} request - authenticated exact-route request.
 * @returns {Promise<Response>} the open outcome.
 */
async function openLinkedFile(ctx, request) {
  let body
  try {
    body = await request.json()
  } catch {
    return json(400, { code: 'bad-request', message: 'expected a JSON body' })
  }
  if (typeof body !== 'object' || body === null) {
    return json(400, { code: 'bad-request', message: 'expected a JSON object' })
  }
  const { sessionId, documentPath, sourcePath } = body
  if (typeof sessionId !== 'string' || sessionId.length === 0
    || typeof documentPath !== 'string' || documentPath.length === 0
    || typeof sourcePath !== 'string' || sourcePath.length === 0) {
    return json(400, { code: 'bad-request', message: 'sessionId, documentPath, and sourcePath are required' })
  }
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) {
    return json(404, { code: 'missing', message: 'session not found' })
  }
  const signal = request.signal
  const cwd = session.header.cwd ?? ctx.sandboxPolicy.workspaceRoot
  try {
    const root = await ctx.fs.resolve(cwd, { signal })
    const documentTarget = await ctx.fs.resolve(documentPath, { cwd, signal })
    if (documentTarget.targetKey !== root.targetKey && !ctx.fs.contains(root, documentTarget)) {
      return json(403, { code: 'denied', message: 'document is outside the workspace root' })
    }
    const sourceTarget = await ctx.fs.resolve(sourcePath, {
      cwd: dirname(ctx.fs.processPath(documentTarget)),
      signal,
    })
    if (sourceTarget.targetKey !== root.targetKey && !ctx.fs.contains(root, sourceTarget)) {
      return json(403, { code: 'denied', message: 'file is outside the workspace root' })
    }
    const desktop = ctx.get('desktopFiles')
    if (desktop === undefined || typeof desktop.open !== 'function' || desktop.canOpen?.() !== true) {
      return json(503, { code: 'unavailable', message: 'native file opening is unavailable' })
    }
    await desktop.open({ path: ctx.fs.processPath(sourceTarget), action: 'open' }, signal)
    return json(200, { ok: true })
  } catch (error) {
    const failure = failureOf(error)
    return json(failure.status, { code: failure.code, message: failure.message })
  }
}

/**
 * Delete explicitly listed files from one document's sibling assets directory.
 * The caller sends only files its organizer found unreferenced; this route
 * still confines every deletion to `<document dir>/assets/`.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Request} request - authenticated exact-route request.
 * @returns {Promise<Response>} the deletion outcome.
 */
async function deleteAssets(ctx, request) {
  let body
  try {
    body = await request.json()
  } catch {
    return json(400, { code: 'bad-request', message: 'expected a JSON body' })
  }
  if (typeof body !== 'object' || body === null) {
    return json(400, { code: 'bad-request', message: 'expected a JSON object' })
  }
  const { sessionId, documentPath, paths } = body
  if (typeof sessionId !== 'string' || sessionId.length === 0
    || typeof documentPath !== 'string' || documentPath.length === 0
    || !Array.isArray(paths) || paths.length === 0 || paths.length > 1000
    || paths.some((path) => typeof path !== 'string' || path.length === 0)) {
    return json(400, { code: 'bad-request', message: 'sessionId, documentPath, and a paths array are required' })
  }
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) {
    return json(404, { code: 'missing', message: 'session not found' })
  }
  const signal = request.signal
  const cwd = session.header.cwd ?? ctx.sandboxPolicy.workspaceRoot
  try {
    const root = await ctx.fs.resolve(cwd, { signal })
    const documentTarget = await ctx.fs.resolve(documentPath, { cwd, signal })
    if (documentTarget.targetKey !== root.targetKey && !ctx.fs.contains(root, documentTarget)) {
      return json(403, { code: 'denied', message: 'document is outside the workspace root' })
    }
    const documentDirectory = dirname(ctx.fs.processPath(documentTarget))
    const assetsTarget = await ctx.fs.resolve(join(documentDirectory, 'assets'), { signal })
    const sandboxPolicy = ctx.sandboxPolicy.resolve({ session })
    const deleted = []
    for (const path of paths) {
      const target = await ctx.fs.resolve(path, { cwd: documentDirectory, signal })
      if (target.targetKey !== assetsTarget.targetKey && !ctx.fs.contains(assetsTarget, target)) {
        return json(403, { code: 'denied', message: 'only files under assets/ may be deleted' })
      }
      const info = await ctx.fs.stat(target, signal)
      if (info === undefined) return json(404, { code: 'missing', message: 'asset not found' })
      if (target.targetKey === assetsTarget.targetKey) {
        return json(403, { code: 'denied', message: 'the assets directory itself cannot be deleted' })
      }
      if (info.type === 'directory') {
        // The composed fs API exposes no directory removal; paths are verified
        // inside assets/ above, so remove this verified directory recursively.
        await rm(ctx.fs.processPath(target), { recursive: true, force: true })
      } else {
        await ctx.fs.deleteFile(target, undefined, signal, sandboxPolicy)
      }
      deleted.push(path)
    }
    return json(200, { ok: true, deleted })
  } catch (error) {
    const failure = failureOf(error)
    return json(failure.status, { code: failure.code, message: failure.message })
  }
}
