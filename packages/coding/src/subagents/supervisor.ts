import { SUBAGENT_MESSAGES as MSG } from '../messages/subagents.js'
import type { ImageStore } from '../images/store.js'
import { randomUUID } from 'crypto'
import type { Agent, AgentResult } from '../agent/core.js'
import type { LoopLimits } from '../agent/loop-guard.js'
import type { ReviewMode } from '../agent/loop-controller.js'
import type { ModelMessage, ProviderAdapter, ToolCall } from '../contracts/model.js'
import type { AgentActivityEvent, AgentEvent } from '../agent/events.js'
import type { ToolDefinition, ToolExecution, ToolRegistry } from '../tools/registry.js'
import type { PolicyMode } from '../policy/engine.js'
import { UsageBudget, type ModelPricing } from '../providers/budget.js'
import type { SkillRegistry } from '../skills/registry.js'
import { createDefaultSkillRegistry } from '../skills/defaults.js'
import { createSkillTools } from '../skills/tools.js'
import { fileTools } from '../tools/file-tools.js'
import { shellTools } from '../tools/shell.js'
import type { ProcessManager } from '../tools/process-manager.js'
import { AgentRegistry, type SubagentDefinition } from './registry.js'
import { composeSkillCatalog } from '../prompts/composer.js'
import { ChildCompletionUnknownError, runChildProcess } from './process-runner.js'
import { createSubagentResult, formatSubagentResult, type SubagentResult } from './results.js'
import {
  WorktreeManager,
  type ApplyWorktreeResult,
  type WriterLease,
  type WorktreeChanges,
} from './worktrees.js'

export interface SubagentTaskPacket {
  goal: string
  constraints?: string[]
  files?: string[]
  artifacts?: string[]
  context?: string
}

export interface ChildHandle {
  id: string
  type: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  task: string
  depth: number
  canSpawn: boolean
  result?: SubagentResult
  error?: Error
  workspaceRoot?: string
  changes?: WorktreeChanges
  pendingIntegration?: boolean
  mergeResult?: ApplyWorktreeResult
  startedAt?: string
  completedAt?: string
  abortController: AbortController
  done: Promise<ChildHandle>
  /** PID of the most recent worker process. */
  pid?: number
  /** A custom tool may still be running; followups require explicit recovery. */
  completionUnknown?: boolean
  /** Read-only continuation facade; no Agent runs in the supervisor process. */
  agent?: Pick<Agent, 'getHistory' | 'getToolNames'>
}

export interface SupervisorOptions {
  onMutation?: (notice: import('../lsp/types.js').MutationNotice) => void
  diagnosticHint?: (root: string, signal: AbortSignal, mode: PolicyMode) => Promise<string>
  onSettlement?: (settlement: import('../sessions/journal.js').ChildSettlement) => Promise<void>
  /** Runtime-owned output directories; never supplied by model control replies. */
  evidenceIgnore?: string[]
  /** The image store while the current model can view images. */
  imageStore?: () => ImageStore | undefined
  onCheckpoint?: (handle: ChildHandle, snapshot: import('../agent/loop-snapshot.js').AgentLoopSnapshot, messages: ModelMessage[]) => Promise<void>
  contextRetriever?: (root: string, query: string, signal: AbortSignal, mode: PolicyMode) => Promise<string>
  releaseContext?: (root: string) => Promise<void>
  /** Parent agent (optional, used to inherit tools). */
  parent?: Agent
  parentAgent?: Agent
  agent?: Agent
  /** Child agent registry. */
  registry?: AgentRegistry
  agentRegistry?: AgentRegistry
  subagentRegistry?: AgentRegistry
  /** Provider used for the child. */
  provider?: ProviderAdapter
  /** Model for the child. */
  model?: string
  /** Workspace root. */
  workspaceRoot?: string
  /** Default policy mode for non-read-only children. */
  mode?: PolicyMode
  /** Shared skill registry. */
  skills?: SkillRegistry
  skillRegistry?: SkillRegistry
  /** Loop limits for child workers without an inherited parent allowance. */
  limits?: LoopLimits
  /** Review mode for child workers. */
  review?: ReviewMode
  /** Shared budget. */
  budget?: UsageBudget
  parentBudget?: UsageBudget
  sharedBudget?: UsageBudget
  pricing?: ModelPricing
  /** Process manager used to cancel child processes. */
  processManager?: ProcessManager
  /** Current supervisor depth (0 for main). */
  depth?: number
  /** Maximum number of children running concurrently. */
  maxConcurrency?: number
  maxChildren?: number
  /** Maximum spawn depth (1 = children may not spawn further). */
  maxDepth?: number
  maxSubagentDepth?: number
  /** Check whether an endpoint is allowed. */
  isEndpointAllowed?: (endpoint: string) => boolean
  /** Inherited approval callback (subset). */
  approveToolCall?: (call: ToolCall, signal?: AbortSignal) => Promise<boolean>
  approve?: (call: ToolCall, signal?: AbortSignal) => Promise<boolean>
  /** Event callback. */
  onEvent?: (event: AgentEvent) => void
  onChildEvent?: (handle: ChildHandle, event?: AgentActivityEvent) => void
  /** Tool registry used to register the spawn tools (optional). */
  toolRegistry?: ToolRegistry
  registry2?: ToolRegistry
  /** Parent tool list to inherit from. */
  parentTools?: ToolDefinition[]
  tools?: ToolDefinition[]
  /** Parent agent id. */
  parentAgentId?: string
  /** Parent signal; aborting it cancels every child. */
  signal?: AbortSignal
  parentSignal?: AbortSignal
  abortSignal?: AbortSignal
  /** Isolates writer agents and merges their collected patches. */
  worktreeManager?: WorktreeManager
  worktrees?: WorktreeManager
}

function pick<T>(...vals: (T | undefined)[]): T | undefined {
  for (const v of vals) if (v !== undefined) return v
  return undefined
}

export class SubagentSupervisor {
  readonly agentRegistry: AgentRegistry
  private readonly parent: Agent | undefined
  private provider: ProviderAdapter
  private model: string
  private readonly workspaceRoot: string
  private mode: PolicyMode
  private readonly skills: SkillRegistry | undefined
  private readonly budget: UsageBudget | undefined
  private readonly pricing: ModelPricing | undefined
  private readonly limits: LoopLimits | undefined
  private readonly review: ReviewMode | undefined
  private readonly depth: number
  private readonly maxConcurrency: number
  private readonly maxDepth: number
  private readonly isEndpointAllowed: (endpoint: string) => boolean
  private readonly contextRetriever: SupervisorOptions['contextRetriever']
  private readonly onMutation: SupervisorOptions['onMutation']
  private readonly diagnosticHint: SupervisorOptions['diagnosticHint']
  private readonly onCheckpoint: SupervisorOptions['onCheckpoint']
  private readonly onSettlement: SupervisorOptions['onSettlement']
  private readonly loopCheckpoints = new Map<string, import('../agent/loop-snapshot.js').AgentLoopSnapshot>()
  private readonly evidenceIgnore: string[]
  private readonly imageStore: SupervisorOptions['imageStore']
  private readonly releaseContext: SupervisorOptions['releaseContext']
  private readonly approveToolCall: ((call: ToolCall, signal?: AbortSignal) => Promise<boolean>) | undefined
  private readonly onEvent: ((event: AgentEvent) => void) | undefined
  private readonly onChildEvent: SupervisorOptions['onChildEvent']
  private readonly integrationLeases = new Map<string, WriterLease>()
  private readonly integrationOffered = new Set<string>()
  private readonly allowances = new Map<string, import('../agent/loop-guard.js').TaskAllowance>()
  private readonly histories = new Map<string, ModelMessage[]>()
  private readonly parentTools: ToolDefinition[]
  private readonly parentAgentId: string
  private readonly worktreeManager: WorktreeManager

  private readonly _children = new Map<string, ChildHandle>()
  private readonly unsettledTurns = new Set<string>()
  private _runningCount = 0
  private readonly waiters: (() => void)[] = []
  private readonly toolDefs: ToolDefinition[]

  constructor(options: SupervisorOptions = {}) {
    this.onMutation = options.onMutation
    this.diagnosticHint = options.diagnosticHint
    this.contextRetriever = options.contextRetriever
    this.onCheckpoint = options.onCheckpoint
    this.onSettlement = options.onSettlement
    this.imageStore = options.imageStore
    this.evidenceIgnore = [...(options.evidenceIgnore ?? [])]
    this.releaseContext = options.releaseContext
    this.parent = pick(options.parent, options.parentAgent, options.agent)
    this.agentRegistry = pick(options.registry, options.agentRegistry, options.subagentRegistry) ?? new AgentRegistry()
    this.provider = (options.provider ?? (this.parent as any)?.provider) as ProviderAdapter
    this.model = options.model ?? 'fake'
    this.workspaceRoot = options.workspaceRoot ?? process.cwd()
    this.mode = options.mode ?? 'normal'
    this.skills = pick(options.skills, options.skillRegistry) ?? (() => { try { return createDefaultSkillRegistry(this.workspaceRoot) } catch { return undefined } })()
    this.budget = pick(options.budget, options.parentBudget, options.sharedBudget)
    this.pricing = options.pricing
    this.limits = options.limits
    this.review = options.review
    this.depth = options.depth ?? 0
    this.maxConcurrency = options.maxConcurrency ?? options.maxChildren ?? 3
    this.maxDepth = options.maxDepth ?? options.maxSubagentDepth ?? 1
    this.isEndpointAllowed = options.isEndpointAllowed ?? (() => true)
    this.approveToolCall = pick(options.approveToolCall, options.approve)
    this.onEvent = options.onEvent
    this.onChildEvent = options.onChildEvent
    this.parentTools = pick(options.parentTools, options.tools) ?? (this.parent ? (this.parent as any).getToolNames?.().map((n: string) => undefined).filter(Boolean) : []) as ToolDefinition[]
    // parentTools may be empty; we'll resolve from parent registry if possible
    if (this.parentTools.length === 0 && this.parent) {
      try {
        const reg = (this.parent as any).registry ?? (this.parent as any).toolRegistry
        if (reg && typeof reg.list === 'function') this.parentTools.push(...reg.list())
      } catch { /* ignore */ }
    }
    this.parentAgentId = options.parentAgentId ?? 'main'
    this.worktreeManager = options.worktreeManager ?? options.worktrees ?? new WorktreeManager(this.workspaceRoot)

    const parentSignal = pick(options.signal as any, options.parentSignal as any, options.abortSignal as any) as AbortSignal | undefined
    if (parentSignal) {
      const onAbort = () => this.cancelAll()
      if (parentSignal.aborted) this.cancelAll()
      else parentSignal.addEventListener('abort', onAbort, { once: true })
    }

    this.toolDefs = this.buildToolDefinitions()
    // register into provided tool registry
    const tr = pick(options.toolRegistry, options.registry2)
    if (tr) {
      for (const t of this.toolDefs) {
        try { tr.register(t) } catch { /* already registered */ }
      }
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  getLoopSnapshot(childId: string): import('../agent/loop-snapshot.js').AgentLoopSnapshot | undefined {
    return structuredClone(this.loopCheckpoints.get(childId))
  }

  hasChildren(): boolean { return this._children.size > 0 }

  hasPendingIntegrations(): boolean { return this.children.some(child => child.pendingIntegration) }

  takePendingIntegrations(): ToolCall[] {
    return this.children.filter(child => child.status === 'completed' && child.pendingIntegration && !this.integrationOffered.has(child.id))
      .map(child => { this.integrationOffered.add(child.id); return { id: randomUUID(), name: 'integrate_agent', arguments: { id: child.id } } })
  }

  get tools(): ToolDefinition[] {
    return [...this.toolDefs]
  }

  get toolDefinitions(): ToolDefinition[] {
    return [...this.toolDefs]
  }

  get toolNames(): string[] {
    return this.toolDefs.map(t => t.name)
  }

  get children(): ChildHandle[] {
    return [...this._children.values()]
  }

  get running(): ChildHandle[] {
    return [...this._children.values()].filter(c => c.status === 'running')
  }

  get queued(): ChildHandle[] {
    return [...this._children.values()].filter(c => c.status === 'queued')
  }

  get activeCount(): number {
    return this._runningCount
  }


  list(): ChildHandle[] {
    return this.children
  }

  listAgents(): ChildHandle[] {
    return this.children
  }

  listChildren(): ChildHandle[] {
    return this.children
  }

  get maxChildrenAllowed(): number {
    return this.maxConcurrency
  }

  spawn(type: string, task: string, packet: Partial<SubagentTaskPacket> = {}): ChildHandle { return this.spawnAgent(type, task, packet) }
  spawnAgent(type: string, task: string, packet: Partial<SubagentTaskPacket> = {}, allowance = this.parent?.taskAllowance()): ChildHandle {
    const def = this.agentRegistry.get(type)
    if (!def) throw new Error(`Unknown subagent type: ${type}`)

    if (this.depth >= this.maxDepth) {
      throw new Error('Max subagent depth reached; cannot spawn child')
    }

    const childDepth = this.depth + 1
    const canSpawn = def.canSpawn && childDepth < this.maxDepth

    const id = randomUUID()
    if (allowance) this.allowances.set(id, allowance)
    const controller = new AbortController()
    const handle: ChildHandle = {
      id,
      type,
      status: 'queued',
      task,
      depth: childDepth,
      canSpawn,
      abortController: controller,
      done: Promise.resolve({} as ChildHandle),
    }
    // placeholder done; replaced below
    let resolveDone!: (h: ChildHandle) => void
    handle.done = new Promise<ChildHandle>(resolve => { resolveDone = resolve })

    this.unsettledTurns.add(id)
    this._children.set(id, handle)
    this.emitChildEvent(handle)

    const run = async () => {
      await this.acquireSlot()
      if (controller.signal.aborted) {
        handle.status = 'cancelled'
        handle.result = createSubagentResult({
          agentResult: { content: 'Subagent was cancelled before it started.', iterations: 0, toolCallCount: 0 },
          unresolvedIssues: ['Cancelled before a workspace was acquired.'],
        })
        handle.completedAt = new Date().toISOString()
        this.releaseSlot()
        this.emitChildEvent(handle)
        this.unsettledTurns.delete(handle.id)
        resolveDone(handle)
        return
      }
      handle.status = 'running'
      handle.startedAt = new Date().toISOString()
      this.emitChildEvent(handle)
      try {
        const packetMsg = this.buildTaskPacket(task, packet)
        await this.executeChildTurn(handle, def, canSpawn, packetMsg, controller, false)
      } finally {
        handle.completedAt = new Date().toISOString()
        this.releaseSlot()
        this.emitChildEvent(handle)
        this.unsettledTurns.delete(handle.id)
        resolveDone(handle)
      }
    }

    // start async
    void run()
    return handle
  }

  async wait(id: string): Promise<ChildHandle> { return this.waitAgent(id) }
  async waitAgent(id: string): Promise<ChildHandle> {
    const h = this._children.get(id)
    if (!h) throw new Error(`Unknown child: ${id}`)
    return h.done
  }
  async waitFor(id: string): Promise<ChildHandle> { return this.waitAgent(id) }
  async waitForAgent(id: string): Promise<ChildHandle> { return this.waitAgent(id) }

  async waitAll(ids?: string[]): Promise<ChildHandle[]> {
    const targets = ids ? ids.map(i => this._children.get(i)).filter(Boolean) as ChildHandle[] : [...this._children.values()]
    return Promise.all(targets.map(h => h.done))
  }

  cancel(id: string): boolean { return this.cancelAgent(id) }
  cancelAgent(id: string): boolean {
    const h = this._children.get(id)
    if (!h) return false
    if (h.status === 'completed' || h.status === 'failed' || h.status === 'cancelled') return false
    h.abortController.abort()
    h.status = 'cancelled'
    this.emitChildEvent(h)
    return true
  }
  cancelAll(): void {
    for (const h of this._children.values()) this.cancel(h.id)
  }

  send(id: string, message: string): boolean { return this.sendAgent(id, message) }
  sendAgent(id: string, message: string): boolean {
    const h = this._children.get(id)
    if (!h || !this.histories.has(id) || this.unsettledTurns.has(id) || h.completionUnknown || h.pendingIntegration) return false
    if (h.status !== 'completed' && h.status !== 'failed' && h.status !== 'cancelled') {
      return false
    }
    if (h.mergeResult?.status === 'conflict' || h.mergeResult?.status === 'stale-base') return false
    if ((h.status === 'failed' || h.status === 'cancelled') && (h.changes?.changedFiles.length ?? 0) > 0) return false
    const def = this.agentRegistry.get(h.type)
    if (!def) return false
    this.unsettledTurns.add(id)
    h.status = 'queued'
    h.result = undefined
    h.error = undefined
    h.changes = undefined
    h.mergeResult = undefined
    h.startedAt = undefined
    h.completedAt = undefined
    h.pid = undefined
    const controller = new AbortController()
    h.abortController = controller
    let resolveDone!: (x: ChildHandle) => void
    h.done = new Promise<ChildHandle>(resolve => { resolveDone = resolve })
    this.emitChildEvent(h)
    void (async () => {
      await this.acquireSlot()
      if (controller.signal.aborted) {
        h.status = 'cancelled'
        h.result = createSubagentResult({
          agentResult: { content: 'Subagent was cancelled before it started.', iterations: 0, toolCallCount: 0 },
          unresolvedIssues: ['Cancelled before a workspace was acquired.'],
        })
        h.completedAt = new Date().toISOString()
        this.releaseSlot()
        this.emitChildEvent(h)
        this.unsettledTurns.delete(h.id)
        resolveDone(h)
        return
      }
      h.status = 'running'
      h.startedAt = new Date().toISOString()
      this.emitChildEvent(h)
      try {
        await this.executeChildTurn(h, def, h.canSpawn, message, controller, true)
      } finally {
        h.completedAt = new Date().toISOString()
        this.releaseSlot()
        this.emitChildEvent(h)
        this.unsettledTurns.delete(h.id)
        resolveDone(h)
      }
    })()
    return true
  }

  async shutdown(): Promise<void> {
    this.cancelAll()
    await this.waitAll()
  }

  /** Call after shutdown to drop session-owned handles without touching recovery worktrees. */
  detachChildren(): void {
    this._children.clear()
    this.histories.clear()
    this.loopCheckpoints.clear()
    this.unsettledTurns.clear()
  }

  configure(options: { provider?: ProviderAdapter; model?: string; mode?: PolicyMode }): void {
    if (options.provider) this.provider = options.provider
    if (options.model) this.model = options.model
    if (options.mode) this.mode = options.mode
  }

  private emitChildEvent(handle: ChildHandle, event?: AgentActivityEvent): void {
    this.onChildEvent?.(handle, event)
    this.onEvent?.({ type: 'subagent-event', childId: handle.id, agentType: handle.type,
      task: handle.task, status: handle.status, pid: handle.pid, ...(event ? { event } : {}) })
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  private async acquireSlot(): Promise<void> {
    while (this._runningCount >= this.maxConcurrency) {
      await new Promise<void>(resolve => this.waiters.push(resolve))
    }
    this._runningCount++
  }

  private releaseSlot(): void {
    this._runningCount = Math.max(0, this._runningCount - 1)
    const w = this.waiters.shift()
    if (w) w()
  }

  private acquireWriterLease(id: string, signal: AbortSignal): Promise<WriterLease> {
    if (signal.aborted) return Promise.reject(new Error('Subagent cancelled before acquiring workspace'))
    const acquisition = this.worktreeManager.acquireWriter(id)
    return new Promise<WriterLease>((resolve, reject) => {
      let abandoned = false
      const abort = () => {
        abandoned = true
        reject(new Error('Subagent cancelled while waiting for workspace'))
      }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      void acquisition.then(lease => {
        signal.removeEventListener('abort', abort)
        if (!abandoned) { resolve(lease); return }
        // A cancelled waiter cannot stop Git or a shared writer queue. Dispose of
        // its untouched workspace when acquisition eventually completes.
        void (async () => {
          try {
            if (lease.isolated) {
              await this.worktreeManager.collect(lease)
              await this.worktreeManager.cleanup(lease)
            }
          } finally { await lease.release() }
        })().catch(() => undefined)
      }, error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      })
    })
  }

  private async executeChildTurn(
    handle: ChildHandle,
    def: SubagentDefinition,
    canSpawn: boolean,
    message: string,
    controller: AbortController,
    preserveHistory: boolean,
  ): Promise<void> {
    let lease: WriterLease | undefined
    let retainWorkspace = false
    let pendingOperations: Promise<unknown> | undefined
    const testEvidence: string[] = []
    const commands = new Map<string, string>()
    let stoppedResult: AgentResult | undefined
    const previousHistory = preserveHistory ? this.histories.get(handle.id) ?? [] : []
    // Freeze configuration for this turn; changes only affect future workers.
    const provider = this.provider
    const model = this.model
    const mode = this.mode === 'plan' || def.readOnly ? 'plan' : def.mode
    try {
      lease = def.readOnly
        ? this.worktreeManager.acquireReadOnly(handle.id)
        : await this.acquireWriterLease(handle.id, controller.signal)
      handle.workspaceRoot = lease.workspaceRoot
      const childProvider = this.budget ? this.wrapBudget(provider, this.budget, this.pricing) : provider
      const tools = this.buildChildTools(def, canSpawn, handle)
      const prompt = (def.body ?? def.systemPrompt ?? def.prompt ?? def.content)?.trim()
        || `You are a ${handle.type} subagent. ${def.description}`
      const catalog = def.skills && this.skills ? composeSkillCatalog(this.skills.list()) : undefined
      handle.agent = {
        getHistory: () => [...(this.histories.get(handle.id) ?? [])],
        getToolNames: () => tools.map(tool => tool.name),
      }
      const agentResult = await runChildProcess({
        evidenceIgnore: this.evidenceIgnore,
        imageStore: this.imageStore?.(),
        onCheckpoint: async (snapshot, messages) => { this.loopCheckpoints.set(handle.id, structuredClone(snapshot)); await this.onCheckpoint?.(handle, snapshot, messages) },
        allowance: this.allowances.get(handle.id), limits: this.limits, review: this.review, agentId: handle.id, model, mode, workspaceRoot: lease.workspaceRoot,
        basePrompt: catalog ? `${prompt}\n\n${catalog}` : prompt,
        message, history: previousHistory, tools, provider: childProvider, signal: controller.signal,
        contextRetriever: this.contextRetriever ? (query, signal, policyMode) => this.contextRetriever!(lease!.workspaceRoot, query, signal, policyMode) : undefined,
        onMutation: notice => this.onMutation?.({ ...notice, workspaceRoot: lease!.workspaceRoot }),
        diagnosticHint: this.diagnosticHint ? (signal, policyMode) => this.diagnosticHint!(lease!.workspaceRoot, signal, policyMode) : undefined,
        approve: this.approveToolCall,
        onPid: pid => { handle.pid = pid; this.emitChildEvent(handle) },
        onHistory: history => this.histories.set(handle.id, history),
        onEvent: event => {
          if (event.type === 'tool-call' && event.call.name === 'run_command') {
            const command = event.call.arguments.command
            if (typeof command === 'string') commands.set(event.call.id, command)
          }
          if (event.type === 'tool-result' && event.toolName === 'run_command') {
            const command = commands.get(event.toolCallId) ?? 'run_command'
            testEvidence.push(`${command} (${event.success ? 'passed' : 'failed'})`)
          }
          this.emitChildEvent(handle, event)
        },
      })
      if (lease.workspaceRoot !== this.workspaceRoot) await this.releaseContext?.(lease.workspaceRoot)
      if (controller.signal.aborted || agentResult.finalState === 'stopped') {
        stoppedResult = agentResult
        throw new Error(`Subagent stopped: ${agentResult.stopReason ?? 'aborted'}`)
      }
      const unresolvedIssues: string[] = []
      let changedFiles: string[] = []
      if (!def.readOnly) {
        const changes = await this.worktreeManager.collect(lease)
        handle.changes = changes
        changedFiles = changes.changedFiles
        if (controller.signal.aborted) throw new Error('Subagent cancelled before applying changes')
        if (changes.changedFiles.length) {
          handle.pendingIntegration = true
          this.integrationLeases.set(handle.id, lease)
          this.integrationOffered.delete(handle.id)
          retainWorkspace = true
        } else await this.worktreeManager.cleanup(lease)
      }
      handle.result = createSubagentResult({ agentResult, changedFiles, testEvidence, unresolvedIssues })
      handle.status = 'completed'
    } catch (error) {
      if (lease && lease.workspaceRoot !== this.workspaceRoot) await this.releaseContext?.(lease.workspaceRoot).catch(() => {})
      handle.status = controller.signal.aborted ? 'cancelled' : 'failed'
      handle.error = error as Error
      const unresolvedIssues = [
        controller.signal.aborted ? 'Subagent turn was cancelled.' : `Subagent failed: ${String(error)}`,
      ]
      let changedFiles: string[] = []
      if (error instanceof ChildCompletionUnknownError) {
        handle.completionUnknown = true
        retainWorkspace = true
        pendingOperations = error.pending
        unresolvedIssues.push(error.message)
        if (lease) unresolvedIssues.push(lease.isolated
          ? `Retained worktree: ${lease.workspaceRoot}`
          : `Custom tool may still modify the parent workspace: ${lease.workspaceRoot}`)
      } else if (lease && !def.readOnly) {
        try {
          const changes = await this.worktreeManager.collect(lease)
          handle.changes = changes
          changedFiles = changes.changedFiles
          if (changes.changedFiles.length > 0) {
            retainWorkspace = lease.isolated
            unresolvedIssues.push(lease.isolated
              ? `Retained worktree: ${lease.workspaceRoot}`
              : `Partial changes remain in the parent workspace: ${lease.workspaceRoot}`)
          }
        } catch (collectionError) {
          retainWorkspace = lease.isolated
          unresolvedIssues.push(`Could not collect partial changes: ${String(collectionError)}`)
          if (lease.isolated) unresolvedIssues.push(`Retained worktree: ${lease.workspaceRoot}`)
        }
      }
      handle.result = createSubagentResult({
        agentResult: stoppedResult ?? {
          content: controller.signal.aborted ? 'Subagent turn cancelled.' : 'Subagent turn failed.',
          iterations: 0,
          toolCallCount: 0,
        },
        changedFiles,
        testEvidence,
        unresolvedIssues,
      })
    } finally {
      try { await this.persistSettlement(handle, lease) } catch (error) {
        handle.status = 'failed'; handle.error = error as Error
        handle.result?.unresolvedIssues.push(`Could not persist child settlement: ${String(error)}`)
      }
      if (lease && lease.workspaceRoot !== this.workspaceRoot) await this.releaseContext?.(lease.workspaceRoot).catch(() => {})
      if (lease && !def.readOnly && !retainWorkspace && handle.status !== 'completed') {
        await this.worktreeManager.cleanup(lease).catch(() => undefined)
      }
      if (lease && pendingOperations) {
        const pendingLease = lease
        // Keep the writer lock while an uncooperative custom adapter can still write.
        // The worker result remains reviewable and shutdown does not wait forever.
        void pendingOperations.then(() => pendingLease.release()).catch(() => undefined)
      } else {
        await lease?.release().catch(() => undefined)
      }
    }
  }


  private async persistSettlement(handle: ChildHandle, lease?: WriterLease): Promise<void> {
    if (handle.status === 'queued' || handle.status === 'running') return
    await this.onSettlement?.({ childId: handle.id, loopTaskId: this.loopCheckpoints.get(handle.id)?.id, status: handle.status,
      pendingIntegration: handle.pendingIntegration ?? false, result: handle.result, workspaceRoot: handle.workspaceRoot,
      parentRoot: this.workspaceRoot, leaseId: lease?.id, baseCommit: lease?.baseCommit,
      collectionBaseCommit: lease?.collectionBaseCommit, mergeStatus: handle.mergeResult?.status })
  }

  private buildChildTools(def: SubagentDefinition, canSpawn: boolean, handle: ChildHandle): ToolDefinition[] {
    const tools: ToolDefinition[] = []
    // inherit parent tools filtered by allowedTools and effect
    const allowed = def.allowedTools
    const parentTools = this.parentTools.length > 0 ? this.parentTools : [...fileTools, ...shellTools]
    const skillTools = def.skills && this.skills ? createSkillTools({
      registry: this.skills,
      trace: event => this.emitChildEvent(handle, { type: 'skill-trace', event }),
    }) : []
    for (const t of [...parentTools.filter(tool => !['search_skills', 'load_skill', 'integrate_agent'].includes(tool.name)), ...skillTools]) {
      if (allowed && !allowed.includes(t.name) && !allowed.includes('*')) continue
      // read-only agents: only read tools
      if ((def.readOnly || this.mode === 'plan' || def.mode === 'plan') && t.effect !== 'read') continue
      if (!canSpawn && ['spawn_agent', 'spawn_subagent', 'spawn'].includes(t.name)) continue
      if (!def.skills && ['search_skills', 'load_skill'].includes(t.name)) continue
      tools.push(t)
    }
    // spawn tools only if canSpawn (default false) -> child cannot spawn
    if (canSpawn) {
      // create a nested supervisor? For depth 1, canSpawn false always by default. Skip.
    }
    // dedupe by name
    const seen = new Set<string>()
    return tools.filter(t => {
      if (seen.has(t.name)) return false
      seen.add(t.name)
      return true
    })
  }

  private buildTaskPacket(task: string, packet: Partial<SubagentTaskPacket>): string {
    const lines: string[] = []
    lines.push(MSG.taskGoal(task))
    if (packet.constraints && packet.constraints.length) {
      lines.push(MSG.taskConstraints)
      for (const c of packet.constraints) lines.push(`- ${c}`)
    }
    if (packet.files && packet.files.length) {
      lines.push(MSG.taskFiles(packet.files.join(', ')))
    }
    if (packet.artifacts && packet.artifacts.length) {
      lines.push(MSG.taskArtifacts(packet.artifacts.join(', ')))
    }
    if (packet.context) {
      lines.push(MSG.taskContext(packet.context))
    }
    lines.push(MSG.taskInstruction)
    return lines.join('\n')
  }

  private wrapBudget(provider: ProviderAdapter, budget: UsageBudget, pricing?: ModelPricing): ProviderAdapter {
    return {
      async *stream(request, signal) {
        const attempt = budget.startRequest(pricing)
        let completed = false
        try {
          for await (const event of provider.stream(request, signal)) {
            if (event.type === 'usage') {
              try { attempt.recordUsage(event.usage) } catch { /* ignore */ }
            }
            if (event.type === 'end') completed = true
            yield event
          }
        } finally {
          attempt.finish(completed)
        }
      },
    }
  }

  private buildToolDefinitions(): ToolDefinition[] {
    const self = this
    const defs: ToolDefinition[] = []

    defs.push({
      name: 'integrate_agent', description: 'Apply a completed child patch to this parent workspace. Run relevant parent checks after integration.',
      effect: 'write', mutation: 'workspace', mutationSource: 'file',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      execute: async (input, context) => {
        if (context.agentId !== this.parentAgentId || context.policy.workspaceRoot !== this.workspaceRoot) return { ok: false, error: { code: 'denied', message: 'Only the parent workspace may integrate this child' } }
        const id = (input as { id: string }).id
        const child = this._children.get(id), lease = this.integrationLeases.get(id)
        if (!child?.pendingIntegration || child.status !== 'completed' || !child.changes || !lease) return { ok: false, error: { code: 'not_found', message: 'No completed child patch pending integration' } }
        const applied = await this.worktreeManager.apply(child.changes)
        child.mergeResult = applied
        if (applied.status === 'conflict' || applied.status === 'stale-base') {
          await this.persistSettlement(child, lease)
          return { ok: false, error: { code: 'conflict', message: `${applied.message}; retained workspace ${lease.workspaceRoot}` } }
        }
        child.pendingIntegration = false
        // Commit the integration outcome before deleting its recovery workspace.
        await this.persistSettlement(child, lease)
        this.integrationLeases.delete(id)
        await this.worktreeManager.cleanup(lease)
        return { ok: true, output: `Integrated child ${id}; run fresh relevant checks in the parent workspace.` }
      },
    })

    const spawnTool: ToolDefinition = {
      name: 'spawn_agent',
      description: MSG.spawnDescription,
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', description: MSG.spawnTypeDescription },
          task: { type: 'string', description: MSG.spawnTaskDescription },
          constraints: { type: 'array', items: { type: 'string' } },
          files: { type: 'array', items: { type: 'string' } },
          artifacts: { type: 'array', items: { type: 'string' } },
          context: { type: 'string' },
        },
        required: ['type', 'task'],
        additionalProperties: false,
      },
      effect: 'execute',
      async execute(input, context): Promise<ToolExecution> {
        const { type, task, ...rest } = input as { type: string; task: string } & Partial<SubagentTaskPacket>
        try {
          const handle = self.spawnAgent(type, task, rest, self.allowances.get(context.agentId) ?? self.parent?.taskAllowance())
          return { ok: true, output: `Spawned ${type} agent ${handle.id} (status: ${handle.status})` }
        } catch (err) {
          return { ok: false, error: { code: 'execution_failed', message: String(err) } }
        }
      },
    }
    defs.push(spawnTool)

    // aliases
    defs.push({ ...spawnTool, name: 'spawn_subagent', hiddenAlias: true })
    defs.push({ ...spawnTool, name: 'spawn', hiddenAlias: true })

    const sendTool: ToolDefinition = {
      name: 'send_agent',
      description: MSG.sendDescription,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['id', 'message'],
        additionalProperties: false,
      },
      effect: 'execute',
      async execute(input): Promise<ToolExecution> {
        const { id, message } = input as { id: string; message: string }
        const ok = self.send(id, message)
        return ok ? { ok: true, output: `Sent message to ${id}` } : { ok: false, error: { code: 'execution_failed', message: `Cannot send to ${id}` } }
      },
    }
    defs.push(sendTool)
    defs.push({ ...sendTool, name: 'send_to_agent', hiddenAlias: true })
    defs.push({ ...sendTool, name: 'send', hiddenAlias: true })

    const waitTool: ToolDefinition = {
      name: 'wait_agent',
      description: MSG.waitDescription,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      effect: 'read',
      async execute(input): Promise<ToolExecution> {
        const { id } = input as { id: string }
        try {
          const h = self.get(id)
          if (!h) throw new Error(`Unknown child: ${id}`)
          if (h.status === 'queued' || h.status === 'running' || self.unsettledTurns.has(id)) {
            return { ok: true, output: `Agent ${id} ${h.status}. The final report will be delivered automatically to the main agent. Do not poll repeatedly; continue independent work or explain that you are waiting for the child.` }
          }
          const summary = h.result ? formatSubagentResult(h.result) : (h.error ? String(h.error) : '')
          if (h.status === 'completed') return { ok: true, output: `Agent ${id} ${h.status}:\n${summary}` }
          return { ok: false, error: { code: 'execution_failed', message: `Agent ${id} ${h.status}: ${summary}` } }
        } catch (err) {
          return { ok: false, error: { code: 'execution_failed', message: String(err) } }
        }
      },
    }
    defs.push(waitTool)
    defs.push({ ...waitTool, name: 'wait_for_agent', hiddenAlias: true })
    defs.push({ ...waitTool, name: 'wait', hiddenAlias: true })

    const cancelTool: ToolDefinition = {
      name: 'cancel_agent',
      description: MSG.cancelDescription,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      effect: 'execute',
      async execute(input): Promise<ToolExecution> {
        const { id } = input as { id: string }
        const ok = self.cancel(id)
        return ok ? { ok: true, output: `Cancelled ${id}` } : { ok: false, error: { code: 'execution_failed', message: `Cannot cancel ${id}` } }
      },
    }
    defs.push(cancelTool)
    defs.push({ ...cancelTool, name: 'cancel', hiddenAlias: true })

    const listTool: ToolDefinition = {
      name: 'list_agents',
      description: MSG.listDescription,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      effect: 'read',
      async execute(): Promise<ToolExecution> {
        const lines = self.children.map(h => `${h.id} ${h.type} ${h.status}`)
        return { ok: true, output: lines.join('\n') || MSG.noSubagents }
      },
    }
    defs.push(listTool)
    defs.push({ ...listTool, name: 'list_subagents', hiddenAlias: true })
    defs.push({ ...listTool, name: 'list', hiddenAlias: true })

    return defs
  }

  spawnSubagent(type: string, task: string, packet: Partial<SubagentTaskPacket> = {}): ChildHandle { return this.spawnAgent(type, task, packet) }
  spawnChild(type: string, task: string, packet: Partial<SubagentTaskPacket> = {}): ChildHandle { return this.spawnAgent(type, task, packet) }

  sendMessage(id: string, message: string): boolean { return this.sendAgent(id, message) }
  sendToAgent(id: string, message: string): boolean { return this.sendAgent(id, message) }

  get(id: string): ChildHandle | undefined { return this._children.get(id) }
  status(id: string): ChildHandle['status'] | undefined { return this._children.get(id)?.status }
  result(id: string): SubagentResult | undefined { return this._children.get(id)?.result }

  // ── Cancel propagation for parent ───────────────────────────────────────────
  cancelAllOnParentAbort(): void {
    this.cancelAll()
  }
}

// Factory aliases
export function createSupervisor(options?: SupervisorOptions): SubagentSupervisor {
  return new SubagentSupervisor(options)
}
export function createSubagentSupervisor(options?: SupervisorOptions): SubagentSupervisor {
  return new SubagentSupervisor(options)
}
export const createAgentSupervisor = createSupervisor

// Type aliases
export type Supervisor = SubagentSupervisor
export type SubagentSupervisorType = SubagentSupervisor
export type AgentSupervisor = SubagentSupervisor
