import type { Tool, ToolCall, Verdict } from '@turnweave/gateway'
/**
 * `read_files`: up to four calls of `reader` at once, each allowed or denied on its own. The results are joined, so give it a reader with a
 * quarter of the room. That one says itself what it has left out.
 */
export function parallelReads<C>(
  reader: Tool<C>,
  authorize: (call: ToolCall, tool: Tool<C>, context: C, signal: AbortSignal) => Promise<Verdict>,
): Tool<C> {
  return {
    name: 'read_files',
    effect: 'read',
    description: 'Read 2 to 4 independent workspace files in parallel. A long file is shown up to a line that is named at its end: read on from there with read_file.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          maxItems: 4,
        },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    async execute(input, context, signal, meta) {
      const paths = input.paths
      if (!Array.isArray(paths) || paths.length < 2 || paths.length > 4 || paths.some((p) => typeof p !== 'string'))
        throw Error('Expected 2–4 paths')
      const results = await Promise.allSettled(
        paths.map(async (path, i) => {
          const call = {
            id: 'batch-' + i,
            name: reader.name,
            arguments: { path },
          }
          const verdict = await authorize(call, reader, context, signal)
          if (verdict !== 'allow') return 'Access denied'
          signal.throwIfAborted()
          const result = await reader.execute(call.arguments, context, signal, meta)
          return typeof result === 'string' ? result : result.content
        }),
      )
      signal.throwIfAborted()
      return results
        .map((result, i) => {
          const content = result.status === 'fulfilled' ? result.value : 'Read failed'
          return content.startsWith('=== ') ? content : `=== ${paths[i]} ===\n${content}`
        })
        .join('\n\n')
    },
  }
}
