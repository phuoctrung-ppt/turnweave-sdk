import { lifecycleControlEvents } from '../test-utils/lifecycle.test-support.js'
import { afterAll, describe, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ContextEngine } from '../context/engine.js'
import { Agent } from './core.js'
import { ApprovalGate } from '../session/approval.js'
import { ProviderError, type ModelEvent, type ModelRequest, type ProviderAdapter } from '../contracts/model.js'
import { type AgentEvent } from './events.js'
import { BudgetExceededError } from '../providers/budget.js'
import { toolConcurrency } from '../tools/registry.js'
import type { ToolDefinition } from '../tools/registry.js'

// Agents fingerprint their whole workspace around every tool call. Isolate them from
// the repository (tens of thousands of files) so timing tests measure the loop, not disk I/O.
const workspace = mkdtempSync(join(tmpdir(), 'runtime-regressions-'))
afterAll(() => rmSync(workspace, { recursive: true, force: true }))

const calls = (...ids: string[]): ModelEvent[] => ids.map(id => ({ type: 'tool-call-delta', id, name: 'probe', argumentsDelta: JSON.stringify({ id }) }))
function provider(turn: (n: number) => ModelEvent[]): ProviderAdapter {
 let n = 0
 return { async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]) {
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
 yield* turn(n++) } }
}
function probe(execute: ToolDefinition['execute'], extra: Partial<ToolDefinition> = {}): ToolDefinition {
 return { name: 'probe', description: 'probe', inputSchema: { type: 'object' }, effect: 'read', execute, ...extra }
}

describe('runtime invariants', () => {
 it('reserves tool quota before a parallel batch and pairs all interrupted calls', async () => {
  const execute = vi.fn(async () => ({ ok: true as const, output: 'ok' }))
  const agent = new Agent(provider(() => calls('a','b','c')), { model:'fake',workspaceRoot:workspace, limits:{maxToolCalls:1} })
  agent.registerTool(probe(execute))
  expect(await agent.chat('run')).toMatchObject({ toolCallCount:1, stopReason:'max_tool_calls', finalState:'stopped' })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(agent.getHistory().filter(m => m.role === 'tool').map(m => m.toolCallId)).toEqual(['a','b','c'])
 })
 it('interrupts a provider that ignores abort, and suppresses late events', async () => {
  let release!: () => void
  const events: AgentEvent[] = []
  const agent = new Agent({async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]){
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
 await new Promise<void>(r => {release=r}); yield {type:'text-delta',text:'late'} }}, {model:'fake',workspaceRoot:workspace,limits:{maxRuntimeMs:1000},onEvent:e=>events.push(e)})
  expect(await agent.chat('wait')).toMatchObject({stopReason:'timeout',finalState:'stopped'})
  release(); await new Promise(r=>setTimeout(r,5))
  expect(events.filter(e=>e.type!=='loop-phase').map(e=>e.type)).toEqual(['loop-stopped'])
 })
 it('interrupts tool and approval waits without late execution or results', async () => {
  let release!: (value:boolean)=>void
  const execute = vi.fn(async()=>({ok:true as const,output:'late'}))
  const events: AgentEvent[]=[]
  const agent = new Agent(provider(()=>calls('a')), {model:'fake',workspaceRoot:workspace, limits:{maxRuntimeMs:1000},approveToolCall:()=>new Promise(r=>{release=r}),onEvent:e=>events.push(e)})
  agent.registerTool(probe(execute,{effect:'write',concurrency:'safe'}))
  expect(await agent.chat('wait')).toMatchObject({stopReason:'timeout',toolCallCount:1})
  release(true); await new Promise(r=>setTimeout(r,5))
  expect(execute).not.toHaveBeenCalled()
  expect(events.filter(e=>e.type==='tool-result')).toHaveLength(1)
 })
 it('uses canonical nested signatures and a default threshold of ten', async () => {
  let n=0
  const execute=vi.fn(async()=>({ok:true as const,output:'ok'}))
  const agent=new Agent(provider(()=>[{type:'tool-call-delta',id:String(n),name:'probe',argumentsDelta:JSON.stringify(n++%2?{z:1,a:{y:2,x:1}}:{a:{x:1,y:2},z:1})}]),{model:'fake',workspaceRoot:workspace,limits:{maxRepeatedToolSignature:10}})
  agent.registerTool(probe(execute))
  expect(await agent.chat('repeat')).toMatchObject({stopReason:'repeated_tool_call',toolCallCount:10})
 })
 it('counts consecutive errors per result and resets on success within batches',async()=>{
  const agent=new Agent(provider(()=>calls('a','b','c')), {model:'fake',workspaceRoot:workspace,limits:{maxConsecutiveErrors:2,maxIterations:2}})
  agent.registerTool(probe(async input=>(input as {id:string}).id==='b'?{ok:true,output:'ok'}:{ok:false,error:{code:'execution_failed',message:'bad'}}))
  expect(await agent.chat('run')).toMatchObject({stopReason:'max_iterations',toolCallCount:3})
 })
 it('reports budget and already-aborted turns as stopped results',async()=>{
  const budget=new Agent({async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]){
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
throw new BudgetExceededError('requests')}},{model:'fake',workspaceRoot:workspace})
  expect(await budget.chat('run')).toMatchObject({stopReason:'budget_exceeded',finalState:'stopped'})
  const controller=new AbortController();controller.abort()
  expect(await budget.chat('run',controller.signal)).toMatchObject({stopReason:'aborted',iterations:0})
 })
 it('retries only the failed provider request after completed tools',async()=>{
  let n=0; const requests:ModelRequest[]=[]
  const adapter:ProviderAdapter={async *stream(request){
    const control = lifecycleControlEvents(request); if (control) { yield* control; return }
 requests.push(request);if(n++===0)yield* calls('a');else if(n===2)throw new ProviderError('server','retry',true);else yield {type:'text-delta',text:'done'} }}
  const execute=vi.fn(async()=>({ok:true as const,output:'ok'}))
  const agent=new Agent(adapter,{model:'fake',workspaceRoot:workspace});agent.registerTool(probe(execute))
  await expect(agent.chat('run')).rejects.toThrow('retry')
  expect(agent.hasRetryableResponse()).toBe(true)
  expect(await agent.retryLastResponse()).toMatchObject({content:'done',stopReason:'completed',finalState:'done'})
  expect(execute).toHaveBeenCalledTimes(1)
  expect(requests[2].messages.filter(m=>m.role==='user' && !m.content.startsWith('[Loop phase:'))).toHaveLength(1)
 })
 it('never accepts safe overrides for effectful tools',()=>{
  expect(toolConcurrency(probe(async()=>({ok:true,output:''}),{effect:'write',concurrency:'safe'}))).toBe('exclusive')
 })
 it('emits completed read results promptly while preserving ordered history',async()=>{
  let release!:()=>void;const events:AgentEvent[]=[]
  const agent=new Agent(provider(n=>n===0?calls('slow','fast'):[{type:'text-delta',text:'done'}]),{model:'fake',workspaceRoot:workspace,onEvent:e=>events.push(e)})
  agent.registerTool(probe(async input=>{if((input as {id:string}).id==='slow')await new Promise<void>(r=>{release=r});return {ok:true,output:'ok'}}))
  const work=agent.chat('run');await new Promise(r=>setTimeout(r,5))
  expect(events.filter(e=>e.type==='tool-result').map(e=>e.toolCallId)).toEqual(['fast'])
  release();await work
  expect(agent.getHistory().filter(m=>m.role==='tool').map(m=>m.toolCallId)).toEqual(['slow','fast'])
 })
})

describe('scheduler barriers and stop history',()=>{
 it('does not start a read beyond an exclusive write barrier',async()=>{
  let release!:()=>void;const order:string[]=[]
  const adapter=provider(n=>n===0?[
   {type:'tool-call-delta',id:'a',name:'probe',argumentsDelta:'{"id":"a"}'},
   {type:'tool-call-delta',id:'w',name:'mutate',argumentsDelta:'{}'},
   {type:'tool-call-delta',id:'b',name:'probe',argumentsDelta:'{"id":"b"}'},
  ]:[{type:'text-delta',text:'done'}])
  const agent=new Agent(adapter,{model:'fake',workspaceRoot:workspace,limits:{maxIterations:2},approveToolCall:async()=>true})
  agent.registerTool(probe(async input=>{const id=(input as {id:string}).id;order.push(id);if(id==='a')await new Promise<void>(r=>{release=r});return {ok:true,output:id}}))
  agent.registerTool(probe(async()=>{order.push('w');return {ok:true,output:'written'}},{name:'mutate',effect:'write',concurrency:'safe'}))
  const work=agent.chat('run');await new Promise(r=>setTimeout(r,5))
  expect(order).toEqual(['a']);release();await work
  expect(order).toEqual(['a','w','b'])
 })
 it('stops inside a batch at the repeated-call quota',async()=>{
  const execute=vi.fn(async()=>({ok:true as const,output:'ok'}))
  const agent=new Agent(provider(()=>Array.from({length:20},(_,n)=>({type:'tool-call-delta',id:String(n),name:'probe',argumentsDelta:'{}'}))),{model:'fake',workspaceRoot:workspace,limits:{maxRepeatedToolSignature:10}})
  agent.registerTool(probe(execute))
  expect(await agent.chat('run')).toMatchObject({stopReason:'repeated_tool_call',toolCallCount:10})
  expect(execute).toHaveBeenCalledTimes(10)
  expect(agent.getHistory().filter(m=>m.role==='tool')).toHaveLength(20)
 })
 it('returns while a tool ignores cancellation without later publishing its success',async()=>{
  const controller=new AbortController();let release!:()=>void;const events:AgentEvent[]=[]
  const agent=new Agent(provider(()=>calls('a')),{model:'fake',workspaceRoot:workspace,onEvent:e=>events.push(e)})
  agent.registerTool(probe(async()=>{await new Promise<void>(r=>{release=r});return {ok:true,output:'late'}}))
  const work=agent.chat('run',controller.signal);await new Promise(r=>setTimeout(r,5));controller.abort()
  expect(await work).toMatchObject({stopReason:'aborted',finalState:'stopped'})
  const history=agent.getHistory();expect(history.at(-1)).toMatchObject({role:'tool',toolSuccess:false,content:expect.stringContaining('completion unknown')})
  const count=events.length;release();await new Promise(r=>setTimeout(r,5));expect(events).toHaveLength(count)
 })
})

it('pairs malformed structured arguments with an error result and lets the model resend',async()=>{
 const execute=vi.fn(async()=>({ok:true as const,output:'written'}))
 const agent=new Agent(provider(n=>n===0?[{type:'tool-call-delta',id:'partial',name:'probe',argumentsDelta:'{"path":'}]
  :n===1?[{type:'tool-call-delta',id:'fixed',name:'probe',argumentsDelta:'{"path":"a"}'}]:[{type:'text-delta',text:'done'}]),
  {model:'fake',workspaceRoot:workspace})
 agent.registerTool(probe(execute))
 expect(await agent.chat('run')).toMatchObject({finalState:'done',content:'done'})
 expect(execute).toHaveBeenCalledTimes(1)
 const results=agent.getHistory().filter(message=>message.role==='tool')
 expect(results.map(message=>[message.toolCallId,message.toolSuccess])).toEqual([['partial',false],['fixed',true]])
 expect(results[0].content).toContain('not a valid JSON object')
})

it('fails the turn for a tool call without a name',async()=>{
 const agent=new Agent(provider(()=>[{type:'tool-call-delta',id:'nameless',argumentsDelta:'{}'}]),{model:'fake',workspaceRoot:workspace})
 await expect(agent.chat('run')).rejects.toMatchObject({code:'invalid_stream'})
 expect(agent.getLoopSnapshot()?.state).toMatchObject({name:'stopped',stopReason:'failed'})
 expect(agent.getHistory().some(message=>message.role==='assistant' && message.toolCalls?.length)).toBe(false)
})

it('keeps tool history paired when an event callback throws before dispatch',async()=>{
 const execute=vi.fn(async()=>({ok:true as const,output:'ok'}))
 const agent=new Agent(provider(()=>[{type:'text-delta',text:'working'},...calls('a','b')]),{model:'fake',workspaceRoot:workspace,
  onEvent:event=>{ if(event.type==='progress' && event.message==='working') throw new Error('render failed') }})
 agent.registerTool(probe(execute))
 await expect(agent.chat('run')).rejects.toThrow('render failed')
 expect(execute).not.toHaveBeenCalled()
 expect(agent.getHistory().filter(m=>m.role==='tool').map(m=>m.toolCallId)).toEqual(['a','b'])
 expect(agent.getLoopSnapshot()?.state).toMatchObject({name:'stopped',stopReason:'failed'})
})

it('keeps tool history paired when every later event callback throws',async()=>{
 const execute=vi.fn(async()=>({ok:true as const,output:'ok'}))
 let broken=false
 const agent=new Agent(provider(()=>[{type:'text-delta',text:'working'},...calls('a','b')]),{model:'fake',workspaceRoot:workspace,
  onEvent:event=>{ if(event.type==='progress' && event.message==='working') broken=true; if(broken) throw new Error('render failed') }})
 agent.registerTool(probe(execute))
 await expect(agent.chat('run')).rejects.toThrow('render failed')
 expect(execute).not.toHaveBeenCalled()
 expect(agent.getHistory().filter(m=>m.role==='tool').map(m=>m.toolCallId)).toEqual(['a','b'])
})

it('does not count withdrawn calls as progress against answer/reject cycles',async()=>{
 let n=0
 const agent=new Agent({async *stream(request){
   const prompt=[...request.messages].reverse().find(m=>m.role==='user' && m.content.startsWith('[Loop phase:'))?.content ?? ''
   if(prompt.startsWith('[Loop phase: verify]')){ yield {type:'text-delta',text:JSON.stringify({passed:false,criterionIds:[],evidenceIds:[],issues:['not yet']})}; yield {type:'end'}; return }
   const control=lifecycleControlEvents(request,'analysis'); if(control){ yield* control; return }
   // Alternate a malformed call with an answer: the malformed call never reaches a tool.
   if(n++%2===0) yield {type:'tool-call-delta',id:`bad${n}`,name:'probe',argumentsDelta:'{'}
   else yield {type:'text-delta',text:'answer'}
   yield {type:'end'}
 }},{model:'fake',workspaceRoot:workspace,limits:{maxConsecutiveRejections:3}})
 agent.registerTool(probe(vi.fn(async()=>({ok:true as const,output:'ok'}))))
 expect(await agent.chat('run')).toMatchObject({finalState:'stopped',stopReason:'no_progress'})
})

it('stops answer/reject cycles that make no tool progress',async()=>{
 let requests=0
 const agent=new Agent({async *stream(request){
   requests++
   const prompt=[...request.messages].reverse().find(m=>m.role==='user' && m.content.startsWith('[Loop phase:'))?.content ?? ''
   if(prompt.startsWith('[Loop phase: verify]')){ yield {type:'text-delta',text:JSON.stringify({passed:false,criterionIds:[],evidenceIds:[],issues:['not yet']})}; yield {type:'end'}; return }
   const control=lifecycleControlEvents(request,'analysis'); if(control){ yield* control; return }
   yield {type:'text-delta',text:'answer'}; yield {type:'end'}
 }},{model:'fake',workspaceRoot:workspace,limits:{maxConsecutiveRejections:3}})
 expect(await agent.chat('run')).toMatchObject({finalState:'stopped',stopReason:'no_progress',content:''})
 expect(requests).toBeLessThan(15)
})

it.each([NaN,-1,1.5])('rejects invalid hard-limit configuration %s',async value=>{
 const agent=new Agent(provider(()=>[{type:'text-delta',text:'ok'}]),{model:'fake',workspaceRoot:workspace,limits:{maxToolCalls:value}})
 await expect(agent.chat('run')).rejects.toThrow(RangeError)
})

it('bounds speculative safe reads by the remaining consecutive error allowance',async()=>{
 const execute=vi.fn(async()=>({ok:false as const,error:{code:'execution_failed' as const,message:'bad'}}))
 const agent=new Agent(provider(()=>calls(...Array.from({length:100},(_,n)=>String(n)))),{model:'fake',workspaceRoot:workspace,limits:{maxConsecutiveErrors:2}})
 agent.registerTool(probe(execute))
 expect(await agent.chat('run')).toMatchObject({stopReason:'max_consecutive_errors',toolCallCount:2})
 expect(execute).toHaveBeenCalledTimes(2)
})

it('invalidates explicit retry after changing provider or model',async()=>{
 const failing:ProviderAdapter={async *stream(loopRequest: Parameters<typeof lifecycleControlEvents>[0]){
    const control = lifecycleControlEvents(loopRequest); if (control) { yield* control; return }
throw new ProviderError('server','retry',true)}}
 for(const change of ['model','provider']){
  const agent=new Agent(failing,{model:'fake',workspaceRoot:workspace})
  await expect(agent.chat('run')).rejects.toThrow('retry')
  expect(agent.hasRetryableResponse()).toBe(true)
  if(change==='model')agent.setModel('other');else agent.setProvider(provider(()=>[{type:'text-delta',text:'ok'}]))
  expect(agent.hasRetryableResponse()).toBe(false)
 }
})

it('marks interrupted mutations stale without treating failed reads as fresh',async()=>{
 const root=mkdtempSync(join(tmpdir(),'runtime-context-'))
 try{
  const context=new ContextEngine(root);context.recordRead('note','old')
  let release!:()=>void
  const agent=new Agent(provider(()=>calls('a')),{model:'fake',workspaceRoot:root,contextEngine:context,limits:{maxRuntimeMs:1000},approveToolCall:async()=>true})
  agent.registerTool(probe(async()=>{await new Promise<void>(r=>{release=r});return {ok:true,output:'changed'}},{effect:'write',paths:()=>['note']}))
  expect(await agent.chat('run')).toMatchObject({stopReason:'timeout'})
  expect(context.staleFiles()).toEqual(['note'])
  release()
 }finally{rmSync(root,{recursive:true,force:true})}
})

it('clears a pending approval when the internal runtime deadline expires', async () => {
 const gate = new ApprovalGate()
 const execute = vi.fn(async () => ({ ok: true as const, output: 'must not execute' }))
 const external = new AbortController()
 let observed: string | undefined
 gate.onChange(request => { if (request) observed = request.id })
 const agent = new Agent(provider(() => calls('deadline-approval')), {
  model: 'fake',workspaceRoot:workspace, limits: { maxRuntimeMs: 250 },
  approveToolCall: (call, signal) => gate.request({ id: call.id, toolName: call.name, summary: 'mutation' }, signal),
 })
 agent.registerTool(probe(execute, { effect: 'write' }))
 expect(await agent.chat('run', external.signal)).toMatchObject({ stopReason: 'timeout' })
 expect(observed).toBe('deadline-approval')
 expect(external.signal.aborted).toBe(false)
 expect(gate.current()).toBeUndefined()
 expect(gate.acceptsChatInput()).toBe(true)
 expect(execute).not.toHaveBeenCalled()
})

it('does not time out immediately when the runtime limit exceeds the timer range',async()=>{
 const agent=new Agent(provider(()=>[{type:'text-delta',text:'ok'}]),{model:'fake',workspaceRoot:workspace,limits:{maxRuntimeMs:30*24*60*60*1000}})
 expect(await agent.chat('run')).toMatchObject({finalState:'done',content:'ok'})
})
