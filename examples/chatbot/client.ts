type ChatEvent =
  | { type: 'text-delta'; text: string; round: number }
  | { type: 'tool-call'; id: string; name: string }
  | {
      type: 'tool-result'
      id: string
      name: string
      ok: boolean
      data?: unknown
    }
  | { type: 'usage'; usage: object }
  | { type: 'done' }
  | { type: 'error'; message: string }

export async function chat(
  url: string,
  token: string,
  body: { conversationId: string; message: string },
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    signal,
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
  })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buffer += value
    const parts = buffer.split('\n\n')
    buffer = parts.pop()!
    for (const part of parts) onEvent(JSON.parse(part.slice('data: '.length)))
  }
}
