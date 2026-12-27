/** Without it some models repeat the call until the round limit ends the turn, and the user gets no answer. */
const GO_ON = 'Do not repeat the call. Answer with what you know, and tell the user what could not be looked up.'

export const AGENT_MESSAGES = {
  invalidToolArguments: (name: string) =>
    `Tool not executed: arguments for ${name} were not a valid JSON object. Resend the call with complete JSON arguments.`,
  invalidToolInput: (name: string, errors: readonly string[]) => `Tool not executed: invalid arguments for ${name}. ${errors.join('; ')}`,
  unknownTool: (name: string) => `Tool not executed: ${name} does not exist.`,
  toolFailed: (name: string) => `Tool ${name} failed and returned no result. ${GO_ON}`,
  denied: (name: string, reason: string) => `Tool not executed: ${name} was refused. ${reason}`,
  rejected: (name: string, reason?: string) =>
    `Tool not executed: the user refused ${name}.${reason ? ` ${reason}` : ''} Do not call it again unless the user asks for it.`,
  givenUp: (name: string) => `Tool not executed: the user did not decide on ${name} and went on with something else.`,
  unknownOutcome: (name: string, detail?: string) =>
    `It is not known whether ${name} took effect, because the turn broke off while it ran.${detail ? ` ${detail}` : ''} Do not call it again. Tell the user that it has to be checked.`,
  unknownDecision: (id: string) => `There is no call ${id} that waits for a decision`,
  repeatedDecision: (id: string) => `There is more than one decision on the call ${id}`,
  wrongDecision: (id: string, reason: string) =>
    `The call ${id} waits for ${{ approval: "'approve'", 'client-tool': "'result'" }[reason] ?? "'result', 'approve'"} or 'reject'`,
  unknownState: (version: unknown) => `This version cannot go on with a state of schemaVersion ${String(version)}`,
  /** In place of the answer that the user did not wait for. */
  brokenOff: '(This turn broke off before I could answer.)',
  invalidAddition: 'takeMessages must return a list of { content, images? }',
  brokenState: 'The state is incomplete or was changed',
  toolResultNotText: (name: string) => `The result of ${name} must be a string or an object with a string \`content\``,
  invalidChange: (name: string, errors: readonly string[]) => `beforeTool returned invalid arguments for ${name}: ${errors.join('; ')}`,
  invalidVerdict: (name: string) => `authorize must return 'allow', 'ask' or { deny: reason } for ${name}`,
  toolTimedOut: (name: string) => `Tool ${name} did not finish in time and returned no result. ${GO_ON}`,
  toolTimeout: (name: string, ms: number) => `${name} took longer than ${ms} ms`,
  toolOutputCut: (shown: number, total: number) => `[Result cut: the first ${shown} of ${total} bytes are shown.]`,
  roundLimit: (max: number) => `Round limit reached: no answer after ${max} model requests`,
  toolCallLimit: (max: number) => `The model asked for more than ${max} tool calls`,
  replyTooLong: 'The reply reached the limit of output tokens',
  repetition: 'The model repeated itself without end',
  noProgress: (count: number) => `No answer: ${count} in a row did not hold`,
  deadline: (ms: number) => `The turn took longer than ${ms} ms`,
  invalidToolCall: (id: string) => `Invalid tool call ${id}`,
  systemMessage: 'Pass system prompts as `instructions`, not in `messages`',
  nothingToAnswer: '`messages` must end with a user message or a tool result',
  resultWithoutCall: (id: string) => `Tool result ${id} does not follow its call`,
  callWithoutResult: (id: string) => `Tool call ${id} has no result`,
}
