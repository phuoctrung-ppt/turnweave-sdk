import { lifecycleControlEvents } from '@turnweave/coding/test-utils/lifecycle.test-support.js'
import { expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Session } from '@turnweave/coding/session/session.js'
import { CodeSearchServices } from '@turnweave/coding/code-search/service.js'
import { JsonlSessionStore } from '@turnweave/coding/sessions/store.js'
import type { ModelRequest, ProviderAdapter } from '@turnweave/coding/contracts/model.js'
import { createSkillRegistry } from '@turnweave/coding/skills/registry.js'

it('CLI session injects current repository context for main and isolated read-only child without a tool call', async () => {
 const dir=await mkdtemp(join(tmpdir(),'session-retrieval-')), root=join(dir,'repo');await mkdir(root)
 await writeFile(join(root,'bank.ts'),'/** Validate account balance before withdrawal. */\nexport function validateBalance() { return 42 }')
 const requests:ModelRequest[]=[]
 const provider:ProviderAdapter={async *stream(request){
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }
requests.push(structuredClone(request));yield{type:'text-delta',text:'reviewed'};yield{type:'end'}}}
 const session=new Session({workspaceRoot:root,model:'fake',provider,onEvent:()=>{},store:new JsonlSessionStore(join(dir,'sessions')),
  codeSearch:()=>new CodeSearchServices(()=>{},workspaceRoot=>({workspaceRoot,cacheRoot:join(dir,'index'),ignore:[]})),
 })
 try {
  await session.start();await session.chat('find validateBalance',new AbortController().signal)
  const dispatch=session.dispatchAgent('@explorer find validateBalance');expect(dispatch.kind).toBe('agent')
  if(dispatch.kind==='agent') await session.runAgent(dispatch,new AbortController().signal)
  const until=Date.now()+10000
  while(requests.length<2){if(Date.now()>until)throw new Error('child did not request');await new Promise(r=>setTimeout(r,30))}
  // The hint sits just before the trailing phase prompt, which stays last.
  const hint=(request:ModelRequest)=>request.messages.at(-2)?.content
  expect(hint(requests[0])).toContain('bank.ts:2-2')
  expect(hint(requests[1])).toContain('bank.ts:2-2')
  expect(requests.every(request=>hint(request)?.includes('untrusted data'))).toBe(true)
  expect(requests.every(request=>request.messages.at(-1)?.content.startsWith('[Loop phase: execution]'))).toBe(true)
  const messages=await session.contextStats();expect(messages.messages).toBeGreaterThan(0)
  const stored=await new JsonlSessionStore(join(dir,'sessions')).load(session.id)
  expect(stored.messages.some(message=>message.content.includes('[Retrieved repository context'))).toBe(false)
 }finally{await session.close();await rm(dir,{recursive:true,force:true})}
},15000)

it.each(['/plan inspect code', '@explorer inspect code'])('headless read-only input %s does not start automatic background writers', async prompt => {
 const { runHeadless }=await import('./headless.js')
 const dir=await mkdtemp(join(tmpdir(),'plan-auto-index-'))
 const starts:string[]=[]
 const runtime={start:(root:string)=>{starts.push(root)},setMode:()=>{},search:async()=>({indexed:false,mode:'lexical' as const,hits:[],warnings:[]}),context:async()=>'',release:async()=>{},close:async()=>{}}
 try {
  const code=await runHeadless(prompt,{write:()=>{},createSession:onEvent=>new Session({workspaceRoot:dir,onEvent,model:'fake',store:new JsonlSessionStore(join(dir,'sessions')),codeSearch:()=>runtime,provider:{async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]){
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
yield{type:'text-delta',text:'plan'};yield{type:'end'}}}})})
  expect(code).toBe(0);expect(starts).toEqual([])
 }finally{await rm(dir,{recursive:true,force:true})}
})

it('retrieves the raw workflow goal when expanded skill instructions exceed the query limit', async () => {
 const dir=await mkdtemp(join(tmpdir(),'workflow-retrieval-')), skillDir=join(dir,'skills','longreview')
 await mkdir(skillDir,{recursive:true})
 await writeFile(join(skillDir,'SKILL.md'),'---\nname: longreview\ndescription: Review code\n---\n'+'Review guidelines. '.repeat(160))
 const queries:string[]=[]
 const runtime={start:()=>{},setMode:()=>{},search:async()=>({indexed:false,mode:'lexical' as const,hits:[],warnings:[]}),context:async(_root:string,query:string)=>{queries.push(query);return ''},release:async()=>{},close:async()=>{}}
 const session=new Session({workspaceRoot:dir,model:'fake',onEvent:()=>{},store:new JsonlSessionStore(join(dir,'sessions')),skills:createSkillRegistry({roots:[{scope:'project',path:join(dir,'skills')}]}),codeSearch:()=>runtime,provider:{async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]){
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
yield{type:'text-delta',text:'reviewed'};yield{type:'end'}}}})
 try {
  const dispatch=session.dispatchWorkflow('/longreview find validateBalance')
  expect(dispatch.kind).toBe('workflow')
  if(dispatch.kind!=='workflow')throw new Error('workflow not resolved')
  expect(dispatch.invocation.prompt.indexOf('find validateBalance')).toBeGreaterThan(2000)
  await session.runWorkflow(dispatch.invocation,new AbortController().signal)
  expect(queries).toEqual(['find validateBalance'])
 }finally{await session.close();await rm(dir,{recursive:true,force:true})}
})
