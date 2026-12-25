import { describe, expect, it } from 'vitest'
import { createSkillRegistry } from './registry.js'
import { bundledSkillsDir } from './defaults.js'

const PLANNING = ['implement', 'plan']
const WORKFLOWS = ['commit', 'debug', 'document', 'pr', 'refactor', 'review', 'test']

describe('bundled planning skills', () => {
  const registry = createSkillRegistry({
    roots: [{ scope: 'bundled', path: bundledSkillsDir() }],
  })

  it('ships plan and implement as explicit user workflows', () => {
    const skills = registry.list().filter(skill => PLANNING.includes(skill.name))
    expect(skills.map(skill => skill.name).sort()).toEqual(PLANNING)
    for (const skill of skills) {
      expect(skill.scope).toBe('bundled')
      expect(skill.disableModelInvocation).toBe(true)
      expect(skill.userInvocable).toBe(true)
    }
  })

  it('plan is read-only and implement requires verification evidence', () => {
    const plan = registry.load('plan')
    expect(plan.body).toMatch(/chỉ đọc|read-only/i)
    expect(plan.body).toMatch(/tiêu chí nghiệm thu|acceptance criteria/i)

    const implement = registry.load('implement')
    expect(implement.body).toMatch(/kiểm chứng|verification/i)
    expect(implement.body).toMatch(/task|T\d+/i)

    expect(registry.resolve('brainstorming').found).toBe(false)
  })
})

describe('bundled workflow skills (T16)', () => {
  const registry = createSkillRegistry({
    roots: [{ scope: 'bundled', path: bundledSkillsDir() }],
  })

  it('ships debug, test, review, refactor, document, commit and pr', () => {
    const names = registry.list().map(skill => skill.name)
    expect(names).toEqual(expect.arrayContaining(WORKFLOWS))
    expect(registry.diagnostics.filter(diagnostic => diagnostic.scope === 'bundled')).toEqual([])
  })

  it('commit and pr are never triggered by the model', () => {
    for (const name of ['commit', 'pr']) {
      const skill = registry.resolve(name)
      expect(skill.found).toBe(true)
      if (!skill.found) continue
      expect(skill.skill.disableModelInvocation).toBe(true)
      expect(skill.skill.userInvocable).toBe(true)
    }
  })

  it('model-invocable workflows are discoverable by search', () => {
    for (const name of ['debug', 'test', 'review', 'refactor', 'document']) {
      const skill = registry.resolve(name)
      expect(skill.found).toBe(true)
      if (!skill.found) continue
      expect(skill.skill.disableModelInvocation).toBe(false)
    }
  })

  it('debug requires reproduction evidence before a root cause', () => {
    const body = registry.load('debug').body
    expect(body).toMatch(/tái hiện|reproduc/i)
    expect(body).toMatch(/nguyên nhân gốc|root cause/i)
    expect(body).toMatch(/bằng chứng|evidence/i)
  })

  it('review is read-only and reports locations', () => {
    const body = registry.load('review').body
    expect(body).toMatch(/chỉ đọc|read-only/i)
    expect(body).toMatch(/file:line|vị trí/i)
    expect(body).toMatch(/không sửa|do not modify/i)
  })

  it('refactor checks behavior before and after the change', () => {
    const body = registry.load('refactor').body
    expect(body).toMatch(/hành vi|behavior/i)
    expect(body).toMatch(/trước khi sửa|baseline/i)
    expect(body).toMatch(/sau cùng|after/i)
  })

  it('test forbids weakening assertions or skipping tests', () => {
    const body = registry.load('test').body
    expect(body).toMatch(/assertion|khẳng định/i)
    expect(body).toMatch(/skip|bỏ qua/i)
  })

  it('document requires code-grounded examples', () => {
    const body = registry.load('document').body
    expect(body).toMatch(/ví dụ|example/i)
    expect(body).toMatch(/code thực tế|suy diễn/i)
  })

  it('commit and pr forbid destructive or unrequested actions', () => {
    const commit = registry.load('commit').body
    expect(commit).toMatch(/không push|no push/i)
    expect(commit).toMatch(/--no-verify|force/i)

    const pr = registry.load('pr').body
    expect(pr).toMatch(/xác nhận|confirm/i)
    expect(pr).toMatch(/force/i)
  })
})
