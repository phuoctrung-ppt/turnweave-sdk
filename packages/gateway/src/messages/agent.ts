export const AGENT_MESSAGES = {
  invalidToolArguments: (name: string) =>
    `Tool not executed: arguments for ${name} were not a valid JSON object. Resend the call with complete JSON arguments.`,
  invalidToolCall: (id: string) => `Invalid tool call ${id}`,
}
