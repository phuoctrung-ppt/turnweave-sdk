import { spawn, type ChildProcess } from 'child_process'
import { StringDecoder } from 'string_decoder'

/** Per stream. Output stays in context for every later request, so the cap is kept small. */
export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024
const KILL_GRACE_MS = 2000

const CREDENTIAL_NAME = /(^|_)(API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY)(_|$)/i

export type OutputStream = 'stdout' | 'stderr'

export interface OutputChunk {
  stream: OutputStream
  text: string
}

export interface ProcessRequest {
  command: string
  cwd: string
  timeoutMs: number
  signal: AbortSignal
  env?: NodeJS.ProcessEnv
  maxOutputBytes?: number
  onOutput?: (chunk: OutputChunk) => void
}

export interface CapturedOutput {
  stdout: string
  stderr: string
  stdoutOmitted: number
  stderrOmitted: number
}

export type ProcessOutcome =
  | (CapturedOutput & { status: 'exited'; exitCode: number | null; signal: NodeJS.Signals | null })
  | (CapturedOutput & { status: 'timeout' | 'cancelled' })
  | { status: 'spawn_failed'; message: string }

type StopReason = 'timeout' | 'cancelled'

interface RunningProcess {
  child: ChildProcess
  stop(reason: StopReason): void
}

// Strip environment variables whose names look like credentials so child processes do not receive agent keys.
export function filterEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !CREDENTIAL_NAME.test(name)) out[name] = value
  }
  return out
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    // The process group has already exited.
  }
}

/**
 * Keeps the start and the end of a stream within `limit` bytes and drops the
 * middle: test runners and compilers print their summary last.
 */
class OutputCapture {
  private readonly head: Buffer[] = []
  private headSize = 0
  private readonly tail: Buffer[] = []
  private tailSize = 0
  omitted = 0
  private readonly decoder = new StringDecoder('utf8')
  private readonly headLimit: number
  private readonly tailLimit: number

  constructor(
    limit: number,
    private readonly emit: (text: string) => void,
  ) {
    this.headLimit = Math.floor(limit / 4)
    this.tailLimit = limit - this.headLimit
  }

  push(data: Buffer): void {
    const text = this.decoder.write(data)
    if (text !== '') this.emit(text)

    const intoHead = Math.max(0, Math.min(data.length, this.headLimit - this.headSize))
    if (intoHead > 0) {
      this.head.push(data.subarray(0, intoHead))
      this.headSize += intoHead
    }
    if (intoHead === data.length) return
    this.tail.push(data.subarray(intoHead))
    this.tailSize += data.length - intoHead
    while (this.tailSize > this.tailLimit) {
      const first = this.tail[0]
      const drop = Math.min(first.length, this.tailSize - this.tailLimit)
      if (drop === first.length) this.tail.shift()
      else this.tail[0] = first.subarray(drop)
      this.tailSize -= drop
      this.omitted += drop
    }
  }

  text(): string {
    const head = Buffer.concat(this.head)
    let tail = Buffer.concat(this.tail)
    if (this.omitted === 0) return Buffer.concat([head, tail]).toString('utf8')
    // Neither side of the cut may show half a character.
    let skip = 0
    while (skip < tail.length && skip < 3 && (tail[skip] & 0xc0) === 0x80) skip++
    tail = tail.subarray(skip)
    return `${new StringDecoder('utf8').write(head)}\n[... ${this.omitted} bytes omitted ...]\n${tail.toString('utf8')}`
  }
}

export class ProcessManager {
  private readonly running = new Set<RunningProcess>()

  get activeCount(): number {
    return this.running.size
  }

  run(request: ProcessRequest): Promise<ProcessOutcome> {
    if (request.signal.aborted) {
      return Promise.resolve({ status: 'cancelled', stdout: '', stderr: '', stdoutOmitted: 0, stderrOmitted: 0 })
    }

    return new Promise(resolvePromise => {
      const maxBytes = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
      const emit = (stream: OutputStream) => (text: string) => request.onOutput?.({ stream, text })
      const stdout = new OutputCapture(maxBytes, emit('stdout'))
      const stderr = new OutputCapture(maxBytes, emit('stderr'))

      let child: ChildProcess
      try {
        // detached: the shell leads its own process group so the whole child tree can be cancelled.
        child = spawn('/bin/sh', ['-c', request.command], {
          cwd: request.cwd,
          env: request.env ?? filterEnv(process.env),
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (err) {
        resolvePromise({ status: 'spawn_failed', message: String(err) })
        return
      }

      let stopReason: StopReason | null = null
      let exited = false
      let exitCode: number | null = null
      let exitSignal: NodeJS.Signals | null = null
      let spawnError: Error | null = null
      let killTimer: NodeJS.Timeout | undefined
      let finished = false

      const stop = (reason: StopReason): void => {
        if (stopReason !== null || exited) return
        stopReason = reason
        signalGroup(child, 'SIGTERM')
        killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS)
      }

      const entry: RunningProcess = { child, stop }
      this.running.add(entry)

      const timeoutTimer = setTimeout(() => stop('timeout'), request.timeoutMs)
      const onAbort = () => stop('cancelled')
      request.signal.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (data: Buffer) => stdout.push(data))
      child.stderr?.on('data', (data: Buffer) => stderr.push(data))

      child.on('exit', (code, signal) => {
        exited = true
        exitCode = code
        exitSignal = signal
        // Clean up any remaining children in the group so pipes close and no orphan processes remain.
        signalGroup(child, 'SIGKILL')
      })

      child.on('error', err => {
        spawnError = err
      })

      child.on('close', () => {
        if (finished) return
        finished = true
        clearTimeout(timeoutTimer)
        clearTimeout(killTimer)
        request.signal.removeEventListener('abort', onAbort)
        this.running.delete(entry)

        const captured: CapturedOutput = {
          stdout: stdout.text(),
          stderr: stderr.text(),
          stdoutOmitted: stdout.omitted,
          stderrOmitted: stderr.omitted,
        }

        if (spawnError !== null && !exited) {
          resolvePromise({ status: 'spawn_failed', message: spawnError.message })
        } else if (stopReason !== null) {
          resolvePromise({ status: stopReason, ...captured })
        } else {
          resolvePromise({ status: 'exited', exitCode, signal: exitSignal, ...captured })
        }
      })
    })
  }

  killAll(): void {
    for (const entry of [...this.running]) entry.stop('cancelled')
  }

  // Used when the Node process is about to exit: there is no event loop left to wait for SIGTERM then SIGKILL.
  killAllNow(): void {
    for (const entry of [...this.running]) signalGroup(entry.child, 'SIGKILL')
  }
}

export const processManager = new ProcessManager()

process.once('exit', () => processManager.killAllNow())
