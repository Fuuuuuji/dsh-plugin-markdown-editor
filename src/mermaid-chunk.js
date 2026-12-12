/**
 * Mermaid chunk: rendered on demand for ` ```mermaid ` fences.
 *
 * Mermaid is large (parsers for every diagram type), so it only arrives when a
 * note actually contains a diagram. Its configure/render API uses module-level
 * state, so renders are serialized through one queue; results are cached by
 * source+theme so decoration rebuilds do not redraw unchanged diagrams. Strict
 * security mode disables click handlers and scripts, and
 * `suppressErrorRendering` keeps Mermaid's own error artwork out of the page.
 */
import mermaid from 'mermaid'

/** Monotonic id source; Mermaid needs a unique element id per render. */
let counter = 0
/** Serializes renders because Mermaid keeps global configuration/state. */
let queue = Promise.resolve()
/** Small render cache keyed by theme + source; rebuilt diagrams are common. */
const cache = new Map()
const CACHE_LIMIT = 24

/**
 * Remove only the temporary elements created for one render.
 * @param {string} id - render id.
 * @returns {void}
 */
function cleanup(id) {
  for (const candidate of [`d${id}`, id]) {
    const element = document.getElementById(candidate)
    if (element !== null) element.remove()
  }
  for (const element of document.querySelectorAll(`[id*="${id}"]`)) element.remove()
}

/**
 * Render one Mermaid source to an SVG document.
 * @param {string} code - Mermaid source.
 * @param {'default'|'dark'} theme - colour theme.
 * @returns {Promise<string>} the SVG markup.
 */
export function renderMermaid(code, theme) {
  const key = `${theme}\u0000${code}`
  const cached = cache.get(key)
  if (cached !== undefined) return Promise.resolve(cached)
  const run = queue.then(async () => {
    counter += 1
    const id = `dsh-mermaid-${counter}`
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      // Do not draw Mermaid's bomb/error illustration into the document.
      suppressErrorRendering: true,
      theme,
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
    })
    try {
      const result = await mermaid.render(id, code)
      cache.set(key, result.svg)
      if (cache.size > CACHE_LIMIT) {
        const oldest = cache.keys().next().value
        cache.delete(oldest)
      }
      return result.svg
    } finally {
      cleanup(id)
    }
  })
  queue = run.catch(() => {})
  return run
}

/** @returns {string} chunk probe value. */
export function probe() {
  return 'mermaid'
}
