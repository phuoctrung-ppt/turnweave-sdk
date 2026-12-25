import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createLspStartAuthorizer } from './authorize.js'

const config = { id: 'ts', command: '/bin/ls', args: [], languages: ['typescript'] }
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const root = () => { const dir = mkdtempSync(join(tmpdir(), 'lsp-auth-')); roots.push(dir); return dir }
const live = () => new AbortController().signal

it('asks for approval when no rule matches', async () => {
  const requestApproval = vi.fn(async () => true)
  await expect(createLspStartAuthorizer({ requestApproval })(root(), config, live())).resolves.toBe(true)
  expect(requestApproval).toHaveBeenCalledOnce()
})

it('honours user deny rules without prompting', async () => {
  const requestApproval = vi.fn(async () => true)
  const authorize = createLspStartAuthorizer({ permissions: { deny: ['lsp_start'] }, requestApproval })
  await expect(authorize(root(), config, live())).resolves.toBe(false)
  expect(requestApproval).not.toHaveBeenCalled()
})

it('honours user allow rules without prompting', async () => {
  const requestApproval = vi.fn(async () => false)
  const authorize = createLspStartAuthorizer({ permissions: { allow: ['lsp_start'] }, requestApproval })
  await expect(authorize(root(), config, live())).resolves.toBe(true)
  expect(requestApproval).not.toHaveBeenCalled()
})

it('lets deny win over allow and refuses when already aborted', async () => {
  const requestApproval = vi.fn(async () => true)
  const both = createLspStartAuthorizer({ permissions: { allow: ['lsp_start'], deny: ['lsp_start'] }, requestApproval })
  await expect(both(root(), config, live())).resolves.toBe(false)
  const aborted = new AbortController(); aborted.abort()
  await expect(createLspStartAuthorizer({ requestApproval })(root(), config, aborted.signal)).resolves.toBe(false)
  expect(requestApproval).not.toHaveBeenCalled()
})
