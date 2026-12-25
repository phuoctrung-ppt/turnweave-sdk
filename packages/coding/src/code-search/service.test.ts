import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceCodeSearch } from './service.js'
import type { CodeSearchConfig } from './types.js'
let dir: string, root: string, cache: string, server: Server
let endpoint: string, embeddedTexts: string[], modelDown = false
const live = () => new AbortController().signal
const waitFor = async (check: () => Promise<boolean>) => { const until = Date.now()+10000; while (!await check()) { if (Date.now()>until) throw new Error('condition timed out'); await new Promise(r=>setTimeout(r,30)) } }
beforeEach(async () => {
 dir=await mkdtemp(join(tmpdir(),'search-service-'));root=join(dir,'repo');cache=join(dir,'cache');await mkdir(root);embeddedTexts=[];modelDown=false
 server=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;res.setHeader('content-type','application/json')
 if(modelDown){res.statusCode=503;res.end('{}')}
 else if(req.url==='/api/tags')res.end(JSON.stringify({models:[{name:'fixture:latest',digest:'fixed'}]}))
 else {const data=JSON.parse(body);embeddedTexts.push(...data.input);res.end(JSON.stringify({embeddings:data.input.map(()=>[1,0])}))}})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve)); endpoint=`http://127.0.0.1:${(server.address() as {port:number}).port}`
})
afterEach(async()=>{vi.unstubAllEnvs();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true})})
const config=():CodeSearchConfig=>({workspaceRoot:root,cacheRoot:cache,ignore:['ignored'],embedding:{endpoint,model:'fixture'}})
it('automatically indexes and refreshes edited, created and deleted symbols without manual builds',async()=>{
 await writeFile(join(root,'one.ts'),'export function transferFunds() { return 1 }')
 const service=new WorkspaceCodeSearch(config(),()=>{})
 try {
  service.start()
  await waitFor(async()=> (await service.status(live())).embedding?.dimensions===2)
  const first=await service.status(live())
  expect((await service.search({query:'transferFunds'},live())).hits[0].symbol.name).toBe('transferFunds')
  await writeFile(join(root,'one.ts'),'export function validateBalance() { return 1 }')
  await writeFile(join(root,'two.ts'),'export function cancelOrder() { return 2 }')
  await waitFor(async()=> (await service.status(live())).symbols===2 && embeddedTexts.some(t=>t.includes('validateBalance')))
  await rm(join(root,'two.ts'))
  await waitFor(async()=> (await service.status(live())).symbols===1)
  expect((await service.search({query:'validateBalance'},live())).hits[0].symbol.name).toBe('validateBalance')
  const stable=await service.status(live()); await new Promise(r=>setTimeout(r,900))
  expect((await service.status(live())).generation).toBe(stable.generation)
  expect(stable.generation).not.toBe(first.generation)
 } finally {await service.close()}
},20000)
it('keeps read-only searches and plan pause from creating or updating the durable index',async()=>{
 await writeFile(join(root,'one.ts'),'export function helloWorld() {}')
 const service=new WorkspaceCodeSearch(config(),()=>{})
 try {
  expect((await service.search({query:'helloWorld'},live())).hits[0].symbol.name).toBe('helloWorld')
  await expect(readFile(cache)).rejects.toMatchObject({code:'ENOENT'})
  service.start();await waitFor(async()=>(await service.status(live())).indexed)
  await service.pause()
  const before=await service.status(live())
  await writeFile(join(root,'one.ts'),'export function newlyEdited() {}')
  await new Promise(r=>setTimeout(r,900))
  expect((await service.status(live())).generation).toBe(before.generation)
  expect((await service.search({query:'newlyEdited'},live())).hits[0].symbol.name).toBe('newlyEdited')
 } finally {await service.close()}
},15000)

it('does not start background writers as a side effect of an explicit read-only search', async () => {
  const { CodeSearchServices } = await import('./service.js')
  await writeFile(join(root, 'one.ts'), 'export function helloWorld() {}')
  const pool = new CodeSearchServices(() => {}, () => config())
  try {
    expect((await pool.search(root, { query: 'helloWorld' }, live(), 'normal')).hits[0].symbol.name).toBe('helloWorld')
    await new Promise(r => setTimeout(r, 500))
    await expect(readFile(cache)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await pool.close() }
})

it('applies configured automatic indexing and retrieval opt-outs', async () => {
  const { CodeSearchServices } = await import('./service.js')
  await writeFile(join(root, 'one.ts'), 'export function helloWorld() {}')
  const pool = new CodeSearchServices(() => {}, () => ({ ...config(), embedding: undefined }), { autoIndex: false, autoRetrieve: false })
  try {
    expect(await pool.context(root, 'helloWorld', live(), 'normal')).toBe('')
    expect((await pool.search(root, { query: 'helloWorld' }, live(), 'normal')).hits[0].symbol.name).toBe('helloWorld')
    pool.setMode('plan')
    pool.setMode('normal')
    await new Promise(r => setTimeout(r, 900))
    await expect(readFile(cache)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await pool.close() }
})

it('ignores legacy automatic indexing and retrieval environment opt-outs', async () => {
  vi.stubEnv('CODE_SEARCH_AUTO_INDEX', 'false')
  vi.stubEnv('CODE_SEARCH_AUTO_RETRIEVE', 'false')
  const { CodeSearchServices } = await import('./service.js')
  await writeFile(join(root, 'one.ts'), 'export function helloWorld() {}')
  const pool = new CodeSearchServices(() => {}, () => ({ ...config(), embedding: undefined }), { autoIndex: true, autoRetrieve: true })
  try {
    pool.start(root)
    await waitFor(async () => { try { await readdir(cache); return true } catch { return false } })
    expect(await pool.context(root, 'helloWorld', live(), 'normal')).toContain('helloWorld')
  } finally { await pool.close() }
})

it('keeps a hybrid index while the embedding model is temporarily unavailable', async () => {
  await writeFile(join(root, 'one.ts'), 'export function transferFunds() { return 1 }')
  const first = new WorkspaceCodeSearch(config(), () => {})
  let hybrid: string | undefined
  try {
    first.start()
    await waitFor(async () => (await first.status(live())).embedding?.dimensions === 2)
    hybrid = (await first.status(live())).generation
  } finally { await first.close() }
  modelDown = true
  const messages: string[] = []
  const second = new WorkspaceCodeSearch(config(), message => { messages.push(message) })
  try {
    second.start()
    await waitFor(async () => messages.some(message => message.includes('embedding model unavailable')))
    expect(await second.status(live())).toMatchObject({ generation: hybrid, embedding: { dimensions: 2 } })
  } finally { await second.close() }
}, 20000)
