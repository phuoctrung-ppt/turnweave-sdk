export interface CommandChoice {
  name: string
  description: string
  kind: 'builtin' | 'workflow' | 'agent'
}

const MAX_HISTORY = 200

function isSubsequence(query: string, text: string): boolean {
  let matched = 0
  for (const char of text) {
    if (char === query[matched]) matched++
  }
  return matched === query.length
}

function score(query: string, choice: CommandChoice, descriptions: boolean): number {
  const name = choice.name.toLocaleLowerCase()
  if (query === '') return 0
  if (name === query) return 1000
  if (name.startsWith(query)) return 500
  if (name.includes(query)) return 250
  if (isSubsequence(query, name)) return Math.max(130, 200 - name.length)
  const description = choice.description.toLocaleLowerCase()
  if (descriptions && description.includes(query)) return 120
  if (descriptions && isSubsequence(query, `${name} ${description}`)) return 60
  return -1
}

function ranked(query: string, choices: readonly CommandChoice[], descriptions: boolean): CommandChoice[] {
  const normalized = query.trim().replace(/^[/@]/, '').toLocaleLowerCase()
  return choices.map((choice, index) => ({ choice, index, score: score(normalized, choice, descriptions) }))
    .filter(item => item.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(item => item.choice)
}

/** Slash completion only; ordinary prompts never participate. */
export function commandSuggestions(input: string, choices: readonly CommandChoice[]): CommandChoice[] {
  return input.startsWith('/') && !/\s/.test(input) ? ranked(input, choices, false) : []
}

/** @agent completion; stops once the user starts typing the task after the agent name. */
export function agentSuggestions(input: string, choices: readonly CommandChoice[]): CommandChoice[] {
  return input.startsWith('@') && !/\s/.test(input) ? ranked(input, choices, false) : []
}

/** Explicit palette search also matches descriptions and requires no slash. */
export function paletteSuggestions(query: string, choices: readonly CommandChoice[]): CommandChoice[] {
  return ranked(query, choices, true)
}

/** History of sent inputs; ↑ moves back in time, ↓ moves forward and finally restores the draft being typed. */
export class InputHistory {
  private readonly items: string[] = []
  private cursor: number | undefined
  private draft = ''

  record(text: string): void {
    this.reset()
    if (text.trim() === '' || this.items.at(-1) === text) return
    this.items.push(text)
    if (this.items.length > MAX_HISTORY) this.items.shift()
  }

  restore(items: unknown): void {
    this.reset()
    this.items.length = 0
    if (!Array.isArray(items)) return
    const valid = items.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    const capped = valid.slice(-MAX_HISTORY)
    this.items.push(...capped)
  }

  /**
   * Put history loaded from disk before the entries of this session without
   * disturbing an in-progress ↑/↓ navigation: the cursor keeps pointing at the
   * same entry.
   */
  mergeLoaded(items: unknown): void {
    if (!Array.isArray(items)) return
    const loaded = items.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    if (loaded.length === 0) return
    // Drop a loaded tail that repeats the first entry of this session.
    if (loaded.at(-1) === this.items[0]) loaded.pop()
    this.items.unshift(...loaded)
    if (this.cursor !== undefined) this.cursor += loaded.length
    const overflow = this.items.length - MAX_HISTORY
    if (overflow > 0) {
      this.items.splice(0, overflow)
      if (this.cursor !== undefined) this.cursor = Math.max(0, this.cursor - overflow)
    }
  }

  entries(): string[] {
    return [...this.items]
  }

  previous(current: string): string | undefined {
    if (this.items.length === 0) return undefined
    if (this.cursor === undefined) {
      this.draft = current
      this.cursor = this.items.length
    }
    if (this.cursor === 0) return undefined
    this.cursor -= 1
    return this.items[this.cursor]
  }

  next(): string | undefined {
    if (this.cursor === undefined) return undefined
    this.cursor += 1
    if (this.cursor >= this.items.length) {
      const draft = this.draft
      this.reset()
      return draft
    }
    return this.items[this.cursor]
  }

  reset(): void {
    this.cursor = undefined
    this.draft = ''
  }
}
