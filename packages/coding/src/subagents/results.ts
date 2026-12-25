import type { AgentResult } from '../agent/core.js'

export interface SubagentResult extends AgentResult {
  summary: string
  changedFiles: string[]
  testEvidence: string[]
  unresolvedIssues: string[]
}

export interface SubagentResultInput {
  agentResult: AgentResult
  changedFiles?: string[]
  testEvidence?: string[]
  unresolvedIssues?: string[]
}

export function createSubagentResult(input: SubagentResultInput): SubagentResult {
  const summary = input.agentResult.content.trim()
    || 'Subagent completed without a written summary.'
  return {
    ...input.agentResult,
    summary,
    changedFiles: uniqueSorted(input.changedFiles),
    testEvidence: unique(input.testEvidence),
    unresolvedIssues: unique(input.unresolvedIssues),
  }
}

export function formatSubagentResult(result: SubagentResult): string {
  return [
    result.summary,
    section('Changed files', result.changedFiles),
    section('Test evidence', result.testEvidence),
    section('Unresolved issues', result.unresolvedIssues),
  ].join('\n\n')
}

function section(title: string, values: string[]): string {
  if (values.length === 0) return `${title} (0): none`
  return `${title} (${values.length}):\n${values.map(value => `- ${value}`).join('\n')}`
}

function unique(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).map(value => value.trim()).filter(Boolean))]
}

function uniqueSorted(values: string[] | undefined): string[] {
  return unique(values).sort((left, right) => left.localeCompare(right))
}
