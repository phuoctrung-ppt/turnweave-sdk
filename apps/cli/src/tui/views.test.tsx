import { PassThrough } from 'stream'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'ink'
import type { ReactElement } from 'react'
import { BlockView, CommandMenu, ProviderPicker, ToolOutputViewer, StatusBar } from './views.js'
import type { Block } from './transcript.js'

function renderToText(block: Block): string {
  return renderElement(<BlockView block={block} />)
}

function renderElement(element: ReactElement, columns = 80): string {
  const stdout = Object.assign(new PassThrough(), { columns, rows: 24, isTTY: false }) as unknown as NodeJS.WriteStream
  const stdin = Object.assign(new PassThrough(), { isTTY: false, setRawMode: () => undefined }) as unknown as NodeJS.ReadStream
  let output = ''
  ;(stdout as unknown as PassThrough).on('data', chunk => {
    if (String(chunk).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim()) output = String(chunk)
  })
  const instance = render(element, { stdout, stdin, debug: true, patchConsole: false })
  instance.unmount()
  return output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
}

describe('BlockView', () => {
  it('shows a successful tool as one summary line without dumping its output', () => {
    const text = renderToText({
      id: 1,
      kind: 'tool',
      name: 'read_file',
      summary: 'src/cli/app.tsx',
      ok: true,
      resultLines: 360,
      firstLine: 'x',
      output: 'contents',
    })
    expect(text).toContain('· Read')
    expect(text).toContain('src/cli/app.tsx')
    expect(text).toContain('360 lines')
    expect(text).toContain('+')
    expect(text).not.toContain('/output to view')
    expect(text.split('\n').filter(line => line.trim() !== '')).toHaveLength(1)
  })

  it('expands a shell tool in place with its full command and the head of its output', () => {
    const output = Array.from({ length: 30 }, (_, i) => `LINE ${i + 1}`).join('\n')
    const block: Block = { id: 2, kind: 'tool', name: 'run_command', summary: 'npm test', input: 'npm test -- --reporter=verbose', ok: true, resultLines: 30, firstLine: 'LINE 1', output }
    const collapsed = renderToText(block)
    expect(collapsed).not.toContain('--reporter=verbose')
    expect(collapsed).not.toContain('LINE 2')
    const text = renderElement(<BlockView block={block} expanded />)
    expect(text).toContain('−')
    expect(text).toContain('$ npm test -- --reporter=verbose')
    expect(text).toContain('LINE 1')
    expect(text).toContain('LINE 12')
    expect(text).not.toContain('LINE 13')
    expect(text).toContain('18 more lines')
  })

  it('shows a failed tool with its first error line', () => {
    const text = renderToText({
      id: 2,
      kind: 'tool',
      name: 'run_command',
      summary: 'npm test',
      ok: false,
      resultLines: 2,
      firstLine: 'Lỗi (timeout)',
    })
    expect(text).toContain('x Bash')
    expect(text).toContain('Lỗi (timeout)')
  })

  it('renders user messages with a prompt marker', () => {
    expect(renderToText({ id: 3, kind: 'user', text: 'xin chào' })).toContain('› xin chào')
  })

  it('uses a quiet Claude-like tool row without emoji status icons', () => {
    const text = renderToText({
      id: 4,
      kind: 'tool',
      name: 'read_file',
      summary: 'src/index.ts',
      ok: true,
      resultLines: 8,
      firstLine: '',
    })

    expect(text).toContain('Read')
    expect(text).toContain('src/index.ts')
    expect(text).toContain('8 lines')
    expect(text).not.toContain('✓')
  })
})

describe('interactive panels', () => {
  it('preserves fuzzy ranking across command groups in the visible keyboard order', () => {
    const text = renderElement(<CommandMenu items={[{ name: 'plan', kind: 'workflow', description: 'first' }, { name: 'reset', kind: 'builtin', description: 'second' }]} activeIndex={0} />)
    expect(text.indexOf('/plan')).toBeLessThan(text.indexOf('/reset'))
  })
  it('renders assistant prose without decorative markdown boxes for screen readers', () => {
    vi.stubEnv('INK_SCREEN_READER', 'true')
    try {
      const text = renderToText({ id: 0, kind: 'assistant', text: '- item\n```ts\ncode\n```' })
      expect(text).toContain('code')
      expect(text).not.toContain('•')
      expect(text).not.toContain('┌')
    } finally { vi.unstubAllEnvs() }
  })
  it('keeps the selected provider visible without dumping a large catalog', () => {
    const providers = Array.from({ length: 30 }, (_, i) => ({ id: `provider-${i}`, model: `m${i}`, type: 'ollama', endpoint: '', active: false }))
    const text = renderElement(<ProviderPicker providers={providers} activeIndex={22} />)
    expect(text).toContain('provider-22')
    expect(text).not.toContain('provider-0')
    expect(text.split('\n').length).toBeLessThan(18)
  })

  it('clamps output pages after filtering instead of showing an empty page', () => {
    const text = renderElement(<ToolOutputViewer output={'first\nMATCH last'} query="match" page={20} pageSize={2} />)
    expect(text).toContain('MATCH last')
    expect(text).toContain('1/1')
    expect(text).not.toContain('first')
  })

  it.each([1, 10, 24, 40, 79])('renders a bounded status bar at %i columns', columns => {
    const text = renderElement(<StatusBar model={'model'.repeat(30)} mode="normal" workflow="workflow very long" usage={{ inputTokens: 123, outputTokens: 456 }} sessionId="session" columns={columns} />, columns)
    expect(text.trim()).not.toBe('')
    expect(text.split('\n').every(line => Array.from(line).length <= columns)).toBe(true)
  })
})
