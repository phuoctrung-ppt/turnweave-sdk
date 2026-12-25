import { appendToolDelta } from '@turnweave/gateway'
import { randomUUID } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { setTimeout as delay } from 'node:timers/promises'
import { BudgetExceededError } from '../providers/budget.js'
import { ProviderError, type ImageRef, type ModelEvent, type ModelMessage, type ModelToolSpec, type ProviderAdapter, type ProviderState, type ToolCall } from '../contracts/model.js'
import { recordToolSignature, type LoopStateName } from './loop-state.js'
import { LoopGuard, LoopLimitError, type TaskAllowance } from './loop-guard.js'
import { LoopInterrupted, LoopMachine } from './loop-machine.js'
import { CONTROL_REPAIR_PREFIX, controlRepairPrompt, requiresContract, parsePreparationReply, fallbackPreparation, isSmallTalk, smallTalkContract, parseVerifyVerdict, parseReviewVerdict, phasePrompt, stripControlEcho, type LoopStage, type TaskKind } from './loop-protocol.js'
import { toolSignatureHash, type TurnProgress } from './progress.js'
import { WorkspaceEvidenceTracker } from '../workspace/evidence-tracker.js'
import { requestBudget, requestMessages } from './request-context.js'
import { compactInTask, countUnits, needsCompaction } from './in-task-compaction.js'
import { buildTaskSummary } from './task-summary.js'
import { ATTACHMENT_LIMITS, editedPaths, renderRecentFiles } from './compaction-attachments.js'
import { EDIT_TOOLS, RECHECK_TIMEOUT_MS, shouldRecheck } from './recheck.js'
import { SYSTEM_PROMPT } from './prompt.js'
import { MessageHistory } from './message-history.js'
import { ToolExecutor, canViewImages, relevantExternalChanges } from './tool-executor.js'
import { ToolBatchRunner } from './tool-batch.js'
import { retrieveTurnContext } from './context-retriever.js'
import { parseToolCallFromText, toToolCall, type PendingToolCall } from './tool-call.js'
import { interruptible } from './interruptible.js'
import { providerRetryDelay } from './provider-retry.js'
import { CONTROL_OUTPUT_TOKENS, EXECUTION_OUTPUT_TOKENS, OutputGuard, type OutputCut } from './output-guard.js'
import { CONTINUE_FROM_TOOL_RESULTS, RECHECK_ID, STAGE_STATE, createTurn, isFinished, restoreTurn, resumeStoppedTurn, snapshotTurn, turnDeadline, type ActiveTurn } from './active-turn.js'
import type { AgentLoopSnapshot } from './loop-snapshot.js'
import type { ExecutionContract } from './loop-controller.js'
import { MISSING_CHECK_EVIDENCE } from './loop-controller.js'
import type { AgentOptions, AgentResult, TaskHandoffBudget } from './types.js'
import { AGENT_MESSAGES } from '../messages/agent.js'
import { ToolRegistry, type ToolDefinition } from '../tools/registry.js'
import { fileTools } from '../tools/file-tools.js'
import { shellTools } from '../tools/shell.js'
import { PolicyEngine, type PolicyMode } from '../policy/engine.js'
import { settings } from '../config/settings.js'
import { composeSystemPrompt, sortToolSpecs } from '../prompts/composer.js'
import { createSkillTools } from '../skills/tools.js'

export type { AgentOptions, AgentResult, AgentSkillOptions, TaskHandoffBudget } from './types.js'

type Recovery = ReturnType<TurnProgress['takeRecovery']>

/** One model reply: streamed text, the calls it requested, and opaque provider state. */
interface Reply {
  content: string
  toolCalls: ToolCall[]
  /** Calls whose arguments could not be parsed, keyed by id; paired with this error instead of dispatch. */
  invalidCalls?: Map<string, string>
  providerState?: ProviderState
  /** Set when the runtime stopped reading the stream before the provider ended it. */
  cut?: OutputCut
}

/** One provider stream read to its end or to an output cut, before tool calls are parsed. */
interface StreamedReply {
  content: string
  providerState?: ProviderState
  pendingCalls: Map<string, PendingToolCall>
  cut?: OutputCut
  /** Length of text to keep when the cut was a repetition. */
  keep?: number
}

/** State shared by every step of a single run of a turn (one chat/retry/continuation call). */
interface Run {
  turn: ActiveTurn
  tracker: WorkspaceEvidenceTracker
  signal: AbortSignal
  machine: LoopMachine
  timedOut: () => boolean
  published: string
}

const NO_CONTEXT = { hint: '', retrieved: '', diagnostics: '' }
const LOAD_TOOL = 'load_tool'
/** Tools that act on existing subagents; useless before the first spawn_agent. */
/** Write tools an analysis turn keeps, to write a plan or report the user asked for. */
const DOCUMENT_TOOLS = new Set(['str_replace', 'write_file'])
const VIEW_IMAGE = 'view_image'
const SUBAGENT_MANAGEMENT = new Set(['cancel_agent', 'integrate_agent', 'list_agents', 'send_agent', 'wait_agent'])

/** First sentence of a description, at most 120 characters, for one-line listings. */
function firstSentence(text: string): string {
    const sentence = /^[^\n]*?[.!?](?=\s|$)/.exec(text.trim())?.[0] ?? text.trim().split('\n')[0]
    return sentence.length > 120 ? `${sentence.slice(0, 117)}...` : sentence
}

/** setTimeout fires immediately for delays above 2^31-1 ms; long deadlines are re-armed in chunks. */
const MAX_TIMER_DELAY = 2 ** 31 - 1

function armDeadline(deadlineAt: number, onExpire: () => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = () => {
        const remaining = deadlineAt - Date.now()
        if (remaining <= 0) return onExpire()
        timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY))
    }
    if (Number.isFinite(deadlineAt)) arm()
    return () => { if (timer !== undefined) clearTimeout(timer) }
}

/**
 * The agent loop. A turn moves through preparation (a JSON contract), execution
 * (tool calls), verify and review; an answer is published only once runtime
 * evidence authorizes completion.
 */
export class Agent {
    private readonly history: MessageHistory
    private readonly sessionId = randomUUID()
    private readonly registry = new ToolRegistry()
    private readonly contextWindow: number
    private readonly toolBatches: ToolBatchRunner
    private policy: PolicyEngine
    private policyMode: PolicyMode
    private toolSpecs: ModelToolSpec[] = []
    /** Deferred tools the model has loaded this session; offered with full schemas. */
    private readonly loadedTools = new Set<string>()
    private model: string
    private activeTurn?: ActiveTurn
    private retryableResponse = false
    private running = false
    private workspaceTracker?: WorkspaceEvidenceTracker

    constructor(
        private provider: ProviderAdapter,
        private readonly options: AgentOptions,
    ) {
        this.model = options.model
        this.contextWindow = options.contextWindow ?? settings.agent.contextWindow
        if (!Number.isSafeInteger(this.contextWindow) || this.contextWindow < 1024) throw new RangeError('agent.contextWindow must be an integer >= 1024')
        // Each agent owns its load_tool: a parent's would load into the parent's list.
        for (const tool of options.initialTools ?? [...fileTools, ...shellTools]) if (tool.name !== LOAD_TOOL) this.registry.register(tool)
        if (options.skills) {
            for (const tool of createSkillTools({ registry: options.skills.registry, trace: options.skills.trace })) this.registry.register(tool)
        }
        this.registry.register(this.loadToolDefinition())
        this.policyMode = options.mode ?? 'normal'
        this.policy = new PolicyEngine({ mode: this.policyMode, workspaceRoot: this.workspaceRoot(), permissions: options.permissions ?? settings.safety })
        this.refreshToolSpecs()
        const executor = new ToolExecutor({ registry: this.registry, getPolicy: () => this.policy, options, sessionId: this.sessionId,
            getTurn: () => this.activeTurn, checkpoint: () => this.checkpoint(), tracker: () => this.tracker() })
        this.history = new MessageHistory(this.buildSystemPrompt())
        this.toolBatches = new ToolBatchRunner({ registry: this.registry, history: this.history, options,
            dispatch: (call, signal) => executor.dispatch(call, signal) })
    }

    // ── Public API ───────────────────────────────────────────────────────────

    hasRetryableResponse(): boolean {
        return this.retryableResponse && !this.running
    }

    async retryLastResponse(signal: AbortSignal = new AbortController().signal): Promise<AgentResult> {
        if (!this.hasRetryableResponse()) throw new Error(AGENT_MESSAGES.noRetryableResponse)
        return this.runTurn(signal)
    }

    async chat(userMessage: string, signal: AbortSignal = new AbortController().signal, retrievalQuery?: string, requiredTaskKind?: TaskKind, handoff?: TaskHandoffBudget, images?: ImageRef[]): Promise<AgentResult> {
        this.assertIdle()
        this.discardPendingControlAttempt()
        this.history.append({ role: 'user', content: userMessage,
            ...(retrievalQuery !== undefined && retrievalQuery !== userMessage && { retrievalQuery: retrievalQuery.slice(0, 2000) }),
            ...(images?.length && { images }) })
        this.activeTurn = createTurn({ goal: this.history.latestGoal(), requiredTaskKind, limits: this.options.limits, deadlineAt: this.options.deadlineAt, handoff, review: this.options.review })
        return this.runTurn(signal)
    }

    /** Only actual delivered reports may resume a repetition stop; other hard stops remain stopped. */
    async continueWithReports(report: string, signal: AbortSignal): Promise<AgentResult> {
        if (!report.trim()) throw new Error('Report continuation requires new evidence')
        this.assertIdle()
        const turn = this.activeTurn
        if (turn?.state.name !== 'stopped') return this.chat(report, signal, '')
        if (turn.state.stopReason !== 'repeated_tool_call') return this.result(turn, '')
        this.history.append({ role: 'user', content: report, retrievalQuery: '', internal: true })
        resumeStoppedTurn(turn)
        return this.runTurn(signal)
    }

    reset(): void {
        this.assertIdle()
        this.retryableResponse = false
        this.activeTurn = undefined
        this.options.contextEngine?.reset()
        this.history.replaceBody([])
    }

    /** Capture the originating task, so later user tasks cannot reset a descendant's allowance. */
    taskAllowance(): TaskAllowance | undefined {
        const turn = this.running ? this.activeTurn : undefined
        if (!turn) return undefined
        const deadlineAt = turnDeadline(turn, this.options.deadlineAt)
        const reserve = (kind: 'request' | 'tool') => {
            const decision = new LoopGuard(turn.limits).check({ ...turn.state,
                iteration: kind === 'request' ? turn.state.iteration : 0, lastToolSignature: undefined, repeatedToolCalls: 0, consecutiveErrors: 0 })
            if (Date.now() >= deadlineAt) throw new LoopLimitError('timeout')
            if (!decision.ok) throw new LoopLimitError(decision.reason!)
            if (kind === 'request') turn.state.iteration++
            else turn.state.toolCallCount++
        }
        return { deadlineAt, reserveRequest: () => reserve('request'), reserveTool: () => reserve('tool'), flush: () => this.activeTurn === turn ? this.checkpoint() : Promise.resolve() }
    }

    getLoopSnapshot(): AgentLoopSnapshot | undefined {
        const turn = this.activeTurn
        if (!turn) return undefined
        return snapshotTurn(turn, { policyMode: this.policyMode, retryable: this.retryableResponse, interrupted: this.history.hasUnpairedToolCalls() })
    }

    restoreLoopSnapshot(saved: AgentLoopSnapshot | undefined): void {
        this.assertIdle('Cannot restore a running task')
        if (!saved) return
        const turn = restoreTurn(saved, this.options.review)
        this.setPolicyMode(saved.policyMode ?? 'plan')
        this.activeTurn = turn
        this.retryableResponse = saved.retryable && !saved.interrupted && !['done', 'stopped'].includes(saved.state.name)
    }

    /** Replace the conversation with saved history; the runtime always owns the system prompt. */
    restoreHistory(messages: ModelMessage[]): void {
        this.assertIdle()
        if (messages.some(message => message.role === 'system')) throw new Error(AGENT_MESSAGES.restoredHistoryHasSystemMessage)
        this.retryableResponse = false
        this.activeTurn = undefined
        this.history.replaceBody(messages)
        this.options.contextEngine?.restore(messages)
    }

    getHistory(): ModelMessage[] {
        return [...this.history.all()]
    }

    getToolNames(): string[] {
        return this.registry.list().map(tool => tool.name)
    }

    setModel(model: string): void {
        this.assertIdle()
        this.retryableResponse = false
        this.model = model
    }

    setProvider(provider: ProviderAdapter): void {
        this.assertIdle()
        this.retryableResponse = false
        this.provider = provider
    }

    getPolicyMode(): PolicyMode {
        return this.policyMode
    }

    /** Switch policy mode for the next dispatch; the system prompt is rebuilt to reflect plan rules. */
    setPolicyMode(mode: PolicyMode): void {
        this.assertIdle()
        if (this.policyMode === mode) return
        this.policyMode = mode
        this.policy = this.policy.withMode(mode)
        this.history.setSystem(this.buildSystemPrompt())
    }

    /** Register a new tool (for example MCP) and refresh the tool list for the next request. */
    registerTool(tool: ToolDefinition): void {
        try { this.registry.register(tool) } catch { /* duplicate tool name; keep existing */ }
        this.refreshToolSpecs()
    }

    unregisterTool(name: string): boolean {
        const removed = this.registry.unregister(name)
        if (removed) this.refreshToolSpecs()
        return removed
    }

    /** Reload the skill catalog from disk and put the new list into the next system prompt. */
    reloadSkills(): void {
        if (!this.options.skills) return
        this.options.skills.registry.reload()
        this.history.setSystem(this.buildSystemPrompt())
    }

    // ── Turn loop ────────────────────────────────────────────────────────────

    private async runTurn(signal: AbortSignal): Promise<AgentResult> {
        this.assertIdle()
        const turn = this.activeTurn
        if (!turn) throw new Error(AGENT_MESSAGES.noRetryableResponse)
        turn.controlRetries = 0
        turn.generation++
        this.running = true
        this.retryableResponse = false
        const controller = new AbortController()
        const abort = () => controller.abort(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        let timedOut = false
        const deadlineAt = turnDeadline(turn, this.options.deadlineAt)
        const cancelDeadline = armDeadline(deadlineAt, () => {
            timedOut = true
            controller.abort(new Error('Runtime deadline exceeded'))
        })
        const run: Run = {
            turn, tracker: this.tracker(), signal: controller.signal, timedOut: () => timedOut, published: '',
            machine: new LoopMachine(turn.state, { guard: new LoopGuard(turn.limits), deadlineAt, timedOut: () => timedOut, signal: controller.signal,
                onPhase: phase => this.options.onEvent?.({ type: 'loop-phase', taskId: turn.id, requestId: turn.requestId, phase }),
                onStopped: (reason, iteration, toolCallCount) => {
                    const draft = turn.candidate?.content.trim() ? turn.candidate.content : turn.lastDraft
                    this.options.onEvent?.({ type: 'loop-stopped', reason, iteration, toolCallCount, ...(draft && { draft }) })
                } }),
        }
        let checkpointError: unknown
        try {
            if (turn.state.name === 'prompt_received') run.machine.move('understanding')
            while (!isFinished(turn)) await this.step(run)
        } catch (error) {
            if (run.signal.aborted) run.machine.stop(timedOut ? 'timeout' : 'aborted')
            else if (error instanceof LoopInterrupted || error instanceof LoopLimitError) run.machine.stop(error.reason)
            else if (error instanceof BudgetExceededError) run.machine.stop('budget_exceeded')
            else {
                // Only a response marked retryable keeps its phase for retryLastResponse; anything else ends the turn.
                if (!this.retryableResponse) run.machine.stop('failed')
                throw error
            }
        } finally {
            cancelDeadline()
            signal.removeEventListener('abort', abort)
            // Abandon late tool completions before anything else can fail.
            turn.generation++
            this.running = false
            // A failing checkpoint must not mask the error that ended the run.
            await this.checkpoint().catch(error => { checkpointError = error })
        }
        if (checkpointError) throw checkpointError
        return this.result(turn, run.published)
    }

    /** One iteration: refresh context, ask the model once, then act on its reply. */
    private async step(run: Run): Promise<void> {
        const { turn } = run
        this.assertRunning(run, true)
        // Small talk needs no contract; tools stay available and escalate the policy if used.
        if (turn.stage === 'preparation' && turn.pendingPrompt === undefined && !turn.requiredTaskKind && isSmallTalk(turn.goal)) {
            return this.onPreparation(run, JSON.stringify(smallTalkContract(turn.goal)))
        }
        if (turn.stage === 'execution') this.move(run, 'executing')
        const context = turn.stage === 'execution'
            ? await retrieveTurnContext({ query: this.history.latestGoal(), signal: run.signal, mode: this.policyMode,
                // Retrieval depends only on the goal: a starting point until the model reads code itself.
                retriever: turn.state.toolCallCount === 0 ? this.options.contextRetriever : undefined,
                contextEngine: this.options.contextEngine, diagnosticHint: this.options.diagnosticHint })
            : NO_CONTEXT
        const judging = turn.stage === 'verify' || turn.stage === 'review'
        if (this.takeReports(turn) && judging) return this.rejectCandidate(run, ['New child evidence requires a current answer.'])
        if (judging && this.sourceChanged(run)) return this.rejectCandidate(run, ['Workspace inputs changed; observe current data and run fresh checks when required.'])
        if (turn.stage === 'verify') {
            const decision = this.completionDecision(run)
            if (!decision.ok) return this.rejectCandidate(run, decision.issues)
        }
        const recovery = turn.stage === 'execution' ? turn.progress.takeRecovery(this.policyMode, this.registry.get('semantic_search') !== undefined) : undefined
        if (recovery?.hint) this.options.onEvent?.({ type: 'progress', message: recovery.restricted ? AGENT_MESSAGES.recoveryRestricted : AGENT_MESSAGES.recoveryHint })
        if (turn.pendingPrompt === undefined) {
            turn.pendingPrompt = phasePrompt(turn.stage, this.phaseData(run))
            this.history.append({ role: 'user', content: turn.pendingPrompt, retrievalQuery: '', internal: true })
        }
        turn.requestId = randomUUID()
        this.options.onEvent?.({ type: 'loop-phase', taskId: turn.id, requestId: turn.requestId, phase: turn.state.name })
        const hint = [context.hint, context.retrieved, context.diagnostics, recovery?.hint].filter(Boolean).join('\n\n')
        const reply = await this.nextReply(run, hint, recovery)
        if (turn.stage === 'execution') await this.onExecutionReply(run, reply, recovery)
        else this.onControlReply(run, turn.stage, reply)
    }

    private phaseData(run: Run) {
        const { turn, tracker } = run
        const revision = turn.controller.getRevision()
        const contract = turn.controller.getContract()
        // The goal, tool specs and candidate are already in the request outside the
        // phase data, except at preparation, which is sent without tools.
        const preparing = turn.stage === 'preparation'
        return { ...(preparing && { originalGoal: turn.goal.slice(0, 2000), tools: this.toolSpecs.filter(t => t.name !== VIEW_IMAGE || canViewImages(this.options)).map(t => t.name) }),
            requiredTaskKind: turn.requiredTaskKind, mode: this.policyMode, contract: contract && this.contractData(turn, contract),
            ...this.evidenceData(turn, revision, tracker.rootPath),
            ...(contract && turn.controller.getCompletionPolicy()),
            feedback: turn.feedback }
    }

    /**
     * The contract as phase data. While the model's own preparation reply is in the request and states it
     * unchanged, Execute gets a pointer and Verify/Review get the criteria they judge against, not a second copy.
     */
    private contractData(turn: ActiveTurn, contract: ExecutionContract): ExecutionContract | { taskKind: TaskKind; criteria?: ExecutionContract['criteria']; see: string } {
        if (turn.stage === 'preparation' || !this.contractShown(turn, contract)) return contract
        const see = AGENT_MESSAGES.contractInPreparationReply
        return turn.stage === 'execution' ? { taskKind: contract.taskKind, see } : { taskKind: contract.taskKind, criteria: contract.criteria, see }
    }

    /** Whether the preparation reply still in history states every id and text of this contract. */
    private contractShown(turn: ActiveTurn, contract: ExecutionContract): boolean {
        const reply = turn.preparationReply
        if (!reply || !this.history.all().some(message => message.role === 'assistant' && message.content === reply)) return false
        const states = (text: string) => reply.includes(JSON.stringify(text).slice(1, -1))
        return states(contract.taskKind) && states(contract.goal) &&
            [...contract.criteria, ...contract.steps].every(item => states(item.id) && states(item.text))
    }

    /** Evidence under its short reference, with the call it came from instead of runtime bookkeeping. */
    private evidenceData(turn: ActiveTurn, revision: number, scope: string) {
        const refs = new Map(turn.controller.evidenceRefs(revision, scope).map(entry => [entry.id, entry.ref]))
        const calls = new Map(this.history.all().flatMap(message => message.role === 'assistant' ? message.toolCalls ?? [] : []).map(call => [call.id, call]))
        const source = (id: string) => {
            const call = calls.get(id)
            if (!call) return {}
            const args = call.arguments
            const target = [args.path, args.file, args.command, args.pattern, args.query, args.url].find(value => typeof value === 'string') as string | undefined
            return { tool: call.name, ...(target && { target: target.length > 120 ? `${target.slice(0, 117)}...` : target }) }
        }
        return {
            // `call` links each reference to its tool result in the conversation, where the output is.
            checks: turn.controller.eligibleChecks(revision, scope).map(check => ({ id: refs.get(check.id), call: check.toolCallId, command: check.command })),
            observations: turn.controller.eligibleObservations(revision, scope).map(observation => ({ id: refs.get(observation.id), call: observation.id, ...source(observation.id) })),
        }
    }

    /** Pending runtime actions (child integrations) run before asking the model again. */
    private async nextReply(run: Run, hint: string, recovery: Recovery | undefined): Promise<Reply> {
        const { turn } = run
        const runtimeCalls = turn.stage === 'execution' ? this.options.takePendingActions?.() ?? [] : []
        if (runtimeCalls.length) return { content: '', toolCalls: runtimeCalls }
        if (turn.stage === 'execution' && turn.recheck) {
            const call = turn.recheck
            turn.recheck = undefined
            return { content: '', toolCalls: [call] }
        }
        if (turn.stage === 'execution' && turn.autoCheck && !turn.autoCheck.sent) {
            turn.autoCheck.sent = true
            return { content: '', toolCalls: [turn.autoCheck.call] }
        }
        const tools = turn.stage === 'execution' ? this.requestTools(turn).filter(tool => !recovery?.blockedTools.has(tool.name)) : []
        if (turn.stage === 'execution') this.compactIfNeeded(run, tools)
        const request = this.request(hint, tools, turn.stage === 'execution' ? EXECUTION_OUTPUT_TOKENS : CONTROL_OUTPUT_TOKENS)
        this.assertRunning(run, true)
        turn.state.iteration++
        await this.checkpoint()
        let streamed: StreamedReply
        for (let attempt = 0; ; attempt++) {
            try {
                streamed = await this.streamReply(run, request)
                break
            } catch (error) {
                // Nothing of a failed attempt is kept: text and tool calls are withheld until the stream ends.
                const wait = run.signal.aborted || !this.options.providerRetry ? undefined
                    : providerRetryDelay(error, attempt, this.options.providerRetry)
                if (wait === undefined) {
                    this.retryableResponse = error instanceof ProviderError && error.retryable && !run.signal.aborted
                    throw error
                }
                this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.providerRetry(attempt + 1, this.options.providerRetry!.maxRetries, wait, (error as Error).message) })
                await delay(wait, undefined, { signal: run.signal })
            }
        }
        let { content, providerState } = streamed
        const { pendingCalls, cut } = streamed
        if (cut) {
            // Keep one copy of a repeated fragment, not the loop.
            if (streamed.keep !== undefined) content = content.slice(0, streamed.keep)
            providerState = undefined
            this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.replyCut(cut) })
        }
        const toolCalls: ToolCall[] = []
        const invalidCalls = new Map<string, string>()
        for (const pending of pendingCalls.values()) {
            const { call, invalid } = toToolCall(pending)
            toolCalls.push(call)
            // Arguments cut off at the output cap: say why, not just that the JSON is broken.
            if (invalid) invalidCalls.set(call.id, cut === 'length' ? AGENT_MESSAGES.toolCallCut(call.name) : invalid)
        }
        if (!toolCalls.length && content) toolCalls.push(...parseToolCallFromText(content, this.toolSpecs.map(spec => spec.name)))
        return { content, toolCalls, providerState, ...(invalidCalls.size && { invalidCalls }), ...(cut && { cut }) }
    }

    /**
     * Compact a running task once its request nears the budget: old tool outputs become stubs and,
     * if that is not enough, the oldest exchanges become a summary. Later requests only append, so the
     * provider's prefix cache survives. Never while a candidate awaits judgment or a tool call is unpaired.
     */
    private compactIfNeeded(run: Run, tools: ModelToolSpec[]): void {
        const { turn, tracker } = run
        if (turn.candidate || this.history.hasUnpairedToolCalls()) return
        const units = countUnits(this.history.all())
        // A history replaced since then may be shorter; wait from where it stands now.
        if (turn.compactedAtUnits !== undefined) turn.compactedAtUnits = Math.min(turn.compactedAtUnits, units)
        if (turn.compactedAtUnits !== undefined && units < turn.compactedAtUnits + 4) return
        const revision = turn.controller.getRevision()
        // Evidence stays pinned while the revision does, so a failed attempt would fail again.
        const stuck = turn.compactionStuck
        if (stuck && stuck.revision === revision && units >= stuck.units && units < stuck.units + 4) return
        if (!needsCompaction(this.history.all(), tools, requestBudget(this.contextWindow))) return
        const pinnedCallIds = new Set([
            ...turn.controller.eligibleChecks(revision, tracker.rootPath).map(check => check.toolCallId),
            ...turn.controller.eligibleObservations(revision, tracker.rootPath).map(observation => observation.id),
        ])
        const outcome = compactInTask({ history: this.history.all(), budgetTokens: requestBudget(this.contextWindow), tools, pinnedCallIds,
            // Phase prompts point at the preparation reply instead of repeating the contract.
            keep: message => message.role === 'assistant' && message.content === turn.preparationReply,
            summarize: removed => {
                const contract = turn.controller.getContract()
                const summary = buildTaskSummary({ goal: this.history.latestGoal(), removed, ...(contract && { contract }) })
                // Re-attached files get at most a tenth of the budget (4 bytes per token).
                const totalBytes = Math.min(ATTACHMENT_LIMITS.totalBytes, Math.floor(requestBudget(this.contextWindow) * 0.4))
                const files = renderRecentFiles(this.workspaceRoot(), editedPaths(removed),
                    { ...ATTACHMENT_LIMITS, totalBytes, bytesPerFile: Math.min(ATTACHMENT_LIMITS.bytesPerFile, totalBytes) })
                return files ? `${summary}\n\n${files}` : summary
            } })
        turn.compactionStuck = outcome ? undefined : { units, revision }
        if (!outcome) return
        this.history.replaceBody(outcome.body)
        turn.compactedAtUnits = countUnits(this.history.all())
        this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.contextCompacted(outcome.beforeTokens, outcome.afterTokens, outcome.masked, outcome.removed) })
    }

    /** One provider request, read to its end or to an output cut. */
    private async streamReply(run: Run, request: ReturnType<Agent['request']>): Promise<StreamedReply> {
        let content = ''
        let providerState: ProviderState | undefined
        const pendingCalls = new Map<string, PendingToolCall>()
        const guard = new OutputGuard(request.maxOutputTokens)
        let cut: OutputCut | undefined
        // A cut stream must also stop the provider request, not just our reading of it.
        const stop = new AbortController()
        const iterator = this.provider.stream(request, AbortSignal.any([run.signal, stop.signal]))[Symbol.asyncIterator]()
        try {
            while (!cut) {
                const next = await interruptible(iterator.next(), run.signal)
                run.signal.throwIfAborted()
                if (next.done) break
                const event = next.value
                // Text is withheld until the runtime authorizes completion.
                if (event.type === 'text-delta') {
                    content += event.text
                    cut = guard.text(content)
                } else {
                    providerState = this.handleModelEvent(event, pendingCalls) ?? providerState
                    if (event.type === 'tool-call-delta') cut = guard.args(event.argumentsDelta?.length ?? 0)
                    // The provider itself stopped at the output cap.
                    else if (event.type === 'end' && event.truncated) cut = 'length'
                }
            }
        } catch (error) {
            void iterator.return?.().catch(() => undefined)
            throw error
        }
        if (cut) {
            stop.abort()
            void iterator.return?.().catch(() => undefined)
        }
        return { content, providerState, pendingCalls, cut, keep: guard.keep }
    }

    /** Preparation, verify and review replies are JSON control messages; tools are not allowed. */
    private onControlReply(run: Run, stage: Exclude<LoopStage, 'execution'>, reply: Reply): void {
        const { turn } = run
        if (reply.toolCalls.length) {
            // Keep the signed assistant message and pair every call so the provider history stays valid.
            this.appendAssistant(reply, true)
            for (const call of reply.toolCalls) {
                turn.state.toolCallCount++
                recordToolSignature(turn.state, toolSignatureHash(call))
                this.history.append({ role: 'tool', toolCallId: call.id, toolName: call.name, toolSuccess: false, internal: true,
                    content: 'Tool not executed: tools are forbidden in this lifecycle phase' })
            }
            return this.retryControl(turn, stage, 'tools are not available in this phase; reply with the required JSON only')
        }
        if (!reply.content.trim()) return this.retryControl(turn, stage, 'empty')
        this.appendAssistant(reply, true)
        if (stage === 'preparation') {
            turn.preparationReply = reply.content
            return this.onPreparation(run, reply.content)
        }
        if (this.takeReports(turn) || this.sourceChanged(run)) return this.rejectCandidate(run, ['New evidence arrived; reconsider the candidate before completion.'])
        const candidate = turn.candidate
        if (!candidate) return this.rejectCandidate(run, ['No candidate answer to judge.'])
        let decision: { ok: boolean; issues: string[] }
        if (stage === 'verify') {
            const verdict = parseVerifyVerdict(reply.content)
            if (!verdict) return this.retryControl(turn, stage, 'not valid JSON for the required schema')
            decision = turn.controller.recordVerification(verdict, candidate.stamp)
        } else {
            const verdict = parseReviewVerdict(reply.content)
            if (!verdict) return this.retryControl(turn, stage, 'not valid JSON for the required schema')
            decision = turn.controller.recordReview(verdict, candidate.stamp)
        }
        if (!decision.ok) return this.rejectCandidate(run, decision.issues)
        this.advanceCompletion(run)
    }

    private onPreparation(run: Run, content: string): void {
        const { turn } = run
        let parsed = parsePreparationReply(content)
        if (!parsed) {
            // Weak models tend to repeat the same invalid contract; after one repair,
            // fall back to verifying the answer against the request itself.
            if (turn.controlRetries < 1) return this.retryControl(turn, 'preparation', 'not valid JSON for the required schema')
            this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.preparationFallback })
            parsed = fallbackPreparation(turn.goal)
            turn.fallbackContract = true
        }
        if (this.policyMode === 'plan' && parsed.taskKind === 'implementation') {
            return this.retryControl(turn, 'preparation', 'plan mode is read-only; classify the task as "analysis", not "implementation"')
        }
        // Plan mode cannot implement, so it never inherits a required implementation kind.
        const requiredKind = this.policyMode === 'plan' && turn.requiredTaskKind === 'implementation' ? undefined : turn.requiredTaskKind
        if (requiredKind && requiresContract(requiredKind) && (!parsed.criteria.length || !parsed.steps.length)) {
            return this.retryControl(turn, 'preparation', `this task must be classified as "${requiredKind}" with non-empty criteria and steps`)
        }
        if (requiredKind) parsed.taskKind = requiredKind
        turn.controller.prepare(parsed)
        this.move(run, 'planning')
        turn.workspace = run.tracker.snapshot()
        this.enterStage(run, 'execution')
    }

    private async onExecutionReply(run: Run, reply: Reply, recovery: Recovery | undefined): Promise<void> {
        const { turn } = run
        turn.pendingPrompt = undefined
        turn.controlRetries = 0
        if (!reply.toolCalls.length) {
            const echo = stripControlEcho(reply.content)
            // The echoed prompt stays out of history: native replay state would restore it.
            if (echo.echoed) reply = { ...reply, content: echo.content || AGENT_MESSAGES.echoWithheld, providerState: undefined }
            this.appendAssistant(reply, true)
            this.move(run, 'observing')
            // A cut-off reply is not an answer; ask again with the reason.
            if (reply.cut) return this.rejectCandidate(run, [AGENT_MESSAGES.replyCutFeedback(reply.cut, !reply.content.trim())])
            if (echo.echoed && !echo.content) return this.rejectCandidate(run, [AGENT_MESSAGES.echoFeedback])
            return this.proposeCandidate(run, reply.content)
        }
        const invalid = reply.invalidCalls
        const revision = turn.controller.getRevision()
        const seen = turn.seenCalls ??= new Set()
        let novel = false
        const reject = (call: ToolCall) => {
            const error = invalid?.get(call.id)
            const withdrawn = error ? { success: false as const, content: error } : recovery?.reject(call)
            if (!withdrawn) {
                // Re-reading or re-running the same thing on an unchanged workspace is not progress.
                const key = `${revision}:${toolSignatureHash(call)}`
                novel ||= !seen.has(key)
                seen.add(key)
            }
            return withdrawn
        }
        // The runner appends the assistant message and pairs every call inside one try/finally,
        // so a throwing event callback can never leave unpaired tool calls in history.
        const stopped = await this.toolBatches.run({ state: turn.state, limits: turn.limits, progress: turn.progress, signal: run.signal,
            timedOut: run.timedOut, check: () => run.machine.check(), announce: !reply.content.trim(), reject,
            assistant: this.assistantMessage(reply, true),
            before: () => {
                this.move(run, 'observing')
                if (reply.content.trim()) this.options.onEvent?.({ type: 'progress', message: reply.content, source: 'assistant' })
                this.move(run, 'executing')
            } }, reply.toolCalls)
        // Only a new call that actually reached a tool counts as progress against answer/reject cycles.
        if (novel) turn.rejections = 0
        if (stopped) return run.machine.stop(stopped)
        this.move(run, 'observing')
        const autoCheck = turn.autoCheck?.sent && reply.toolCalls.length === 1 && reply.toolCalls[0].id === turn.autoCheck.call.id ? turn.autoCheck : undefined
        if (autoCheck) {
            turn.autoCheck = undefined
            const result = this.history.all().at(-1)
            if (result?.role === 'tool' && result.toolCallId === autoCheck.call.id && result.toolSuccess !== false) {
                // The checks passed: the held-back answer stands, with no model request in between.
                // The feedback was written for a failing check; a gate that reads it would reject the answer.
                turn.feedback = []
                this.appendAssistant({ content: autoCheck.draft, toolCalls: [] }, true)
                return this.proposeCandidate(run, autoCheck.draft)
            }
        }
        if (turn.state.consecutiveErrors) this.move(run, 'recovering')
        this.sourceChanged(run)
        this.queueRecheck(turn, reply.toolCalls)
        turn.pendingPrompt = CONTINUE_FROM_TOOL_RESULTS
    }

    /** After edits, re-run the failed check so its result is in the next request instead of costing one. */
    private queueRecheck(turn: ActiveTurn, calls: ToolCall[]): void {
        if (!this.options.recheckAfterEdit?.() || turn.autoCheck || isFinished(turn)) return
        const results = new Map(this.history.all().flatMap(m => m.role === 'tool' ? [[m.toolCallId, m.toolSuccess !== false] as const] : []))
        const edited = calls.some(call => EDIT_TOOLS.has(call.name) && results.get(call.id) === true)
        const tool = this.registry.get('run_command')
        const command = shouldRecheck({ lastCheck: turn.lastCheck, revision: turn.controller.getRevision(), edited, allowed: command => {
            if (!tool) return false
            const input = { command, timeout_ms: RECHECK_TIMEOUT_MS }
            return this.policy.evaluate({ toolName: tool.name, effect: tool.effect, paths: tool.paths?.(input) ?? [], input }).action === 'allow'
        } })
        if (!command) return
        turn.recheck = { id: RECHECK_ID + randomUUID(), name: 'run_command', arguments: { command, timeout_ms: RECHECK_TIMEOUT_MS } }
        this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.recheckRunning(command) })
    }

    /** A reply without tool calls is a candidate answer; it still has to earn completion. */
    private proposeCandidate(run: Run, content: string): void {
        const { turn, tracker } = run
        if (this.takeReports(turn) || this.sourceChanged(run)) return this.rejectCandidate(run, ['New evidence requires a current answer.'])
        turn.controller.invalidateVerdicts()
        const contract = turn.controller.getContract()!
        // Before any tool ran, an implementation answer describes work instead of doing it, and an
        // analysis answer rests on no evidence. A fallback contract's kind is only a guess, so it is exempt.
        if (turn.state.toolCallCount === 0 && !turn.fallbackContract && this.toolSpecs.length) {
            if (contract.taskKind === 'implementation') return this.rejectCandidate(run, [AGENT_MESSAGES.implementationNeedsTools])
            if (contract.taskKind === 'analysis') return this.rejectCandidate(run, [AGENT_MESSAGES.analysisNeedsTools])
        }
        if (turn.controller.getCompletionPolicy().verificationMode !== 'none' && !contract.criteria.length) {
            // A direct answer may acquire evidence during execution; verify its original goal.
            turn.controller.updateContract({ ...contract, criteria: [{ id: 'goal', text: contract.goal }] })
        }
        const revision = turn.controller.getRevision()
        turn.candidate = { content, index: this.history.all().length - 1, revision,
            stamp: turn.controller.registerCandidate(randomUUID(), revision, tracker.rootPath) }
        this.history.assertPairedToolHistory()
        this.advanceCompletion(run)
    }

    // ── Completion ───────────────────────────────────────────────────────────

    private completionDecision(run: Run) {
        const { turn, tracker } = run
        return turn.controller.canComplete({
            candidateId: turn.candidate?.stamp.candidateId ?? '',
            candidateRevision: turn.candidate?.revision ?? -1,
            hasCandidate: !!turn.candidate?.content.trim(),
            childEvidencePending: this.options.hasPendingActions?.() ?? false,
            scope: tracker.rootPath,
        })
    }

    /** Move a candidate to the next required judgment, or publish it once authorized. */
    private advanceCompletion(run: Run): void {
        const { turn } = run
        this.assertRunning(run)
        if (this.takeReports(turn) || this.sourceChanged(run)) return this.rejectCandidate(run, ['Evidence changed before completion.'])
        const candidate = turn.candidate
        if (!candidate) return this.rejectCandidate(run, ['No candidate answer to complete.'])
        const decision = this.completionDecision(run)
        if (!decision.ok) return this.rejectCandidate(run, decision.issues)
        const next = turn.controller.getNextCompletionPhase()
        if (next !== 'completing') return this.enterStage(run, next === 'verifying' ? 'verify' : 'review')
        if (!turn.controller.authorizeCompletion()) return this.rejectCandidate(run, ['Completion was not authorized.'])
        this.move(run, 'completing')
        this.assertRunning(run)
        if (this.takeReports(turn) || this.sourceChanged(run)) return this.rejectCandidate(run, ['Evidence changed before publication.'])
        run.published = candidate.content
        turn.rejections = 0
        turn.lastDraft = undefined
        this.history.publish(candidate.index)
        turn.state.stopReason = 'completed'
        this.move(run, 'done')
        this.options.onEvent?.({ type: 'text-delta', text: candidate.content })
    }

    private rejectCandidate(run: Run, issues: string[]): void {
        const { turn } = run
        // Name the changed files, so the model rereads them instead of repeating the same answer.
        if (turn.externalChanges?.length) issues = [...issues, AGENT_MESSAGES.externalChanges(turn.externalChanges)]
        turn.externalChanges = undefined
        if (turn.candidate?.content.trim()) turn.lastDraft = turn.candidate.content
        if (issues.length) this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.candidateHeldBack(issues) })
        const autoCheck = this.queueAutoCheck(turn, issues)
        if (autoCheck) issues = [AGENT_MESSAGES.autoCheckFeedback(autoCheck)]
        const limit = turn.limits.maxConsecutiveRejections
        if (++turn.rejections >= limit && limit > 0) {
            turn.feedback = issues
            turn.candidate = undefined
            turn.controller.invalidateVerdicts()
            return run.machine.stop('no_progress')
        }
        turn.feedback = issues
        turn.candidate = undefined
        turn.controller.invalidateVerdicts()
        this.enterStage(run, 'execution')
    }

    /**
     * A candidate held back only because no check ran on the current workspace: the runtime
     * runs the project's checks itself, once per revision, instead of asking the model to.
     * Returns the command when one was queued.
     */
    private queueAutoCheck(turn: ActiveTurn, issues: string[]): string | undefined {
        const revision = turn.controller.getRevision()
        const draft = turn.candidate?.content
        if (!draft?.trim() || issues.length !== 1 || issues[0] !== MISSING_CHECK_EVIDENCE) return undefined
        if (turn.autoCheckedRevision === revision) return undefined
        const command = this.options.checkCommand?.()
        if (!command) return undefined
        turn.autoCheckedRevision = revision
        turn.autoCheck = { call: { id: `auto-check-${randomUUID()}`, name: 'run_command', arguments: { command } }, draft, sent: false }
        this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.autoCheckRunning(command) })
        return command
    }

    /** Child reports arrive only at paired-history boundaries and invalidate earlier verdicts. */
    private takeReports(turn: ActiveTurn): boolean {
        const content = this.options.takePendingContext?.()
        if (!content) return false
        this.history.assertPairedToolHistory()
        this.history.append({ role: 'user', content, retrievalQuery: '' })
        this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.subagentResultReceived })
        turn.controller.invalidateVerdicts()
        return true
    }

    /** Detect edits made outside the agent (editor, other processes) since the last observation. */
    private sourceChanged(run: Run): boolean {
        const { turn, tracker } = run
        if (!turn.workspace) return false
        const current = tracker.snapshot()
        if (!WorkspaceEvidenceTracker.differs(turn.workspace, current)) return false
        const relevant = relevantExternalChanges(turn, turn.workspace, current)
        turn.workspace = current
        if (!relevant.length) return false
        turn.controller.recordMutation(false)
        turn.externalChanges = relevant
        return true
    }

    private retryControl(turn: ActiveTurn, stage: LoopStage, problem: string): void {
        if (turn.controlRetries >= 2) {
            this.retryableResponse = true
            throw new ProviderError('invalid_stream', AGENT_MESSAGES.invalidControlReply(stage, problem), true)
        }
        turn.controlRetries++
        this.options.onEvent?.({ type: 'progress', message: AGENT_MESSAGES.retryingControlReply })
        this.history.append({ role: 'user', content: controlRepairPrompt(stage, problem), retrievalQuery: '', internal: true })
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    private move(run: Run, next: LoopStateName): void {
        run.machine.move(next)
    }

    /** Enter a lifecycle stage: its loop state, and a fresh phase prompt with a fresh repair allowance. */
    private enterStage(run: Run, stage: LoopStage): void {
        const { turn } = run
        turn.stage = stage
        turn.recheck = undefined
        turn.pendingPrompt = undefined
        turn.controlRetries = 0
        this.move(run, STAGE_STATE[stage])
    }

    private assertRunning(run: Run, beforeRequest = false): void {
        const reason = run.machine.check(beforeRequest)
        if (reason) throw new LoopInterrupted(reason)
    }

    private assertIdle(message: string = AGENT_MESSAGES.alreadyRunning): void {
        if (this.running) throw new Error(message)
    }

    private result(turn: ActiveTurn, content: string): AgentResult {
        return { content, iterations: turn.state.iteration, toolCallCount: turn.state.toolCallCount, stopReason: turn.state.stopReason, finalState: turn.state.name }
    }

    private appendAssistant(reply: Reply, internal: boolean): void {
        this.history.append(this.assistantMessage(reply, internal))
    }

    private assistantMessage(reply: Reply, internal: boolean): ModelMessage {
        return { role: 'assistant', content: reply.content, ...(internal && { internal: true }),
            ...(reply.toolCalls.length && { toolCalls: reply.toolCalls }), ...(reply.providerState && { providerState: reply.providerState }) }
    }

    /** A new user message abandons an unanswered control prompt and its empty or unparsed replies. */
    private discardPendingControlAttempt(): void {
        const turn = this.activeTurn
        if (!turn || turn.state.name === 'done' || turn.pendingPrompt === undefined) return
        this.history.dropTrailing(message =>
            message.internal === true &&
            ((message.role === 'assistant' && !message.toolCalls?.length && (turn.stage === 'preparation' || !message.content.trim())) ||
                (message.role === 'user' && (message.content.startsWith('[Loop phase:') || message.content.startsWith(CONTROL_REPAIR_PREFIX)))))
    }

    private async checkpoint(): Promise<void> {
        await this.options.checkpoint?.(this.getLoopSnapshot(), this.history.body())
    }

    /** One tracker per agent, created on first run so its content cache survives across turns. */
    private tracker(): WorkspaceEvidenceTracker {
        return this.workspaceTracker ??= new WorkspaceEvidenceTracker(this.workspaceRoot(),
            { ignore: [...settings.project.ignore, ...(this.options.evidenceIgnore ?? [])] })
    }

    private workspaceRoot(): string {
        return this.options.workspaceRoot ?? settings.project.dir
    }

    /**
     * Schemas offered in one execution request. Read-only work (an analysis contract or plan mode) gets no
     * write tools, and subagent management tools appear only once a child exists: each schema is resent
     * with every request.
     */
    private requestTools(turn: ActiveTurn): ModelToolSpec[] {
        const contract = turn.controller.getContract()
        const planMode = this.policyMode === 'plan'
        const analysis = contract?.taskKind === 'analysis' && !turn.fallbackContract && !turn.controller.requiresStrictEvidence()
        const children = this.options.hasSubagents?.() ?? true
        return this.toolSpecs.filter(spec => {
            if (!children && SUBAGENT_MANAGEMENT.has(spec.name)) return false
            if (spec.name === VIEW_IMAGE && !canViewImages(this.options)) return false
            if (this.registry.get(spec.name)?.effect !== 'write') return true
            return !planMode && (!analysis || DOCUMENT_TOOLS.has(spec.name))
        })
    }

    private refreshToolSpecs(): void {
        const tools = this.registry.list().filter(tool => !tool.hiddenAlias && tool.name !== LOAD_TOOL)
        const waiting = tools.filter(tool => tool.deferred && !this.loadedTools.has(tool.name))
        const offered = tools.filter(tool => !waiting.includes(tool)).map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
        // Deferred tools cost one line each until loaded, instead of their whole schema in every request.
        if (waiting.length) {
            const listing = waiting.map(tool => `- ${tool.name}: ${firstSentence(tool.description)}`).join('\n')
            const load = this.registry.get(LOAD_TOOL)!
            offered.push({ name: LOAD_TOOL, description: AGENT_MESSAGES.loadToolDescription(listing), inputSchema: load.inputSchema })
        }
        this.toolSpecs = sortToolSpecs(offered)
    }

    private loadToolDefinition(): ToolDefinition {
        return {
            name: LOAD_TOOL, description: AGENT_MESSAGES.loadToolDescription(''), effect: 'read',
            inputSchema: { type: 'object', properties: { name: { type: 'string', description: AGENT_MESSAGES.loadToolName } }, required: ['name'], additionalProperties: false },
            execute: async input => {
                const name = String((input as { name?: unknown }).name ?? '').trim()
                const tool = this.registry.get(name)
                if (!tool?.deferred) return { ok: false, error: { code: 'invalid_input', message: AGENT_MESSAGES.loadToolUnknown(name) } }
                this.loadedTools.add(name)
                this.refreshToolSpecs()
                return { ok: true, output: AGENT_MESSAGES.loadedTool(name, tool.description, JSON.stringify(tool.inputSchema)) }
            },
        }
    }

    private buildSystemPrompt(): string {
        let agentsMd: string | undefined
        try {
            const path = join(this.workspaceRoot(), 'AGENTS.md')
            if (existsSync(path)) agentsMd = readFileSync(path, 'utf-8')
        } catch {
            agentsMd = undefined
        }
        return composeSystemPrompt({
            mode: this.policyMode,
            basePrompt: this.options.basePrompt ?? SYSTEM_PROMPT,
            instructions: [],
            agentsMd,
            skills: this.options.skills?.registry.list(),
        })
    }

    private request(hint: string, tools: ModelToolSpec[], maxOutputTokens: number) {
        return {
            model: this.model,
            messages: requestMessages(this.history.all(), tools, this.contextWindow, hint),
            ...(settings.context.promptCache === 'anthropic' && { cacheHints: { policy: 'stable-prefix-v1' as const, messageIndices: [0] } }),
            tools,
            temperature: 0.7,
            contextWindow: this.contextWindow,
            maxOutputTokens,
        }
    }

    /** Accumulates streamed tool-call fragments; returns provider state carried by the end event. */
    private handleModelEvent(event: Exclude<ModelEvent, { type: 'text-delta' }>, pendingCalls: Map<string, PendingToolCall>): ProviderState | undefined {
        switch (event.type) {
            case 'tool-call-delta': {
                appendToolDelta(pendingCalls, event)
                return undefined
            }
            case 'usage':
                this.options.onEvent?.({ type: 'usage', usage: event.usage })
                return undefined
            case 'end':
                return event.providerState
        }
    }
}

