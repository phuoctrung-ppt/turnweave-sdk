/**
 * Skill frontmatter parsing, catalog diagnostics, load errors and tool text.
 * Parameterized messages are functions.
 */
export const SKILL_MESSAGES = {
  // parser.ts
  mustStartWithFrontmatter: 'SKILL.md must start with a --- frontmatter block',
  frontmatterTooLarge: (limit: number) =>
    `frontmatter exceeds ${limit} bytes before the closing --- line`,
  frontmatterMissingClose: 'frontmatter is missing the closing --- line',
  nameTooLong: (limit: number) => `name: exceeds ${limit} characters`,
  invalidName: 'name: only letters, digits, ".", "_", "-" are allowed and it must not start with punctuation',
  descriptionTooLong: (limit: number) => `description: exceeds ${limit} characters`,
  whenToUseTooLong: (limit: number) => `when_to_use: exceeds ${limit} characters`,
  bodyTooLarge: (limit: number) => `SKILL.md exceeds ${limit} bytes, so the body is not loaded`,
  notKeyValue: (line: number) => `frontmatter: line ${line} is not "key: value"`,
  duplicateKey: (key: string) => `frontmatter: key "${key}" is duplicated`,
  nestedYamlUnsupported: (key: string) =>
    `frontmatter: "${key}" uses nested YAML structures, which are not supported`,
  blockIndentMismatch: (line: number) =>
    `frontmatter: line ${line} indentation does not match the block scalar`,
  indentedWithoutKey: (line: number) =>
    `frontmatter: line ${line} is indented but belongs to no key`,
  blockIndicatorUnsupported: (key: string) =>
    `frontmatter: "${key}" uses an unsupported block indicator`,
  invalidIndent: (key: string) => `frontmatter: "${key}" has invalid indentation`,
  quotedStringMultiline: (key: string) =>
    `frontmatter: "${key}" is a quoted string and must not span lines`,
  listMissingBracket: (key: string) => `frontmatter: "${key}" is missing the closing ]`,
  invalidExtends: 'frontmatter: extends: must be a skill name (letters, digits, ".", "_", "-")',

  // auto-load.ts
  autoLoadHeader:
    '[Skills loaded automatically by the runtime because this request matches their keywords. Follow them; a later skill refines an earlier one. Do not call load_skill for these.]',
  autoLoadSkipped: (names: string) =>
    `Also relevant but not loaded because of the size budget: ${names}. Use load_skill if you need them.`,
  unclosedQuote: (key: string) => `frontmatter: "${key}" has an unclosed quoted string`,
  contentAfterQuote: (key: string) => `frontmatter: "${key}" has content after the quoted string`,
  required: (key: string) => `frontmatter: ${key}: required`,
  mustNotBeEmpty: (key: string) => `frontmatter: ${key}: must not be empty`,
  mustBeBoolean: (key: string) => `frontmatter: ${key}: must be true or false`,

  // registry.ts
  duplicateScope: (scope: string) =>
    `each scope may configure only one skill directory; scope "${scope}" is duplicated`,
  ambiguousSameScope: (reference: string, candidates: string) =>
    `Skill "${reference}" is duplicated within the same scope; use one of: ${candidates}`,
  notFound: (reference: string) => `Skill not found: ${reference}`,
  loadFailed: (reference: string, message: string) =>
    `Could not load skill ${reference}: ${message}`,
  emptyReference: 'Reference is empty or contains invalid characters',
  absoluteReference: (reference: string) =>
    `Reference must be a relative path inside the skill root: ${reference}`,
  referenceNotFound: (reference: string) =>
    `Reference not found inside the skill root: ${reference}`,
  referenceOutsideRoot: (reference: string) =>
    `Reference is outside the skill root and was rejected: ${reference}`,
  referenceNotFile: (reference: string) => `Reference is not a regular file: ${reference}`,
  referenceTooLarge: (size: number, limit: number, reference: string) =>
    `Reference is too large (${size} bytes, max ${limit}): ${reference}`,
  binaryReference: (reference: string) => `Reference looks like a binary file: ${reference}`,
  unreadableRoot: (error: string) => `could not read the skill directory (${error})`,
  symlinkSkipped: 'SKILL.md is a symlink and was skipped',
  notRegularFile: 'SKILL.md is not a regular file',
  unreadableSkill: (error: string) => `could not read SKILL.md (${error})`,
  duplicateInScope: (name: string, scope: string, qualifiedName: string) =>
    `name "${name}" is duplicated within scope ${scope}; use "${qualifiedName}" to disambiguate`,
  duplicateAcrossScopes: (name: string, qualifiedName: string) =>
    `name "${name}" appears in multiple scopes; use "${qualifiedName}" to disambiguate`,

  // tools.ts
  searchDescription:
    'Search skill metadata by task description. Returns at most 8 matching skills without loading their bodies. Use load_skill after choosing a skill.',
  searchQueryDescription: 'Task description or keywords to find a skill',
  searchLimitDescription: (max: number) =>
    `Maximum number of results (1-${max}, default ${max})`,
  queryRequired: 'query must be a non-empty string',
  limitRange: (max: number) => `limit must be an integer from 1 to ${max}`,
  noMatches: (query: string) =>
    `No matching skills found for "${query}". If you know the exact name, use load_skill.`,
  matchesHeader: (count: number, max: number) => `Found ${count} skill(s) (max ${max}):`,
  searchHint: 'Use load_skill to load the body of exactly one chosen skill.',
  loadDescription:
    'Load the body of one chosen skill into context. Pass a reference to read a reference file inside the skill root. allowed-tools is metadata only and grants no permission.',
  loadNameDescription: 'Skill name or qualified name (for example: plan, project:plan)',
  loadReferenceDescription:
    'Relative path inside the skill root; when set, load this file instead of the body',
  nameRequired: 'name must be a non-empty string',
  referenceMustBeString: 'reference must be a string',
  modelInvocationDenied: (qualifiedName: string, name: string) =>
    `Skill ${qualifiedName} sets disable-model-invocation: true; only the user may invoke it directly with /${name}.`,
  invocationSyntax: 'Skill invocation syntax: /skill-name [args]',
  userInvocationDenied: (qualifiedName: string) =>
    `Skill ${qualifiedName} sets user-invocable: false and cannot be invoked directly.`,
  allowedToolsNote: 'metadata, grants no permission',
  shadowedNote: 'use the qualified name to choose',
} as const
