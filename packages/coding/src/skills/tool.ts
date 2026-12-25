import type { ReadTool } from '@turnweave/gateway'
import { SKILLS as MSG } from '../messages/skills.ts'
import { ToolFailure } from '../workspace/workspace-paths.ts'
import { loadSkills, readSkill, type SkillDirectory } from './catalog.ts'

/** `load_skill`. It looks at the directories in each call, so a new skill is there at once. */
export function skillTool<C>(directories: (context: C) => readonly SkillDirectory[], maxOutputBytes: number): ReadTool<C> {
  return {
    name: 'load_skill',
    description: MSG.description,
    effect: 'read',
    inputSchema: {
      type: 'object',
      required: ['name'],
      additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 1, description: MSG.name },
        file: { type: 'string', minLength: 1, description: MSG.file },
        offset: { type: 'integer', minimum: 1, description: MSG.offset },
      },
    },
    async execute(input, context) {
      const { name, file, offset } = input as { name: string; file?: string; offset?: number }
      try {
        const { skills } = await loadSkills(directories(context))
        const skill = skills.find(one => one.name === name)
        if (!skill)
          throw new ToolFailure(
            MSG.unknown(
              name,
              skills.filter(({ userOnly }) => !userOnly).map(one => one.name),
            ),
          )
        if (skill.userOnly) throw new ToolFailure(MSG.userOnly(name))
        return {
          content: await readSkill(skill, { file, offset, maxBytes: maxOutputBytes }),
          data: { skill: name, source: skill.source, ...(file && { file }) },
        }
      } catch (error) {
        if (error instanceof ToolFailure) return { content: error.message, isError: true }
        throw error
      }
    },
  }
}
