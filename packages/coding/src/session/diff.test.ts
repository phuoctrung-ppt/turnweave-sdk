import { describe, expect, it } from 'vitest'
import { buildDiffLines, countChanges } from './diff.js'

describe('buildDiffLines', () => {
  it('đánh dấu dòng thêm và xóa, bỏ header của patch', () => {
    const lines = buildDiffLines('a.ts', 'const a = 1\nconst b = 2\n', 'const a = 1\nconst b = 3\n')
    expect(lines).toContainEqual({ kind: 'remove', text: 'const b = 2' })
    expect(lines).toContainEqual({ kind: 'add', text: 'const b = 3' })
    expect(lines.some(line => line.text.startsWith('Index:') || line.text.startsWith('---'))).toBe(false)
  })

  it('file mới được hiển thị toàn bộ là dòng thêm', () => {
    const lines = buildDiffLines('new.ts', '', 'x\ny\n')
    expect(countChanges(lines)).toEqual({ added: 2, removed: 0 })
  })

  it('không có thay đổi trả danh sách rỗng về thay đổi', () => {
    const lines = buildDiffLines('a.ts', 'same\n', 'same\n')
    expect(countChanges(lines)).toEqual({ added: 0, removed: 0 })
  })

  it('giới hạn số dòng hiển thị và ghi rõ phần bị lược', () => {
    const next = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n')
    const lines = buildDiffLines('big.ts', '', next, { maxLines: 50 })
    expect(lines.length).toBe(51)
    expect(lines[50]).toEqual({ kind: 'note', text: expect.stringContaining('more diff lines') })
  })
})
