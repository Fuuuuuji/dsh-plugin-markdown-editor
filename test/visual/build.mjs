import { writeFile } from 'node:fs/promises'
import { build } from 'esbuild'

const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../../client.editor.js', import.meta.url), 'utf8'))
await writeFile(new URL('./editor-artifact.js', import.meta.url), `export default ${JSON.stringify(source)}\n`)
await build({
  entryPoints: [new URL('./harness.js', import.meta.url).pathname],
  bundle: true,
  outfile: new URL('./bundle.js', import.meta.url).pathname,
  format: 'iife',
  loader: { '.md': 'text' },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
})
console.log('visual harness built')
