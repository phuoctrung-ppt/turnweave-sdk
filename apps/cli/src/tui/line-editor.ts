// The cursor is counted in code points (not UTF-16 units) so accented characters are never split.
// Multi-line support: value may contain '\n'; cursor is a code-point index over the whole text.

export interface LineState {
  value: string
  /** Code-point offset from the start of the text; ranges from 0 to the text length. */
  cursor: number
}

function charsOf(value: string): string[] {
  return Array.from(value)
}

function clampCursor(value: string, cursor: number): number {
  const len = charsOf(value).length
  if (Number.isNaN(cursor)) return len
  return Math.max(0, Math.min(len, cursor))
}

export function startAt(value: string): LineState {
  return { value, cursor: charsOf(value).length }
}

export function insert(state: LineState, text: string): LineState {
  const chars = charsOf(state.value)
  const inserted = charsOf(text.replace(/\r\n?/g, '\n'))
  const cursor = clampCursor(state.value, state.cursor)
  return { value: chars.slice(0, cursor).concat(inserted, chars.slice(cursor)).join(''), cursor: cursor + inserted.length }
}

export function backspace(state: LineState): LineState {
  const cursor = clampCursor(state.value, state.cursor)
  if (cursor === 0) return { value: state.value, cursor }
  const chars = charsOf(state.value)
  chars.splice(cursor - 1, 1)
  return { value: chars.join(''), cursor: cursor - 1 }
}

export function deleteForward(state: LineState): LineState {
  const cursor = clampCursor(state.value, state.cursor)
  const chars = charsOf(state.value)
  if (cursor >= chars.length) return { value: state.value, cursor }
  chars.splice(cursor, 1)
  return { value: chars.join(''), cursor }
}

export function moveLeft(state: LineState): LineState {
  const cursor = clampCursor(state.value, state.cursor)
  return { ...state, value: state.value, cursor: Math.max(0, cursor - 1) }
}

export function moveRight(state: LineState): LineState {
  const chars = charsOf(state.value)
  const cursor = clampCursor(state.value, state.cursor)
  return { ...state, value: state.value, cursor: Math.min(chars.length, cursor + 1) }
}

/** (start, end) bounds of the current line containing the cursor. end points at '\n' or the end of the text. */
function currentLineBounds(chars: string[], cursor: number): { start: number; end: number } {
  let start = cursor
  while (start > 0 && chars[start - 1] !== '\n') start -= 1
  let end = cursor
  while (end < chars.length && chars[end] !== '\n') end += 1
  return { start, end }
}

export function lineStart(state: LineState): LineState {
  const chars = charsOf(state.value)
  const cursor = clampCursor(state.value, state.cursor)
  const { start } = currentLineBounds(chars, cursor)
  return { value: state.value, cursor: start }
}

export function lineEnd(state: LineState): LineState {
  const chars = charsOf(state.value)
  const cursor = clampCursor(state.value, state.cursor)
  const { end } = currentLineBounds(chars, cursor)
  return { value: state.value, cursor: end }
}

export function moveUp(state: LineState): LineState {
  const chars = charsOf(state.value)
  const cursor = clampCursor(state.value, state.cursor)
  const { start } = currentLineBounds(chars, cursor)
  if (start === 0) return { value: state.value, cursor } // already on the first line
  const column = cursor - start
  const prevLineEnd = start - 1 // position of the previous line's '\n'
  let prevLineStart = prevLineEnd
  while (prevLineStart > 0 && chars[prevLineStart - 1] !== '\n') prevLineStart -= 1
  const prevLineLength = prevLineEnd - prevLineStart
  const newColumn = Math.min(column, prevLineLength)
  return { value: state.value, cursor: prevLineStart + newColumn }
}

export function moveDown(state: LineState): LineState {
  const chars = charsOf(state.value)
  const cursor = clampCursor(state.value, state.cursor)
  const { start, end } = currentLineBounds(chars, cursor)
  if (end >= chars.length) return { value: state.value, cursor } // already on the last line
  const column = cursor - start
  const nextLineStart = end + 1
  let nextLineEnd = nextLineStart
  while (nextLineEnd < chars.length && chars[nextLineEnd] !== '\n') nextLineEnd += 1
  const nextLineLength = nextLineEnd - nextLineStart
  const newColumn = Math.min(column, nextLineLength)
  return { value: state.value, cursor: nextLineStart + newColumn }
}

export function insertNewline(state: LineState): LineState {
  return insert(state, '\n')
}

/** Split the line around the cursor for rendering; the character at the cursor is a space when the cursor is at the end. */
export function parts(state: LineState): { before: string; at: string; after: string } {
  const chars = charsOf(state.value)
  const cursor = clampCursor(state.value, state.cursor)
  return {
    before: chars.slice(0, cursor).join(''),
    at: chars[cursor] ?? ' ',
    after: chars.slice(cursor + 1).join(''),
  }
}
