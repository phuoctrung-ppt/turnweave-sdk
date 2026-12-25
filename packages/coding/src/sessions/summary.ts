import type { ModelMessage } from '../contracts/model.js'
import { SESSION_MESSAGES as MSG } from '../messages/sessions.js'
import { imagesOf } from '../images/messages.js'
import { readTaskSummary } from '../agent/task-summary.js'

export interface WorkingSummary {
  version: 2
  goal: string
  decisions: string[]
  files: { path: string; hash?: string; edited: boolean }[]
  tests: { command: string; status: 'pass' | 'fail' | 'unknown' }[]
  unresolved: string[]
  childReports: string[]
  /** Names of images the replaced messages carried. */
  images?: string[]
}

export interface SummaryOptions {
  goal?: string
}

const MAX_IMAGES = 10
const FILE_MUTATIONS = new Set(['write_file', 'str_replace', 'apply_patch', 'delete_file'])
const TEST_COMMAND = /(?:^|\s)(?:test|vitest|jest|pytest|mocha|cargo\s+test|go\s+test)(?:\s|$)/i
const CONTINUATIONS = new Set(['continue', 'continue.', 'next', 'next.', 'tiếp', 'tiếp tục', 'tiếp tục.', 'go on', 'go on.'])

export function summarizeMessages(messages: readonly ModelMessage[], options: SummaryOptions = {}): WorkingSummary {
  const prior: WorkingSummary[] = []
  const decisions = new Set<string>()
  const files = new Map<string, WorkingSummary['files'][number]>()
  const tests = new Map<string, WorkingSummary['tests'][number]>()
  const unresolved = new Set<string>()
  const childReports = new Set<string>()
  const images = new Set<string>()
  const results = new Map(messages.filter((message): message is Extract<ModelMessage, { role: 'tool' }> => message.role === 'tool')
    .map(message => [message.toolCallId, message]))

  for (const message of messages) {
    if (message.role === 'user') {
      for (const image of imagesOf(message)) images.add(image.name)
      const previous = parseWorkingSummary(message.content)
      if (previous) {
        prior.push(previous)
        continue
      }
      // An in-task compaction summary stands in for the exchanges it replaced.
      const inTask = readTaskSummary(message)
      if (inTask) {
        for (const path of inTask.files) files.set(`${path}\0`, { path, edited: true })
        for (const check of inTask.checks) tests.set(check.command, { command: check.command, status: check.ok ? 'pass' : 'fail' })
        for (const decision of inTask.decisions) decisions.add(decision)
        for (const name of inTask.images) images.add(name)
        continue
      }
      if (message.content.includes('[Subagent report]')) {
        const childId = /\bAgent:\s*[^\n(]+\(([^)]+)\)/.exec(message.content)?.[1]
        if (childId) childReports.add(childId.trim())
      }
    }
    if (message.role !== 'assistant') continue

    for (const line of message.content.split(/\r?\n/)) {
      if (/^\s*(?:Decision|Quyết định)\s*:/i.test(line)) decisions.add(line.trim())
    }
    for (const call of message.toolCalls ?? []) {
      const result = results.get(call.id)
      const isUnknown = result?.toolCompletionUnknown === true
      const isFailed = result?.toolSuccess === false
      if (call.name === 'read_file' && typeof call.arguments.path === 'string' && result && !isFailed && !isUnknown) {
        const path = call.arguments.path
        const hash = extractHash(result.content)
        const key = `${path}\0${hash ?? ''}`
        files.set(key, { path, hash, edited: false })
      }
      if (FILE_MUTATIONS.has(call.name) && typeof call.arguments.path === 'string') {
        const path = call.arguments.path
        const hash = result ? extractHash(result.content) : undefined
        const key = `${path}\0${hash ?? ''}`
        files.set(key, { path, hash, edited: !isFailed })
        if (!result || isUnknown || isFailed) unresolved.add(`${call.name} ${path}: ${!result ? 'pending' : isUnknown ? 'completion unknown' : 'failed'}`)
      }
      if (call.name === 'run_command' && typeof call.arguments.command === 'string' && TEST_COMMAND.test(call.arguments.command)) {
        const command = call.arguments.command
        const status = !result || isUnknown ? 'unknown' : isFailed ? 'fail' : result.toolSuccess === true ? 'pass' : inferTestStatus(result.content)
        tests.set(command, { command, status })
      }
      if (!result) unresolved.add(`${call.name} ${call.id}: pending`)
    }
  }

  for (const summary of prior) {
    for (const decision of summary.decisions) decisions.add(decision)
    for (const file of summary.files) mergeFile(files, file)
    for (const test of summary.tests) tests.set(test.command, test)
    for (const item of summary.unresolved) unresolved.add(item)
    for (const report of summary.childReports) childReports.add(report)
    for (const name of summary.images ?? []) images.add(name)
  }

  const goal = options.goal ?? latestUserObjective(messages) ?? prior.at(-1)?.goal ?? ''
  return {
    version: 2,
    goal: goal.slice(0, 2000),
    decisions: [...decisions],
    files: [...files.values()],
    tests: [...tests.values()],
    unresolved: [...unresolved],
    childReports: [...childReports],
    ...(images.size && { images: [...images].slice(-MAX_IMAGES) }),
  }
}

export function renderWorkingSummary(summary: WorkingSummary, artifacts: readonly string[] = []): string {
  const lines = [
    MSG.summaryHeader('compaction-v2'),
    `WorkingSummary v2: ${JSON.stringify(summary)}`,
    MSG.summaryGoal(escapeLine(summary.goal)),
    ...summary.decisions.map(decision => `Decision: ${escapeLine(decision)}`),
    ...summary.files.map(file => `File: ${JSON.stringify(file)}`),
    ...summary.tests.map(test => `Test: ${JSON.stringify(test)}`),
    ...summary.unresolved.map(item => `Unresolved: ${escapeLine(item)}`),
  ]
  if (summary.images?.length) lines.push(`Images: ${escapeLine(summary.images.join(', '))}`)
  if (artifacts.length) lines.push(MSG.summaryArtifacts([...new Set(artifacts)].join(', ')))
  return lines.join('\n')
}

export function latestUserObjective(messages: readonly ModelMessage[]): string | undefined {
  const candidates = messages.filter((message): message is Extract<ModelMessage, { role: 'user' }> =>
    message.role === 'user' && message.internal !== true && !message.content.includes('[Subagent report]') && !parseWorkingSummary(message.content))
  for (let index = candidates.length - 1; index >= 0; index--) {
    const message = candidates[index]
    const objective = (message.retrievalQuery ?? message.content).trim()
    if (objective && !CONTINUATIONS.has(objective.toLocaleLowerCase())) return message.content
  }
  return undefined
}

function extractHash(content: string): string | undefined {
  return /\bsha256\s+([a-f0-9]{64})\b/i.exec(content)?.[1]?.toLowerCase()
}

function inferTestStatus(content: string): 'pass' | 'fail' | 'unknown' {
  if (/\b(?:fail|failed|error)\b/i.test(content)) return 'fail'
  if (/\b(?:pass|passed|tests?\s+passed)\b/i.test(content)) return 'pass'
  return 'unknown'
}

function mergeFile(files: Map<string, WorkingSummary['files'][number]>, file: WorkingSummary['files'][number]): void {
  const key = `${file.path}\0${file.hash ?? ''}`
  const previous = files.get(key)
  files.set(key, { ...file, edited: file.edited || previous?.edited === true })
}

function escapeLine(value: string): string {
  return value.replace(/\r\n|\r|\n/g, '\\n')
}

export function parseWorkingSummary(content: string): WorkingSummary | undefined {
  const marker = /WorkingSummary v2:\s*(\{[^\r\n]*\})/.exec(content)
  if (!marker) return undefined
  try {
    const value: unknown = JSON.parse(marker[1])
    if (!isWorkingSummary(value)) return undefined
    return value
  } catch {
    return undefined
  }
}

export function isWorkingSummary(value: unknown): value is WorkingSummary {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<WorkingSummary>
  return candidate.version === 2 && typeof candidate.goal === 'string'
    && Array.isArray(candidate.decisions) && candidate.decisions.every(item => typeof item === 'string')
    && Array.isArray(candidate.files) && candidate.files.every(file => !!file && typeof file.path === 'string' && typeof file.edited === 'boolean')
    && Array.isArray(candidate.tests) && candidate.tests.every(test => !!test && typeof test.command === 'string' && ['pass', 'fail', 'unknown'].includes(test.status))
    && Array.isArray(candidate.unresolved) && candidate.unresolved.every(item => typeof item === 'string')
    && Array.isArray(candidate.childReports) && candidate.childReports.every(item => typeof item === 'string')
    && (candidate.images === undefined || Array.isArray(candidate.images) && candidate.images.every(item => typeof item === 'string'))
}
