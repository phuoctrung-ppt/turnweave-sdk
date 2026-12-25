import type { ModelMessage } from '@turnweave/gateway'
import { listed, skillsPrompt, type Skill } from './catalog.ts'

/** How many bytes the skills of a source take. For tokens divide by `bytesPerToken` of `contextUsage`, which counts them in the parts named here. */
export interface SkillUsage {
  source: string
  /** The list of names and descriptions, in `instructions`. */
  instructions: number
  /** Loaded by the model, in `toolResults`. */
  toolResults: number
  /** Started by the user, in `conversation`. */
  conversation: number
}

/** What the skills take of the context window, for each source that takes something. */
export function skillUsage(skills: readonly Skill[], messages: readonly ModelMessage[]): SkillUsage[] {
  const all = new Map<string, SkillUsage>()
  const of = (source: string) => {
    const usage = all.get(source) ?? { source, instructions: 0, toolResults: 0, conversation: 0 }
    all.set(source, usage)
    return usage
  }
  const { shown } = listed(skills)
  const sources = [...new Set(skills.map(({ source }) => source))]
  // What stands around the list belongs to all of them, so it is shared out.
  const list = Buffer.byteLength(skillsPrompt(skills) ?? '')
  const size = (some: readonly Skill[]) => some.reduce((sum, { name, description }) => sum + Buffer.byteLength(name + description), 0)
  for (const source of sources) {
    const own = shown.filter(skill => skill.source === source)
    if (own.length) of(source).instructions = (list * size(own)) / size(shown)
  }
  for (const { role, content } of messages) {
    if (role === 'assistant') continue
    const start = /<skill name="[^"\n]*" source="([\w-]+)" directory="/.exec(content)
    if (!start || (role === 'tool' && start.index)) continue
    of(start[1])[role === 'tool' ? 'toolResults' : 'conversation'] += Buffer.byteLength(content.slice(start.index))
  }
  return [...all.values()]
}
