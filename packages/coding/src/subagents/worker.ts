import { randomUUID } from 'node:crypto'
import { LoopLimitError } from '../agent/loop-guard.js'
import { DEFAULT_PROVIDER_RETRY } from '../agent/provider-retry.js'
import { Agent } from '../agent/core.js'
import { ProviderError, type ModelEvent, type ProviderAdapter } from '../contracts/model.js'
import { ImageStore } from '../images/store.js'
import { BudgetExceededError } from '../providers/budget.js'
import { fileTools } from '../tools/file-tools.js'
import { shellTools } from '../tools/shell.js'
import { processManager } from '../tools/process-manager.js'
import { bootstrapSettings } from '../config/settings.js'
import type { ToolExecution } from '../tools/registry.js'
import { serializeError, type SerializedError, type WorkerInput, type WorkerOutput } from './process-protocol.js'

const controller = new AbortController()
const streams = new Map<string, { queue: ModelEvent[]; ended: boolean; error?: Error; wake?: () => void }>()
const pending = new Map<string, { resolve(value: ToolExecution | boolean | string): void; reject(error: Error): void }>()
function send(message: WorkerOutput): void { if (process.connected) process.send?.(message) }
function restoreError(error: SerializedError): Error {
  if (error.name === 'LoopLimitError') return new LoopLimitError(error.reason as import('../agent/loop-state.js').LoopStopReason)
  if (error.name === 'BudgetExceededError') return new BudgetExceededError(error.reason as BudgetExceededError['reason'])
  if (error.name === 'ProviderError') return new ProviderError(error.code as ProviderError['code'], error.message, error.retryable ?? false)
  return new Error(error.message)
}
function rpc(message: { type: 'diagnostics' } | { type: 'checkpoint'; snapshot: import('../agent/loop-snapshot.js').AgentLoopSnapshot; messages: import('../contracts/model.js').ModelMessage[] } | { type: 'reserve-tool'; call: import('../contracts/model.js').ToolCall } | { type: 'context'; query: string } | { type: 'approve'; call: import('../contracts/model.js').ToolCall } | { type: 'tool'; callId: string; name: string; input: unknown; sessionId: string; execution: import('../tools/execute-permit.js').ExecutePermitContext }): Promise<ToolExecution | boolean | string> {
  const id = randomUUID()
  return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); send({ ...message, id }) })
}
const provider: ProviderAdapter = {
  async *stream(request, signal) {
    const id = randomUUID()
    const state = { queue: [] as ModelEvent[], ended: false, error: undefined as Error | undefined, wake: undefined as (() => void) | undefined }
    streams.set(id, state)
    const abort = () => { state.ended = true; state.wake?.() }
    signal.addEventListener('abort', abort, { once: true })
    send({ type: 'request', id, request })
    try {
      while (!signal.aborted) {
        if (state.queue.length) { yield state.queue.shift()!; continue }
        if (state.ended) { if (state.error) throw state.error; return }
        await new Promise<void>(resolve => { state.wake = resolve })
      }
    } finally { streams.delete(id); signal.removeEventListener('abort', abort) }
  },
}

let started = false
process.on('message', (message: WorkerInput) => {
  if (message.type === 'cancel') { controller.abort(); processManager.killAll(); return }
  if (message.type === 'model-event') { const state = streams.get(message.id); state?.queue.push(message.event); state?.wake?.(); return }
  if (message.type === 'model-end') { const state = streams.get(message.id); if (state) { state.ended = true; state.error = message.error ? restoreError(message.error) : undefined; state.wake?.() }; return }
  if (message.type === 'rpc-result') {
    const callback = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) callback?.reject(restoreError(message.error))
    else callback?.resolve(message.result!)
    return
  }
  if (message.type === 'start' && !started) { started = true; void run(message) }
})
process.on('disconnect', () => { controller.abort(); processManager.killAllNow(); process.exit(0) })
process.on('SIGTERM', () => { controller.abort(); processManager.killAllNow(); process.exit(0) })

async function run(message: Extract<WorkerInput, { type: 'start' }>): Promise<void> {
  bootstrapSettings({ configDir: message.configDir, projectDir: message.workspaceRoot })
  const builtins = [...fileTools, ...shellTools]
  const tools = message.tools.map(spec => {
    if (spec.builtin) {
      const tool = builtins.find(tool => tool.name === spec.name)
      if (!tool) throw new Error(`Unknown builtin: ${spec.name}`)
      return tool
    }
    // Keep original effects/mutation scope for scheduling, policy and evidence.
    // Parent rechecks original paths; the worker owns the single approval.
    return { ...spec,
      execute: (input: unknown, context: import('../tools/registry.js').ToolContext) => rpc({ type: 'tool', callId: context.toolCallId ?? randomUUID(), name: spec.name, input, sessionId: context.sessionId, execution: { ...context.executeContext! } }) as Promise<ToolExecution> }
  })
  const agent = new Agent(provider, {
    onMutation: (notice, toolName) => {
      if (message.tools.some(spec => spec.builtin && spec.name === toolName)) send({ type: 'mutation', paths: notice.paths, source: notice.source })
    },
    diagnosticHint: message.diagnosticHints ? () => rpc({ type: 'diagnostics' }) as Promise<string> : undefined,
    evidenceIgnore: message.evidenceIgnore,
    // Only references cross the process boundary; the parent adds the bytes when it sends a request.
    imageStore: message.imageDir ? new ImageStore(message.imageDir) : undefined,
    checkpoint: async (snapshot, messages) => { if (snapshot) await rpc({ type: 'checkpoint', snapshot, messages }) },
    providerRetry: DEFAULT_PROVIDER_RETRY,
    deadlineAt: message.deadlineAt, limits: message.limits, review: message.review, reserveTool: async call => { await rpc({ type: 'reserve-tool', call }) },
    model: message.model, workspaceRoot: message.workspaceRoot, mode: message.mode,
    basePrompt: message.basePrompt, initialTools: tools,
    contextRetriever: message.retrieveContext ? query => rpc({ type: 'context', query }) as Promise<string> : undefined,
    approveToolCall: call => rpc({ type: 'approve', call }) as Promise<boolean>,
    onEvent: event => {
      if (event.type !== 'subagent-event') send({ type: 'event', event })
    },
  })
  agent.restoreHistory(message.history)
  let output: WorkerOutput
  try {
    const result = await agent.chat(message.message, controller.signal)
    output = { type: 'result', result, history: agent.getHistory().filter(entry => entry.role !== 'system') }
  } catch (error) {
    output = { type: 'failure', error: serializeError(error), history: agent.getHistory().filter(entry => entry.role !== 'system') }
  }
  // Agent cancellation interrupts waits; shell groups must finish before workspace collection.
  processManager.killAll()
  while (processManager.activeCount) await new Promise(resolve => setTimeout(resolve, 10))
  if (process.connected) process.send?.(output, () => process.disconnect?.())
  else process.exit(0)
}
