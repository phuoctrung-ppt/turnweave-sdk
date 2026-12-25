export const AGENT_MESSAGES = {
  invalidToolArguments: (name: string) =>
    `Tool not executed: arguments for ${name} were not a valid JSON object. Resend the call with complete JSON arguments.`,
  invalidToolInput: (name: string, errors: readonly string[]) => `Tool not executed: invalid arguments for ${name}. ${errors.join('; ')}`,
  unknownTool: (name: string) => `Tool not executed: ${name} does not exist.`,
  toolFailed: (name: string) => `Tool ${name} failed and returned no result.`,
  toolResultNotText: (name: string) => `Tool ${name} must return a string`,
  invalidToolCall: (id: string) => `Invalid tool call ${id}`,
  systemMessage: 'Pass system prompts as `instructions`, not in `messages`',
  nothingToAnswer: '`messages` must end with a user message or a tool result',
  resultWithoutCall: (id: string) => `Tool result ${id} does not follow its call`,
  callWithoutResult: (id: string) => `Tool call ${id} has no result`,
}
