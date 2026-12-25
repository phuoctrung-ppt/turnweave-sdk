import type { PolicyMode } from '../policy/engine.js'
import { parseSkillInvocation, type SkillTraceEvent } from '../skills/tools.js'
import type { SkillMetadata, SkillRegistry } from '../skills/registry.js'
import { AUTO_LOAD_MAX_SKILLS, expandSkillSet, resolveBase } from '../skills/auto-load.js'
import { WORKFLOW_MESSAGES as MSG, WORKFLOW_PROMPT as PROMPT } from '../messages/workflows.js'

export const WORKFLOWS = [
  {
    name: 'plan',
    description: MSG.planDescription,
    mode: 'plan',
    requiresArgs: true,
  },
  {
    name: 'implement',
    description: MSG.implementDescription,
    mode: 'normal',
    requiresArgs: true,
  },
] as const satisfies readonly {
  name: string
  description: string
  mode: PolicyMode
  requiresArgs: boolean
}[]

export type WorkflowName = typeof WORKFLOWS[number]['name']

export interface ImplementationTask {
  id: string
  /** Path or description of the specified plan; never interpolated into a shell. */
  planRef?: string
}

export interface VerificationEvidence {
  taskId: string
  command: string
  success: boolean
  output: string
  recordedAt: string
}

export interface WorkflowInvocation {
  /** Built-in workflow name, or the skill name when the user invokes /<skill> directly. */
  workflow: string
  skill: SkillMetadata
  mode: PolicyMode
  /** Arguments entered by the user, kept as data. */
  args: string
  /** Prompt containing the skill body and args as JSON; never routed through a shell. */
  prompt: string
  task?: ImplementationTask
}

export type WorkflowDispatch =
  | { kind: 'not_workflow' }
  | { kind: 'workflow'; invocation: WorkflowInvocation }
  | { kind: 'error'; workflow?: string; message: string }

export interface WorkflowDispatcherOptions {
  registry: SkillRegistry
  trace?: (event: SkillTraceEvent) => void
  ledger?: ImplementationLedger
}

export interface WorkflowDispatcher {
  readonly ledger: ImplementationLedger
  dispatch(input: string): WorkflowDispatch
}

const MAX_EVIDENCE_PER_TASK = 20

/** Verification evidence tied to a task ID; it does not replace the tool's original output. */
export class ImplementationLedger {
  private readonly evidence = new Map<string, VerificationEvidence[]>()

  record(evidence: VerificationEvidence): void {
    const list = this.evidence.get(evidence.taskId) ?? []
    list.push({ ...evidence })
    if (list.length > MAX_EVIDENCE_PER_TASK) {
      list.splice(0, list.length - MAX_EVIDENCE_PER_TASK)
    }
    this.evidence.set(evidence.taskId, list)
  }

  list(taskId: string): VerificationEvidence[] {
    return (this.evidence.get(taskId) ?? []).map(item => ({ ...item }))
  }

  summary(taskId: string): string[] {
    return this.list(taskId).map(item => {
      const status = item.success ? 'pass' : 'fail'
      const firstLine = item.output.split(/\r?\n/).find(line => line.trim() !== '') ?? ''
      return `- \`${item.command}\` -> ${status} (${item.recordedAt}): ${firstLine.slice(0, 500)}`
    })
  }
}

export function createWorkflowDispatcher(options: WorkflowDispatcherOptions): WorkflowDispatcher {
  const ledger = options.ledger ?? new ImplementationLedger()

  return {
    ledger,
    dispatch(input: string): WorkflowDispatch {
      const parsed = parseSkillInvocation(options.registry, input)
      if (!parsed.ok) {
        const requested = slashName(input)
        if (requested === undefined) return { kind: 'not_workflow' }
        const definition = WORKFLOWS.find(workflow => workflow.name === requested)
        const resolution = options.registry.resolveForInvocation(requested)
        // The skill exists but cannot be invoked directly: report the reason instead of treating it as an unknown command.
        if (definition || resolution.found || resolution.ambiguous) {
          return { kind: 'error', workflow: requested, message: parsed.message }
        }
        return { kind: 'not_workflow' }
      }

      const name = parsed.skill.name
      const definition = WORKFLOWS.find(workflow => workflow.name === name)
      const args = parsed.args.trim()
      if (definition?.requiresArgs && args === '') {
        return {
          kind: 'error',
          workflow: name,
          message: MSG.missingArguments(name, exampleArgs(definition.name)),
        }
      }

      let task: ImplementationTask | undefined
      if (definition?.name === 'implement') {
        const parsedTask = parseImplementationTask(args)
        if ('error' in parsedTask) {
          return { kind: 'error', workflow: name, message: parsedTask.error }
        }
        task = parsedTask.task
      }

      // A skill that extends another (or the skill others extend) loads as one set, base first.
      const members = skillSet(options.registry, parsed.skill)
      const bodies: string[] = []
      for (const member of members) {
        try {
          bodies.push(options.registry.load(member.qualifiedName).body.trimEnd())
        } catch (error) {
          return {
            kind: 'error',
            workflow: name,
            message: MSG.skillLoadFailed(member.qualifiedName, (error as Error).message),
          }
        }
      }
      const body = members.length === 1
        ? bodies[0]
        : members.map((member, index) => `## Skill: ${member.qualifiedName}\n\n${bodies[index]}`).join('\n\n')

      for (const member of members) {
        options.trace?.({
          action: 'load',
          outcome: 'ok',
          skill: { name: member.name, qualifiedName: member.qualifiedName, scope: member.scope },
        })
      }

      return {
        kind: 'workflow',
        invocation: {
          workflow: name,
          skill: parsed.skill,
          mode: definition?.mode ?? 'normal',
          args,
          prompt: buildWorkflowPrompt({ name, mode: definition?.mode ?? 'normal', known: definition !== undefined }, body, args, task, ledger),
          ...(task !== undefined && { task }),
        },
      }
    },
  }
}

/** The invoked skill with its base and the base's other extensions; the invoked skill is always kept. */
function skillSet(registry: SkillRegistry, invoked: SkillMetadata): SkillMetadata[] {
  const set = expandSkillSet(registry, resolveBase(registry, invoked)).slice(0, AUTO_LOAD_MAX_SKILLS)
  if (set.some(member => member.qualifiedName === invoked.qualifiedName)) return set
  return [...set.slice(0, AUTO_LOAD_MAX_SKILLS - 1), invoked]
}

function buildWorkflowPrompt(
  definition: { name: string; mode: PolicyMode; known: boolean },
  body: string,
  args: string,
  task: ImplementationTask | undefined,
  ledger: ImplementationLedger,
): string {
  const sections = [
    definition.known ? PROMPT.knownHeader(definition.name) : PROMPT.directSkillHeader(definition.name),
    PROMPT.skillLine(definition.name, definition.mode === 'plan' ? PROMPT.permissionReadOnly : PROMPT.permissionApproval),
    PROMPT.policyMode(definition.mode),
    '',
    body.trimEnd(),
    '',
    PROMPT.inputData,
    PROMPT.argsJson(args),
  ]

  if (!definition.known) {
    sections.push(
      '',
      PROMPT.runtimeConstraints,
      ...PROMPT.directSkillConstraints,
    )
  }

  if (definition.name === 'plan') {
    sections.push(
      '',
      PROMPT.runtimeConstraints,
      ...PROMPT.planConstraints,
    )
  }

  if (definition.name === 'implement' && task !== undefined) {
    const summary = ledger.summary(task.id)
    sections.push(
      '',
      PROMPT.taskLink,
      PROMPT.taskLine(task.id),
      ...(task.planRef !== undefined ? [PROMPT.planLine(task.planRef)] : []),
      '',
      PROMPT.recordedEvidence,
      ...(summary.length > 0 ? summary : [PROMPT.noEvidence]),
      '',
      PROMPT.runtimeConstraints,
      ...PROMPT.implementConstraints,
    )
  }

  return sections.join('\n')
}

function parseImplementationTask(
  args: string,
): { task: ImplementationTask } | { error: string } {
  const tokens = args.trim().split(/\s+/).filter(token => token !== '')
  const taskIndex = tokens.findIndex(token => /^T\d+[A-Za-z0-9-]*$/.test(token))
  if (taskIndex === -1) {
    return {
      error: MSG.missingTaskId,
    }
  }

  const id = tokens[taskIndex]
  const planRef = tokens.filter((_, index) => index !== taskIndex).join(' ')
  return {
    task: {
      id,
      ...(planRef !== '' && { planRef }),
    },
  }
}

function slashName(input: string): string | undefined {
  const match = /^\/([^\s]+)/.exec(input.trim())
  return match?.[1]
}

function exampleArgs(workflow: WorkflowName): string {
  return MSG.exampleArgs[workflow]
}
