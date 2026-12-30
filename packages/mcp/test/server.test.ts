import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import type { ToolResult } from '@turnweave/gateway'
import { VERSION, mcpTool, parseServers, requestServer } from '../src/index.ts'

const parse = (servers: object) => parseServers(JSON.stringify({ mcpServers: servers }))
const servers = parse({ local: { command: process.execPath, args: [fileURLToPath(new URL('fixture.cjs', import.meta.url))] } })
const { signal } = new AbortController()
const call = (tool: string, args: object) =>
  mcpTool(servers).execute({ server: 'local', tool, args: JSON.stringify(args) }, undefined, signal, {
    callId: 'c',
    operationKey: 'k',
  }) as Promise<ToolResult>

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

it('says when a long result was cut', async () => {
  const { content } = await call('echo', { value: '', length: 40_000 })
  expect(content.length).toBeLessThan(30_200)
  expect(content).toMatch(/\[Cut: the first 30000 of 400\d\d characters are shown\.\]$/)
})

it('tells servers the version of the package', () => {
  expect(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version).toBe(VERSION)
})
