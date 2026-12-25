import { readFileSync } from 'node:fs'

/**
 * Package version, read once from package.json. Both src/ (tsx) and dist/
 * (published) sit one level below the package root.
 */
export const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version
