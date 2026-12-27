// Reads what the model replies in the phases that ask for JSON. Weak models get the form slightly wrong, so what they mean is accepted
// wherever it is clear. Nothing here decides whether an answer may be shown.
import { LOOP_MESSAGES as MSG } from '../messages/loop.ts'
import type { TaskContract, TaskKind } from './loop.ts'

export const KINDS: readonly TaskKind[] = [
  { name: 'conversation', description: 'greetings, thanks and small talk.' },
  { name: 'answer', description: 'questions that general knowledge or the conversation so far answers.' },
  { name: 'analysis', description: 'questions and investigations that need current data from the tools.', work: 'observe' },
  { name: 'action', description: 'creating, changing, sending or removing something.', work: 'change' },
]
const SMALL_TALK_KIND = 'conversation'
const FALLBACK_KIND = 'analysis'
const LONGEST_GOAL = 2_000

export interface Verdict {
  passed: boolean
  blocked: boolean
  criterionIds: string[]
  evidenceIds: string[]
  issues: string[]
  /** What the evidence cannot show about an answer that passes. */
  unproven: string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/** The first object in the text that can be read, also with prose or a code fence around it. */
function readObject(text: string): Record<string, unknown> | undefined {
  for (const span of [text, ...objects(text)]) {
    for (const candidate of [span, span.replace(/[“”]/g, '"').replace(/,(?=\s*[}\]])/g, '')]) {
      try {
        const value: unknown = JSON.parse(candidate)
        if (isRecord(value)) return value
      } catch {
        // The next one may do.
      }
    }
  }
  return undefined
}

/** Spans from an opening brace to the one that closes it, braces in strings aside. */
function objects(text: string): string[] {
  const spans: string[] = []
  let depth = 0
  let start = 0
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (char === '\\') index++
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = depth > 0
    else if (char === '{') {
      if (depth++ === 0) start = index
    } else if (char === '}' && depth > 0 && --depth === 0) spans.push(text.slice(start, index + 1))
  }
  return spans
}

/** Undefined when an item has no text, or two have the same ID. */
function items(value: unknown, prefix: string): { id: string; text: string }[] | undefined {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return undefined
  const read = value.map((item, index) => {
    if (isText(item)) return { id: `${prefix}${index + 1}`, text: item.trim() }
    if (!isRecord(item) || !isText(item.text)) return undefined
    return { id: isText(item.id) || typeof item.id === 'number' ? String(item.id).trim() : `${prefix}${index + 1}`, text: item.text.trim() }
  })
  const whole = read.filter(item => item !== undefined)
  return whole.length === read.length && new Set(whole.map(({ id }) => id)).size === whole.length ? whole : undefined
}

export function readContract(text: string, kinds: readonly TaskKind[]): TaskContract | undefined {
  const value = readObject(text)
  const kind = kinds.find(({ name }) => name === value?.taskKind)
  const criteria = items(value?.criteria, 'c')
  const steps = items(value?.steps, 's')
  if (!value || !isText(value.goal) || !kind || !criteria || !steps) return undefined
  const goal = value.goal.trim().slice(0, LONGEST_GOAL)
  if (kind.work && !criteria.length) criteria.push({ id: 'goal', text: goal })
  return { goal, taskKind: kind.name, criteria, steps }
}

const MOST_QUESTIONS = 3

/** What the model has to ask before it can begin, as a text for the user. */
export function readQuestions(text: string): string | undefined {
  const questions = items(readObject(text)?.questions, 'q')?.filter(({ text }) => !NO_ISSUE.test(text))
  if (!questions?.length) return undefined
  if (questions.length === 1) return questions[0].text
  return questions
    .slice(0, MOST_QUESTIONS)
    .map(({ text }, index) => `${index + 1}. ${text}`)
    .join('\n')
}

/** For a model that writes none: the answer is measured by the request itself. */
export function fallbackContract(question: string): TaskContract {
  const goal = question.trim().slice(0, LONGEST_GOAL) || 'Handle the request of the user'
  return { goal, taskKind: FALLBACK_KIND, criteria: [{ id: 'goal', text: goal }], steps: [] }
}

const SMALL_TALK = new Set(
  (
    'hi,hello,hey,hiya,yo,good morning,good afternoon,good evening,thanks,thank you,thanks a lot,thank you so much,thx,ty,bye,goodbye,see you,' +
    'chào,xin chào,alo,cảm ơn,cám ơn,cảm ơn nhiều,cám ơn nhiều,tạm biệt'
  ).split(','),
)
const ADDRESSED = new Set(['there', 'all', 'everyone', 'bạn', 'nhé', 'nha', 'ạ', 'em', 'anh', 'chị', 'nhiều'])

/** Greetings and thanks need no contract. A closed list, because "ok" often means that the work may begin. */
export function smallTalkContract(question: string): TaskContract | undefined {
  const words = question
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
  if (words.length > 5) return undefined
  for (let cut = words.length; cut > 0; cut--) {
    if (!SMALL_TALK.has(words.slice(0, cut).join(' '))) continue
    return words.slice(cut).every(word => ADDRESSED.has(word))
      ? { goal: question.trim(), taskKind: SMALL_TALK_KIND, criteria: [], steps: [] }
      : undefined
  }
  return undefined
}

const NO_ISSUE = /^(?:none|n\/?a|-+|no issues?(?: found)?|nothing)\.?$/i

const MOST_UNPROVEN = 3

/** Undefined when it cannot be told what the judge thinks. */
export function readVerdict(text: string): Verdict | undefined {
  const value = readObject(text)
  if (typeof value?.passed !== 'boolean') return undefined
  const { criterionIds = [], evidenceIds = [], issues = [], unproven } = value
  if (![criterionIds, evidenceIds, issues].every(Array.isArray)) return undefined
  const ids = (list: unknown) => [...new Set((list as unknown[]).map(id => String(id).trim()))]
  const texts = (list: readonly unknown[]) =>
    list
      .map(item => (isRecord(item) ? Object.values(item).filter(isText).join(' ') : String(item)).trim())
      .filter(item => item && !NO_ISSUE.test(item))
  const real = texts(issues as unknown[])
  // A pass that still lists issues is none.
  const passed = value.passed && !real.length
  return {
    passed,
    blocked: passed && value.blocked === true,
    criterionIds: ids(criterionIds),
    evidenceIds: ids(evidenceIds),
    issues: passed || real.length ? real : [MSG.noReason],
    unproven: passed ? texts(Array.isArray(unproven) ? unproven : isText(unproven) ? [unproven] : []).slice(0, MOST_UNPROVEN) : [],
  }
}

/** The answer without a prompt that the model repeated behind it. Empty when it is nothing but control data. */
export function withoutEcho(text: string): string {
  const echo = /^\[(?:Task contract|Preparation|Verification|Review|Not done yet|Reminder)\][ \t]*$/m.exec(text)
  const kept = (echo ? text.slice(0, echo.index) : text).trim()
  if (!/^(?:```(?:json)?\s*)?\{/.test(kept)) return echo ? kept : text
  const value = readObject(kept)
  const control = value && (('goal' in value && 'taskKind' in value) || ('passed' in value && 'issues' in value))
  return control ? '' : echo ? kept : text
}
