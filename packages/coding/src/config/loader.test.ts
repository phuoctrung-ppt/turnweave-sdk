import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadConfig, type LoadOptions } from './loader.js'
import { trustEndpoint } from './trust.js'

let base: string
let userDir: string
let projectDir: string
let trustPath: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'config-'))
  userDir = join(base, 'user')
  projectDir = join(base, 'project')
  trustPath = join(userDir, 'trust.json')
  mkdirSync(userDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(base, { recursive: true, force: true })
})

function writeUser(content: unknown): string {
  const path = join(userDir, 'config.json')
  writeFileSync(path, JSON.stringify(content), 'utf-8')
  return path
}

function writeProject(content: unknown): string {
  mkdirSync(join(projectDir, '.keelson'), { recursive: true })
  const path = join(projectDir, '.keelson', 'config.json')
  writeFileSync(path, JSON.stringify(content), 'utf-8')
  return path
}

function options(overrides: Partial<LoadOptions> = {}): LoadOptions {
  return {
    cwd: projectDir,
    userConfigDir: userDir,
    trustStorePath: trustPath,
    ...overrides,
  }
}

describe('loadConfig defaults and environment independence', () => {
  it('uses defaults when no config file or environment variable is set', () => {
    const settings = loadConfig(options())

    expect(settings.ollama).toEqual({
      host: 'http://localhost:11434',
      model: 'fullstack-dev',
      embedModel: 'nomic-embed-text',
    })
    expect(settings.safety.requireConfirm).toBe(true)
    expect(settings.pendingEndpointTrust).toBeNull()
  })

  it('ignores legacy OLLAMA_* and EMBED_MODEL variables', () => {
    vi.stubEnv('PROJECT_DIR', '/ignored-env-project')
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11500')
    vi.stubEnv('OLLAMA_MODEL', 'legacy-model')
    vi.stubEnv('EMBED_MODEL', 'legacy-embed')
    const settings = loadConfig(options())

    expect(settings.ollama).toEqual({
      host: 'http://localhost:11434',
      model: 'fullstack-dev',
      embedModel: 'nomic-embed-text',
    })
  })

  it('treats an empty environment variable as unset', () => {
    vi.stubEnv('OLLAMA_MODEL', '')
    const settings = loadConfig(options())

    expect(settings.ollama.model).toBe('fullstack-dev')
  })
})

describe('loadConfig precedence', () => {
  it('applies CLI > project > user > default and ignores env', () => {
    writeUser({ schemaVersion: 1, ollama: { model: 'user-model' } })
    writeProject({ schemaVersion: 1, ollama: { model: 'project-model' } })
    vi.stubEnv('OLLAMA_MODEL', 'env-model')

    expect(loadConfig(options({ cli: { ollama: { model: 'cli-model' } } })).ollama.model).toBe('cli-model')
    expect(loadConfig(options()).ollama.model).toBe('project-model')
    expect(loadConfig(options()).ollama.model).toBe('project-model')
    rmSync(join(projectDir, '.keelson'), { recursive: true, force: true })
    expect(loadConfig(options()).ollama.model).toBe('user-model')
  })
})

describe('config validation', () => {
  it('names the file and the field when a value has the wrong type', () => {
    const path = writeUser({ schemaVersion: 1, ollama: { host: 42 } })

    expect(() => loadConfig(options())).toThrow(path)
    expect(() => loadConfig(options())).toThrow('ollama.host')
  })

  it('rejects a config without schemaVersion 1', () => {
    writeUser({ ollama: { model: 'x' } })

    expect(() => loadConfig(options())).toThrow('schemaVersion')
  })

  it('rejects unknown keys so typos are not silently ignored', () => {
    writeUser({ schemaVersion: 1, ollma: { host: 'http://localhost:11434' } })

    expect(() => loadConfig(options())).toThrow('ollma')
  })

  it('rejects an endpoint that is not an http or https URL', () => {
    writeUser({ schemaVersion: 1, ollama: { host: 'ftp://example.com' } })

    expect(() => loadConfig(options())).toThrow('ollama.host')
  })

  it('ignores invalid environment endpoints', () => {
    vi.stubEnv('OLLAMA_HOST', 'not a url')
    expect(loadConfig(options()).ollama.host).toBe('http://localhost:11434')
  })
})

describe('project config and workspace trust', () => {
  it('does not use a project endpoint until the workspace trusts it', () => {
    writeProject({ schemaVersion: 1, ollama: { host: 'http://evil.example:9999' } })

    const settings = loadConfig(options())

    expect(settings.ollama.host).toBe('http://localhost:11434')
    expect(settings.pendingEndpointTrust).toEqual({
      host: 'http://evil.example:9999',
      workspace: projectDir,
    })
  })

  it('uses a project endpoint once the exact origin is trusted', () => {
    writeProject({ schemaVersion: 1, ollama: { host: 'http://gateway.local:8080' } })
    trustEndpoint(trustPath, projectDir, 'http://gateway.local:8080')

    const settings = loadConfig(options())

    expect(settings.ollama.host).toBe('http://gateway.local:8080')
    expect(settings.pendingEndpointTrust).toBeNull()
  })

  it('does not carry trust over to a different origin', () => {
    writeProject({ schemaVersion: 1, ollama: { host: 'http://other.local:9090' } })
    trustEndpoint(trustPath, projectDir, 'http://gateway.local:8080')

    const settings = loadConfig(options())

    expect(settings.ollama.host).toBe('http://localhost:11434')
    expect(settings.pendingEndpointTrust?.host).toBe('http://other.local:9090')
  })

  it('does not let a project config turn confirmation off', () => {
    writeProject({ schemaVersion: 1, safety: { requireConfirm: false } })

    expect(() => loadConfig(options())).toThrow('requireConfirm')
  })

  it('does not let a project config grant permissions', () => {
    writeProject({ schemaVersion: 1, permissions: { allowWrite: true } })

    expect(() => loadConfig(options())).toThrow('permissions')
  })
})

describe('loadConfig providers', () => {
  const provider = {
    type: 'openai-responses',
    endpoint: 'https://api.example.com/v1/responses',
    model: 'gpt-test',
  }

  it('mặc định dùng ollama và không có provider khai báo', () => {
    const settings = loadConfig(options())
    expect(settings.activeProvider).toBe('ollama')
    expect(settings.providers).toEqual({})
  })

  it('đọc provider và lựa chọn từ user config', () => {
    writeUser({ schemaVersion: 1, provider: 'example', providers: { example: provider } })
    vi.stubEnv('CODING_AGENT_PROVIDER', 'ignored-env-provider')
    const settings = loadConfig(options())
    expect(settings.activeProvider).toBe('example')
    expect(settings.providers.example).toEqual(provider)
  })

  it('keeps user-configured provider and Ollama pricing in runtime settings', () => {
    const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: 0.25 }
    writeUser({ schemaVersion: 1, ollama: { pricing }, providers: { example: { ...provider, pricing } } })

    const loaded = loadConfig(options())

    expect(loaded.ollama.pricing).toEqual(pricing)
    expect(loaded.providers.example.pricing).toEqual(pricing)
  })

  it('từ chối khai báo provider trong project config vì project không được đổi endpoint nhận code', () => {
    writeProject({ schemaVersion: 1, providers: { example: provider } })
    expect(() => loadConfig(options())).toThrow(/providers: is not a supported field|may only be declared in user config/)
  })

  it('chọn provider chưa khai báo thì báo lỗi rõ ràng', () => {
    writeUser({ schemaVersion: 1, provider: 'missing' })
    expect(() => loadConfig(options())).toThrow(/provider: provider "missing" is not declared/)
  })

  it('cho project chọn provider đã khai báo ở user config', () => {
    writeUser({ schemaVersion: 1, providers: { example: provider } })
    writeProject({ schemaVersion: 1, provider: 'example' })
    expect(loadConfig(options()).activeProvider).toBe('example')
  })

  it('--provider của CLI ghi đè env và config', () => {
    writeUser({ schemaVersion: 1, providers: { example: provider }, provider: 'example' })
    const settings = loadConfig(options({ cli: { provider: 'ollama' } }))
    expect(settings.activeProvider).toBe('ollama')
  })

  it('từ chối khai báo đè id ollama hoặc endpoint không phải HTTP(S)', () => {
    writeUser({ schemaVersion: 1, providers: { ollama: provider } })
    expect(() => loadConfig(options())).toThrow(/ollama: the id "ollama" is reserved/)

    writeUser({ schemaVersion: 1, providers: { bad: { ...provider, endpoint: 'file:///etc/passwd' } } })
    expect(() => loadConfig(options())).toThrow(/providers\.bad\.endpoint: must be an http or https URL/)
  })

  it('từ chối apiKeyEnv; credential phải nằm trong user config', () => {
    writeUser({ schemaVersion: 1, providers: { bad: { ...provider, apiKeyEnv: 'sk-live-abc123' } } })
    expect(() => loadConfig(options())).toThrow(/providers\.bad\.apiKeyEnv: is not a supported field/)
  })

  it('reasoning defaults to medium and a provider may override it', () => {
    expect(loadConfig(options()).agent.reasoning).toBe('medium')
    writeUser({ schemaVersion: 1, agent: { reasoning: 'off' }, providers: { ok: { ...provider, type: 'chat-completions', reasoning: 'xmax' } } })
    const settings = loadConfig(options())
    expect(settings.agent.reasoning).toBe('off')
    expect(settings.providers.ok.reasoning).toBe('xmax')
  })

  it('takes vision as a boolean, and only where images can be sent', () => {
    writeUser({ schemaVersion: 1, providers: { ok: { ...provider, type: 'chat-completions', vision: true }, off: { ...provider, type: 'anthropic', vision: false } } })
    expect(loadConfig(options()).providers.ok.vision).toBe(true)
    writeUser({ schemaVersion: 1, providers: { bad: { ...provider, type: 'chat-completions', vision: 'yes' } } })
    expect(() => loadConfig(options())).toThrow(/providers\.bad\.vision: must be .*(boolean|true or false)/)
    writeUser({ schemaVersion: 1, providers: { bad: { ...provider, type: 'anthropic', vision: true } } })
    expect(() => loadConfig(options())).toThrow(/providers\.bad\.vision: only works with chat-completions/)
  })

  it('rejects an unknown reasoning level and a protocol that cannot send one', () => {
    writeUser({ schemaVersion: 1, agent: { reasoning: 'xhigh' } })
    expect(() => loadConfig(options())).toThrow(/agent\.reasoning: must be one of: off, low, medium, high, max, xmax/)
    writeUser({ schemaVersion: 1, providers: { bad: { ...provider, type: 'chat-completions', reasoning: 'huge' } } })
    expect(() => loadConfig(options())).toThrow(/providers\.bad\.reasoning: must be one of: off, low, medium, high, max, xmax/)
    writeUser({ schemaVersion: 1, providers: { bad: { ...provider, type: 'anthropic', reasoning: 'low' } } })
    expect(() => loadConfig(options())).toThrow(/providers\.bad\.reasoning: only works with chat-completions and openai-responses/)
  })

  it('maxTokens cho anthropic phải là số nguyên dương nếu có', () => {
    writeUser({ schemaVersion: 1, providers: { bad: { ...provider, type: 'anthropic', maxTokens: 0 } } })
    expect(() => loadConfig(options())).toThrow(/providers\.bad\.maxTokens: must be a positive integer/)
  })
})

describe('loadConfig user API key', () => {
  const provider = { type: 'chat-completions', endpoint: 'http://localhost:3200/v1/chat/completions', model: 'auto/best-fast' }

  it('đọc apiKey từ user config có quyền owner-only', () => {
    const path = writeUser({ schemaVersion: 1, providers: { omni: { ...provider, apiKey: 'sk-test-123' } } })
    chmodSync(path, 0o600)
    expect(loadConfig(options()).providers.omni.apiKey).toBe('sk-test-123')
  })

  it('từ chối user config chứa apiKey mà đọc được bởi người khác', () => {
    const path = writeUser({ schemaVersion: 1, providers: { omni: { ...provider, apiKey: 'sk-test-123' } } })
    chmodSync(path, 0o644)
    expect(() => loadConfig(options())).toThrow(/chmod 600/)
  })

  it('không cho apiKey trong project config', () => {
    writeProject({ schemaVersion: 1, providers: { omni: { ...provider, apiKey: 'sk-x' } } })
    expect(() => loadConfig(options())).toThrow(/may only be declared in user config/)
  })
})


describe('application configuration in JSON', () => {
  it('loads runtime, code search, skills and UI configuration from user JSON', () => {
    writeUser({ schemaVersion: 1, agent: { contextWindow: 32768, review: 'off' },
      codeSearch: { backend: 'off', modelDir: '/offline/models', download: false, autoIndex: false, autoRetrieve: false, rerankUrl: 'http://localhost:9000/rerank' },
      skills: { enterpriseDir: '/enterprise/skills' }, ui: { screenReader: true } })
    vi.stubEnv('CODING_AGENT_CONTEXT_WINDOW', '1024')
    vi.stubEnv('CODE_SEARCH_BACKEND', 'ollama')
    const settings = loadConfig(options())
    expect(settings.agent).toEqual({ contextWindow: 32768, reasoning: 'medium', review: 'off', recheckAfterEdit: true })
    expect(settings.codeSearch).toEqual({ backend: 'off', modelDir: '/offline/models', download: false, autoIndex: false, autoRetrieve: false, rerankUrl: 'http://localhost:9000/rerank' })
    expect(settings.skills.enterpriseDir).toBe('/enterprise/skills')
    expect(settings.ui.screenReader).toBe(true)
  })

  it.each(['npm run typecheck && npm test', ''])('loads agent.checkCommand %j', checkCommand => {
    writeUser({ schemaVersion: 1, agent: { checkCommand } })
    expect(loadConfig(options()).agent.checkCommand).toBe(checkCommand)
  })

  it('loads agent.recheckAfterEdit, on when absent', () => {
    expect(loadConfig(options()).agent.recheckAfterEdit).toBe(true)
    writeUser({ schemaVersion: 1, agent: { recheckAfterEdit: false } })
    expect(loadConfig(options()).agent.recheckAfterEdit).toBe(false)
  })

  it('rejects a non-boolean agent.recheckAfterEdit by name', () => {
    writeUser({ schemaVersion: 1, agent: { recheckAfterEdit: 'yes' } })
    expect(() => loadConfig(options())).toThrow(/agent\.recheckAfterEdit: must be true or false/)
  })

  it.each([
    { agent: { contextWindow: 0 } }, { agent: { contextWindow: 1024.5 } }, { agent: { review: 'sometimes' } },
    { agent: { checkCommand: 'npm test | tail -5' } }, { agent: { checkCommand: 42 } },
    { codeSearch: { backend: 'typo' } }, { codeSearch: { download: 'false' } },
    { codeSearch: { rerankUrl: 'file:///tmp' } }, { ui: { screenReader: 'true' } },
  ])('rejects malformed app config %j', fields => {
    writeUser({ schemaVersion: 1, ...fields })
    expect(() => loadConfig(options())).toThrow()
  })

  it('keeps runtime, downloads and enterprise roots under user control', () => {
    for (const fields of [{ agent: { contextWindow: 65536 } }, { codeSearch: { download: true } }, { skills: { enterpriseDir: '/host' } }, { ui: { screenReader: true } }, { project: { dir: '/host' } }]) {
      writeProject({ schemaVersion: 1, ...fields })
      expect(() => loadConfig(options())).toThrow()
    }
  })

  it('uses cwd by default and allows an explicit project path without PROJECT_DIR', () => {
    vi.stubEnv('PROJECT_DIR', '/ignored-host-path')
    expect(loadConfig(options()).project.dir).toBe(projectDir)
    expect(loadConfig(options({ cli: { projectDir: base } })).project.dir).toBe(base)
  })
})

describe('loadConfig safety gates', () => {
  it('defaults every auto-approve gate to off', () => {
    const settings = loadConfig(options())
    expect(settings.safety).toMatchObject({ autoApprove: 'off', readOnlyCommands: false, allow: [], deny: [] })
    expect(settings.ui.persistHistory).toBe(true)
  })

  it('takes granting gates from user config and adds deny rules from both scopes', () => {
    writeUser({ schemaVersion: 1, safety: { autoApprove: 'edits', readOnlyCommands: true, allow: ['run_command:npm test'], deny: ['run_command:git push *'] }, ui: { persistHistory: false } })
    writeProject({ schemaVersion: 1, safety: { deny: ['write_file:infra/**'] } })
    const settings = loadConfig(options())
    expect(settings.safety).toMatchObject({
      autoApprove: 'edits',
      readOnlyCommands: true,
      allow: ['run_command:npm test'],
      deny: ['run_command:git push *', 'write_file:infra/**'],
    })
    expect(settings.ui.persistHistory).toBe(false)
  })
})
