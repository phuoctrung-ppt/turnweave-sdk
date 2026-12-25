import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'

/** Between the request to stop and the end by force. */
const GRACE_MS = 2_000
/** How long a process that left the group may keep the output open once the shell is gone. */
const DRAIN_MS = 500

export interface Outcome {
  /** null when a signal ended it. */
  exitCode: number | null
  timedOut: boolean
  output: string
}

/** With this flag of Linux no program can gain rights, so that sudo and its like fail however they are called. */
let locked: boolean | undefined
function shell(command: string): [string, string[]] {
  const sh: [string, string[]] = ['/bin/sh', ['-c', command]]
  locked ??= process.platform === 'linux' && spawnSync('setpriv', ['--no-new-privs', 'true']).status === 0
  return locked ? ['setpriv', ['--no-new-privs', sh[0], ...sh[1]]] : sh
}

const running = new Set<ChildProcess>()
const killAll = () => {
  for (const child of running) signalGroup(child, 'SIGKILL')
}

function signalGroup({ pid }: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (pid) process.kill(-pid, signal)
  } catch {
    /* All of them have ended. */
  }
}

/** Runs a command in a shell. When it ends, times out or is cancelled, everything that it started ends too. */
export function runShell(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes: number; signal: AbortSignal },
): Promise<Outcome> {
  const { cwd, env, timeoutMs, maxBytes, signal } = options
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    // Detached, the shell leads a process group, which can be stopped as a whole.
    const child = spawn(...shell(command), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const kept = new HeadAndTail(maxBytes)
    let timedOut = false
    let force: NodeJS.Timeout | undefined
    let drain: NodeJS.Timeout | undefined

    if (!running.size) process.on('exit', killAll)
    running.add(child)
    const stop = () => {
      signalGroup(child, 'SIGTERM')
      force ??= setTimeout(() => signalGroup(child, 'SIGKILL'), GRACE_MS)
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    signal.addEventListener('abort', stop, { once: true })
    const settle = (finish: () => void) => {
      for (const pending of [timer, force, drain]) clearTimeout(pending)
      signal.removeEventListener('abort', stop)
      running.delete(child)
      if (!running.size) process.off('exit', killAll)
      finish()
    }

    child.stdout.on('data', data => kept.push(data))
    child.stderr.on('data', data => kept.push(data))
    child.on('error', error => settle(() => reject(error)))
    child.on('exit', () => {
      // What it left running in the background.
      signalGroup(child, 'SIGKILL')
      drain = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, DRAIN_MS)
    })
    child.on('close', async exitCode => {
      // Pipe closure can precede the kernel removing the last member of the group.
      if ((timedOut || signal.aborted) && child.pid) {
        for (let n = 0; n < 25; n++) {
          try {
            process.kill(-child.pid, 0)
          } catch {
            break
          }
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
      settle(() => {
        if (signal.aborted) reject(signal.reason)
        else resolve({ exitCode, timedOut, output: kept.text() })
      })
    })
  })
}

/** The start and, mostly, the end of an output, because tests and compilers sum up at the end. */
export class HeadAndTail {
  private head = Buffer.alloc(0)
  private tail: Buffer[] = []
  private tailBytes = 0
  private omitted = 0
  private readonly headBytes: number

  constructor(private readonly maxBytes: number) {
    this.headBytes = Math.floor(maxBytes / 4)
  }

  push(data: Buffer) {
    const room = this.headBytes - this.head.length
    if (room > 0) this.head = Buffer.concat([this.head, data.subarray(0, room)])
    const rest = data.subarray(Math.max(0, room))
    if (!rest.length) return
    this.tail.push(rest)
    this.tailBytes += rest.length
    for (let over = this.tailBytes - (this.maxBytes - this.headBytes); over > 0;) {
      const drop = Math.min(over, this.tail[0].length)
      this.tail[0] = this.tail[0].subarray(drop)
      if (!this.tail[0].length) this.tail.shift()
      this.tailBytes -= drop
      this.omitted += drop
      over -= drop
    }
  }

  text(): string {
    const tail = Buffer.concat(this.tail)
    if (!this.omitted) return stripVTControlCharacters(Buffer.concat([this.head, tail]).toString('utf8'))
    // The cut may go through a character, which then shows as U+FFFD.
    const [start, end] = [this.head.toString('utf8').replace(/\uFFFD+$/, ''), tail.toString('utf8').replace(/^\uFFFD+/, '')]
    return stripVTControlCharacters(`${start}\n[... ${this.omitted} bytes left out ...]\n${end}`)
  }
}
