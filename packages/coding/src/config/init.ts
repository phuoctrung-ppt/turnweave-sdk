import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { DEFAULT_EMBED_MODEL, DEFAULT_EXTENSIONS, DEFAULT_IGNORE, DEFAULT_MODEL, DEFAULT_OLLAMA_HOST } from './loader.js'

export interface InitResult {
  status: 'created' | 'exists'
  path: string
}

const TEMPLATE = {
  schemaVersion: 1,
  provider: 'ollama',
  ollama: { host: DEFAULT_OLLAMA_HOST, model: DEFAULT_MODEL, embedModel: DEFAULT_EMBED_MODEL },
  providers: {},
  project: { ignore: DEFAULT_IGNORE, extensions: DEFAULT_EXTENSIONS },
  safety: { requireConfirm: true },
  agent: { contextWindow: 1000000 },
  context: { promptCache: 'off', summaryTokens: 2000, recentTokens: 8000, llmSummary: false },
  codeSearch: { backend: 'embedded', download: true, autoIndex: true, autoRetrieve: true },
  skills: {},
  ui: { screenReader: false },
  // true: detect installed language servers (typescript-language-server, pyright, gopls, rust-analyzer).
  lsp: { enabled: false },
}

/** Create a sample user config. Never overwrites an existing file; the new file is owner-only because it may contain an apiKey. */
export function initUserConfig(path: string): InitResult {
  if (existsSync(path)) return { status: 'exists', path }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(TEMPLATE, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  return { status: 'created', path }
}
