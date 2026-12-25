import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { ConfigError } from './schema.js'
import { CONFIG_MESSAGES as MSG } from '../messages/config.js'

// Trust decisions are stored in the user's config directory, not in the repo.
// Trust is scoped to (workspace, endpoint origin): changing host or port requires trusting again.

export interface TrustStore {
  schemaVersion: 1
  workspaces: Record<string, { endpoints: string[] }>
}

export function loadTrustStore(path: string): TrustStore {
  if (!existsSync(path)) return { schemaVersion: 1, workspaces: {} }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (err) {
    throw new ConfigError(MSG.trustReadFailed(path, String(err)))
  }

  const valid = typeof parsed === 'object' && parsed !== null
    && (parsed as { schemaVersion?: unknown }).schemaVersion === 1
    && typeof (parsed as { workspaces?: unknown }).workspaces === 'object'
  if (!valid) throw new ConfigError(MSG.trustInvalidSchema(path))

  return parsed as TrustStore
}

export function isEndpointTrusted(store: TrustStore, workspace: string, endpoint: string): boolean {
  const entry = store.workspaces[workspaceKey(workspace)]
  return entry?.endpoints.includes(originOf(endpoint)) ?? false
}

export function trustEndpoint(path: string, workspace: string, endpoint: string): void {
  const store = loadTrustStore(path)
  const key = workspaceKey(workspace)
  const entry = store.workspaces[key] ?? { endpoints: [] }
  const origin = originOf(endpoint)
  if (!entry.endpoints.includes(origin)) entry.endpoints.push(origin)
  store.workspaces[key] = entry

  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(store, null, 2) + '\n', 'utf-8')
}

function workspaceKey(workspace: string): string {
  const absolute = resolve(workspace)
  return existsSync(absolute) ? realpathSync(absolute) : absolute
}

function originOf(endpoint: string): string {
  return new URL(endpoint).origin
}
