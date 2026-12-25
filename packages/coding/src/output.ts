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
