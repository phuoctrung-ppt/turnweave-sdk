import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigError, createGateway, type ModelMessage, type ModelRequest, type ProviderAdapter } from '@turnweave/gateway'
import { builtinSkills, codingAgent, loadSkills, skillPrompt, skillUsage, skillsPrompt, type CodingAgentOptions } from '@turnweave/coding'

let base: string, mine: string, project: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'turnweave-skills-')))
  mine = join(base, 'mine')
  project = join(base, 'repo/.agents/skills')
  mkdirSync(project, { recursive: true })
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

function put(directory: string, path: string, content: string) {
  const full = join(directory, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}
const skill = (header: string, body = 'Do it.') => `---\n${header}\n---\n\n${body}\n`
const directories = () => [
  { source: 'global', path: mine },
  { source: 'project', path: project },
]
const load = async () => (await loadSkills(directories())).skills

describe('the catalog', () => {
  it('reads headers as they are written in practice', async () => {
    put(mine, 'plain/SKILL.md', skill('name: plain\ndescription: Use it: for "x" and it\'s fine\nmetadata:\n  description: other'))
    put(mine, 'folded/SKILL.md', '\uFEFF' + skill('description: >-\n  One\n  two\n\nlicense: MIT').replaceAll('\n', '\r\n'))
    put(mine, 'quoted/SKILL.md', skill("name: \"quoted\"\ndescription: 'it''s'\ndisable-model-invocation: true"))
    put(mine, 'lines/SKILL.md', skill('description: One\n  two'))
    expect((await load()).map(({ name, description, userOnly }) => [name, description, userOnly])).toEqual([
      ['folded', 'One two', false],
      ['lines', 'One two', false],
      ['plain', 'Use it: for "x" and it\'s fine', false],
      ['quoted', "it's", true],
    ])
  })

  it('takes the first of a name, and says what it does not use', async () => {
    put(mine, 'a/SKILL.md', skill('description: mine'))
    put(project, 'a/SKILL.md', skill('description: theirs'))
    put(project, 'b/SKILL.md', 'no header')
    put(project, 'c/SKILL.md', skill('name: c'))
    put(project, 'd/SKILL.md', skill('name: "../d"\ndescription: x'))
    put(project, 'notes/README.md', 'not a skill')
    const { skills, problems } = await loadSkills([...directories(), { source: 'none', path: join(base, 'missing') }])
    expect(skills).toEqual([{ name: 'a', description: 'mine', source: 'global', directory: join(mine, 'a'), userOnly: false }])
    expect(problems.map(({ path, message }) => `${path.slice(project.length + 1)} ${message}`)).toEqual([
      expect.stringMatching(/^a .*global has a skill/),
      expect.stringMatching(/^b .*header/),
      expect.stringMatching(/^c .*description/),
      expect.stringMatching(/^d .*name/),
    ])
  })

  it('keeps the list short', async () => {
    for (let i = 0; i < 30; i++) put(mine, `s${i}/SKILL.md`, skill(`description: ${'x'.repeat(2_000)}`))
    const { skills, problems } = await loadSkills(directories())
    expect(skills).toHaveLength(30)
    expect(Buffer.byteLength(skillsPrompt(skills)!)).toBeLessThan(17_000)
    expect(problems.length).toBeGreaterThan(10)
  })

  it('has skills of its own that can be used', async () => {
    const { skills, problems } = await loadSkills([builtinSkills])
    expect(skills.map(({ name }) => name)).toEqual(['code-review', 'frontend-design', 'problem-solving', 'repository-discovery', 'skill-creator'])
    expect(problems).toEqual([])
    // The terms of the license.
    expect(readFileSync(join(builtinSkills.path, 'frontend-design/LICENSE.txt'), 'utf8')).toContain('Apache License')
  })
})

/** What the model is asked, after it has made this call. */
async function call(input: object, options: Partial<CodingAgentOptions<undefined>> = {}) {
  const requests: ModelRequest[] = []
  const provider: ProviderAdapter = {
    async *stream(request) {
      requests.push(structuredClone(request))
      if (requests.length === 1) yield { type: 'tool-call-delta', index: 0, id: 'a', name: 'load_skill', argumentsDelta: JSON.stringify(input) }
      yield { type: 'end' }
    },
  }
  const ai = createGateway<undefined>({ model: 'm', provider, ...codingAgent<undefined>({ workspaceRoot: base, skills: directories(), ...options }) })
  const { messages } = await ai.run({ messages: [{ role: 'user', content: '?' }], context: undefined })
  return { ai, messages, prompt: requests[0].messages[0].content, tools: requests[0].tools.map(({ name }) => name), result: messages[2].content }
}

describe('load_skill', () => {
  beforeEach(() => {
    put(project, 'release/SKILL.md', skill('description: How to release', 'First, read notes.md.'))
    put(project, 'release/notes.md', 'a\nb\nc')
    put(project, 'release/.env', 'KEY=zebra')
    put(project, 'release/scripts/run.sh', 'echo')
    put(project, 'deploy/SKILL.md', skill('description: Danger\ndisable-model-invocation: true'))
  })

  it('gives the instructions and the names of the files, and the prompt only the list', async () => {
    const { prompt, result } = await call({ name: 'release' })
    expect(prompt).toContain('<skills>\n- release: How to release\n</skills>')
    expect(prompt).not.toMatch(/First, read|Danger/)
    expect(result).toBe(
      `<skill name="release" source="project" directory="${project}/release">\nFirst, read notes.md.\n` +
        `[Files of this skill: notes.md, scripts/run.sh. Load one with load_skill and \`file\`. A command needs the full path: ${project}/release/notes.md]\n</skill>`,
    )
  })

  it('reads a file in parts, but nothing outside or secret', async () => {
    expect((await call({ name: 'release', file: 'notes.md', offset: 2 })).result).toMatch(/ file="notes.md">\nb\nc\n<\/skill>$/)
    put(project, 'release/long.md', 'line\n'.repeat(1_000))
    expect((await call({ name: 'release', file: 'long.md' }, { maxOutputBytes: 1_000 })).result).toMatch(
      /\[\d+ more lines\. Go on with offset \d+\.\]\n<\/skill>$/,
    )
    put(base, 'outside.md', 'OUTSIDE')
    symlinkSync(join(base, 'outside.md'), join(project, 'release/link.md'))
    for (const file of ['../deploy/SKILL.md', join(base, 'outside.md'), 'link.md', '.env', 'scripts', 'none'])
      expect((await call({ name: 'release', file })).result).toMatch(/has no readable text file/)
  })

  it('leaves what only the user may start to the user', async () => {
    expect((await call({ name: 'deploy' })).result).toMatch(/Only the user/)
    expect((await call({ name: 'nope' })).result).toMatch(/There are: release$/)
    const deploy = (await load()).find(({ name }) => name === 'deploy')!
    expect(await skillPrompt(deploy, ' to staging ')).toMatch(
      /^The user has started this skill\. Follow it\.\n\nThe user says: to staging\n\n<skill name="deploy"[^]*Do it\.\n<\/skill>$/,
    )
  })

  it('obeys the rules, and can be turned off', async () => {
    expect((await call({ name: 'release' }, { permissions: { deny: ['load_skill:rel*'] } })).result).toMatch(/A rule of the user forbids this/)
    const off = await call({ name: 'release' }, { skills: [], permissions: { deny: ['load_skill'] } })
    expect(off.tools).not.toContain('load_skill')
    expect(off.prompt).not.toContain('<skills>')
    expect((await call({ name: 'release' }, { skills: undefined })).prompt).toContain('- frontend-design: ')
    expect(() => codingAgent({ workspaceRoot: base, skills: [{ source: 'a"b', path: mine }] })).toThrow(ConfigError)
  })
})

it('tells what the skills of each source take', async () => {
  put(mine, 'a/SKILL.md', skill('description: aaaa'))
  put(project, 'b/SKILL.md', skill('description: bbbb', 'B'.repeat(3_000)))
  const { ai, messages } = await call({ name: 'b' })
  const skills = await load()
  const started: ModelMessage[] = [
    { role: 'user', content: `Note\n\n${await skillPrompt(skills[0], 'x')}` },
    { role: 'user', content: 'What is a <skill name="a">?' },
  ]
  const usage = skillUsage(skills, [...messages, ...started])
  expect(usage.map(({ source }) => source)).toEqual(['global', 'project'])
  expect(usage[0].instructions + usage[1].instructions).toBeCloseTo(Buffer.byteLength(skillsPrompt(skills)!))
  expect(usage[0].conversation).toBeGreaterThan(50)
  expect(usage[1].conversation).toBe(0)
  const { toolResults, bytesPerToken } = await ai.contextUsage({ messages, context: undefined })
  expect(usage[1].toolResults / bytesPerToken).toBeCloseTo(toolResults, -1)
})
