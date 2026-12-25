import type { ModelMessage, ToolCall } from '../contracts/model.js'
import { AGENT_MESSAGES } from '../messages/agent.js'
import { imagesOf } from '../images/messages.js'
import { isEligibleCheckCommand } from '../verification/command-eligibility.js'

export const TASK_SUMMARY_CHARS = 6000
const MAX_FILES = 30
const MAX_CHECKS = 15
const MAX_DECISIONS = 8
const MAX_IMAGES = 10

const EDIT_TOOLS = new Set(['write_file', 'str_replace', 'apply_patch', 'delete_file'])
const DECISION = /^\s*(?:Decision|Quyết định)\s*:/i

export interface TaskSummaryInput {
  goal: string
  contract?: { criteria: Array<{ id: string; text: string }>; steps: Array<{ id: string; text: string }> }
  /** The exchanges being replaced, in order. */
  removed: readonly ModelMessage[]
}

const cut = (text: string, chars: number) => text.length > chars ? `${text.slice(0, chars - 1)}…` : text
/** One line per entry, so a summary can be read back section by section. */
const oneLine = (text: string, chars: number) => cut(text.trim().replace(/\s*\n\s*/g, ' '), chars)

interface SummaryState {
  files: Map<string, Map<string, number>>
  checks: Map<string, boolean>
  lastCheck?: { ok: boolean; output: string }
  notes: string[]
  decisions: string[]
  users: string[]
  images: Set<string>
}

/** What an in-task compaction summary recorded, for between-turn session summaries. */
export function readTaskSummary(message: ModelMessage): { files: string[]; checks: Array<{ command: string; ok: boolean }>; decisions: string[]; images: string[] } | undefined {
  if (message.role !== 'user' || !message.internal || !message.content.startsWith(AGENT_MESSAGES.compactionHeader)) return undefined
  const state: SummaryState = { files: new Map(), checks: new Map(), notes: [], decisions: [], users: [], images: new Set() }
  absorbSummary(message.content, state)
  return { files: [...state.files.keys()], checks: [...state.checks].map(([command, ok]) => ({ command, ok })), decisions: state.decisions, images: [...state.images] }
}

/** Read an earlier summary back, so compacting it again keeps what it recorded. */
function absorbSummary(content: string, state: SummaryState): void {
  for (const section of content.split('\n\n')) {
    if (section.startsWith(AGENT_MESSAGES.recentFilesHeader)) break
    const [title, ...lines] = section.split('\n')
    const items = lines.filter(line => line.startsWith('- ')).map(line => line.slice(2))
    if (title === 'Files changed:') for (const item of items) {
      const match = /^(.*) \((.*)\)$/.exec(item)
      if (!match) continue
      const tools = new Map<string, number>()
      for (const part of match[2].split(', ')) {
        const [tool, count] = part.split('×')
        tools.set(tool, Number(count) || 1)
      }
      state.files.set(match[1], tools)
    }
    if (title === 'Check results (latest per command):') for (const item of items) {
      const match = /^(.*) → (passed|failed)$/.exec(item)
      if (match) state.checks.set(match[1], match[2] === 'passed')
    }
    // Output lines are indented, so its blank lines cannot end the section early.
    if (title === 'Last failing check output (end):') state.lastCheck = { ok: false, output: lines.map(line => line.replace(/^ {2}/, '')).join('\n') }
    if (title === 'Your progress notes (oldest first):') state.notes.push(...lines)
    if (title === 'Images seen:') for (const item of items) state.images.add(item)
    if (title === 'Decisions:') state.decisions.push(...lines)
    if (title === 'Earlier user messages:') state.users.push(...lines)
  }
}

/**
 * What the model needs to keep working after earlier exchanges are dropped,
 * built from data the runtime already holds: no model request.
 */
export function buildTaskSummary(input: TaskSummaryInput): string {
  const results = new Map<string, Extract<ModelMessage, { role: 'tool' }>>()
  for (const message of input.removed) if (message.role === 'tool') results.set(message.toolCallId, message)
  const state: SummaryState = { files: new Map(), checks: new Map(), notes: [], decisions: [], users: [], images: new Set() }
  const { files, checks, notes, decisions, users } = state
  const calls: Array<{ call: ToolCall; ok: boolean; output: string }> = []
  for (const message of input.removed) {
    if (message.role === 'user' && message.internal && message.content.startsWith(AGENT_MESSAGES.compactionHeader)) absorbSummary(message.content, state)
    if (message.role === 'user' && !message.internal && message.content.trim() && message.content !== input.goal) users.push(oneLine(message.content, 240))
    for (const image of imagesOf(message)) state.images.add(oneLine(image.name, 160))
    if (message.role !== 'assistant') continue
    if (message.content.trim()) notes.push(oneLine(message.content, 300))
    for (const line of message.content.split('\n')) if (DECISION.test(line)) decisions.push(cut(line.trim(), 160))
    for (const call of message.toolCalls ?? []) {
      const result = results.get(call.id)
      if (result) calls.push({ call, ok: result.toolSuccess !== false, output: result.content })
    }
  }

  let lastCheck = state.lastCheck
  for (const { call, ok, output } of calls) {
    const path = call.arguments.path
    if (EDIT_TOOLS.has(call.name) && ok && typeof path === 'string') {
      const tools = files.get(path) ?? new Map<string, number>()
      tools.set(call.name, (tools.get(call.name) ?? 0) + 1)
      files.delete(path) // reinsert: ordered by last change
      files.set(path, tools)
    }
    const command = call.arguments.command
    if (call.name === 'run_command' && typeof command === 'string' && isEligibleCheckCommand(command)) {
      checks.delete(command)
      checks.set(command, ok)
      lastCheck = { ok, output }
    }
  }

  const list = (title: string, lines: string[]) => lines.length ? [`${title}\n${lines.join('\n')}`] : []
  const contract = input.contract
  // Lists are capped, newest kept, so one long list cannot push the others out of the limit.
  const fileLines = [...files].map(([path, tools]) => `- ${path} (${[...tools].map(([tool, n]) => `${tool}×${n}`).join(', ')})`)
  const shownFiles = fileLines.slice(-MAX_FILES)
  if (fileLines.length > MAX_FILES) shownFiles.unshift(`- … and ${fileLines.length - MAX_FILES} earlier files`)
  const sections = [
    `${AGENT_MESSAGES.compactionHeader}\nGoal: ${oneLine(input.goal, 600)}`,
    ...(contract ? [[...list('Plan steps:', contract.steps.map(s => `- ${s.id}: ${oneLine(s.text, 300)}`)),
      ...list('Acceptance criteria:', contract.criteria.map(c => `- ${c.id}: ${oneLine(c.text, 300)}`))].join('\n')].filter(Boolean) : []),
    ...list('Earlier user messages:', users.slice(-3)),
    ...list('Files changed:', shownFiles),
    ...list('Check results (latest per command):', [...checks].slice(-MAX_CHECKS).map(([command, ok]) => `- ${command} → ${ok ? 'passed' : 'failed'}`)),
    ...list('Images seen:', [...state.images].slice(-MAX_IMAGES).map(name => `- ${name}`)),
    ...(lastCheck && !lastCheck.ok ? [`Last failing check output (end):\n${lastCheck.output.slice(-1500).split('\n').map(line => `  ${line}`).join('\n')}`] : []),
    ...list('Your progress notes (oldest first):', notes.slice(-6)),
    ...list('Decisions:', [...new Set(decisions)].slice(-MAX_DECISIONS)),
  ]
  // Drop whole sections from the end; header and goal always stay.
  while (sections.length > 1 && sections.join('\n\n').length > TASK_SUMMARY_CHARS) sections.pop()
  return sections.join('\n\n').slice(0, TASK_SUMMARY_CHARS)
}
