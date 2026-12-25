import { describe, expect, it } from 'vitest'
import { bundledSkillsDir } from '@turnweave/coding/skills/defaults.js'
import { parseSkillInvocation } from '@turnweave/coding/skills/tools.js'
import { createSkillRegistry, type SkillRegistry } from '@turnweave/coding/skills/registry.js'
import { selectAutoLoadSkills } from '@turnweave/coding/skills/auto-load.js'
import { INVOCATION_CASES, MODEL_BLOCKED_CASES, SELECTION_CASES } from './cases.js'

// Eval xác định (deterministic): dùng đúng lexical search và bộ lọc disable-model-invocation
// như search_skills trong runtime. Không gọi model nên có thể chạy trong CI.
const registry: SkillRegistry = createSkillRegistry({
  roots: [{ scope: 'bundled', path: bundledSkillsDir() }],
})

const modelVisible = (skill: { disableModelInvocation: boolean }) => !skill.disableModelInvocation

function searchForModel(prompt: string): string[] {
  return registry.search(prompt, 3, modelVisible).map(skill => skill.name)
}

describe('skill selection eval', () => {
  for (const testCase of SELECTION_CASES) {
    it(`${testCase.id}`, () => {
      const names = searchForModel(testCase.prompt)
      if (testCase.kind === 'none') {
        expect(names).toEqual([])
      } else if (testCase.kind === 'top1') {
        expect(names[0]).toBe(testCase.expect)
      } else {
        for (const expected of testCase.expect) expect(names).toContain(expected)
      }
    })
  }

  for (const testCase of MODEL_BLOCKED_CASES) {
    it(`${testCase.id} is not selected by the model`, () => {
      expect(searchForModel(testCase.prompt)).not.toContain(testCase.id.replace('blocked-', ''))
    })
  }

  for (const testCase of INVOCATION_CASES) {
    it(`${testCase.id} resolves the direct slash invocation`, () => {
      const result = parseSkillInvocation(registry, testCase.input)
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.skill.name).toBe(testCase.expect)
    })
  }

  it('reports selection accuracy and estimated body tokens for the chosen skills', () => {
    let correct = 0
    let total = 0
    let estimatedTokens = 0
    for (const testCase of SELECTION_CASES) {
      total += 1
      const names = searchForModel(testCase.prompt)
      const ok = testCase.kind === 'none'
        ? names.length === 0
        : testCase.kind === 'top1'
          ? names[0] === testCase.expect
          : testCase.expect.every(expected => names.includes(expected))
      if (ok) correct += 1
      if (names[0]) estimatedTokens += Math.ceil(registry.load(names[0]).body.length / 4)
    }
    console.info(
      `skill selection: ${correct}/${total} đúng; ước lượng body token của skill được chọn đầu tiên: ${estimatedTokens} (bytes/4, không phải billing token)`,
    )
    expect(correct).toBe(total)
  })
})

describe('bundled skill auto-load eval', () => {
  const autoLoaded = (prompt: string) => selectAutoLoadSkills(registry, prompt).map(skill => skill.name)

  it.each([
    'Thiết kế landing page cho sự kiện',
    'Sửa giao diện màn hình đăng nhập',
    'Build a dashboard component with responsive layout',
    'the UI looks broken on mobile',
  ])('auto-loads design for a UI request: %s', prompt => {
    expect(autoLoaded(prompt)).toContain('design')
  })

  it.each([
    'Debug why the CLI crashes on startup',
    'Viết tài liệu API cho module config',
    'build the release and publish it',
  ])('does not auto-load design for a non-UI request: %s', prompt => {
    expect(autoLoaded(prompt)).not.toContain('design')
  })
})
