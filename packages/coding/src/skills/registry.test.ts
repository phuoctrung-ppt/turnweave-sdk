import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SkillLoadError, createSkillRegistry, type SkillRoot } from './registry.js'

let base: string
let bundled: string
let user: string
let project: string
let enterprise: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'skill-registry-'))
  bundled = join(base, 'bundled')
  user = join(base, 'user')
  project = join(base, 'project')
  enterprise = join(base, 'enterprise')
  for (const dir of [bundled, user, project, enterprise]) mkdirSync(dir, { recursive: true })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function writeSkill(root: string, dirName: string, name: string, description = `desc ${name}`, body = '# body\n', extra = ''): string {
  const dir = join(root, dirName)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'SKILL.md')
  writeFileSync(path, `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}`, 'utf-8')
  return path
}

function roots(): SkillRoot[] {
  return [
    { scope: 'bundled', path: bundled },
    { scope: 'user', path: user },
    { scope: 'project', path: project },
    { scope: 'enterprise', path: enterprise },
  ]
}

describe('createSkillRegistry', () => {
  it('loads metadata from all roots at construction, ordered by scope', () => {
    writeSkill(bundled, 'plan', 'plan')
    writeSkill(project, 'custom', 'custom')
    writeSkill(user, 'debug', 'debug')
    const registry = createSkillRegistry({ roots: roots() })

    expect(registry.list().map(skill => [skill.scope, skill.name]))
      .toEqual([['bundled', 'plan'], ['user', 'debug'], ['project', 'custom']])
    expect(registry.diagnostics).toEqual([])
  })

  it('exposes auto-load keywords and extends in metadata, defaulting auto-load to empty', () => {
    writeSkill(bundled, 'design', 'design', 'desc', '# body\n', 'auto-load: [ui, giao diện]\n')
    writeSkill(project, 'designer', 'designer', 'desc', '# body\n', 'extends: design\n')
    const registry = createSkillRegistry({ roots: roots() })

    const design = registry.list().find(skill => skill.name === 'design')!
    const designer = registry.list().find(skill => skill.name === 'designer')!
    expect(design.autoLoad).toEqual(['ui', 'giao diện'])
    expect(design.extends).toBeUndefined()
    expect(designer.autoLoad).toEqual([])
    expect(designer.extends).toBe('design')
  })

  it('skips a skill with broken frontmatter and reports it with the path', () => {
    const bad = join(bundled, 'bad', 'SKILL.md')
    mkdirSync(join(bundled, 'bad'), { recursive: true })
    writeFileSync(bad, '---\nname: has space\ndescription: ok\n---\nbody\n', 'utf-8')
    writeSkill(bundled, 'good', 'good')

    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.list().map(skill => skill.name)).toEqual(['good'])
    expect(registry.diagnostics).toHaveLength(1)
    expect(registry.diagnostics[0].path).toBe(bad)
    expect(registry.diagnostics[0].message).toMatch(/name/)
  })

  it('applies Claude Code fallbacks for missing name and description', () => {
    mkdirSync(join(bundled, 'fallback-skill'), { recursive: true })
    writeFileSync(
      join(bundled, 'fallback-skill', 'SKILL.md'),
      '---\nmetadata:\n  owner: team\n---\n# Fallback Skill\n\nBody\n',
      'utf-8',
    )

    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.list()).toMatchObject([{
      name: 'fallback-skill',
      description: 'Fallback Skill',
      disableModelInvocation: false,
      userInvocable: true,
      allowedTools: [],
    }])
    expect(registry.diagnostics).toEqual([])
  })

  it('namespaces same-name skills across scopes instead of silently shadowing', () => {
    writeSkill(bundled, 'debug', 'debug')
    const projectPath = writeSkill(project, 'debug', 'debug')

    const registry = createSkillRegistry({ roots: roots() })
    const skills = registry.list()
    expect(skills.map(skill => skill.qualifiedName).sort())
      .toEqual(['bundled:debug', 'project:debug'])
    expect(registry.resolve('debug')).toEqual({
      found: false,
      ambiguous: true,
      candidates: ['bundled:debug', 'project:debug'],
    })
    expect(registry.resolve('project:debug')).toMatchObject({ found: true, skill: { path: projectPath } })
    expect(registry.diagnostics.some(diagnostic => diagnostic.message.includes('debug') && diagnostic.path === projectPath))
      .toBe(true)
  })

  it('keeps duplicate names inside one scope addressable by directory', () => {
    const one = writeSkill(bundled, 'one', 'same')
    const two = writeSkill(bundled, 'two', 'same')

    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.list()).toHaveLength(2)
    expect(registry.list().every(skill => skill.ambiguous)).toBe(true)
    expect(registry.list().map(skill => skill.qualifiedName).sort())
      .toEqual(['bundled:one:same', 'bundled:two:same'])
    expect(registry.resolve('same')).toEqual({
      found: false,
      ambiguous: true,
      candidates: ['bundled:one:same', 'bundled:two:same'],
    })
    expect(registry.resolve('bundled:one:same')).toMatchObject({ found: true, skill: { path: one } })
    expect(registry.resolve('bundled:two:same')).toMatchObject({ found: true, skill: { path: two } })
    expect(registry.resolve('bundled:same')).toEqual({ found: false, ambiguous: false, candidates: [] })
    expect(registry.diagnostics).toHaveLength(2)
    expect(registry.diagnostics.every(diagnostic => /within scope/.test(diagnostic.message))).toBe(true)
  })

  it('keeps a unique skill in another scope addressable when one scope has duplicates', () => {
    writeSkill(bundled, 'one', 'same')
    writeSkill(bundled, 'two', 'same')
    writeSkill(user, 'only', 'same')

    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.list().map(skill => skill.qualifiedName).sort())
      .toEqual(['bundled:one:same', 'bundled:two:same', 'user:same'])
    expect(registry.resolve('user:same')).toMatchObject({ found: true, skill: { scope: 'user' } })
    expect(registry.diagnostics.filter(diagnostic => diagnostic.scope === 'user'))
      .toHaveLength(1)
    expect(registry.diagnostics.find(diagnostic => diagnostic.scope === 'user')?.message)
      .toMatch(/multiple scopes/)
  })

  it('never executes scripts found inside a skill directory during scan', () => {
    const dir = join(bundled, 'exec', 'scripts')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(bundled, 'exec', 'SKILL.md'), '---\nname: exec\ndescription: ok\n---\n', 'utf-8')
    const marker = join(base, 'executed')
    const script = join(dir, 'install.sh')
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`, 'utf-8')
    chmodSync(script, 0o755)

    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.list().map(skill => skill.name)).toEqual(['exec'])
    expect(existsSync(marker)).toBe(false)
  })

  it('does not follow a SKILL.md symlink pointing outside its root', () => {
    const outside = writeSkill(base, 'outside', 'outside')
    mkdirSync(join(bundled, 'linked'), { recursive: true })
    symlinkSync(outside, join(bundled, 'linked', 'SKILL.md'))

    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.list()).toEqual([])
    expect(registry.diagnostics).toHaveLength(1)
    expect(registry.diagnostics[0].message).toMatch(/symlink/)
  })

  it('ignores missing roots without diagnostics', () => {
    const registry = createSkillRegistry({ roots: [{ scope: 'bundled', path: join(base, 'missing') }] })
    expect(registry.list()).toEqual([])
    expect(registry.diagnostics).toEqual([])
  })

  it('rejects two roots for the same scope so disambiguated handles stay unique', () => {
    expect(() => createSkillRegistry({
      roots: [
        { scope: 'user', path: bundled },
        { scope: 'user', path: project },
      ],
    })).toThrow(/scope "user" is duplicated/)
  })

  it('reload picks up changed, added and removed skills', () => {
    const path = writeSkill(bundled, 'debug', 'debug', 'old description')
    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.resolve('debug')).toMatchObject({ found: true, skill: { description: 'old description' } })

    writeSkill(bundled, 'debug', 'debug', 'new description')
    registry.reload()
    expect(registry.resolve('debug')).toMatchObject({ found: true, skill: { description: 'new description' } })

    writeSkill(bundled, 'review', 'review')
    rmSync(path)
    registry.reload()

    expect(registry.resolve('debug')).toEqual({ found: false, ambiguous: false, candidates: [] })
    expect(registry.resolve('review')).toMatchObject({ found: true, skill: { description: 'desc review' } })
  })

  it('reuses cached metadata when frontmatter is unchanged and reparses when it changes', () => {
    writeSkill(bundled, 'debug', 'debug', 'one')
    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.stats).toEqual({ parsed: 1, reused: 0 })
    expect(registry.resolve('debug')).toMatchObject({ found: true, skill: { description: 'one' } })

    registry.reload()
    expect(registry.stats).toEqual({ parsed: 0, reused: 1 })
    expect(registry.resolve('debug')).toMatchObject({ found: true, skill: { description: 'one' } })

    writeSkill(bundled, 'debug', 'debug', 'one', '# a completely different body\n')
    registry.reload()
    expect(registry.stats).toEqual({ parsed: 0, reused: 1 })
    expect(registry.resolve('debug')).toMatchObject({ found: true, skill: { description: 'one' } })

    writeSkill(bundled, 'debug', 'debug', 'two')
    registry.reload()
    expect(registry.stats).toEqual({ parsed: 1, reused: 0 })
    expect(registry.resolve('debug')).toMatchObject({ found: true, skill: { description: 'two' } })
  })

  it('reparses when a description derived from the body changes', () => {
    const dir = join(bundled, 'derived')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'SKILL.md')
    writeFileSync(path, '---\nname: derived\n---\n# One\n', 'utf-8')

    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.resolve('derived')).toMatchObject({ found: true, skill: { description: 'One' } })
    expect(registry.stats).toEqual({ parsed: 1, reused: 0 })

    writeFileSync(path, '---\nname: derived\n---\n# Two\n', 'utf-8')
    registry.reload()
    expect(registry.stats).toEqual({ parsed: 1, reused: 0 })
    expect(registry.resolve('derived')).toMatchObject({ found: true, skill: { description: 'Two' } })
  })

  it('resolves bare names by enterprise > user > project > bundled and keeps shadowed handles', () => {
    const bundledPath = writeSkill(bundled, 'debug', 'debug')
    writeSkill(project, 'debug', 'debug')
    writeSkill(user, 'debug', 'debug')
    const enterprisePath = writeSkill(enterprise, 'debug', 'debug')

    const registry = createSkillRegistry({ roots: roots() })
    const resolution = registry.resolveForInvocation('debug')
    expect(resolution.found).toBe(true)
    if (!resolution.found) return
    expect(resolution.skill.path).toBe(enterprisePath)
    expect(resolution.shadowed.map(skill => skill.scope).sort())
      .toEqual(['bundled', 'project', 'user'])
    expect(registry.resolve('bundled:debug')).toMatchObject({ found: true, skill: { path: bundledPath } })
    expect(registry.load('bundled:debug').metadata.path).toBe(bundledPath)
  })

  it('keeps same-scope duplicates ambiguous for direct invocation', () => {
    writeSkill(bundled, 'one', 'same')
    writeSkill(bundled, 'two', 'same')

    const registry = createSkillRegistry({ roots: roots() })
    expect(registry.resolveForInvocation('same')).toEqual({
      found: false,
      ambiguous: true,
      candidates: ['bundled:one:same', 'bundled:two:same'],
    })
  })

  it('searches metadata by text, ranks name matches and caps results at 8', () => {
    for (let index = 0; index < 10; index++) {
      writeSkill(
        bundled,
        `skill-${index}`,
        `skill-${index}`,
        index === 9 ? 'Debugging and planning workflows' : `Generic helper ${index}`,
      )
    }

    const registry = createSkillRegistry({ roots: roots() })
    const matches = registry.search('debugging', 20)
    expect(matches).toHaveLength(1)
    expect(matches[0].name).toBe('skill-9')

    expect(registry.search('', 20)).toHaveLength(8)
    expect(registry.search('skill-', 20)).toHaveLength(8)
    expect(registry.search('nothing-matches-this', 20)).toEqual([])
  })

  it('loads only the selected body and resolves references inside the skill root', () => {
    const dir = join(bundled, 'debug')
    mkdirSync(join(dir, 'references'), { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: debug\ndescription: Debug\n---\n# Debug body\n', 'utf-8')
    writeFileSync(join(dir, 'references', 'guide.md'), 'guide content', 'utf-8')

    const registry = createSkillRegistry({ roots: roots() })
    const loaded = registry.load('debug')
    expect(loaded.metadata.name).toBe('debug')
    expect(loaded.body).toContain('# Debug body')
    expect(loaded.body).not.toContain('description: Debug')

    const reference = registry.loadReference(loaded.metadata, 'references/guide.md')
    expect(reference.path).toBe('references/guide.md')
    expect(reference.content).toBe('guide content')
  })

  it('rejects path traversal, absolute paths and symlink escapes in references', () => {
    const dir = join(bundled, 'debug')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: debug\ndescription: Debug\n---\nbody\n', 'utf-8')
    writeFileSync(join(base, 'outside.md'), 'outside secret', 'utf-8')
    symlinkSync(join(base, 'outside.md'), join(dir, 'linked.md'))

    const registry = createSkillRegistry({ roots: roots() })
    const skill = registry.resolve('debug')
    expect(skill.found).toBe(true)
    if (!skill.found) return

    expect(() => registry.loadReference(skill.skill, '../outside.md')).toThrow(SkillLoadError)
    expect(() => registry.loadReference(skill.skill, join(base, 'outside.md'))).toThrow(SkillLoadError)
    expect(() => registry.loadReference(skill.skill, 'linked.md')).toThrow(SkillLoadError)
    expect(() => registry.loadReference(skill.skill, 'missing.md')).toThrow(SkillLoadError)
  })
})
