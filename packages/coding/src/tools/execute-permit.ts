// ── Execute permit ───────────────────────────────────────────────────────────
// Runtime-issued permit required at the shared dispatchTool boundary, bound to
// the active task/request and reserved call.

export interface ExecutePermit {
  taskId: string
  requestId: string
  callId: string
  phase: 'executing'
  issuedAt: number
  expiresAt: number
}

export interface ExecutePermitContext {
  taskId: string
  requestId: string
  phase: string
}

const issued = new WeakMap<ExecutePermit, { context: ExecutePermitContext; consumed: boolean }>()

export function issueExecutePermit(ctx: ExecutePermitContext, callId: string, ttlMs = 60_000): ExecutePermit {
  if (ctx.phase !== 'executing') throw new Error('Execute permit requires an active Execute phase')
  const now = Date.now()
  const permit: ExecutePermit = Object.freeze({
    taskId: ctx.taskId,
    requestId: ctx.requestId,
    callId,
    phase: 'executing',
    issuedAt: now,
    expiresAt: now + ttlMs,
  })
  issued.set(permit, { context: ctx, consumed: false })
  return permit
}

export function validateExecutePermit(
  permit: ExecutePermit | undefined,
  ctx: ExecutePermitContext,
  callId: string,
  now: number = Date.now(),
): { ok: boolean; reason?: string } {
  if (!permit) return { ok: false, reason: 'missing_execute_permit' }
  const record = issued.get(permit)
  if (!record || record.consumed) return { ok: false, reason: 'unissued_or_consumed_permit' }
  if (permit.taskId !== ctx.taskId) return { ok: false, reason: 'mismatched_task' }
  if (permit.requestId !== ctx.requestId) return { ok: false, reason: 'mismatched_request' }
  if (permit.callId !== callId) return { ok: false, reason: 'mismatched_call' }
  if (permit.phase !== 'executing') return { ok: false, reason: 'wrong_phase' }
  if (ctx.phase !== 'executing') return { ok: false, reason: 'wrong_phase' }
  if (record.context.phase !== 'executing') return { ok: false, reason: 'wrong_phase' }
  if (now > permit.expiresAt) return { ok: false, reason: 'expired_permit' }
  return { ok: true }
}

/**
 * `admittedAt` is when the permit was validated before approval; human approval
 * time does not count against the TTL, but every other binding is rechecked.
 */
export function consumeExecutePermit(permit: ExecutePermit | undefined, ctx: ExecutePermitContext, callId: string, admittedAt: number = Date.now()): { ok: boolean; reason?: string } {
  const result = validateExecutePermit(permit, ctx, callId, admittedAt)
  if (result.ok) issued.get(permit!)!.consumed = true
  return result
}
