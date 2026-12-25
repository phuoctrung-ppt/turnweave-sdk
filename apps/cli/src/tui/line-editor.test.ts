import { describe, expect, it } from 'vitest'
import { backspace, deleteForward, insert, insertNewline, lineEnd, lineStart, moveDown, moveLeft, moveRight, moveUp, parts, startAt } from './line-editor.js'

describe('line editor', () => {
  it('inserts a large multiline paste without argument overflow and normalizes terminal line endings', () => {
    const pasted = 'chào\r\n'.repeat(30_000)
    const state = insert(startAt(''), pasted)
    expect(state.value).toBe('chào\n'.repeat(30_000))
    expect(state.cursor).toBe(150_000)
  })

  it('moves across Unicode lines and edits newlines without losing text', () => {
    const state = { value: 'chào\nxy\ncuối', cursor: 3 }
    expect(moveDown(state).cursor).toBe(7)
    expect(moveDown(moveDown(state)).cursor).toBe(10)
    expect(moveUp({ value: state.value, cursor: 10 }).cursor).toBe(7)
    expect(backspace({ value: state.value, cursor: 5 }).value).toBe('chàoxy\ncuối')
    expect(deleteForward({ value: state.value, cursor: 4 }).value).toBe('chàoxy\ncuối')
    expect(insertNewline({ value: 'ab', cursor: 1 })).toEqual({ value: 'a\nb', cursor: 2 })
    expect(lineStart({ value: state.value, cursor: 10 }).cursor).toBe(8)
    expect(lineEnd({ value: state.value, cursor: 10 }).cursor).toBe(12)
  })
  it('inserts at the cursor, not only at the end', () => {
    const state = { value: 'hello', cursor: 0 }
    expect(insert(state, 'X')).toEqual({ value: 'Xhello', cursor: 1 })
    expect(insert(moveLeft(startAt('ac')), 'b')).toEqual({ value: 'abc', cursor: 2 })
  })

  it('moves the cursor within bounds', () => {
    const state = startAt('ab')
    expect(moveLeft(moveLeft(moveLeft(state))).cursor).toBe(0)
    expect(moveRight(moveRight(moveRight(state))).cursor).toBe(2)
  })

  it('deletes the character before the cursor and does nothing at the start', () => {
    expect(backspace({ value: 'abc', cursor: 2 })).toEqual({ value: 'ac', cursor: 1 })
    expect(backspace({ value: 'abc', cursor: 0 })).toEqual({ value: 'abc', cursor: 0 })
  })

  it('treats Vietnamese characters as whole code points', () => {
    const state = startAt('chào')
    expect(backspace(state).value).toBe('chà')
    expect(moveLeft(state).cursor).toBe(3)
  })

  it('jumps to line start and end', () => {
    expect(lineStart({ value: 'abc', cursor: 2 }).cursor).toBe(0)
    expect(lineEnd({ value: 'abc', cursor: 0 }).cursor).toBe(3)
  })

  it('splits the value around the cursor for rendering', () => {
    expect(parts({ value: 'abc', cursor: 1 })).toEqual({ before: 'a', at: 'b', after: 'c' })
    expect(parts({ value: 'abc', cursor: 3 })).toEqual({ before: 'abc', at: ' ', after: '' })
  })
})
