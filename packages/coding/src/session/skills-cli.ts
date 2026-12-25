import type { SkillRegistry } from '../skills/registry.js'
import { SKILLS_CLI_MESSAGES as MSG } from '../messages/cli.js'

const MAX_DESCRIPTION = 100

function truncate(value: string, max: number): string {
  const oneLine = value.replace(/\s+/g, ' ').trim()
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`
}

/** Text for `/skills` and `keelson skills list`: skills, scope and catalog warnings. */
export function formatSkillCatalog(registry: SkillRegistry): string {
  const lines: string[] = []
  const skills = registry.list()
  if (skills.length === 0) lines.push(MSG.noSkills)
  for (const skill of skills) {
    const audience = skill.disableModelInvocation ? MSG.userOnly : ''
    lines.push(`${skill.qualifiedName.padEnd(28)} ${skill.scope.padEnd(10)} ${truncate(skill.description, MAX_DESCRIPTION)}${audience}`)
  }
  for (const diagnostic of registry.diagnostics) {
    lines.push(`⚠ ${diagnostic.scope} ${diagnostic.path}: ${diagnostic.message}`)
  }
  return lines.join('\n')
}
