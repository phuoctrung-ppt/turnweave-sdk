export const TOOL_SCHEMA_MESSAGES = {
  unsupportedKeyword: (path: string, key: string) =>
    `Schema at ${path} uses an unsupported keyword: "${key}"`,
  invalidKeyword: (path: string, key: string) => `Schema at ${path} has a value for "${key}" that cannot be used`,
  notASchema: (path: string) => `Schema at ${path} must be an object`,
  notConst: (path: string, expected: string) => `${path}: must be ${expected}`,
  bound: (path: string, relation: string, bound: number) => `${path}: must be ${relation} ${bound}`,
  size: (path: string, relation: string, bound: number, unit: string) => `${path}: must have ${relation} ${bound} ${unit}`,
  pattern: (path: string, pattern: string) => `${path}: does not match the pattern ${pattern}`,
  noOption: (path: string, options: readonly string[]) => `${path}: fits none of the options (${options.join(' | ')})`,
  severalOptions: (path: string) => `${path}: fits more than one of the options, but must fit exactly one`,
  expectedType: (path: string, type: string) => `${path}: expected type ${type}`,
  notAllowed: (path: string) => `${path}: value is not in the allowed set`,
  required: (path: string, key: string) => `${path}.${key}: required`,
  unexpected: (path: string, key: string) => `${path}.${key}: not declared in schema`,
} as const

export const TOOL_MESSAGES = {
  missingName: 'A tool needs a name',
  duplicate: (name: string) => `Two tools are named ${name}`,
  unknownOverride: (name: string) => `There is no tool ${name} to override`,
  unknownEffect: (name: string) => `Tool ${name} must have the effect "read" or "write"`,
  writeNeedsAuthorize: (name: string) => `Tool ${name} has the effect "write", so the gateway needs \`authorize\` to decide on its calls`,
  noFunction: (name: string) => `Tool ${name} has an \`execute\` that is no function. Leave it out for a tool that the client runs`,
  invalidSchema: (name: string, reason: string) => `The inputSchema of ${name} cannot be used. ${reason}`,
} as const
