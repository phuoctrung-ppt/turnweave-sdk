import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { bundledSkillsDir } from '../skills/defaults.js'
import { createSkillRegistry } from '../skills/registry.js'
import { formatSkillCatalog } from './skills-cli.js'

describe('formatSkillCatalog', () => {
  it('liệt kê skill bundled và đánh dấu skill chỉ người dùng gọi', () => {
    const registry = createSkillRegistry({ roots: [{ scope: 'bundled', path: bundledSkillsDir() }] })
    const text = formatSkillCatalog(registry)
    expect(text).toContain('plan')
    expect(text).toContain('implement')
    expect(text).not.toContain('brainstorming')
    expect(text).toContain('[user only]')
  })

  it('rút gọn mô tả dài để mỗi skill nằm trên một dòng', () => {
    const root = mkdtempSync(join(tmpdir(), 'skills-long-'))
    mkdirSync(join(root, 'long'))
    writeFileSync(
      join(root, 'long', 'SKILL.md'),
      `---\nname: long\ndescription: ${'mô tả rất dài '.repeat(30)}\n---\n# body\n`,
      'utf-8',
    )
    const registry = createSkillRegistry({ roots: [{ scope: 'project', path: root }] })

    const line = formatSkillCatalog(registry).split('\n').find(item => item.startsWith('long'))
    expect(line).toBeDefined()
    expect(line!.length).toBeLessThanOrEqual(160)
    expect(line).toContain('…')
  })

  it('hiển thị cảnh báo cho skill lỗi frontmatter', () => {
    const root = mkdtempSync(join(tmpdir(), 'skills-cli-'))
    mkdirSync(join(root, 'broken'))
    writeFileSync(join(root, 'broken', 'SKILL.md'), 'không có frontmatter\n', 'utf-8')
    const registry = createSkillRegistry({ roots: [{ scope: 'project', path: root }] })

    const text = formatSkillCatalog(registry)
    expect(text).toContain('⚠ project')
    expect(text).toContain('frontmatter')
  })
})
