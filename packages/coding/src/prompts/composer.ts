import { imageTokens } from '../images/format.js'
import { imagesOf } from '../images/messages.js'
import { PROMPT_MESSAGES as MSG } from '../messages/prompts.js'
import type { ModelMessage, ModelToolSpec } from '../contracts/model.js'
import type { PolicyMode } from '../policy/engine.js'
import type { SkillMetadata } from '../skills/registry.js'
import type { ProjectInstruction } from './project-instructions.js'

export const PROMPT_VERSION = 'prompt-v1'
export const TOKEN_ESTIMATOR = 'chars4-v1'
export const SKILL_CATALOG_TOKEN_BUDGET = 2000

const TOOL_OUTPUT_RULE = MSG.toolOutputRule

const PLAN_RULE = MSG.planRule

export interface ComposeInput {
  mode: PolicyMode
  basePrompt: string
  instructions: ProjectInstruction[]
  /** AGENTS.md content is always loaded (when present). */
  agentsMd?: string
  /** Skill metadata; bodies are only loaded through load_skill when the model chooses a skill. */
  skills?: SkillMetadata[]
  skillCatalogBudget?: number
}

export function composeSystemPrompt(input: ComposeInput): string {
  const sections = [input.basePrompt.trim(), TOOL_OUTPUT_RULE]
  if (input.mode === 'plan') sections.push(PLAN_RULE)
  if (input.agentsMd?.trim()) sections.push(`## AGENTS.md\n${input.agentsMd.trim()}`)
  const skillCatalog = composeSkillCatalog(input.skills ?? [], input.skillCatalogBudget)
  if (skillCatalog) sections.push(skillCatalog)
  for (const instruction of input.instructions) {
    sections.push(MSG.instructionFrom(instruction.path, instruction.content.trim()))
  }
  return sections.join('\n\n')
}

/**
 * Small catalog: put metadata directly in the prompt. Large catalog: only include a minimal
 * index and let search_skills return at most 8 text matches, avoiding wasted context.
 */
export function composeSkillCatalog(
  skills: SkillMetadata[],
  budget = SKILL_CATALOG_TOKEN_BUDGET,
): string | undefined {
  const eligible = skills
    .filter(skill => !skill.disableModelInvocation)
    .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName))
  if (eligible.length === 0) return undefined

  const full = [
    '## Skills',
    MSG.skillCatalogUsage,
    // One short line per skill: this section rides in every request. search_skills
    // returns the full description and when_to_use.
    ...eligible.map(skill => `- \`${skill.qualifiedName}\`: ${clip(skill.description, 120)}${skill.whenToUse ? ` (when: ${clip(skill.whenToUse, 80)})` : ''}`),
  ].join('\n')

  if (estimateTokens(full) <= budget) return full

  const header = [
    '## Skills',
    MSG.skillCatalogOverBudget,
  ].join('\n')
  const names = eligible.map(skill => skill.qualifiedName)
  const included: string[] = []

  for (const name of names) {
    const next = [...included, name]
    const remaining = names.length - next.length
    const suffix = remaining > 0 ? MSG.moreSkills(remaining) : ''
    const candidate = `${header}\n${MSG.skillCatalogMinimal(renderNames(next), suffix)}`
    if (included.length > 0 && estimateTokens(candidate) > budget) break
    included.push(name)
  }

  const omitted = names.length - included.length
  const suffix = omitted > 0 ? MSG.moreSkills(omitted) : ''
  return `${header}\n${MSG.skillCatalogMinimal(renderNames(included), suffix)}`
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 3).trimEnd()}...` : flat
}

function renderNames(names: string[]): string {
  return names.map(name => `\`${name}\``).join(', ')
}

export function sortToolSpecs(tools: ModelToolSpec[]): ModelToolSpec[] {
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

/** Text estimate of the serialized messages plus what their images cost. */
export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
  return estimateTokens(JSON.stringify(messages)) + messages.reduce((sum, message) => sum + messageImageTokens(message), 0)
}

export function messageImageTokens(message: ModelMessage): number {
  return imagesOf(message).reduce((sum, image) => sum + imageTokens(image), 0)
}

export function availableHistoryTokens(input: {
  contextWindow: number
  outputReserve: number
  fixedTokens: number
}): number {
  return Math.max(0, input.contextWindow - input.outputReserve - input.fixedTokens)
}
