import { fileURLToPath } from 'url'
import { join, resolve } from 'path'
import { settings, userConfigDir, type AppSettings } from '../config/settings.js'
import { createSkillRegistry, type SkillRegistry, type SkillRoot } from './registry.js'

/** Skill directory shipped with the package; works when running tsx (src/) and from dist/. */
export function bundledSkillsDir(): string {
  return fileURLToPath(new URL('../../skills', import.meta.url))
}

/**
 * Default catalog: bundled, user and project (`.agents/skills` in the workspace).
 * Enterprise only joins when configured in config.json, so no directory outside the
 * user's chosen scope is read automatically.
 */
export function createDefaultSkillRegistry(
  workspaceRoot: string,
  config: AppSettings['skills'] = settings.skills,
  configRoot = userConfigDir(),
): SkillRegistry {
  const roots: SkillRoot[] = [
    { scope: 'bundled', path: bundledSkillsDir() },
    { scope: 'user', path: join(configRoot, 'skills') },
    { scope: 'project', path: join(resolve(workspaceRoot), '.agents', 'skills') },
  ]

  const enterprise = config.enterpriseDir
  if (enterprise !== undefined && enterprise.trim() !== '') {
    roots.push({ scope: 'enterprise', path: resolve(configRoot, enterprise) })
  }

  return createSkillRegistry({ roots })
}
