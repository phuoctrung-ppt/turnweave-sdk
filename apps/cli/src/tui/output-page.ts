import stringWidth from 'string-width'

/** Codepoint offset that leaves each line's suffix within the terminal width. */
export function outputEndColumn(lines: string[], width: number): number {
  return Math.max(0, ...lines.map(line => {
    const chars = Array.from(line)
    let column = chars.length, used = 0
    while (column > 0) {
      const nextWidth = stringWidth(chars[column - 1])
      if (used + nextWidth > width) break
      used += nextWidth
      column--
    }
    return column
  }))
}

export function outputPage(output: string, query: string, requestedPage: number, requestedSize: number) {
  const size = Math.max(1, Math.floor(requestedSize) || 1)
  const matching = output.split('\n').filter(line => !query || line.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  const totalPages = Math.max(1, Math.ceil(matching.length / size))
  const page = Math.max(1, Math.min(totalPages, Math.floor(requestedPage) || 1))
  return { page, totalPages, totalLines: matching.length, lines: matching.slice((page - 1) * size, page * size) }
}
