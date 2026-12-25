import type { ReadTool } from '@turnweave/gateway'
import { checkOutputBytes, type WorkspaceOptions } from '../config/options.js'
import { openWorkspace, toolMaker } from './define.js'
import { fileReadTools } from './file-read.js'
import { fileSearchTools } from './file-search.js'

export interface CodingToolsOptions<C> extends WorkspaceOptions<C> {
  /** Longest result. Keep it below `limits.maxToolOutputBytes` of the gateway, which would cut off how to go on. Default: 30000. */
  maxOutputBytes?: number
}

/** Tools that read and search a code base: `read_file`, `list_dir`, `search_code` and `glob_files`. They keep nothing between calls. */
export function codingTools<C = unknown>(options: CodingToolsOptions<C>): ReadTool<C>[] {
  const { workspaceRoot, allowSecretFiles = false, maxOutputBytes = 30_000 } = options
  checkOutputBytes(maxOutputBytes)
  const tool = toolMaker<C, 'read'>('read', openWorkspace({ workspaceRoot, allowSecretFiles }))
  return [...fileReadTools(tool, maxOutputBytes), ...fileSearchTools(tool, maxOutputBytes)]
}
