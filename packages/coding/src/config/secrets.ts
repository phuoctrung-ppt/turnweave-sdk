import { ConfigError } from './schema.js'
import { CONFIG_MESSAGES as MSG } from '../messages/config.js'

// API keys always come from an environment variable referenced by name; values are never stored in config files.
export function resolveSecret(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]
  if (value === undefined || value.trim() === '') {
    throw new ConfigError(MSG.envNotSet(name))
  }
  return value
}

export function redact(text: string, secrets: string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret !== '') out = out.split(secret).join('[REDACTED]')
  }
  return out
}
