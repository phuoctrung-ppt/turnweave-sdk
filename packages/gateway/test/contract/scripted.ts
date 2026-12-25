import type { ModelEvent, ModelRequest, ProviderAdapter } from '@turnweave/gateway'

export type Round = readonly ModelEvent[] | ((request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>)

/** Plays one round per model request and keeps a copy of every request, as it was when it was sent. */
export class ScriptedProvider implements ProviderAdapter {
  readonly requests: ModelRequest[] = []
  /** Rounds whose iterator was closed or read to its end. */
  closed = 0

  constructor(private readonly rounds: readonly Round[]) {}

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const round = this.rounds[this.requests.length]
    this.requests.push(structuredClone(request))
    if (!round) throw new Error(`No round ${this.requests.length} in the script`)
    try {
      if (typeof round === 'function') yield* round(request, signal)
      else for (const event of round) yield structuredClone(event)
    } finally {
      this.closed++
    }
  }
}

export const text = (value: string): ModelEvent => ({ type: 'text-delta', text: value })
export const end: ModelEvent = { type: 'end' }

/** One call, its arguments cut into the given pieces. The first piece carries the name. */
export function call(id: string, name: string, ...pieces: string[]): ModelEvent[] {
  return pieces.map((argumentsDelta, index) => ({ type: 'tool-call-delta', id, ...(index === 0 && { name }), argumentsDelta }))
}

export async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const seen: T[] = []
  for await (const event of events) seen.push(event)
  return seen
}

/** What arrived before the stream failed, and why it did. */
export async function failure<T>(events: AsyncIterable<T>): Promise<{ seen: T[]; error: Error }> {
  const seen: T[] = []
  try {
    for await (const event of events) seen.push(event)
  } catch (error) {
    return { seen, error: error as Error }
  }
  throw new Error('Expected the stream to fail')
}
