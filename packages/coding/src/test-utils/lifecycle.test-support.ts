import type { ModelEvent, ModelRequest } from '../contracts/model.js'

/** Explicit structured control replies for execution-focused provider doubles.
 * Execution streams, tools, policy, real evidence collection and quota accounting remain real.
 * Full lifecycle protocol failures are covered in enforced-loop.test.ts.
 * The default kind, `answer`, needs no tool and no verify; pass `analysis` to exercise verification.
 */
export function lifecycleControlEvents(request: ModelRequest, taskKind: 'answer' | 'analysis' = 'answer'): ModelEvent[] | undefined {
  const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content
  const stage = prompt && /^\[Loop phase: (\w+)\]/.exec(prompt)?.[1]
  if (!stage || stage === 'execution') return undefined
  const data = JSON.parse(prompt!.split('\n[Phase data]\n')[1])
  const verdict = stage === 'preparation' ? {
    goal: data.originalGoal || 'Handle the current request', taskKind,
    criteria: [{ id: 'c1', text: 'Satisfy the actual request using the observed results' }],
    steps: [{ id: 's1', text: 'Execute the requested task' }], verificationStrategy: 'Use actual observations; validate any changes',
  } : stage === 'verify' ? { passed: true, criterionIds: ['c1'], evidenceIds: [...data.checks, ...data.observations].map((c: { id: string }) => c.id), issues: [] }
    : { passed: true, issues: [] }
  return [{ type: 'text-delta', text: JSON.stringify(verdict) }, { type: 'end' }]
}
