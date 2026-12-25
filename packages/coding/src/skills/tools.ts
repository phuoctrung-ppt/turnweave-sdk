import type { ToolDefinition, ToolErrorCode, ToolExecution } from '../tools/registry.js'
import {
  SkillLoadError,
  type LoadedSkill,
  type SkillMetadata,
  type SkillReference,
  type SkillRegistry,
  type SkillScope,
} from './registry.js'
import { SKILL_MESSAGES as MSG } from '../messages/skills.js'

export interface SkillTraceEvent {
  action: 'search' | 'load'
  outcome: 'ok' | 'not_found' | 'ambiguous' | 'denied' | 'invalid_reference' | 'invalid_skill' | 'too_large'
  query?: string
  reference?: string
  skill?: { name: string; qualifiedName: string; scope: SkillScope }
  matched?: string[]
  shadowed?: string[]
}

export interface SkillToolsOptions {
  registry: SkillRegistry
  /** Record which skills were searched/loaded so the runtime can put them in the trace/journal. */
  trace?: (event: SkillTraceEvent) => void
}

export type SkillInvocation =
  | { ok: true; skill: SkillMetadata; args: string; shadowed: SkillMetadata[] }
  | { ok: false; message: string }

const MAX_SEARCH_RESULTS = 8

const searchSkillsTool = (options: SkillToolsOptions): ToolDefinition => ({
  name: 'search_skills',
  description: MSG.searchDescription,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: MSG.searchQueryDescription },
      limit: { type: 'integer', description: MSG.searchLimitDescription(MAX_SEARCH_RESULTS) },
    },
    required: ['query'],
    additionalProperties: false,
  },
  effect: 'read',
  async execute(input): Promise<ToolExecution> {
    const { query, limit = MAX_SEARCH_RESULTS } = input as { query: string; limit?: number }
    if (typeof query !== 'string' || query.trim() === '') {
      return failure('invalid_input', MSG.queryRequired)
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_RESULTS) {
      return failure('invalid_input', MSG.limitRange(MAX_SEARCH_RESULTS))
    }

    // disable-model-invocation blocks model search/load; the user can still invoke it directly.
    // Filter before slicing so blocked skills do not take slots from valid ones.
    const matches = options.registry.search(
      query,
      limit,
      skill => !skill.disableModelInvocation,
    )

    options.trace?.({
      action: 'search',
      outcome: 'ok',
      query,
      matched: matches.map(skill => skill.qualifiedName),
    })

    if (matches.length === 0) {
      return {
        ok: true,
        output: MSG.noMatches(query),
      }
    }

    const lines = [MSG.matchesHeader(matches.length, MAX_SEARCH_RESULTS)]
    for (const skill of matches) {
      lines.push(`- ${skill.qualifiedName} (${skill.scope}): ${skill.description}`)
      if (skill.whenToUse) lines.push(`  when_to_use: ${skill.whenToUse}`)
    }
    lines.push(MSG.searchHint)
    return { ok: true, output: lines.join('\n') }
  },
})

const loadSkillTool = (options: SkillToolsOptions): ToolDefinition => ({
  name: 'load_skill',
  description: MSG.loadDescription,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: MSG.loadNameDescription },
      reference: { type: 'string', description: MSG.loadReferenceDescription },
    },
    required: ['name'],
    additionalProperties: false,
  },
  effect: 'read',
  async execute(input): Promise<ToolExecution> {
    const { name, reference } = input as { name: string; reference?: string }
    if (typeof name !== 'string' || name.trim() === '') {
      return failure('invalid_input', MSG.nameRequired)
    }
    if (reference !== undefined && typeof reference !== 'string') {
      return failure('invalid_input', MSG.referenceMustBeString)
    }

    const resolution = options.registry.resolveForInvocation(name.trim())
    if (!resolution.found) {
      options.trace?.({
        action: 'load',
        outcome: resolution.ambiguous ? 'ambiguous' : 'not_found',
        query: name,
      })
      if (resolution.ambiguous) {
        return failure(
          'invalid_input',
          MSG.ambiguousSameScope(name, resolution.candidates.join(', ')),
        )
      }
      return failure('not_found', MSG.notFound(name))
    }

    const skill = resolution.skill
    if (skill.disableModelInvocation) {
      options.trace?.({
        action: 'load',
        outcome: 'denied',
        query: name,
        skill: skillRef(skill),
      })
      return failure(
        'denied',
        MSG.modelInvocationDenied(skill.qualifiedName, skill.name),
      )
    }

    try {
      if (reference !== undefined) {
        const resolved = options.registry.loadReference(skill, reference)
        options.trace?.({
          action: 'load',
          outcome: 'ok',
          reference,
          skill: skillRef(skill),
          shadowed: resolution.shadowed.map(shadowed => shadowed.qualifiedName),
        })
        return { ok: true, output: renderReference(skill, resolved, resolution.shadowed) }
      }

      const loaded = options.registry.load(skill.qualifiedName)
      options.trace?.({
        action: 'load',
        outcome: 'ok',
        skill: skillRef(skill),
        shadowed: resolution.shadowed.map(shadowed => shadowed.qualifiedName),
      })
      return { ok: true, output: renderLoaded(loaded, resolution.shadowed) }
    } catch (err) {
      if (err instanceof SkillLoadError) {
        options.trace?.({
          action: 'load',
          outcome: err.code,
          query: name,
          reference,
          skill: skillRef(skill),
        })
        return failure(mapLoadError(err.code), err.message)
      }
      return failure('execution_failed', String(err))
    }
  },
})

export function createSkillTools(options: SkillToolsOptions): ToolDefinition[] {
  return [searchSkillsTool(options), loadSkillTool(options)]
}

/**
 * Direct /skill-name invocation. Bare names use the precedence enterprise > user > project > bundled;
 * qualified names always point at the shadowed copy. user-invocable: false only blocks user calls.
 */
export function parseSkillInvocation(registry: SkillRegistry, input: string): SkillInvocation {
  const match = /^\/([^\s]+)\s*([\s\S]*)$/.exec(input.trim())
  if (!match) return { ok: false, message: MSG.invocationSyntax }

  const [, name, rawArgs] = match
  const resolution = registry.resolveForInvocation(name)
  if (!resolution.found) {
    if (resolution.ambiguous) {
      return {
        ok: false,
        message: MSG.ambiguousSameScope(name, resolution.candidates.join(', ')),
      }
    }
    return { ok: false, message: MSG.notFound(name) }
  }

  if (!resolution.skill.userInvocable) {
    return {
      ok: false,
      message: MSG.userInvocationDenied(resolution.skill.qualifiedName),
    }
  }

  return {
    ok: true,
    skill: resolution.skill,
    args: rawArgs.trim(),
    shadowed: resolution.shadowed,
  }
}

function renderLoaded(loaded: LoadedSkill, shadowed: SkillMetadata[]): string {
  return [
    `=== Skill: ${loaded.metadata.qualifiedName} (${loaded.metadata.scope}) ===`,
    ...metadataLines(loaded.metadata, shadowed),
    '--- body ---',
    loaded.body.trimEnd(),
  ].join('\n')
}

function renderReference(skill: SkillMetadata, reference: SkillReference, shadowed: SkillMetadata[]): string {
  return [
    `=== Skill reference: ${skill.qualifiedName}/${reference.path} ===`,
    ...metadataLines(skill, shadowed),
    '--- content ---',
    reference.content.trimEnd(),
  ].join('\n')
}

function metadataLines(skill: SkillMetadata, shadowed: SkillMetadata[]): string[] {
  const lines = [`description: ${skill.description}`]
  if (skill.whenToUse) lines.push(`when_to_use: ${skill.whenToUse}`)
  if (skill.allowedTools.length > 0) {
    lines.push(`allowed_tools (${MSG.allowedToolsNote}): ${skill.allowedTools.join(', ')}`)
  }
  if (shadowed.length > 0) {
    lines.push(`shadowed (${MSG.shadowedNote}): ${shadowed.map(item => item.qualifiedName).join(', ')}`)
  }
  return lines
}

function skillRef(skill: SkillMetadata): { name: string; qualifiedName: string; scope: SkillScope } {
  return { name: skill.name, qualifiedName: skill.qualifiedName, scope: skill.scope }
}

function failure(code: ToolErrorCode, message: string): ToolExecution {
  return { ok: false, error: { code, message } }
}

function mapLoadError(code: SkillLoadError['code']): ToolErrorCode {
  switch (code) {
    case 'not_found':
      return 'not_found'
    case 'ambiguous':
    case 'invalid_reference':
      return 'invalid_input'
    case 'invalid_skill':
    case 'too_large':
      return 'execution_failed'
  }
}
