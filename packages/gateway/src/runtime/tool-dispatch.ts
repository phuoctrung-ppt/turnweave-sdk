import { abortable } from '../agent/abortable.ts'
import { LimitError } from '../agent/limit-error.ts'
import { brokenOff, operationKey, withoutAnswers, type OpenCall, type Pending } from '../agent/run-state.ts'
import type { toToolCall } from '../agent/tool-call.ts'
import { cutOutput, runTool } from '../agent/tool-runner.ts'
import type { GatewayEvent } from '../contracts/events.ts'
import type { ProviderState } from '../contracts/model.ts'
import { AGENT_MESSAGES as MSG } from '../messages/agent.ts'
import { LOOP_MESSAGES } from '../messages/loop.ts'
import type { ClientTool, Tool } from '../tools/tool.ts'
import type { GatewayOptions } from '../contracts/gateway.ts'
import type { TurnState } from './turn.ts'
import { snapshot } from './snapshot.ts'

export function toolDispatch<C>(
  state: TurnState<C>,
  options: GatewayOptions<C>,
  registry: ReadonlyMap<string, Tool<C> | ClientTool>,
  context: C,
  signal: AbortSignal,
  limits: { maxToolCalls: number; maxToolOutputBytes: number; toolTimeoutMs: number },
) {
  const { maxToolCalls, maxToolOutputBytes, toolTimeoutMs } = limits
  const stateWith = (calls: OpenCall[]) => snapshot(state.runId, state.messages, calls, state.rounds, state.toolCalls, state.usage, state.task?.state)
  const save = async (calls: OpenCall[]) => {
    await options.onCheckpoint?.(structuredClone(stateWith(calls)), context, signal)
  }

  const report = (calls: OpenCall[]) => options.onProgress?.(brokenOff(state.messages, calls), context)

  /** Runs the calls in their order. True when some are left open, and then the turn is over for now. */
  async function* settle(steps: OpenCall[], text: string): AsyncGenerator<GatewayEvent, boolean> {
    const calls: OpenCall[] = []
    for (const [index, step] of steps.entries()) {
      const { id, name } = step
      const rest = steps.slice(index + 1)
      if (step.untouched) yield { type: 'tool-call', id, name }
      signal.throwIfAborted()
      if (state.task && !calls.length) await abortable(state.task.sourceChanged(signal), signal)
      if (state.task && step.untouched && !step.refused) {
        const reason = await state.task.withdraw(step)
        if (reason) step.refused = { content: reason, isError: true }
      }
      const outcome = await runTool(
        {
          registry,
          hooks: options,
          ctx: context,
          signal,
          timeoutMs: toolTimeoutMs,
          runId: state.runId,
          checkpoint:
            (options.onCheckpoint || options.onProgress) &&
            (async running => {
              await save([running, ...rest])
              report([running, ...rest])
            }),
        },
        step,
        calls.length > 0,
      )
      if ('open' in outcome) {
        calls.push(outcome.open)
        continue
      }
      const { content, data, isError } = outcome.result
      state.messages.push({
        role: 'tool',
        toolCallId: id,
        toolName: name,
        content: cutOutput(content, maxToolOutputBytes),
        ...(isError && { toolSuccess: false }),
      })
      if (state.task && outcome.finished) {
        const { finished: call, durationMs } = outcome
        const effect = registry.get(name)?.effect ?? 'write'
        await abortable(
          state.task.record({ call, effect, result: outcome.result, durationMs }, signal, error =>
            options.onToolError?.(error, structuredClone(call), context),
          ),
          signal,
        )
      }
      // Nothing is open before this call, or it would not have run.
      if (outcome.wrote) await abortable(save(rest), signal)
      // One that waits for the user may stand before a call that was refused at once.
      report([...calls, ...rest])
      yield { type: 'tool-result', id, name, ok: !isError, ...(data !== undefined && { data }) }
    }
    if (!calls.length) return false
    const pending: Pending[] = []
    for (const { id, name, arguments: input, reason } of calls) {
      if (reason) pending.push({ id, name, arguments: structuredClone(input), reason, operationKey: await operationKey(state.runId, id) })
    }
    yield {
      type: 'suspended',
      text,
      pending,
      messages: withoutAnswers(state.messages, calls),
      usage: { ...state.usage },
      state: stateWith(calls),
    }
    return true
  }

  /** Takes over the calls of a reply and runs them. True when the turn is over for now. */
  async function* act(calls: ReturnType<typeof toToolCall>[], text: string, providerState?: ProviderState): AsyncGenerator<GatewayEvent, boolean> {
    for (const { call } of calls) {
      // Results could not be told apart.
      if (!call.id || state.seen.has(call.id)) throw new Error('Invalid or repeated call ID')
      state.seen.add(call.id)
    }
    const room = Math.max(0, maxToolCalls - state.toolCalls)
    state.toolCalls += calls.length
    if (!state.task && state.toolCalls > maxToolCalls) throw new LimitError('max_tool_calls', MSG.toolCallLimit(maxToolCalls))
    state.messages.push({ role: 'assistant', content: text, toolCalls: calls.map(({ call }) => call), ...(providerState && { providerState }) })
    const steps = calls.map(({ call, invalid }, index): OpenCall => {
      const problem = index >= room ? LOOP_MESSAGES.outOfCalls : registry.has(call.name) ? invalid : undefined
      return { ...call, untouched: true, ...(problem && { refused: { content: problem, isError: true } }) }
    })
    const writes = steps.some(({ name, refused }) => !refused && registry.get(name)?.effect === 'write' && registry.get(name)?.execute)
    if (writes) await abortable(save(steps), signal)
    return yield* settle(steps, text)
  }

  return { stateWith, save, report, settle, act }
}
