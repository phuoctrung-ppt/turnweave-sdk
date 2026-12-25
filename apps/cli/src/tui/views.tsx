import { memo } from 'react'
import { Box, Text, useWindowSize } from 'ink'
import type { ModelUsage } from '@turnweave/gateway'
import type { SubagentSummary } from '@turnweave/coding'
import { parts, type LineState } from './line-editor.js'
import type { ApprovalRequestView } from '@turnweave/coding'
import type { CommandChoice } from './input-state.js'
import { MarkdownText } from './markdown.js'
import type { Block, RunningTool } from './transcript.js'
import { useActivityClock } from './activity-clock.js'
import { screenReaderEnabled } from './theme.js'
import { VIEW_MESSAGES as MSG } from '@turnweave/coding'
export { CommandPalette, ProviderPicker, ModelPicker, SessionPicker, ToolOutputViewer, HelpOverlay } from './panels.js'

export type { SubagentSummary } from '@turnweave/coding'
export type SubagentView = SubagentSummary
export type SubagentInfo = SubagentSummary

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
export const VISIBLE_SUGGESTIONS = 6
const STREAM_TAIL_LINES = 12
const VISIBLE_DIFF_LINES = 30

import { TUI_COLORS } from './theme.js'
export { TUI_COLORS } from './theme.js'

const TOOL_LABELS: Readonly<Record<string, string>> = {
  read_file: 'Read',
  write_file: 'Write',
  str_replace: 'Update',
  apply_patch: 'Update',
  delete_file: 'Delete',
  list_dir: 'List',
  glob_files: 'Glob',
  search_code: 'Search',
  run_command: 'Bash',
}

/** Finished block: drawn once through <Static> and never redrawn. */
export const BlockView = memo(function BlockView({ block, expanded = false }: { block: Block; expanded?: boolean }) {
  switch (block.kind) {
    case 'banner':
      return <Banner lines={block.lines} />
    case 'user':
      return (
        <Box marginTop={1}>
          <Text>
            <Text color={TUI_COLORS.accent} bold>› </Text>
            <Text bold>{block.text}</Text>
          </Text>
        </Box>
      )
    case 'assistant':
      return screenReaderEnabled() ? <Text color="white">{block.text}</Text> : <MarkdownText text={block.text} color="white" />
    case 'system':
      return <Text color={TUI_COLORS.muted}>{block.text}</Text>
    case 'error':
      return <Text color={TUI_COLORS.danger}>{`Error: ${block.text}`}</Text>
    case 'tool': {
      return (
        <Box flexDirection="column" paddingLeft={2}>
          <Text>
            <Text color={block.ok ? TUI_COLORS.muted : TUI_COLORS.danger}>{block.ok ? '·' : 'x'}</Text>
            <Text bold color="gray">{` ${toolLabel(block.name)}`}</Text>
            {block.summary !== '' && <Text color="gray">{`(${block.summary})`}</Text>}
            <Text color={block.ok ? TUI_COLORS.muted : TUI_COLORS.danger}>
              {block.ok ? ` · ${block.resultLines} lines` : ' · failed'}
            </Text>
            {block.output && <Text color="gray">{expanded ? MSG.outputHintOpen : MSG.outputHint}</Text>}
          </Text>
          {!expanded && !block.ok && block.firstLine !== '' && <Text color={TUI_COLORS.danger}>{`  └ ${block.firstLine}`}</Text>}
          {expanded && <ToolDetail name={block.name} input={block.input} output={block.output ?? block.firstLine} ok={block.ok} />}
        </Box>
      )
    }
  }
})

const DETAIL_INPUT_LINES = 6
const DETAIL_OUTPUT_LINES = 12

/** Expanded tool line: the full command or arguments, then the head of the output. */
function ToolDetail({ name, input, output, ok }: { name: string; input?: string; output: string; ok: boolean }) {
  const inputLines = (input ?? '').split('\n').filter(line => line !== '')
  if (name === 'run_command' && inputLines[0] !== undefined) inputLines[0] = `$ ${inputLines[0]}`
  const outputLines = output.split('\n')
  while (outputLines.length && outputLines.at(-1)?.trim() === '') outputLines.pop()
  const hidden = outputLines.length - DETAIL_OUTPUT_LINES
  return (
    <Box flexDirection="column" paddingLeft={2}>
      {inputLines.slice(0, DETAIL_INPUT_LINES).map((line, index) => <Text key={`i${index}`} wrap="truncate-end">{line}</Text>)}
      {inputLines.length > DETAIL_INPUT_LINES && <Text color="gray">{MSG.diffMore(inputLines.length - DETAIL_INPUT_LINES)}</Text>}
      {outputLines.slice(0, DETAIL_OUTPUT_LINES).map((line, index) => <Text key={`o${index}`} color={ok ? 'gray' : TUI_COLORS.danger} wrap="truncate-end">{line === '' ? ' ' : line}</Text>)}
      {hidden > 0 && <Text color="gray">{MSG.toolMoreLines(hidden)}</Text>}
    </Box>
  )
}

function Banner({ lines }: { lines: string[] }) {
  const { columns } = useWindowSize()
  return (
    <Box flexDirection="column" borderStyle={columns >= 8 ? "single" : undefined} borderColor={TUI_COLORS.muted} paddingX={columns >= 16 ? 1 : 0} marginBottom={1}>
      <Text bold color={TUI_COLORS.accent}>╱│╲  Keelson Harness</Text>
      {lines.filter(line => line.toLowerCase() !== 'keelson').map((line, index) => {
        if (line.startsWith(MSG.untrustedPrefix) || line.startsWith(MSG.untrustedHintPrefix)) return <Text key={index} color={TUI_COLORS.warning}>{line}</Text>
        return <Text key={index} color={TUI_COLORS.muted}>{line}</Text>
      })}
    </Box>
  )
}

/** Live area at the bottom of the screen: streaming text (tail only) and running tools. */
export function LiveArea({ streaming, running, subagents, phase }: { phase?: import('@turnweave/coding').LoopStateName; streaming: string; running: RunningTool[]; subagents?: SubagentSummary[] }) {
  const runningSubagents = (subagents ?? []).filter(h => h.status === 'running' || h.status === 'queued')
  if (streaming === '' && running.length === 0 && runningSubagents.length === 0) return phase ? <Text dimColor>{MSG.phases[phase]}…</Text> : <ThinkingLine />
  return (
    <Box flexDirection="column">
      {streaming !== '' && <Text>{tailLines(streaming, STREAM_TAIL_LINES)}</Text>}
      {running.map(tool => <RunningLine key={tool.id} tool={tool} />)}
      {runningSubagents.map(h => {
        const parsed = h.startedAtMs ?? (h.startedAt ? Date.parse(h.startedAt) : NaN)
        return (
          <RunningLine
            key={h.id}
            tool={{
              id: h.id,
              name: `subagent:${h.type}`,
              summary: `${h.pid ? `PID ${h.pid} · ` : ''}${h.task}`,
              startedAt: Number.isFinite(parsed) ? parsed : 0,
            }}
          />
        )
      })}
    </Box>
  )
}

/** Panel showing running/finished subagents while no chat turn is active. */
export function SubagentPanel({ subagents }: { subagents: SubagentSummary[] }) {
  const now = useActivityClock()
  const tick = Math.floor(now / 90)
  const visible = subagents.filter(h =>
    h.status === 'running' || h.status === 'queued' || h.status === 'completed' || h.status === 'failed' || h.status === 'cancelled',
  )
  if (visible.length === 0) return null
  return (
    <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={TUI_COLORS.info} paddingX={1}>
      <Text bold color={TUI_COLORS.info}>Subagents</Text>
      {visible.map(h => (
        <Text key={h.id}>
          <Text color={h.status === 'running' ? TUI_COLORS.info : h.status === 'completed' ? TUI_COLORS.success : TUI_COLORS.muted}>
            {h.status === 'running' ? SPINNER_FRAMES[tick % SPINNER_FRAMES.length] : h.status === 'completed' ? '✓' : '·'}
          </Text>
          {` ${h.type} ${h.id.slice(0, 8)} · ${h.status}${h.pid ? ` · PID ${h.pid}` : ''} · ${h.task}`}
        </Text>
      ))}
      <Text dimColor>{MSG.subagentCancelFooter}</Text>
    </Box>
  )
}

function ThinkingLine() {
  const now = useActivityClock()
  const tick = Math.floor(now / 90)
  return (
    <Text color={TUI_COLORS.accent}>
      {`${SPINNER_FRAMES[tick % SPINNER_FRAMES.length]} Thinking`}
      <Text dimColor>{MSG.subagentCancelShort}</Text>
    </Text>
  )
}

function RunningLine({ tool }: { tool: RunningTool }) {
  const now = useActivityClock()
  const tick = Math.floor(now / 90)
  const seconds = tool.startedAt > 0 ? ((now - tool.startedAt) / 1000).toFixed(1) : ''
  return (
    <Box paddingLeft={2}>
      <Text>
        <Text color={TUI_COLORS.accent}>{`${SPINNER_FRAMES[tick % SPINNER_FRAMES.length]} `}</Text>
        <Text bold>{toolLabel(tool.name)}</Text>
        {tool.summary !== '' && <Text color="gray">{`  ${tool.summary}`}</Text>}
        {seconds !== '' && <Text dimColor>{`  · ${seconds}s`}</Text>}
      </Text>
    </Box>
  )
}

export function ApprovalPanel({ request }: { request: ApprovalRequestView }) {
  const diff = request.diff ?? []
  const added = diff.filter(line => line.startsWith('+') && !line.startsWith('+++')).length
  const removed = diff.filter(line => line.startsWith('-') && !line.startsWith('---')).length
  return (
    <Box flexDirection="column" borderStyle="single" borderColor={TUI_COLORS.warning} paddingX={1} marginTop={1}>
      <Text>
        <Text bold color={TUI_COLORS.warning}>{`Approval required · ${toolLabel(request.toolName)}`}</Text>
        {diff.length > 0 && <Text dimColor>{`   +${added} −${removed}`}</Text>}
      </Text>
      <Text>{request.summary}</Text>
      {diff.slice(0, VISIBLE_DIFF_LINES).map((line, index) => (
        <Text key={index} color={diffLineColor(line)}>{line}</Text>
      ))}
      {diff.length > VISIBLE_DIFF_LINES && <Text dimColor>{MSG.diffMore(diff.length - VISIBLE_DIFF_LINES)}</Text>}
      <Text dimColor>{request.alwaysLabel ? MSG.approvalFooterAlways(request.alwaysLabel) : MSG.approvalFooter}</Text>
    </Box>
  )
}

export function CommandMenu({
  items,
  activeIndex,
  start = 0,
}: {
  items: CommandChoice[]
  activeIndex: number
  start?: number
}) {
  return <Box flexDirection="column" minWidth={0}>
    {items.map((choice, index) => <Box key={`${choice.kind}:${choice.name}`} flexDirection="column" minWidth={0}>
      {(index === 0 || items[index - 1].kind !== choice.kind) && <Text dimColor wrap="truncate-end">{choice.kind === 'builtin' ? 'Builtin' : choice.kind === 'agent' ? 'Agent' : 'Workflow'}</Text>}
      <Text wrap="truncate-end" color={index + start === activeIndex ? TUI_COLORS.accent : TUI_COLORS.muted} bold={index + start === activeIndex}>
        {`${index + start === activeIndex ? '> ' : '  '}${choice.kind === 'agent' ? '@' : '/'}${choice.name} · ${choice.description}`}
      </Text>
    </Box>)}
    <Text dimColor wrap="truncate-end">{MSG.choiceFooter}</Text>
  </Box>
}

export function InputLine({ state }: { state: LineState }) {
  const { before, at, after } = parts(state)
  // When the cursor sits on a newline, render the cursor as an inverse cell before '\n'
  // so the line break is not lost when rendering multiple lines.
  if (at === '\n') {
    return (
      <Text>
        <Text color={TUI_COLORS.accent} bold>› </Text>
        <Text>{before}</Text>
        <Text inverse={!screenReaderEnabled()}>{' '}</Text>
        <Text>{'\n' + after}</Text>
      </Text>
    )
  }
  return (
    <Text>
      <Text color={TUI_COLORS.accent} bold>› </Text>
      <Text>{before}</Text>
      <Text inverse={!screenReaderEnabled()}>{at}</Text>
      <Text>{after}</Text>
    </Text>
  )
}

export function StatusBar({ model, mode, workflow, usage, sessionId, mcpCount = 0, subagentCount = 0, columns }: {
  model: string; mode: string; workflow: string; usage: ModelUsage & { costUsd?: number | 'unknown' }; sessionId: string; mcpCount?: number; subagentCount?: number; columns?: number
}) {
  const window = useWindowSize()
  const width = Math.max(1, columns ?? window.columns)
  const left = `${mode} · ${model}${width >= 80 ? workflow : ''}${width >= 100 && mcpCount ? ` · mcp:${mcpCount}` : ''}${width >= 100 && subagentCount ? ` · agents:${subagentCount}` : ''}`
  const right = `${usage.inputTokens ?? '?'} in / ${usage.outputTokens ?? '?'} out${width >= 100 && typeof usage.costUsd === 'number' ? ` · $${usage.costUsd.toFixed(4)}` : ''}${width >= 100 ? ` · ${sessionId.slice(0, 8)}` : ''}${width >= 80 ? ' · /help' : ''}`
  const rightWidth = width < 60 ? width : Math.min(right.length, Math.floor(width / 2))
  const leftWidth = width < 60 ? width : width - rightWidth - 1
  return <Box flexDirection={width < 60 ? 'column' : 'row'} width={width} minWidth={0}>
    <Box width={leftWidth} minWidth={0} marginRight={width < 60 ? 0 : 1}><Text color={TUI_COLORS.muted} wrap="truncate-end">{left}</Text></Box>
    <Box width={rightWidth} minWidth={0}><Text color={TUI_COLORS.muted} wrap="truncate-end">{right}</Text></Box>
  </Box>
}

function tailLines(text: string, max: number): string {
  const lines = text.split('\n')
  return lines.length > max ? MSG.previousLines(lines.length - max, lines.slice(-max).join('\n')) : text
}

export function diffLineColor(line: string): string | undefined {
  if (line.startsWith('+++') || line.startsWith('---')) return undefined
  if (line.startsWith('+')) return TUI_COLORS.success
  if (line.startsWith('-')) return TUI_COLORS.danger
  if (line.startsWith('@@')) return TUI_COLORS.info
  return undefined
}

function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name
}
