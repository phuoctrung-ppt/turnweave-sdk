/**
 * Configuration validation, loading and trust-store messages.
 * Parameterized messages are functions.
 */
export const CONFIG_MESSAGES = {
  notObject: (file: string) => `${file}: must be a JSON object`,
  schemaVersion: (version: number) => `must be ${version}`,
  httpUrl: 'must be an http or https URL',
  providersUserOnly:
    'may only be declared in user config; project config may only select a provider via the provider field',
  projectDirUserOnly: 'may only be declared in user config',
  boolean: 'must be true or false',
  projectConfirmOnly: 'project config may only enable confirmation (true), not disable it',
  contextWindow: 'must be an integer >= 1024',
  backend: 'must be embedded, ollama or off',
  stringArray: 'must be an array of strings',
  userConfigOnly: 'may only be declared in user config',
  autoApproveMode: 'must be "off" or "edits"',
  permissionRule: 'each rule must be "tool" or "tool:pattern"',
  providersObject: 'must be an object',
  object: 'must be an object',
  ollamaReserved: 'the id "ollama" is reserved for Ollama',
  providerType: (types: string) => `must be one of: ${types}`,
  reasoningLevel: (levels: string) => `must be one of: ${levels}`,
  onlyProtocols: (types: string) => `only works with ${types}`,
  positiveInteger: 'must be a positive integer',
  unsupportedField: 'is not a supported field',
  nonEmptyString: 'must be a non-empty string',
  invalidOllamaHost: (label: string) => `${label}: must be an http or https URL`,
  providerNotDeclared: (id: string) =>
    `provider: provider "${id}" is not declared in user config (providers)`,
  invalidJson: (path: string, error: string) => `${path}: invalid JSON (${error})`,
  apiKeyPermissions: (path: string) =>
    `${path}: contains apiKey so only the owner may read it; run: chmod 600 "${path}"`,
  invalidEndpoint: (label: string, value: string) =>
    `${label}: must be an http or https URL, got "${value}"`,
  trustReadFailed: (path: string, error: string) =>
    `${path}: could not read the trust store (${error})`,
  trustInvalidSchema: (path: string) => `${path}: trust store does not match schemaVersion 1`,
  pendingTrustProposal: (host: string, workspace: string) =>
    `  Project config proposes an untrusted endpoint: ${host} (${workspace})`,
  pendingTrustHint: (host: string) =>
    `  Use "keelson trust-endpoint ${host}" if you trust this endpoint`,
  envNotSet: (name: string) => `environment variable ${name} is not set`,
} as const
