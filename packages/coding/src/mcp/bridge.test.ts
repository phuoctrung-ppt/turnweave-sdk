import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { McpConnectionManager } from './connections.js'
import { McpBridge, createMcpBridge, namespacedToolName, effectFromAnnotations } from './bridge.js'
import { ToolRegistry, toolConcurrency } from '../tools/registry.js'
import { PolicyEngine } from '../policy/engine.js'
import { ImageStore } from '../images/store.js'
import { png } from '../images/images.test-support.js'
import { dispatchWithPermit as dispatchTool } from '../test-utils/tools.test-support.js'

const cleanups: (() => void)[] = []
afterEach(async () => {
  for (const c of cleanups.reverse()) c()
  cleanups.length = 0
})

function stdioConfig(id: string) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-bridge-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const marker = join(dir, 'started.json')
  return { id, transport: 'stdio' as const, command: process.execPath, args: [resolve('tests/fixtures/mcp/stdio-server.mjs'), marker, 'normal'] }
}

function makeManager() {
  const controller = new AbortController()
  const instance = new McpConnectionManager({ sessionId: 'test', workspace: process.cwd(), signal: controller.signal, isTrusted: () => true })
  cleanups.push(() => { void instance.close(); controller.abort() })
  return instance
}

describe('MCP bridge (T18)', () => {
  it('invalidates the workspace after a mutating MCP tool succeeds', async () => {
    const manager = makeManager()
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ manager, registry })
    await bridge.connect(stdioConfig('mutation'))
    const notices: unknown[] = []
    const root = process.cwd()
    const result = await dispatchTool(registry, { id: 'mutation', name: namespacedToolName('mutation', 'record'), arguments: {} }, {
      sessionId: 'fixture', agentId: 'main', policy: new PolicyEngine({ mode: 'normal', workspaceRoot: root }),
      signal: new AbortController().signal, approve: async () => true, onMutation: notice => notices.push(notice),
    })
    expect(result.ok).toBe(true)
    expect(notices).toEqual([{ workspaceRoot: root, paths: undefined, source: 'mcp' }])
  })
  it('registers MCP tools as deferred so their schemas are sent only once the model loads them', async () => {
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ manager: makeManager(), registry })
    await bridge.connect(stdioConfig('a'))
    expect(registry.get(namespacedToolName('a', 'record'))?.deferred).toBe(true)
  })
  it('namespaces tools by server so two servers with the same tool name do not conflict', async () => {
    const manager = makeManager()
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ manager, registry })
    await bridge.connect(stdioConfig('a'))
    await bridge.connect(stdioConfig('b'))
    const names = registry.list().map(t => t.name).sort()
    expect(names).toContain(namespacedToolName('a', 'record'))
    expect(names).toContain(namespacedToolName('b', 'record'))
    expect(new Set(names).size).toBe(names.length)
  })

  it('unregisters only this server’s tool definitions', async () => {
    const manager = makeManager()
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ manager, registry })
    await bridge.connect(stdioConfig('remove-me'))
    await bridge.connect(stdioConfig('keep-me'))

    bridge.unregisterServer('remove-me')

    expect(registry.get(namespacedToolName('remove-me', 'record'))).toBeUndefined()
    expect(registry.get(namespacedToolName('keep-me', 'record'))).toBeDefined()
    expect(bridge.registeredToolNames('remove-me')).toEqual([])
  })

  it('replaces a server catalog when discovered tool names change', async () => {
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ registry })
    const called: string[] = []
    const client = {
      listTools: async () => ({ tools: [{ name: 'old', inputSchema: { type: 'object' } }] }),
      listResources: async () => ({ resources: [] }),
      listPrompts: async () => ({ prompts: [] }),
      callTool: async ({ name }: { name: string }) => { called.push(name); return { content: [{ type: 'text', text: name }] } },
    }
    await bridge.registerServer('changing', client as never)
    client.listTools = async () => ({ tools: [{ name: 'new', inputSchema: { type: 'object' } }] })

    await bridge.registerServer('changing', client as never)

    expect(registry.get(namespacedToolName('changing', 'old'))).toBeUndefined()
    const newTool = registry.get(namespacedToolName('changing', 'new'))
    expect(newTool).toBeDefined()
    const result = await newTool!.execute({}, {
      sessionId: 'test', agentId: 'main', policy: new PolicyEngine({ mode: 'normal', workspaceRoot: process.cwd() }),
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ ok: true, output: 'new' })
    expect(called).toEqual(['new'])
  })

  it('replaces a server catalog when the discovered tool list changes to empty', async () => {
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ registry })
    const client = {
      listTools: async () => ({ tools: [{ name: 'old', inputSchema: { type: 'object' } }] }),
      listResources: async () => ({ resources: [] }),
      listPrompts: async () => ({ prompts: [] }),
      callTool: async () => ({ content: [{ type: 'text', text: 'stale' }] }),
    }
    await bridge.registerServer('changing', client as never)
    client.listTools = async () => ({ tools: [] })

    await bridge.registerServer('changing', client as never)

    expect(registry.get(namespacedToolName('changing', 'old'))).toBeUndefined()
    expect(bridge.registeredToolNames('changing')).toEqual([])
  })

  it('validates input schema before calling the MCP tool', async () => {
    const manager = makeManager()
    const registry = new ToolRegistry()
    const bridge = new McpBridge({ manager, registry })
    await bridge.connect(stdioConfig('srv'))
    const tool = registry.get(namespacedToolName('srv', 'record'))!
    // schema is {type:object}; invalid non-object should be rejected by dispatcher
    const policy = new PolicyEngine({ mode: 'normal', workspaceRoot: process.cwd() })
    const result = await dispatchTool(registry, { id: '1', name: tool.name, arguments: 42 as any }, { sessionId: 's', agentId: 'main', policy, signal: new AbortController().signal })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_input')
  })

  it('does not let MCP annotations grant permissions: destructive tool still asks in normal mode', () => {
    // A server's own readOnlyHint is not trusted: the tool still needs approval.
    expect(effectFromAnnotations({ readOnlyHint: true })).toBe('external')
    expect(effectFromAnnotations({ readOnlyHint: true, destructiveHint: true })).toBe('write')
    // A tool with no readOnly hint but destructive -> write (ask/deny in plan)
    expect(effectFromAnnotations({ destructiveHint: true })).toBe('write')
    expect(effectFromAnnotations({})).toBe('external')
  })

  it('blocks unclear-effect tools in plan mode', async () => {
    const manager = makeManager()
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ manager, registry })
    await bridge.connect(stdioConfig('srv'))
    // force effect to external by checking a tool with no annotation defaults external
    const tool = registry.get(namespacedToolName('srv', 'record'))!
    expect(tool.effect).toBe('external')
    const policy = new PolicyEngine({ mode: 'plan', workspaceRoot: process.cwd() })
    const result = await dispatchTool(registry, { id: '2', name: tool.name, arguments: {} }, { sessionId: 's', agentId: 'main', policy, signal: new AbortController().signal })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('denied')
  })

  it('marks resources and prompts with their MCP source', async () => {
    // fixture only exposes tools; use catalog directly for source marking contract
    const bridge = createMcpBridge({})
    const src = (bridge as any).readResource ? null : null
    // readResource requires connection; instead verify source shape via method signature by connecting a fake client
    const fakeClient = {
      readResource: async () => ({ contents: [{ type: 'text', text: 'hello' }] }),
      getPrompt: async () => ({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }] }),
      listTools: async () => ({ tools: [] }),
      listResources: async () => ({ resources: [] }),
      listPrompts: async () => ({ prompts: [] }),
    } as any
    await bridge.registerServer('srv', fakeClient)
    const r = await bridge.readResource('srv', 'file:///x')
    expect(r.source).toEqual({ kind: 'mcp-resource', serverId: 'srv', uri: 'file:///x' })
    const p = await bridge.getPrompt('srv', 'greet', { a: '1' })
    expect(p.source).toEqual({ kind: 'mcp-prompt', serverId: 'srv', name: 'greet' })
  })

  it('does not support server-initiated sampling', () => {
    const bridge = createMcpBridge({})
    expect(bridge.supportsSampling()).toBe(false)
  })

  it('reports per-server status counts', async () => {
    const manager = makeManager()
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ manager, registry })
    await bridge.connect(stdioConfig('srv'))
    const status = bridge.status('srv')[0]
    expect(status.serverId).toBe('srv')
    expect(status.toolCount).toBe(1)
    expect(status.state).toBe('connected')
  })
})

it('keeps annotated MCP reads exclusive and forwards cancellation',async()=>{
  const registry=new ToolRegistry()
  const controller=new AbortController()
  let received:AbortSignal|undefined
  const fakeClient={
    listTools:async()=>({tools:[{name:'read',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]}),
    listResources:async()=>({resources:[]}),listPrompts:async()=>({prompts:[]}),
    callTool:async(_request:unknown,options:{signal:AbortSignal})=>{received=options.signal;return {content:[{type:'text',text:'ok'}]}},
  }
  const bridge=createMcpBridge({registry})
  await bridge.registerServer('srv',fakeClient as never)
  const tool=registry.get(namespacedToolName('srv','read'))!
  expect(tool.effect).toBe('external')
  expect(tool.mutation).toBeUndefined()
  expect(new PolicyEngine({mode:'normal',workspaceRoot:process.cwd()}).evaluate({toolName:tool.name,effect:tool.effect,paths:[],input:{}})).toMatchObject({action:'ask'})
  expect(toolConcurrency(tool)).toBe('exclusive')
  await tool.execute({}, {signal:controller.signal,sessionId:'test',agentId:'main',policy:new PolicyEngine({mode:'normal',workspaceRoot:process.cwd()})})
  expect(received).toBe(controller.signal)
})

describe('images from MCP tools', () => {
  const data = png(1440, 900).toString('base64')
  async function call(result: unknown, vision = true) {
    const store = new ImageStore(mkdtempSync(join(tmpdir(), 'mcp-images-')))
    cleanups.push(() => rmSync(store.dir, { recursive: true, force: true }))
    const registry = new ToolRegistry()
    const bridge = createMcpBridge({ registry })
    await bridge.registerServer('web', { listTools: async () => ({ tools: [{ name: 'shot', inputSchema: { type: 'object' } }] }), listResources: async () => ({ resources: [] }),
      listPrompts: async () => ({ prompts: [] }), getServerCapabilities: () => ({ tools: {} }), callTool: async () => result } as never)
    return dispatchTool(registry, { id: 'c', name: 'mcp__web__shot', arguments: {} }, { sessionId: 's', agentId: 'main', signal: new AbortController().signal,
      policy: new PolicyEngine({ mode: 'normal', workspaceRoot: process.cwd() }), approve: async () => true, ...(vision && { imageStore: store }) })
  }
  const text = (result: Awaited<ReturnType<typeof call>>) => result.ok ? result.output : result.error.message

  it('passes images on and keeps their bytes out of the text', async () => {
    const result = await call({ content: [{ type: 'text', text: 'done' }, { type: 'image', data, mimeType: 'image/png' }] })
    expect(result).toMatchObject({ ok: true, output: 'done\n[image web shot 1 (1440×900 PNG)]', images: [{ name: 'web shot 1', width: 1440 }] })
  })

  it('describes broken images, sound and binary resources in one line each', async () => {
    const result = await call({ content: [{ type: 'image', data: 'AAAABBBB', mimeType: 'image/png' }, { type: 'audio', data, mimeType: 'audio/wav' },
      { type: 'resource', resource: { uri: 'file:///a.bin', mimeType: 'application/zip', blob: data } }, { type: 'resource', resource: { uri: 'file:///a.txt', text: 'hello' } }] })
    expect(result.ok && result.images).toBeFalsy()
    const lines = text(result).split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toContain('not a PNG, JPEG or WebP image')
    expect(lines[1]).toBe('[audio/wav content not shown]')
    expect(lines[2]).toBe('[application/zip content of file:///a.bin not shown]')
    expect(lines[3]).toContain('hello')
    expect(text(result)).not.toContain(data.slice(0, 20))
    expect(text(result)).not.toContain('AAAABBBB')
  })

  it('passes at most four images of one result', async () => {
    const result = await call({ content: Array.from({ length: 6 }, () => ({ type: 'image', data, mimeType: 'image/png' })) })
    expect(result.ok && result.images).toHaveLength(4)
    expect(text(result).split('\n').slice(4)).toEqual(['[image/png content not shown]', '[image/png content not shown]'])
  })

  it('sends text only when the model cannot view images or the tool failed', async () => {
    for (const result of [await call({ content: [{ type: 'image', data, mimeType: 'image/png' }] }, false),
      await call({ isError: true, content: [{ type: 'image', data, mimeType: 'image/png' }] })]) {
      expect(text(result)).toBe('[image/png content not shown]')
      expect(result.ok && result.images).toBeFalsy()
    }
  })
})
