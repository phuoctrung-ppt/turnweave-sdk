import { CodeSearchIndex } from './engine.js'
import type { SearchWorkerRequest, SearchWorkerResponse } from './client.js'
const controller = new AbortController()
let started = false
process.on('disconnect', () => { controller.abort(); process.exit(0) })
process.on('SIGTERM', () => { controller.abort(); process.exit(0) })
// Ctrl+C reaches the whole process group; the parent owns cancellation and sends 'cancel',
// so the build can clean up its partial generation instead of dying mid-write.
process.on('SIGINT', () => {})
process.on('message', (message: { type: 'run'; request: SearchWorkerRequest } | { type: 'cancel' }) => {
  if (message.type === 'cancel') { controller.abort(); return }
  if (started) return
  started = true
  void run(message.request)
})
async function run(request: SearchWorkerRequest) {
  let response: SearchWorkerResponse
  try {
    const index = new CodeSearchIndex(request.config), signal = controller.signal
    const result = request.operation === 'build' ? await index.build({ embeddings: request.embeddings, ifUnchanged: !request.force, signal })
      : request.operation === 'status' ? await index.status(signal) : await index.search(request.options, signal)
    response = { ok: true, result }
  } catch (error) {
    response = { ok: false, message: controller.signal.aborted ? 'Code search cancelled' : (error as Error).message.slice(0, 300) }
  }
  if (process.connected) process.send?.(response, () => { process.disconnect?.(); process.exit(0) })
  else process.exit(0)
}
