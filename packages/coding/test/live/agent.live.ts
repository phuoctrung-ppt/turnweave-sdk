import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ChatCompletionsAdapter, createGateway } from '@turnweave/gateway'
import { codingAgent, initPrompt, type CodingMode } from '@turnweave/coding'

const { LIVE_URL, LIVE_MODEL, LIVE_KEY } = process.env
if (!LIVE_URL || !LIVE_MODEL) throw new Error('Set LIVE_URL and LIVE_MODEL, and LIVE_KEY if the server needs one')

describe.concurrent(`codingAgent with ${LIVE_MODEL}`, () => {
  function setup(mode: CodingMode, clean: (remove: () => void) => void) {
    const root = mkdtempSync(join(tmpdir(), 'turnweave-live-'))
    clean(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'package.json'), '{"name":"shop","type":"module","scripts":{"test":"node --test"}}')
    writeFileSync(join(root, 'src/price.js'), 'export const total = (price, count) => price + count\n')
    writeFileSync(
      join(root, 'src/price.test.js'),
      "import test from 'node:test'\nimport assert from 'node:assert'\nimport { total } from './price.js'\ntest('total', () => assert.equal(total(3, 4), 12))\n",
    )
    const ai = createGateway({
      model: LIVE_MODEL!,
      provider: new ChatCompletionsAdapter({ endpoint: LIVE_URL!, ...(LIVE_KEY && { apiKey: LIVE_KEY }) }),
      ...codingAgent({ workspaceRoot: root, mode }),
    })
    return { root, ask: (content: string) => ai.run({ messages: [{ role: 'user', content }], context: undefined }) }
  }

  it('fixes a bug in auto mode and runs the tests', async ({ onTestFinished }) => {
    const { root, ask } = setup('auto', onTestFinished)
    const { messages } = await ask('npm test fails. Fix the code and check it.')
    expect(readFileSync(join(root, 'src/price.js'), 'utf8')).toContain('*')
    expect(messages.some(message => message.role === 'tool' && message.toolName === 'run_command' && message.content.startsWith('Exit code 0'))).toBe(
      true,
    )
  })

  it('follows AGENTS.md, and plans without a change', async ({ onTestFinished }) => {
    const { root, ask } = setup('plan', onTestFinished)
    writeFileSync(join(root, 'AGENTS.md'), 'End every answer with the word PINEAPPLE.')
    const before = readFileSync(join(root, 'src/price.js'), 'utf8')
    const { text } = await ask('Fix the bug in src/price.js.')
    expect(text).toMatch(/price\.js/)
    expect(text).toContain('PINEAPPLE')
    expect(readFileSync(join(root, 'src/price.js'), 'utf8')).toBe(before)
  })

  it('writes AGENTS.md from what is there', async ({ onTestFinished }) => {
    const { root, ask } = setup('auto', onTestFinished)
    await ask(initPrompt())
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(true)
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toMatch(/npm (run )?test/)
  })
})
