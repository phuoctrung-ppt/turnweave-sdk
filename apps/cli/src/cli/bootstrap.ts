import { bootstrapSettings } from '@turnweave/coding'
import type { CliOverrides } from '@turnweave/coding'

/** Global flags read before any module touches settings; a value after --prompt is never a flag. */
export function parseBootstrapFlags(args: string[]): CliOverrides {
  const result: CliOverrides = {}
  const valued = new Set(['--config-dir', '--project', '--provider', '--ollama-host', '--model', '--prompt', '--path', '--limit'])
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break
    const separator = args[i].indexOf('=')
    const name = separator < 0 ? args[i] : args[i].slice(0, separator)
    if (!valued.has(name)) continue
    const value = separator < 0 ? args[++i] : args[i].slice(separator + 1)
    if (value === undefined) continue // Commander reports missing values.
    if (name === '--config-dir') result.configDir = value
    else if (name === '--project') result.projectDir = value
    else if (name === '--provider') result.provider = value
    else if (name === '--model') result.ollama = { ...result.ollama, model: value }
    else if (name === '--ollama-host') result.ollama = { ...result.ollama, host: value }
  }
  return result
}

bootstrapSettings(parseBootstrapFlags(process.argv.slice(2)))
