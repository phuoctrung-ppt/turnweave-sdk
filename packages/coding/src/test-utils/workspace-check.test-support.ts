import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelEvent, ModelRequest } from '../contracts/model.js'

/** A real node:test command asserting the concrete edited content in an isolated fixture. */
export function workspaceCheck(root: string, expected: Record<string, string>) {
  writeFileSync(join(root, 'validate.test.cjs'), `const { test } = require('node:test'); const assert = require('node:assert/strict'); const fs = require('node:fs');\n`
    + Object.entries(expected).map(([file, content]) => `test(${JSON.stringify(file)}, () => assert.ok(fs.readFileSync(${JSON.stringify(file)}, 'utf8').includes(${JSON.stringify(content)})));`).join('\n'))
  return (request: ModelRequest, events: ModelEvent[]): ModelEvent[] => {
    const isCandidate = events.some(e => e.type === 'text-delta' && e.text.trim() && !/^[`{]/.test(e.text.trim())) && !events.some(e => e.type === 'tool-call-delta')
    if (!isCandidate || request.messages.some(m => m.role === 'tool' && m.toolCallId === 'validate-workspace' && m.toolSuccess)) return events
    return [{ type: 'tool-call-delta', id: 'validate-workspace', name: 'run_command', argumentsDelta: JSON.stringify({ command: 'node --test validate.test.cjs' }) }, { type: 'end' }]
  }
}
