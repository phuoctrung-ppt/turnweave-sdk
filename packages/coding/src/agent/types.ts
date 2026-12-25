import type { AgentLoopSnapshot } from './loop-snapshot.js'
import type { LoopLimits } from './loop-guard.js'
import type { ReviewMode } from './loop-controller.js'
import type { LoopStateName, LoopStopReason } from './loop-state.js'
import type { ImageRef, ModelMessage, ToolCall } from '../contracts/model.js'
import type { AgentEvent } from './events.js'
import type { ToolDefinition } from '../tools/registry.js'
import type { PermissionRules, PolicyMode } from '../policy/engine.js'
import type { SkillRegistry } from '../skills/registry.js'
import type { SkillTraceEvent } from '../skills/tools.js'
import type { ContextEngine } from '../context/engine.js'
import type { MutationNotice } from '../lsp/types.js'
import type { ImageStore } from '../images/store.js'
import type { ProviderRetry } from './provider-retry.js'

export interface AgentSkillOptions {
  registry: SkillRegistry
  /** Records which skills the model searched/loaded; the runtime forwards this to the UI/journal. */
  trace?: (event: SkillTraceEvent) => void
}

export interface AgentOptions {
  model: string
  /** Approximate input/output budget; also sent to Ollama as num_ctx. */
  contextWindow?: number
  /** Complete initial tool set; omitted uses builtin file and shell tools. */
  initialTools?: ToolDefinition[]
  workspaceRoot?: string
  /** Initial policy mode; the /plan workflow uses 'plan'. */
  mode?: PolicyMode
  /** Auto-approve gates; defaults to the loaded `safety` settings. */
  permissions?: PermissionRules
  /** Base prompt; defaults to the agent SYSTEM_PROMPT. */
  basePrompt?: string
  skills?: AgentSkillOptions
  onEvent?: (event: AgentEvent) => void
  approveToolCall?: (call: ToolCall, signal?: AbortSignal) => Promise<boolean>
  /** Hard limits for the loop runtime. */
  limits?: LoopLimits
  /** When a workspace change gets a review pass; defaults to `auto` (code changes only). */
  review?: ReviewMode
  contextRetriever?: (query: string, signal: AbortSignal, mode: PolicyMode) => Promise<string>
  /** Context engine tracks read/stale files and instruction scope. */
  contextEngine?: ContextEngine
  /** Drain runtime reports only at paired-history boundaries; never interrupt a tool batch. */
  takePendingContext?: () => string
  takePendingActions?: () => ToolCall[]
  hasPendingActions?: () => boolean
  /** Whether any subagent exists (running, finished or restored); hides management tools until one does. Unset keeps them. */
  hasSubagents?: () => boolean
  reserveTool?: (call: ToolCall) => Promise<void>
  deadlineAt?: number
  /** Messages exclude the system prompt and are never mutated after they are passed here. */
  checkpoint?: (snapshot: AgentLoopSnapshot | undefined, messages: ModelMessage[]) => Promise<void>
  evidenceIgnore?: string[]
  onMutation?: (notice: MutationNotice, toolName?: string) => void
  diagnosticHint?: (signal: AbortSignal, mode: PolicyMode) => Promise<string>
  /** Retry transient provider failures (rate limit, 5xx, dropped connection) in place; off when unset. */
  providerRetry?: ProviderRetry
  /** The project's check command, which the runtime runs itself when completion lacks check evidence; off when unset. */
  checkCommand?: () => string | undefined
  /** Whether the runtime re-runs a failed check itself after the model edits files; off when unset. */
  recheckAfterEdit?: () => boolean
  /** Where images for the model are kept; without it the agent works with text only. */
  imageStore?: ImageStore
  /** Whether the current model can view images; defaults to yes when there is an image store. */
  canViewImages?: () => boolean
}

/** Runtime-owned quota handoff; carries no candidate or check authorization across workspaces. */
export type TaskHandoffBudget = Pick<AgentLoopSnapshot, 'state' | 'limits' | 'deadlineAt'>

export interface AgentResult {
  content: string
  iterations: number
  toolCallCount: number
  stopReason?: LoopStopReason
  finalState?: LoopStateName
}

export interface ToolOutcome {
  success: boolean
  content: string
  completionUnknown?: boolean
  replayed?: true
  images?: ImageRef[]
}
