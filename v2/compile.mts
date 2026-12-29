import { buildSync } from 'esbuild'
import { readdirSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'

const core = resolve(import.meta.dirname, '..')
const [, , id, output] = process.argv
const common = { bundle: true, target: 'es2022', legalComments: 'inline', charset: 'utf8' } as const
if (!id) {
  buildSync({
    ...common,
    entryPoints: ['bridge', 'credential-ui'].map((f) => join(core, 'v2', f + '.ts')),
    format: 'iife',
    outdir: join(core, 'dist'),
  })
} else {
  // Package exactly one web entry point. TypeScript, fixtures and maps must
  // not be served from the asset origin.
  if (!output || resolve(output) !== resolve('v2/out/package/ui')) throw Error('Invalid UI destination')
  const entry = id === 'dev-quotes' ? 'app.mjs' : id === 'skill-stats' ? 'app.bundle.js' : 'app.js'
  buildSync({
    ...common,
    entryPoints: ['v2/ui/app.ts'],
    outfile: join(output, entry),
    format: id === 'dev-quotes' || id === 'skill-stats' ? 'esm' : 'iife',
    nodePaths: [join(core, 'node_modules')],
    alias: { '@hd': join(core, 'ui') },
  })
  if (id !== 'skill-stats') {
    const theme = ['theme/theme.css', 'ui/plugin.css'].map((file) => readFileSync(join(core, file), 'utf8'))
    writeFileSync(join(output, 'hd-theme.css'), theme.join('\n'))
  }
  for (const name of readdirSync(output)) {
    if (/\.(?:m?ts|map)$/.test(name)) unlinkSync(join(output, name))
  }
}
