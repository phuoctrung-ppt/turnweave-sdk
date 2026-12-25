import { APPROVAL_MESSAGES } from '../messages/cli.js'

export interface ApprovalRequestView {
  id: string
  toolName: string
  summary: string
  diff?: string[]
  /**
   * When set, the user may answer "always" and later requests with the same
   * key are approved for the rest of the session without asking.
   */
  alwaysKey?: string
  /** Short label for the "always" choice, e.g. "all file edits". */
  alwaysLabel?: string
}

interface Pending {
  request: ApprovalRequestView
  resolve(approved: boolean): void
  cleanup(): void
}

/** Show approvals one at a time; chat input is locked while an approval is pending. */
export class ApprovalGate {
  private pending?: Pending
  private readonly queue: Pending[] = []
  private listener?: (request: ApprovalRequestView | undefined) => void
  private autoListener?: (request: ApprovalRequestView) => void
  private readonly sessionAllowed = new Set<string>()

  onChange(listener: (request: ApprovalRequestView | undefined) => void): void {
    this.listener = listener
  }

  /** Called for every request approved by an earlier "always" answer (for audit output). */
  onSessionApproved(listener: (request: ApprovalRequestView) => void): void {
    this.autoListener = listener
  }

  /** Forget every "always" answer; called when a new session starts. */
  clearSessionApprovals(): void {
    this.sessionAllowed.clear()
  }

  request(request: ApprovalRequestView, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    if (request.alwaysKey !== undefined && this.sessionAllowed.has(request.alwaysKey)) {
      try { this.autoListener?.(request) } catch { /* audit hooks do not change the answer */ }
      return Promise.resolve(true)
    }
    return new Promise(resolve => {
      const pending: Pending = {
        request, resolve,
        cleanup: () => signal?.removeEventListener('abort', abort),
      }
      const abort = () => {
        if (this.pending === pending) {
          this.settle(false)
          return
        }
        const index = this.queue.indexOf(pending)
        if (index < 0) return
        this.queue.splice(index, 1)
        pending.cleanup()
        pending.resolve(false)
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.queue.push(pending)
      if (!this.pending) this.promote()
    })
  }

  current(): ApprovalRequestView | undefined {
    return this.pending?.request
  }

  acceptsChatInput(): boolean {
    return this.pending === undefined
  }

  /** Answer the current request. `always` also approves this key for the rest of the session. */
  answer(approved: boolean, always = false): boolean {
    const pending = this.pending
    if (!pending) return false
    const key = pending.request.alwaysKey
    if (approved && always && key !== undefined) {
      this.sessionAllowed.add(key)
      // Queued requests with the same key no longer need an answer.
      for (const queued of this.queue.filter(item => item.request.alwaysKey === key)) {
        this.queue.splice(this.queue.indexOf(queued), 1)
        queued.cleanup()
        try { this.autoListener?.(queued.request) } catch { /* audit only */ }
        queued.resolve(true)
      }
    }
    this.settle(approved)
    return true
  }

  /** Ctrl+C while an approval is pending: deny it so the tool does not run. */
  cancel(): void {
    this.settle(false)
  }

  private settle(approved: boolean): void {
    const pending = this.pending
    if (!pending) return
    this.pending = undefined
    pending.cleanup()
    pending.resolve(approved)
    this.promote()
  }

  private promote(): void {
    this.pending = this.queue.shift()
    this.listener?.(this.pending?.request)
  }
}

/** Run controller: Ctrl+C cancels the current turn without closing the session. */
export class RunController {
  private controller?: AbortController

  isRunning(): boolean {
    return this.controller !== undefined
  }

  start(): AbortSignal {
    if (this.controller) throw new Error(APPROVAL_MESSAGES.anotherRunActive)
    this.controller = new AbortController()
    return this.controller.signal
  }

  abort(): boolean {
    if (!this.controller) return false
    this.controller.abort()
    return true
  }

  finish(): void {
    this.controller = undefined
  }
}
