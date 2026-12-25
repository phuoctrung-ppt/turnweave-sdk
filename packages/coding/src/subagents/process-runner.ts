import { fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { ModelMessage, ProviderAdapter, ToolCall } from '../contracts/model.js'
import type { AgentActivityEvent } from '../agent/events.js'
import type { AgentResult } from '../agent/core.js'
import { PolicyEngine, type PolicyMode } from '../policy/engine.js'
import { issueExecutePermit, type ExecutePermitContext } from '../tools/execute-permit.js'
import { toolSignature } from '../agent/progress.js'
import { dispatchTool } from '../tools/dispatcher.js'
import { ToolRegistry, type ToolDefinition } from '../tools/registry.js'
import { filterEnv } from '../tools/process-manager.js'
import { fileTools } from '../tools/file-tools.js'
import { shellTools } from '../tools/shell.js'
import { settings, userConfigDir } from '../config/settings.js'
import type { ImageStore } from '../images/store.js'
import { serializeError, type WorkerInput, type WorkerOutput } from './process-protocol.js'

export interface WorkerTurnOptions {
  onMutation?: (notice: import('../lsp/types.js').MutationNotice) => void
  diagnosticHint?: (signal: AbortSignal, mode: PolicyMode) => Promise<string>
  evidenceIgnore?: string[]
  /** Set when the model can view images. */
  imageStore?: ImageStore
  onCheckpoint?: (snapshot: import('../agent/loop-snapshot.js').AgentLoopSnapshot, messages: ModelMessage[]) => Promise<void>
  allowance?: import('../agent/loop-guard.js').TaskAllowance
  limits?: import('../agent/loop-guard.js').LoopLimits
  review?: import('../agent/loop-controller.js').ReviewMode
  agentId: string
  model: string
  mode: PolicyMode
  workspaceRoot: string
  basePrompt: string
  message: string
  history: ModelMessage[]
  tools: ToolDefinition[]
  provider: ProviderAdapter
  signal: AbortSignal
  contextRetriever?: (query: string, signal: AbortSignal, mode: PolicyMode) => Promise<string>
  approve?: (call: ToolCall, signal?: AbortSignal) => Promise<boolean>
  onEvent(event: AgentActivityEvent): void
  onPid(pid: number): void
  onHistory(history: ModelMessage[]): void
}

export class ChildCompletionUnknownError extends Error {
  constructor(readonly pending: Promise<unknown>) {
    super('Custom subagent tool did not stop after cancellation; completion unknown.')
    this.name = 'ChildCompletionUnknownError'
  }
}

/** Only the Agent loop and builtin tools execute in the worker. Adapters stay private in the parent. */
export async function runChildProcess(options: WorkerTurnOptions): Promise<AgentResult> {
  if (options.signal.aborted) throw new Error('Subagent cancelled')
  const registry = new ToolRegistry()
  for (const tool of options.tools) registry.register(tool)
  const policy = new PolicyEngine({ mode: options.mode, workspaceRoot: options.workspaceRoot, permissions: settings.safety })
  const javascript = new URL('./worker.js', import.meta.url)
  const source = !existsSync(javascript)
  const worker = fork(source ? new URL('./worker.ts', import.meta.url) : javascript, [], {
    cwd: options.workspaceRoot,
    execArgv: source ? ['--import', import.meta.resolve('tsx')] : [],
    env: filterEnv(process.env),
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
  })
  if (worker.pid !== undefined) options.onPid(worker.pid)
  const scope = new AbortController()
  const send = (message: WorkerInput): void => {
    if (worker.connected) worker.send(message, error => { if (error && !scope.signal.aborted) scope.abort(error) })
  }
  let terminateTimer: NodeJS.Timeout | undefined
  let killTimer: NodeJS.Timeout | undefined
  const abort = () => {
    scope.abort()
    send({ type: 'cancel' })
    // The worker normally drains shell process groups first; escalation handles a stuck loop.
    terminateTimer = setTimeout(() => worker.kill('SIGTERM'), 4000)
    killTimer = setTimeout(() => worker.kill('SIGKILL'), 5000)
  }
  options.signal.addEventListener('abort', abort, { once: true })
  if (options.signal.aborted) abort()
  let output: Extract<WorkerOutput, { type: 'result' | 'failure' }> | undefined
  let failure: Error | undefined
  const toolTasks = new Set<Promise<void>>()
  let activeExecution: ExecutePermitContext | undefined
  const reservations = new Map<string, ToolCall>()
  const handleMessage = async (message: WorkerOutput): Promise<void> => {
    if (message.type === 'mutation') {
      // Scope always comes from the parent lease; the worker never supplies a root.
      options.onMutation?.({ workspaceRoot: options.workspaceRoot, paths: message.paths, source: message.source })
      return
    }
    if (message.type === 'event') {
      if (scope.signal.aborted) return
      const event = message.event
      if (event.type === 'loop-phase') { activeExecution = { taskId: event.taskId, requestId: event.requestId, phase: event.phase }; if (event.phase !== 'executing') reservations.clear() }
      if (event.type === 'tool-call' && activeExecution?.phase === 'executing') reservations.set(event.call.id, event.call)
      options.onEvent(event); return
    }
    if (message.type === 'result' || message.type === 'failure') { output = message; options.onHistory(message.history); return }
    if (message.type === 'request') {
      try {
        options.allowance?.reserveRequest()
        await options.allowance?.flush()
        for await (const event of options.provider.stream(message.request, scope.signal)) {
          if (scope.signal.aborted) break
          send({ type: 'model-event', id: message.id, event })
        }
        send({ type: 'model-end', id: message.id })
      } catch (error) { send({ type: 'model-end', id: message.id, error: serializeError(error) }) }
      return
    }
    try {
      if (message.type === 'diagnostics') {
        const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(1400)])
        const result = await options.diagnosticHint?.(signal, options.mode) ?? ''
        send({ type: 'rpc-result', id: message.id, result: result.slice(0, 2000) }); return
      }
      if (message.type === 'checkpoint') {
        await options.onCheckpoint?.(message.snapshot, message.messages)
        send({ type: 'rpc-result', id: message.id, result: true }); return
      }
      if (message.type === 'context') {
        const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(1300)])
        const result = await options.contextRetriever?.(message.query.slice(0, 2000), signal, options.mode) ?? ''
        send({ type: 'rpc-result', id: message.id, result: result.slice(0, 6000) }); return
      }
      if (scope.signal.aborted) throw new Error('Subagent cancelled')
      if (message.type === 'reserve-tool') {
        const reserved = reservations.get(message.call.id)
        if (activeExecution?.phase !== 'executing' || !reserved || toolSignature(reserved) !== toolSignature(message.call)) throw new Error('Tool allowance outside reserved Execute action')
        options.allowance?.reserveTool()
        await options.allowance?.flush()
        send({ type: 'rpc-result', id: message.id, result: true })
      } else if (message.type === 'approve') {
        const reserved = reservations.get(message.call.id)
        if (activeExecution?.phase !== 'executing' || !reserved || toolSignature(reserved) !== toolSignature(message.call)) throw new Error('Approval outside reserved worker Execute action')
        // Deny by default: with no approver wired, a worker write or command must not run unattended.
        const approved = await (options.approve?.(message.call, scope.signal) ?? Promise.resolve(false))
        send({ type: 'rpc-result', id: message.id, result: approved && !scope.signal.aborted })
      } else if (message.type === 'tool') {
        const call = { id: message.callId, name: message.name, arguments: message.input as Record<string, unknown> }
        const reserved = reservations.get(call.id)
        if (!activeExecution || activeExecution.phase !== 'executing' || message.execution.phase !== 'executing'
          || message.execution.taskId !== activeExecution.taskId || message.execution.requestId !== activeExecution.requestId
          || !reserved || toolSignature(reserved) !== toolSignature(call)) throw new Error('Tool RPC outside reserved worker Execute action')
        reservations.delete(call.id)
        const executeContext = { taskId: activeExecution.taskId, requestId: activeExecution.requestId,
          get phase() { return activeExecution?.phase ?? 'stopped' } }
        const result = await dispatchTool(registry, call, {
          sessionId: message.sessionId, agentId: options.agentId, policy, signal: scope.signal,
          imageStore: options.imageStore, executeContext, executePermit: issueExecutePermit(executeContext, call.id),
          onMutation: notice => options.onMutation?.({ ...notice, workspaceRoot: options.workspaceRoot }),
          // The worker has already admitted/approved this exact action; parent policy still rechecks paths.
          approve: async () => true,
        })
        send({ type: 'rpc-result', id: message.id, result })
      }
    } catch (error) { send({ type: 'rpc-result', id: message.id, error: serializeError(error) }) }
  }
  worker.on('message', raw => {
    const message = raw as WorkerOutput
    const task = handleMessage(message).catch(error => { failure = error as Error; abort() })
    if (message.type === 'tool') {
      toolTasks.add(task)
      void task.finally(() => toolTasks.delete(task))
    }
  })
  const exit = new Promise<void>(resolve => {
    worker.once('error', error => { failure = error })
    worker.once('exit', (code, signal) => {
      if (!output && !options.signal.aborted) failure ??= new Error(`Subagent worker exited before returning a result (${signal ?? code})`)
      resolve()
    })
  })
  const builtins = new Set([...fileTools, ...shellTools])
  send({ type: 'start', imageDir: options.imageStore?.dir, evidenceIgnore: options.evidenceIgnore, limits: options.limits, review: options.review, deadlineAt: options.allowance?.deadlineAt, model: options.model, mode: options.mode, configDir: userConfigDir(), workspaceRoot: options.workspaceRoot,
    retrieveContext: !!options.contextRetriever, diagnosticHints: !!options.diagnosticHint, basePrompt: options.basePrompt, message: options.message, history: options.history,
    tools: options.tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
      effect: tool.effect, concurrency: tool.concurrency, mutation: tool.mutation, mutationSource: tool.mutationSource, builtin: builtins.has(tool) })),
  })
  try {
    await exit
    scope.abort()
    // Custom adapters can perform IO in the parent; finish their scoped operations before releasing the lease.
    if (toolTasks.size) {
      const pending = Promise.allSettled([...toolTasks])
      let drainTimer: NodeJS.Timeout | undefined
      try {
        const drained = await Promise.race([
          pending.then(() => true),
          new Promise<boolean>(resolve => { drainTimer = setTimeout(() => resolve(false), 250) }),
        ])
        if (!drained) throw new ChildCompletionUnknownError(pending)
      } finally { clearTimeout(drainTimer) }
    }
    if (options.signal.aborted) throw new Error('Subagent cancelled')
    if (failure) throw failure
    if (!output) throw new Error('Subagent worker returned no result')
    if (output.type === 'failure') throw Object.assign(new Error(output.error.message), { name: output.error.name ?? 'Error' })
    return output.result
  } finally {
    options.signal.removeEventListener('abort', abort)
    clearTimeout(terminateTimer)
    clearTimeout(killTimer)
  }
}
