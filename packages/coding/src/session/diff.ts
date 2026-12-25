import { createTwoFilesPatch } from 'diff'
import { DIFF_MESSAGES } from '../messages/cli.js'

export type DiffLine =
  | { kind: 'add' | 'remove' | 'context' | 'hunk' | 'note'; text: string }

export function buildDiffLines(
  path: string,
  oldText: string,
  newText: string,
  options: { maxLines?: number } = {},
): DiffLine[] {
  const maxLines = options.maxLines ?? 200
  const patch = createTwoFilesPatch(path, path, oldText, newText, 'current', 'new')
  const raw = patch.split('\n')
  const start = raw.findIndex(line => line.startsWith('@@'))
  if (start === -1) return []

  const lines: DiffLine[] = []
  for (const line of raw.slice(start)) {
    if (line === '' || line.startsWith('\\')) continue
    if (line.startsWith('@@')) lines.push({ kind: 'hunk', text: line })
    else if (line.startsWith('+')) lines.push({ kind: 'add', text: line.slice(1) })
    else if (line.startsWith('-')) lines.push({ kind: 'remove', text: line.slice(1) })
    else lines.push({ kind: 'context', text: line.slice(1) })
  }

  if (lines.length <= maxLines) return lines
  const hidden = lines.length - maxLines
  return [...lines.slice(0, maxLines), { kind: 'note', text: DIFF_MESSAGES.moreLines(hidden) }]
}

export function countChanges(lines: DiffLine[]): { added: number; removed: number } {
  return {
    added: lines.filter(line => line.kind === 'add').length,
    removed: lines.filter(line => line.kind === 'remove').length,
  }
}
