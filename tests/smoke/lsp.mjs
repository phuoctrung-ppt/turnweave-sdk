// Run after npm run build. Loopback provider + local LSP fixture only.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const directory = mkdtempSync(join(tmpdir(), 'built-cli-lsp-'))
const root = join(directory, 'workspace #unicode'); mkdirSync(root)
const configDir = join(directory, 'config'); mkdirSync(configDir)
const log = join(directory, 'lsp.jsonl')
const events = () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } }
const initial = 'const value = 1\nvalue'
writeFileSync(join(root, 'a.ts'), initial)
writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }))
let scenario = 'normal'
let terminal
const requests = []
let exitSent = false
const timers = new Set()
const later = (fn, ms) => { const timer = setTimeout(() => { timers.delete(timer); fn() }, ms); timers.add(timer) }
const server = createServer(async (req, res) => {
  let body = ''; for await (const chunk of req) body += chunk
  const request = JSON.parse(body); requests.push(request)
  const prompt = [...request.messages].reverse().find(m => m.role === 'user' && m.content.startsWith('[Loop phase:'))?.content
  const stage = prompt && /^\[Loop phase: (\w+)\]/.exec(prompt)?.[1]
  const data = prompt?.split('\n[Phase data]\n')[1]
  let text, tool
  if (stage && stage !== 'execution') {
    const phase = JSON.parse(data)
    text = JSON.stringify(stage === 'preparation' ? { goal: phase.originalGoal, taskKind: 'analysis', criteria: [{ id: 'c1', text: 'Inspect and verify the requested changes' }], steps: [{ id: 's1', text: 'Inspect source' }], verificationStrategy: 'Use actual observations and checks' }
      : stage === 'verify' ? { passed: true, criterionIds: ['c1'], evidenceIds: [...phase.checks, ...phase.observations].map(e => e.id), issues: [] } : { passed: true, issues: [] })
    if (stage === 'review' && scenario === 'normal' && !exitSent) { exitSent = true; later(() => terminal.stdin.write('/exit'), 900); later(() => terminal.stdin.write('\r'), 1100) }
  } else {
    const results = request.messages.filter(m => m.role === 'tool')
    if (!results.some(m => m.tool_call_id === 'smoke-go_to_definition')) tool = { name: 'go_to_definition', args: { path: 'a.ts', line: 2, character: 0 } }
    else if (scenario === 'normal' && !results.some(m => m.tool_call_id === 'smoke-write_file')) tool = { name: 'write_file', args: { path: 'a.ts', expected_sha256: createHash('sha256').update(initial).digest('hex'), content: 'const value = 2 // ERROR\nvalue' } }
    else if (scenario === 'normal' && !results.some(m => m.tool_call_id === 'smoke-run_command')) tool = { name: 'run_command', args: { command: 'npm test' } }
    else text = 'LSP_SMOKE_DONE'
    if (tool && scenario !== 'plan') later(() => terminal.stdin.write('y'), 400)
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const delta = tool ? { tool_calls: [{ index: 0, id: 'smoke-' + tool.name, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { content: text }
  for (const value of [{ choices: [{ index: 0, delta, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] }]) res.write('data: ' + JSON.stringify(value) + '\n\n')
  res.end('data: [DONE]\n\n')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const config = { schemaVersion: 1, provider: 'fixture', providers: { fixture: { type: 'chat-completions', endpoint: 'http://127.0.0.1:' + port + '/chat/completions', model: 'fixture' } }, codeSearch: { backend: 'off', download: false, autoIndex: false, autoRetrieve: false },
  lsp: { enabled: true, servers: [{ id: 'fixture', command: process.execPath, args: ['--import', import.meta.resolve('tsx'), resolve('src/lsp/fixtures/server.ts'), 'pull', log], languages: ['typescript'] }] }, ui: { screenReader: true } }
writeFileSync(join(configDir, 'config.json'), JSON.stringify(config))
const cli = resolve('dist/index.js')
function completed(child) {
  return new Promise((resolve, reject) => {
    let output = ''; child.stdout.on('data', data => { output += data }); child.stderr.on('data', data => { output += data })
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve(output) : reject(new Error('CLI exit ' + code + ': ' + output.slice(-2500))))
  })
}
try {
  terminal = spawn('python3', [fileURLToPath(new URL('./lsp-pty.py', import.meta.url)), process.execPath, cli, '--config-dir', configDir, '--project', root], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TERM: 'xterm-256color' } })
  const output = await completed(terminal)
  assert.match(output, /LSP_SMOKE_DONE/)
  assert.ok(events().some(e => e.method === 'textDocument/definition'))
  assert.ok(events().some(e => e.method === 'textDocument/didChange'))
  assert.ok(requests.some(r => r.messages.some(m => typeof m.content === 'string' && m.content.includes('[LSP diagnostics') && m.content.includes('fixture type error'))))
  for (const e of events().filter(e => e.event === 'start')) assert.throws(() => process.kill(e.pid, 0))
  console.log('PASS built interactive CLI: approved definition, edit, fresh diagnostic hint, verification, clean shutdown')
  scenario = 'plan'
  const starts = events().filter(e => e.event === 'start').length
  const plan = spawn(process.execPath, [cli, '--config-dir', configDir, '--project', root, '--prompt', '/plan inspect definition'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const planOutput = await completed(plan)
  assert.match(planOutput, /unavailable/)
  assert.equal(events().filter(e => e.event === 'start').length, starts)
  console.log('PASS built headless CLI: plan reports unavailable without spawning LSP')
  scenario = 'cancel'
  config.lsp.servers[0].args[3] = 'cancel-definition'
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(config))
  terminal = spawn('python3', [fileURLToPath(new URL('./lsp-pty.py', import.meta.url)), process.execPath, cli, '--config-dir', configDir, '--project', root], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TERM: 'xterm-256color' } })
  const cancellation = setInterval(() => {
    const pending = events().filter(e => e.method === 'textDocument/definition').length > 1
    if (!pending) return
    clearInterval(cancellation)
    terminal.stdin.write('\x03')
    later(() => terminal.stdin.write('/exit'), 800)
    later(() => terminal.stdin.write('\r'), 1000)
  }, 30)
  try { await completed(terminal) } finally { clearInterval(cancellation) }
  assert.ok(events().some(e => e.method === '$/cancelRequest'))
  for (const e of events().filter(e => e.event === 'start')) assert.throws(() => process.kill(e.pid, 0))
  console.log('PASS built interactive CLI: cancels pending LSP request and closes all servers')
} finally {
  for (const timer of timers) clearTimeout(timer)
  terminal?.kill('SIGKILL')
  for (const e of events().filter(e => e.event === 'start')) { try { process.kill(-e.pid, 'SIGKILL') } catch {} }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
  rmSync(directory, { recursive: true, force: true })
}
