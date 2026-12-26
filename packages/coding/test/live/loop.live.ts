import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ChatCompletionsAdapter, createGateway, type GatewayEvent } from '@turnweave/gateway'
import { codingAgent, codingLoop } from '@turnweave/coding'

const { LIVE_URL, LIVE_MODEL, LIVE_KEY } = process.env
if (!LIVE_URL || !LIVE_MODEL) throw new Error('Set LIVE_URL and LIVE_MODEL, and LIVE_KEY if the server needs one')

describe.concurrent(`codingLoop with ${LIVE_MODEL}`, () => {
  async function ask(content: string, clean: (remove: () => void) => void) {
    const root = mkdtempSync(join(tmpdir(), 'turnweave-live-'))
    clean(() => rmSync(root, { recursive: true, force: true }))
    writeFileSync(join(root, 'package.json'), '{"name":"shop","type":"module","scripts":{"test":"node --test"}}')
    writeFileSync(join(root, 'price.js'), 'export const total = (price, count) => price + count\n')
    writeFileSync(
      join(root, 'price.test.js'),
      "import test from 'node:test'\nimport assert from 'node:assert'\nimport { total } from './price.js'\ntest('total', () => assert.equal(total(3, 4), 12))\n",
    )
    const ai = createGateway({
      model: LIVE_MODEL!,
      provider: new ChatCompletionsAdapter({ endpoint: LIVE_URL!, ...(LIVE_KEY && { apiKey: LIVE_KEY }) }),
      ...codingAgent({ workspaceRoot: root, mode: 'auto' }),
      loop: codingLoop({ workspaceRoot: root }),
    })
    const events: GatewayEvent[] = []
    for await (const event of ai.stream({ messages: [{ role: 'user', content }], context: undefined })) events.push(event)
    const done = events.at(-1)
    if (done?.type !== 'done') throw new Error('Not done')
    const { outcome, evidence = [] } = done
    return { root, outcome, evidence }
  }

  it('fixes a bug and proves it with the tests, without being told to run them', async ({ onTestFinished }) => {
    const { root, outcome, evidence } = await ask('total() in price.js adds instead of multiplying. Fix it.', onTestFinished)
    expect(readFileSync(join(root, 'price.js'), 'utf8')).toContain('*')
    expect(outcome).toBe('verified')
    expect(evidence).toContainEqual(expect.objectContaining({ kind: 'check', passed: true }))
  })

  it('answers a question about the code from what it read, and changes nothing', async ({ onTestFinished }) => {
    const { outcome, evidence } = await ask('Hàm total trong price.js đang tính gì, và test mong đợi gì?', onTestFinished)
    expect(outcome).toBe('verified')
    expect(evidence.every(({ kind }) => kind !== 'change')).toBe(true)
  })
})
