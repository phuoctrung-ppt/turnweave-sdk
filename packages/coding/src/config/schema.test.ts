import { describe, expect, it } from 'vitest'
import { parseConfigFile } from './schema.js'

describe('parseConfigFile providers', () => {
  it('rejects incomplete and duplicate executable LSP configs and project overrides', () => {
    const server = { id: 'ts', command: 'typescript-language-server', args: ['--stdio'], languages: ['typescript'] }
    expect(() => parseConfigFile({ schemaVersion: 1, lsp: { enabled: true, servers: [server] } }, 'user.json', 'user')).not.toThrow()
    for (const servers of [[{ id: 'ts' }], [{ ...server, args: undefined }], [{ ...server, languages: [] }], [server, server]]) {
      expect(() => parseConfigFile({ schemaVersion: 1, lsp: { enabled: true, servers } }, 'user.json', 'user')).toThrow(/lsp/)
    }
    expect(() => parseConfigFile({ schemaVersion: 1, lsp: { enabled: true, servers: [server] } }, 'project.json', 'project')).toThrow(/lsp/)
  })
  it('reports each LSP value error once and still rejects unknown LSP keys', () => {
    const server = { id: 'ts', command: 'typescript-language-server', args: ['--stdio'], languages: ['typescript'] }
    const message = (lsp: unknown) => { try { parseConfigFile({ schemaVersion: 1, lsp }, 'user.json', 'user'); return '' } catch (error) { return String(error) } }
    expect(message({ enabled: 'yes' }).match(/enabled/g)).toHaveLength(1)
    expect(message({ enabled: true, servers: [{ ...server, args: 'x' }] }).match(/args/g)).toHaveLength(1)
    expect(message({ enabled: true, extra: 1 })).toMatch(/lsp\.extra/)
    expect(message({ enabled: true, servers: [{ ...server, env: {} }] })).toMatch(/lsp\.servers\[\]\.env/)
  })
  it('cho phép provider trong user config và chỉ nhận type đã hỗ trợ', () => {
    expect(() => parseConfigFile({
      schemaVersion: 1,
      providers: { a: { type: 'gemini', endpoint: 'https://g.example', model: 'm' } },
    }, 'user.json', 'user')).not.toThrow()

    expect(() => parseConfigFile({
      schemaVersion: 1,
      providers: { a: { type: 'unknown', endpoint: 'https://g.example', model: 'm' } },
    }, 'user.json', 'user')).toThrow(/providers\.a\.type: must be one of/)
  })

  it('chỉ nhận pricing hợp lệ từ user config cho provider và Ollama', () => {
    const pricing = { inputUsdPerMillion: 2, outputUsdPerMillion: 4, cacheReadUsdPerMillion: 0.5 }
    expect(() => parseConfigFile({ schemaVersion: 1, providers: {
      a: { type: 'anthropic', endpoint: 'https://a.example', model: 'm', pricing },
    }, ollama: { pricing } }, 'user.json', 'user')).not.toThrow()

    expect(() => parseConfigFile({ schemaVersion: 1, providers: {
      a: { type: 'anthropic', endpoint: 'https://a.example', model: 'm', pricing: { ...pricing, cacheReadUsdPerMillion: -1 } },
    } }, 'user.json', 'user')).toThrow(/pricing\.cacheReadUsdPerMillion/)
    expect(() => parseConfigFile({ schemaVersion: 1, ollama: { pricing } }, 'project.json', 'project')).toThrow(/ollama\.pricing/)
  })

  it('nhận apiKey trong user config nhưng không nhận chuỗi rỗng', () => {
    expect(() => parseConfigFile({
      schemaVersion: 1,
      providers: { a: { type: 'chat-completions', endpoint: 'http://x/v1/chat/completions', model: 'm', apiKey: 'sk-1' } },
    }, 'user.json', 'user')).not.toThrow()
    expect(() => parseConfigFile({
      schemaVersion: 1,
      providers: { a: { type: 'chat-completions', endpoint: 'http://x/v1/chat/completions', model: 'm', apiKey: '  ' } },
    }, 'user.json', 'user')).toThrow(/providers\.a\.apiKey: must be a non-empty string/)
  })
})

describe('parseConfigFile safety gates', () => {
  const parse = (safety: Record<string, unknown>, scope: 'user' | 'project') => () => parseConfigFile({ schemaVersion: 1, safety }, `${scope}.json`, scope)

  it('accepts auto-approve gates in user config', () => {
    expect(parse({ autoApprove: 'edits', readOnlyCommands: true, allow: ['run_command:npm test', 'write_file:src/**'], deny: ['run_command:git push *'] }, 'user')).not.toThrow()
  })

  it('rejects invalid values and malformed rules', () => {
    expect(parse({ autoApprove: 'all' }, 'user')).toThrow(/safety.autoApprove/)
    expect(parse({ readOnlyCommands: 'yes' }, 'user')).toThrow(/safety.readOnlyCommands/)
    expect(parse({ allow: [':npm test'] }, 'user')).toThrow(/safety.allow/)
    expect(parse({ deny: ['run_command:'] }, 'user')).toThrow(/safety.deny/)
  })

  it('lets project config only restrict: deny rules yes, granting gates no', () => {
    expect(parse({ deny: ['run_command:npm publish'], autoApprove: 'off' }, 'project')).not.toThrow()
    expect(parse({ autoApprove: 'edits' }, 'project')).toThrow(/safety.autoApprove/)
    expect(parse({ readOnlyCommands: true }, 'project')).toThrow(/safety.readOnlyCommands/)
    expect(parse({ allow: ['run_command:*'] }, 'project')).toThrow(/safety.allow/)
  })
})
