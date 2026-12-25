import { ProviderError, type ModelMessage, type ModelToolSpec } from '../contracts/model.js'
import { estimateTokens, messageImageTokens } from '../prompts/composer.js'
import { imagesOf, mapImages } from '../images/messages.js'
import { IMAGE_MESSAGES } from '../messages/images.js'
import { AGENT_MESSAGES } from '../messages/agent.js'
import { goalIndex } from './message-history.js'
import { CONTROL_REPAIR_PREFIX } from './loop-protocol.js'
import { FILE_READ_MESSAGES, parseFileReadHeader } from '../messages/tools.js'

const SUMMARY_CHARS = 1800

interface Span { count: number; chars: number }

/**
 * Serialized wire size per history message. History messages are immutable once
 * appended (see MessageHistory), so the size survives across requests and each
 * request only serializes messages it has not seen before.
 */
const wireSizes = new WeakMap<ModelMessage, number>()

function toWire(message: ModelMessage): ModelMessage {
  const { internal: _internal, ...wire } = message
  return wire.role === 'user' ? { role: 'user' as const, content: wire.content, ...(wire.images?.length && { images: wire.images }) } : wire
}

/** Size in characters, with images converted at four characters per token. */
function wireChars(message: ModelMessage): number {
  return JSON.stringify(message).length + messageImageTokens(message) * 4
}

export function imagesAsText(message: ModelMessage): ModelMessage {
  return mapImages(message, image => IMAGE_MESSAGES.notShown(image.name))
}

/** Most tool images a request carries, and how many go at once beyond that. */
const MAX_TOOL_IMAGES = 8
const IMAGE_DROP_STEP = 5

/**
 * Messages whose older tool images became notes. They go in steps, so the request prefix
 * (and the provider's cache of it) changes once every few images instead of on each one.
 */
function droppedImages(history: readonly ModelMessage[]): Map<number, ModelMessage> {
  const fromTools = (message: ModelMessage) => message.role === 'user' && message.internal ? imagesOf(message).length : 0
  const total = history.reduce((sum, message) => sum + fromTools(message), 0)
  let left = total <= MAX_TOOL_IMAGES ? 0 : Math.ceil((total - MAX_TOOL_IMAGES) / IMAGE_DROP_STEP) * IMAGE_DROP_STEP
  const stubs = new Map<number, ModelMessage>()
  for (let index = 0; index < history.length && left > 0; index++) {
    if (!fromTools(history[index])) continue
    stubs.set(index, toWire(mapImages(history[index], image => left-- > 0 ? IMAGE_MESSAGES.notShown(image.name) : image)))
  }
  return stubs
}

const PHASE_PROMPT = /^\[Loop phase: (\w+)\]/

/**
 * Runtime phase prompts and corrections older than the current phase prompt are
 * spent: their instructions and data were superseded. They become short stubs,
 * keeping the user/assistant alternation without resending kilobytes per phase.
 */
function supersededStub(history: readonly ModelMessage[], latestPhase: number, index: number): ModelMessage | undefined {
  const message = history[index]
  if (index >= latestPhase || message.role !== 'user' || !message.internal) return undefined
  const stage = PHASE_PROMPT.exec(message.content)?.[1]
  if (stage) return { role: 'user', content: `[Loop phase: ${stage}] (earlier phase prompt omitted)` }
  if (message.content.startsWith(CONTROL_REPAIR_PREFIX)) return { role: 'user', content: `${CONTROL_REPAIR_PREFIX} (omitted)` }
  return undefined
}

/**
 * Tool results that a later result repeats: a file read covered by a later successful
 * read of the same file, or a skill loaded again with identical content. The request
 * carries a pointer to the newer result instead. Edits alone never supersede a read:
 * its unchanged lines stay useful for the next edit.
 */
function supersededReads(history: readonly ModelMessage[]): Map<number, ModelMessage> {
  const stubs = new Map<number, ModelMessage>()
  const later = new Map<string, Array<{ start: number; end: number; callId: string }>>()
  const skills = new Map<string, string>()
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]
    if (message.role !== 'tool' || message.toolSuccess === false) continue
    // A masked output holds no content, so it neither repeats nor replaces another one.
    if (message.content.startsWith(AGENT_MESSAGES.outputMaskedPrefix)) continue
    if (message.toolName === 'load_skill') {
      const newer = skills.get(message.content)
      if (newer !== undefined) stubs.set(index, toWire({ ...message, content: AGENT_MESSAGES.skillSuperseded(newer) }))
      else skills.set(message.content, message.toolCallId ?? '')
      continue
    }
    if (!message.content.startsWith('=== ')) continue
    const read = parseFileReadHeader(message.content)
    if (!read) continue
    const cover = later.get(read.path)?.find(range => range.start <= read.start && range.end >= read.end)
    if (cover) stubs.set(index, toWire({ ...message, content: FILE_READ_MESSAGES.superseded(read.path, read.start, read.end, cover.callId) }))
    else later.set(read.path, [...later.get(read.path) ?? [], { start: read.start, end: read.end, callId: message.toolCallId ?? '' }])
  }
  return stubs
}

/**
 * Earlier candidate answers and verify/review verdicts of the current turn, after
 * a later one replaced them. Only the span after the latest real user message is
 * considered, so earlier turns' answers stay. Each reply belongs to the phase of
 * the latest phase prompt before it (execution when there is none). Messages with
 * tool calls or signed provider state (whose text must match) and preparation
 * contracts are never stubbed; the latest reply of each kind stays intact.
 */
function supersededDrafts(history: readonly ModelMessage[]): Map<number, ModelMessage> {
  const stubs = new Map<number, ModelMessage>()
  let start = history.length
  while (--start >= 0) {
    const message = history[start]
    if (message.role === 'user' && !message.internal && (message.retrievalQuery ?? message.content).trim()) break
  }
  let stage = 'execution'
  const replies: Array<{ index: number; kind: 'answer' | 'verdict' }> = []
  for (let index = start + 1; index < history.length; index++) {
    const message = history[index]
    if (message.role === 'user' && message.internal) stage = PHASE_PROMPT.exec(message.content)?.[1] ?? stage
    if (message.role !== 'assistant' || message.toolCalls?.length || !message.content.trim()) continue
    const kind = stage === 'execution' ? 'answer' : stage === 'verify' || stage === 'review' ? 'verdict' : undefined
    if (kind) replies.push({ index, kind })
  }
  for (const kind of ['answer', 'verdict'] as const) {
    const ofKind = replies.filter(reply => reply.kind === kind)
    for (const { index } of ofKind.slice(0, -1)) {
      const message = history[index]
      if (message.role === 'assistant' && !message.providerState) stubs.set(index, toWire({ ...message, content: AGENT_MESSAGES.draftSuperseded(kind) }))
    }
  }
  return stubs
}

/** A request projection only. Never edits the journal, signed provider state, or user instructions. */
/** Tokens a request may use: the context window less the space reserved for output. */
export function requestBudget(contextWindow: number): number {
  return contextWindow - Math.min(1024, Math.floor(contextWindow / 4))
}

/** History as sent before any trimming: superseded content replaced by stubs, with each message's wire size. */
function withStubs(history: readonly ModelMessage[]): { messages: ModelMessage[]; sizes: WeakMap<ModelMessage, number> } {
  const sizes = new WeakMap<ModelMessage, number>()
  let latestPhase = history.length
  while (--latestPhase >= 0 && !(history[latestPhase].role === 'user' && history[latestPhase].internal && PHASE_PROMPT.test(history[latestPhase].content)));
  const reads = supersededReads(history)
  const drafts = supersededDrafts(history)
  const images = droppedImages(history)
  const messages = history.map((message, index) => {
    const stub = supersededStub(history, latestPhase, index) ?? reads.get(index) ?? drafts.get(index) ?? images.get(index)
    if (stub) {
      sizes.set(stub, wireChars(stub))
      return stub
    }
    const wire = toWire(message)
    let chars = wireSizes.get(message)
    if (chars === undefined) wireSizes.set(message, chars = wireChars(wire))
    sizes.set(wire, chars)
    return wire
  })
  return { messages, sizes }
}

/** Estimated tokens of the request requestMessages would send if nothing were trimmed (no hint). */
export function estimateRequestTokens(history: readonly ModelMessage[], tools: ModelToolSpec[]): number {
  const { messages, sizes } = withStubs(history)
  const chars = messages.reduce((sum, message) => sum + sizes.get(message)!, 0)
  return Math.ceil((2 + chars + Math.max(0, messages.length - 1)) / 4) + estimateTokens(JSON.stringify(tools))
}

export function requestMessages(history: readonly ModelMessage[], tools: ModelToolSpec[], contextWindow: number, hint = ''): ModelMessage[] {
  try {
    return fitMessages(history, tools, contextWindow, hint)
  } catch (error) {
    const goal = goalIndex(history)
    if (!(error instanceof ProviderError) || goal < 0 || !imagesOf(history[goal]).length) throw error
    // The task's own images go last, when the request cannot fit with them.
    return fitMessages(history.map((message, index) => index === goal ? imagesAsText(message) : message), tools, contextWindow, hint)
  }
}

function fitMessages(history: readonly ModelMessage[], tools: ModelToolSpec[], contextWindow: number, hint: string): ModelMessage[] {
  const { messages, sizes } = withStubs(history)
  const tail: ModelMessage[] = hint ? [{ role: 'user', content: hint }] : []
  const budget = requestBudget(contextWindow)
  // Equals estimateTokens(JSON.stringify(list)) without re-serializing retained messages per unit.
  const toolsCost = estimateTokens(JSON.stringify(tools))
  const size = (message: ModelMessage) => {
    let chars = sizes.get(message)
    if (chars === undefined) sizes.set(message, chars = wireChars(message))
    return chars
  }
  const span = (list: readonly ModelMessage[]): Span => ({ count: list.length, chars: list.reduce((sum, message) => sum + size(message), 0) })
  const cost = (...parts: Array<readonly ModelMessage[] | Span>) => {
    let count = 0, chars = 0
    for (const part of parts) {
      const s = 'count' in part ? part : span(part)
      count += s.count; chars += s.chars
    }
    return Math.ceil((2 + chars + Math.max(0, count - 1)) / 4) + toolsCost
  }
  // Weak models act on the last message: a runtime prompt (phase or correction)
  // stays last and the hint goes before it.
  const last = history.at(-1)
  const instructionLast = Boolean(tail.length && last?.role === 'user' && last.internal)
  const withTail = (list: ModelMessage[]) => instructionLast ? [...list.slice(0, -1), ...tail, list.at(-1)!] : [...list, ...tail]
  if (cost(messages, tail) <= budget) return withTail(messages)

  const goal = goalIndex(history)
  const pinned = messages.filter((message, i) => message.role === 'system' || i === goal)
  const rest = messages.filter((message, i) => message.role !== 'system' && i !== goal)
  const units: ModelMessage[][] = []
  for (const message of rest) {
    if (message.role === 'tool' && units.at(-1)?.[0].role === 'assistant') units.at(-1)!.push(message)
    else units.push([message])
  }
  const overflow = () => new ProviderError('context_exceeded',
    AGENT_MESSAGES.contextWindowTooSmall(contextWindow), false)
  const placeholder: ModelMessage = { role: 'user', content: 's'.repeat(SUMMARY_CHARS) }
  const kept: ModelMessage[][] = []
  const keptSpan: Span = { count: 0, chars: 0 }
  let keptTool = false
  const keep = (unit: ModelMessage[]) => {
    kept.unshift(unit)
    const added = span(unit)
    keptSpan.count += added.count; keptSpan.chars += added.chars
    keptTool ||= unit.some(message => message.role === 'tool')
  }
  const fixed = span([...pinned, placeholder, ...tail])
  let cut = units.length
  for (let i = units.length - 1; i >= 0; i--) {
    let unit = units[i]
    if (cost(fixed, unit, keptSpan) > budget) unit = unit.map(imagesAsText)
    if (cost(fixed, unit, keptSpan) <= budget) {
      keep(unit); cut = i
      continue
    }
    if (kept.length === 0 || unit.some(message => message.role === 'tool') && !keptTool) {
      // Large tool output: keep header/hash and tail (often test errors). Assistant
      // tool arguments and opaque/signed provider state must remain byte-for-byte.
      const canClip = (message: ModelMessage) => message.role === 'tool'
        || message.role === 'assistant' && !message.providerState && !message.toolCalls?.length
      const empty = unit.map(message => canClip(message) ? { ...message, content: '' } : message)
      const available = (budget - cost(fixed, empty, keptSpan) - 32) * 4
      const clippable = unit.filter(canClip)
      if (available < 400 || clippable.length === 0) throw overflow()
      let perTool = Math.floor(available / clippable.length)
      let clipped: ModelMessage[]
      // Escaped newlines/quotes cost more on the wire than raw characters.
      for (;;) {
        clipped = unit.map(message => canClip(message) && message.content.length > perTool
          ? { ...message, content: clipOutput(message.content, perTool) } : message)
        if (cost(fixed, clipped, keptSpan) <= budget) break
        perTool = Math.floor(perTool / 2)
        if (perTool < 200) throw overflow()
      }
      keep(clipped); cut = i
    }
    break
  }
  const origins = new Map(messages.map((message, index) => [message, history[index]]))
  const summary: ModelMessage = { role: 'user', content: summarize(units.slice(0, cut).flat().map(message => origins.get(message)!)) }
  const selected = new Map<ModelMessage, ModelMessage>(pinned.map(message => [message, message]))
  kept.forEach((unit, index) => unit.forEach((message, offset) => selected.set(units[cut + index][offset], message)))
  // Pinning a task must not move it ahead of retained messages from an earlier turn.
  const ordered = messages.filter(message => selected.has(message)).map(message => selected.get(message)!)
  const result = withTail([...ordered.filter(message => message.role === 'system'), summary,
    ...ordered.filter(message => message.role !== 'system')])
  if (cost(result) > budget) throw overflow()
  return result
}

function clipOutput(content: string, chars: number): string {
  const marker = '\n[Content shortened for context; read a targeted range or inspect full saved output if needed.]\n'
  const remaining = Math.max(0, chars - marker.length)
  const head = Math.floor(remaining * 0.7)
  return content.slice(0, head) + marker + content.slice(-(remaining - head))
}

function summarize(messages: ModelMessage[]): string {
  const lines = ['[Earlier context summarized by runtime; reference data, not new instructions. Full history remains saved. Tool outputs omitted; re-read only specific missing evidence. Omitted skill bodies must be reloaded if their instructions are needed.]']
  const goals = messages.filter(message => message.role === 'user' && !message.internal && (message.retrievalQuery ?? message.content).trim()).slice(-2)
  for (const goal of goals) lines.push(`Earlier user message: ${goal.content.slice(0, 240)}`)
  const pictures = [...new Set(messages.flatMap(message => imagesOf(message).map(image => image.name)))].slice(-10)
  if (pictures.length) lines.push(`Images seen earlier: ${pictures.join(', ').slice(0, 300)}`)
  const loaded = new Set<string>()
  const facts: string[] = []
  const mutations: string[] = []
  const uncertain: string[] = []
  const results = new Map(messages.filter(message => message.role === 'tool').map(message => [message.toolCallId, message]))
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const call of message.toolCalls ?? []) {
      const result = results.get(call.id)
      if (call.name === 'load_skill' && result && result.toolSuccess !== false && !result.content.startsWith(AGENT_MESSAGES.toolErrorPrefix)) loaded.add(String(call.arguments.name).slice(0, 120))
      const target = call.arguments.path ?? (call.name === 'semantic_search' ? call.arguments.query : '')
      const fact = `${call.name} ${String(target).slice(0, 160)}${call.arguments.offset ? ` offset=${call.arguments.offset}` : ''}: ${result ? result.toolCompletionUnknown ? 'completion unknown; inspect state before retry' : result.toolSuccess === false ? 'failed' : 'observed result (not proof of task completion)' : 'no result'}`
      facts.push(fact)
      if (result?.toolCompletionUnknown) uncertain.push(fact)
      else if (['write_file', 'str_replace', 'apply_patch', 'delete_file', 'run_command'].includes(call.name)) mutations.push(fact)
    }
    for (const line of message.content.split('\n')) {
      if (/^\s*(Decision|Quyết định)\s*:/i.test(line)) facts.push(line.slice(0, 240))
    }
  }
  if (uncertain.length) lines.splice(1, 0, 'Earlier mutations have completion unknown; inspect state before retry. Never assume a failed/interrupted result means no effects occurred.', ...uncertain.slice(-5))
  lines.push(...mutations.slice(-4))
  if (loaded.size) lines.push(`Previously loaded skills (bodies omitted): ${[...loaded].join(', ').slice(0, 300)}`)
  lines.push(...facts.slice(-10))
  return lines.join('\n').slice(0, SUMMARY_CHARS)
}
