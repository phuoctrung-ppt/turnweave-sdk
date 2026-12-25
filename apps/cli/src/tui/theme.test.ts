import { afterEach, expect, it, vi } from 'vitest'
import { settings } from '@turnweave/coding/config/settings.js'
import { screenReaderEnabled } from './theme.js'

const previous = settings.ui.screenReader
afterEach(() => { settings.ui.screenReader = previous; vi.unstubAllEnvs() })
it('uses screen reader settings and ignores the legacy application environment variable', () => {
  vi.stubEnv('INK_SCREEN_READER', '')
  vi.stubEnv('TERM', 'xterm')
  vi.stubEnv('CODING_AGENT_SCREEN_READER', '1')
  settings.ui.screenReader = false
  expect(screenReaderEnabled()).toBe(false)
  settings.ui.screenReader = true
  expect(screenReaderEnabled()).toBe(true)
})
it('preserves terminal and Ink accessibility signals', () => {
  settings.ui.screenReader = false
  vi.stubEnv('INK_SCREEN_READER', 'true')
  expect(screenReaderEnabled()).toBe(true)
  vi.stubEnv('INK_SCREEN_READER', '')
  vi.stubEnv('TERM', 'dumb')
  expect(screenReaderEnabled()).toBe(true)
})
