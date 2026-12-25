// Local stdio fixture. Never connects to a provider or downloads an executable.
import { appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const [mode = 'pull', log] = process.argv.slice(2)
const record = (event: unknown) => { if (log) appendFileSync(log, JSON.stringify(event) + '\n') }
record({ event: 'start', pid: process.pid })
const documents = new Map<string, { text: string; version: number }>()
const frame = (message: unknown) => {
  const body = Buffer.from(JSON.stringify(message))
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body])
}
const send = (message: unknown) => process.stdout.write(frame(message))
const diagnostics = (uri: string) => {
  const doc = documents.get(uri)
  return doc?.text.includes('ERROR') ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 1, message: 'fixture type error' }] : []
}
function handle(message: { id?: number; method: string; params?: any }): void {
  record(message)
  const { id, method, params } = message
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') {
    if (mode === 'hung') return
    if (mode === 'grandchild') {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      record({ event: 'grandchild', pid: child.pid })
    }
    reply({ capabilities: { positionEncoding: mode === 'utf8' ? 'utf-8' : 'utf-16', textDocumentSync: 1,
      ...(mode === 'push' || mode === 'versionless' ? {} : { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } }) } })
  } else if (method === 'shutdown') { if (mode !== 'hung-shutdown') reply(null) }
  else if (method === 'exit') process.exit(0)
  else if (method === 'fixture/echo') reply({ pid: process.pid, params })
  else if (method === 'fixture/publish') { send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params }); reply(null) }
  else if (method === 'fixture/crash') process.exit(1)
  else if (method === 'fixture/oversize') process.stdout.write('Content-Length: 8388609\r\n\r\n')
  else if (method === 'fixture/fragments') {
    const data = frame({ jsonrpc: '2.0', id, result: 'a😀b' })
    process.stdout.write(data.subarray(0, 9))
    setTimeout(() => process.stdout.write(Buffer.concat([data.subarray(9), frame({ jsonrpc: '2.0', method: 'fixture/extra', params: { values: [1, 2] } })])), 5)
  } else if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
    const doc = params.textDocument
    documents.set(doc.uri, { version: doc.version, text: method.endsWith('didOpen') ? doc.text : params.contentChanges[0].text })
    if (mode === 'push' || mode === 'versionless') setTimeout(() => send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
      uri: doc.uri, ...(mode === 'versionless' ? {} : { version: doc.version }), diagnostics: diagnostics(doc.uri),
    } }), 10)
  } else if (method === 'textDocument/didClose') documents.delete(params.textDocument.uri)
  else if (method === 'textDocument/diagnostic') {
    if (mode === 'silent') return
    reply(mode === 'unchanged' ? { kind: 'unchanged', resultId: 'unknown' } : { kind: 'full', items: mode === 'malformed' ? [{}] : mode === 'many' ? Array.from({ length: 201 }, () => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'fixture error', severity: 1 })) : diagnostics(params.textDocument.uri), resultId: String(documents.get(params.textDocument.uri)?.version) })
  } else if (method === 'textDocument/definition') {
    if (mode !== 'cancel-definition') reply([{ uri: mode === 'cross-file' ? new URL('b.ts', params.textDocument.uri).href : params.textDocument.uri, range: { start: params.position, end: params.position } }])
  }
  else if (method === 'textDocument/references') reply(Array.from({ length: 120 }, () => ({ uri: params.textDocument.uri, range: { start: params.position, end: params.position } })))
  else if (method === 'textDocument/hover') reply({ contents: { kind: 'markdown', value: 'type Fixture = string\n' + 'x'.repeat(5000) } })
}
let buffer = Buffer.alloc(0)
process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n')
    if (end < 0) return
    const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString())?.[1])
    if (buffer.length < end + 4 + length) return
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString())
    buffer = buffer.subarray(end + 4 + length)
    handle(message)
  }
})
