import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { createGateway, type ProviderAdapter, type ToolResult } from '@turnweave/gateway'
import { VERSION, mcpTool, parseServers, requestServer } from '../src/index.ts'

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
