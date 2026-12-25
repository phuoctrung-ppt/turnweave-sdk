import type { ToolCall, ToolResult, GatewayOptions, Verdict } from '@turnweave/gateway'
import type { CodingAgent } from './profile.js'
import { recordChanges, type ChangeObserver } from './record.js'

export interface CodingObserver extends ChangeObserver {
  started(call: ToolCall): void
  finished(call: ToolCall, result: ToolResult): void
  /** Optional persistence barrier. It never replaces authorization. */
  barrier?(id: string): boolean
}

/** Wrap a fixed-root profile. The extra consent check can only restrict what the profile allows. */
export function observeCoding<C extends CodingObserver | undefined>(
  profile: CodingAgent<C>,
  root: string,
  allowed: (path: string) => Promise<boolean>,
  consent?: (call: ToolCall, context: C, signal: AbortSignal) => Promise<Exclude<Verdict, 'ask'>>,
): CodingAgent<C> & Pick<GatewayOptions<C>, 'beforeTool' | 'afterTool'> {
  return {
    ...profile,
    tools: profile.tools.map((tool) => recordChanges(tool, root, allowed)),
    async authorize(call, tool, context, signal) {
      if (tool.effect === 'write' && context?.barrier) {
        if (context.barrier(call.id)) return 'ask'
        context.started(call)
      }
      let verdict = await profile.authorize(call, tool, context, signal)
      if (verdict === 'allow' && consent) verdict = await consent(call, context, signal)
      if (typeof verdict === 'object') context?.finished(call, { content: verdict.deny, isError: true })
      return verdict
    },
    async beforeTool(call, context) {
      context?.started(call)
    },
    async afterTool(call, result, context) {
      context?.finished(call, result)
      return result
    },
  }
}
