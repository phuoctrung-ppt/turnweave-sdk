// Run by checkpoint.test.ts. Dies right after the tool has written, before anybody hears of its result.
import { appendFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const [ledger, store] = process.argv.slice(2)
// The sources are TypeScript, and the test needs no build.
const vite = await createServer({
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  server: { middlewareMode: true, ws: false },
  optimizeDeps: { noDiscovery: true },
})
const { createGateway } = await vite.ssrLoadModule(fileURLToPath(new URL('../../src/index.ts', import.meta.url)))
const ai = createGateway({
  model: 'm',
  provider: {
    async *stream() {
      yield { type: 'tool-call-delta', id: 'a', name: 'pay', argumentsDelta: '{"code":"a"}' }
      yield { type: 'end' }
    },
  },
  authorize: () => 'allow',
  onCheckpoint: async state => writeFileSync(store, JSON.stringify(state)),
  tools: [
    {
      name: 'pay',
      description: '',
      effect: 'write',
      inputSchema: { type: 'object', properties: { code: { type: 'string' } } },
      async execute(_input, _ctx, _signal, { operationKey }) {
        appendFileSync(ledger, `${operationKey}\n`)
        process.kill(process.pid, 'SIGKILL')
        return new Promise(() => {})
      },
    },
  ],
})
await ai.run({ messages: [{ role: 'user', content: 'Pay it' }], context: undefined })
