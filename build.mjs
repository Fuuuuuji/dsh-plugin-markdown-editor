/**
 * Build the two browser artifacts the plugin loads:
 *
 *   client.js         the main bundle (registration + lazy body shell)
 *   client.editor.js  the package-local chunk with CodeMirror 6
 *
 * Output format is the Harness Client module-loader form: a `classic` script
 * that registers one factory through `window.__ModuleLoader__.load`. Only
 * `react` stays external; everything else is bundled so the page needs no CDN.
 */
import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(fileURLToPath(import.meta.url))
const ID = '@local/dsh-plugin-markdown-editor'
const EXTERNAL = ['react']

/**
 * Wrap one CJS bundle in the loader registration form.
 * @param {string} code - esbuild CJS output.
 * @param {string | undefined} chunk - package-local chunk file name, if any.
 * @returns {string} the browser script.
 */
function wrapBundle(code, chunk) {
  // Never re-indent the bundle body: esbuild prints string literals that contain
  // real newlines (template literals), and inserting indentation inside them
  // would change the string values.
  const body = code.replace(/\n$/, '')
  return [
    'window.__ModuleLoader__.load({',
    `  id: ${JSON.stringify(ID)},`,
    ...(chunk === undefined ? [] : [`  chunk: ${JSON.stringify(chunk)},`]),
    '  factory(require) {',
    "    'use strict'",
    '    // `require.async` is the module loader\'s package-local chunk operation.',
    '    const __MDE_ASYNC__ = (specifier) => require.async(specifier)',
    '    const module = { exports: {} }',
    '    const exports = module.exports',
    body,
    '    return module.exports',
    '  },',
    '})',
    '',
  ].join('\n')
}

/**
 * Bundle one entry point and write the wrapped artifact.
 * @param {string} entry - source entry.
 * @param {string} outfile - output path.
 * @param {string | undefined} chunk - chunk file name for chunk artifacts.
 * @returns {Promise<number>} output size in bytes.
 */
async function emit(entry, outfile, chunk) {
  const result = await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome110'],
    external: EXTERNAL,
    minify: true,
    write: false,
    legalComments: 'none',
  })
  const code = wrapBundle(result.outputFiles[0].text, chunk)
  await writeFile(join(root, outfile), code, 'utf8')
  return Buffer.byteLength(code)
}

const mainSize = await emit('src/main.js', 'client.js', undefined)
const editorSize = await emit('src/editor.js', 'client.editor.js', 'client.editor.js')
const katexSize = await emit('src/katex-chunk.js', 'client.katex.js', 'client.katex.js')
const mermaidSize = await emit('src/mermaid-chunk.js', 'client.mermaid.js', 'client.mermaid.js')

const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
console.log(`built client.js (${(mainSize / 1024).toFixed(1)} KB)`)
console.log(`built client.editor.js (${(editorSize / 1024).toFixed(1)} KB) chunk for ${JSON.stringify(manifest.dsh.client.platform)}`)
console.log(`built client.katex.js (${(katexSize / 1024).toFixed(1)} KB) chunk`)
console.log(`built client.mermaid.js (${(mermaidSize / 1024).toFixed(1)} KB) chunk`)
