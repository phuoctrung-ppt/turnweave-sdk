import { join, resolve } from 'node:path'
import { settings, userConfigDir, type AppSettings } from '../config/settings.js'
import type { CodeSearchConfig } from './types.js'

export function codeSearchConfig(
  workspaceRoot = settings.project.dir,
  source: Pick<AppSettings, 'codeSearch' | 'ollama' | 'project'> = settings,
  configRoot = userConfigDir(),
): CodeSearchConfig {
  const { backend, modelDir, download, rerankUrl } = source.codeSearch
  return {
    workspaceRoot,
    cacheRoot: join(configRoot, 'code-index'),
    ignore: source.project.ignore,
    ...(backend === 'off' ? {} : { embedding: backend === 'ollama'
      ? { backend: 'ollama' as const, endpoint: source.ollama.host, model: source.ollama.embedModel }
      : { backend: 'embedded' as const, modelRoot: modelDir ? resolve(configRoot, modelDir) : join(configRoot, 'models', 'multilingual-e5-small-761b726d'), allowDownload: download } }),
    ...(rerankUrl && { rerankEndpoint: rerankUrl }),
  }
}
