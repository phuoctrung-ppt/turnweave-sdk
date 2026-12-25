import { createTwoFilesPatch } from 'diff'

/** Longer comparisons are given up, since the user waits for them. */
const TIMEOUT_MS = 1_000

export interface Diff {
  /** Unified, from the first `@@` on. */
  text: string
  added: number
  removed: number
}

export function unifiedDiff(before: string, after: string): Diff {
  const patch = createTwoFilesPatch('a', 'b', before, after, undefined, undefined, { context: 3, timeout: TIMEOUT_MS })
  // Without a difference, such as for a new empty file, there is no `@@`.
  const text = patch === undefined ? wholeFile(before, after) : (/^@@[^]*/m.exec(patch)?.[0] ?? '')
  const lines = text.split('\n')
  return {
    text: text.replace(/\n$/, ''),
    added: lines.filter(line => line.startsWith('+')).length,
    removed: lines.filter(line => line.startsWith('-')).length,
  }
}

function wholeFile(before: string, after: string): string {
  const side = (sign: string, text: string) =>
    text
      ? text
          .replace(/\n$/, '')
          .split('\n')
          .map(line => sign + line)
      : []
  const [old, now] = [side('-', before), side('+', after)]
  return [`@@ -1,${old.length} +1,${now.length} @@`, ...old, ...now].join('\n')
}
