import { describe, expect, it, vi } from 'vitest'
import { CommandRegistry } from './registry.js'
import { registerBuiltinCommands, type CommandHost } from './builtins.js'

function makeHost(overrides: Partial<CommandHost> = {}): CommandHost {
  return {
    model: 'llama-a',
    provider: { id: 'ollama', endpoint: 'http://localhost:11434' },
    policyMode: 'normal',
    usage: { inputTokens: 10, outputTokens: 5, costUsd: 'unknown' },
    contextStats: () => ({ messages: 3, estimatedTokens: 120 }),
    setModel: vi.fn(),
    reasoningStatus: () => ({ level: 'medium', sent: 'medium' }),
    setReasoning: vi.fn(),
    reset: vi.fn(async () => undefined),
    resume: vi.fn(async () => 'Đã nạp phiên abc'),
    compact: vi.fn(async () => ({ removedMessages: 2 })),
    doctor: vi.fn(async () => [
      { name: 'Ollama endpoint', status: 'ok' as const, detail: 'http://localhost:11434' },
      { name: 'Tool calling', status: 'unknown' as const, detail: 'chưa probe' },
    ]),
    listSessions: vi.fn(async () => ['s1', 's2']),
    providers: () => [
      { id: 'ollama', type: 'ollama', endpoint: 'http://localhost:11434', model: 'llama-a', active: true },
      { id: 'cloud', type: 'anthropic', endpoint: 'https://cloud.example', model: 'claude-x', active: false },
    ],
    setProvider: vi.fn(),
    skillCatalog: () => 'plan    bundled    Lập kế hoạch',
    reloadSkills: vi.fn(() => 'Đã nạp lại 1 skill.'),
    ...overrides,
  }
}

function setup(host: CommandHost) {
  const registry = new CommandRegistry<CommandHost>()
  registerBuiltinCommands(registry)
  return { registry, host }
}

describe('built-in commands', () => {
  it('/model không arguments hiển thị model đang dùng thực tế', async () => {
    const { registry, host } = setup(makeHost())
    const result = await registry.dispatch('/model', host)
    expect(result).toMatchObject({ kind: 'text' })
    expect((result as { text: string }).text).toContain('llama-a')
  })

  it('/model có argument đổi model và xác nhận lại', async () => {
    const host = makeHost()
    const { registry } = setup(host)
    const result = await registry.dispatch('/model qwen-b', host)
    expect(host.setModel).toHaveBeenCalledWith('qwen-b')
    expect((result as { text: string }).text).toContain('qwen-b')
  })

  it.each([
    [{ level: 'medium', sent: 'medium' }, 'Reasoning: medium'],
    [{ level: 'max', sent: 'xhigh' }, 'Reasoning: max (sent as xhigh)'],
    [{ level: 'off' }, 'Reasoning: off (the model uses its default)'],
    [{ level: 'low', reason: 'refused' }, "Reasoning: low (not sent: this model doesn't accept it and uses its default)"],
    [{ level: 'low', reason: 'protocol' }, "Reasoning: low (not sent: this provider type doesn't support it yet)"],
  ] as const)('/reasoning shows %o', async (status, text) => {
    const { registry, host } = setup(makeHost({ reasoningStatus: () => status }))
    expect(await registry.dispatch('/reasoning', host)).toEqual({ kind: 'text', text })
  })

  it('/reasoning <level> changes it and an unknown level changes nothing', async () => {
    const { registry, host } = setup(makeHost())
    await registry.dispatch('/reasoning high', host)
    expect(host.setReasoning).toHaveBeenCalledWith('high')
    expect(await registry.dispatch('/reasoning xhigh', host)).toEqual({ kind: 'error',
      text: 'Unknown reasoning level "xhigh". Use one of: off, low, medium, high, max, xmax' })
    expect(host.setReasoning).toHaveBeenCalledTimes(1)
  })

  it('/provider không arguments liệt kê provider và đánh dấu provider đang dùng', async () => {
    const { registry, host } = setup(makeHost())
    const text = (await registry.dispatch('/provider', host) as { text: string }).text
    expect(text).toContain('* ollama')
    expect(text).toContain('cloud')
  })

  it('/provider <id> đổi provider và báo id mới', async () => {
    const host = makeHost()
    const { registry } = setup(host)
    const result = await registry.dispatch('/provider cloud', host)
    expect(host.setProvider).toHaveBeenCalledWith('cloud')
    expect((result as { text: string }).text).toContain('cloud')
  })

  it('/provider id lạ trả lỗi có cấu trúc, không đổi gì', async () => {
    const host = makeHost({
      setProvider: () => { throw new Error('Provider "x" chưa được khai báo') },
    })
    const { registry } = setup(host)
    const result = await registry.dispatch('/provider x', host)
    expect(result).toMatchObject({ kind: 'error' })
  })

  it('/cost hiển thị unknown khi giá không biết, không suy ra 0', async () => {
    const { registry, host } = setup(makeHost())
    const text = (await registry.dispatch('/cost', host) as { text: string }).text
    expect(text).toContain('unknown')
    expect(text).not.toContain('$0')
  })

  it('/context hiển thị số message và token ước lượng', async () => {
    const { registry, host } = setup(makeHost())
    const text = (await registry.dispatch('/context', host) as { text: string }).text
    expect(text).toContain('3')
    expect(text).toContain('120')
  })

  it('/reset gọi reset host và không xóa phiên cũ', async () => {
    const host = makeHost()
    const { registry } = setup(host)
    await registry.dispatch('/reset', host)
    expect(host.reset).toHaveBeenCalledTimes(1)
  })

  it('/compact báo số message đã thu gọn', async () => {
    const host = makeHost()
    const { registry } = setup(host)
    const text = (await registry.dispatch('/compact', host) as { text: string }).text
    expect(host.compact).toHaveBeenCalled()
    expect(text).toContain('2')
  })

  it('/resume không arguments liệt kê phiên, có argument thì nạp phiên', async () => {
    const host = makeHost()
    const { registry } = setup(host)
    const listed = (await registry.dispatch('/resume', host) as { text: string }).text
    expect(listed).toContain('s1')
    await registry.dispatch('/resume abc', host)
    expect(host.resume).toHaveBeenCalledWith('abc')
  })

  it('/doctor báo từng kiểm tra kèm trạng thái, không che lỗi', async () => {
    const host = makeHost({
      doctor: async () => [{ name: 'Ollama endpoint', status: 'error', detail: 'ECONNREFUSED' }],
    })
    const { registry } = setup(host)
    const text = (await registry.dispatch('/doctor', host) as { text: string }).text
    expect(text).toContain('Ollama endpoint')
    expect(text).toContain('ECONNREFUSED')
  })

  it('/skills hiển thị catalog skill từ runtime', async () => {
    const { registry, host } = setup(makeHost())
    const result = await registry.dispatch('/skills', host)
    expect(result).toMatchObject({ kind: 'text' })
    expect((result as { text: string }).text).toContain('plan')
  })

  it('/skills reload nạp lại catalog và báo kết quả', async () => {
    const host = makeHost()
    const { registry } = setup(host)
    const result = await registry.dispatch('/skills reload', host)
    expect(host.reloadSkills).toHaveBeenCalledTimes(1)
    expect((result as { text: string }).text).toContain('nạp lại')
  })

  it('/skills với đối số lạ báo cách dùng đúng', async () => {
    const { registry, host } = setup(makeHost())
    const result = await registry.dispatch('/skills xoa', host)
    expect(result).toMatchObject({ kind: 'error' })
  })

  it('/exit trả tín hiệu thoát', async () => {
    const { registry, host } = setup(makeHost())
    expect(await registry.dispatch('/exit', host)).toEqual({ kind: 'exit' })
  })

  it('/help liệt kê mọi lệnh đã đăng ký', async () => {
    const { registry, host } = setup(makeHost())
    const text = (await registry.dispatch('/help', host) as { text: string }).text
    for (const name of ['/model', '/provider', '/permissions', '/resume', '/context', '/compact', '/cost', '/doctor', '/help', '/reset', '/exit']) {
      expect(text).toContain(name)
    }
  })

  it('/help liệt kê workflow do runtime cung cấp', async () => {
    const host = makeHost({
      workflows: () => [{ name: 'plan', description: 'Lập kế hoạch chỉ đọc' }],
    })
    const { registry } = setup(host)
    const text = (await registry.dispatch('/help', host) as { text: string }).text
    expect(text).toContain('/plan')
    expect(text).toContain('Lập kế hoạch chỉ đọc')
  })
})


describe('built-in review regressions', () => {
  it('/sessions writes real line breaks in metadata and fallback lists', async () => {
    const host = makeHost()
    const { registry } = setup(host)
    expect(await registry.dispatch('/sessions', host)).toMatchObject({ text: 's1\ns2' })
    host.listSessionInfos = async () => [
      { id: 'one', name: 'first', tags: [], status: 'ended', messages: 2, mtime: 2 },
      { id: 'two', tags: [], status: 'active', messages: 1, mtime: 1 },
    ]
    const result = await registry.dispatch('/sessions', host) as { text: string }
    expect(result.text.split('\n')).toHaveLength(2)
    expect(result.text).not.toContain('\\n')
  })

  it('/output selects the latest tool name and rejects ambiguous ID prefixes', async () => {
    const host = makeHost({ toolOutputs: () => [
      { id: 'call-one', name: 'read_file', ok: true, output: 'old' },
      { id: 'call-two', name: 'read_file', ok: false, output: 'new' },
    ] })
    const { registry } = setup(host)
    expect(await registry.dispatch('/output read_file', host)).toMatchObject({ text: '[read_file] failed\nnew' })
    expect(await registry.dispatch('/output call-', host)).toMatchObject({ kind: 'error', text: expect.stringMatching(/multiple|ambiguous/i) })
    expect(await registry.dispatch('/output call-one', host)).toMatchObject({ text: '[read_file] ok\nold' })
  })
})


it('/output labels legacy outputs with missing success metadata as unknown', async () => {
  const host = makeHost({ toolOutputs: () => [{ id: 'legacy', name: 'read_file', ok: undefined, output: 'original' }] })
  const { registry } = setup(host)
  expect(await registry.dispatch('/output', host)).toMatchObject({ text: '[read_file] unknown\noriginal' })
})
