import { describe, expect, it } from 'vitest'
import { moveColumn, movePage, wrapIndex } from './interaction-state.js'

describe('wrapIndex', () => {
  it('wraps the selection in both directions', () => {
    expect(wrapIndex(0, -1, 3)).toBe(2)
    expect(wrapIndex(2, 1, 3)).toBe(0)
  })

  it('keeps an empty selection at zero', () => {
    expect(wrapIndex(0, 1, 0)).toBe(0)
  })
})

describe('movePage', () => {
  it('clamps page movement to the available range', () => {
    expect(movePage(1, 4, -1)).toBe(1)
    expect(movePage(4, 4, 1)).toBe(4)
    expect(movePage(2, 4, 1)).toBe(3)
  })
})

describe('moveColumn', () => {
  it('clamps column movement to the available range', () => {
    expect(moveColumn(0, 5, -1)).toBe(0)
    expect(moveColumn(5, 5, 1)).toBe(5)
    expect(moveColumn(2, 5, -1)).toBe(1)
  })
})
