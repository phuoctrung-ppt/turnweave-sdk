// Small validator for the JSON Schema keywords tools use. Unknown keywords are
// rejected at registration so constraints are never silently ignored.

import { TOOL_SCHEMA_MESSAGES as MSG } from '../messages/tools.ts'

type Schema = Record<string, unknown>

const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
const isSchemaList = (value: unknown) => Array.isArray(value) && value.length > 0
const anything = () => true

/** Every keyword that is accepted, and which values make sense for it. Schemas inside are checked on their own. */
const KEYWORDS: Record<string, (value: unknown) => boolean> = {
  type: value => (Array.isArray(value) ? value.length > 0 && value.every(type => TYPES.has(type)) : TYPES.has(value as string)),
  enum: Array.isArray,
  const: anything,
  anyOf: isSchemaList,
  oneOf: isSchemaList,
  properties: isPlainObject,
  required: value => Array.isArray(value) && value.every(name => typeof name === 'string'),
  additionalProperties: value => typeof value === 'boolean' || isPlainObject(value),
  propertyNames: anything,
  items: anything,
  minItems: isCount,
  maxItems: isCount,
  minLength: isCount,
  maxLength: isCount,
  pattern: value => typeof value === 'string' && toRegExp(value) !== undefined,
  minimum: isNumber,
  maximum: isNumber,
  exclusiveMinimum: isNumber,
  exclusiveMaximum: isNumber,
  // Notes for the model, which nothing is checked against.
  ...Object.fromEntries(['description', 'title', 'default', 'examples', 'format', '$schema', '$comment'].map(name => [name, anything])),
}

export function assertSupportedSchema(schema: Schema, path = '$'): void {
  if (!isPlainObject(schema)) throw new Error(MSG.notASchema(path))
  for (const [key, value] of Object.entries(schema)) {
    if (!Object.hasOwn(KEYWORDS, key)) throw new Error(MSG.unsupportedKeyword(path, key))
    if (!KEYWORDS[key](value)) throw new Error(MSG.invalidKeyword(path, key))
  }
  for (const [name, child] of Object.entries((schema.properties ?? {}) as Record<string, Schema>)) {
    assertSupportedSchema(child, `${path}.properties.${name}`)
  }
  for (const key of ['items', 'propertyNames', 'additionalProperties']) {
    if (schema[key] !== undefined && typeof schema[key] !== 'boolean') assertSupportedSchema(schema[key] as Schema, `${path}.${key}`)
    else if (schema[key] !== undefined && key !== 'additionalProperties') throw new Error(MSG.notASchema(`${path}.${key}`))
  }
  for (const key of ['anyOf', 'oneOf']) {
    ;((schema[key] ?? []) as Schema[]).forEach((option, index) => assertSupportedSchema(option, `${path}.${key}[${index}]`))
  }
}

/** What is wrong with the value, in words from which a model can repair it. Expects a schema that `assertSupportedSchema` accepts. */
export function validateInput(schema: Schema, value: unknown, path = '$'): string[] {
  if (schema.type !== undefined) {
    const types = (Array.isArray(schema.type) ? schema.type : [schema.type]) as string[]
    if (!types.some(type => matchesType(type, value))) return [MSG.expectedType(path, types.join(' or '))]
  }

  const errors: string[] = []
  if (Array.isArray(schema.enum) && !schema.enum.some(option => isEqual(option, value))) errors.push(MSG.notAllowed(path))
  if (Object.hasOwn(schema, 'const') && !isEqual(schema.const, value)) errors.push(MSG.notConst(path, JSON.stringify(schema.const)))

  if (typeof value === 'number') checkNumber(schema, value, path, errors)
  if (typeof value === 'string') checkString(schema, value, path, errors)
  if (Array.isArray(value)) checkArray(schema, value, path, errors)
  if (isPlainObject(value)) checkObject(schema, value, path, errors)

  for (const key of ['anyOf', 'oneOf']) {
    const options = schema[key]
    if (!Array.isArray(options)) continue
    const results = options.map(option => validateInput(option, value, path))
    const fitting = results.filter(result => !result.length).length
    if (!fitting)
      errors.push(
        MSG.noOption(
          path,
          results.map(result => result.join(', ')),
        ),
      )
    else if (key === 'oneOf' && fitting > 1) errors.push(MSG.severalOptions(path))
  }
  return errors
}

function checkNumber(schema: Schema, value: number, path: string, errors: string[]): void {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = schema as Record<string, number | undefined>
  if (minimum !== undefined && value < minimum) errors.push(MSG.bound(path, 'at least', minimum))
  if (maximum !== undefined && value > maximum) errors.push(MSG.bound(path, 'at most', maximum))
  if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) errors.push(MSG.bound(path, 'greater than', exclusiveMinimum))
  if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) errors.push(MSG.bound(path, 'less than', exclusiveMaximum))
}

function checkString(schema: Schema, value: string, path: string, errors: string[]): void {
  if (schema.minLength !== undefined || schema.maxLength !== undefined) {
    // Characters, not UTF-16 units, as JSON Schema counts them.
    checkSize([...value].length, schema.minLength, schema.maxLength, 'characters', path, errors)
  }
  if (typeof schema.pattern === 'string' && !toRegExp(schema.pattern)?.test(value)) errors.push(MSG.pattern(path, schema.pattern))
}

function checkArray(schema: Schema, value: unknown[], path: string, errors: string[]): void {
  checkSize(value.length, schema.minItems, schema.maxItems, 'items', path, errors)
  if (isPlainObject(schema.items)) {
    for (const [index, item] of value.entries()) errors.push(...validateInput(schema.items, item, `${path}[${index}]`))
  }
}

function checkObject(schema: Schema, value: Schema, path: string, errors: string[]): void {
  const properties = isPlainObject(schema.properties) ? schema.properties : {}
  for (const key of (schema.required ?? []) as string[]) if (!Object.hasOwn(value, key)) errors.push(MSG.required(path, key))
  for (const [key, child] of Object.entries(value)) {
    if (isPlainObject(schema.propertyNames)) errors.push(...validateInput(schema.propertyNames, key, `${path}.${key} (name)`))
    if (Object.hasOwn(properties, key)) errors.push(...validateInput(properties[key] as Schema, child, `${path}.${key}`))
    else if (schema.additionalProperties === false) errors.push(MSG.unexpected(path, key))
    else if (isPlainObject(schema.additionalProperties)) errors.push(...validateInput(schema.additionalProperties, child, `${path}.${key}`))
  }
}

function checkSize(size: number, least: unknown, most: unknown, unit: string, path: string, errors: string[]): void {
  if (typeof least === 'number' && size < least) errors.push(MSG.size(path, 'at least', least, unit))
  if (typeof most === 'number' && size > most) errors.push(MSG.size(path, 'at most', most, unit))
}

/** JSON Schema asks for Unicode expressions, but many that are in use are only valid without. */
function toRegExp(pattern: string): RegExp | undefined {
  for (const flags of ['u', ''])
    try {
      return new RegExp(pattern, flags)
    } catch {
      /* try the next */
    }
  return undefined
}

/** Equality of JSON values. */
function isEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => isEqual(item, b[index]))
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && isEqual(a[key], b[key]))
  }
  return a === b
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
