import { describe, expect, it } from 'vitest'
import { SYSTEM_PROMPT } from './prompt.js'
import { FILE_EDIT_TOOL_DESCRIPTIONS, SHELL_MESSAGES } from '../messages/tools.js'

// Every reply costs a request that resends the whole context, and a rewritten
// file costs its full length in output: the prompt steers towards fewer of both.
describe('system prompt request economy', () => {
  it('sends edits to existing files through str_replace or apply_patch', () => {
    expect(SYSTEM_PROMPT).toMatch(/existing file: str_replace .* apply_patch/)
    expect(SYSTEM_PROMPT).not.toContain('When you need to write a file: CALL write_file tool')
    expect(FILE_EDIT_TOOL_DESCRIPTIONS.writeFile).toContain('use str_replace or apply_patch')
  })

  it('asks for independent tool calls in one reply', () => {
    expect(SYSTEM_PROMPT).toContain('Independent tool calls go in ONE reply')
  })

  it('tells the model to run checks without output filters', () => {
    expect(SHELL_MESSAGES.description).toContain('keeps the start and the end')
    expect(SHELL_MESSAGES.description).toContain('Do not pipe checks into tail, head or grep')
    expect(SYSTEM_PROMPT).toContain('Run checks as plain commands')
  })

  it('tells the model the runtime re-runs a failed check after its edits', () => {
    expect(SYSTEM_PROMPT).toContain('re-runs it after your edits')
  })
})
