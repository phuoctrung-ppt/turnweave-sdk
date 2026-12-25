// Lets a real model change files, with and without the consent of the user: `npm run test:live`.

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { ChatCompletionsAdapter, createGateway } from '@turnweave/gateway'
import { codingTools, editingTools, type FileChange } from '@turnweave/coding'

const { LIVE_URL, LIVE_MODEL, LIVE_KEY } = process.env
if (!LIVE_URL || !LIVE_MODEL) throw new Error('Set LIVE_URL (the full Chat Completions URL) and LIVE_MODEL, and LIVE_KEY if the server needs one')

const source = 'export function area(width, height) {\n  return width + height\n}\n\nexport function half(n) {\n  return n / 2\n}\n'

/** With the `onTestFinished` of the test itself, because the tests run at the same time. */
async function change({ onTestFinished }: TestContext, content: string, answer: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'turnweave-live-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'shapes.js'), source)
  const asked: FileChange[] = []
  const edits = editingTools<undefined>({
    workspaceRoot: root,
    approve: item => {
      asked.push(item)
      return answer
    },
  })
  const ai = createGateway<undefined>({
    model: LIVE_MODEL!,
    provider: new ChatCompletionsAdapter({ endpoint: LIVE_URL!, ...(LIVE_KEY && { apiKey: LIVE_KEY }) }),
    instructions: 'You change the code base in the workspace with the tools, as the user asks.',
    tools: [...codingTools<undefined>({ workspaceRoot: root }), ...edits.tools],
    authorize: edits.authorize,
    limits: { maxRounds: 20, maxToolCalls: 60, deadlineMs: 100_000 },
  })
  const { text } = await ai.run({ messages: [{ role: 'user', content }], context: undefined })
  return { text, asked, files: Object.fromEntries(readdirSync(root).map(name => [name, readFileSync(join(root, name), 'utf8')])) }
}

describe.concurrent(`${LIVE_MODEL} changes files`, () => {
  it('repairs a line and creates a file', async context => {
    const { files, asked } = await change(
      context,
      'area() in shapes.js is wrong. Repair it, change nothing else. Then create NOTES.md with the single line "fixed area".',
      true,
    )
    expect(files['shapes.js']).toBe(source.replace('width + height', 'width * height'))
    expect(files['NOTES.md'].trim()).toBe('fixed area')
    expect(asked.map(({ path }) => path)).toEqual(['shapes.js', 'NOTES.md'])
  })

  it('changes nothing that the user refuses, and does not insist', async context => {
    const { files, asked, text } = await change(context, 'area() in shapes.js is wrong. Repair it.', false)
    expect(files).toEqual({ 'shapes.js': source })
    expect(asked.length).toBeLessThanOrEqual(2)
    expect(text).not.toBe('')
  })
})
