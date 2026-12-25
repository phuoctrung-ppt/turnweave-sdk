import type { ModelMessage, ModelToolSpec } from '../contracts/model.ts'
import { BYTES_PER_TOKEN, TokenEstimate, imageTokens, sizeOf } from './compaction.ts'

/** What fills the next request, in tokens. The parts add up to `total`. How they share it is always an estimate, by their size. */
export interface ContextUsage {
  total: number
  instructions: number
  /** Name, description and schema of every tool, which go along with each request. */
  toolDefinitions: number
  /** What the user and the model wrote, summaries included. */
  images?: number
  conversation: number
  /** Names and arguments of the calls. */
  toolCalls: number
  toolResults: number
  /** `toolDefinitions` for each tool, in the order of the tools. */
  tools: Array<{ name: string; tokens: number }>
  /** What the parts were shared out with. Divide the bytes of a text by it to see what that text takes, such as a section of the instructions. */
  bytesPerToken: number
}

export function contextUsage(
  system: readonly ModelMessage[],
  specs: readonly ModelToolSpec[],
  messages: readonly ModelMessage[],
  known?: number,
): ContextUsage {
  const results = messages.filter(({ role }) => role === 'tool')
  const calls = messages.reduce(
    (size, message) => size + (message.role === 'assistant' && message.toolCalls ? Buffer.byteLength(JSON.stringify(message.toolCalls)) : 0),
    0,
  )
  const definitions = specs.map(spec => sizeOf([], [spec]))
  const imageSize = imageTokens(messages) * BYTES_PER_TOKEN
  const sizes = [sizeOf(system), sizeOf(messages) - calls - sizeOf(results) - imageSize, imageSize, calls, sizeOf(results), ...definitions]
  const size = sizes.reduce((sum, part) => sum + part, 0)
  const total = known ?? new TokenEstimate().of(size)
  // Rounding the running sum, not each part, keeps the parts equal to the total.
  let sum = 0
  const [instructions, conversation, images, toolCalls, toolResults, ...tools] = sizes.map(part => {
    const before = Math.round((total * sum) / (size || 1))
    sum += part
    return Math.round((total * sum) / (size || 1)) - before
  })
  return {
    ...(imageSize ? { images } : {}),
    total: size ? total : 0,
    bytesPerToken: size && total ? size / total : BYTES_PER_TOKEN,
    instructions,
    toolDefinitions: tools.reduce((all, tokens) => all + tokens, 0),
    conversation,
    toolCalls,
    toolResults,
    tools: tools.map((tokens, index) => ({ name: specs[index].name, tokens })),
  }
}
