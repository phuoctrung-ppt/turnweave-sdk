import { PassThrough } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

/**
 * SGR (mode 1006) mouse reports: `ESC [ < button ; column ; row M|m`.
 * The leading ESC is optional so a report can be matched with or without it.
 */

export type MouseEvent =
  | { kind: 'press' | 'release'; button: 'left' | 'middle' | 'right'; x: number; y: number; shift: boolean; ctrl: boolean }
  | { kind: 'wheel'; direction: 'up' | 'down'; x: number; y: number; shift: boolean; ctrl: boolean }
  | { kind: 'drag'; x: number; y: number; shift: boolean; ctrl: boolean }

/** Report presses, releases and the wheel (mode 1000) in SGR form (mode 1006). Motion is not reported. */
export const MOUSE_ON = '\x1b[?1000h\x1b[?1006h'
export const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l'

const SGR = /^\x1b?\[<(\d+);(\d+);(\d+)([Mm])$/
const BUTTONS = ['left', 'middle', 'right'] as const

export function parseMouse(input: string): MouseEvent | undefined {
  const match = SGR.exec(input)
  if (!match) return undefined
  const code = Number(match[1])
  // Terminal coordinates are 1-based; layout coordinates are 0-based.
  const base = { x: Number(match[2]) - 1, y: Number(match[3]) - 1, shift: (code & 4) !== 0, ctrl: (code & 16) !== 0 }
  // 64/65 are vertical wheel steps; 66/67 (horizontal) are not used.
  if (code & 64) return (code & 2) ? undefined : { kind: 'wheel', direction: (code & 1) === 0 ? 'up' : 'down', ...base }
  if (code & 32) return { kind: 'drag', ...base }
  const button = BUTTONS[code & 3]
  if (!button) return undefined
  return { kind: match[4] === 'M' ? 'press' : 'release', button, ...base }
}

export function isMouseInput(input: string): boolean {
  return SGR.test(input)
}

const REPORT = /\x1b\[<\d+;\d+;\d+[Mm]/g
const PARTIAL = /\x1b\[<[\d;]*$/

/** Splits SGR mouse reports out of raw stdin text; a report cut across chunks is held until it completes. */
export class MouseFilter {
  private pending = ''

  push(chunk: string): { text: string; events: MouseEvent[] } {
    let data = this.pending + chunk
    this.pending = ''
    const partial = PARTIAL.exec(data)
    if (partial) { this.pending = partial[0]; data = data.slice(0, partial.index) }
    const events: MouseEvent[] = []
    const text = data.replace(REPORT, report => { const event = parseMouse(report); if (event) events.push(event); return '' })
    return { text, events }
  }
}

export interface MouseSource {
  subscribe(listener: (event: MouseEvent) => void): () => void
}

type TtyInput = NodeJS.ReadStream & { setRawMode?: (mode: boolean) => unknown }

/**
 * Ink 8 drops mouse reports before they reach useInput, so they are taken off stdin first:
 * Ink reads a proxy that carries everything else, and the reports go to subscribers.
 */
export function createMouseStdin(source: TtyInput): MouseSource & { stdin: NodeJS.ReadStream & { setRawMode(mode: boolean): void }; close(): void } {
  const proxy = new PassThrough() as unknown as NodeJS.ReadStream & { setRawMode(mode: boolean): void }
  const listeners = new Set<(event: MouseEvent) => void>()
  const filter = new MouseFilter()
  const decoder = new StringDecoder('utf8')
  Object.assign(proxy, {
    isTTY: source.isTTY,
    setRawMode: (mode: boolean) => { source.setRawMode?.(mode); return proxy },
    ref: () => { source.ref?.(); return proxy },
    unref: () => { source.unref?.(); return proxy },
  })
  const onData = (chunk: Buffer | string) => {
    const { text, events } = filter.push(typeof chunk === 'string' ? chunk : decoder.write(chunk))
    if (text) (proxy as unknown as PassThrough).write(text)
    for (const event of events) for (const listener of listeners) listener(event)
  }
  source.on('data', onData)
  return {
    stdin: proxy,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close() { source.off('data', onData); source.pause(); listeners.clear(); (proxy as unknown as PassThrough).end() },
  }
}
