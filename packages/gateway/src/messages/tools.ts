export const TOOL_SCHEMA_MESSAGES = {
  unsupportedKeyword: (path: string, key: string) =>
    `Schema at ${path} uses an unsupported keyword: "${key}"`,
  expectedType: (path: string, type: string) => `${path}: expected type ${type}`,
  notAllowed: (path: string) => `${path}: value is not in the allowed set`,
  required: (path: string, key: string) => `${path}.${key}: required`,
  unexpected: (path: string, key: string) => `${path}.${key}: not declared in schema`,
} as const