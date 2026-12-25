import { randomUUID } from 'crypto'
import type { ToolCall } from '@turnweave/gateway'
export { type PendingToolCall, toToolCall } from '@turnweave/gateway'

/**
 * Accept a reply as a tool call only when the whole reply is one JSON tool call
 * (optionally wrapped in a code block). JSON inside prose or examples must not
 * be executed.
 */
export function parseToolCallFromText(text: string, toolNames: string[]): ToolCall[] {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed)
  const candidate = fenced ? fenced[1] : trimmed

  let parsed: any
  try {
    parsed = JSON.parse(candidate)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []

  // Some models emit "parameters" instead of "arguments".
  if (parsed.name && parsed.parameters && !parsed.arguments) {
    parsed.arguments = parsed.parameters
  }

  if (typeof parsed.name !== 'string' || !toolNames.includes(parsed.name)) return []
  if (!parsed.arguments || typeof parsed.arguments !== 'object') return []

  return [{
    id: randomUUID(),
    name: parsed.name,
    arguments: parsed.arguments as Record<string, unknown>,
  }]
}

