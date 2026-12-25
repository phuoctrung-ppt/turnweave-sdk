import type { ProjectInstruction } from '../prompts/project-instructions.js'

export interface ContextReadRecord {
  path: string
  sha256?: string
  range?: { offset: number; limit: number }
}

export interface ContextPlan {
  reads: ContextReadRecord[]
  stale: string[]
  instructions: ProjectInstruction[]
}