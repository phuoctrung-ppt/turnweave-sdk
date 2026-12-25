import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockOllama } from '@turnweave/coding/providers/ollama.test-support.js'

it('runs the real headless CLI using JSON config despite conflicting environment and .env settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ollama-cli-'))
  const mock = await startMockOllama()
  try {
    const configDir = join(root, 'config')
    await mkdir(configDir)
    await writeFile(join(configDir, 'config.json'), JSON.stringify({ schemaVersion: 1, provider: 'ollama',
      ollama: { host: mock.endpoint, model: 'fake' },
      codeSearch: { backend: 'off', autoIndex: false, autoRetrieve: false, download: false } }))
    await writeFile(join(root, '.env'), 'OLLAMA_HOST=http://127.0.0.1:1\nOLLAMA_MODEL=wrong-dotenv-model\n')
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../index.ts', import.meta.url)), '--config-dir', configDir, '--prompt', 'hello mock'], {
      cwd: root, timeout: 15000,
      env: {
        PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: root,
        CODING_AGENT_CONFIG_DIR: join(root, 'ignored-config'), CODING_AGENT_PROVIDER: 'wrong-env-provider',
        OLLAMA_HOST: 'http://127.0.0.1:1', OLLAMA_MODEL: 'wrong-env-model', PROJECT_DIR: '/wrong-env-project',
        CODE_SEARCH_BACKEND: 'invalid-env-backend',
      },
    })
    const events = stdout.trim().split('\n').map(line => JSON.parse(line))
    expect(events).toContainEqual({ type: 'text-delta', text: 'Mock Ollama response' })
    expect(events).toContainEqual({ type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } })
    expect(events.at(-1)).toEqual({ type: 'done', exitCode: 0 })
    expect(mock.requests).toHaveLength(2)
    expect(mock.requests[0]).toEqual(expect.objectContaining({
      method: 'POST', path: '/api/chat',
      body: expect.objectContaining({ model: 'fake', stream: true, messages: expect.arrayContaining([{ role: 'user', content: 'hello mock' }]) }),
    }))
  } finally { await mock.close(); await rm(root, { recursive: true, force: true }) }
}, 20000)
