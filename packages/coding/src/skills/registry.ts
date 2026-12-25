import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { SkillParseError, parseSkillFrontmatter, readSkillBody, readSkillFrontmatter } from './parser.js'
import { SKILL_MESSAGES as MSG } from '../messages/skills.js'

// The catalog has four sources. A later scope never overrides an earlier one on name clashes:
// every duplicate entry gets the qualified name "scope:name" and a diagnostic. Direct invocation
// by bare name applies the precedence enterprise > user > project > bundled.
export type SkillScope = 'bundled' | 'user' | 'project' | 'enterprise'

export interface SkillRoot {
  scope: SkillScope
  path: string
}

export interface SkillMetadata {
  name: string
  description: string
  scope: SkillScope
  /** Name used for loading: "name" when unique, "scope:name" when duplicated. */
  qualifiedName: string
  path: string
  fingerprint: string
  /** The bare name is duplicated, so it must be resolved by qualifiedName. */
  ambiguous: boolean
  /** Claude Code when_to_use; used for search and catalog display. */
  whenToUse?: string
  /** true: the model may not search/load it; the user can still invoke it directly when userInvocable. */
  disableModelInvocation: boolean
  /** false: the user cannot invoke it directly via /skill-name; the model can still use it. */
  userInvocable: boolean
  /** Advisory metadata; it grants no permission and does not change policy. */
  allowedTools: string[]
  /** Lowercase keywords/phrases that make the runtime load this skill for a matching message. */
  autoLoad: string[]
  /** Name of the skill this one adds to; loaded together with it. */
  extends?: string
}

export class SkillLoadError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'ambiguous' | 'invalid_reference' | 'invalid_skill' | 'too_large',
  ) {
    super(message)
    this.name = 'SkillLoadError'
  }
}

export interface SkillDiagnostic {
  path: string
  scope: SkillScope
  message: string
}

export type SkillResolution =
  | { found: true; skill: SkillMetadata }
  | { found: false; ambiguous: boolean; candidates: string[] }

export type SkillInvocationResolution =
  | { found: true; skill: SkillMetadata; shadowed: SkillMetadata[] }
  | { found: false; ambiguous: boolean; candidates: string[] }

export interface LoadedSkill {
  metadata: SkillMetadata
  body: string
  /** Same-named skills hidden by precedence; still reachable via qualifiedName. */
  shadowed: SkillMetadata[]
}

export interface SkillReference {
  /** Relative path inside the skill root. */
  path: string
  content: string
}

export interface SkillRegistry {
  list(): SkillMetadata[]
  resolve(reference: string): SkillResolution
  /** Resolve for direct invocation: bare names use precedence, qualified names stay exact. */
  resolveForInvocation(reference: string): SkillInvocationResolution
  /** Search metadata by text; at most 8 results so a large catalog does not crowd context. */
  search(query: string, limit?: number, include?: (skill: SkillMetadata) => boolean): SkillMetadata[]
  load(reference: string): LoadedSkill
  loadReference(skill: SkillMetadata, reference: string): SkillReference
  reload(): void
  readonly diagnostics: readonly SkillDiagnostic[]
  /** parsed/reused counts from the last scan, used to verify hash-based caching. */
  readonly stats: Readonly<{ parsed: number; reused: number }>
}

interface CacheEntry {
  fingerprint: string
  name: string
  description: string
  whenToUse?: string
  disableModelInvocation: boolean
  userInvocable: boolean
  allowedTools: string[]
  autoLoad: string[]
  extends?: string
}

interface ScannedSkill extends CacheEntry {
  scope: SkillScope
  directory: string
  path: string
}

export function createSkillRegistry(options: { roots: SkillRoot[] }): SkillRegistry {
  const scopes = new Set<SkillScope>()
  for (const root of options.roots) {
    if (scopes.has(root.scope)) {
      throw new Error(MSG.duplicateScope(root.scope))
    }
    scopes.add(root.scope)
  }
  return new Catalog(options.roots)
}

class Catalog implements SkillRegistry {
  private skills: SkillMetadata[] = []
  private currentDiagnostics: SkillDiagnostic[] = []
  private currentStats = { parsed: 0, reused: 0 }
  private readonly cache = new Map<string, CacheEntry>()

  constructor(private readonly roots: SkillRoot[]) {
    this.reload()
  }

  get diagnostics(): readonly SkillDiagnostic[] {
    return this.currentDiagnostics
  }

  get stats(): Readonly<{ parsed: number; reused: number }> {
    return this.currentStats
  }

  list(): SkillMetadata[] {
    return this.skills.map(skill => ({ ...skill }))
  }

  resolve(reference: string): SkillResolution {
    const byQualified = this.skills.filter(skill => skill.qualifiedName === reference)
    if (byQualified.length === 1) return { found: true, skill: { ...byQualified[0] } }
    if (byQualified.length > 1) {
      return { found: false, ambiguous: true, candidates: byQualified.map(skill => skill.qualifiedName) }
    }

    const byName = this.skills.filter(skill => skill.name === reference)
    if (byName.length === 1) return { found: true, skill: { ...byName[0] } }
    if (byName.length > 1) {
      return { found: false, ambiguous: true, candidates: byName.map(skill => skill.qualifiedName) }
    }
    return { found: false, ambiguous: false, candidates: [] }
  }

  resolveForInvocation(reference: string): SkillInvocationResolution {
    const exact = this.resolve(reference)
    if (exact.found) return { found: true, skill: exact.skill, shadowed: [] }

    // resolve() reports ambiguous for every name clash, including across scopes.
    // Here precedence applies; only clashes within one scope are truly ambiguous.
    const byName = this.skills.filter(skill => skill.name === reference)
    if (byName.length === 0) return exact

    const best = [...byName].sort((a, b) => SCOPE_PRECEDENCE[b.scope] - SCOPE_PRECEDENCE[a.scope])[0]
    const sameScope = byName.filter(skill => skill.scope === best.scope)
    if (sameScope.length > 1) {
      return {
        found: false,
        ambiguous: true,
        candidates: sameScope.map(skill => skill.qualifiedName).sort(),
      }
    }

    return {
      found: true,
      skill: { ...best },
      shadowed: byName
        .filter(skill => skill !== best)
        .sort((a, b) => SCOPE_PRECEDENCE[b.scope] - SCOPE_PRECEDENCE[a.scope])
        .map(skill => ({ ...skill })),
    }
  }

  search(
    query: string,
    limit = 8,
    include: (skill: SkillMetadata) => boolean = () => true,
  ): SkillMetadata[] {
    const capped = Math.max(1, Math.min(8, limit))
    const candidates = this.skills.filter(include)
    const normalized = query.trim().toLowerCase()
    const rawTokens = normalized.split(/[\s,;:!?()[\]{}"']+/).filter(token => token !== '')

    if (rawTokens.length === 0) {
      return candidates.slice(0, capped).map(skill => ({ ...skill }))
    }
    const tokens = rawTokens.filter(token => !SEARCH_STOPWORDS.has(token))
    if (tokens.length === 0) return []

    const scored = candidates
      .map(skill => ({ skill, score: scoreSkill(skill, normalized, tokens) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) =>
        b.score - a.score || a.skill.qualifiedName.localeCompare(b.skill.qualifiedName))

    return scored.slice(0, capped).map(entry => ({ ...entry.skill }))
  }

  load(reference: string): LoadedSkill {
    const resolution = this.resolveForInvocation(reference)
    if (!resolution.found) {
      if (resolution.ambiguous) {
        throw new SkillLoadError(
          MSG.ambiguousSameScope(reference, resolution.candidates.join(', ')),
          'ambiguous',
        )
      }
      throw new SkillLoadError(MSG.notFound(reference), 'not_found')
    }

    try {
      return {
        metadata: resolution.skill,
        body: readSkillBody(resolution.skill.path),
        shadowed: resolution.shadowed,
      }
    } catch (err) {
      if (err instanceof SkillParseError) {
        throw new SkillLoadError(MSG.loadFailed(reference, err.message), 'invalid_skill')
      }
      throw err
    }
  }

  loadReference(skill: SkillMetadata, reference: string): SkillReference {
    if (reference.trim() === '' || reference.includes('\0')) {
      throw new SkillLoadError(MSG.emptyReference, 'invalid_reference')
    }
    if (isAbsolute(reference)) {
      throw new SkillLoadError(MSG.absoluteReference(reference), 'invalid_reference')
    }

    const root = realpathSync(dirname(skill.path))
    const target = resolve(root, reference)
    let realTarget: string
    try {
      realTarget = realpathSync(target)
    } catch {
      throw new SkillLoadError(MSG.referenceNotFound(reference), 'invalid_reference')
    }

    const rel = relative(root, realTarget)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new SkillLoadError(MSG.referenceOutsideRoot(reference), 'invalid_reference')
    }

    const stat = statSync(realTarget)
    if (!stat.isFile()) {
      throw new SkillLoadError(MSG.referenceNotFile(reference), 'invalid_reference')
    }
    if (stat.size > MAX_REFERENCE_BYTES) {
      throw new SkillLoadError(
        MSG.referenceTooLarge(stat.size, MAX_REFERENCE_BYTES, reference),
        'too_large',
      )
    }

    const content = readFileSync(realTarget, 'utf-8')
    if (content.includes('\0')) {
      throw new SkillLoadError(MSG.binaryReference(reference), 'invalid_reference')
    }
    return { path: rel.split(process.platform === 'win32' ? '\\' : '/').join('/'), content }
  }

  reload(): void {
    const diagnostics: SkillDiagnostic[] = []
    const stats = { parsed: 0, reused: 0 }
    const scanned: ScannedSkill[] = []
    const seen = new Set<string>()

    for (const root of this.roots) {
      this.scanRoot(root, diagnostics, stats, scanned, seen)
    }

    for (const path of this.cache.keys()) {
      if (!seen.has(path)) this.cache.delete(path)
    }

    this.skills = buildCatalog(scanned, diagnostics)
    this.currentDiagnostics = diagnostics
    this.currentStats = stats
  }

  private scanRoot(
    root: SkillRoot,
    diagnostics: SkillDiagnostic[],
    stats: { parsed: number; reused: number },
    scanned: ScannedSkill[],
    seen: Set<string>,
  ): void {
    if (!existsSync(root.path)) return

    let entries
    try {
      entries = readdirSync(root.path, { withFileTypes: true })
    } catch (err) {
      diagnostics.push({ path: root.path, scope: root.scope, message: MSG.unreadableRoot(String(err)) })
      return
    }

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      // Real directories only: directory symlinks are skipped so we never follow them outside the root.
      if (!entry.isDirectory()) continue

      const path = join(root.path, entry.name, 'SKILL.md')
      let stat
      try {
        stat = lstatSync(path)
      } catch {
        // No SKILL.md: the directory is not a skill.
        continue
      }

      if (stat.isSymbolicLink()) {
        diagnostics.push({ path, scope: root.scope, message: MSG.symlinkSkipped })
        continue
      }
      if (!stat.isFile()) {
        diagnostics.push({ path, scope: root.scope, message: MSG.notRegularFile })
        continue
      }

      try {
        const source = readSkillFrontmatter(path)
        // When description comes from the body, changing the first body line must invalidate the cache.
        const fingerprint = source.hasDescription
          ? source.fingerprint
          : `${source.fingerprint}\0${source.firstBodyLine ?? ''}`
        const cached = this.cache.get(path)
        let parsed: CacheEntry
        if (cached && cached.fingerprint === fingerprint) {
          parsed = cached
          stats.reused += 1
        } else {
          const metadata = parseSkillFrontmatter(source.lines, {
            directoryName: entry.name,
            firstBodyLine: source.firstBodyLine,
          })
          parsed = {
            fingerprint,
            name: metadata.name,
            description: metadata.description,
            disableModelInvocation: metadata.disableModelInvocation ?? false,
            userInvocable: metadata.userInvocable ?? true,
            allowedTools: metadata.allowedTools ?? [],
            autoLoad: metadata.autoLoad ?? [],
            ...(metadata.whenToUse !== undefined && { whenToUse: metadata.whenToUse }),
            ...(metadata.extends !== undefined && { extends: metadata.extends }),
          }
          this.cache.set(path, parsed)
          stats.parsed += 1
        }
        seen.add(path)
        scanned.push({ ...parsed, scope: root.scope, directory: entry.name, path })
      } catch (err) {
        diagnostics.push({
          path,
          scope: root.scope,
          message: err instanceof SkillParseError ? err.message : MSG.unreadableSkill(String(err)),
        })
      }
    }
  }
}

function buildCatalog(scanned: ScannedSkill[], diagnostics: SkillDiagnostic[]): SkillMetadata[] {
  const byName = new Map<string, ScannedSkill[]>()
  const countByScopeAndName = new Map<string, number>()
  for (const skill of scanned) {
    const group = byName.get(skill.name) ?? []
    group.push(skill)
    byName.set(skill.name, group)
    const key = `${skill.scope}\0${skill.name}`
    countByScopeAndName.set(key, (countByScopeAndName.get(key) ?? 0) + 1)
  }

  const catalog: SkillMetadata[] = []
  for (const [name, group] of byName) {
    if (group.length === 1) {
      const [skill] = group
      catalog.push({ ...skill, qualifiedName: name, ambiguous: false })
      continue
    }

    for (const skill of group) {
      const duplicatedInScope = (countByScopeAndName.get(`${skill.scope}\0${name}`) ?? 0) > 1
      // A same-scope name clash also needs the directory so the handle stays unique.
      const qualifiedName = duplicatedInScope
        ? `${skill.scope}:${skill.directory}:${name}`
        : `${skill.scope}:${name}`
      diagnostics.push({
        path: skill.path,
        scope: skill.scope,
        message: duplicatedInScope
          ? MSG.duplicateInScope(name, skill.scope, qualifiedName)
          : MSG.duplicateAcrossScopes(name, qualifiedName),
      })
      catalog.push({ ...skill, qualifiedName, ambiguous: true })
    }
  }

  const scopeRank: Record<SkillScope, number> = { bundled: 0, user: 1, project: 2, enterprise: 3 }
  return catalog.sort((a, b) =>
    scopeRank[a.scope] - scopeRank[b.scope] || a.qualifiedName.localeCompare(b.qualifiedName))
}

// Precedence for bare-name invocation. Display order above keeps the existing catalog order.
const SCOPE_PRECEDENCE: Record<SkillScope, number> = { bundled: 0, project: 1, user: 2, enterprise: 3 }
const MAX_REFERENCE_BYTES = 512 * 1024
// Common function words carry no skill-selection signal; keeping them makes substring matches pick the wrong skill.
const SEARCH_STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'be', 'of', 'to', 'in', 'on', 'for', 'with', 'and', 'or', 'it', 'this', 'that',
  'what', 'how', 'why', 'me', 'my', 'you', 'please', 'when',
  'cho', 'tôi', 'bạn', 'là', 'và', 'có', 'của', 'các', 'này', 'một', 'những', 'được', 'để', 'thì', 'mà', 'với',
  'khi', 'đã', 'sẽ', 'trong', 'từ', 'như', 'nào', 'gì', 'không', 'biết', 'hiện', 'tại', 'bao', 'nhiêu', 'xin',
  'chào', 'khỏe', 'nhé', 'ạ', 'ơi', 'giúp', 'trước', 'sau', 'rồi',
])

function scoreSkill(skill: SkillMetadata, query: string, tokens: string[]): number {
  const name = skill.name.toLowerCase()
  const qualifiedName = skill.qualifiedName.toLowerCase()
  const description = skill.description.toLowerCase()
  const whenToUse = (skill.whenToUse ?? '').toLowerCase()

  let score = 0
  for (const token of tokens) {
    if (name === token) score += 12
    else if (name.includes(token)) score += 6
    if (whenToUse.includes(token)) score += 3
    if (description.includes(token)) score += 2
    if (qualifiedName.includes(token)) score += 1
  }
  if (`${name} ${description} ${whenToUse}`.includes(query)) score += 4
  return score
}
