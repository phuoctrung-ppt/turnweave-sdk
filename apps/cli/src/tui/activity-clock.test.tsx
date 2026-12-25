import { PassThrough } from 'node:stream'
import { render } from 'ink'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ActivityClock } from './activity-clock.js'
import { LiveArea } from './views.js'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })
function mount(active: boolean) {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 30, isTTY: false })
  const stdin = Object.assign(new PassThrough(), { isTTY: false, setRawMode: () => undefined })
  const children = <LiveArea streaming="" running={Array.from({ length: 10 }, (_, i) => ({ id: String(i), name: 'read_file', summary: 'a.ts', startedAt: 1 }))} />
  const ui = render(<ActivityClock active={active}>{children}</ActivityClock>, { stdin, stdout, debug: true, patchConsole: false })
  return { ui, children }
}
describe('activity redraw', () => {
  it('shares one clock across many tool rows and stops it when idle', async () => {
    vi.stubEnv('TERM', 'xterm'); vi.stubEnv('INK_SCREEN_READER', 'false')
    const intervals = vi.spyOn(globalThis, 'setInterval'), clear = vi.spyOn(globalThis, 'clearInterval')
    const { ui, children } = mount(true)
    try {
      await vi.waitFor(() => expect(intervals).toHaveBeenCalledTimes(1))
      ui.rerender(<ActivityClock active={false}>{children}</ActivityClock>)
      await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1))
    } finally { ui.unmount() }
  })
  it('allocates no animation timer for screen readers', async () => {
    vi.stubEnv('INK_SCREEN_READER', 'true')
    const intervals = vi.spyOn(globalThis, 'setInterval')
    const { ui } = mount(true)
    try { await ui.waitUntilRenderFlush(); expect(intervals).not.toHaveBeenCalled() } finally { ui.unmount() }
  })
})
