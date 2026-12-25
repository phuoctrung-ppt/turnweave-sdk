import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { assertSupportedSchema, validateInput } from '@turnweave/gateway'

type Schema = Record<string, unknown>

describe('validateInput', () => {
  it.each<[string, Schema, unknown[], unknown[]]>([
    ['minimum and maximum', { minimum: 1, maximum: 3 }, [1, 3, 'text'], [0.9, 4]],
    ['exclusive bounds', { exclusiveMinimum: 0, exclusiveMaximum: 1 }, [0.5], [0, 1]],
    ['the length of a string, in characters', { minLength: 2, maxLength: 3 }, ['ab', '👍👍👍', 7], ['a', '👍', 'abcd']],
    ['a pattern, anywhere in the string', { pattern: '\\d{2}' }, ['a12b', 5], ['a1']],
    ['a pattern with Unicode classes', { pattern: '^\\p{Lu}' }, ['Đơn'], ['đơn']],
    ['a pattern that is only valid without the Unicode flag', { pattern: "^[\\w\\'\\-]+$" }, ["o'n-e"], ['a b']],
    ['the length of an array', { minItems: 1, maxItems: 2 }, [[1], [1, 2], 'x'], [[], [1, 2, 3]]],
    ['const, by value', { const: { a: [1, null] } }, [{ a: [1, null] }], [{ a: [1] }, { a: [1, null], b: 1 }, null]],
    ['enum, by value', { enum: ['a', null, [1]] }, ['a', null, [1]], ['b', [2]]],
    ['several types', { type: ['string', 'null'] }, ['a', null], [1, []]],
    ['anyOf', { anyOf: [{ type: 'string', minLength: 2 }, { type: 'number' }] }, ['ab', 1], ['a', true]],
    ['oneOf, which exactly one may fit', { oneOf: [{ minimum: 5 }, { maximum: 10 }] }, [1, 20], [7]],
    ['the names of properties', { propertyNames: { pattern: '^x' } }, [{ x1: 1 }], [{ y: 1 }]],
    ['a schema for further properties', { properties: { a: {} }, additionalProperties: { type: 'number' } }, [{ a: 'x', b: 1 }], [{ b: 'x' }]],
    [
      'keywords beside anyOf',
      { type: 'object', required: ['a'], anyOf: [{ required: ['b'] }, { required: ['c'] }] },
      [{ a: 1, b: 1 }],
      [{ b: 1 }, { a: 1 }],
    ],
    ['no format, which is only a note', { type: 'string', format: 'email' }, ['nobody'], [1]],
  ])('checks %s', (_name, schema, right, wrong) => {
    assertSupportedSchema(schema)
    for (const value of right) expect(validateInput(schema, value), JSON.stringify(value)).toEqual([])
    for (const value of wrong) expect(validateInput(schema, value), JSON.stringify(value)).not.toEqual([])
  })

  it('names the place and the bound, so that a model can repair the call', () => {
    const schema = {
      type: 'object',
      properties: {
        code: { type: 'string', pattern: '^DH' },
        limit: { type: 'integer', maximum: 50 },
        by: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    }
    const errors = validateInput(schema, { code: 'X', limit: 99, by: 1 }).join('\n')
    expect(errors).toMatch(/\$\.code: .*\^DH/)
    expect(errors).toMatch(/\$\.limit: .*50/)
    expect(errors).toMatch(/\$\.by: .*string.*null/)
  })
})

describe('assertSupportedSchema', () => {
  it.each<[string, Schema, RegExp]>([
    ['$ref', { properties: { a: { $ref: '#/$defs/a' } } }, /\$\.properties\.a .*\$ref/],
    ['an unknown keyword inside anyOf', { anyOf: [{}, { not: {} }] }, /\$\.anyOf\[1\] .*not/],
    ['an unknown keyword inside additionalProperties', { additionalProperties: { not: {} } }, /additionalProperties .*not/],
    ['a type that does not exist', { type: 'int' }, /\$ .*type/],
    ['an empty anyOf', { anyOf: [] }, /anyOf/],
    ['a pattern that is no expression', { pattern: '(' }, /pattern/],
    ['a bound that is no number', { maximum: '5' }, /maximum/],
    ['the draft 4 form of an exclusive bound', { minimum: 0, exclusiveMinimum: true }, /exclusiveMinimum/],
    ['a negative length', { minLength: -1 }, /minLength/],
    ['a list of schemas for items', { items: [{ type: 'string' }] }, /items/],
    ['required that is no list of names', { required: true }, /required/],
    ['a property without a schema', { properties: { a: 'string' } }, /\$\.properties\.a/],
  ])('refuses %s and says where', (_name, schema, message) => {
    expect(() => assertSupportedSchema(schema)).toThrow(message)
  })
})

it('takes what Zod 4 writes for an ordinary object', () => {
  const schema = JSON.parse(readFileSync(new URL('./fixtures/zod-order.json', import.meta.url), 'utf8'))
  assertSupportedSchema(schema)
  const order = { code: 'DH001', count: 5, status: null, kind: 'order' }
  expect(validateInput(schema, order)).toEqual([])
  expect(
    validateInput(schema, {
      ...order,
      email: 'a@b.vn',
      day: '2026-02-28',
      price: 0.5,
      tags: ['x'],
      ref: 1,
      pay: { by: 'cash', note: '' },
      extra: { a: 1 },
    }),
  ).toEqual([])
  for (const wrong of [
    { code: 'X1' },
    { count: 0 },
    { status: 'gone' },
    { kind: 'x' },
    { email: 'a' },
    { day: '2026-02-30' },
    { price: 0 },
    { tags: [] },
    { ref: null },
    { pay: { by: 'cash' } },
    { extra: { a: 'b' } },
    { other: 1 },
  ]) {
    expect(validateInput(schema, { ...order, ...wrong }), JSON.stringify(wrong)).not.toEqual([])
  }
})
