import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { MOUSE_OFF, MOUSE_ON, MouseFilter, createMouseStdin, isMouseInput, parseMouse } from './mouse.js'

describe('SGR mouse parsing', () => {
  it('reads a left press with 0-based coordinates, with or without the ESC that Ink strips', () => {
    expect(parseMouse('\x1b[<0;10;5M')).toEqual({ kind: 'press', button: 'left', x: 9, y: 4, shift: false, ctrl: false })
    expect(parseMouse('[<0;10;5M')).toEqual({ kind: 'press', button: 'left', x: 9, y: 4, shift: false, ctrl: false })
  })

  it('separates release, wheel and drag events', () => {
    expect(parseMouse('[<0;1;1m')?.kind).toBe('release')
    expect(parseMouse('[<64;3;4M')).toMatchObject({ kind: 'wheel', direction: 'up' })
    expect(parseMouse('[<65;3;4M')).toMatchObject({ kind: 'wheel', direction: 'down' })
    expect(parseMouse('[<32;3;4M')?.kind).toBe('drag')
    expect(parseMouse('[<2;3;4M')).toMatchObject({ kind: 'press', button: 'right' })
    expect(parseMouse('[<66;3;4M')).toBeUndefined()
    expect(isMouseInput('[<66;3;4M')).toBe(true)
  })

  it('keeps modifier bits', () => {
    expect(parseMouse('[<4;1;1M')).toMatchObject({ shift: true, ctrl: false })
    expect(parseMouse('[<16;1;1M')).toMatchObject({ shift: false, ctrl: true })
  })

  it('ignores ordinary keys so they still reach the prompt', () => {
    for (const text of ['a', '+', '[', '[<', '[<0;1M', '\x1b[A', '[<a;1;1M']) {
      expect(parseMouse(text)).toBeUndefined()
      expect(isMouseInput(text)).toBe(false)
    }
    expect(isMouseInput('[<0;1;1M')).toBe(true)
  })

  it('splits mouse reports out of stdin chunks, even when a report is cut between chunks', () => {
    const filter = new MouseFilter()
    expect(filter.push('ab\x1b[<0;10;5Mc')).toEqual({ text: 'abc', events: [expect.objectContaining({ kind: 'press', x: 9, y: 4 })] })
    expect(filter.push('x\x1b[<64;3')).toEqual({ text: 'x', events: [] })
    expect(filter.push(';4My')).toEqual({ text: 'y', events: [expect.objectContaining({ kind: 'wheel', direction: 'up' })] })
    // Escape and arrow keys are left whole for Ink.
    expect(filter.push('\x1b')).toEqual({ text: '\x1b', events: [] })
    expect(filter.push('\x1b[A')).toEqual({ text: '\x1b[A', events: [] })
  })

  it('feeds Ink a stdin proxy without mouse reports and hands reports to listeners', async () => {
    const source = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn(), ref: vi.fn(), unref: vi.fn() })
    const mouse = createMouseStdin(source as unknown as NodeJS.ReadStream)
    const events: string[] = []
    const off = mouse.subscribe(event => events.push(event.kind))
    let text = ''
    mouse.stdin.on('data', chunk => { text += String(chunk) })
    source.write('hi\x1b[<0;1;1M\x1b[<0;1;1m')
    await new Promise(resolve => setImmediate(resolve))
    expect(text).toBe('hi')
    expect(events).toEqual(['press', 'release'])
    expect(mouse.stdin.isTTY).toBe(true)
    mouse.stdin.setRawMode(true)
    expect(source.setRawMode).toHaveBeenCalledWith(true)
    off(); mouse.close()
    source.write('\x1b[<0;1;1M')
    await new Promise(resolve => setImmediate(resolve))
    expect(events).toHaveLength(2)
  })

  it('turns on click and wheel reporting in SGR form and turns it back off', () => {
    expect(MOUSE_ON).toBe('\x1b[?1000h\x1b[?1006h')
    expect(MOUSE_OFF).toBe('\x1b[?1006l\x1b[?1000l')
  })
})
