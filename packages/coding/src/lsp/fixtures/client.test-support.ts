import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LspServerConfig } from '../types.js'

export function fixture(mode = 'pull') {
  const directory = mkdtempSync(join(tmpdir(), 'lsp-fixture-'))
  const root = join(directory, 'workspace #😀')
  mkdirSync(root)
  const log = join(directory, 'events.jsonl')
  const config: LspServerConfig = { id: mode, command: process.execPath,
    args: ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./server.ts', import.meta.url)), mode, log], languages: ['typescript', 'javascript'] }
  const events = (): any[] => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) } catch { return [] } }
  return { root, log, config, events, cleanup() {
    for (const e of events()) if (e.event === 'start') { try { process.kill(-e.pid, 'SIGKILL') } catch { /* already closed */ } }
    rmSync(directory, { recursive: true, force: true })
  } }
}
export const signal = () => new AbortController().signal
