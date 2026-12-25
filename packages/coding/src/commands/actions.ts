import type { CommandOutput } from './registry.js'

export function commandFeedback(output: CommandOutput | null): { kind: 'system' | 'error'; text: string } | undefined {
  if (!output || output.kind === 'exit') return undefined
  return { kind: output.kind === 'error' ? 'error' : 'system', text: output.text }
}
