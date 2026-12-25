export const TOOL_SCHEMA_MESSAGES = {
  unsupportedKeyword: (path: string, key: string) =>
    `Schema at ${path} uses an unsupported keyword: "${key}"`,
  expectedType: (path: string, type: string) => `${path}: expected type ${type}`,
  notAllowed: (path: string) => `${path}: value is not in the allowed set`,
  required: (path: string, key: string) => `${path}.${key}: required`,
  unexpected: (path: string, key: string) => `${path}.${key}: not declared in schema`,
} as const

export const TOOL_MESSAGES = {
  missingName: 'A tool needs a name',
  duplicate: (name: string) => `Two tools are named ${name}`,
  unknownOverride: (name: string) => `There is no tool ${name} to override`,
  notReadOnly: (name: string) => `Tool ${name} must have the effect "read"`,
  noFunction: (name: string) => `Tool ${name} has no execute function`,
  invalidSchema: (name: string, reason: string) => `The inputSchema of ${name} cannot be used. ${reason}`,
} as const
