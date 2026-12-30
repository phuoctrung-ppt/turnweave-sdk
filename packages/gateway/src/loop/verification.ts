import { LOOP_MESSAGES as MSG } from '../messages/loop.ts'
import type { Loop, LoopFacts, LoopState, Requirements, TaskContract, TaskKind } from './loop.ts'
import type { Verdict } from './protocol.ts'

const DUTIES = ['verify', 'observation', 'check', 'review'] as const satisfies readonly (keyof Requirements)[]

export function criteriaOf(state: LoopState): TaskContract['criteria'] {
  const { criteria, goal } = state.contract
  return criteria.length ? criteria : [{ id: 'goal', text: goal }]
}

export function requirements<C>(state: LoopState, loop: Loop<C>, ctx: C, work: TaskKind['work'], hasTools: boolean): Requirements {
  const { contract, fallback, changed, evidence } = state
  const facts: LoopFacts = structuredClone({ changed, evidence })
  const asked = loop.requirements?.(structuredClone(contract), facts, ctx) ?? {}
  if (typeof asked !== 'object' || DUTIES.some(duty => !['undefined', 'boolean'].includes(typeof asked[duty])))
    throw new TypeError(MSG.invalidRequirements)
  const { check = false, review = false } = asked
  const observation = asked.observation === true || (work === 'observe' && hasTools)
  const verify = asked.verify === true || observation || check || review || changed || evidence.length > 0 || !!work || !!fallback
  return { verify, observation, check, review }
}

export function unmet(
  state: LoopState,
  work: TaskKind['work'],
  hasTools: boolean,
  { observation, check }: Pick<Requirements, 'observation' | 'check'>,
): string[] {
  const { evidence, changed } = state
  const checks = evidence.filter(({ kind }) => kind === 'check')
  const issues: string[] = []
  if (check) {
    if (!checks.length) issues.push(MSG.missingCheck)
    for (const { name, passed } of checks) if (!passed) issues.push(MSG.failedCheck(name!))
  } else if (observation && !evidence.some(({ kind, outdated }) => kind !== 'change' && !outdated)) issues.push(MSG.missingObservation)
  // Once a tool has run, a judge can tell from its result what was done.
  if (work === 'change' && hasTools && !changed && !evidence.length) issues.push(MSG.changeNeedsTools)
  return issues
}

export function judge(state: LoopState, verdict: Verdict, needs: Requirements, unmet: readonly string[]): string[] {
  if (!verdict.passed) return [...unmet, ...verdict.issues]
  if (verdict.blocked) return []
  if (unmet.length) return [...unmet, MSG.notBlocked]
  const issues: string[] = []
  const criteria = criteriaOf(state).map(({ id }) => id)
  // With a single criterion there is no doubt which one was meant.
  const named = criteria.length === 1 && !verdict.criterionIds.length ? criteria : verdict.criterionIds
  if (named.some(id => !criteria.includes(id))) issues.push(MSG.unknownCriteria)
  const open = criteria.filter(id => !named.includes(id))
  if (open.length) issues.push(MSG.uncoveredCriteria(open))
  const { evidence } = state
  const cited = verdict.evidenceIds.map(id => evidence.find(({ callId }, index) => id === callId || id.toUpperCase() === `E${index + 1}`))
  if (cited.includes(undefined)) issues.push(MSG.unknownEvidence)
  else if (evidence.length && !cited.length) issues.push(MSG.noEvidence)
  else if (cited.length && cited.every(item => item!.outdated)) issues.push(MSG.onlyOutdated)
  else if (needs.observation && cited.every(item => item!.kind === 'change' || item!.outdated)) issues.push(MSG.noLookup)
  return issues
}
