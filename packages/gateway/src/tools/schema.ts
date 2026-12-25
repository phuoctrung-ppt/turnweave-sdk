// Small validator for the JSON Schema keywords tools use. Unknown keywords are
// rejected at registration so constraints are never silently ignored.

import { TOOL_SCHEMA_MESSAGES as MSG } from '../messages/tools.js'

const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default'])
const SUPPORTED_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'enum',
  'items',
  'additionalProperties',
  ...ANNOTATION_KEYWORDS,
])

export function assertSupportedSchema(schema: Record<string, unknown>, path = '$'): void {
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      throw new Error(MSG.unsupportedKeyword(path, key))
    }
  }

  const properties = schema.properties
  if (isPlainObject(properties)) {
    for (const [name, child] of Object.entries(properties)) {
      if (isPlainObject(child)) assertSupportedSchema(child, `${path}.properties.${name}`)
    }
  }

  if (isPlainObject(schema.items)) {
    assertSupportedSchema(schema.items, `${path}.items`)
  }
}

export function validateInput(schema: Record<string, unknown>, value: unknown, path = '$'): string[] {
  const type = schema.type
  if (typeof type === 'string' && !matchesType(type, value)) {
    return [MSG.expectedType(path, type)]
  }

  const errors: string[] = []

  if (Array.isArray(schema.enum) && !schema.enum.some(option => Object.is(option, value))) {
    errors.push(MSG.notAllowed(path))
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {}

    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !Object.hasOwn(value, key)) {
          errors.push(MSG.required(path, key))
        }
      }
    }

    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key) && isPlainObject(properties[key])) {
        errors.push(...validateInput(properties[key], child, `${path}.${key}`))
      } else if (schema.additionalProperties === false) {
        errors.push(MSG.unexpected(path, key))
      }
    }
  }

  if (Array.isArray(value) && isPlainObject(schema.items)) {
    value.forEach((item, index) => {
      errors.push(...validateInput(schema.items as Record<string, unknown>, item, `${path}[${index}]`))
    })
  }

  return errors
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isPlainObject(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return false
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
