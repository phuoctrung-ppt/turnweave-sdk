/** Interrupt the wait even when a provider/tool ignores its cancellation signal. */
export function interruptible<T>(promise: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason ?? new Error('Aborted'))
    if (signal.aborted) { Promise.resolve(promise).catch(() => undefined); aborted(); return }
    signal.addEventListener('abort', aborted, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}
