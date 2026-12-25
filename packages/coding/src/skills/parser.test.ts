import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SKILL_FRONTMATTER_LIMIT, SkillParseError, parseSkillFrontmatter, readSkillFrontmatter } from './parser.js'

let base: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'skill-parser-'))
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function writeSkill(content: string): string {
  const dir = join(base, 'skill')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'SKILL.md')
  writeFileSync(path, content, 'utf-8')
  return path
}

function parseText(content: string) {
  return parseSkillFrontmatter(readSkillFrontmatter(writeSkill(content)).lines)
}

describe('readSkillFrontmatter', () => {
  it('reads name and description from a valid frontmatter block', () => {
    const meta = parseText('---\nname: brainstorm\ndescription: Explore ideas\n---\n# Body\n')
    expect(meta).toEqual({ name: 'brainstorm', description: 'Explore ideas' })
  })

  it('does not read the body: a large body after frontmatter is not needed', () => {
    const body = 'x'.repeat(2 * 1024 * 1024)
    const path = writeSkill(`---\nname: big\ndescription: Large body skill\n---\n${body}`)
    const raw = readSkillFrontmatter(path)
    expect(raw.lines.join('\n')).toContain('name: big')
    expect(raw.lines.join('\n')).not.toContain('xxxx')
  })

  it('rejects a frontmatter block that never closes within the read limit', () => {
    const filler = 'a: b\n'.repeat(Math.ceil(SKILL_FRONTMATTER_LIMIT / 5) + 10)
    expect(() => readSkillFrontmatter(writeSkill(`---\nname: x\n${filler}`)))
      .toThrow(SkillParseError)
  })

  it('rejects a file without an opening frontmatter delimiter', () => {
    expect(() => readSkillFrontmatter(writeSkill('# no frontmatter\n')))
      .toThrow(/frontmatter/)
  })

  it('rejects a frontmatter block without a closing delimiter', () => {
    expect(() => readSkillFrontmatter(writeSkill('---\nname: x\ndescription: y\n')))
      .toThrow(/---/)
  })

  it('fingerprint changes when frontmatter changes but not when only the body changes', () => {
    const a = readSkillFrontmatter(writeSkill('---\nname: x\ndescription: one\n---\nbody A\n'))
    const b = readSkillFrontmatter(writeSkill('---\nname: x\ndescription: one\n---\nbody B\n'))
    const c = readSkillFrontmatter(writeSkill('---\nname: x\ndescription: two\n---\nbody A\n'))
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(a.fingerprint).not.toBe(c.fingerprint)
  })
})

describe('parseSkillFrontmatter', () => {
  it('joins folded block scalars into one line', () => {
    const meta = parseText('---\nname: planner\ndescription: >\n  Plan work\n  in read-only mode\n---\n')
    expect(meta.description).toBe('Plan work in read-only mode')
  })

  it('keeps line breaks for literal block scalars', () => {
    const meta = parseText('---\nname: planner\ndescription: |\n  first\n  second\n---\n')
    expect(meta.description).toBe('first\nsecond')
  })

  it('accepts block indicators with chomping and trailing comments', () => {
    expect(parseText('---\nname: x\ndescription: >-\n  folded\n  text\n---\n').description)
      .toBe('folded text')
    expect(parseText('---\nname: x\ndescription: |+\n  literal\n  text\n---\n').description)
      .toBe('literal\ntext')
    expect(parseText('---\nname: x\ndescription: > # note\n  folded\n---\n').description)
      .toBe('folded')
    expect(() => parseText('---\nname: x\ndescription: >2-\n  weird\n---\n')).toThrow(/indicator/)
  })

  it('does not treat an indented --- inside a literal block as the closing delimiter', () => {
    const meta = parseText('---\nname: x\ndescription: |\n  first\n  ---\n  second\n---\n')
    expect(meta.description).toBe('first\n---\nsecond')
  })

  it('keeps # lines as content inside block scalars', () => {
    expect(parseText('---\nname: x\ndescription: |\n  first\n  # heading\n  second\n---\n').description)
      .toBe('first\n# heading\nsecond')
    expect(parseText('---\nname: x\ndescription: >\n  # only line\n---\n').description)
      .toBe('# only line')
  })

  it('still ignores indented # comments outside block scalars', () => {
    const meta = parseText('---\nname: x\n  # note\ndescription: ok\n---\n')
    expect(meta.description).toBe('ok')
  })

  it('skips column-0 comments that end a block scalar', () => {
    const meta = parseText('---\nname: x\ndescription: |\n  text\n# note\nlicense: MIT\n---\n')
    expect(meta.description).toBe('text')
  })

  it('skips less-indented comments that end a block scalar', () => {
    const literal = parseText('---\nname: x\ndescription: |\n  text\n # note\nlicense: MIT\n---\n')
    expect(literal.description).toBe('text')
    const folded = parseText('---\nname: x\ndescription: >\n  text\n # note\nlicense: MIT\n---\n')
    expect(folded.description).toBe('text')
  })

  it('rejects non-comment content dedented below a block scalar', () => {
    expect(() => parseText('---\nname: x\ndescription: |\n  text\n oops\n---\n'))
      .toThrow(/does not match the block scalar/)
  })

  it('unescapes double-quoted and single-quoted values', () => {
    const meta = parseText('---\nname: "quoted"\ndescription: \'it\'\'s "fine"\'\n---\n')
    expect(meta).toEqual({ name: 'quoted', description: 'it\'s "fine"' })
  })

  it('allows a trailing comment after a quoted value', () => {
    expect(parseText('---\nname: x\ndescription: "ok: yes" # note\n---\n').description).toBe('ok: yes')
  })

  it('rejects text after a quoted value that is not a comment', () => {
    expect(() => parseText('---\nname: x\ndescription: "ok" junk\n---\n')).toThrow(/content after the quoted string/)
  })

  it('keeps colons inside plain values', () => {
    const meta = parseText('---\nname: x\ndescription: Use when: debugging\n---\n')
    expect(meta.description).toBe('Use when: debugging')
  })

  it('ignores comments and unknown metadata keys', () => {
    const meta = parseText('---\n# comment\nname: x\nlicense: MIT\ndescription: ok # trailing\n---\n')
    expect(meta).toEqual({ name: 'x', description: 'ok' })
  })

  it('rejects a missing name with the field name', () => {
    expect(() => parseText('---\ndescription: ok\n---\n')).toThrow(/name: required/)
  })

  it('rejects a missing or empty description', () => {
    expect(() => parseText('---\nname: x\n---\n')).toThrow(/description: required/)
    expect(() => parseText('---\nname: x\ndescription: ""\n---\n')).toThrow(/description: must not be empty/)
  })

  it('rejects a description that is only a comment', () => {
    expect(() => parseText('---\nname: x\ndescription: # TODO write this\n---\n'))
      .toThrow(/description: must not be empty/)
    expect(() => parseText('---\nname: x\ndescription:\t# TODO\n---\n'))
      .toThrow(/description: must not be empty/)
    expect(() => parseText('---\nname: x\ndescription: #\n---\n'))
      .toThrow(/description: must not be empty/)
  })

  it('rejects names that could break namespacing or paths', () => {
    expect(() => parseText('---\nname: a:b\ndescription: ok\n---\n')).toThrow(/name/)
    expect(() => parseText('---\nname: ../evil\ndescription: ok\n---\n')).toThrow(/name/)
    expect(() => parseText('---\nname: has space\ndescription: ok\n---\n')).toThrow(/name/)
  })

  it('accepts names with capitals, dots and underscores', () => {
    expect(parseText('---\nname: OpenCode\ndescription: ok\n---\n').name).toBe('OpenCode')
    expect(parseText('---\nname: v1.test_skill\ndescription: ok\n---\n').name).toBe('v1.test_skill')
  })

  it('rejects duplicate keys instead of letting one silently win', () => {
    expect(() => parseText('---\nname: a\nname: b\ndescription: ok\n---\n')).toThrow(/duplicated/)
  })

  it('skips the Claude Code metadata map instead of rejecting the skill', () => {
    const meta = parseText('---\nname: x\ndescription: ok\nmetadata:\n  owner: me\n  version: 2\n---\n')
    expect(meta).toEqual({ name: 'x', description: 'ok' })
  })

  it('still rejects other nested YAML structures that the subset parser does not support', () => {
    expect(() => parseText('---\nname: x\ndescription: [a, b]\n---\n')).toThrow(/not supported/)
    expect(() => parseText('---\nname: x\ndescription:\n  - item\n---\n')).toThrow(/not supported/)
  })

  it('falls back to the directory name and first body line when fields are absent', () => {
    const raw = readSkillFrontmatter(writeSkill('---\n---\n# My Skill\n\nBody\n'))
    expect(raw.firstBodyLine).toBe('My Skill')

    const meta = parseSkillFrontmatter(raw.lines, {
      directoryName: 'my-skill',
      firstBodyLine: raw.firstBodyLine,
    })
    expect(meta).toEqual({ name: 'my-skill', description: 'My Skill' })
  })

  it('does not fall back for explicitly empty required fields', () => {
    const raw = readSkillFrontmatter(writeSkill('---\nname: ""\ndescription: ok\n---\n# Body\n'))
    expect(() => parseSkillFrontmatter(raw.lines, {
      directoryName: 'fallback',
      firstBodyLine: raw.firstBodyLine,
    })).toThrow(/name: must not be empty/)

    const emptyDescription = readSkillFrontmatter(writeSkill('---\nname: x\ndescription: ""\n---\n# Body\n'))
    expect(() => parseSkillFrontmatter(emptyDescription.lines, {
      directoryName: 'x',
      firstBodyLine: emptyDescription.firstBodyLine,
    })).toThrow(/description: must not be empty/)
  })

  it('reads Claude Code invocation flags and allowed-tools', () => {
    const meta = parseText([
      '---',
      'name: planner',
      'description: Plan work',
      'when_to_use: Use when the user asks for a read-only plan',
      'disable-model-invocation: true',
      'user-invocable: false',
      'allowed-tools: Read, Grep, Bash(git:*)',
      '---',
    ].join('\n'))

    expect(meta).toEqual({
      name: 'planner',
      description: 'Plan work',
      whenToUse: 'Use when the user asks for a read-only plan',
      disableModelInvocation: true,
      userInvocable: false,
      allowedTools: ['Read', 'Grep', 'Bash(git:*)'],
    })
  })

  it('accepts allowed-tools as a YAML list or bracket list', () => {
    expect(parseText('---\nname: x\ndescription: ok\nallowed-tools:\n  - Read\n  - Grep\n---\n').allowedTools)
      .toEqual(['Read', 'Grep'])
    expect(parseText('---\nname: x\ndescription: ok\nallowed-tools: [Read, Grep]\n---\n').allowedTools)
      .toEqual(['Read', 'Grep'])
  })

  it('reads auto-load keywords as an inline list, keeping phrases and normalizing case', () => {
    expect(parseText('---\nname: x\ndescription: ok\nauto-load: [ui, Landing Page, giao diện, UI]\n---\n').autoLoad)
      .toEqual(['ui', 'landing page', 'giao diện'])
  })

  it('reads auto-load keywords as a YAML list with quotes', () => {
    expect(parseText('---\nname: x\ndescription: ok\nauto-load:\n  - ui\n  - "front-end"\n  - landing page\n---\n').autoLoad)
      .toEqual(['ui', 'front-end', 'landing page'])
  })

  it('rejects an auto-load list without the closing bracket', () => {
    expect(() => parseText('---\nname: x\ndescription: ok\nauto-load: [ui, css\n---\n')).toThrow(/auto-load/)
  })

  it('reads extends as a skill name and rejects invalid names', () => {
    expect(parseText('---\nname: designer\ndescription: ok\nextends: design\n---\n').extends).toBe('design')
    expect(() => parseText('---\nname: x\ndescription: ok\nextends: bad name\n---\n')).toThrow(/extends/)
  })

  it('rejects invalid boolean invocation flags', () => {
    expect(() => parseText('---\nname: x\ndescription: ok\ndisable-model-invocation: maybe\n---\n'))
      .toThrow(/disable-model-invocation/)
    expect(() => parseText('---\nname: x\ndescription: ok\nuser-invocable: 1\n---\n'))
      .toThrow(/user-invocable/)
  })

  it('rejects an overlong description', () => {
    const long = 'a'.repeat(1025)
    expect(() => parseText(`---\nname: x\ndescription: ${long}\n---\n`)).toThrow(/description: exceeds 1024/)
  })
})
