import type { AgentEvent } from '@turnweave/coding'
import { CLI_MESSAGES as MSG } from '@turnweave/coding'
import { createCodingSession, type Session } from '@turnweave/coding'

export interface HeadlessOptions {
  write(line: string): void
  /** Image files to send with the prompt. */
  images?: string[]
  createSession?: (onEvent: (event: AgentEvent) => void) => Session
}

/**
 * Run one prompt without the TUI and print events as JSON lines.
 * There is no approver, so every tool that requires approval is denied; there is no auto-approval path.
 */
export async function runHeadless(prompt: string, options: HeadlessOptions): Promise<number> {
  const emit = (event: Record<string, unknown>) => options.write(JSON.stringify(event))
  let exitCode = 0
  const session = (options.createSession ?? (onEvent => createCodingSession(onEvent)))(event => {
    const json = toJson(event)
    if (event.type === 'loop-stopped') exitCode = 1
    if (json) emit(json)
  })
  session.approvals.onChange(() => session.approvals.answer(false))

  try {
    const agentDispatch = session.dispatchAgent(prompt)
    if (agentDispatch.kind === 'error') throw new Error(agentDispatch.message)
    if (agentDispatch.kind === 'agent' && options.images?.length) throw new Error(MSG.imageWithAgent)
    const workflow = agentDispatch.kind === 'agent' ? undefined : session.dispatchWorkflow(prompt)
    if (workflow?.kind === 'error') throw new Error(workflow.message)
    if (workflow?.kind === 'workflow' && workflow.invocation.mode === 'plan') session.setPolicyMode('plan')
    // A direct child owns its workspace lifecycle; read-only delegation must not
    // start a normal-mode main index before the child's policy is known.
    await session.start({ index: agentDispatch.kind !== 'agent' })
    if (agentDispatch.kind === 'agent') {
      await session.runAgent(agentDispatch, new AbortController().signal)
    } else if (workflow?.kind === 'workflow') {
      await session.runWorkflow(workflow.invocation, new AbortController().signal, { images: options.images })
    } else {
      await session.chat(prompt, new AbortController().signal, undefined, { images: options.images })
    }
  } catch (error) {
    exitCode = 1
    emit({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  } finally {
    await session.close().catch(() => undefined)
  }
  emit({ type: 'done', exitCode })
  return exitCode
}

function toJson(event: AgentEvent): Record<string, unknown> | undefined {
  switch (event.type) {
    case 'loop-phase':
      return { ...event }
    case 'progress':
      return { type: 'progress', message: event.message }
    case 'subagent-event':
      return { ...event }
    case 'text-delta':
      return { type: 'text-delta', text: event.text }
    case 'tool-call':
      return { type: 'tool-call', id: event.call.id, name: event.call.name, arguments: event.call.arguments }
    case 'tool-result':
      return { type: 'tool-result', toolCallId: event.toolCallId, toolName: event.toolName, success: event.success, content: event.content }
    case 'usage':
      return { type: 'usage', usage: event.usage }
    case 'skill-trace':
      return { type: 'skill-trace', ...event.event }
    case 'image-attached':
    case 'loop-stopped':
      return { ...event }
    case 'workflow-start':
      return {
        type: 'workflow-start',
        workflow: event.workflow,
        skill: event.skill,
        mode: event.mode,
        ...(event.taskId !== undefined && { taskId: event.taskId }),
      }
  }
}
