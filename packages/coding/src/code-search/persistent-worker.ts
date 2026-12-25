import { CodeSearchIndex } from './engine.js'
import type { PersistentInput, PersistentOutput, PersistentResult } from './persistent-client.js'
const controllers = new Map<string, AbortController>()
const tasks = new Set<Promise<void>>()
let index: CodeSearchIndex | undefined
let closing = false
function send(message: PersistentOutput) { if (process.connected) process.send?.(message) }
async function shutdown() {
  if (closing) return
  closing = true
  for (const controller of controllers.values()) controller.abort()
  await Promise.allSettled([...tasks])
  await index?.close().catch(() => {})
  process.exit(0)
}
process.on('disconnect', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => {}) // The owning session cancels through IPC.
process.on('message', (message: PersistentInput) => {
  if (message.type === 'close') { void shutdown(); return }
  if (message.type === 'cancel') { controllers.get(message.id)?.abort(); return }
  if (closing) return
  index ??= new CodeSearchIndex(message.config)
  const controller = new AbortController(); controllers.set(message.id, controller)
  const task = (async () => {
    try {
      const signal = controller.signal, request = message.request
      let result: PersistentResult
      if (request.operation === 'prepare') { await index!.prepareEmbedding(signal, text => send({ type: 'progress', message: text })); result = null }
      else if (request.operation === 'build') result = await index!.build({ embeddings: request.embeddings, ifUnchanged: true, signal })
      else if (request.operation === 'status') result = await index!.status(signal)
      else result = await index!.search(request.options, signal)
      send({ type: 'result', id: message.id, result })
    } catch (error) {
      send({ type: 'result', id: message.id, error: controller.signal.aborted ? 'Code search cancelled' : `Code search failed: ${(error as Error).message.slice(0, 300)}` })
    }
    finally { controllers.delete(message.id) }
  })()
  tasks.add(task); void task.finally(() => tasks.delete(task))
})
