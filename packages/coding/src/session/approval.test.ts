import { describe, expect, it } from 'vitest'
import { ApprovalGate, RunController } from './approval.js'

const request = { id: 'c1', toolName: 'write_file', summary: 'ghi a.ts' }

describe('ApprovalGate', () => {
  it('giữ tiến trình chờ đến khi người dùng trả lời', async () => {
    const gate = new ApprovalGate()
    const pending = gate.request(request)
    expect(gate.current()?.id).toBe('c1')
    expect(gate.answer(true)).toBe(true)
    await expect(pending).resolves.toBe(true)
    expect(gate.current()).toBeUndefined()
  })

  it('chặn chat khi approval đang chờ, không để input chat xung đột', () => {
    const gate = new ApprovalGate()
    void gate.request(request)
    expect(gate.acceptsChatInput()).toBe(false)
    gate.answer(false)
    expect(gate.acceptsChatInput()).toBe(true)
  })

  it('queues concurrent approvals and promotes them in arrival order without unlocking chat', async () => {
    const gate = new ApprovalGate()
    const visible: (string | undefined)[] = []
    gate.onChange(view => visible.push(view?.id))
    const first = gate.request(request)
    let secondSettled = false
    const second = gate.request({ ...request, id: 'c2' }).then(approved => { secondSettled = true; return approved })
    const third = gate.request({ ...request, id: 'c3' })
    await Promise.resolve()
    expect(secondSettled).toBe(false)
    expect(gate.current()?.id).toBe('c1')
    gate.answer(true)
    await expect(first).resolves.toBe(true)
    expect(gate.current()?.id).toBe('c2')
    expect(gate.acceptsChatInput()).toBe(false)
    gate.answer(false)
    await expect(second).resolves.toBe(false)
    expect(gate.current()?.id).toBe('c3')
    gate.answer(true)
    await expect(third).resolves.toBe(true)
    expect(visible).toEqual(['c1', 'c2', 'c3', undefined])
    expect(gate.acceptsChatInput()).toBe(true)
  })

  it('removes only an aborted queued approval and preserves the current request', async () => {
    const gate = new ApprovalGate()
    const cancelled = new AbortController()
    const first = gate.request(request)
    const second = gate.request({ ...request, id: 'c2' }, cancelled.signal)
    const third = gate.request({ ...request, id: 'c3' })
    cancelled.abort()
    await expect(second).resolves.toBe(false)
    expect(gate.current()?.id).toBe('c1')
    gate.answer(true)
    await expect(first).resolves.toBe(true)
    expect(gate.current()?.id).toBe('c3')
    gate.answer(true)
    await expect(third).resolves.toBe(true)
  })

  it('promotes a sibling approval when the active request signal aborts', async () => {
    const gate = new ApprovalGate()
    const cancelled = new AbortController()
    const first = gate.request(request, cancelled.signal)
    const second = gate.request({ ...request, id: 'c2' })
    cancelled.abort()
    await expect(first).resolves.toBe(false)
    expect(gate.current()?.id).toBe('c2')
    gate.answer(true)
    await expect(second).resolves.toBe(true)
  })

  it('ignores an already aborted request without replacing the active approval', async () => {
    const gate = new ApprovalGate()
    const cancelled = new AbortController()
    cancelled.abort()
    const first = gate.request(request)
    await expect(gate.request({ ...request, id: 'c2' }, cancelled.signal)).resolves.toBe(false)
    expect(gate.current()?.id).toBe('c1')
    gate.answer(true)
    await expect(first).resolves.toBe(true)
  })

  it('does not cancel a promoted request when a settled request signal later aborts', async () => {
    const gate = new ApprovalGate()
    const settled = new AbortController()
    const first = gate.request(request, settled.signal)
    const second = gate.request({ ...request, id: 'c2' })
    gate.answer(true)
    await expect(first).resolves.toBe(true)
    settled.abort()
    expect(gate.current()?.id).toBe('c2')
    gate.answer(true)
    await expect(second).resolves.toBe(true)
  })

  it('cancels only the active approval and safely does nothing when empty', async () => {
    const gate = new ApprovalGate()
    expect(() => gate.cancel()).not.toThrow()
    const first = gate.request(request)
    const second = gate.request({ ...request, id: 'c2' })
    gate.cancel()
    await expect(first).resolves.toBe(false)
    expect(gate.current()?.id).toBe('c2')
    gate.answer(true)
    await expect(second).resolves.toBe(true)
    expect(() => { gate.cancel(); gate.cancel() }).not.toThrow()
  })

  it('hủy khi Ctrl+C tự động từ chối approval đang chờ', async () => {
    const gate = new ApprovalGate()
    const pending = gate.request(request)
    gate.cancel()
    await expect(pending).resolves.toBe(false)
    expect(gate.current()).toBeUndefined()
  })

  it('answer không có approval đang chờ trả false', () => {
    expect(new ApprovalGate().answer(true)).toBe(false)
  })
})

describe('RunController', () => {
  it('Ctrl+C hủy lượt đang chạy nhưng không đóng controller; lượt sau vẫn chạy được', () => {
    const run = new RunController()
    const first = run.start()
    expect(run.isRunning()).toBe(true)
    expect(run.abort()).toBe(true)
    expect(first.aborted).toBe(true)
    run.finish()
    expect(run.isRunning()).toBe(false)

    const second = run.start()
    expect(second.aborted).toBe(false)
  })

  it('abort khi không có lượt nào đang chạy trả false', () => {
    expect(new RunController().abort()).toBe(false)
  })

  it('không cho hai lượt chạy đồng thời', () => {
    const run = new RunController()
    run.start()
    expect(() => run.start()).toThrow()
  })
})

describe('ApprovalGate always-allow for this session', () => {
  const edit = (id: string) => ({ id, toolName: 'write_file', summary: `write ${id}`, alwaysKey: 'edits', alwaysLabel: 'all file edits this session' })

  it('approves later requests with the same key without asking and reports them', async () => {
    const gate = new ApprovalGate()
    const audited: string[] = []
    gate.onSessionApproved(request => audited.push(request.id))
    const first = gate.request(edit('a'))
    gate.answer(true, true)
    await expect(first).resolves.toBe(true)
    await expect(gate.request(edit('b'))).resolves.toBe(true)
    expect(gate.current()).toBeUndefined()
    expect(audited).toEqual(['b'])
  })

  it('also settles queued requests with the same key, but not others', async () => {
    const gate = new ApprovalGate()
    const first = gate.request(edit('a'))
    const queued = gate.request(edit('b'))
    const command = gate.request({ id: 'c', toolName: 'run_command', summary: '$ npm test', alwaysKey: 'run_command:npm test' })
    gate.answer(true, true)
    await expect(first).resolves.toBe(true)
    await expect(queued).resolves.toBe(true)
    expect(gate.current()?.id).toBe('c')
    gate.answer(false)
    await expect(command).resolves.toBe(false)
  })

  it('ignores "always" for a request without a key and forgets keys on a new session', async () => {
    const gate = new ApprovalGate()
    const plain = gate.request(request)
    gate.answer(true, true)
    await expect(plain).resolves.toBe(true)
    const keyed = gate.request(edit('a'))
    gate.answer(true, true)
    await keyed
    gate.clearSessionApprovals()
    void gate.request(edit('b'))
    expect(gate.current()?.id).toBe('b')
  })

  it('does not remember a rejected "always"', async () => {
    const gate = new ApprovalGate()
    const first = gate.request(edit('a'))
    gate.answer(false, true)
    await expect(first).resolves.toBe(false)
    void gate.request(edit('b'))
    expect(gate.current()?.id).toBe('b')
  })
})
