import Ajv from 'ajv'
import type { spec } from './openapi.mts'

// Test native workers using the generated schema. Diagnostics contain field names
// and validation errors only. Values may contain user or credential material.
export function validator(document: ReturnType<typeof spec>) {
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false })
  const compile = (model: object) => ajv.compile({ components: document.components, ...model })
  const validators = new Map<string, ReturnType<typeof compile>>()
  function check(key: string, model: object, data: unknown) {
    const validate = validators.get(key) ?? compile(model)
    validators.set(key, validate)
    if (!validate(data)) throw Error(key + ' ' + ajv.errorsText(validate.errors))
  }
  return (id: string, method: string, args: unknown[], value: unknown) => {
    const path = '/' + id + '/' + method
    const endpoint = document.paths[path]?.post
    if (!endpoint) throw Error('Unknown operation ' + path)
    const fields = endpoint['x-ipc-arguments']
    if (args.length > fields.length) throw Error('Too many arguments for ' + path)
    if (endpoint.requestBody) {
      const params = Object.fromEntries(args.map((arg, index) => [fields[index], arg]))
      check(path + ' input', endpoint.requestBody.content['application/json'].schema, params)
    }
    check(path + ' output', endpoint.responses['200'].content['application/json'].schema, value)
  }
}
