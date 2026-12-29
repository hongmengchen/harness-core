// Vendor only the source needed to build each standalone checkout. No runtime
// download, unpublished package, symlink, or checkout outside CI is required.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const check = process.argv.includes('--check')
const projects = ['harness-desk/v2-ui', 'harness-sessions', 'git-branch-manager', 'skill-stats']
const base = ['controls.tsx', 'utils.ts', 'styles.css']
const list = ['reading.ts', 'list.tsx', 'reads.ts']
for (const project of projects) {
  const app = resolve(root, project)
  if (!existsSync(app)) {
    if (process.argv.includes('--all')) throw new Error('Missing checkout: ' + project)
    continue
  }
  const stats = project === 'skill-stats'
  const out = resolve(app, stats ? 'v2/ui/hd' : 'src/hd')
  if (!check) mkdirSync(out, { recursive: true })
  for (const file of stats
    ? ['reads.ts', 'virtual.ts', '../theme/theme.css']
    : [...base, ...(project.includes('desk') ? [] : list), '../theme/theme.css']) {
    const body = readFileSync(resolve(import.meta.dirname, file), 'utf8')
      .replaceAll('\r\n', '\n')
      .replace(
        "from '@tanstack/query-core'",
        stats ? "from '@tanstack/query-core'" : "from '@tanstack/react-query'",
      )
    const target =
      stats && file.endsWith('theme.css') ? resolve(app, 'web/theme.css') : resolve(out, file.split('/').pop()!)
    if (check) {
      if (!existsSync(target) || readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== body)
        throw new Error('Shared source out of date: ' + project + '/src/hd/' + file)
    } else writeFileSync(target, body)
  }
}
