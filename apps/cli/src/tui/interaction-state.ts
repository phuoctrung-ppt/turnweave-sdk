export function wrapIndex(index: number, delta: number, count: number): number {
  return count ? (index + delta + count) % count : 0
}

export function movePage(page: number, totalPages: number, delta: number): number {
  return Math.max(1, Math.min(totalPages, page + delta))
}

export function moveColumn(column: number, lastColumn: number, direction: -1 | 1): number {
  return Math.max(0, Math.min(lastColumn, column + direction))
}
