import { PolicyEngine, type PermissionRules } from '../policy/engine.js'
import type { LspServerConfig } from './types.js'

export interface LspStartAuthorizerOptions {
  /** User safety rules; `deny`/`allow` entries for `lsp_start` apply to server launches. */
  permissions?: PermissionRules
  /** Interactive approval for launches the rules neither allow nor deny. */
  requestApproval: (root: string, config: LspServerConfig, signal: AbortSignal) => Promise<boolean>
}

/** Gate each language-server launch through the same policy rules as other execute effects. */
export function createLspStartAuthorizer(options: LspStartAuthorizerOptions) {
  return async (root: string, config: LspServerConfig, signal: AbortSignal): Promise<boolean> => {
    const decision = new PolicyEngine({ mode: 'normal', workspaceRoot: root, permissions: options.permissions })
      .evaluate({ toolName: 'lsp_start', effect: 'execute', paths: [] })
    if (decision.action === 'deny' || signal.aborted) return false
    if (decision.action === 'allow') return true
    return options.requestApproval(root, config, signal)
  }
}
