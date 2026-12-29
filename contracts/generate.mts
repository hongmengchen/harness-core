import { generate } from 'orval'
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, unlinkSync, rmdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { definitions, type Definition } from './models.mts'
import { spec, operation, cleanName } from './openapi.mts'

// Orval consults the cwd tsconfig for module resolution. Use the same
// config when called by pnpm, from a sibling repository or from CI.
process.chdir(resolve(import.meta.dirname, '..'))
const check = process.argv.includes('--check')
const root = resolve(import.meta.dirname, '../..')
const normalize = (s: string) => s.replaceAll('\r\n', '\n').trimEnd() + '\n'
const read = (file: string) => normalize(readFileSync(file, 'utf8'))
function transport(id: string, methods: Definition['methods']) {
  const rows = Object.entries(methods).map(
    ([method, [params]]) =>
      '  ' + JSON.stringify('/' + id + '/' + method) + ': ' + JSON.stringify(Object.keys(params).map(cleanName)),
  )
  return `// Generated from OpenAPI by harness-core. Never send plugin requests over HTTP.
const order: Record<string, readonly string[]> = {
${rows.join(',\n')}
}

export function invokeIPC<T>(url: string, options: RequestInit): Promise<T> {
  if (!Object.hasOwn(order, url) || options.method !== 'POST') throw Error('Invalid plugin operation')
  const params: Record<string, unknown> = typeof options.body === 'string' ? JSON.parse(options.body) : {}
  const names = order[url]
  let length = names.length
  while (length && !Object.hasOwn(params, names[length - 1])) length--
  const args = names.slice(0, length).map(name => params[name] ?? null)
  const { desk } = window as Window & { desk?: { invoke(method: string, ...args: unknown[]): Promise<unknown> } }
  if (!desk) throw Error('请从桌面端打开此工具')
  return desk.invoke(url.slice(url.lastIndexOf('/') + 1), ...args) as Promise<T>
}
`
}

function adapter(methods: Definition['methods']) {
  const calls = Object.entries(methods).map(([method, [params]]) => {
    const fn = 'client.' + operation(method)
    const names = Object.keys(params)
    const args = names.map((k) => k + ': Parameters<typeof ' + fn + '>[0][' + JSON.stringify(cleanName(k)) + ']')
    const body = names.length ? '{ ' + names.map(cleanName).join(', ') + ' }' : ''
    return '  ' + JSON.stringify(method) + ': (' + args.join(', ') + ') => ' + fn + '(' + body + ')'
  })
  return `// Generated from OpenAPI by harness-core. Keep positional IPC callers type-safe.
import * as client from './client'
export const operations = {
${calls.join(',\n')}
} as const

export type Method = keyof typeof operations
export type Args<M extends Method> = Parameters<(typeof operations)[M]>
export type Result<M extends Method> = Awaited<ReturnType<(typeof operations)[M]>>
export function invoke<M extends Method>(method: M, ...args: Args<M>): Promise<Result<M>> {
  if (!Object.hasOwn(operations, method)) throw Error('Invalid plugin method')
  const call = operations[method] as ${calls.length <= 2 ? 'unknown as ' : ''}(...args: Args<M>) => Promise<Result<M>>
  return call(...args)
}
`
}

const selected = process.argv.filter(arg => arg.startsWith('--plugin=')).map(arg => arg.slice(9))
for (const name of selected) if (!Object.hasOwn(definitions, name)) throw Error('Unknown plugin: ' + name)
for (const [id, def] of Object.entries(definitions)) {
  if (selected.length && !selected.includes(id)) continue
  const folder = resolve(root, id, 'v2')
  if (!existsSync(folder)) {
    if (selected.length || process.argv.includes('--all')) throw Error('Missing checkout: ' + id)
    continue
  }
  const manifest = JSON.parse(read(join(folder, 'plugin.json')))
  const names = Object.keys(def.methods)
  if (JSON.stringify([...manifest.methods].sort()) !== JSON.stringify([...names].sort()))
    throw Error('OpenAPI and plugin.json disagree for ' + id)
  if (!names.length) continue
  const output = join(folder, 'api')
  const temp = mkdtempSync(join(import.meta.dirname, '.orval-'))
  const files = ['openapi.json', 'client.ts', 'transport.ts', 'index.ts']
  try {
    const target = join(temp, 'openapi.json')
    const path = join(temp, 'transport.ts')
    const contract = spec(id, def)
    writeFileSync(target, JSON.stringify(contract, null, 2) + '\n')
    writeFileSync(path, transport(id, def.methods))
    writeFileSync(join(temp, 'index.ts'), adapter(def.methods))
    await generate({
      input: { target },
      output: {
        client: 'fetch',
        target: join(temp, 'client.ts'),
        mode: 'single',
        override: { fetch: { includeHttpResponseReturnType: false }, mutator: { path, name: 'invokeIPC' } },
      },
    })
    if (!check) mkdirSync(output, { recursive: true })
    for (const f of files) {
      const text = read(join(temp, f)).replace(/\n{3,}/g, '\n\n')
      const destination = join(output, f)
      if (check) {
        if (!existsSync(destination) || read(destination) !== text)
          throw Error(id + '/v2/api/' + f + ' is out of date. Run pnpm gen:api in harness-core.')
      } else writeFileSync(destination, text)
    }
  } finally {
    for (const f of files) if (existsSync(join(temp, f))) unlinkSync(join(temp, f))
    rmdirSync(temp)
  }
}
