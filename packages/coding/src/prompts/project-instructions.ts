import { PROMPT_MESSAGES as MSG } from '../messages/prompts.js'
import { readFile } from 'fs/promises'
import { dirname, join, relative, resolve, sep, isAbsolute } from 'path'

export interface ProjectInstruction {
  path: string
  scopeDir: string
  content: string
}

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md']

export async function loadProjectInstructions(workspaceRoot: string, targetDir: string): Promise<ProjectInstruction[]> {
  const root = resolve(workspaceRoot)
  const target = resolve(targetDir)
  const rel = relative(root, target)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(MSG.projectInstructionOutsideWorkspace(target, root))
  }

  const chain = [root]
  let current = root
  for (const segment of rel.split(sep).filter(Boolean)) {
    current = join(current, segment)
    chain.push(current)
  }

  const found: ProjectInstruction[] = []
  for (const dir of chain) {
    const instruction = await readFirstInstruction(dir)
    if (instruction) found.push(instruction)
  }
  return found
}

export function instructionsForPath(instructions: ProjectInstruction[], filePath: string): ProjectInstruction[] {
  const file = resolve(filePath)
  return instructions.filter(instruction => {
    const rel = relative(instruction.scopeDir, file)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })
}

async function readFirstInstruction(dir: string): Promise<ProjectInstruction | undefined> {
  for (const name of INSTRUCTION_FILES) {
    const path = join(dir, name)
    try {
      const content = await readFile(path, 'utf8')
      return { path, scopeDir: dirname(path), content }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return undefined
}
