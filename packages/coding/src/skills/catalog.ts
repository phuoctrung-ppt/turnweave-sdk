import { open, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SKILLS as MSG, SKILL_PROBLEMS as PROBLEM } from '../messages/skills.ts'
import { compare } from '../tools/output.ts'
import { ToolFailure, isSecretFile } from '../workspace/workspace-paths.ts'
import { readHeader } from './header.ts'

/** A directory whose subdirectories are skills, each with a SKILL.md. */
export interface SkillDirectory {
  /** Tells where a skill comes from, such as `project`. Letters, digits, `_` and `-`. */
  source: string
  path: string
}

export interface Skill {
  name: string
  description: string
  source: string
  /** The directory of the skill. */
  directory: string
  /** The model does not see it, because its header says `disable-model-invocation: true`. */
  userOnly: boolean
}

export interface SkillCatalog {
  /** In the order of the directories, then by name. */
  skills: Skill[]
  /** What was found and is not used, or not shown to the model. For the user. */
  problems: Array<{ path: string; message: string }>
}

/** The skills that come with this package. */
export const builtinSkills: Readonly<SkillDirectory> = Object.freeze({
  source: 'builtin',
  path: fileURLToPath(new URL('../../skills', import.meta.url)),
})

const HEADER_BYTES = 16 * 1024
const FILE_BYTES = 512 * 1024
const LISTED_FILES = 50
/** The list goes along with every request. */
const LIST_BYTES = 16 * 1024

/** Finds the skills. Of several with the same name the first counts, so put the directories first that the user trusts most. */
export async function loadSkills(directories: readonly SkillDirectory[]): Promise<SkillCatalog> {
  const catalog: SkillCatalog = { skills: [], problems: [] }
  for (const { source, path } of directories) {
    // A directory that is not there has no skills.
    const names = (await readdir(path).catch(() => [])).filter(name => !name.startsWith('.')).sort(compare)
    const found = await Promise.all(
      names.map(async name => {
        const directory = join(resolve(path), name)
        return { directory, header: await headerOf(directory) }
      }),
    )
    for (const { directory, header } of found) {
      if (!header) continue
      const problem = (message: string) => catalog.problems.push({ path: directory, message })
      if (typeof header === 'string') {
        problem(header)
        continue
      }
      const { name = basename(directory), description = '' } = header
      const other = catalog.skills.find(skill => skill.name === name)
      if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) problem(PROBLEM.name)
      else if (!description) problem(PROBLEM.description)
      else if (other) problem(PROBLEM.hidden(other.source))
      else
        catalog.skills.push({
          name,
          description: description.slice(0, 1024),
          source,
          directory,
          userOnly: header['disable-model-invocation'] === 'true',
        })
    }
  }
  const { rest } = listed(catalog.skills)
  catalog.problems.push(...rest.map(({ directory }) => ({ path: directory, message: PROBLEM.crowded })))
  return catalog
}

/** Undefined without a SKILL.md, a text for one that cannot be used. */
async function headerOf(directory: string): Promise<Record<string, string> | string | undefined> {
  try {
    const file = await open(await inside(directory, 'SKILL.md'))
    try {
      const { bytesRead, buffer } = await file.read(Buffer.alloc(HEADER_BYTES), 0, HEADER_BYTES, 0)
      return readHeader(buffer.toString('utf8', 0, bytesRead))?.fields ?? PROBLEM.header
    } finally {
      await file.close()
    }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : PROBLEM.unreadable
  }
}

/** The real place of a file of a skill. Fails for one outside, also through a link. */
async function inside(directory: string, file: string): Promise<string> {
  const root = await realpath(directory)
  const full = await realpath(resolve(root, file))
  const path = relative(root, full)
  if (!path || path === '..' || path.startsWith(`..${sep}`) || resolve(root, path) !== full || isSecretFile(path.split(sep).join('/')))
    throw new Error('Outside')
  if (!(await stat(full)).isFile()) throw new Error('Not a file')
  return full
}

const entry = ({ name, description }: Skill) => `- ${name}: ${description.replace(/\s+/g, ' ')}`

/** What the model sees of the skills, as far as it fits. */
export function listed(skills: readonly Skill[]): { shown: Skill[]; rest: Skill[] } {
  const visible = skills.filter(({ userOnly }) => !userOnly)
  let bytes = 0
  const shown = visible.filter(skill => (bytes += Buffer.byteLength(entry(skill)) + 1) <= LIST_BYTES)
  return { shown, rest: visible.filter(skill => !shown.includes(skill)) }
}

/** For the system prompt. Undefined when there is nothing to load. */
export function skillsPrompt(skills: readonly Skill[]): string | undefined {
  const { shown } = listed(skills)
  return shown.length ? `${MSG.intro}\n<skills>\n${shown.map(entry).join('\n')}\n</skills>` : undefined
}

/** The instructions of a skill, or a file of it, marked with where it comes from. */
export async function readSkill(
  { name, source, directory }: Skill,
  { file, offset = 1, maxBytes = Infinity }: { file?: string; offset?: number; maxBytes?: number } = {},
) {
  let text: string
  try {
    const bytes = await readFile(await inside(directory, file ?? 'SKILL.md'))
    if (bytes.length > FILE_BYTES || bytes.subarray(0, 8_000).includes(0)) throw new Error('Not a text')
    text = bytes.toString('utf8')
  } catch {
    throw new ToolFailure(MSG.noFile(name, file ?? 'SKILL.md'))
  }
  if (file === undefined) text = readHeader(text)?.body ?? text
  const files = file === undefined && offset === 1 ? await filesOf(directory) : []
  const head = `<skill name="${name}" source="${source}" directory="${attribute(directory)}"${file === undefined ? '' : ` file="${attribute(file)}"`}>`
  const notes = files.length ? [MSG.files(directory, files.slice(0, LISTED_FILES), files.length > LISTED_FILES)] : []
  const room = maxBytes - Buffer.byteLength([head, ...notes, '</skill>', MSG.more(1e6, 1e6)].join('\n')) - 4

  const lines = text.trim().split('\n')
  if (offset > lines.length) throw new ToolFailure(MSG.offsetBeyond(lines.length))
  let end = offset - 1
  let bytes = 0
  while (end < lines.length && (bytes += Buffer.byteLength(lines[end]) + 1) <= room) end++
  // A single line always goes through, or reading could never get past it. The gateway cuts it.
  end = Math.max(end, offset)
  return [head, ...lines.slice(offset - 1, end), ...(end < lines.length ? [MSG.more(lines.length - end, end + 1)] : []), ...notes, '</skill>'].join(
    '\n',
  )
}
const attribute = (text: string) => text.replace(/[\n"<>]/g, ' ')

async function filesOf(directory: string, below = '', depth = 0): Promise<string[]> {
  const entries = await readdir(join(directory, below), { withFileTypes: true }).catch(() => [])
  const files: string[] = []
  for (const item of entries.sort((a, b) => compare(a.name, b.name))) {
    const path = below ? `${below}/${item.name}` : item.name
    if (item.name.startsWith('.') || item.name === 'node_modules' || isSecretFile(path) || /^(SKILL\.md|LICENSE.*)$/.test(path)) continue
    if (item.isFile()) files.push(path)
    else if (item.isDirectory() && depth < 3) files.push(...(await filesOf(directory, path, depth + 1)))
    if (files.length > LISTED_FILES) break
  }
  return files
}

/** The question for a skill that the user starts, for a command such as /<name>: send it as a user message. */
export async function skillPrompt(skill: Skill, task?: string): Promise<string> {
  return [MSG.called, ...(task?.trim() ? [MSG.task(task.trim())] : []), await readSkill(skill, { maxBytes: 100_000 })].join('\n\n')
}
