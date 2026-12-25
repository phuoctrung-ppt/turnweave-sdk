import { Box, Text, useWindowSize } from 'ink'
import type { ReactNode } from 'react'
import type { CommandChoice } from './input-state.js'
import { outputPage } from './output-page.js'
import { TUI_COLORS } from './theme.js'
import type { SubagentTranscript } from './transcript.js'
import { PANEL_MESSAGES as MSG } from '@turnweave/coding'

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  const { columns } = useWindowSize()
  return <Box flexDirection="column" width="100%" minWidth={0} borderStyle={columns >= 8 ? 'single' : undefined} borderColor={TUI_COLORS.accent} paddingX={columns >= 16 ? 1 : 0}>
    <Text bold color={TUI_COLORS.accent} wrap="truncate-end">{title}</Text>
    {children}
  </Box>
}

type Choice = { id: string; label: string; detail?: string; group?: string }
function ChoiceList({ title, items, activeIndex, footer, size = 6 }: { title: string; items: Choice[]; activeIndex: number; footer: string; size?: number }) {
  const { rows } = useWindowSize()
  const limit = Math.max(1, Math.min(size, rows - 10))
  const active = Math.max(0, Math.min(items.length - 1, activeIndex))
  const start = Math.max(0, Math.min(active - limit + 1, items.length - limit))
  const visible = items.slice(start, start + limit)
  return <Panel title={title}>
    {items.length === 0 && <Text>{MSG.noResults}</Text>}
    {visible.map((item, offset) => <Box key={item.id} flexDirection="column">
      {item.group && (offset === 0 || visible[offset - 1].group !== item.group) && <Text dimColor wrap="truncate-end">{item.group}</Text>}
      <Text wrap="truncate-end" color={start + offset === active ? TUI_COLORS.accent : undefined} bold={start + offset === active}>
        {`${start + offset === active ? '> ' : '  '}${item.label}${item.detail ? ` · ${item.detail}` : ''}`}
      </Text>
    </Box>)}
    {items.length > limit && <Text dimColor wrap="truncate-end">{`${active + 1}/${items.length}`}</Text>}
    <Text dimColor wrap="truncate-end">{footer}</Text>
  </Panel>
}

export function CommandPalette({ items, activeIndex, query }: { items: CommandChoice[]; activeIndex: number; query: string }) {
  return <ChoiceList title={`Command palette · ${query}`} items={items.map(c => ({ id: `${c.kind}:${c.name}`, label: `${c.kind === 'agent' ? '@' : '/'}${c.name}`, detail: c.description, group: c.kind === 'builtin' ? 'Builtin' : c.kind === 'agent' ? 'Agent' : 'Workflow' }))} activeIndex={activeIndex} footer={MSG.paletteFooter} />
}

export interface ProviderChoice { id: string; type: string; endpoint: string; model: string; active: boolean }
export function ProviderPicker({ providers, activeIndex }: { providers: ProviderChoice[]; activeIndex: number }) {
  return <ChoiceList title={MSG.chooseProvider} items={providers.map(p => ({ id: p.id, label: `${p.id}${p.active ? ` ${MSG.current}` : ''}`, detail: `${p.model} · ${p.type}` }))} activeIndex={activeIndex} footer={MSG.applyFooter} />
}

export function ModelPicker({ models, activeIndex, current }: { models: string[]; activeIndex: number; current: string }) {
  return <ChoiceList title={MSG.chooseModel} items={models.map(model => ({ id: model, label: model, detail: model === current ? MSG.currentShort : undefined }))} activeIndex={activeIndex} footer={MSG.applyFooter} />
}

export interface SessionChoice { id: string; name?: string; tags: string[]; status: string; messages: number; mtime: number }
export function SessionPicker({ sessions, activeIndex }: { sessions: SessionChoice[]; activeIndex: number }) {
  return <ChoiceList title={MSG.chooseSession} items={sessions.map(s => ({ id: s.id, label: s.name ?? s.id.slice(0, 8), detail: `${s.messages} msg · ${s.status}${s.tags.length ? ` · ${s.tags.join(', ')}` : ''}` }))} activeIndex={activeIndex} footer={MSG.resumeFooter} />
}

export function SubagentPicker({ children, activeIndex }: { children: SubagentTranscript[]; activeIndex: number }) {
  return <ChoiceList title={MSG.subagentPicker} items={children.map(child => ({ id: child.id, label: `${child.type} ${child.id.slice(0, 8)}`, detail: `${child.status}${child.pid ? ` · PID ${child.pid}` : ''} · ${child.task}` }))} activeIndex={activeIndex} footer={MSG.subagentFooter} />
}

export function ToolOutputViewer({ output, query = '', page = 1, column = 0, pageSize = 20, expanded = true }: { output: string; query?: string; page?: number; column?: number; pageSize?: number; expanded?: boolean }) {
  const result = outputPage(output, query, page, pageSize)
  return <Box flexDirection="column" minWidth={0}>
    <Text dimColor wrap="truncate-end">{MSG.page(result.page, result.totalPages, column, result.totalLines, query || undefined)}</Text>
    {expanded ? result.lines.map((line, index) => <Text key={index} wrap="truncate-end">{Array.from(line).slice(column).join('') || ' '}</Text>) : <Text>{MSG.collapsed}</Text>}
    {expanded && result.totalLines === 0 && <Text>{MSG.noMatchingLines}</Text>}
  </Box>
}

export function HelpOverlay({ commands, page = 1, pageSize = 6, onboarding = false, doctor }: { commands: CommandChoice[]; page?: number; pageSize?: number; onboarding?: boolean; doctor?: string }) {
  const result = outputPage(commands.map(c => `/${c.name} · ${c.description}`).join('\n'), '', page, pageSize)
  return <Panel title={onboarding ? MSG.onboardingTitle : MSG.helpTitle}>
    {onboarding && <Text>{MSG.onboardingBody}</Text>}
    {doctor && <Text>{doctor}</Text>}
    <Text wrap="truncate-end">{MSG.helpInput}</Text>
    <Text wrap="truncate-end">{MSG.helpHistory}</Text>
    <Text wrap="truncate-end">{MSG.helpDraft}</Text>
    <Text wrap="truncate-end">{MSG.helpSubagents}</Text>
    <Text wrap="truncate-end">{MSG.helpControl}</Text>
    {result.lines.map(line => <Text key={line} wrap="truncate-end">{line}</Text>)}
    <Text dimColor wrap="truncate-end">{MSG.helpFooter(result.page, result.totalPages)}</Text>
  </Panel>
}
