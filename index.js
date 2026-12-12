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
 *   body: { sessionId, path, text, baseVersion }
 *   200:  { operation, version }
 *   409:  { code: 'stale' }            the file changed since baseVersion
 *   403:  { code: 'denied' }           sandbox policy or path outside the workspace
 *   404:  { code: 'missing' }          session or file not found
 *   413:  { code: 'too-large' }        body above MAX_TEXT_BYTES
 *   400/500 on malformed input or an unexpected failure.
 */

/** Host capabilities this route needs. */
export const inject = ['connection', 'fs', 'sandboxPolicy', 'sessions']

/** Authenticated exact route for one editor save. */
const SAVE_PATH = '/api/markdown-editor.save'

/** Largest UTF-8 document this route will publish. */
const MAX_TEXT_BYTES = 4 * 1024 * 1024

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
function failureOf(error) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  const message = error instanceof Error ? error.message : String(error)
  switch (code) {
    case 'FS_STALE_VERSION':
      return { status: 409, code: 'stale', message }
    case 'FS_ALREADY_EXISTS':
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
  const { sessionId, path, text, baseVersion, force } = body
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
    const outcome = await ctx.fs.writeText(target, text, intent, signal, sandboxPolicy)
    return json(200, { operation: outcome.operation, version: outcome.version })
  } catch (error) {
    const failure = failureOf(error)
    return json(failure.status, { code: failure.code, message: failure.message })
  }
}
