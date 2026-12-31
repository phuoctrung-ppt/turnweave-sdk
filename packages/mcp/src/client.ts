import { homedir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { Server } from './config.ts'

/** That of the package. A test compares them. */
export const VERSION = '0.3.2'
const MAX_CHARS = 30_000
/** The model must not take a part for the whole. */
const cut = (text: string) =>
  text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) + `\n[Cut: the first ${MAX_CHARS} of ${text.length} characters are shown.]` : text

const requestOptions = (signal: AbortSignal) => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })

function connection(server: Server) {
  const transport = new StdioClientTransport({ ...server, cwd: homedir(), stderr: 'ignore' })
  const client = new Client({ name: 'turnweave-mcp', version: VERSION })
  return { client, transport }
}

async function request(client: Client, signal: AbortSignal, name?: string, args: Record<string, unknown> = {}) {
  const options = requestOptions(signal)
  if (!name) {
    const { tools } = await client.listTools({}, options)
    return {
      content: cut(
        JSON.stringify(
          tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          null,
          2,
        ),
      ),
    }
  }
  const result = await client.callTool({ name, arguments: args }, undefined, options)
  return { content: cut(JSON.stringify(result.structuredContent ?? result.content ?? [])), isError: !!result.isError }
}

/** The original one-shot API. Each request gets its own process. */
export async function requestServer(server: Server, signal: AbortSignal, name?: string, args: Record<string, unknown> = {}) {
  signal.throwIfAborted()
  const { client, transport } = connection(server)
  try {
    await client.connect(transport, requestOptions(signal))
    return await request(client, signal, name, args)
  } finally {
    await transport.close()
  }
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

/** All tools of a server for the host, uncut and from every page, within 30 seconds. The texts come from the server, so do not trust them. */
export async function listTools(server: Server, signal: AbortSignal): Promise<McpToolInfo[]> {
  signal.throwIfAborted()
  const { client, transport } = connection(server)
  const options = requestOptions(signal)
  const all: McpToolInfo[] = []
  try {
    await client.connect(transport, options)
    let cursor: string | undefined
    do {
      const { tools, nextCursor } = await client.listTools({ cursor }, options)
      all.push(...tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })))
      cursor = nextCursor
    } while (cursor)
    return all
  } finally {
    await transport.close()
  }
}

/** A host-owned stdio connection. Do not share it across users or concurrent turns. */
export interface McpSession {
  request(signal: AbortSignal, name?: string, args?: Record<string, unknown>): ReturnType<typeof request>
  close(): Promise<void>
}

/** Open once for servers that need state across calls. Close it when the host is done. */
export async function openMcpSession(server: Server, signal: AbortSignal): Promise<McpSession> {
  signal.throwIfAborted()
  const { client, transport } = connection(server)
  let closed = false
  let busy = false
  let closing: Promise<void> | undefined
  const close = () => {
    if (!closing) {
      closed = true
      closing = transport.close()
    }
    return closing
  }
  client.onclose = () => {
    closed = true
  }
  try {
    await client.connect(transport, requestOptions(signal))
    signal.throwIfAborted()
  } catch (error) {
    await close()
    throw error
  }
  return {
    async request(signal, name, args) {
      if (closed) throw new Error('MCP session is closed')
      signal.throwIfAborted()
      if (busy) throw new Error('MCP session is busy')
      busy = true
      try {
        return await request(client, signal, name, args)
      } catch (error) {
        // A JSON-RPC error from a live server does not invalidate its session state.
        if (
          closed ||
          signal.aborted ||
          !(error instanceof McpError) ||
          error.code === ErrorCode.RequestTimeout ||
          error.code === ErrorCode.ConnectionClosed
        )
          await close()
        throw error
      } finally {
        busy = false
      }
    },
    close,
  }
}
