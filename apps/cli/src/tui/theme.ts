import { settings } from '@turnweave/coding'

const enabled = process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb'

export type ThemeName = 'clay' | 'nord' | 'catppuccin' | 'dracula'

export interface ThemePalette {
  accent: string | undefined
  info: string | undefined
  success: string | undefined
  warning: string | undefined
  danger: string | undefined
  muted: string | undefined
}

const PALETTES: Record<ThemeName, Omit<ThemePalette, never> & { accent: string; info: string; success: string; warning: string; danger: string; muted: string }> = {
  clay: { accent: '#D97757', info: 'cyan', success: 'green', warning: 'yellow', danger: 'red', muted: 'gray' },
  nord: { accent: '#88C0D0', info: 'cyan', success: 'green', warning: 'yellow', danger: 'red', muted: 'gray' },
  catppuccin: { accent: '#F5C2E7', info: 'cyan', success: 'green', warning: 'yellow', danger: 'red', muted: 'gray' },
  dracula: { accent: '#BD93F9', info: 'cyan', success: 'green', warning: 'yellow', danger: 'red', muted: 'gray' },
}

const KEYS: (keyof ThemePalette)[] = ['accent', 'info', 'success', 'warning', 'danger', 'muted']

export function resolveTheme(theme?: string): ThemePalette {
  const name = (['clay', 'nord', 'catppuccin', 'dracula'].includes(theme ?? '') ? theme : 'clay') as ThemeName
  const base = PALETTES[name] ?? PALETTES.clay
  if (!enabled) {
    return { accent: undefined, info: undefined, success: undefined, warning: undefined, danger: undefined, muted: undefined }
  }
  return { ...base }
}

export const resolvePalette = resolveTheme
export const getTheme = resolveTheme
export const getPalette = resolveTheme
export const themePalette = resolveTheme

export function colorEnabled(): boolean {
  return enabled
}

export function screenReaderEnabled(): boolean {
  return process.env.INK_SCREEN_READER === 'true' || settings.ui.screenReader || process.env.TERM === 'dumb'
}

const handler: ProxyHandler<ThemePalette> = {
  get(_target, prop) {
    if (typeof prop === 'symbol') return undefined
    const palette = resolveTheme(settings.ui?.theme)
    return palette[prop as keyof ThemePalette]
  },
  ownKeys() {
    return KEYS
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (typeof prop !== 'string' || !KEYS.includes(prop as keyof ThemePalette)) return undefined
    return { value: resolveTheme(settings.ui?.theme)[prop as keyof ThemePalette], writable: false, enumerable: true, configurable: true }
  },
}

export const TUI_COLORS = new Proxy({} as ThemePalette, handler)
