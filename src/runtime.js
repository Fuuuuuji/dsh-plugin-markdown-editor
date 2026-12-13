/**
 * Client runtime face used by the editor body: exact reads, metadata, and the
 * authenticated Host write route. The Host half is `index.js`.
 *
 * Remote methods resolve to `{ ok, value } | { ok: false, error }`; they do not
 * throw on declared business failures, so every call is unwrapped here.
 */

/** Authenticated Host write route, document-relative so a mount prefix survives. */
export const SAVE_ROUTE = 'api/markdown-editor.save'
/** Authenticated Host route for a pasted/dropped image beside the document. */
export const ASSET_ROUTE = 'api/markdown-editor.asset'
/** Authenticated Host route for native opening of a local attachment. */
export const OPEN_ROUTE = 'api/markdown-editor.open'
/** Authenticated Host route for deleting unreferenced assets. */
export const DELETE_ROUTE = 'api/markdown-editor.delete'

/**
 * Unwrap one Client Remote result into its value or a thrown failure.
 * @param {unknown} result - `{ ok, value }` or `{ ok: false, error }`.
 * @returns {any} the business value.
 */
export function unwrapRemote(result) {
  if (result !== null && typeof result === 'object' && typeof result.ok === 'boolean') {
    if (result.ok === false) {
      const failure = result.error
      const error = new Error(typeof failure?.message === 'string' ? failure.message : 'remote call failed')
      error.remoteFailure = failure
      throw error
    }
    return result.value
  }
  return result
}

/**
 * POST the save route.
 * @param {object} body - request body.
 * @returns {Promise<{ ok: true, version: string } | { ok: false, status: number, code?: string }>} the outcome.
 */
async function postSave(body) {
  try {
    const response = await fetch(SAVE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const result = await response.json().catch(() => ({}))
    if (response.ok) return { ok: true, version: typeof result.version === 'string' ? result.version : '' }
    return {
      ok: false,
      status: response.status,
      code: typeof result.code === 'string' ? result.code : undefined,
      message: typeof result.message === 'string' ? result.message : undefined,
    }
  } catch {
    return { ok: false, status: 0, code: 'offline' }
  }
}

/**
 * POST one image asset.
 * @param {object} body - request body.
 * @returns {Promise<{ ok: true, path: string, name: string, bytes: number } | { ok: false, status: number, code?: string }>} the outcome.
 */
async function postAsset(body) {
  try {
    const response = await fetch(ASSET_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const result = await response.json().catch(() => ({}))
    if (response.ok && result.ok === true && typeof result.path === 'string') {
      return { ok: true, path: result.path, name: String(result.name ?? ''), bytes: Number(result.bytes ?? 0) }
    }
    return {
      ok: false,
      status: response.status,
      code: typeof result.code === 'string' ? result.code : undefined,
      message: typeof result.message === 'string' ? result.message : undefined,
    }
  } catch {
    return { ok: false, status: 0, code: 'offline' }
  }
}

/**
 * Ask the Host to open one local attachment through its native desktop opener.
 * @param {object} body - request body.
 * @returns {Promise<{ ok: true } | { ok: false, status: number, code?: string, message?: string }>} the outcome.
 */
async function postOpen(body) {
  try {
    const response = await fetch(OPEN_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const result = await response.json().catch(() => ({}))
    if (response.ok && result.ok === true) return { ok: true }
    return {
      ok: false,
      status: response.status,
      code: typeof result.code === 'string' ? result.code : undefined,
      message: typeof result.message === 'string' ? result.message : undefined,
    }
  } catch {
    return { ok: false, status: 0, code: 'offline' }
  }
}

/**
 * Delete unreferenced files under one document's assets directory.
 * @param {object} body - request body.
 * @returns {Promise<{ ok: true, deleted: string[] } | { ok: false, status: number, code?: string, message?: string }>} the outcome.
 */
async function postDelete(body) {
  try {
    const response = await fetch(DELETE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const result = await response.json().catch(() => ({}))
    if (response.ok && result.ok === true && Array.isArray(result.deleted)) {
      return { ok: true, deleted: result.deleted }
    }
    return {
      ok: false,
      status: response.status,
      code: typeof result.code === 'string' ? result.code : undefined,
      message: typeof result.message === 'string' ? result.message : undefined,
    }
  } catch {
    return { ok: false, status: 0, code: 'offline' }
  }
}

/**
 * Build the runtime object handed to the lazily loaded editor body.
 * @param {import('@deepseek-ai/cordis').Context} ctx - client plugin context.
 * @param {object} options - optional bridges supplied by the main bundle.
 * @param {Map<string, object>} [options.quoteActions] - native InputActions by Session id.
 * @returns {object} the runtime.
 */
export function createRuntime(ctx, options = {}) {
  return {
    /**
     * Read one file's exact bytes.
     * @param {string} sessionId - authorizing Session.
     * @param {string} path - workspace path.
     * @param {AbortSignal} signal - cancellation.
     * @returns {Promise<{ data: Uint8Array, version: string, bytes?: number }>} the read result.
     */
    readFile: async (sessionId, path, signal) => unwrapRemote(
      await ctx.remote.workspaceFiles.readBytes(sessionId, path, {}, signal),
    ),
    /**
     * Read one file's current metadata and version token.
     * @param {string} sessionId - authorizing Session.
     * @param {string} path - workspace path.
     * @param {AbortSignal} signal - cancellation.
     * @returns {Promise<{ version: string, bytes?: number }>} the stat result.
     */
    statFile: async (sessionId, path, signal) => unwrapRemote(
      await ctx.remote.workspaceFiles.stat(sessionId, path, signal),
    ),
    /**
     * List one workspace directory, for finding a document renamed outside the editor.
     * @param {string} sessionId - authorizing Session.
     * @param {string} path - workspace directory path.
     * @param {AbortSignal} signal - cancellation.
     * @returns {Promise<{ entries: Array<{ name: string, type: string, size?: number }>, truncated?: boolean }>} the listing.
     */
    listDirectory: async (sessionId, path, signal) => unwrapRemote(
      await ctx.remote.workspaceFiles.list(sessionId, path, signal),
    ),
    /**
     * Write one file through the authenticated Host route.
     * @param {object} request - `{ sessionId, path, text, baseVersion, force? }`.
     * @returns {Promise<object>} the outcome.
     */
    saveFile: (request) => postSave(request),
    /**
     * Write one image beside the document through the authenticated Host route.
     * @param {object} request - `{ sessionId, documentPath, fileName, data }`.
     * @returns {Promise<object>} the outcome.
     */
    saveAsset: (request) => postAsset(request),
    /**
     * Move one existing workspace image into the document's assets directory.
     * @param {object} request - `{ sessionId, documentPath, sourcePath, fileName, exactName }`.
     * @returns {Promise<object>} the outcome.
     */
    moveAsset: (request) => postAsset(request),
    /**
     * Open one local attachment with the Host's native desktop opener.
     * @param {object} request - `{ sessionId, documentPath, sourcePath }`.
     * @returns {Promise<object>} the outcome.
     */
    openFilePath: (request) => postOpen(request),
    /**
     * Insert selected editor text as a native quote in the Session composer.
     * @param {string} sessionId - owning Session.
     * @param {string} text - selected text.
     * @returns {boolean} whether the composer accepted the quote.
     */
    insertQuote: (sessionId, text) => {
      try {
        const bridgeActions = options.quoteActions?.get?.(sessionId)
        if (bridgeActions !== undefined && typeof bridgeActions.insertQuote === 'function') {
          return bridgeActions.insertQuote(text) === true
        }
        const sessions = ctx.sessions ?? ctx.get?.('sessions')
        const scope = sessions?.scope?.(sessionId)
        const conversation = scope?.get?.('conversation')
        const input = conversation?.input?.for?.(scope)
        if (input === undefined || typeof input.insertQuote !== 'function') return false
        const inserted = input.insertQuote(text)
        if (inserted === true) input.focus?.()
        return inserted === true
      } catch {
        return false
      }
    },
    /**
     * Delete files under one document's assets directory.
     * @param {object} request - `{ sessionId, documentPath, paths }`.
     * @returns {Promise<object>} the outcome.
     */
    deleteAssets: (request) => postDelete(request),
    /**
     * Create one new file (conflict backups and copies).
     * @param {object} request - `{ sessionId, path, text }`.
     * @returns {Promise<object>} the outcome.
     */
    createFile: (request) => postSave({ ...request, baseVersion: null }),
  }
}
