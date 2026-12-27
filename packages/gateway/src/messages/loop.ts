import type { LoopPhase, TaskContract, TaskKind } from '../loop/loop.ts'

const list = (kinds: readonly TaskKind[]) => kinds.map(({ name, description }) => `- ${name}: ${description}`).join('\n')
const names = (kinds: readonly TaskKind[]) => kinds.map(({ name }) => name).join('|')
const rules = (own?: string) => (own ? `\n${own.trim()}` : '')

const FORMATS = {
  preparing: (kinds: readonly TaskKind[], clarify: boolean) => `{
  "goal": "what the user wants",
  "taskKind": "${names(kinds)}",
  "criteria": [{ "id": "c1", "text": "observable acceptance criterion" }],
  "steps": [{ "id": "s1", "text": "actionable step" }]${clarify ? ',\n  "questions": []' : ''}
}`,
  verifying: () => `{
  "passed": true,
  "blocked": false,
  "criterionIds": ["c1"],
  "evidenceIds": ["E1"],
  "issues": [],
  "unproven": []
}`,
  reviewing: () => `{
  "passed": true,
  "issues": []
}`,
}

const CLARIFY = `
- "questions" stays empty when you can begin, which is nearly always. Put a question there only in one of these two cases. Then the work does not begin, and the user sees the questions.
  1. Something is missing: the request can mean different things or lacks something only the user knows, the answer changes what has to be done, and no tool could find it out.
  2. It is a matter of taste: the user wants something broad to look, sound or feel better, the result depends on their taste, and neither the request nor the conversation says in which direction. Ask one question that offers two to four concrete directions, one of them close to what exists.
- Work that can be judged without taste is not the second case, such as fixing, testing, renaming, explaining, reviewing, refactoring or making something faster. Neither is a small change, or one whose direction the user named.
- Never ask for permission, for a detail with an obvious default, or for what the user has already answered or left to you. At most three short questions, in the language of the user, with the choices when you know them.`

export const LOOP_MESSAGES = {
  kindTaken: (name: string) => `loop.kinds: the kind "${name}" exists already`,
  invalidKind: 'loop.kinds: every kind needs a name and a description',
  invalidRequirements: 'loop.requirements must return an object whose fields are true or false',
  invalidEvidence: (tool: string) => `loop.evidence returned something unusable for ${tool}`,
  invalidVersion: 'loop.sourceVersion must return a string',
  unknownCheck: (name: string) => `loop.missingCheck asked for ${name}, which is not a tool of this gateway`,
  stateNeedsLoop: 'This state belongs to a turn with `loop`. Go on with it on a gateway that has the option',

  prepare: (kinds: readonly TaskKind[], tools: readonly string[], clarify: boolean, own?: string) => `[Preparation]
Read the last request of the user above, together with the conversation before it, and write a contract for it. This is not the answer.

Kinds of task:
${list(kinds)}

Rules:
- Choose the kind by what the user asks for now. Do not choose one that changes something when only information is wanted.
- Criteria are what must be true of a good answer. Do not invent requirements. An example of the user shows the problem, not its extent: word the criteria for every case of that kind.
- Conversation and simple answers may have empty criteria and steps. Other kinds need both.
- Steps are only what this request still needs. Do not plan to load or read again what stands in the conversation and is still true.
- Do not call tools now. Available later: ${tools.join(', ') || 'none'}.${clarify ? CLARIFY : ''}${rules(own)}

Return only this JSON:
${FORMATS.preparing(kinds, clarify)}`,

  revise: (
    { goal, taskKind, criteria, steps }: TaskContract,
    added: readonly string[],
    kinds: readonly TaskKind[],
    tools: readonly string[],
    own?: string,
  ) => `[Preparation]
While you were working, the user wrote:
${added.map(text => `<message>\n${text}\n</message>`).join('\n')}

Write the contract below anew, so that it says what the user wants now. This is not the answer.
${JSON.stringify({ goal, taskKind, criteria, steps })}

Kinds of task:
${list(kinds)}

Rules:
- The new message adds to the task, unless it corrects or replaces a part of it. Keep the criteria that still hold, add those for what is new, and leave out what the user no longer wants.
- Criteria are what must be true of the answer to all of it, including the work that is done already. Do not invent requirements.
- Steps are only what is still to do.
- A question of the user is answered along with the task. Choose the kind by the whole of it.
- Do not call tools now. Available later: ${tools.join(', ') || 'none'}.${rules(own)}

Return only this JSON:
${FORMATS.preparing(kinds, false)}`,

  execute: ({ goal, taskKind, criteria, steps }: TaskContract, own?: string) => `[Task contract]
${JSON.stringify({ goal, taskKind, criteria, steps })}

Rules:
- Do the work with the tools, and rest the answer on what they return. Do not claim actions or results that did not occur.
- The contract was written before anything was looked at. It is the least that is needed, not the extent of the problem: when the work shows further cases with the same cause, settle them too. Beyond that, stay within what the user asked for.
- When something is missing that only the user can tell, ask for it. When something blocks you, say what.
- Give the answer as plain text once the criteria are met. Do not mention this contract or return JSON.${rules(own)}`,

  heldBack: (draft: string, issues: readonly string[]) => `[Not done yet]
Your last answer was not shown to the user:
${issues.map(issue => `- ${issue}`).join('\n')}${draft ? `\n\nThe answer was:\n${draft}` : ''}

Correct this with the tools or in the text, then give the whole answer again.`,
  /** At the end, once tools have run since. */
  goOn: `[Reminder]
Tools have run since your answer was held back. If what they returned settles the reasons, give the whole answer now, corrected where needed. Otherwise do only what is still missing, and do not look at the same things again.`,
  nearLimit: (calls: number, rounds: number) =>
    `About ${calls} tool calls and ${rounds} replies are left in this turn. Begin nothing new: finish what you have started, check it, and name in your answer what is still open.`,
  outOfCalls: 'Tool not executed: this turn has used up its tool calls. Do not call further tools.',
  close: (unmet: readonly string[]) => `[Limit reached]
This turn has used up its limits, so no tool can run any more, and your next reply ends it. The user sees it marked as unfinished. Give it as plain text in the language of the user, and do not call tools:
- what is done, and what the tools have shown about it
- what is still open or unchecked, and any failure that remains
- the step to go on with, precise enough to begin with it at once
Claim nothing that no tool has shown.${unmet.length ? `\n\nStill missing:\n${unmet.map(issue => `- ${issue}`).join('\n')}` : ''}`,
  closeAgain: '[Correction]\nTools cannot run any more. Reply only with the closing answer, as plain text.',
  reminder: (hints: readonly string[]) => `[Reminder]\n${hints.join('\n')}`,

  verify: (data: object, own?: string) => `[Verification]
Judge the answer above, which the user has not seen, against the contract and the evidence. Be strict and independent.

Rules:
- Every factual claim about current data or about work that was done needs support in the evidence. The full results stand in the conversation under their call IDs.
- "change" is a call with which the assistant itself changed something. It proves that change, and nothing else.
- "outdated" evidence was looked up before something changed. It proves what was true before, such as an earlier status or an amount, but not the current state. Never reject an answer only because such a fact is outdated.
- A check with "passed": false is evidence of the failure only.
- To pass, list every criterion in "criterionIds" and the evidence the answer rests on in "evidenceIds".
- Set "blocked" to true, with "passed" true, only for an answer that claims no result: it asks the user for something that is really needed, or says honestly what prevents the task. It needs no criteria and no evidence.
- "unmet" lists what the task still lacks. While it is not empty, only a blocked answer can pass.
- "unproven" is for the user, in their language: at most three short phrases for what they asked for and no evidence shows, because only they or a tool that is not here can tell. Go through these three: a likeness to a product, brand or page that no tool result shows; how something looks or feels to them; a device, account or program it never ran on. Name each one that the request is about, also when the answer passes and even if the answer itself admits it. It is not an issue and does not keep the answer from passing, but whatever a tool could still settle belongs in "issues". For a plain fix or question it is empty.
- When it does not pass, name concrete issues that can be corrected. Do not invent requirements.
- Do not call tools.${rules(own)}

${JSON.stringify(data)}

Return only this JSON:
${FORMATS.verifying()}`,

  review: (contract: TaskContract, own?: string) => `[Review]
The answer above passed a verification. Look at it once more with the eyes of the user: requirements that were missed, unwanted side effects, claims without support, work nobody asked for. Do not repeat the verification, do not invent requirements, and do not call tools.${rules(own)}

${JSON.stringify({ contract })}

Return only this JSON:
${FORMATS.reviewing()}`,

  repair: (phase: Exclude<LoopPhase, 'executing' | 'clarifying'>, problem: string, kinds: readonly TaskKind[], clarify: boolean) =>
    `[Correction]\nYour last reply was ${problem}. Return only the JSON object, without any other text:\n${FORMATS[phase](kinds, clarify)}`,
  notJson: 'not the JSON that was asked for',
  empty: 'empty',
  noTools: 'a tool call, and there are no tools in this step',
  cutReply: 'cut off because it was too long',
  invalidReply: (phase: LoopPhase) => `The model gave no usable reply while ${phase}`,

  emptyAnswer: 'The answer was empty.',
  echoed: 'The answer only repeated the contract or returned JSON. Answer the user in plain text.',
  cutAnswer: 'The answer was cut off at the limit of its length. Answer concisely, and write long content in several smaller calls.',
  repetition: 'The answer repeated the same text without end. Answer concisely.',
  changeNeedsTools: 'The task asks for a change, but no tool has made one. Make it, or say what you need from the user.',
  missingObservation: 'The task has to be answered from current data, but nothing current has been looked up successfully.',
  missingCheck: 'A check has to pass after the last change, and none has run.',
  failedCheck: (name: string) => `The check failed: ${name}`,
  sourceChanged: 'The data was changed by someone else in the meantime. Look once at what the answer rests on, then give it.',

  unknownCriteria: 'The verification named criteria that do not exist.',
  uncoveredCriteria: (ids: readonly string[]) => `The verification did not confirm: ${ids.join(', ')}`,
  unknownEvidence: 'The verification named evidence that does not exist or is out of date.',
  onlyOutdated: 'The answer rests only on what was looked up before something changed.',
  noEvidence: 'The verification found no evidence for the answer.',
  noLookup: 'The answer rests only on what was changed, not on something looked up.',
  noReason: 'The answer was rejected without a reason.',
  notBlocked: 'The task still lacks something, so only an answer that says what is missing can pass.',

  repeating: (tool: string, count: number) =>
    `${tool} has returned the same result ${count} times. Use that result, or ask for something else that is still missing.`,
  withdrawn: (tool: string) =>
    `Tool not executed: this exact ${tool} call keeps returning the same result. Use the result you have, change the arguments, or answer.`,
  wandering: (count: number) =>
    `${count} calls since the last change. Say to yourself what is known and what is missing, then take the step that settles it.`,
}
