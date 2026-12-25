import {
  parsePreparation,
  type PreparationReply,
  type VerifyVerdict,
  type ReviewVerdict,
  type VerificationMode,
} from './loop-protocol.js'

import {
  isEligibleCheckCommand,
} from '../verification/command-eligibility.js'

export type { TaskKind } from './loop-protocol.js'

// ── Contracts ───────────────────────────────────────────────

export type ExecutionContract = PreparationReply

export type CompletionPhase =
  | 'verifying'
  | 'reviewing'
  | 'completing'

/** Documentation-only changes need no check run and, in `auto` mode, no review.
 * When a candidate that changed the workspace gets a review pass: `auto` only after a code file
 * (anything but documentation text) changed, `always` after any change, `off` never. */
export type ReviewMode = 'auto' | 'always' | 'off'

export const REVIEW_MODES: readonly ReviewMode[] = ['auto', 'always', 'off']

/** Says what counts, so a model that piped its checks through tail knows what to run instead. */
export const MISSING_CHECK_EVIDENCE = 'Missing required check evidence for current workspace revision. '
  + 'After your last edit, run the project checks as plain commands without pipes or redirection '
  + '(for example `npm test`, or `npm run typecheck && npm test`). Output filtered through tail, head or grep, '
  + 'or mixed with other commands, does not count because it can hide a failing exit status.'

const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i

export interface CompletionPolicy {
  verificationMode: VerificationMode
  requiresCheck: boolean
  requiresReview: boolean
}

// ── Evidence ────────────────────────────────────────────────

export interface CheckEvidence {
  id: string
  toolCallId: string
  command: string
  scope: string
  revision: number
  success: boolean
  startedAt: number
  completedAt: number
}

export interface ObservationEvidence {
  id: string
  revision: number
  scope: string
}

/**
 * A verdict is bound to a particular candidate,
 * workspace revision, evidence revision and scope.
 */
export interface CandidateStamp {
  candidateId: string
  revision: number
  evidenceRevision: number
  scope: string
}

// ── Completion ──────────────────────────────────────────────

export interface CompletionInput {
  candidateId: string
  candidateRevision: number
  hasCandidate: boolean
  childEvidencePending: boolean
  scope?: string
}

export interface CompletionDecision {
  ok: boolean
  issues: string[]
}

export interface ControllerSnapshot {
  contract: ExecutionContract | null
  revision: number
  evidenceRevision: number
  evidenceRequired: boolean
  mutated: boolean
  /** A code file changed this contract; absent in older checkpoints. */
  codeChanged?: boolean
  /** A documentation file changed this contract; absent in older checkpoints. */
  docChanged?: boolean
  checks: CheckEvidence[]
  observations: ObservationEvidence[]
}

// ── Helpers ─────────────────────────────────────────────────

function sameCandidate(
  left: CandidateStamp | undefined,
  right: CandidateStamp | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.candidateId === right.candidateId &&
    left.revision === right.revision &&
    left.evidenceRevision === right.evidenceRevision &&
    left.scope === right.scope
  )
}

/**
 * Completion authority.
 *
 * Model verdicts cannot override missing, invalid,
 * unrelated or stale runtime evidence.
 *
 * The controller determines completion obligations.
 * The orchestrator is responsible for executing phases.
 */
export class LoopController {
  constructor(private readonly reviewMode: ReviewMode = 'auto') {}

  private contract: ExecutionContract | null = null

  private revision = 0
  private evidenceRevision = 0

  private mutated = false
  private codeChanged = false
  private docChanged = false
  private evidenceRequired = false

  private checks: CheckEvidence[] = []

  private observations = new Map<
    string,
    ObservationEvidence
  >()

  private activeCandidate?: CandidateStamp

  private verified?: CandidateStamp
  private reviewed?: CandidateStamp

  private completionCandidate?: CandidateStamp

  private lastCompletionOk = false

  // ── Preparation ──────────────────────────────────────────

  prepare(input: ExecutionContract): ExecutionContract {
    const contract = parsePreparation(
      JSON.stringify(input),
    )

    if (!contract) {
      throw new Error('Invalid execution contract')
    }

    this.contract = contract

    this.revision = 0
    this.evidenceRevision = 0

    this.mutated = false
    this.codeChanged = false
    this.docChanged = false
    this.evidenceRequired = false

    this.checks = []
    this.observations.clear()

    this.activeCandidate = undefined

    this.invalidateVerdicts()

    return structuredClone(contract)
  }

  /**
   * Refine an existing contract without resetting runtime
   * evidence or mutation history.
   *
   * Useful when a simple answer escalates into an
   * evidence-backed task.
   *
   * Task kind cannot be changed through this method.
   */
  updateContract(
    input: ExecutionContract,
  ): ExecutionContract {
    if (!this.contract) {
      throw new Error('No execution contract')
    }

    const contract = parsePreparation(
      JSON.stringify(input),
    )

    if (!contract) {
      throw new Error('Invalid execution contract')
    }

    if (contract.taskKind !== this.contract.taskKind) {
      throw new Error(
        'Cannot change task kind during contract refinement',
      )
    }

    const policy = this.getCompletionPolicy()

    if (
      policy.verificationMode !== 'none' &&
      contract.criteria.length === 0
    ) {
      throw new Error(
        'Verification requires acceptance criteria',
      )
    }

    this.contract = contract

    this.evidenceRevision++
    this.activeCandidate = undefined

    this.invalidateVerdicts()

    return structuredClone(contract)
  }

  getContract(): ExecutionContract | null {
    return structuredClone(this.contract)
  }

  getRevision(): number {
    return this.revision
  }

  // ── Completion policy ─────────────────────────────────────

  /** Strict evidence: implementation work, or a turn that changed the workspace, or no contract yet. */
  requiresStrictEvidence(): boolean {
    return !this.contract || this.contract.taskKind === 'implementation' || this.mutated
  }

  getCompletionPolicy(): CompletionPolicy {
    if (!this.contract) {
      throw new Error('No execution contract')
    }

    // Actual workspace mutation always escalates
    // completion requirements.
    if (
      this.contract.taskKind === 'implementation' ||
      this.mutated
    ) {
      // Documentation-only changes have nothing to test; Verify still judges them.
      const docsOnly = this.docChanged && !this.codeChanged
      return {
        verificationMode: 'strict',
        requiresCheck: !docsOnly,
        requiresReview: this.reviewMode === 'always' || (this.reviewMode === 'auto' && this.codeChanged),
      }
    }

    // Evidence-backed execution requires verification,
    // but does not necessarily require tests or review.
    if (
      this.contract.taskKind === 'analysis' ||
      this.evidenceRequired ||
      this.observations.size > 0 ||
      this.checks.length > 0
    ) {
      return {
        verificationMode: 'evidence',
        requiresCheck: false,
        requiresReview: false,
      }
    }

    // Conversation and direct answers.
    return {
      verificationMode: 'none',
      requiresCheck: false,
      requiresReview: false,
    }
  }

  // ── Mutation tracking ─────────────────────────────────────

  /** `paths` are the workspace files a finished call changed, when known. */
  recordMutation(workspaceChanged = true, paths: readonly string[] = []): void {
    this.revision++

    this.mutated ||= workspaceChanged
    this.codeChanged ||= paths.some(path => !DOC_FILE.test(path))
    this.docChanged ||= paths.some(path => DOC_FILE.test(path))

    if (workspaceChanged) {
      this.evidenceRequired = true
    }

    // Previous observations and checks may no longer
    // describe the current workspace.
    this.observations.clear()
    this.checks = []
    this.onEvidenceChanged()
  }

  // ── Observation tracking ──────────────────────────────────

  recordObservation(
    id: string,
    scope = '.',
  ): void {
    if (!id.trim() || !scope.trim()) {
      return
    }

    const existing = this.observations.get(id)

    if (existing) {
      if (
        existing.revision !== this.revision ||
        existing.scope !== scope
      ) {
        throw new Error(
          `Conflicting observation ID: ${id}`,
        )
      }

      // Idempotent observation registration.
      return
    }

    if (
      this.checks.some(check => check.id === id)
    ) {
      throw new Error(`Duplicate evidence ID: ${id}`)
    }

    this.observations.set(id, {
      id,
      scope,
      revision: this.revision,
    })

    this.evidenceRequired = true

    this.onEvidenceChanged()
  }

  eligibleObservations(
    revision: number,
    scope: string,
  ): ObservationEvidence[] {
    return [...this.observations.values()]
      .filter(
        observation =>
          observation.revision === revision &&
          observation.scope === scope,
      )
      .map(observation => ({ ...observation }))
  }

  // ── Check tracking ────────────────────────────────────────

  recordCheck(evidence: CheckEvidence): void {
    if (
      !evidence.id.trim() ||
      !evidence.toolCallId.trim() ||
      !evidence.command.trim() ||
      !evidence.scope.trim() ||
      !isEligibleCheckCommand(evidence.command) ||
      evidence.revision !== this.revision ||
      !Number.isFinite(evidence.startedAt) ||
      !Number.isFinite(evidence.completedAt) ||
      evidence.completedAt < evidence.startedAt ||
      typeof evidence.success !== 'boolean'
    ) {
      return
    }

    if (this.observations.has(evidence.id)) {
      throw new Error(
        `Duplicate evidence ID: ${evidence.id}`,
      )
    }

    const existing = this.checks.find(
      check => check.id === evidence.id,
    )

    if (existing) {
      const identical =
        existing.toolCallId === evidence.toolCallId &&
        existing.command === evidence.command &&
        existing.scope === evidence.scope &&
        existing.revision === evidence.revision &&
        existing.success === evidence.success &&
        existing.startedAt === evidence.startedAt &&
        existing.completedAt === evidence.completedAt

      if (!identical) {
        throw new Error(
          `Conflicting check evidence ID: ${evidence.id}`,
        )
      }

      return
    }

    this.checks.push({ ...evidence })

    this.evidenceRequired = true

    this.onEvidenceChanged()
  }

  /**
   * Return the latest check result for each command
   * within the requested workspace revision and scope.
   *
   * A newer failed check supersedes an older successful
   * check of the same command.
   */
  private latestChecks(
    revision: number,
    scope: string,
  ): CheckEvidence[] {
    const latest = new Map<string, CheckEvidence>()

    for (const check of this.checks) {
      if (
        check.revision !== revision ||
        check.scope !== scope
      ) {
        continue
      }

      const command = check.command.trim()

      const previous = latest.get(command)

      if (
        !previous ||
        check.completedAt >= previous.completedAt
      ) {
        latest.set(command, check)
      }
    }

    return [...latest.values()].map(check => ({
      ...check,
    }))
  }

  eligibleChecks(
    revision: number,
    scope: string,
  ): CheckEvidence[] {
    return this.latestChecks(revision, scope)
      .filter(check => check.success)
  }

  /** Short references (E1, E2, …) for the evidence shown in phase data: checks first, then observations. */
  evidenceRefs(revision: number, scope: string): Array<{ ref: string; id: string }> {
    return [
      ...this.eligibleChecks(revision, scope).map(check => check.id),
      ...this.eligibleObservations(revision, scope).map(observation => observation.id),
    ].map((id, index) => ({ ref: `E${index + 1}`, id }))
  }

  /** Maps what a verdict cites to evidence IDs: exact, a short reference, or a unique near copy. */
  private resolveEvidenceIds(ids: string[], revision: number, scope: string): string[] {
    const refs = this.evidenceRefs(revision, scope)
    const known = new Set(refs.map(entry => entry.id))
    const loose = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, '')
    return ids.map(id => {
      if (known.has(id)) return id
      const byRef = refs.find(entry => entry.ref === id.trim().toUpperCase())
      if (byRef) return byRef.id
      const near = refs.filter(entry => loose(entry.id) === loose(id))
      return near.length === 1 ? near[0].id : id
    })
  }

  failedChecks(
    revision: number,
    scope: string,
  ): CheckEvidence[] {
    return this.latestChecks(revision, scope)
      .filter(check => !check.success)
  }

  hasEligibleCheck(
    revision: number,
    scope: string,
  ): boolean {
    return (
      this.eligibleChecks(revision, scope).length > 0
    )
  }

  /** Why the required-check obligation is unmet for a revision: missing evidence or unresolved failures. */
  private checkIssues(revision: number, scope: string): string[] {
    return [
      ...(this.hasEligibleCheck(revision, scope)
        ? []
        : [MISSING_CHECK_EVIDENCE]),
      ...this.failedCheckIssues(revision, scope),
    ]
  }

  private failedCheckIssues(revision: number, scope: string): string[] {
    return this.failedChecks(revision, scope)
      .map(failure => `Unresolved failed check: ${failure.command}`)
  }

  // ── Evidence and verdict invalidation ─────────────────────

  private onEvidenceChanged(): void {
    this.evidenceRevision++

    this.activeCandidate = undefined

    this.invalidateVerdicts()
  }

  invalidateVerdicts(): void {
    this.verified = undefined
    this.reviewed = undefined

    this.completionCandidate = undefined
    this.lastCompletionOk = false
  }

  // ── Candidate tracking ────────────────────────────────────

  /**
   * Register a candidate before entering the completion
   * pipeline.
   *
   * candidateId must uniquely identify immutable candidate
   * content. Prefer a content hash or unique runtime ID.
   */
  registerCandidate(
    candidateId: string,
    candidateRevision: number,
    scope = '.',
  ): CandidateStamp {
    if (!this.contract) {
      throw new Error('No execution contract')
    }

    if (!candidateId.trim()) {
      throw new Error('Invalid candidate ID')
    }

    if (!scope.trim()) {
      throw new Error('Invalid candidate scope')
    }

    if (candidateRevision !== this.revision) {
      throw new Error('Cannot register stale candidate')
    }

    const candidate: CandidateStamp = {
      candidateId,
      revision: candidateRevision,
      evidenceRevision: this.evidenceRevision,
      scope,
    }

    if (
      !sameCandidate(
        this.activeCandidate,
        candidate,
      )
    ) {
      this.invalidateVerdicts()
    }

    this.activeCandidate = candidate

    return { ...candidate }
  }

  private isCurrentCandidate(
    candidate: CandidateStamp,
  ): boolean {
    return (
      sameCandidate(candidate, this.activeCandidate) &&
      candidate.revision === this.revision &&
      candidate.evidenceRevision ===
        this.evidenceRevision
    )
  }

  // ── Completion preflight ──────────────────────────────────

  canComplete(
    input: CompletionInput,
  ): CompletionDecision {
    const issues: string[] = []

    const scope = input.scope ?? '.'

    this.completionCandidate = undefined
    this.lastCompletionOk = false

    const policy = this.contract
      ? this.getCompletionPolicy()
      : null

    const candidate = this.activeCandidate

    if (!this.contract) {
      issues.push('No execution contract')
    }

    if (!input.hasCandidate) {
      issues.push('No candidate answer')
    }

    if (input.childEvidencePending) {
      issues.push(
        'Undelivered child evidence at completion boundary',
      )
    }

    if (input.candidateRevision !== this.revision) {
      issues.push('Stale candidate revision')
    }

    if (
      !candidate ||
      !this.isCurrentCandidate(candidate) ||
      candidate.candidateId !== input.candidateId ||
      candidate.scope !== scope ||
      candidate.revision !== input.candidateRevision
    ) {
      issues.push(
        'Candidate is not registered or is stale',
      )
    }

    if (
      policy &&
      policy.verificationMode !== 'none' &&
      this.contract?.criteria.length === 0
    ) {
      issues.push(
        'Missing acceptance criteria for verification',
      )
    }

    if (policy?.requiresCheck) {
      issues.push(...this.checkIssues(this.revision, scope))
    }

    this.lastCompletionOk = issues.length === 0

    if (this.lastCompletionOk && candidate) {
      this.completionCandidate = { ...candidate }
    } else {
      this.verified = undefined
      this.reviewed = undefined
    }

    return {
      ok: this.lastCompletionOk,
      issues,
    }
  }

  // ── Verification ──────────────────────────────────────────

  recordVerification(
    verdict: VerifyVerdict,
    candidate: CandidateStamp,
  ): CompletionDecision {
    if (!this.isCurrentCandidate(candidate)) {
      return {
        ok: false,
        issues: [
          'Verification belongs to a stale candidate',
        ],
      }
    }

    this.invalidateVerdicts()

    const issues = [...verdict.issues]

    if (!this.contract) {
      return {
        ok: false,
        issues: ['No execution contract'],
      }
    }

    // Weak models cite evidence loosely and skip the only criterion; read what they meant.
    const [only, ...others] = this.contract.criteria
    verdict = {
      ...verdict,
      criterionIds: verdict.passed && verdict.criterionIds.length === 0 && only && others.length === 0
        ? [only.id] : verdict.criterionIds,
      evidenceIds: this.resolveEvidenceIds(verdict.evidenceIds, candidate.revision, candidate.scope),
    }

    const policy = this.getCompletionPolicy()

    if (policy.verificationMode === 'none') {
      return {
        ok: false,
        issues: [
          'Verification is not required for this candidate',
        ],
      }
    }

    const required = new Set(
      this.contract.criteria.map(
        criterion => criterion.id,
      ),
    )

    if (required.size === 0) {
      issues.push('Missing acceptance criteria')
    }

    const referencedCriteria = new Set(
      verdict.criterionIds,
    )

    if (
      referencedCriteria.size !==
        verdict.criterionIds.length ||
      verdict.criterionIds.some(
        id => !required.has(id),
      )
    ) {
      issues.push(
        'Verify referenced duplicate or unknown criteria',
      )
    }

    if (
      verdict.passed &&
      (
        referencedCriteria.size !== required.size ||
        [...required].some(
          id => !referencedCriteria.has(id),
        )
      )
    ) {
      issues.push(
        'Verify must cover every acceptance criterion exactly once',
      )
    }

    const eligible = this.eligibleChecks(
      candidate.revision,
      candidate.scope,
    )

    const observations = this.eligibleObservations(
      candidate.revision,
      candidate.scope,
    )

    const known = new Set([
      ...observations.map(
        observation => observation.id,
      ),
      ...eligible.map(check => check.id),
    ])

    if (
      new Set(verdict.evidenceIds).size !==
      verdict.evidenceIds.length
    ) {
      issues.push(
        'Verify referenced duplicate evidence IDs',
      )
    }

    if (
      verdict.evidenceIds.some(
        id => !known.has(id),
      )
    ) {
      issues.push(
        'Verify referenced unknown, stale or invalid evidence',
      )
    }

    if (
      verdict.passed &&
      known.size > 0 &&
      verdict.evidenceIds.length === 0
    ) {
      issues.push(
        'Verify must reference relevant available evidence',
      )
    }

    if (
      policy.requiresCheck &&
      !eligible.some(
        check => verdict.evidenceIds.includes(check.id),
      )
    ) {
      issues.push(
        'Verify must reference a successful current-scope check',
      )
    }

    if (policy.requiresCheck) {
      issues.push(...this.failedCheckIssues(candidate.revision, candidate.scope))
    }

    const ok =
      verdict.passed &&
      issues.length === 0

    if (ok) {
      this.verified = { ...candidate }
    }

    return {
      ok,
      issues: issues.length > 0
        ? issues
        : ok
          ? []
          : ['Verification rejected the candidate'],
    }
  }

  // ── Review ────────────────────────────────────────────────

  recordReview(
    verdict: ReviewVerdict,
    candidate: CandidateStamp,
  ): CompletionDecision {
    if (!this.isCurrentCandidate(candidate)) {
      return {
        ok: false,
        issues: [
          'Review belongs to a stale candidate',
        ],
      }
    }

    this.reviewed = undefined

    const issues = [...verdict.issues]

    if (!sameCandidate(this.verified, candidate)) {
      issues.push(
        'Review requires current candidate verification',
      )
    }

    const ok =
      verdict.passed &&
      issues.length === 0

    if (ok) {
      this.reviewed = { ...candidate }
    }

    return {
      ok,
      issues: issues.length > 0
        ? issues
        : ok
          ? []
          : ['Review rejected the candidate'],
    }
  }

  // ── Adaptive completion routing ──────────────────────────

  /**
   * Resolve the next required completion phase.
   *
   * This does not authorize completion. The orchestrator
   * must still call canComplete and authorizeCompletion.
   */
  getNextCompletionPhase(): CompletionPhase {
    const policy = this.getCompletionPolicy()

    const candidate = this.activeCandidate

    if (
      !candidate ||
      !this.isCurrentCandidate(candidate)
    ) {
      throw new Error(
        'No current candidate registered',
      )
    }

    if (
      policy.verificationMode !== 'none' &&
      !sameCandidate(this.verified, candidate)
    ) {
      return 'verifying'
    }

    if (
      policy.requiresReview &&
      !sameCandidate(this.reviewed, candidate)
    ) {
      return 'reviewing'
    }

    return 'completing'
  }

  // ── Completion authorization ─────────────────────────────

  authorizeCompletion(): boolean {
    const candidate = this.completionCandidate

    if (
      !this.contract ||
      !this.lastCompletionOk ||
      !candidate ||
      !this.isCurrentCandidate(candidate)
    ) {
      return false
    }

    const policy = this.getCompletionPolicy()

    const verificationSatisfied =
      policy.verificationMode === 'none' ||
      sameCandidate(this.verified, candidate)

    const reviewSatisfied =
      !policy.requiresReview ||
      sameCandidate(this.reviewed, candidate)

    const checkSatisfied =
      !policy.requiresCheck ||
      this.checkIssues(candidate.revision, candidate.scope).length === 0

    return (
      verificationSatisfied &&
      reviewSatisfied &&
      checkSatisfied
    )
  }

  // ── Persistence ────────────────────────────────────────────

  snapshot(): ControllerSnapshot {
    return structuredClone({
      contract: this.contract,
      revision: this.revision,
      evidenceRevision: this.evidenceRevision,
      evidenceRequired: this.evidenceRequired,
      mutated: this.mutated,
      codeChanged: this.codeChanged,
      docChanged: this.docChanged,
      checks: this.checks,
      observations: [
        ...this.observations.values(),
      ],
    })
  }

  restore(snapshot: ControllerSnapshot): void {
    const contract = snapshot.contract
      ? parsePreparation(
          JSON.stringify(snapshot.contract),
        )
      : null

    if (snapshot.contract && !contract) {
      throw new Error(
        'Invalid execution contract in snapshot',
      )
    }

    this.contract = contract

    this.revision = snapshot.revision

    this.evidenceRevision =
      snapshot.evidenceRevision + 1

    this.mutated = snapshot.mutated
    // Older checkpoints did not record which files changed: keep their review obligation.
    this.codeChanged = snapshot.codeChanged ?? snapshot.mutated
    this.docChanged = snapshot.docChanged ?? false

    this.evidenceRequired =
      snapshot.evidenceRequired ||
      snapshot.checks.length > 0 ||
      snapshot.observations.length > 0

    this.checks = structuredClone(
      snapshot.checks,
    )

    this.observations = new Map(
      snapshot.observations.map(
        observation => [
          observation.id,
          { ...observation },
        ],
      ),
    )

    // Never restore completion authority blindly.
    // A resumed task must register a current candidate
    // and satisfy its completion policy again.
    this.activeCandidate = undefined

    this.invalidateVerdicts()
  }
}