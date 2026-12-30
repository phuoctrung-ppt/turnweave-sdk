import { homedir } from 'node:os'
import type { Server } from './config.ts'

/** That of the package. A test compares them. */
export const VERSION = '0.2.0'
const MAX_CHARS = 30_000
/** The model must not take a part for the whole. */
const cut = (text: string) =>
  text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) + `\n[Cut: the first ${MAX_CHARS} of ${text.length} characters are shown.]` : text

export async function requestServer(server: Server, signal: AbortSignal, name?: string, args: Record<string, unknown> = {}) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
  ])
  signal.throwIfAborted()
  const transport = new StdioClientTransport({
    ...server,
    cwd: homedir(),
    stderr: 'ignore',
  })
  const client = new Client({ name: 'turnweave-mcp', version: VERSION })
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  }
  try {
    await client.connect(transport, options)
    if (!name) {
      const { tools } = await client.listTools({}, options)
      return {
        content: cut(
          JSON.stringify(
            tools.map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema,
            })),
            null,
            2,
          ),
        ),
      }
    }
    const result = await client.callTool({ name, arguments: args }, undefined, options)
    return {
      content: cut(JSON.stringify(result.structuredContent ?? result.content ?? [])),
      isError: !!result.isError,
    }
  } finally {
    await transport.close()
  }
}
