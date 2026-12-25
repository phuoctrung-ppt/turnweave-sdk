import { afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootstrapSettings } from './config/settings.js'

// Tests explicitly select an empty config root before importing app modules.
// Child process tests pass their own --config-dir. No app env override needed.
const directory = mkdtempSync(join(tmpdir(), 'keelson-test-config-'))
// The default project is an empty directory too, so a developer's local
// AGENTS.md, .agents/ skills or project config never leak into prompts or limits.
const project = mkdtempSync(join(tmpdir(), 'keelson-test-project-'))
bootstrapSettings({ configDir: directory, projectDir: project })
// Child-process tests can be slow under parallel workers; give vi.waitFor a
// generous default timeout so timing does not cause false failures.
const originalWaitFor = vi.waitFor.bind(vi) as (...args: any[]) => Promise<any>
;(vi as any).waitFor = (callback: any, options?: any) =>
  originalWaitFor(callback, { timeout: 10000, interval: 50, ...(options ?? {}) })
afterAll(() => {
  rmSync(directory, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
})
