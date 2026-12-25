/** Settles like `work`, or rejects as soon as `signal` aborts, for work that does not listen to it. */
export function abortable<T>(work: T | PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    // Also when aborted already: a rejection of the work must find a handler.
    Promise.resolve(work)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

/** Reads a stream until `signal` aborts, and closes it in any case. */
export async function* untilAborted<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]()
  let finished = false
  try {
    for (;;) {
      const next = await abortable(iterator.next(), signal)
      if (next.done) {
        finished = true
        return
      }
      yield next.value
    }
  } finally {
    if (!finished) {
      const closing = Promise.resolve(iterator.return?.()).catch(() => {})
      // A source that ignores the signal may never close.
      if (!signal.aborted) await closing
    }
  }
}

export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await abortable(
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, ms)
      }),
      signal,
    )
  } finally {
    clearTimeout(timer)
  }
}

/** A signal that aborts with `signal`, or with `reason` once the time is up. `clear` ends the timer. */
export function timeLimit(ms: number, reason: () => Error, signal?: AbortSignal): { signal: AbortSignal; expired: () => boolean; clear: () => void } {
  const limit = new AbortController()
  const timer = setTimeout(() => limit.abort(reason()), ms)
  return {
    signal: signal ? AbortSignal.any([signal, limit.signal]) : limit.signal,
    // Whichever came first counts: after an abort of the host the time does not matter.
    expired: () => limit.signal.aborted && !signal?.aborted,
    clear: () => clearTimeout(timer),
  }
}
