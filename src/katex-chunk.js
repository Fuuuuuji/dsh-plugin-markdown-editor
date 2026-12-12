/**
 * KaTeX chunk: rendered on demand by the editor's math renderers.
 *
 * The shell already ships KaTeX 0.18.7 styles and fonts, so only the JavaScript
 * renderer travels here; output markup picks up the global `.katex` stylesheet.
 */
import katex from 'katex'

/**
 * Render one TeX expression to HTML.
 * @param {string} tex - TeX source.
 * @param {boolean} displayMode - block (true) or inline (false) layout.
 * @returns {string} KaTeX HTML.
 */
export function renderTeX(tex, displayMode) {
  return katex.renderToString(tex, {
    displayMode,
    throwOnError: false,
    strict: 'ignore',
    output: 'html',
  })
}

/** @returns {string} chunk probe value. */
export function probe() {
  return 'katex'
}
