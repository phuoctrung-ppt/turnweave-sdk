import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { Box, Static, Text, measureElement, render, useApp, useBoxMetrics, useInput, usePaste, useWindowSize, type DOMElement, type Key } from 'ink'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentResult } from '@turnweave/coding'
import type { AgentEvent } from '@turnweave/coding'
import { registerBuiltinCommands, type CommandHost, type ToolOutput } from '@turnweave/coding'
import { commandFeedback } from '@turnweave/coding'
import { CommandRegistry } from '@turnweave/coding'
import { settings } from '@turnweave/coding'
import { RunController, type ApprovalRequestView } from '@turnweave/coding'
import { createCodingSession, type Session } from '@turnweave/coding'
import { agentSuggestions, commandSuggestions, paletteSuggestions, InputHistory, type CommandChoice } from './input-state.js'
import { appendInputHistory, loadInputHistory } from './input-history-store.js'
import { initialTranscript, reduceTranscript, childTranscriptText } from './transcript.js'
import { backspace, deleteForward, insert, lineEnd, lineStart, moveLeft, moveRight, moveUp, moveDown, startAt, type LineState } from './line-editor.js'
import { ApprovalPanel, BlockView, CommandMenu, CommandPalette, InputLine, ProviderPicker, ModelPicker, SessionPicker, HelpOverlay, ToolOutputViewer, LiveArea, StatusBar, SubagentPanel, TUI_COLORS } from './views.js'
import { Panel, SubagentPicker, type SessionChoice } from './panels.js'
import { ActivityClock, useActivityClock } from './activity-clock.js'
import { screenReaderEnabled } from './theme.js'
import { GitPanel, readGitSummary, type GitSummary } from './git-panel.js'
import { outputPage, outputEndColumn } from './output-page.js'
import { moveColumn, movePage, wrapIndex } from './interaction-state.js'
import { describeFailure, retryDelayMs, type FailureView } from './recovery.js'
import { APP_MESSAGES as MSG } from '@turnweave/coding'
import { MOUSE_OFF, MOUSE_ON, createMouseStdin, type MouseEvent, type MouseSource } from './mouse.js'
import { TranscriptViewport } from './transcript-view.js'

type PushKind = 'user' | 'system' | 'error'
type Overlay =
  | { kind: 'palette'; query: LineState; index: number }
  | { kind: 'provider'; index: number }
  | { kind: 'model'; models: string[]; index: number }
  | { kind: 'sessions'; sessions: SessionChoice[]; index: number }
  | { kind: 'children'; index: number }
  | { kind: 'child'; id: string; page: number; column: number; follow: boolean }
  | { kind: 'output'; output: ToolOutput; page: number; column: number; expanded: boolean; query: LineState; searching: boolean }
  | { kind: 'help'; page: number; onboarding?: boolean; doctor?: string }
  | { kind: 'loading'; title: string; locked: boolean }

const commands = new CommandRegistry<CommandHost>()
registerBuiltinCommands(commands)

const WHEEL_STEP = 3

export async function startCLI(): Promise<void> {
  // Fullscreen owns the mouse so tool lines can be clicked; the app scrolls history itself.
  const fullscreen = settings.ui.fullscreen && !screenReaderEnabled() && process.stdout.isTTY === true && process.stdin.isTTY === true
  const options = { exitOnCtrlC: false, isScreenReaderEnabled: screenReaderEnabled(), incrementalRendering: true }
  if (!fullscreen) { await render(<App />, options).waitUntilExit(); return }
  const mouse = createMouseStdin(process.stdin)
  const instance = render(<App fullscreen mouse={mouse} />, { ...options, stdin: mouse.stdin, alternateScreen: true })
  const mouseOff = () => { process.stdout.write(MOUSE_OFF) }
  process.stdout.write(MOUSE_ON)
  process.once('exit', mouseOff)
  try { await instance.waitUntilExit() } finally { process.off('exit', mouseOff); mouseOff(); mouse.close() }
}

export function App({ createSession, fullscreen = false, mouse }: { createSession?: (onEvent: (event: AgentEvent) => void) => Session; fullscreen?: boolean; mouse?: MouseSource } = {}) {
  const { exit } = useApp()
  const { columns, rows } = useWindowSize()
  const [transcript, dispatch] = useReducer(reduceTranscript, initialTranscript)
  const currentTranscript = useRef(transcript)
  currentTranscript.current = transcript
  const [line, setLine] = useState(startAt(''))
  const [running, setRunning] = useState(false)
  const [approval, setApproval] = useState<ApprovalRequestView>()
  const [revision, refresh] = useReducer((value: number) => value + 1, 0)
  const [runner] = useState(() => new RunController())
  const [history] = useState(() => new InputHistory())
  const [menuIndex, setMenuIndex] = useState(0)
  const [dismissedCompletion, setDismissedCompletion] = useState<string>()
  const [overlay, setOverlayState] = useState<Overlay>()
  const [gitVisible, setGitVisible] = useState(false)
  const [git, setGit] = useState<GitSummary>()
  const [failure, setFailure] = useState<FailureView>()
  const [retryAt, setRetryAt] = useState<number>()
  const retryAttempt = useRef(0)
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<number>>(() => new Set())
  const [scroll, setScroll] = useState({ follow: true, top: 0 })
  const viewportRef = useRef<DOMElement>(null)
  const contentRef = useRef<DOMElement>(null)
  const blockRefs = useRef(new Map<number, DOMElement>())
  const viewportMetrics = useBoxMetrics(viewportRef)
  const contentMetrics = useBoxMetrics(contentRef)
  const maxTop = Math.max(0, contentMetrics.height - viewportMetrics.clientHeight)
  const scrollTop = scroll.follow ? maxTop : Math.min(scroll.top, maxTop)
  const overlayRequest = useRef(0)
  const finishing = useRef(false)
  const setOverlay = setOverlayState
  const push = (kind: PushKind, text: string) => dispatch({ type: 'push', kind, text })
  const [session] = useState(() => {
    const onEvent = (event: AgentEvent) => {
      if (event.type === 'usage') refresh()
      else dispatch({ type: 'event', event, at: Date.now() })
    }
    return createSession ? createSession(onEvent) : createCodingSession(onEvent)
  })
  const choices = useMemo(() => commandChoices(session), [session, revision])
  const agentChoices = useMemo(() => agentCommandChoices(session), [session, revision])
  const subagents = session.listSubagents()
  const activeSubagents = subagents.some(h => h.status === 'running' || h.status === 'queued')
  const typingAgent = line.value.startsWith('@')
  // @agent dispatch is allowed while main is running, so its completion stays available.
  const suggestions = running && !typingAgent ? [] : overlay?.kind === 'palette'
    ? paletteSuggestions(overlay.query.value, choices)
    : overlay || dismissedCompletion === line.value ? []
      : typingAgent ? agentSuggestions(line.value, agentChoices)
        : commandSuggestions(line.value, choices)
  const activeIndex = Math.max(0, Math.min(overlay?.kind === 'palette' ? overlay.index : menuIndex, suggestions.length - 1))
  const pageSize = Math.max(1, Math.min(20, rows - 14))
  const childPageSize = Math.max(1, Math.min(20, rows - 16))
  const helpSize = Math.max(1, Math.min(8, rows - 14))

  useEffect(() => {
    session.approvals.onChange(setApproval)
    const unsubscribe = session.onBackgroundRun((active, error) => {
      setRunning(active)
      if (!active) {
        dispatch({ type: 'flush' }); refresh()
        if (error) { const detail = describeFailure(error); setFailure(detail); push('error', `[${detail.code}] ${detail.message}`) }
      }
    })
    dispatch({ type: 'banner', lines: headerLines(session) })
    session.start().catch(error => push('error', MSG.journalWriteFailed(String(error))))
    if (session.needsOnboarding) setOverlay({ kind: 'help', page: 1, onboarding: true })
    return () => { unsubscribe(); session.approvals.onChange(() => undefined) }
  }, [session])

  useEffect(() => {
    if (!settings.ui.persistHistory) return
    let cancelled = false
    // Merge instead of replacing: the user may already be browsing with ↑/↓ when the read finishes.
    void loadInputHistory().then(items => { if (!cancelled) history.mergeLoaded(items) }).catch(() => undefined)
    return () => { cancelled = true }
  }, [history])

  useEffect(() => {
    if (!gitVisible || running) return
    let alive = true
    void readGitSummary(settings.project.dir).then(summary => { if (alive) setGit(summary) })
    return () => { alive = false }
  }, [gitVisible, running, revision])

  const closeOverlay = () => { overlayRequest.current++; setOverlay(undefined) }
  const scrollBy = (delta: number) => {
    const top = Math.max(0, Math.min(maxTop, scrollTop + delta))
    setScroll({ follow: top >= maxTop, top })
  }
  const toolAt = (row: number): number | undefined => {
    const viewport = viewportRef.current && measureElement(viewportRef.current)
    if (!viewport || row < viewport.y || row >= viewport.y + viewport.height) return undefined
    // Layout positions ignore contentOffsetY, so subtract the scroll offset to get screen rows.
    for (const [id, node] of blockRefs.current) {
      const box = measureElement(node), y = box.y - scrollTop
      if (row >= y && row < y + box.height) return id
    }
    return undefined
  }
  const handleMouse = (event: MouseEvent) => {
    if (!fullscreen || approval) return
    if (event.kind === 'wheel') {
      const step = event.direction === 'up' ? -1 : 1
      if (overlay?.kind === 'output') setOverlay({ ...overlay, page: Math.max(1, overlay.page + step) })
      else if (overlay?.kind === 'child') setOverlay({ ...overlay, follow: false, page: Math.max(1, overlay.page + step) })
      else if (!overlay || overlay.kind === 'loading') scrollBy(step * WHEEL_STEP)
      return
    }
    if (event.kind !== 'press' || event.button !== 'left' || (overlay && overlay.kind !== 'loading')) return
    const id = toolAt(event.y)
    if (id === undefined) return
    setExpandedTools(current => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next })
  }
  useEffect(() => {
    if (overlay?.kind === 'child' && !transcript.children[overlay.id]) closeOverlay()
  }, [overlay, transcript.children])
  const changeInput = (value: string) => { setLine(startAt(value)); setMenuIndex(0); setDismissedCompletion(undefined) }
  const finish = async () => {
    if (finishing.current) return
    finishing.current = true
    await session.close().catch(() => undefined)
    exit()
  }
  const loadOverlay = async (title: string, load: () => Promise<Overlay | undefined>, locked = false) => {
    const request = ++overlayRequest.current
    setOverlay({ kind: 'loading', title, locked })
    try { const value = await load(); if (request === overlayRequest.current) setOverlay(value) }
    catch (error) { if (request === overlayRequest.current) { setOverlay(undefined); push('error', describeFailure(error).message) } }
  }
  const runTurn = async (label: string | undefined, run: (signal: AbortSignal) => Promise<AgentResult>, retry = false) => {
    if (runner.isRunning()) return
    if (label !== undefined) push('user', label)
    if (!retry) retryAttempt.current = 0
    setFailure(undefined)
    closeOverlay()
    setRunning(true)
    const signal = runner.start()
    try {
      const result = await run(signal)
      if (result.stopReason === 'aborted') push('system', MSG.turnCancelled)
      else if (!result.content.trim() && (!result.stopReason || result.stopReason === 'completed')) push('system', MSG.emptyModelReply)
      retryAttempt.current = 0
    } catch (error) {
      if (signal.aborted) push('system', MSG.turnCancelled)
      else { const detail = describeFailure(error); setFailure(detail); push('error', `[${detail.code}] ${detail.message}`) }
    } finally {
      setRetryAt(undefined)
      dispatch({ type: 'flush' })
      runner.finish()
      setRunning(false)
      refresh()
    }
  }
  const submit = async (raw: string) => {
    const text = raw.trim()
    if (!text) return
    try {
      if (text.startsWith('@')) {
        const agent = session.dispatchAgent(text)
        if (agent.kind === 'error') { push('error', agent.message); return }
        if (agent.kind === 'agent') { session.startAgent(agent); refresh(); return }
      }
      if (runner.isRunning() || session.isRunning()) return
      // A file dropped into the terminal arrives as its absolute path, which looks like a command.
      if (text.startsWith('/') && session.startsWithImage(text)) { await runTurn(raw, signal => session.chat(raw, signal)); return }
      if (text === '/help' || text === '?') { setOverlay({ kind: 'help', page: 1 }); return }
      if (text === '/git') { setGitVisible(true); refresh(); return }
      if (text === '/provider') { setOverlay({ kind: 'provider', index: Math.max(0, session.providers().findIndex(p => p.active)) }); return }
      if (text === '/model') {
        await loadOverlay(MSG.loadingModels, async () => { const models = await session.models(); return { kind: 'model', models, index: Math.max(0, models.indexOf(session.model)) } })
        return
      }
      if (['/resume', '/sessions', '/session'].includes(text)) {
        await loadOverlay(MSG.loadingSessions, async () => ({ kind: 'sessions', sessions: await session.listSessionInfos(), index: 0 }))
        return
      }
      if (/^\/output(?:\s|$)/.test(text)) {
        const all = session.toolOutputs(), token = text.slice('/output'.length).trim()
        const exact = all.find(o => o.id === token)
        const matches = all.filter(o => o.id.startsWith(token))
        if (token && !exact && matches.length > 1) { push('error', MSG.ambiguousOutputId); return }
        const output = !token ? all.at(-1) : exact ?? matches[0] ?? all.filter(o => o.name === token).at(-1)
        if (!output) { push('system', token ? MSG.outputNotFound(token) : MSG.noToolOutput); return }
        setOverlay({ kind: 'output', output, page: 1, column: 0, expanded: true, query: startAt(''), searching: false })
        return
      }
      if (text === '/doctor') {
        await loadOverlay(MSG.checkingConnection, async () => ({ kind: 'help', page: 1, doctor: (await session.doctor()).map(c => `[${c.status}] ${c.name}: ${c.detail}`).join('\n') }))
        return
      }
      if (/^\/subagents(?:\s|$)/.test(text)) {
        const token = text.slice('/subagents'.length).trim()
        const children = Object.values(currentTranscript.current.children)
        if (!token) { setOverlay({ kind: 'children', index: 0 }); return }
        const exact = children.find(child => child.id === token)
        const matches = children.filter(child => child.id.startsWith(token))
        const child = exact ?? (matches.length === 1 ? matches[0] : undefined)
        if (!child) { push('error', matches.length > 1 ? MSG.ambiguousSubagentId : MSG.subagentNotFound(token)); return }
        setOverlay({ kind: 'child', id: child.id, page: 1, column: 0, follow: true }); return
      }
      const commandName = /^\/(\S+)/.exec(text)?.[1]
      if (commandName && commands.has(commandName)) {
        if (commandName === 'resume' || commandName === 'reset') {
          await loadOverlay(MSG.updatingSession, async () => {
            const result = await commands.dispatch(text, session)
            const feedback = commandFeedback(result)
            if (feedback) push(feedback.kind, feedback.text)
            if (result?.kind === 'text') dispatch({ type: 'clear-children' })
            setFailure(undefined); retryAttempt.current = 0; refresh()
            return undefined
          }, true)
          return
        }
        const result = await commands.dispatch(text, session)
        if (result?.kind === 'exit') { await finish(); return }
        const feedback = commandFeedback(result)
        if (feedback) push(feedback.kind, feedback.text)
        if (['reset', 'resume', 'model', 'provider'].includes(commandName)) { setFailure(undefined); retryAttempt.current = 0 }
        refresh(); return
      }
      if (text.startsWith('/')) {
        const workflow = session.dispatchWorkflow(text)
        if (workflow.kind === 'error') { push('error', workflow.message); return }
        if (workflow.kind === 'workflow') { await runTurn(text, signal => session.runWorkflow(workflow.invocation, signal)); return }
        const result = await commands.dispatch(text, session)
        if (result?.kind === 'error') push('error', result.text)
        return
      }
      await runTurn(raw, signal => session.chat(raw, signal))
    } catch (error) { push('error', describeFailure(error).message) }
  }

  usePaste(text => {
    if (approval) return
    if (overlay?.kind === 'palette') setOverlay({ ...overlay, query: insert(overlay.query, text), index: 0 })
    else if (overlay?.kind === 'output' && overlay.searching) setOverlay({ ...overlay, query: insert(overlay.query, text), page: 1 })
    else if (!overlay) { history.reset(); setLine(state => insert(state, text)); setMenuIndex(0); setDismissedCompletion(undefined) }
  }, { isActive: !approval })

  const mouseHandler = useRef(handleMouse)
  mouseHandler.current = handleMouse
  useEffect(() => mouse?.subscribe(event => mouseHandler.current(event)), [mouse])

  useInput((char, key) => {
    if (key.eventType === 'release') return
    if (key.ctrl && char === 'c') {
      if (approval) {
        session.approvals.cancel()
        if (runner.isRunning()) runner.abort()
        return
      }
      if (overlay?.kind === 'child') {
        session.cancelSubagent(overlay.id); refresh(); return
      }
      if (session.abortBackgroundRun()) return
      if (runner.isRunning() || approval) { if (session.approvals.current()) session.approvals.cancel(); runner.abort() }
      else if (activeSubagents) {
        for (const child of subagents) session.cancelSubagent(child.id)
        push('system', MSG.subagentCancelled)
        refresh()
      }
      else void finish()
      return
    }
    if (key.escape && (overlay?.kind === 'child' || overlay?.kind === 'children')) { closeOverlay(); return }
    if (approval) {
      if (char.toLowerCase() === 'y') session.approvals.answer(true)
      else if (char.toLowerCase() === 'a' && approval.alwaysKey) session.approvals.answer(true, true)
      else if (char.toLowerCase() === 'n' || key.escape) session.approvals.answer(false)
      return
    }
    if (key.ctrl && char === 'b') { setOverlay({ kind: 'children', index: 0 }); return }
    if (running && key.escape && !overlay) { if (!session.abortBackgroundRun()) runner.abort(); return }
    if (key.ctrl && char === 'p') {
      if (running) return
      if (!overlay) setOverlay({ kind: 'palette', query: startAt(''), index: 0 })
      else if (overlay.kind === 'palette') closeOverlay()
      return
    }
    if (overlay) {
      if (key.escape) {
        if (overlay.kind === 'loading' && overlay.locked) return
        if (overlay.kind === 'output' && overlay.searching) setOverlay({ ...overlay, searching: false })
        else closeOverlay()
        return
      }
      if (overlay.kind === 'loading') return
      if (overlay.kind === 'children') {
        const children = Object.values(transcript.children)
        if (key.upArrow || key.downArrow) setOverlay({ ...overlay, index: wrapIndex(overlay.index, key.upArrow ? -1 : 1, children.length) })
        if (key.return && children[overlay.index]) setOverlay({ kind: 'child', id: children[overlay.index].id, page: 1, column: 0, follow: true })
        return
      }
      if (overlay.kind === 'child') {
        const child = transcript.children[overlay.id]
        if (!child) return
        const current = outputPage(childTranscriptText(child), '', overlay.follow ? Number.MAX_SAFE_INTEGER : overlay.page, childPageSize)
        if (char === 'f') { setOverlay({ ...overlay, follow: true }); return }
        if (key.pageDown || key.downArrow) setOverlay({ ...overlay, page: movePage(current.page, current.totalPages, 1), follow: current.page + 1 >= current.totalPages })
        if (key.pageUp || key.upArrow) setOverlay({ ...overlay, page: movePage(current.page, current.totalPages, -1), follow: false })
        const width = Math.max(1, columns - (columns >= 16 ? 4 : columns >= 8 ? 2 : 0))
        const last = Math.max(0, ...current.lines.map(line => Array.from(line).length - 1))
        if (key.leftArrow || key.rightArrow || key.home || key.end) setOverlay({ ...overlay, column: key.home ? 0 : key.end ? outputEndColumn(current.lines, width) : moveColumn(overlay.column, last, key.leftArrow ? -1 : 1) })
        return
      }
      if (overlay.kind === 'palette') {
        if (key.upArrow || key.downArrow) { setOverlay({ ...overlay, index: wrapIndex(activeIndex, key.upArrow ? -1 : 1, suggestions.length) }); return }
        if (key.return || key.tab) { if (suggestions[activeIndex]) { changeInput(`/${suggestions[activeIndex].name} `); closeOverlay() } return }
        const query = editLine(overlay.query, char, key)
        if (query) setOverlay({ ...overlay, query, index: 0 })
        return
      }
      if (overlay.kind === 'provider' || overlay.kind === 'model' || overlay.kind === 'sessions') {
        const count = overlay.kind === 'provider' ? session.providers().length : overlay.kind === 'model' ? overlay.models.length : overlay.sessions.length
        if (key.upArrow || key.downArrow) { setOverlay({ ...overlay, index: wrapIndex(overlay.index, key.upArrow ? -1 : 1, count) }); return }
        if (key.return && count > 0) {
          const chosen = overlay
          if (chosen.kind === 'sessions') {
            void loadOverlay(MSG.loadingSessions, async () => {
              push('system', await session.resume(chosen.sessions[chosen.index].id))
              dispatch({ type: 'clear-children' })
              setFailure(undefined); refresh()
              return undefined
            }, true)
            return
          }
          closeOverlay()
          void (async () => {
            try {
              if (chosen.kind === 'provider') session.setProvider(session.providers()[chosen.index].id)
              else if (chosen.kind === 'model') session.setModel(chosen.models[chosen.index])
              setFailure(undefined); refresh()
            } catch (error) { push('error', describeFailure(error).message) }
          })()
        }
        return
      }
      if (overlay.kind === 'help') {
        const pages = Math.max(1, Math.ceil(choices.length / helpSize))
        if (key.pageDown || key.downArrow) setOverlay({ ...overlay, page: Math.min(pages, overlay.page + 1) })
        if (key.pageUp || key.upArrow) setOverlay({ ...overlay, page: Math.max(1, overlay.page - 1) })
        return
      }
      if (overlay.kind === 'output') {
        if (overlay.searching) {
          if (key.return) setOverlay({ ...overlay, searching: false })
          else { const query = editLine(overlay.query, char, key); if (query) setOverlay({ ...overlay, query, page: 1, column: 0 }) }
          return
        }
        if (char === '/') { setOverlay({ ...overlay, searching: true }); return }
        if (key.return || char === ' ') { setOverlay({ ...overlay, expanded: !overlay.expanded }); return }
        if (char === '[' || char === ']') {
          const outputs = session.toolOutputs(), index = outputs.findIndex(o => o.id === overlay.output.id)
          const output = outputs[wrapIndex(index, char === '[' ? -1 : 1, outputs.length)]
          if (output) setOverlay({ ...overlay, output, page: 1, column: 0, query: startAt('') })
          return
        }
        const current = outputPage(overlay.output.output, overlay.query.value, overlay.page, pageSize)
        const contentWidth = Math.max(1, columns - (gitVisible && columns >= 100 ? 33 : 0) - (columns >= 16 ? 4 : columns >= 8 ? 2 : 0))
        const lastColumn = Math.max(0, ...current.lines.map(line => Array.from(line).length - 1))
        if (key.leftArrow || key.rightArrow || key.home || key.end) {
          const column = key.home ? 0 : key.end ? outputEndColumn(current.lines, contentWidth) : moveColumn(overlay.column, lastColumn, key.leftArrow ? -1 : 1)
          setOverlay({ ...overlay, column }); return
        }
        if (key.pageDown || key.downArrow) setOverlay({ ...overlay, page: movePage(current.page, current.totalPages, 1) })
        if (key.pageUp || key.upArrow) setOverlay({ ...overlay, page: movePage(current.page, current.totalPages, -1) })
        return
      }
    }
    if (fullscreen && (key.pageUp || key.pageDown)) { scrollBy((key.pageUp ? -1 : 1) * Math.max(1, viewportMetrics.clientHeight - 1)); return }
    if (key.ctrl && char === 'g') { setGitVisible(value => !value); return }
    if (key.ctrl && char === 'r') {
      if (running) return
      if (!failure?.retryable || !session.canRetry) return
      const wait = retryDelayMs(retryAttempt.current++)
      setRetryAt(Date.now() + wait)
      void runTurn(undefined, async signal => { await delay(wait, undefined, { signal }); setRetryAt(undefined); return session.retry(signal) }, true)
      return
    }
    if (char === '+' && !line.value) {
      const output = session.toolOutputs().at(-1)
      if (output) setOverlay({ kind: 'output', output, page: 1, column: 0, expanded: true, query: startAt(''), searching: false })
      return
    }
    if (char === '?' && !line.value && !running) { setOverlay({ kind: 'help', page: 1 }); return }
    if (key.escape) {
      if (failure) setFailure(undefined)
      if (suggestions.length) setDismissedCompletion(line.value)
      else changeInput('')
      return
    }
    if (key.upArrow || key.downArrow) {
      if (suggestions.length) { setMenuIndex(wrapIndex(activeIndex, key.upArrow ? -1 : 1, suggestions.length)); return }
      if (line.value.includes('\n')) { setLine(key.upArrow ? moveUp(line) : moveDown(line)); return }
      const recalled = key.upArrow ? history.previous(line.value) : history.next()
      if (recalled !== undefined) changeInput(recalled)
      return
    }
    if (key.tab && suggestions[activeIndex]) { changeInput(completionText(suggestions[activeIndex])); return }
    if (key.return && !key.ctrl) {
      const completion = suggestions[activeIndex] && completionText(suggestions[activeIndex])
      // An agent needs a task, so completing an exact agent name still adds the space.
      const completeOnEnter = completion !== undefined && (suggestions[activeIndex].kind === 'agent' || line.value !== completion.trimEnd())
      if (completeOnEnter) { changeInput(completion); return }
      const value = line.value
      if (!value.trim()) return
      if ((running || session.isRunning()) && !value.trimStart().startsWith('@')) return
      setScroll({ follow: true, top: 0 })
      history.record(value); changeInput(''); if (settings.ui.persistHistory) void appendInputHistory(value).catch(() => undefined); void submit(value); return
    }
    const edited = editLine(line, char, key)
    if (edited) { history.reset(); setLine(edited); setMenuIndex(0); setDismissedCompletion(undefined) }
  })

  const wideGit = gitVisible && columns >= 100
  const attached = overlay?.kind === 'child' || overlay?.kind === 'children'
  const mainWidth = Math.max(1, columns - (wideGit && !attached ? 33 : 0))
  const visibleLog = useRef(transcript.log)
  if (!attached) visibleLog.current = transcript.log
  const selectedChild = overlay?.kind === 'child' ? transcript.children[overlay.id] : undefined
  const selectedHandle = selectedChild ? session.getSubagent(selectedChild.id) : undefined
  return <ActivityClock active={running || activeSubagents}>
    <Box flexDirection="column" width={Math.max(1, columns)} height={attached || fullscreen ? Math.max(1, rows) : undefined}>
      {!fullscreen && <Static items={visibleLog.current}>{block => <BlockView key={block.id} block={block} />}</Static>}
      <Box flexDirection={wideGit ? 'row' : 'column'} minWidth={0} flexGrow={attached || fullscreen ? 1 : 0} minHeight={0}>
        <Box flexDirection="column" width={mainWidth} minWidth={0} flexGrow={fullscreen ? 1 : 0} minHeight={0}>
          {fullscreen && !attached && <TranscriptViewport blocks={transcript.log} expanded={expandedTools} top={scrollTop} viewportRef={viewportRef} contentRef={contentRef} blockRefs={blockRefs.current} />}
          {fullscreen && !attached && !scroll.follow && scrollTop < maxTop && <Text dimColor wrap="truncate-end">{MSG.viewingHistory}</Text>}
          {running && !approval && !attached && (screenReaderEnabled() ? <Text>{retryAt ? MSG.waitingRetry : MSG.processingRequest}</Text> : retryAt ? <RetryNotice at={retryAt} /> : <LiveArea phase={transcript.phase} streaming={transcript.streaming} running={transcript.running} subagents={subagents} />)}
          {!running && !approval && !attached && activeSubagents && !screenReaderEnabled() && <SubagentPanel subagents={subagents} />}
          {approval && <ApprovalPanel request={approval} />}
          {!approval && <>
            {attached && <Text dimColor wrap="truncate-end">{running ? MSG.mainRunningBackground : MSG.mainReady}</Text>}
            {!running && !attached && failure && <Panel title={MSG.providerError(failure.code)}><Text>{failure.message}</Text><Text>{failure.action}</Text>{failure.retryable && session.canRetry && <Text>{MSG.retryUnfinished}</Text>}</Panel>}
            {overlay?.kind === 'palette' && <><CommandPalette items={suggestions} activeIndex={activeIndex} query={overlay.query.value} /><InputLine state={overlay.query} /></>}
            {overlay?.kind === 'provider' && <ProviderPicker providers={session.providers()} activeIndex={overlay.index} />}
            {overlay?.kind === 'model' && <ModelPicker models={overlay.models} activeIndex={overlay.index} current={session.model} />}
            {overlay?.kind === 'sessions' && <SessionPicker sessions={overlay.sessions} activeIndex={overlay.index} />}
            {overlay?.kind === 'children' && <SubagentPicker children={Object.values(transcript.children)} activeIndex={overlay.index} />}
            {overlay?.kind === 'child' && selectedChild && <Panel title={`Main > ${selectedChild.type} ${selectedChild.id.slice(0, 8)} · ${selectedChild.status} · PID ${selectedChild.pid ?? '?'}`}>
              <Text wrap="truncate-end">{selectedChild.task}</Text>
              {selectedHandle?.workspaceRoot && <Text dimColor wrap="truncate-end">{`Workspace: ${selectedHandle.workspaceRoot}`}</Text>}
              {selectedHandle?.result?.summary && <Text wrap="truncate-end">{MSG.summary(selectedHandle.result.summary.replace(/\s+/g, ' '))}</Text>}
              <ToolOutputViewer output={childTranscriptText(selectedChild)} page={overlay.follow ? Number.MAX_SAFE_INTEGER : overlay.page} column={overlay.column} pageSize={childPageSize} />
              <Text dimColor wrap="truncate-end">{`${overlay.follow ? MSG.followingLive : MSG.scrollPaused}${MSG.followFooter}`}</Text>
              <Text dimColor wrap="truncate-end">{MSG.childFooter}</Text>
            </Panel>}
            {overlay?.kind === 'help' && <HelpOverlay commands={choices} page={overlay.page} pageSize={helpSize} onboarding={overlay.onboarding} doctor={overlay.doctor} />}
            {overlay?.kind === 'loading' && <Text>{overlay.title}{overlay.locked ? '' : MSG.loadingCancel}</Text>}
            {overlay?.kind === 'output' && <Panel title={`Output · ${overlay.output.name} · ${overlay.output.ok === undefined ? 'unknown' : overlay.output.ok ? 'ok' : 'failed'}`}>
              <ToolOutputViewer output={overlay.output.output} query={overlay.query.value} page={overlay.page} column={overlay.column} pageSize={pageSize} expanded={overlay.expanded} />
              {overlay.searching && <InputLine state={overlay.query} />}
              <Text dimColor wrap="truncate-end">{MSG.outputFooter}</Text>
            </Panel>}
            {!overlay && suggestions.length > 0 && <CommandMenu items={suggestions.slice(Math.max(0, activeIndex - 5), Math.max(0, activeIndex - 5) + 6)} activeIndex={activeIndex} start={Math.max(0, activeIndex - 5)} />}
          </>}
          {!overlay && <>
            {running && <Text dimColor wrap="truncate-end">{MSG.runningFooter}</Text>}
            <Box marginTop={1} width="100%" minWidth={0} borderStyle={columns >= 8 ? 'single' : undefined} borderColor={TUI_COLORS.accent} paddingX={columns >= 16 ? 1 : 0}><InputLine state={line} /></Box>
          </>}
          <Box marginTop={1}><StatusBar model={session.model} mode={session.policyMode} workflow={session.currentWorkflow ? ` · workflow ${session.currentWorkflow.name}` : ''} usage={session.usage} sessionId={session.id} mcpCount={session.mcpStatus().filter(s => s.state === 'connected').length} subagentCount={subagents.filter(s => s.status === 'running' || s.status === 'queued').length} columns={mainWidth} /></Box>
        </Box>
        {gitVisible && !attached && <Box width={wideGit ? 32 : mainWidth} marginLeft={wideGit ? 1 : 0} minWidth={0}><GitPanel summary={git} /></Box>}
      </Box>
      {attached && <Text dimColor wrap="truncate-end">{MSG.attachedFooter}</Text>}
    </Box>
  </ActivityClock>
}

function editLine(state: LineState, char: string, key: Key): LineState | undefined {
  if (char === '\n' || key.ctrl && char === 'j') return insert(state, '\n')
  if (key.home || key.ctrl && char === 'a') return lineStart(state)
  if (key.end || key.ctrl && char === 'e') return lineEnd(state)
  if (key.leftArrow) return moveLeft(state)
  if (key.rightArrow) return moveRight(state)
  if (key.backspace) return backspace(state)
  if (key.delete) return deleteForward(state)
  if (!key.ctrl && !key.meta && char && !key.return && !key.escape && !key.tab) return insert(state, char)
  return undefined
}
function commandChoices(session: Session): CommandChoice[] {
  const builtins = commands.list().map(command => ({ name: command.name, description: command.description, kind: 'builtin' as const }))
  const builtinNames = new Set(builtins.map(choice => choice.name))
  const workflows = session.workflows()
    .filter(workflow => !builtinNames.has(workflow.name))
    .map(workflow => ({ name: workflow.name, description: workflow.description, kind: 'workflow' as const }))
  return [...builtins, { name: 'git', description: MSG.gitCommand, kind: 'builtin' as const }, ...workflows]
}
function agentCommandChoices(session: Session): CommandChoice[] {
  return session.agents().map(agent => ({
    name: agent.name,
    description: `${agent.readOnly ? 'read-only' : agent.mode} · ${agent.description}`,
    kind: 'agent' as const,
  }))
}
function completionText(choice: CommandChoice): string {
  return `${choice.kind === 'agent' ? '@' : '/'}${choice.name} `
}
function RetryNotice({ at }: { at: number }) { const now = useActivityClock(); return <Text>{MSG.retryAfter(Math.max(0, Math.ceil((at - now) / 1000)))}</Text> }
function headerLines(session: Session): string[] {
  const lines = ['keelson', `provider  ${session.provider.id} (${session.provider.endpoint})`, `model     ${session.model}`, `project   ${settings.project.dir}`, MSG.helpHint]
  if (settings.pendingEndpointTrust) lines.push(MSG.pendingTrustWarning(settings.pendingEndpointTrust.host), MSG.pendingTrustHint(settings.pendingEndpointTrust.host))
  return lines
}
