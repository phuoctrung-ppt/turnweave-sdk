import { realpathSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isInsideWorkspace } from '../policy/engine.js'
import type { LspServerConfig } from './types.js'

export function workspacePath(root: string, path: string): string {
  if (!isInsideWorkspace(root, path)) throw new Error('LSP path outside workspace')
  return realpathSync(resolve(root, path))
}
export function workspaceUriPath(root: string, uri: string): string {
  const url = new URL(uri)
  if (url.protocol !== 'file:') throw new Error('LSP URI must use file: inside workspace')
  return workspacePath(root, fileURLToPath(url))
}
export const fileUri = (path: string): string => pathToFileURL(path).href
export function languageId(path: string): string {
  const extensions: Record<string, string> = { '.ts': 'typescript', '.tsx': 'typescriptreact', '.mts': 'typescript', '.cts': 'typescript', '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript', '.py': 'python', '.go': 'go', '.rs': 'rust', '.json': 'json' }
  return extensions[extname(path)] ?? extname(path).slice(1)
}
export function supportsPath(config: LspServerConfig, path: string): boolean {
  const id = languageId(path)
  return config.languages.includes(id) || config.languages.includes(id.replace(/react$/, ''))
}
