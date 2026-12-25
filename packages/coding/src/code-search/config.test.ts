import { afterEach, expect, it, vi } from 'vitest'
import { codeSearchConfig } from './config.js'
import { settings } from '../config/settings.js'

const source = () => ({
  project: { ...settings.project, ignore: ['vendor/**'] },
  ollama: { ...settings.ollama, host: 'http://localhost:11333', embedModel: 'fixture-embed' },
  codeSearch: { backend: 'embedded' as 'embedded' | 'ollama' | 'off', download: true, autoIndex: true, autoRetrieve: true },
})
afterEach(() => vi.unstubAllEnvs())

it('selects embedded CPU and model cache under the explicit config root', () => {
  const config = codeSearchConfig('/repo', source(), '/user/config')
  expect(config).toMatchObject({ workspaceRoot: '/repo', cacheRoot: '/user/config/code-index', ignore: ['vendor/**'] })
  expect(config.embedding).toEqual({ backend: 'embedded', modelRoot: '/user/config/models/multilingual-e5-small-761b726d', allowDownload: true })
})
it('resolves a relative offline model directory from config and applies download and rerank settings', () => {
  const config = codeSearchConfig('/repo', { ...source(), codeSearch: { ...source().codeSearch, modelDir: 'offline/e5', download: false, rerankUrl: 'http://localhost:1234/rerank' } }, '/user/config')
  expect(config.embedding).toMatchObject({ modelRoot: '/user/config/offline/e5', allowDownload: false })
  expect(config.rerankEndpoint).toBe('http://localhost:1234/rerank')
})
it('supports disabling embeddings or using configured Ollama embeddings', () => {
  const configured = source()
  configured.codeSearch.backend = 'off'
  expect(codeSearchConfig('/repo', configured, '/user/config').embedding).toBeUndefined()
  configured.codeSearch.backend = 'ollama'
  expect(codeSearchConfig('/repo', configured, '/user/config').embedding).toEqual({ backend: 'ollama', endpoint: 'http://localhost:11333', model: 'fixture-embed' })
})
it('ignores legacy code-search environment overrides', () => {
  vi.stubEnv('CODE_SEARCH_BACKEND', 'off')
  vi.stubEnv('CODE_SEARCH_MODEL_DIR', '/environment/models')
  vi.stubEnv('CODE_SEARCH_DOWNLOAD', 'false')
  vi.stubEnv('CODE_SEARCH_RERANK_URL', 'http://environment/rerank')
  const config = codeSearchConfig('/repo', source(), '/user/config')
  expect(config.embedding).toMatchObject({ backend: 'embedded', modelRoot: '/user/config/models/multilingual-e5-small-761b726d', allowDownload: true })
  expect(config.rerankEndpoint).toBeUndefined()
})
