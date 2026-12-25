import { homedir } from 'os'
import { join, resolve } from 'path'
import { loadConfig, type CliOverrides, type Settings } from './loader.js'
import { CONFIG_MESSAGES as MSG } from '../messages/config.js'

const defaultConfigDir = () => join(homedir(), '.config', 'keelson')
let initial: CliOverrides = {}
let configDirectory = defaultConfigDir()
let loaded: AppSettings | undefined

/**
 * Hosts call this before anything reads settings: the config root, the project
 * and model flags. The SDK never reads the host's command-line arguments itself.
 */
export function bootstrapSettings(overrides: CliOverrides): void {
  initial = overrides
  configDirectory = overrides.configDir !== undefined ? resolve(overrides.configDir) : defaultConfigDir()
  loaded = undefined
}

export function userConfigDir(): string { return configDirectory }
export function trustStorePath(): string { return join(userConfigDir(), 'trust.json') }
export type AppSettings = Settings

function resolveSettings(cli: CliOverrides): AppSettings {
  return loadConfig({ cwd: process.cwd(), userConfigDir: userConfigDir(), trustStorePath: trustStorePath(), cli })
}

function current(): AppSettings {
  return loaded ??= resolveSettings(initial)
}

/**
 * Shared settings, loaded on first access rather than at import, so commands
 * that do not need a valid configuration (help, config path/init) still run
 * when the configuration file is broken.
 */
export const settings: AppSettings = new Proxy({} as AppSettings, {
  get: (_target, key) => Reflect.get(current(), key),
  set: (_target, key, value) => Reflect.set(current(), key, value),
  has: (_target, key) => Reflect.has(current(), key),
  ownKeys: () => Reflect.ownKeys(current()),
  getOwnPropertyDescriptor: (_target, key) => Reflect.getOwnPropertyDescriptor(current(), key),
  defineProperty: (_target, key, descriptor) => Reflect.defineProperty(current(), key, descriptor),
  deleteProperty: (_target, key) => Reflect.deleteProperty(current(), key),
})

/** Select the configuration root without loading the configuration in it. */
export function setConfigDir(dir: string | undefined): void {
  if (dir === undefined) return
  const next = resolve(dir)
  if (next !== configDirectory) loaded = undefined
  configDirectory = next
}

/** Update shared settings only after validating the entire new configuration. */
export function applyCliOverrides(cli: CliOverrides): void {
  const previous = configDirectory
  if (cli.configDir !== undefined) configDirectory = resolve(cli.configDir)
  let next: AppSettings
  try { next = resolveSettings(cli) } catch (error) { configDirectory = previous; throw error }
  if (!loaded) { loaded = next; return }
  const settings = loaded
  Object.assign(settings.ollama, next.ollama)
  settings.activeProvider = next.activeProvider
  settings.providers = next.providers
  Object.assign(settings.project, next.project)
  Object.assign(settings.safety, next.safety)
  Object.assign(settings.agent, next.agent)
  Object.assign(settings.context, next.context)
  settings.codeSearch = next.codeSearch
  settings.skills = next.skills
  settings.ui = next.ui
  settings.lsp = next.lsp
  settings.pendingEndpointTrust = next.pendingEndpointTrust
}

export function printSettings(): void {
  console.log(`  model      : ${settings.ollama.model}`)
  console.log(`  host       : ${settings.ollama.host}`)
  console.log(`  project    : ${settings.project.dir}`)
  console.log(`  confirm    : ${settings.safety.requireConfirm}`)
  if (settings.pendingEndpointTrust) {
    const { host, workspace } = settings.pendingEndpointTrust
    console.log(MSG.pendingTrustProposal(host, workspace))
    console.log(MSG.pendingTrustHint(host))
  }
}
