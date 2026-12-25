import { describe, it, expect } from 'vitest'
import {
  parsePreparation,
  isSmallTalk,
  smallTalkContract,
  stripControlEcho,
  parsePreparationReply,
  phasePrompt,
  parseVerifyVerdict,
  parseReviewVerdict,
  type PreparationReply,
  type VerifyVerdict,
  type ReviewVerdict,
} from './loop-protocol.js'

describe('loop-protocol parsing', () => {
  it('parses valid preparation', () => {
    const text = JSON.stringify({
      goal: 'g',
      taskKind: 'implementation',
      criteria: [{ id: 'c1', text: 'crit' }],
      steps: [{ id: 's1', text: 'step' }],
      verificationStrategy: 'tests',
    })
    const r = parsePreparation(text)
    expect(r).not.toBeNull()
    expect(r!.taskKind).toBe('implementation')
    expect(r!.criteria).toHaveLength(1)
  })

  it('returns null for malformed preparation', () => {
    expect(parsePreparation('not json')).toBeNull()
    expect(parsePreparation(JSON.stringify({ goal: 'g' }))).toBeNull()
    expect(parsePreparation(JSON.stringify({ goal: 'g', taskKind: 'x', criteria: [], steps: [{ id: 's', text: 't' }], verificationStrategy: 'v' }))).toBeNull()
  })

  it.each([
    { criteria: [{ id: 'same', text: 'one' }, { id: 'same', text: 'two' }] },
    { criteria: [{ id: ' ', text: 'blank id' }] },
    { criteria: [{ id: 'c', text: ' ' }] },
  ])('rejects ambiguous or blank criterion identifiers', ({ criteria }) => {
    expect(parsePreparation(JSON.stringify({ goal: 'g', taskKind: 'answer', criteria, steps: [{ id: 's', text: 'answer' }], verificationStrategy: 'reasoned' }))).toBeNull()
  })

  it('reads a passed verdict that lists real issues as a failure, not as invalid JSON', () => {
    expect(parseVerifyVerdict(JSON.stringify({ passed: true, criterionIds: ['c'], evidenceIds: [], issues: ['still broken'] })))
      .toEqual({ passed: false, criterionIds: ['c'], evidenceIds: [], issues: ['still broken'] })
    expect(parseReviewVerdict(JSON.stringify({ passed: true, issues: ['missing answer'] }))).toEqual({ passed: false, issues: ['missing answer'] })
  })

  it('ignores placeholder issues such as "none" in a passed verdict', () => {
    expect(parseReviewVerdict(JSON.stringify({ passed: true, issues: ['None', 'n/a', 'No issues found.'] }))).toEqual({ passed: true, issues: [] })
  })

  it('gives a failed verdict without issues a reason instead of rejecting it', () => {
    expect(parseReviewVerdict(JSON.stringify({ passed: false, issues: [] }))).toEqual({ passed: false, issues: ['The reviewer rejected the answer without giving a reason.'] })
  })

  it('ignores extra fields in verdicts', () => {
    expect(parseVerifyVerdict(JSON.stringify({ passed: true, criterionIds: ['c'], evidenceIds: ['E1'], issues: [], reasoning: 'ok' })))
      .toEqual({ passed: true, criterionIds: ['c'], evidenceIds: ['E1'], issues: [] })
    expect(parseReviewVerdict(JSON.stringify({ passed: true, issues: [], notes: 'fine' }))).toEqual({ passed: true, issues: [] })
  })

  it('parses fenced preparation', () => {
    const text = '```json\n' + JSON.stringify({ goal: 'g', taskKind: 'answer', criteria: [{ id: 'c1', text: 'crit' }], steps: [{ id: 's1', text: 'step' }], verificationStrategy: 'reasoned' }) + '\n```'
    expect(parsePreparation(text)).not.toBeNull()
  })

  it('parses valid verify verdict', () => {
    const text = JSON.stringify({ passed: true, criterionIds: ['c1'], evidenceIds: ['e1'], issues: [] })
    const r = parseVerifyVerdict(text)
    expect(r).not.toBeNull()
    expect(r!.passed).toBe(true)
    expect(r!.criterionIds).toEqual(['c1'])
  })

  it('returns null for malformed verify verdict', () => {
    expect(parseVerifyVerdict('nope')).toBeNull()
    expect(parseVerifyVerdict(JSON.stringify({ passed: 'yes' }))).toBeNull()
    expect(parseVerifyVerdict(JSON.stringify({ passed: true }))).toBeNull()
  })

  it('parses valid review verdict', () => {
    const text = JSON.stringify({ passed: false, issues: ['missing tests'] })
    const r = parseReviewVerdict(text)
    expect(r).not.toBeNull()
    expect(r!.passed).toBe(false)
    expect(r!.issues).toEqual(['missing tests'])
  })

  it('returns null for malformed review verdict', () => {
    expect(parseReviewVerdict('')).toBeNull()
    expect(parseReviewVerdict(JSON.stringify({ passed: true }))).toBeNull() // issues required
  })
})

it('keeps stored contracts strict and rejects blank or duplicate verdict references', () => {
  expect(parsePreparation(JSON.stringify({ goal: 'g', taskKind: 'answer', criteria: [{ id: 'c', text: 'c', extra: true }], steps: [{ id: 's', text: 's' }], verificationStrategy: 'v' }))).toBeNull()
  for (const invalid of [
    { passed: true, criterionIds: ['c'], evidenceIds: [' '], issues: [] },
    { passed: true, criterionIds: ['c', 'c'], evidenceIds: [], issues: [] },
  ]) expect(parseVerifyVerdict(JSON.stringify(invalid))).toBeNull()
})

describe('weak-model preparation replies', () => {
  // Captured from qwen2.5:1.5b (Phase 0 benchmark, W1): valid JSON, steps as plain strings.
  const w1 = '{\n  "goal": "Greetings and acknowledgment",\n  "taskKind": "answer",\n  "criteria": [{\n    "id": "greeting_message",\n    "text": "User acknowledges the agent\'s presence."\n  }],\n  "steps": ["Respond with a greeting and acknowledge the user\'s presence."],\n  "verificationStrategy": "none"\n}'
  // Captured from qwen2.5:1.5b (W2): implementation without criteria, string concatenation inside JSON.
  const w2 = '```json\n{\n  "goal": "Explain formatHint",\n  "taskKind": "implementation",\n  "criteria": [],\n  "steps": [\n    {\n      "id": "1",\n      "text": "Locate formatHint."\n    },\n    {\n      "id": "2",\n      "text": "Describe the hint:"\n      + "1. definition"\n      + "2. cases"\n    }\n  ],\n  "verificationStrategy": "none"\n}\n```'

  it('accepts plain-string steps and criteria with generated ids', () => {
    expect(parsePreparation(w1)).toBeNull()
    const reply = parsePreparationReply(w1)
    expect(reply).toMatchObject({ taskKind: 'answer', steps: [{ id: 's1', text: "Respond with a greeting and acknowledge the user's presence." }] })
    expect(parsePreparationReply(JSON.stringify({ goal: 'g', taskKind: 'analysis', criteria: ['a', 'b'], steps: ['x'], verificationStrategy: 'v' })))
      .toMatchObject({ criteria: [{ id: 'c1', text: 'a' }, { id: 'c2', text: 'b' }], steps: [{ id: 's1', text: 'x' }] })
  })

  it('joins string concatenation and derives a goal criterion when a contract kind has none', () => {
    const reply = parsePreparationReply(w2)
    expect(reply).toMatchObject({ taskKind: 'implementation', criteria: [{ id: 'goal', text: 'Explain formatHint' }] })
    expect(reply!.steps[1].text).toBe('Describe the hint:1. definition2. cases')
  })

  it('stays strict about unknown task kinds', () => {
    expect(parsePreparationReply(JSON.stringify({ goal: 'g', taskKind: 'x', criteria: [], steps: [], verificationStrategy: 'v' }))).toBeNull()
  })

  it('drops extra fields from a preparation reply', () => {
    expect(parsePreparationReply(JSON.stringify({ goal: 'g', taskKind: 'answer', reasoning: 'short', criteria: [{ id: 'c', text: 'c', priority: 1 }], steps: [{ id: 's', text: 's', done: false }], verificationStrategy: 'v' })))
      .toEqual({ goal: 'g', taskKind: 'answer', criteria: [{ id: 'c', text: 'c' }], steps: [{ id: 's', text: 's' }], verificationStrategy: 'v' })
  })

  it('shows the object shape of steps in the preparation prompt', () => {
    expect(phasePrompt('preparation', {})).toMatch(/"steps": \[\{\s*"id"/)
  })
})

it('reads the first JSON object when a model appends pretend tool calls after its contract', () => {
  // Shape captured from free-stack (Phase 0 rerun, S3): prose, contract, then tool-call JSON.
  const contract = { goal: 'Add isUnlimited', taskKind: 'implementation', criteria: [{ id: 'c1', text: 'exported' }], steps: [{ id: 's1', text: 'edit {braces} in "strings"' }], verificationStrategy: 'run the test file' }
  const text = `Tôi hiểu yêu cầu.\n${JSON.stringify(contract, null, 2)}\n\nBây giờ tôi sẽ đọc file.\n{\n  "name": "read_file",\n  "arguments": { "path": "a.ts" }\n}\n{ "name": "read_file", "arguments": { "path": "b.ts" } }`
  expect(parsePreparationReply(text)).toMatchObject({ goal: 'Add isUnlimited', steps: [{ id: 's1', text: 'edit {braces} in "strings"' }] })
  expect(parseReviewVerdict('Review done.\n{"passed": true, "issues": []}\n{"note": 1}')).toEqual({ passed: true, issues: [] })
})

describe('stripControlEcho', () => {
  it('cuts a weak-model echo of the phase prompt and keeps the prose before it', () => {
    const reply = 'Tìm hiểu formatHint.\n\n- formatHint: được gọi trong vòng lặp.\n\n[Phase data]\n{"originalGoal":"x","mode":"normal"}'
    expect(stripControlEcho(reply)).toEqual({ content: 'Tìm hiểu formatHint.\n\n- formatHint: được gọi trong vòng lặp.', echoed: true })
  })

  it('cuts at a repeated loop phase header', () => {
    expect(stripControlEcho('Answer.\n[Loop phase: execution]\nExecute the contract')).toEqual({ content: 'Answer.', echoed: true })
  })

  it('treats a reply that is only control JSON as no answer', () => {
    expect(stripControlEcho('{"goal":"g","taskKind":"analysis","criteria":[],"steps":[]}')).toEqual({ content: '', echoed: true })
    expect(stripControlEcho('```json\n{"passed":true,"criterionIds":[],"evidenceIds":[],"issues":[]}\n```')).toEqual({ content: '', echoed: true })
  })

  it('leaves ordinary answers alone, including JSON that is not control JSON and inline mentions', () => {
    for (const reply of ['The hint is built in core.ts.', '{"name":"keelson","version":"0.0.1"}', 'The prompt ends with a `[Phase data]` block.']) {
      expect(stripControlEcho(reply)).toEqual({ content: reply, echoed: false })
    }
  })
})

it('tells the verifier that evidence output is in the tool results above, not in phase data', () => {
  expect(phasePrompt('verify', {})).toMatch(/tool result.*call/i)
})

it('accepts issues written as objects by joining their text', () => {
  const verdict = parseVerifyVerdict(JSON.stringify({ passed: false, criterionIds: ['c1'], evidenceIds: ['E3'],
    issues: [{ criterionId: 'c1', evidenceIds: ['E3'], problem: 'Export missing.', action: 'Add the export.' }] }))
  expect(verdict).toEqual({ passed: false, criterionIds: ['c1'], evidenceIds: ['E3'], issues: ['c1: Export missing. Add the export.'] })
  expect(parseReviewVerdict(JSON.stringify({ passed: false, issues: [{ issue: 'Too vague' }] }))).toEqual({ passed: false, issues: ['Too vague'] })
})

describe('isSmallTalk', () => {
  it.each(['hi', 'Hello!', 'hey there', 'Thanks a lot :)', 'thank you so much', 'Chào bạn', 'xin chào', 'Cảm ơn nhiều nhé', 'tạm biệt', 'bye'])('treats %j as small talk', text => {
    expect(isSmallTalk(text)).toBe(true)
  })
  it.each(['ok', 'tiếp tục', 'hi, fix the login bug', 'thanks, now run the tests', 'chào, sửa file a.ts', 'hello world program in go', 'what is hi', ''])('does not treat %j as small talk', text => {
    expect(isSmallTalk(text)).toBe(false)
  })
  it('gives a contract the parser accepts', () => {
    expect(parsePreparationReply(JSON.stringify(smallTalkContract('hi')))).toMatchObject({ taskKind: 'conversation' })
  })
})
