import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { createGateway, type ProviderAdapter, type ToolResult } from '@turnweave/gateway'
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js'
import { VERSION, listTools, mcpTool, openMcpSession, parseServers, requestServer } from '../src/index.ts'

const parse = (servers: object) => parseServers(JSON.stringify({ mcpServers: servers }))
const servers = parse({ local: { command: process.execPath, args: [fileURLToPath(new URL('fixture.cjs', import.meta.url))] } })
const { signal } = new AbortController()
const call = (tool: string, args: object) =>
  mcpTool(servers).execute({ server: 'local', tool, args: JSON.stringify(args) }, undefined, signal, {
    callId: 'c',
    operationKey: 'k',
  }) as Promise<ToolResult>

it('requires approval even to list tools through the gateway', async () => {
  const execute = vi.fn(mcpTool(servers).execute)
  const provider: ProviderAdapter = {
    async *stream() {
      yield { type: 'tool-call-delta', id: 'a', name: 'mcp', argumentsDelta: '{"server":"local"}' }
      yield { type: 'end' }
    },
  }
  const ai = createGateway({ model: 'm', provider, tools: [{ ...mcpTool(servers), execute }], authorize: () => 'ask' })
  const result = await ai.run({ messages: [{ role: 'user', content: 'List tools' }], context: undefined })
  expect(result).toMatchObject({ type: 'suspended', pending: [{ id: 'a', name: 'mcp', reason: 'approval' }] })
  expect(execute).not.toHaveBeenCalled()
})

it('requires absolute executables and registers an effectful tool', () => {
  expect(() => parse({ test: { command: 'node' } })).toThrow()
  expect(mcpTool(servers).effect).toBe('write')
})

it('lists the tools of a server and calls one', async () => {
  expect((await requestServer(servers.get('local')!, signal)).content).toContain('"echo"')
  expect(await call('echo', { value: 'hello' })).toMatchObject({ content: expect.stringContaining('hello'), isError: false })
  expect(await call('fail', {})).toMatchObject({ content: expect.stringContaining('no such order'), isError: true })
})

it('lists all tools as data, from every page and uncut', async () => {
  const local = servers.get('local')!
  expect(await listTools(local, signal)).toEqual([{ name: 'echo', inputSchema: { type: 'object' } }])
  const tools = await listTools({ ...local, args: [...local.args, '', 'three'] }, signal)
  expect(tools).toHaveLength(90)
  expect(tools.at(-1)).toEqual({ name: 'tool_2_29', description: 'd'.repeat(700), inputSchema: { type: 'object' } })
  expect(JSON.stringify(tools).length).toBeGreaterThan(30_000)
})

it('stops listing when cancelled, also from a server that never ends', async () => {
  const controller = new AbortController()
  const local = servers.get('local')!
  const pending = listTools({ ...local, args: [...local.args, '', 'endless'] }, controller.signal)
  setTimeout(() => controller.abort(), 300)
  await expect(pending).rejects.toThrow()
})

it('cancels a pending call', async () => {
  const controller = new AbortController()
  const pending = requestServer(servers.get('local')!, controller.signal, 'hang')
  setTimeout(() => controller.abort(), 200)
  await expect(pending).rejects.toThrow()
})

it('closes local transports after success, protocol failure and cancellation', async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), 'tw-mcp-cleanup-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  for (const [name, cancel] of [
    ['echo', false],
    ['protocol-error', false],
    ['hang', true],
  ] as const) {
    const pidFile = join(directory, name)
    const server = { ...servers.get('local')!, args: [...servers.get('local')!.args, pidFile] }
    const controller = new AbortController()
    const pending = requestServer(server, controller.signal, name, { value: 'ok' })
    if (cancel) setTimeout(() => controller.abort(), 200)
    if (name === 'echo') await expect(pending).resolves.toMatchObject({ isError: false })
    else await expect(pending).rejects.toThrow()
    expect(existsSync(pidFile)).toBe(true)
    const pid = Number(await readFile(pidFile, 'utf8'))
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 })
  }
})

it('keeps server state only in an explicitly opened session and closes its process', async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), 'tw-mcp-session-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const pidFile = join(directory, 'pid')
  const server = { ...servers.get('local')!, args: [...servers.get('local')!.args, pidFile] }
  const session = await openMcpSession(server, signal)
  const pid = Number(await readFile(pidFile, 'utf8'))
  try {
    expect((await session.request(signal, 'counter')).content).toContain('1')
    expect((await session.request(signal, 'counter')).content).toContain('2')
    expect((await requestServer(server, signal, 'counter')).content).toContain('1')
    expect((await session.request(signal)).content).toContain('echo')
    expect(() => process.kill(pid, 0)).not.toThrow()
  } finally {
    await session.close()
  }
  await session.close()
  await expect(session.request(signal, 'counter')).rejects.toThrow('closed')
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 })
})

it('keeps a live session after a JSON-RPC error but closes it after cancellation', async () => {
  const session = await openMcpSession(servers.get('local')!, signal)
  try {
    expect((await session.request(signal, 'counter')).content).toContain('1')
    await expect(session.request(signal, 'unknown-tool')).rejects.toMatchObject({ code: -32602 })
    expect((await session.request(signal, 'counter')).content).toContain('2')
    await expect(session.request(signal, 'protocol-error')).rejects.toMatchObject({ code: -32603 })
    expect((await session.request(signal, 'counter')).content).toContain('3')
    const controller = new AbortController()
    const pending = session.request(controller.signal, 'hang')
    await expect(session.request(signal, 'counter')).rejects.toThrow('busy')
    controller.abort()
    await expect(pending).rejects.toThrow()
    await expect(session.request(signal, 'counter')).rejects.toThrow('closed')
  } finally {
    await session.close()
  }
})

it('closes a session when the server disconnects', async () => {
  const session = await openMcpSession(servers.get('local')!, signal)
  try {
    await expect(session.request(signal, 'disconnect')).rejects.toMatchObject({ code: ErrorCode.ConnectionClosed })
    await expect(session.request(signal, 'counter')).rejects.toThrow('closed')
  } finally {
    await session.close()
  }
})

it('closes a session on an MCP request timeout', async () => {
  const session = await openMcpSession(servers.get('local')!, signal)
  const nativeTimeout = AbortSignal.timeout
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => nativeTimeout(10))
  try {
    await expect(session.request(signal, 'hang')).rejects.toMatchObject({ code: ErrorCode.RequestTimeout })
    await expect(session.request(signal, 'counter')).rejects.toThrow('closed')
  } finally {
    timeout.mockRestore()
    await session.close()
  }
})

it('closes a session while a request is pending', async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), 'tw-mcp-pending-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const pidFile = join(directory, 'pid')
  const server = { ...servers.get('local')!, args: [...servers.get('local')!.args, pidFile] }
  const session = await openMcpSession(server, signal)
  const pid = Number(await readFile(pidFile, 'utf8'))
  const pending = session.request(signal, 'hang')
  const failure = expect(pending).rejects.toThrow()
  await session.close()
  await failure
  await expect(session.request(signal, 'counter')).rejects.toThrow('closed')
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 })
})

it('still requires approval through the gateway with a session', async () => {
  const session = await openMcpSession(servers.get('local')!, signal)
  try {
    const execute = vi.fn(mcpTool(servers, () => session).execute)
    const provider: ProviderAdapter = {
      async *stream({ messages }) {
        if (messages.at(-1)?.role === 'user')
          yield { type: 'tool-call-delta', id: 'a', name: 'mcp', argumentsDelta: '{"server":"local","tool":"counter"}' }
        else yield { type: 'text-delta', text: 'Done' }
        yield { type: 'end' }
      },
    }
    const ai = createGateway({ model: 'm', provider, tools: [{ ...mcpTool(servers, () => session), execute }], authorize: () => 'ask' })
    const result = await ai.run({ messages: [{ role: 'user', content: 'Count' }], context: undefined })
    expect(result).toMatchObject({ type: 'suspended', pending: [{ reason: 'approval' }] })
    if (result.type !== 'suspended') throw Error('Expected approval')
    expect(execute).not.toHaveBeenCalled()
    expect((await session.request(signal, 'counter')).content).toContain('1')
    const resumed = await ai.run({ state: result.state, decisions: [{ callId: 'a', type: 'approve' }], context: undefined })
    expect(execute).toHaveBeenCalledOnce()
    expect(resumed.type).toBe('done')
    expect((await session.request(signal, 'counter')).content).toContain('3')
  } finally {
    await session.close()
  }
})

it('uses a 30-second timeout for server requests', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  try {
    await requestServer(servers.get('local')!, signal)
    expect(timeout).toHaveBeenCalledWith(30_000)
  } finally {
    timeout.mockRestore()
  }
})

it('says when a long result was cut', async () => {
  const { content } = await call('echo', { value: '', length: 40_000 })
  expect(content.length).toBeLessThan(30_200)
  expect(content).toMatch(/\[Cut: the first 30000 of 400\d\d characters are shown\.\]$/)
})

it('tells servers the version of the package', () => {
  expect(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version).toBe(VERSION)
})
