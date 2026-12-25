import { AGENT_MESSAGES as MSG } from '../messages/agent.ts'
import type { ToolOutput, ToolResult } from '../tools/tool.ts'

export function toResult(name: string, output: ToolOutput): ToolResult {
  if (typeof output === 'string') return { content: output }
  if (typeof output?.content !== 'string') throw new TypeError(MSG.toolResultNotText(name))
  const { content, data, isError } = output
  return { content, ...(data !== undefined && { data }), ...(isError === true && { isError }) }
}
