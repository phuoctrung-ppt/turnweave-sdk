import type { Tool, ToolCall, Verdict } from '@turnweave/gateway'
export function parallelReads<C>(
  reader: Tool<C>,
  authorize: (call: ToolCall, tool: Tool<C>, context: C, signal: AbortSignal) => Promise<Verdict>,
): Tool<C> {
  return {
    name: 'read_files',
    effect: 'read',
    description: 'Read 2 to 4 independent workspace files in parallel. Use read_file for ranges.',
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
          return (typeof result === 'string' ? result : result.content).slice(0, 7000)
        }),
      )
      signal.throwIfAborted()
      return JSON.stringify(
        results.map((result, i) => ({
          path: paths[i],
          content: result.status === 'fulfilled' ? result.value : 'Read failed',
        })),
      )
    },
  }
}
