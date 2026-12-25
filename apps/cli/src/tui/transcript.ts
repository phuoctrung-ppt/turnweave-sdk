import type { AgentEvent } from '@turnweave/coding'
import { TRANSCRIPT_MESSAGES as MSG } from '@turnweave/coding'

// Transcript has two parts: `log` is append-only (rendered through <Static> so it is not redrawn and keeps scrollback),
// while `streaming` and `running` form the live area at the bottom of the screen.

export type BlockBody =
  | { kind: 'banner'; lines: string[] }
  | { kind: 'user' | 'assistant' | 'system' | 'error'; text: string }
  | { kind: 'tool'; name: string; summary: string; input?: string; ok: boolean; resultLines: number; firstLine: string; output?: string }

export type Block = BlockBody & { id: number }

export interface RunningTool {
  id: string
  name: string
  summary: string
  /** Full arguments (the whole shell command for run_command), shown when the tool line is expanded. */
  input?: string
  startedAt: number
}

export interface TranscriptState {
  phase?: import('@turnweave/coding').LoopStateName
  nextId: number
  log: Block[]
  streaming: string
  running: RunningTool[]
  children: Record<string, SubagentTranscript>
}

export interface SubagentTranscript {
  id: string
  type: string
  task: string
  status: import('@turnweave/coding').SubagentStatus
  pid?: number
  transcript: TranscriptState
}

export type TranscriptAction =
  | { type: 'event'; event: AgentEvent; at: number }
  | { type: 'push'; kind: 'user' | 'system' | 'error'; text: string }
  | { type: 'banner'; lines: string[] }
  | { type: 'flush' }
  | { type: 'clear-children' }

export const initialTranscript: TranscriptState = { nextId: 0, log: [], streaming: '', running: [], children: {} }

const SUMMARY_MAX = 90
const FIRST_LINE_MAX = 120

export function reduceTranscript(state: TranscriptState, action: TranscriptAction): TranscriptState {
  switch (action.type) {
    case 'banner':
      return append(state, { kind: 'banner', lines: action.lines })
    case 'push':
      return append(flush(state), { kind: action.kind, text: action.text })
    case 'flush':
      return flush(state)
    case 'clear-children':
      return { ...state, children: {} }
    case 'event':
      return reduceEvent(state, action.event, action.at)
  }
}

function reduceEvent(state: TranscriptState, event: AgentEvent, at: number): TranscriptState {
  switch (event.type) {
    case 'loop-phase':
      return state.phase === event.phase ? state : { ...state, phase: event.phase }
    case 'progress':
      // A short AI preamble before tool calls reads as assistant text, not muted system progress.
      return append(flush(state), { kind: event.source === 'assistant' ? 'assistant' : 'system', text: event.message })
    case 'subagent-event': {
      const previous = state.children[event.childId]
      let transcript = previous?.transcript ?? initialTranscript
      if (event.event) transcript = reduceEvent(transcript, event.event, at)
      if (['completed', 'failed', 'cancelled'].includes(event.status)) transcript = flush(transcript)
      let next = { ...state, children: { ...state.children, [event.childId]: {
        id: event.childId, type: event.agentType, task: event.task, status: event.status,
        pid: event.pid ?? previous?.pid, transcript,
      } } }
      if (!event.event && previous?.status !== event.status) {
        const detail = event.status === 'queued' ? MSG.queuedDelegation(event.agentType, event.task)
          : MSG.subagentStatus(event.agentType, event.childId, event.status, event.pid)
        next = append(next, { kind: 'system', text: detail })
      }
      return next
    }
    case 'text-delta':
      return { ...state, streaming: state.streaming + event.text }
    case 'tool-call': {
      const flushed = flush(state)
      const running: RunningTool = {
        id: event.call.id,
        name: event.call.name,
        summary: summarizeArgs(event.call.arguments),
        input: describeArgs(event.call.arguments),
        startedAt: at,
      }
      return { ...flushed, running: [...flushed.running, running] }
    }
    case 'tool-result': {
      const pending = state.running.find(tool => tool.id === event.toolCallId)
      const remaining = state.running.filter(tool => tool.id !== event.toolCallId)
      const lines = event.content.split('\n').filter(line => line.trim() !== '')
      return append({ ...state, running: remaining }, {
        kind: 'tool',
        name: event.toolName,
        summary: pending?.summary ?? '',
        ...(pending?.input !== undefined && { input: pending.input }),
        ok: event.success,
        resultLines: lines.length,
        firstLine: clip(lines[0] ?? '', FIRST_LINE_MAX),
        output: event.content,
      })
    }
    case 'workflow-start': {
      const permission = event.mode === 'plan' ? MSG.workflowPermissionReadOnly : MSG.workflowPermissionApproval
      return append(flush(state), {
        kind: 'system',
        text: MSG.workflowStarted(event.skill.qualifiedName, event.skill.scope, event.workflow, permission),
      })
    }
    case 'skill-trace': {
      const trace = event.event
      if (trace.outcome === 'ok' && trace.action === 'load') {
        return append(flush(state), {
          kind: 'system',
          text: MSG.skillLoaded(trace.skill?.qualifiedName ?? trace.reference ?? trace.query ?? ''),
        })
      }
      if (trace.outcome !== 'ok') {
        return append(flush(state), { kind: 'error', text: MSG.skillTrace(trace.action, trace.outcome) })
      }
      return state
    }
    case 'image-attached':
      return append(flush(state), { kind: 'system', text: MSG.imageAttached(event.name, event.width, event.height, event.tokens) })
    case 'usage':
      return state
    case 'loop-stopped': {
      const stopped = append(flush(state), { kind: 'system', text: MSG.loopStopped(event.reason, event.iteration, event.toolCallCount) })
      if (!event.draft?.trim()) return stopped
      // Show the held-back answer, labelled, instead of discarding the turn's only result.
      return append(append(stopped, { kind: 'system', text: MSG.unverifiedDraft }), { kind: 'assistant', text: event.draft })
    }
  }
}

/** Merge the currently streaming text into one assistant block; returns the old state when there is nothing to merge. */
function flush(state: TranscriptState): TranscriptState {
  if (state.streaming === '') return state
  return append({ ...state, streaming: '' }, { kind: 'assistant', text: state.streaming })
}

function append(state: TranscriptState, body: BlockBody): TranscriptState {
  return {
    ...state,
    nextId: state.nextId + 1,
    log: [...state.log, { ...body, id: state.nextId }],
  }
}

/** One-line description of a tool call: prefer identifiable arguments instead of printing the whole JSON. */
export function summarizeArgs(args: Record<string, unknown>): string {
  for (const key of ['path', 'command', 'pattern', 'query']) {
    const value = args[key]
    if (typeof value === 'string' && value !== '') return clip(value, SUMMARY_MAX)
  }
  return clip(JSON.stringify(args), SUMMARY_MAX)
}

/** Full, unclipped arguments: a shell command as-is, anything else as indented JSON. */
export function describeArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args)
  if (keys.length === 1 && keys[0] === 'command' && typeof args.command === 'string') return args.command
  if (typeof args.command === 'string' && keys.every(key => key === 'command' || typeof args[key] !== 'object')) {
    return [args.command, ...keys.filter(key => key !== 'command').map(key => `${key}: ${String(args[key])}`)].join('\n')
  }
  return JSON.stringify(args, null, 2)
}

export function childTranscriptText(child: SubagentTranscript): string {
  const lines = child.transcript.log.map(block => {
    if (block.kind === 'banner') return block.lines.join('\n')
    if (block.kind === 'tool') return `[${block.name} · ${block.ok ? 'ok' : 'failed'}]\n${block.output ?? block.firstLine}`
    return `[${block.kind}] ${block.text}`
  })
  if (child.transcript.streaming) lines.push(`[assistant] ${child.transcript.streaming}`)
  for (const tool of child.transcript.running) lines.push(MSG.runningTool(tool.name, tool.summary))
  return lines.join('\n\n') || MSG.noLog
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
