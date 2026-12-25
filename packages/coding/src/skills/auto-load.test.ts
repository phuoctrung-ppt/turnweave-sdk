import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createSkillRegistry, type SkillRegistry } from './registry.js'
import {
  AUTO_LOAD_MAX_CHARS,
  autoLoadedNames,
  buildAutoLoadBlock,
  expandSkillSet,
  matchesAutoLoad,
  resolveBase,
  selectAutoLoadSkills,
} from './auto-load.js'

let base: string
let bundled: string
let user: string
let project: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'skills-auto-load-'))
  bundled = join(base, 'bundled')
  user = join(base, 'user')
  project = join(base, 'project')
  for (const dir of [bundled, user, project]) mkdirSync(dir, { recursive: true })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function writeSkill(root: string, name: string, extra = '', body = `# ${name} body\n`): void {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: desc ${name}\n${extra}---\n${body}`, 'utf-8')
}

function registry(): SkillRegistry {
  return createSkillRegistry({
    roots: [
      { scope: 'bundled', path: bundled },
      { scope: 'user', path: user },
      { scope: 'project', path: project },
    ],
  })
}

function byName(reg: SkillRegistry, qualifiedName: string) {
  return reg.list().find(skill => skill.qualifiedName === qualifiedName)!
}

describe('matchesAutoLoad', () => {
  beforeEach(() => {
    writeSkill(bundled, 'design', 'auto-load: [ui, giao diện, landing page, css]\n')
  })

  it('matches whole words and phrases, ignoring case', () => {
    const design = byName(registry(), 'design')
    expect(matchesAutoLoad(design, 'fix the UI.')).toBe(true)
    expect(matchesAutoLoad(design, 'Sửa giao diện trang login')).toBe(true)
    expect(matchesAutoLoad(design, 'Build a Landing Page for the event')).toBe(true)
  })

  it('does not match a keyword inside another word', () => {
    const design = byName(registry(), 'design')
    expect(matchesAutoLoad(design, 'build the API')).toBe(false)
    expect(matchesAutoLoad(design, 'convert styles to scss')).toBe(false)
    expect(matchesAutoLoad(design, 'giao diệnx')).toBe(false)
  })
})

describe('expandSkillSet', () => {
  it('puts the base first, then extenders and same-name skills by scope', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\n')
    writeSkill(project, 'designer', 'extends: design\n')
    writeSkill(project, 'design')
    writeSkill(user, 'brand', 'extends: design\n')
    const reg = registry()

    expect(expandSkillSet(reg, byName(reg, 'bundled:design')).map(skill => skill.qualifiedName))
      .toEqual(['bundled:design', 'brand', 'project:design', 'designer'])
  })

  it('keeps a skill whose extends target does not exist usable on its own', () => {
    writeSkill(project, 'orphan', 'extends: missing\nauto-load: [orphan]\n')
    const reg = registry()

    expect(expandSkillSet(reg, byName(reg, 'orphan')).map(skill => skill.name)).toEqual(['orphan'])
    expect(selectAutoLoadSkills(reg, 'run orphan now').map(skill => skill.name)).toEqual(['orphan'])
  })
})

describe('selectAutoLoadSkills', () => {
  it('never selects a skill the model may not invoke', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\ndisable-model-invocation: true\n')
    expect(selectAutoLoadSkills(registry(), 'fix the ui')).toEqual([])
  })

  it('selects the base with its extensions when an extension has no keywords', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\n')
    writeSkill(project, 'designer', 'extends: design\n')
    expect(selectAutoLoadSkills(registry(), 'fix the ui').map(skill => skill.name)).toEqual(['design', 'designer'])
  })

  it('caps the selection at three skills', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\n')
    for (const name of ['a1', 'a2', 'a3', 'a4']) writeSkill(project, name, 'extends: design\n')
    expect(selectAutoLoadSkills(registry(), 'fix the ui')).toHaveLength(3)
  })

  it('skips skills that are already loaded', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\n')
    writeSkill(project, 'designer', 'extends: design\n')
    expect(selectAutoLoadSkills(registry(), 'fix the ui', new Set(['design'])).map(skill => skill.name))
      .toEqual(['designer'])
  })

  it('returns nothing when no keyword matches', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\n')
    expect(selectAutoLoadSkills(registry(), 'write release notes')).toEqual([])
  })
})

describe('buildAutoLoadBlock and autoLoadedNames', () => {
  it('wraps each body in a marker that autoLoadedNames reads back', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\n', '# DESIGN BODY\n')
    const reg = registry()
    const block = buildAutoLoadBlock(reg, [byName(reg, 'design')])

    expect(block.text).toContain('<auto-loaded-skill name="design">')
    expect(block.text).toContain('# DESIGN BODY')
    expect(block.loaded.map(skill => skill.name)).toEqual(['design'])
    expect(autoLoadedNames([{ role: 'user', content: block.text }, { role: 'assistant', content: '<auto-loaded-skill name="x">' }]))
      .toEqual(new Set(['design']))
  })

  it('leaves out a body that would exceed the character budget and names it instead', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\n', '# small\n')
    writeSkill(project, 'huge', 'extends: design\n', `${'x'.repeat(AUTO_LOAD_MAX_CHARS)}\n`)
    const reg = registry()
    const block = buildAutoLoadBlock(reg, [byName(reg, 'design'), byName(reg, 'huge')])

    expect(block.loaded.map(skill => skill.name)).toEqual(['design'])
    expect(block.skipped.map(skill => skill.name)).toEqual(['huge'])
    expect(block.text).toContain('load_skill')
    expect(block.text).toContain('huge')
    expect(block.text).not.toContain('<auto-loaded-skill name="huge">')
  })

  it('returns an empty block when nothing fits', () => {
    expect(buildAutoLoadBlock(registry(), [])).toEqual({ text: '', loaded: [], skipped: [] })
  })
})

describe('resolveBase', () => {
  it('returns the extends target, the earliest same-name copy, or the skill itself', () => {
    writeSkill(bundled, 'design', 'auto-load: [ui]\n')
    writeSkill(project, 'design')
    writeSkill(project, 'designer', 'extends: design\n')
    writeSkill(project, 'orphan', 'extends: missing\n')
    const reg = registry()

    expect(resolveBase(reg, byName(reg, 'designer')).qualifiedName).toBe('bundled:design')
    expect(resolveBase(reg, byName(reg, 'project:design')).qualifiedName).toBe('bundled:design')
    expect(resolveBase(reg, byName(reg, 'orphan')).name).toBe('orphan')
  })

  it('loads the base first when only an extender matches the message', () => {
    writeSkill(bundled, 'design')
    writeSkill(project, 'designer', 'extends: design\nauto-load: [brand]\n')
    expect(selectAutoLoadSkills(registry(), 'apply the brand colors').map(skill => skill.name))
      .toEqual(['design', 'designer'])
  })
})
