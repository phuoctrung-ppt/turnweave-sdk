import { existsSync, readFileSync, statSync } from 'fs'
import { join, resolve } from 'path'
import { ConfigError, DEFAULT_REASONING, OLLAMA_PROVIDER_ID, isHttpUrl, parseConfigFile, type ConfigFile, type ProviderConfig, type CodeSearchSettings, type ReasoningLevel } from './schema.js'
import { isEndpointTrusted, loadTrustStore } from './trust.js'
import { CONFIG_MESSAGES as MSG } from '../messages/config.js'

export const DEFAULT_OLLAMA_HOST = 'http://localhost:11434'
export const DEFAULT_MODEL = 'fullstack-dev'
export const DEFAULT_EMBED_MODEL = 'nomic-embed-text'
export const DEFAULT_IGNORE = [
  'node_modules', 'dist', '.git', 'data', '.next', 'build',
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
]
export const DEFAULT_EXTENSIONS = ['.ts', '.tsx', '.md', '.sql']

export interface CliOverrides {
  ollama?: { host?: string; model?: string }
  provider?: string
  projectDir?: string
  configDir?: string
}

export interface LoadOptions {
  cwd: string
  userConfigDir: string
  trustStorePath: string
  cli?: CliOverrides
}

export interface Settings {
  activeProvider: string
  providers: Record<string, ProviderConfig>
  ollama: { host: string; model: string; embedModel: string; pricing?: ProviderConfig['pricing'] }
  project: { dir: string; ignore: string[]; extensions: string[] }
  safety: {
    requireConfirm: boolean
    autoApprove: 'off' | 'edits'
    readOnlyCommands: boolean
    allow: string[]
    deny: string[]
  }
  agent: { contextWindow: number; review: 'auto' | 'always' | 'off'; checkCommand?: string; recheckAfterEdit: boolean; reasoning: ReasoningLevel }
  context: {
    promptCache: 'off' | 'anthropic'
    summaryTokens: number
    recentTokens: number
    llmSummary: boolean
  }
  codeSearch: CodeSearchSettings
  skills: { enterpriseDir?: string }
  ui: { screenReader: boolean; theme?: 'clay' | 'nord' | 'catppuccin' | 'dracula'; persistHistory: boolean; fullscreen: boolean }
  lsp: { enabled: boolean; servers: Array<{ id: string; command: string; args: string[]; languages: string[] }> }
  // Endpoint proposed by project config but not trusted yet; it must not be used until trusted.
  pendingEndpointTrust: { host: string; workspace: string } | null
}

// CLI > permitted project config > user config > defaults. Never read application env.
export function loadConfig(options: LoadOptions): Settings {
  const { cli = {} } = options
  const user = readConfigFile(join(options.userConfigDir, 'config.json'), 'user')
  const projectDir = cli.projectDir !== undefined ? resolve(options.cwd, cli.projectDir)
    : user?.project?.dir ? resolve(options.userConfigDir, user.project.dir) : resolve(options.cwd)
  const project = readConfigFile(join(projectDir, '.keelson', 'config.json'), 'project')

  const cliHost = validateEndpoint(cli.ollama?.host, '--ollama-host option')

  let pendingEndpointTrust: Settings['pendingEndpointTrust'] = null
  let projectHost: string | undefined
  const proposedHost = project?.ollama?.host
  if (proposedHost !== undefined) {
    const trusted = isEndpointTrusted(loadTrustStore(options.trustStorePath), projectDir, proposedHost)
    if (trusted) {
      projectHost = proposedHost
    } else if (cliHost === undefined) {
      pendingEndpointTrust = { host: proposedHost, workspace: projectDir }
    }
  }

  const providers = user?.providers ?? {}
  const activeProvider = cli.provider ?? project?.provider ?? user?.provider ?? OLLAMA_PROVIDER_ID
  if (activeProvider !== OLLAMA_PROVIDER_ID && !Object.hasOwn(providers, activeProvider)) {
    throw new ConfigError(MSG.providerNotDeclared(activeProvider))
  }

  return {
    activeProvider,
    providers: structuredClone(providers),
    ollama: {
      host: cliHost ?? projectHost ?? user?.ollama?.host ?? DEFAULT_OLLAMA_HOST,
      model: cli.ollama?.model ?? project?.ollama?.model ?? user?.ollama?.model ?? DEFAULT_MODEL,
      embedModel: project?.ollama?.embedModel ?? user?.ollama?.embedModel ?? DEFAULT_EMBED_MODEL,
      pricing: user?.ollama?.pricing,
    },
    project: {
      dir: projectDir,
      ignore: project?.project?.ignore ?? user?.project?.ignore ?? DEFAULT_IGNORE,
      extensions: project?.project?.extensions ?? user?.project?.extensions ?? DEFAULT_EXTENSIONS,
    },
    safety: {
      requireConfirm: project?.safety?.requireConfirm ?? user?.safety?.requireConfirm ?? true,
      // Gates that grant permission come only from user config; deny rules from both scopes add up.
      autoApprove: user?.safety?.autoApprove ?? 'off',
      readOnlyCommands: user?.safety?.readOnlyCommands ?? false,
      allow: [...(user?.safety?.allow ?? [])],
      deny: [...(user?.safety?.deny ?? []), ...(project?.safety?.deny ?? [])],
    },
    agent: { contextWindow: user?.agent?.contextWindow ?? 1000000, review: user?.agent?.review ?? 'auto', recheckAfterEdit: user?.agent?.recheckAfterEdit ?? true, reasoning: user?.agent?.reasoning ?? DEFAULT_REASONING,
      ...(user?.agent?.checkCommand !== undefined && { checkCommand: user.agent.checkCommand }) },
    context: {
      promptCache: user?.context?.promptCache ?? 'off',
      summaryTokens: user?.context?.summaryTokens ?? 2000,
      recentTokens: user?.context?.recentTokens ?? 8000,
      llmSummary: user?.context?.llmSummary ?? false,
    },
    codeSearch: { backend: 'embedded', download: true, autoIndex: true, autoRetrieve: true, ...user?.codeSearch },
    skills: { ...user?.skills },
    ui: { screenReader: user?.ui?.screenReader ?? false, theme: user?.ui?.theme ?? 'clay', persistHistory: user?.ui?.persistHistory ?? true, fullscreen: user?.ui?.fullscreen ?? true },
    lsp: { enabled: user?.lsp?.enabled ?? false, servers: user?.lsp?.servers ?? [] },
    pendingEndpointTrust,
  }
}

function readConfigFile(path: string, scope: 'user' | 'project'): ConfigFile | undefined {
  if (!existsSync(path)) return undefined

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (err) {
    throw new ConfigError(MSG.invalidJson(path, String(err)))
  }
  const parsed = parseConfigFile(raw, path, scope)
  const holdsKey = Object.values(parsed.providers ?? {}).some(provider => provider.apiKey !== undefined)
  if (holdsKey && (statSync(path).mode & 0o077) !== 0) {
    throw new ConfigError(MSG.apiKeyPermissions(path))
  }
  return parsed
}

function validateEndpoint(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined
  if (!isHttpUrl(value)) throw new ConfigError(MSG.invalidEndpoint(label, value))
  return value
}
