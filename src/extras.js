/**
 * Overridable extra-syntax renderer registry.
 *
 * The Markdown editor's built-in extended syntax (display math, inline math,
 * Mermaid fences, GFM tables, frontmatter) is registered here as ordinary
 * entries. Third-party client plugins can inject `markdownExtras` and register
 * an `extension`-band renderer to replace any of them, add a new fence language,
 * or disable a built-in by registering a renderer that shows the source.
 *
 * Renderers receive a request `{ kind, name, language, code, from, to, theme,
 * loadChunk, resolveImage, openUrl, onTableEdit, view, key }` and return an
 * `HTMLElement`, a string, or a Promise of either. Chunk loading is handed in as
 * `loadChunk` because only the main bundle owns the loader scope.
 *
 * A renderer may declare `behavior: 'persistent'`: its block keeps rendering
 * even while the cursor is inside it and only switches to source when the block
 * source state says so (the table editor uses this).
 */

/** Renderer band; `extension` wins over `builtin`. */
export const EXTRA_BANDS = { builtin: 0, extension: 1 }

/**
 * Whether one registered matcher answers a query.
 * @param {object} match - `{ kind, language }` or `{ kind, name }`.
 * @param {object} query - same shape as the renderer query.
 * @returns {boolean} whether the matcher covers the query.
 */
function matchExtra(match, query) {
  if (match === null || typeof match !== 'object' || match.kind !== query.kind) return false
  if (query.kind === 'fence') {
    const languages = Array.isArray(match.language) ? match.language : [match.language]
    return languages.some((language) => typeof language === 'string'
      && language.toLowerCase() === String(query.language).toLowerCase())
  }
  return match.name === query.name
}

/**
 * Create one renderer registry.
 * @returns {object} the registry with `register`, `resolve`, `subscribe`, `snapshot`.
 */
export function createExtraRegistry() {
  /** @type {Array<object>} registration order. */
  const records = []
  const listeners = new Set()
  let sequence = 0

  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // A failing observer must not break the registry.
      }
    }
  }

  return {
    /**
     * Register one renderer for the caller's lifetime.
     * @param {object} definition - `{ id, match, render, priority? }`.
     * @returns {() => void} idempotent disposer.
     */
    register(definition) {
      if (definition === null || typeof definition !== 'object') throw new Error('markdownExtras: renderer definition required')
      if (typeof definition.id !== 'string' || definition.id.length === 0) throw new Error('markdownExtras: renderer id required')
      if (typeof definition.render !== 'function') throw new Error(`markdownExtras: renderer "${definition.id}" needs a render function`)
      if (definition.behavior !== undefined && definition.behavior !== 'persistent' && definition.behavior !== 'source-on-focus') {
        throw new Error(`markdownExtras: renderer "${definition.id}" has an unknown behavior`)
      }
      if (typeof definition.match !== 'object' || definition.match === null
        || (definition.match.kind !== 'fence' && definition.match.kind !== 'inline' && definition.match.kind !== 'block')) {
        throw new Error(`markdownExtras: renderer "${definition.id}" needs a match kind`)
      }
      if (records.some((record) => record.id === definition.id)) {
        throw new Error(`markdownExtras: duplicate renderer "${definition.id}"`)
      }
      const record = {
        id: definition.id,
        match: definition.match,
        render: definition.render,
        priority: definition.priority === 'extension' ? 'extension' : 'builtin',
        behavior: definition.behavior === 'persistent' ? 'persistent' : 'source-on-focus',
        sequence: sequence++,
      }
      records.push(record)
      notify()
      let active = true
      return () => {
        if (!active) return
        active = false
        const index = records.indexOf(record)
        if (index !== -1) records.splice(index, 1)
        notify()
      }
    },

    /**
     * Resolve the winning renderer for one syntax query.
     * @param {{ kind: 'fence', language: string } | { kind: 'inline'|'block', name: string }} query - syntax coordinates.
     * @returns {object | undefined} the renderer, extension band first and later registration first within a band.
     */
    resolve(query) {
      if (query === null || typeof query !== 'object' || typeof query.kind !== 'string') return undefined
      const candidates = records.filter((record) => matchExtra(record.match, query))
      if (candidates.length === 0) return undefined
      candidates.sort((left, right) => EXTRA_BANDS[right.priority] - EXTRA_BANDS[left.priority]
        || right.sequence - left.sequence)
      return candidates[0]
    },

    /**
     * Observe registration changes.
     * @param {() => void} listener - change observer.
     * @returns {() => void} the disposer.
     */
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    /**
     * Snapshot every live renderer for diagnostics and tests.
     * @returns {ReadonlyArray<object>} the registrations.
     */
    snapshot() {
      return records.map(({ id, match, priority, behavior }) => ({ id, match, priority, behavior }))
    },
  }
}
