import { readFileSync } from 'node:fs'
import type { Definition, Fields, Schema } from './models.mts'

// The manifest is the transport inventory. A declared method can still
// require a panel, defer an action to the provider, or be a known gap.
const baseline = JSON.parse(
  readFileSync(new URL('../v2/contract-baseline.json', import.meta.url), 'utf8'),
) as Record<string, string[]>
function restriction(id: string, method: string) {
  const known = baseline[id] ?? []
  if (known.includes('declared-unimplemented:' + method)) return 'unimplemented'
  if (known.includes('stub:' + method)) return 'placeholder'
  if (id === 'git-branch-manager' && ['terminal-start', 'terminal-stop', 'git.cleanup.execute'].includes(method))
    return 'panel-required'
  if (
    id === 'harness-sessions' &&
    ['harness-change', 'codex-hooks', 'claude-hooks', 'antigravity-hooks'].includes(method)
  )
    return 'provider-managed'
}

export const cleanName = (name: string) => name.replace(/\?$/, '')
export const operation = (method: string) =>
  'call' +
  method
    .split(/[-.]/)
    .map((x) => x[0].toUpperCase() + x.slice(1))
    .join('')

function properties(fields: Fields) {
  const required = Object.keys(fields).filter((name) => !name.endsWith('?'))
  const properties = Object.fromEntries(Object.entries(fields).map(([k, v]) => [cleanName(k), schema(v)]))
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

function schema(value: Schema): Record<string, unknown> {
  if (Array.isArray(value)) return { type: 'array', items: schema(value[0]) }
  if (typeof value === 'object' && '$nullable' in value) return { ...schema(value.$nullable), nullable: true }
  if (typeof value === 'object') return properties(value)
  if (value.endsWith('?')) {
    const field = schema(value.slice(0, -1))
    // In OpenAPI 3.0, siblings of a reference are ignored.
    return '$ref' in field
      ? { anyOf: [field, { type: 'object', nullable: true, enum: [null] }] }
      : { ...field, nullable: true }
  }
  if (value.startsWith('union:')) return { anyOf: value.slice(6).split('|').map(schema) }
  if (value.startsWith('array:')) return { type: 'array', items: schema(value.slice(6)) }
  if (value.startsWith('map:')) return { type: 'object', additionalProperties: schema(value.slice(4)) }
  if (value.startsWith('enum:')) return { type: 'string', enum: value.slice(5).split('|') }
  if (value === 'null') return { type: 'object', nullable: true, enum: [null] }
  if (value === 'json') return {}
  if (value === 'secret') return { type: 'string', format: 'password', writeOnly: true }
  if (value === 'object') return { type: 'object', additionalProperties: true }
  if (['string', 'integer', 'number', 'boolean'].includes(value)) return { type: value }
  return { $ref: '#/components/schemas/' + value }
}

export function spec(id: string, { methods, models = {} }: Definition) {
  const json = (schema: object) => ({ content: { 'application/json': { schema } } })
  return {
    openapi: '3.0.3',
    info: {
      title: id + ' IPC',
      version: '2.0',
      description: 'Local protocol 2. Paths are logical operation IDs. Transport is Desk IPC.',
    },
    paths: Object.fromEntries(
      Object.entries(methods).map(([method, [params, returns]]) => [
        '/' + id + '/' + method,
        {
          post: {
            operationId: operation(method),
            ...(restriction(id, method) ? { 'x-native-restriction': restriction(id, method) } : {}),
            'x-ipc-arguments': Object.keys(params).map(cleanName),
            ...(Object.keys(params).length
              ? { requestBody: { required: true, ...json(properties(params)) } }
              : {}),
            responses: { '200': { description: 'Decoded IPC value', ...json(schema(returns)) } },
          },
        },
      ]),
    ),
    components: {
      schemas: Object.fromEntries(Object.entries(models).map(([name, model]) => [name, schema(model)])),
    },
  }
}
