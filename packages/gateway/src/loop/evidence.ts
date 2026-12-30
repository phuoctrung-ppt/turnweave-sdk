import type { ToolCall } from '../contracts/model.ts'
import { LOOP_MESSAGES as MSG } from '../messages/loop.ts'
import type { ToolResult } from '../tools/tool.ts'
import type { EvidenceReport, LoopState } from './loop.ts'
import { countRepeat, signature } from './progress.ts'

const EXCERPT = 300
const RESTLESS = 2

export const restless = (state: LoopState): boolean => (state.disturbed ?? 0) >= RESTLESS

/** A change from outside has cost an answer or a check. */
export function disturb(state: LoopState): void {
  state.disturbed = (state.disturbed ?? 0) + 1
}

/** What the turn itself changed stays true; a lookup or check may no longer describe the source. */
export function outdate(state: LoopState): boolean {
  const current = state.evidence.some(({ kind, outdated }) => kind !== 'change' && !outdated)
  state.evidence = state.evidence
    .filter(({ kind }) => kind !== 'check')
    .map(item => (item.kind === 'observation' ? { ...item, outdated: true } : item))
  state.repeats = {}
  delete state.checkProposed
  return current
}

export function readReport(tool: string, report: EvidenceReport | undefined): EvidenceReport | undefined {
  if (report === undefined) return undefined
  if (['observation', 'change', 'nothing'].includes(report?.kind)) return { kind: report.kind } as EvidenceReport
  if (report?.kind === 'check' && typeof report.name === 'string' && report.name.trim() && typeof report.passed === 'boolean') return report
  throw new TypeError(MSG.invalidEvidence(tool))
}

/** Record a finished call after sourceVersion and the evidence hook have been consulted. */
export async function record(
  state: LoopState,
  call: ToolCall,
  effect: 'read' | 'write',
  result: ToolResult,
  durationMs: number | undefined,
  moved: boolean,
  shown: EvidenceReport,
): Promise<void> {
  if (moved && (effect === 'read' || shown.kind === 'check')) {
    if (restless(state)) moved = false
    else if (shown.kind !== 'nothing') disturb(state)
  }
  // Whoever changed it, nobody can tell which state the call has seen.
  if (moved) shown = { kind: effect === 'write' ? 'change' : 'nothing' }
  if (moved || shown.kind === 'change') outdate(state)
  const { lastCheck } = state
  if (shown.kind === 'check') {
    const { name: tool, arguments: input } = structuredClone(call)
    state.lastCheck = { tool, arguments: input, passed: shown.passed && !result.isError, ...(durationMs !== undefined && { durationMs }) }
  } else if (lastCheck && (await signature(call)) === (await signature({ id: '', name: lastCheck.tool, arguments: lastCheck.arguments }))) {
    // It did not come to a result this time, or changed something itself.
    delete state.lastCheck
  } else if (lastCheck && shown.kind === 'change') lastCheck.outdated = true

  if (shown.kind === 'change') {
    state.changed = true
    state.sinceChange = 0
    state.rejections = 0
    state.hints = []
  } else await countRepeat(state, call, result)
  if (shown.kind === 'nothing') return
  if (shown.kind === 'check') {
    const { name } = shown
    state.evidence = state.evidence.filter(known => known.name !== name)
  }
  state.evidence.push({
    callId: call.id,
    tool: call.name,
    kind: shown.kind,
    input: JSON.stringify(call.arguments).slice(0, EXCERPT),
    result: result.content.slice(0, EXCERPT),
    ...(shown.kind === 'check' && { name: shown.name, passed: shown.passed && !result.isError }),
  })
}
