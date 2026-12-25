import { PassThrough } from 'stream'
import { describe, expect, it } from 'vitest'
import { render } from 'ink'
import { MarkdownText } from './markdown.js'
import { JSX } from 'react/jsx-runtime'

function renderToText(node: JSX.Element): string {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: false }) as unknown as NodeJS.WriteStream
  const stdin = Object.assign(new PassThrough(), { isTTY: false, setRawMode: () => undefined }) as unknown as NodeJS.ReadStream
  let output = ''
  ;(stdout as unknown as PassThrough).on('data', chunk => {
    output += String(chunk)
  })
  const instance = render(node, { stdout, stdin, debug: true, patchConsole: false })
  instance.unmount()
  return output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
}

describe('MarkdownText', () => {
  it('renders headings, bullets and inline code', () => {
    const text = renderToText(<MarkdownText text={'# Title\n- item `code`\n**bold**'} />)
    expect(text).toContain('Title')
    expect(text).toContain('•')
    expect(text).toContain('code')
    expect(text).toContain('bold')
  })

  it('renders fenced code blocks', () => {
    const text = renderToText(<MarkdownText text={'```ts\nconst x = 1\n```'} />)
    expect(text).toContain('const x = 1')
    expect(text).toContain('ts')
  })
})
