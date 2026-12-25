import { CONFIG_MESSAGES as MSG } from '../messages/config.js'
import { parseLspConfig } from '../lsp/config.js'
import type { ModelPricing } from '../providers/budget.js'
import { isEligibleCheckCommand } from '../verification/command-eligibility.js'

export const CONFIG_SCHEMA_VERSION = 1

import { ConfigError } from '@turnweave/gateway'
export { ConfigError }

export type ConfigScope = 'user' | 'project'

export const PROVIDER_TYPES = ['openai-responses', 'anthropic', 'gemini', 'chat-completions'] as const
export type ProviderType = typeof PROVIDER_TYPES[number]

/** `off` sends no level, so the model keeps its own default. */
export const REASONING_LEVELS = ['off', 'low', 'medium', 'high', 'max', 'xmax'] as const
export type ReasoningLevel = typeof REASONING_LEVELS[number]
export const DEFAULT_REASONING: ReasoningLevel = 'medium'
/** Protocols whose adapters can send a reasoning level. */
export const REASONING_PROTOCOLS = ['chat-completions', 'openai-responses'] as const satisfies readonly ProviderType[]

/** Protocols whose adapters can send images. */
export const VISION_PROTOCOLS = ['chat-completions'] as const satisfies readonly ProviderType[]

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return (REASONING_LEVELS as readonly unknown[]).includes(value)
}

export interface ProviderConfig {
  type: ProviderType
  endpoint: string
  model: string
  /** Only read from user config; project config may not declare providers. */
  apiKey?: string
  maxTokens?: number
  /** Overrides `agent.reasoning` for this provider. */
  reasoning?: ReasoningLevel
  /** Whether the model views images; unset tries and falls back to text when the server refuses. */
  vision?: boolean
  pricing?: ModelPricing
}

export const OLLAMA_PROVIDER_ID = 'ollama'

export interface CodeSearchSettings {
  backend: 'embedded' | 'ollama' | 'off'
  modelDir?: string
  download: boolean
  autoIndex: boolean
  autoRetrieve: boolean
  rerankUrl?: string
}

export interface ConfigFile {
  schemaVersion: typeof CONFIG_SCHEMA_VERSION
  provider?: string
  ollama?: { host?: string; model?: string; embedModel?: string; pricing?: ModelPricing }
  providers?: Record<string, ProviderConfig>
  project?: { dir?: string; ignore?: string[]; extensions?: string[] }
  safety?: {
    requireConfirm?: boolean
    /** User config only: 'edits' auto-approves file edits inside the workspace. */
    autoApprove?: 'off' | 'edits'
    /** User config only: auto-approve a fixed list of read-only commands. */
    readOnlyCommands?: boolean
    /** User config only: auto-approve rules, e.g. "run_command:npm test". */
    allow?: string[]
    /** Deny rules; project config may add to them. */
    deny?: string[]
  }
  agent?: { contextWindow?: number; /** When workspace changes get a review pass: `auto` (code changes), `always` or `off`. */ review?: 'auto' | 'always' | 'off'
    /** Checks the runtime runs itself before completion; detected from package.json when unset, off when empty. */
    checkCommand?: string
    /** Re-run a failed check after edits so the result is in the next request; on by default. */
    recheckAfterEdit?: boolean
    /** How much the model reasons before it answers, where the provider supports it; `medium` by default. */
    reasoning?: ReasoningLevel }
  context?: {
    promptCache?: 'off' | 'anthropic'
    summaryTokens?: number
    recentTokens?: number
    llmSummary?: boolean
  }
  codeSearch?: Partial<CodeSearchSettings>
  skills?: { enterpriseDir?: string }
  ui?: { screenReader?: boolean; theme?: 'clay' | 'nord' | 'catppuccin' | 'dracula'; /** Keep prompt history across sessions (prompts that look like secrets are never saved). */ persistHistory?: boolean; /** Own the whole screen and the mouse: click tool lines, scroll history in the app. */ fullscreen?: boolean }
  lsp?: { enabled?: boolean; servers?: Array<{ id: string; command: string; args: string[]; languages: string[] }> }
}

type Obj = Record<string, unknown>

const TOP_KEYS = ['schemaVersion', 'provider', 'ollama', 'providers', 'project', 'safety', 'agent', 'context', 'codeSearch', 'skills', 'ui', 'lsp']
const PROVIDER_KEYS = ['type', 'endpoint', 'model', 'apiKey', 'maxTokens', 'reasoning', 'vision', 'pricing']

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export function parseConfigFile(raw: unknown, file: string, scope: ConfigScope): ConfigFile {
  if (!isObject(raw)) throw new ConfigError(MSG.notObject(file))

  const errors: string[] = []
  const report = (path: string, reason: string) => errors.push(`${file}: ${path}: ${reason}`)

  checkKeys(raw, TOP_KEYS, '', report)
  if (raw.schemaVersion !== CONFIG_SCHEMA_VERSION) {
    report('schemaVersion', MSG.schemaVersion(CONFIG_SCHEMA_VERSION))
  }

  const ollama = section(raw, 'ollama', report)
  if (ollama) {
    checkKeys(ollama, ['host', 'model', 'embedModel', 'pricing'], 'ollama.', report)
    checkString(ollama, 'host', 'ollama.host', report, isHttpUrl, MSG.httpUrl)
    checkString(ollama, 'model', 'ollama.model', report)
    checkString(ollama, 'embedModel', 'ollama.embedModel', report)
    if (ollama.pricing !== undefined) {
      if (scope === 'project') report('ollama.pricing', MSG.userConfigOnly)
      validatePricing(ollama.pricing, 'ollama.pricing', report)
    }
  }

  if (raw.provider !== undefined) checkString(raw, 'provider', 'provider', report)

  if (raw.providers !== undefined) {
    if (scope === 'project') {
      report('providers', MSG.providersUserOnly)
    } else {
      validateProviders(raw.providers, report)
    }
  }

  const project = section(raw, 'project', report)
  if (project) {
    checkKeys(project, ['dir', 'ignore', 'extensions'], 'project.', report)
    checkString(project, 'dir', 'project.dir', report)
    if (scope === 'project' && project.dir !== undefined) report('project.dir', MSG.projectDirUserOnly)
    checkStringArray(project, 'ignore', 'project.ignore', report)
    checkStringArray(project, 'extensions', 'project.extensions', report)
  }

  const safety = section(raw, 'safety', report)
  if (safety) {
    checkKeys(safety, ['requireConfirm', 'autoApprove', 'readOnlyCommands', 'allow', 'deny'], 'safety.', report)
    if (safety.requireConfirm !== undefined && typeof safety.requireConfirm !== 'boolean') {
      report('safety.requireConfirm', MSG.boolean)
    } else if (scope === 'project' && safety.requireConfirm === false) {
      report('safety.requireConfirm', MSG.projectConfirmOnly)
    }
    checkString(safety, 'autoApprove', 'safety.autoApprove', report, value => ['off', 'edits'].includes(value), MSG.autoApproveMode)
    if (safety.readOnlyCommands !== undefined && typeof safety.readOnlyCommands !== 'boolean') report('safety.readOnlyCommands', MSG.boolean)
    checkStringArray(safety, 'allow', 'safety.allow', report)
    checkStringArray(safety, 'deny', 'safety.deny', report)
    for (const key of ['allow', 'deny']) {
      const rules = safety[key]
      if (Array.isArray(rules) && rules.some(rule => typeof rule === 'string' && !isPermissionRule(rule))) report(`safety.${key}`, MSG.permissionRule)
    }
    // A cloned repository must not be able to grant itself unattended writes or commands.
    if (scope === 'project') {
      if (safety.autoApprove !== undefined && safety.autoApprove !== 'off') report('safety.autoApprove', MSG.userConfigOnly)
      if (safety.readOnlyCommands === true) report('safety.readOnlyCommands', MSG.userConfigOnly)
      if (safety.allow !== undefined) report('safety.allow', MSG.userConfigOnly)
    }
  }

  const agent = section(raw, 'agent', report)
  if (agent) {
    checkKeys(agent, ['contextWindow', 'review', 'checkCommand', 'recheckAfterEdit', 'reasoning'], 'agent.', report)
    checkString(agent, 'checkCommand', 'agent.checkCommand', report, value => value === '' || isEligibleCheckCommand(value), 'must be empty or a plain check command such as "npm run typecheck && npm test"')
    if (agent.recheckAfterEdit !== undefined && typeof agent.recheckAfterEdit !== 'boolean') report('agent.recheckAfterEdit', MSG.boolean)
    if (agent.reasoning !== undefined && !isReasoningLevel(agent.reasoning)) report('agent.reasoning', MSG.reasoningLevel(REASONING_LEVELS.join(', ')))
    checkString(agent, 'review', 'agent.review', report, value => ['auto', 'always', 'off'].includes(value), 'must be "auto", "always" or "off"')
    if (agent.contextWindow !== undefined && (!Number.isSafeInteger(agent.contextWindow) || (agent.contextWindow as number) < 1024)) report('agent.contextWindow', MSG.contextWindow)
  }
  const context = section(raw, 'context', report)
  if (context) {
    checkKeys(context, ['promptCache', 'summaryTokens', 'recentTokens', 'llmSummary'], 'context.', report)
    checkString(context, 'promptCache', 'context.promptCache', report, value => ['off', 'anthropic'].includes(value), 'must be "off" or "anthropic"')
    for (const key of ['summaryTokens', 'recentTokens']) {
      const value = context[key]
      if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 1)) {
        report(`context.${key}`, MSG.positiveInteger)
      }
    }
    if (context.llmSummary !== undefined && typeof context.llmSummary !== 'boolean') {
      report('context.llmSummary', MSG.boolean)
    }
    if (scope === 'project') report('context', MSG.userConfigOnly)
  }
  const search = section(raw, 'codeSearch', report)
  if (search) {
    checkKeys(search, ['backend', 'modelDir', 'download', 'autoIndex', 'autoRetrieve', 'rerankUrl'], 'codeSearch.', report)
    checkString(search, 'backend', 'codeSearch.backend', report, value => ['embedded', 'ollama', 'off'].includes(value), MSG.backend)
    checkString(search, 'modelDir', 'codeSearch.modelDir', report)
    checkString(search, 'rerankUrl', 'codeSearch.rerankUrl', report, isHttpUrl, MSG.httpUrl)
    for (const key of ['download', 'autoIndex', 'autoRetrieve']) if (search[key] !== undefined && typeof search[key] !== 'boolean') report(`codeSearch.${key}`, MSG.boolean)
  }
  const skills = section(raw, 'skills', report)
  if (skills) {
    checkKeys(skills, ['enterpriseDir'], 'skills.', report)
    checkString(skills, 'enterpriseDir', 'skills.enterpriseDir', report)
  }
  const ui = section(raw, 'ui', report)
  if (ui) {
    checkKeys(ui, ['screenReader', 'theme', 'persistHistory', 'fullscreen'], 'ui.', report)
    if (ui.screenReader !== undefined && typeof ui.screenReader !== 'boolean') report('ui.screenReader', MSG.boolean)
    if (ui.persistHistory !== undefined && typeof ui.persistHistory !== 'boolean') report('ui.persistHistory', MSG.boolean)
    if (ui.fullscreen !== undefined && typeof ui.fullscreen !== 'boolean') report('ui.fullscreen', MSG.boolean)
    if (ui.theme !== undefined && (typeof ui.theme !== 'string' || !['clay', 'nord', 'catppuccin', 'dracula'].includes(ui.theme))) report('ui.theme', MSG.unsupportedField)
  }
  const lsp = section(raw, 'lsp', report)
  if (lsp) {
    // parseLspConfig owns value rules (shared with runtime); the schema only rejects unknown keys.
    try { parseLspConfig(lsp) } catch (error) { report('lsp', error instanceof Error ? error.message : String(error)) }
    checkKeys(lsp, ['enabled', 'servers'], 'lsp.', report)
    if (Array.isArray(lsp.servers)) for (const s of lsp.servers) {
      if (isObject(s)) checkKeys(s, ['id', 'command', 'args', 'languages'], 'lsp.servers[].', report)
    }
  }
  if (scope === 'project') for (const key of ['agent', 'context', 'codeSearch', 'skills', 'ui', 'lsp']) {
    if (raw[key] !== undefined) report(key, MSG.userConfigOnly)
  }

  if (errors.length > 0) throw new ConfigError(errors.join('\n'))
  return raw as unknown as ConfigFile
}

function validateProviders(value: unknown, report: (path: string, reason: string) => void): void {
  if (!isObject(value)) {
    report('providers', MSG.providersObject)
    return
  }
  for (const [id, entry] of Object.entries(value)) {
    const base = `providers.${id}`
    if (id === OLLAMA_PROVIDER_ID) {
      report(base, MSG.ollamaReserved)
      continue
    }
    if (!isObject(entry)) {
      report(base, MSG.providersObject)
      continue
    }
    checkKeys(entry, PROVIDER_KEYS, `${base}.`, report)
    if (typeof entry.type !== 'string' || !(PROVIDER_TYPES as readonly string[]).includes(entry.type)) {
      report(`${base}.type`, MSG.providerType(PROVIDER_TYPES.join(', ')))
    }
    checkString(entry, 'endpoint', `${base}.endpoint`, report, isHttpUrl, MSG.httpUrl)
    checkString(entry, 'model', `${base}.model`, report)
    checkString(entry, 'apiKey', `${base}.apiKey`, report)
    if (entry.maxTokens !== undefined && (!Number.isSafeInteger(entry.maxTokens) || (entry.maxTokens as number) < 1)) {
      report(`${base}.maxTokens`, MSG.positiveInteger)
    }
    if (entry.reasoning !== undefined) {
      if (!isReasoningLevel(entry.reasoning)) report(`${base}.reasoning`, MSG.reasoningLevel(REASONING_LEVELS.join(', ')))
      else if (!(REASONING_PROTOCOLS as readonly unknown[]).includes(entry.type)) report(`${base}.reasoning`, MSG.onlyProtocols(REASONING_PROTOCOLS.join(' and ')))
    }
    if (entry.vision !== undefined) {
      if (typeof entry.vision !== 'boolean') report(`${base}.vision`, MSG.boolean)
      else if (entry.vision && !(VISION_PROTOCOLS as readonly unknown[]).includes(entry.type)) report(`${base}.vision`, MSG.onlyProtocols(VISION_PROTOCOLS.join(' and ')))
    }
    if (entry.pricing !== undefined) validatePricing(entry.pricing, `${base}.pricing`, report)
  }
}

function validatePricing(value: unknown, path: string, report: (path: string, reason: string) => void): void {
  if (!isObject(value)) {
    report(path, MSG.object)
    return
  }
  const fields = ['inputUsdPerMillion', 'outputUsdPerMillion', 'cacheReadUsdPerMillion', 'cacheWriteUsdPerMillion']
  checkKeys(value, fields, `${path}.`, report)
  for (const field of fields) {
    const price = value[field]
    if (price === undefined && (field === 'inputUsdPerMillion' || field === 'outputUsdPerMillion')) {
      report(`${path}.${field}`, 'must be a non-negative finite USD price per million tokens')
    } else if (price !== undefined && (typeof price !== 'number' || !Number.isFinite(price) || price < 0)) {
      report(`${path}.${field}`, 'must be a non-negative finite USD price per million tokens')
    }
  }
}

/** `tool` or `tool:pattern`, with a non-empty tool name made of word characters, `-`, `.` or `*`. */
function isPermissionRule(rule: string): boolean {
  const index = rule.indexOf(':')
  const tool = (index < 0 ? rule : rule.slice(0, index)).trim()
  const pattern = index < 0 ? undefined : rule.slice(index + 1).trim()
  return /^[\w.*-]+$/.test(tool) && (pattern === undefined || pattern !== '')
}

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function section(parent: Obj, key: string, report: (path: string, reason: string) => void): Obj | undefined {
  const value = parent[key]
  if (value === undefined) return undefined
  if (!isObject(value)) {
    report(key, MSG.object)
    return undefined
  }
  return value
}

function checkKeys(obj: Obj, allowed: string[], prefix: string, report: (path: string, reason: string) => void): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) report(`${prefix}${key}`, MSG.unsupportedField)
  }
}

function checkString(
  obj: Obj,
  key: string,
  path: string,
  report: (path: string, reason: string) => void,
  valid: (value: string) => boolean = value => value.trim() !== '',
  reason: string = MSG.nonEmptyString,
): void {
  const value = obj[key]
  if (value === undefined) return
  if (typeof value !== 'string' || !valid(value)) report(path, reason)
}

function checkStringArray(obj: Obj, key: string, path: string, report: (path: string, reason: string) => void): void {
  const value = obj[key]
  if (value === undefined) return
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    report(path, MSG.stringArray)
  }
}
