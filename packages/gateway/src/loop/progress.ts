import type { ToolCall, ModelMessage } from '../contracts/model.ts'
import type { ToolResult } from '../tools/tool.ts'
import { LOOP_MESSAGES as MSG } from '../messages/loop.ts'
import type { LoopState } from './loop.ts'

/** With this part of a limit left, the model hears of it. */
const LOW = 0.2
/** The same result this often is worth a remark, and then the call is refused once. */
const REPEATING = 3
const WITHDRAWN = 5
const WANDERING = 12

/** Why this call is not run, because it has shown the same too often. The next attempt may run again. */
export async function withdraw(state: LoopState, call: ToolCall): Promise<string | undefined> {
  const known = state.repeats[await signature(call)]
  if (!known || known.count < WITHDRAWN) return undefined
  known.count = REPEATING - 1
  return MSG.withdrawn(call.name)
}

export async function countRepeat(state: LoopState, call: ToolCall, { content }: ToolResult): Promise<void> {
  const key = await signature(call)
  const result = await hash(content)
  // Work goes on, so the answers held back before do not count any more.
  if (!state.repeats[key]) state.rejections = 0
  const count = state.repeats[key]?.result === result ? state.repeats[key].count + 1 : 1
  state.repeats[key] = { result, count }
  if (count >= REPEATING) hint(state, MSG.repeating(call.name, count))
  if (++state.sinceChange % WANDERING === 0) hint(state, MSG.wandering(state.sinceChange))
}

/** Says once that the limits of the turn come near, while there is still room to end the work well. */
export function warn(state: LoopState, calls: number, maxCalls: number, rounds: number, maxRounds: number): void {
  if (state.warned || (calls > maxCalls * LOW && rounds > maxRounds * LOW)) return
  state.warned = true
  hint(state, MSG.nearLimit(calls, rounds))
}

function hint(state: LoopState, text: string): void {
  if (!state.hints.includes(text)) state.hints.push(text)
}

/** Counts an answer that was not good enough. True when there were too many. */
export function reject(
  state: LoopState,
  maxRejections: number | undefined,
  draft: string,
  issues: readonly string[],
  messages: readonly ModelMessage[],
): boolean {
  const ran = messages.filter(message => message.role === 'tool').at(-1)
  state.feedback = { draft, issues: [...issues], ...(ran && { after: ran.toolCallId }) }
  return ++state.rejections >= (maxRejections ?? 3)
}

/** The same for the same arguments in any order. */
export function signature({ name, arguments: input }: ToolCall): Promise<string> {
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted)
    if (typeof value !== 'object' || value === null) return value
    return Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => [key, sorted(item)])
  }
  return hash(JSON.stringify([name, sorted(input)]))
}

async function hash(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
    .toString('base64url')
    .slice(0, 22)
}
