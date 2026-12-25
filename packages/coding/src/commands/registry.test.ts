import { describe, expect, it } from 'vitest'
import { CommandRegistry, parseSlash } from './registry.js'

describe('parseSlash', () => {
  it('tách tên lệnh và arguments dưới dạng chuỗi thô', () => {
    expect(parseSlash('/model  qwen3 --fast ')).toEqual({ name: 'model', args: 'qwen3 --fast' })
  })

  it('trả null cho input không phải slash command', () => {
    expect(parseSlash('hãy đọc file')).toBeNull()
    expect(parseSlash('/')).toBeNull()
  })
})

describe('CommandRegistry', () => {
  it('chạy đúng handler theo tên hoặc alias và truyền arguments như dữ liệu', async () => {
    const seen: string[] = []
    const registry = new CommandRegistry<void>()
    registry.register({
      name: 'model',
      description: 'đổi model',
      run: (args) => { seen.push(args); return { kind: 'text', text: 'ok' } },
    })
    registry.register({
      name: 'exit',
      aliases: ['quit'],
      description: 'thoát',
      run: () => ({ kind: 'exit' }),
    })

    expect(await registry.dispatch('/model a; rm -rf /', undefined)).toEqual({ kind: 'text', text: 'ok' })
    expect(seen).toEqual(['a; rm -rf /'])
    expect(await registry.dispatch('/quit', undefined)).toEqual({ kind: 'exit' })
  })

  it('trả lỗi có cấu trúc cho lệnh không tồn tại', async () => {
    const registry = new CommandRegistry<void>()
    const result = await registry.dispatch('/nope', undefined)
    expect(result).toMatchObject({ kind: 'error' })
  })

  it('không trả gì cho input thường để chat tiếp tục', async () => {
    const registry = new CommandRegistry<void>()
    expect(await registry.dispatch('xin chào', undefined)).toBeNull()
  })

  it('từ chối đăng ký trùng tên hoặc alias', () => {
    const registry = new CommandRegistry<void>()
    registry.register({ name: 'help', description: 'x', run: () => ({ kind: 'text', text: '' }) })
    expect(() => registry.register({ name: 'help', description: 'y', run: () => ({ kind: 'text', text: '' }) })).toThrow()
    expect(() => registry.register({ name: 'h', aliases: ['help'], description: 'y', run: () => ({ kind: 'text', text: '' }) })).toThrow()
  })

  it('has() cho biết tên đã là lệnh built-in, để skill không che lệnh', () => {
    const registry = new CommandRegistry<null>()
    registry.register({ name: 'help', aliases: ['?'], description: 'h', run: () => ({ kind: 'text', text: '' }) })
    expect(registry.has('help')).toBe(true)
    expect(registry.has('?')).toBe(true)
    expect(registry.has('terminal-ui')).toBe(false)
  })

  it('liệt kê lệnh để /help hiển thị', () => {
    const registry = new CommandRegistry<void>()
    registry.register({ name: 'cost', description: 'chi phí', run: () => ({ kind: 'text', text: '' }) })
    expect(registry.list().map(c => c.name)).toEqual(['cost'])
  })
})
