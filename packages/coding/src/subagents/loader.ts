import { SUBAGENT_MESSAGES as MSG } from '../messages/subagents.js'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { userConfigDir } from '../config/settings.js'
import { readSkillFrontmatter, parseSkillFrontmatter } from '../skills/parser.js'
import { AgentRegistry, DEFAULT_SUBAGENTS, type SubagentDefinition } from './registry.js'

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback
  return value.trim().toLowerCase() === 'true'
}

function parseList(value: string | undefined): string[] | undefined {
  if (!value) return undefined
  return value.split(',').map(s => s.trim()).filter(Boolean)
}

function loadOne(path: string, dirName: string): SubagentDefinition | null {
  try {
    const source = readSkillFrontmatter(path)
    const fm = parseSkillFrontmatter(source.lines, { directoryName: dirName, firstBodyLine: source.firstBodyLine })
    // Extra fields from frontmatter lines.
    const extra: Record<string, string> = {}
    for (const line of source.lines) {
      const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line.trim())
      if (m) extra[m[1].toLowerCase()] = m[2].trim()
    }
    const mode = extra.mode === 'plan' ? 'plan' : 'normal'
    const readOnly = parseBool(extra['read-only'] ?? extra.readonly, mode === 'plan')
    // Markdown body after frontmatter -> the child agent's system prompt (same as Claude Code).
    let body: string | undefined
    try {
      const text = readFileSync(path, 'utf-8')
      const sliced = text.split(/\r?\n/).slice(source.bodyStartLine).join('\n').trim()
      if (sliced) body = sliced
    } catch {
      body = undefined
    }
    return {
      name: fm.name,
      description: fm.description,
      mode,
      readOnly,
      canSpawn: parseBool(extra['can-spawn'] ?? extra.canspawn, false),
      allowedTools: parseList(extra['allowed-tools'] ?? extra.allowedtools ?? extra.tools),
      skills: parseBool(extra.skills, true),
      body,
      systemPrompt: body,
      prompt: body,
      content: body,
    }
  } catch {
    return null
  }
}

export function loadAgentDefinitions(dir: string): SubagentDefinition[] {
  if (!existsSync(dir)) return []
  const result: SubagentDefinition[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    let isDir = false
    try { isDir = statSync(full).isDirectory() } catch { continue }
    const mdPath = isDir ? join(full, 'AGENT.md') : (entry.endsWith('.md') ? full : null)
    if (!mdPath || !existsSync(mdPath)) continue
    const def = loadOne(mdPath, isDir ? entry : entry.replace(/\.md$/, ''))
    if (def) result.push(def)
  }
  return result
}

export function createDefaultAgentRegistry(workspaceRoot: string, configRoot = userConfigDir()): AgentRegistry {
  const reg = new AgentRegistry([...DEFAULT_SUBAGENTS])
  const dirs = [
    join(configRoot, 'agents'),
    join(workspaceRoot, '.agents', 'agents'),
  ]
  for (const dir of dirs) {
    for (const def of loadAgentDefinitions(dir)) {
      reg.upsert(def)
    }
  }
  return reg
}