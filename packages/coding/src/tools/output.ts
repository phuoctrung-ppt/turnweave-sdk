/** Room that is kept for the note about what is missing. */
export const NOTE_BYTES = 200

/** As many of the lines as fit, from the first on. */
export function fitting(lines: readonly string[], maxBytes: number, maxLines = Infinity): string[] {
  let bytes = 0
  const shown: string[] = []
  for (const line of lines) {
    bytes += Buffer.byteLength(line) + 1
    if (bytes > maxBytes - NOTE_BYTES || shown.length >= maxLines) break
    shown.push(line)
  }
  return shown
}

/** The most lines of one result. */
export const MAX_LINES = 500

/** The same order on every machine. */
export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
