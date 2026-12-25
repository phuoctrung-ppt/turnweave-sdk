// ── Enforced agent loop protocol ─────────────────────────────
// Control schemas, phase prompts, parsing and tool-free rules.

export const TASK_KINDS = [
  "conversation",
  "answer",
  "analysis",
  "implementation",
] as const;

export type TaskKind = (typeof TASK_KINDS)[number];

export type VerificationMode = "none" | "evidence" | "strict";

export type LoopStage = "preparation" | "execution" | "verify" | "review";

export interface PreparationReply {
  goal: string;
  taskKind: TaskKind;
  criteria: Array<{ id: string; text: string }>;
  steps: Array<{ id: string; text: string }>;
  verificationStrategy: string;
}

export interface VerifyVerdict {
  passed: boolean;
  criterionIds: string[];
  evidenceIds: string[];
  issues: string[];
}

export interface ReviewVerdict {
  passed: boolean;
  issues: string[];
}

// ── Parsing helpers ─────────────────────────────────────────

function extractJson(text: string): string {
  let trimmed = text.trim();

  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  if (fenced) {
    trimmed = fenced[1].trim();
  }

  const firstOpenBrace = trimmed.indexOf("{");
  const firstOpenBracket = trimmed.indexOf("[");

  let start = -1;
  if (firstOpenBrace !== -1 && firstOpenBracket !== -1) {
    start = Math.min(firstOpenBrace, firstOpenBracket);
  } else {
    start = Math.max(firstOpenBrace, firstOpenBracket);
  }

  const end = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));

  if (start !== -1 && end !== -1 && end > start) {
    return trimmed.slice(start, end + 1).trim();
  }

  return trimmed;
}

/** Best-effort repair for common weak-model JSON mistakes; never changes valid JSON. */
function repairJson(text: string): string {
  let repaired = text
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/,\s*([}\]])/g, "$1");
  // JavaScript-style concatenation of string literals: "a" + "b" -> "ab".
  const concatenation = /"((?:[^"\\]|\\.)*)"\s*\+\s*"((?:[^"\\]|\\.)*)"/;
  while (concatenation.test(repaired)) {
    repaired = repaired.replace(concatenation, '"$1$2"');
  }
  return repaired;
}

/** Balanced top-level {...} spans in order, ignoring braces inside strings. */
function jsonObjects(text: string): string[] {
  const spans: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"' && depth > 0) inString = true;
    else if (char === "{") {
      if (depth++ === 0) start = i;
    } else if (char === "}" && depth > 0 && --depth === 0) {
      spans.push(text.slice(start, i + 1));
    }
  }
  return spans;
}

function parseCandidate(json: string): unknown {
  for (const candidate of [json, repairJson(json)]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the repaired form before giving up.
    }
  }
  return undefined;
}

function safeParse(text: string): unknown {
  const whole = parseCandidate(extractJson(text));
  if (whole !== undefined) return whole;
  // Models often add prose or pretend tool calls around the object: use the
  // first balanced object that parses.
  for (const span of jsonObjects(text)) {
    const parsed = parseCandidate(span);
    if (parsed !== undefined) return parsed;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isTaskKind(value: unknown): value is TaskKind {
  return TASK_KINDS.some((kind) => kind === value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value);

  return (
    actual.length === keys.length && actual.every((key) => keys.includes(key))
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonBlankString);
}

function hasUniqueValues(values: string[]): boolean {
  return new Set(values).size === values.length;
}

function isCriterionArray(
  value: unknown,
): value is Array<{ id: string; text: string }> {
  if (!Array.isArray(value)) return false;

  if (
    !value.every(
      (item): item is { id: string; text: string } =>
        isRecord(item) &&
        hasExactKeys(item, ["id", "text"]) &&
        isNonBlankString(item.id) &&
        isNonBlankString(item.text),
    )
  ) {
    return false;
  }

  return hasUniqueValues(value.map((item) => item.id.trim()));
}

function isStepArray(
  value: unknown,
): value is Array<{ id: string; text: string }> {
  return isCriterionArray(value);
}

// ── Preparation parser ──────────────────────────────────────

/** Analysis and implementation need observable criteria and steps; simple replies do not. */
export function requiresContract(kind: TaskKind): boolean {
  return kind === "analysis" || kind === "implementation";
}

export function parsePreparation(text: string): PreparationReply | null {
  const parsed = safeParse(text);

  if (!isRecord(parsed)) return null;

  if (
    !hasExactKeys(parsed, [
      "goal",
      "taskKind",
      "criteria",
      "steps",
      "verificationStrategy",
    ])
  ) {
    return null;
  }

  if (!isNonBlankString(parsed.goal)) return null;
  if (!isTaskKind(parsed.taskKind)) return null;
  if (!isCriterionArray(parsed.criteria)) return null;
  if (!isStepArray(parsed.steps)) return null;

  if (!isNonBlankString(parsed.verificationStrategy)) {
    return null;
  }

  // Simple interactions do not require artificial
  // acceptance criteria or execution steps.
  if (requiresContract(parsed.taskKind)) {
    if (parsed.criteria.length === 0) return null;
    if (parsed.steps.length === 0) return null;
  }

  return {
    goal: parsed.goal.trim(),
    taskKind: parsed.taskKind,

    criteria: parsed.criteria.map((criterion) => ({
      id: criterion.id.trim(),
      text: criterion.text.trim(),
    })),

    steps: parsed.steps.map((step) => ({
      id: step.id.trim(),
      text: step.text.trim(),
    })),

    verificationStrategy: parsed.verificationStrategy.trim(),
  };
}

/**
 * Lenient reading of a model's preparation reply. Weak models commonly write
 * criteria/steps as plain strings or omit criteria for a contract task; those
 * are normalized here (ids c1.., s1..; a single criterion for the goal, as
 * proposeCandidate already does). The result still passes parsePreparation,
 * which remains the strict contract validator.
 */
export function parsePreparationReply(text: string): PreparationReply | null {
  const parsed = safeParse(text);
  if (!isRecord(parsed) || !isNonBlankString(parsed.goal)) return null;

  // Extra fields (reasoning, notes, priorities) are dropped, not fatal.
  const items = (value: unknown, prefix: string): unknown =>
    Array.isArray(value)
      ? value.map((item, index) =>
          isNonBlankString(item) ? { id: `${prefix}${index + 1}`, text: item }
            : isRecord(item) ? { id: item.id, text: item.text } : item)
      : value;

  const normalized: Record<string, unknown> = {
    goal: parsed.goal,
    taskKind: parsed.taskKind,
    criteria: items(parsed.criteria ?? [], "c"),
    steps: items(parsed.steps ?? [], "s"),
    verificationStrategy: isNonBlankString(parsed.verificationStrategy)
      ? parsed.verificationStrategy
      : "none",
  };

  if (isTaskKind(parsed.taskKind) && requiresContract(parsed.taskKind)) {
    const goal = parsed.goal.trim();
    if (Array.isArray(normalized.criteria) && normalized.criteria.length === 0) {
      normalized.criteria = [{ id: "goal", text: goal }];
    }
    if (Array.isArray(normalized.steps) && normalized.steps.length === 0) {
      normalized.steps = [{ id: "s1", text: goal }];
    }
  }

  return parsePreparation(JSON.stringify(normalized));
}

const SMALL_TALK = new Set([
  'hi', 'hello', 'hey', 'hiya', 'yo', 'good morning', 'good afternoon', 'good evening',
  'thanks', 'thank you', 'thanks a lot', 'thank you so much', 'thx', 'ty', 'bye', 'goodbye', 'see you',
  'chào', 'xin chào', 'alo', 'cảm ơn', 'cám ơn', 'cảm ơn nhiều', 'cám ơn nhiều', 'tạm biệt',
])
const SMALL_TALK_ADDRESS = new Set(['there', 'all', 'everyone', 'bro', 'keelson', 'bạn', 'nhé', 'nha', 'ạ', 'em', 'anh', 'chị', 'nhiều'])

/**
 * Greetings, thanks and goodbyes need no contract: they skip the preparation request.
 * A closed list on purpose: "ok" or "continue" often means "go ahead with the work".
 */
export function isSmallTalk(message: string): boolean {
  const words = message.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/)
  if (!words[0] || words.length > 5) return false
  for (let cut = words.length; cut > 0; cut--) {
    if (SMALL_TALK.has(words.slice(0, cut).join(' '))) return words.slice(cut).every(word => SMALL_TALK_ADDRESS.has(word))
  }
  return false
}

export function smallTalkContract(goal: string): PreparationReply {
  return { goal: goal.trim().slice(0, 2000), taskKind: 'conversation', criteria: [], steps: [], verificationStrategy: 'none' }
}

/** Used when a model cannot produce a usable contract: verify the answer against the request itself. */
export function fallbackPreparation(goal: string): PreparationReply {
  const text = goal.trim().slice(0, 2000) || "Handle the current request";
  return {
    goal: text,
    taskKind: "analysis",
    criteria: [{ id: "goal", text }],
    steps: [{ id: "s1", text: "Address the request using observed evidence" }],
    verificationStrategy: "Check the answer against the request and observed evidence",
  };
}

// ── Verification parser ─────────────────────────────────────

/**
 * Issues as strings. Models often write each issue as an object
 * ({criterionId, problem, action}); its text fields are joined instead of
 * rejecting the whole verdict.
 */
function issueTexts(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const texts: string[] = [];
  for (const item of value) {
    if (isNonBlankString(item)) { texts.push(item); continue; }
    if (!isRecord(item)) return null;
    const criterion = isNonBlankString(item.criterionId) ? `${item.criterionId}: ` : "";
    const text = Object.entries(item)
      .filter(([key, part]) => key !== "criterionId" && isNonBlankString(part))
      .map(([, part]) => (part as string).trim())
      .join(" ");
    if (!text) return null;
    texts.push(criterion + text);
  }
  return texts;
}

const PLACEHOLDER_ISSUE = /^(?:none|n\/?a|-+|no issues?(?: found)?|nothing)\.?$/i;

/**
 * Reads `passed` together with `issues` the safe way instead of rejecting the
 * reply: placeholder issues ("none") are dropped, a pass that still lists real
 * issues is a failure, and a failure without issues gets a stated reason.
 */
function settleVerdict(passed: boolean, issues: string[], who: string): { passed: boolean; issues: string[] } {
  const real = issues.map(issue => issue.trim()).filter(issue => !PLACEHOLDER_ISSUE.test(issue));
  if (real.length) return { passed: false, issues: real };
  return passed ? { passed: true, issues: [] } : { passed: false, issues: [`${who} rejected the answer without giving a reason.`] };
}

export function parseVerifyVerdict(text: string): VerifyVerdict | null {
  const parsed = safeParse(text);

  if (!isRecord(parsed)) return null;

  if (typeof parsed.passed !== "boolean") return null;

  if (
    !isStringArray(parsed.criterionIds) ||
    !hasUniqueValues(parsed.criterionIds)
  ) {
    return null;
  }

  if (
    !isStringArray(parsed.evidenceIds) ||
    !hasUniqueValues(parsed.evidenceIds)
  ) {
    return null;
  }

  const verifyIssues = issueTexts(parsed.issues);
  if (!verifyIssues) return null;

  return {
    ...settleVerdict(parsed.passed, verifyIssues, "The verifier"),
    criterionIds: [...parsed.criterionIds],
    evidenceIds: [...parsed.evidenceIds],
  };
}

// ── Review parser ───────────────────────────────────────────

export function parseReviewVerdict(text: string): ReviewVerdict | null {
  const parsed = safeParse(text);

  if (!isRecord(parsed)) return null;

  if (typeof parsed.passed !== "boolean") return null;
  const reviewIssues = issueTexts(parsed.issues);
  if (!reviewIssues) return null;

  return settleVerdict(parsed.passed, reviewIssues, "The reviewer");
}

// ── Phase instructions ──────────────────────────────────────

const PHASE_INSTRUCTIONS: Record<LoopStage, string> = {
  preparation: `
Understand the original user request and prepare an execution contract
proportional to the actual task.

Classify the task:

- conversation: greetings, acknowledgements and casual interactions.
- answer: general questions, explanations and direct answers.
- analysis: investigation, debugging, planning and read-only analysis.
- implementation: changes to code, files, configuration or systems.

***IMPORTANT***
Return only JSON:
{
  "goal": "actual user goal",
  "taskKind": "conversation|answer|analysis|implementation",
  "criteria": [{ "id": "c1", "text": "observable acceptance criterion" }],
  "steps": [{ "id": "s1", "text": "actionable step" }],
  "verificationStrategy": "none or relevant verification strategy"
}

Rules:

- Conversation and simple answers may have empty criteria and steps.
- Analysis and implementation require non-empty observable acceptance
  criteria and actionable steps.
- Criteria and steps must have unique nonblank IDs.
- Do not invent unnecessary requirements.
- Do not force implementation when the user only asks for analysis.
- Verification strategy must be proportional to the actual task.
- Respect active policies and loaded skills.
- Do not use tools.
- This is preparation, not the final answer.
`,

  execution: `
Execute the original user task using the prepared contract and
actual available evidence.

Rules:

- For conversations and simple answers, respond directly and naturally.
- Use tools only when necessary to satisfy the user request.
- Keep analysis and planning tasks read-only, except for a document
  (plan, report) the user asked you to write.
- For implementation, perform the requested changes and collect relevant
  verification evidence.
- Run appropriate tests, builds or static checks when required.
- Do not run arbitrary commands merely to satisfy a verification gate.
- Do not claim actions or results that did not occur.
- Do not invent evidence IDs.
- Do not expand the task beyond the user's requested scope.
- If necessary information is missing, explain the blocker or request
  the specific information needed.
- The runtime determines whether verification and review are required.

Provide a candidate answer when ready.
Do not emit control JSON.
`,

  verify: `
Verify the candidate against every acceptance criterion and actual
evidence supplied in phase data.

Follow the verificationMode supplied by the runtime.

For evidence mode:

- Validate factual claims against relevant observations.
- Verify that the candidate satisfies the actual user request.
- Reject unsupported claims or invented evidence.
- Do not require workspace mutation or tests for read-only tasks
  unless the task explicitly requires them.

For strict mode:

- Validate actual implementation and workspace changes.
- Cover every acceptance criterion.
- Require relevant successful checks when required by runtime policy.
- Reject stale evidence and unresolved relevant failed checks.
- Do not infer successful workspace mutation from shell exit code alone.
- Do not accept unrelated successful commands as verification evidence.

General rules:

- Do not use tools.
- Use only actual evidence IDs supplied in phase data.
- Phase data lists evidence references only. Each item's output is the
  tool result for its call ID in the conversation above: judge from those
  results, and do not reject an answer because phase data omits the output.
- Cover every acceptance criterion exactly once in a passed verdict.
- A passed verdict must contain no issues.
- A failed verdict must contain concrete actionable issues.
- Do not invent evidence or requirements.

Return only JSON:
{
  "passed": true,
  "criterionIds": [],
  "evidenceIds": [],
  "issues": []
}
`,

  review: `
Independently review the verified candidate against the original
user request, active policies, loaded skills and relevant risks.

Focus on:

- Missing original user requirements.
- Regression risks.
- Security and correctness.
- Maintainability and unnecessary complexity.
- Unsupported completion claims.
- Scope creep.
- Architectural or behavioral consequences.

Do not repeat verification mechanically.
Do not invent additional requirements.
Do not use tools.

Pass only when the candidate is supported and satisfies the
original user request.

Return only JSON:
{
  "passed": true,
  "issues": []
}

A passed verdict must contain no issues.
A failed verdict must contain concrete actionable issues.
`,
};

export function phasePrompt(
  stage: LoopStage,
  data: Record<string, unknown>,
): string {
  return [
    `[Loop phase: ${stage}]`,
    PHASE_INSTRUCTIONS[stage].trim(),
    "[Phase data]",
    JSON.stringify(data),
  ].join("\n");
}

export const CONTROL_REPAIR_PREFIX = "[Runtime correction]";

const CONTROL_SCHEMAS: Record<LoopStage, string> = {
  preparation: `{
  "goal": "actual user goal",
  "taskKind": "conversation|answer|analysis|implementation",
  "criteria": [{ "id": "unique criterion ID", "text": "observable acceptance criterion" }],
  "steps": [{ "id": "unique step ID", "text": "actionable step" }],
  "verificationStrategy": "relevant verification strategy"
}`,
  execution: "Return a non-empty candidate answer, or call a tool if more evidence is needed.",
  verify: `{
  "passed": true,
  "criterionIds": ["criterion ID"],
  "evidenceIds": ["evidence ID"],
  "issues": []
}`,
  review: `{
  "passed": true,
  "issues": []
}`,
};

/**
 * A tool-free phase rejected an empty or malformed reply. Ask once more with the
 * exact schema so weak models can recover without replaying tools or user input.
 */
export function controlRepairPrompt(stage: LoopStage, problem: string): string {
  if (stage === "execution") {
    return `${CONTROL_REPAIR_PREFIX} Your previous reply was ${problem}. ${CONTROL_SCHEMAS.execution} Do not return an empty message.`;
  }
  return `${CONTROL_REPAIR_PREFIX} Your previous reply was ${problem}. Return only the JSON object required for the ${stage} phase, with no markdown or prose:\n${CONTROL_SCHEMAS[stage]}`;
}

const ECHO_MARKER = /^\[(?:Loop phase: \w+|Phase data)\][ \t]*$/m

/**
 * Weak models answer an execution prompt by repeating it: the phase header,
 * the phase data, or a control JSON object. Returns the reply without that
 * echo; `content` is empty when nothing else was said.
 */
export function stripControlEcho(content: string): { content: string; echoed: boolean } {
  const marker = ECHO_MARKER.exec(content)
  const kept = marker ? content.slice(0, marker.index).trimEnd() : content
  if (isControlJson(kept)) return { content: '', echoed: true }
  return marker ? { content: kept, echoed: true } : { content, echoed: false }
}

function isControlJson(text: string): boolean {
  const body = text.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')
  if (!body.startsWith('{')) return false
  try {
    const value = JSON.parse(body) as Record<string, unknown>
    return Boolean(value) && typeof value === 'object'
      && (('goal' in value && 'taskKind' in value) || ('passed' in value && 'issues' in value))
  } catch {
    return false
  }
}
