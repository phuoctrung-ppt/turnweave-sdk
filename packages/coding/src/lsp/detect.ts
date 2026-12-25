import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { LspConfig } from './config.js'
import type { LspServerConfig } from './types.js'

/**
 * Language servers Keelson can start without configuration. Order is the
 * order they are reported in. Only executables on the user's PATH are used:
 * project folders such as node_modules/.bin are never searched, so a cloned
 * repository cannot plant a server. Every start still needs approval.
 */
const KNOWN_SERVERS: ReadonlyArray<{ id: string; executable: string; args: string[]; languages: string[] }> = [
  { id: 'typescript', executable: 'typescript-language-server', args: ['--stdio'], languages: ['typescript', 'javascript'] },
  { id: 'python', executable: 'pyright-langserver', args: ['--stdio'], languages: ['python'] },
  { id: 'go', executable: 'gopls', args: [], languages: ['go'] },
  { id: 'rust', executable: 'rust-analyzer', args: [], languages: ['rust'] },
]

export interface DetectOptions {
  /** The PATH value to search; entries that are empty or relative are skipped. */
  path: string | undefined
  platform: NodeJS.Platform
}

function findExecutable(name: string, options: DetectOptions): string | undefined {
  const directories = (options.path ?? '').split(delimiter).filter(entry => entry && isAbsolute(entry))
  const names = options.platform === 'win32' ? ['.exe', '.cmd', '.bat'].map(ext => name + ext) : [name]
  for (const directory of directories) {
    for (const candidate of names) {
      const file = join(directory, candidate)
      try {
        if (!statSync(file).isFile()) continue
        if (options.platform !== 'win32') accessSync(file, constants.X_OK)
        return file
      } catch { /* not here */ }
    }
  }
  return undefined
}

/** Known language servers installed on PATH, with absolute commands. */
export function detectLspServers(options: DetectOptions): LspServerConfig[] {
  const found: LspServerConfig[] = []
  for (const server of KNOWN_SERVERS) {
    const command = findExecutable(server.executable, options)
    if (command) found.push({ id: server.id, command, args: [...server.args], languages: [...server.languages] })
  }
  return found
}

/** Servers a session should use: explicit config wins; `enabled` alone means detect. */
export function resolveLspServers(config: LspConfig, options: DetectOptions = { path: process.env.PATH, platform: process.platform }): LspServerConfig[] {
  if (!config.enabled) return []
  return config.servers.length > 0 ? config.servers : detectLspServers(options)
}
