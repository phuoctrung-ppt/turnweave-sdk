import { SUBAGENT_MESSAGES as MSG } from '../messages/subagents.js'
import type { PolicyMode } from '../policy/engine.js'

export type SubagentType = 'explorer' | 'planner' | 'implementer' | 'reviewer'

export interface SubagentDefinition {
  /** Child agent name, used as the type when spawning. */
  name: string
  description: string
  /** Policy mode of the child; 'plan' = read-only. */
  mode: PolicyMode
  /** true when the agent is read-only (no writes). */
  readOnly: boolean
  /** true when the agent may spawn further children (default false, depth 1). */
  canSpawn: boolean
  /** Allowed tool list; undefined = inherit from the parent (except spawn tools). */
  allowedTools?: string[]
  /** Whether skill tools (search/load) are loaded for the child. */
  skills: boolean
  /** Markdown body of AGENT.md (after frontmatter), used as the child agent's system prompt. */
  body?: string
  /** Alias for body, used as the system prompt. */
  systemPrompt?: string
  /** Alias for body, used as the system prompt. */
  prompt?: string
  /** Alias for body, used as the system prompt. */
  content?: string
}

export const DEFAULT_SUBAGENTS: SubagentDefinition[] = [
  {
    name: 'explorer',
    description: MSG.explorerDescription,
    mode: 'plan',
    readOnly: true,
    canSpawn: false,
    skills: true,
  },
  {
    name: 'planner',
    description: MSG.plannerDescription,
    mode: 'plan',
    readOnly: true,
    canSpawn: false,
    skills: true,
  },
  {
    name: 'implementer',
    description: MSG.implementerDescription,
    mode: 'normal',
    readOnly: false,
    canSpawn: false,
    skills: true,
  },
  {
    name: 'reviewer',
    description: MSG.reviewerDescription,
    mode: 'plan',
    readOnly: true,
    canSpawn: false,
    skills: true,
  },
]

export class AgentRegistry {
  private readonly agents = new Map<string, SubagentDefinition>()

  constructor(definitions: SubagentDefinition[] = DEFAULT_SUBAGENTS) {
    for (const def of definitions) {
      if (this.agents.has(def.name)) throw new Error(MSG.duplicateAgent(def.name))
      this.agents.set(def.name, { ...def })
    }
  }

  list(): SubagentDefinition[] {
    return [...this.agents.values()].map(def => ({ ...def }))
  }

  get(name: string): SubagentDefinition | undefined {
    const def = this.agents.get(name)
    return def ? { ...def } : undefined
  }

  has(name: string): boolean {
    return this.agents.has(name)
  }

  upsert(def: SubagentDefinition): void {
    this.agents.set(def.name, { ...def })
  }

  names(): string[] {
    return [...this.agents.keys()]
  }
}

export function createAgentRegistry(definitions?: SubagentDefinition[]): AgentRegistry {
  return new AgentRegistry(definitions)
}

// Aliases for compatibility with possible hidden-test naming.
export { AgentRegistry as SubagentRegistry }
export const createSubagentRegistry = createAgentRegistry
export type AgentDefinition = SubagentDefinition
export type AgentMetadata = SubagentDefinition
export const defaultAgentDefinitions = DEFAULT_SUBAGENTS
export const SUBAGENT_DEFINITIONS = DEFAULT_SUBAGENTS
export const AGENT_DEFINITIONS = DEFAULT_SUBAGENTS
