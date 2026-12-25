import type { SkillMetadata, SkillRegistry, SkillScope } from './registry.js'
import { SKILL_MESSAGES as MSG } from '../messages/skills.js'

/**
 * Runtime-side skill loading. Weak models often skip search_skills/load_skill,
 * so a skill can declare `auto-load` keywords and the runtime loads it, together
 * with every skill that `extends` it or shares its name in another scope.
 */

export const AUTO_LOAD_MAX_SKILLS = 3
export const AUTO_LOAD_MAX_CHARS = 32_000

const SCOPE_RANK: Record<SkillScope, number> = { bundled: 0, user: 1, project: 2, enterprise: 3 }
const MARKER = /<auto-loaded-skill name="([^"]+)">/g
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u

function normalize(text: string): string {
  return text.normalize('NFC').toLowerCase()
}

/** True when a keyword appears as a whole word or phrase, so "ui" never matches "build". */
function containsPhrase(text: string, phrase: string): boolean {
  let from = 0
  while (true) {
    const index = text.indexOf(phrase, from)
    if (index === -1) return false
    const before = text[index - 1]
    const after = text[index + phrase.length]
    const startsWord = before === undefined || !LETTER_OR_DIGIT.test(before)
    const endsWord = after === undefined || !LETTER_OR_DIGIT.test(after)
    if (startsWord && endsWord) return true
    from = index + 1
  }
}

export function matchesAutoLoad(skill: SkillMetadata, text: string): boolean {
  const normalized = normalize(text)
  return skill.autoLoad.some(keyword => containsPhrase(normalized, keyword))
}

/**
 * The base skill first, then (one level) every skill that extends it or shares
 * its name in another scope, ordered by scope so custom guidance comes last and
 * wins on conflict. Within a scope a same-name copy comes before extenders.
 */
export function expandSkillSet(registry: SkillRegistry, base: SkillMetadata): SkillMetadata[] {
  const additions = registry.list().filter(skill =>
    skill.qualifiedName !== base.qualifiedName && (skill.extends === base.name || skill.name === base.name))
  additions.sort((a, b) =>
    SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]
    || Number(a.name !== base.name) - Number(b.name !== base.name)
    || a.qualifiedName.localeCompare(b.qualifiedName))
  return [base, ...additions]
}

/**
 * The skill a set is built around: the `extends` target when it exists (the
 * lowest scope wins, so a built-in base stays first), otherwise the skill
 * itself. For a same-name copy in a later scope, the earliest copy is the base.
 */
export function resolveBase(registry: SkillRegistry, skill: SkillMetadata): SkillMetadata {
  const name = skill.extends ?? skill.name
  const candidates = registry.list()
    .filter(candidate => candidate.name === name)
    .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope])
  return candidates[0] ?? skill
}

/** Skills to load for a message: matches plus their extensions, minus `exclude`, at most 3. */
export function selectAutoLoadSkills(
  registry: SkillRegistry,
  text: string,
  exclude: ReadonlySet<string> = new Set(),
): SkillMetadata[] {
  const visible = (skill: SkillMetadata) => !skill.disableModelInvocation
  const selected = new Map<string, SkillMetadata>()
  for (const skill of registry.list()) {
    if (!visible(skill) || !matchesAutoLoad(skill, text)) continue
    // An extender that matches on its own still brings its base, which goes first.
    const base = resolveBase(registry, skill)
    for (const member of expandSkillSet(registry, visible(base) ? base : skill)) {
      if (visible(member) && !exclude.has(member.qualifiedName)) selected.set(member.qualifiedName, member)
    }
  }
  return [...selected.values()].slice(0, AUTO_LOAD_MAX_SKILLS)
}

/** The text placed before the user's message; bodies that would pass the budget are only named. */
export function buildAutoLoadBlock(
  registry: SkillRegistry,
  skills: SkillMetadata[],
): { text: string; loaded: SkillMetadata[]; skipped: SkillMetadata[] } {
  const loaded: SkillMetadata[] = []
  const skipped: SkillMetadata[] = []
  const sections: string[] = []
  let used = 0
  for (const skill of skills) {
    let body: string
    try {
      body = registry.load(skill.qualifiedName).body.trim()
    } catch {
      skipped.push(skill)
      continue
    }
    if (used + body.length > AUTO_LOAD_MAX_CHARS) {
      skipped.push(skill)
      continue
    }
    used += body.length
    loaded.push(skill)
    sections.push(`<auto-loaded-skill name="${skill.qualifiedName}">\n${body}\n</auto-loaded-skill>`)
  }
  if (loaded.length === 0 && skipped.length === 0) return { text: '', loaded, skipped }
  const lines = [MSG.autoLoadHeader, ...sections]
  if (skipped.length > 0) lines.push(MSG.autoLoadSkipped(skipped.map(skill => skill.qualifiedName).join(', ')))
  return { text: lines.join('\n\n'), loaded, skipped }
}

/** Qualified names already auto-loaded into this history, read from user-message markers. */
export function autoLoadedNames(history: readonly { role: string; content: string }[]): Set<string> {
  const names = new Set<string>()
  for (const message of history) {
    if (message.role !== 'user') continue
    for (const match of message.content.matchAll(MARKER)) names.add(match[1])
  }
  return names
}
