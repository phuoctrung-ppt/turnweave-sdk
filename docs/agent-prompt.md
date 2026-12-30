# Prompt template for coding agents

Copy the block below into the agent you use in your repository (Claude Code, Codex, Cursor, and so on), fill in **My requirements**, and send it. The agent does not need to read the SDK documentation.

This prompt is written for **`@turnweave/gateway` 0.3.0**.

````text
Integrate @turnweave/gateway 0.3.0 into this project to build an AI chatbot.

## My requirements
- Purpose of the chatbot: <describe it, for example: customers ask for the status of their orders>
- Data or services to look up: <file paths or names of existing functions>
- Current user authentication: <middleware, session, JWT...>
- Where to store the chat history: <the table or ORM in use>

## Before you write code
1. Study the project structure, framework, authentication, and tests. Reuse what is already there.
2. Install the package: npm install @turnweave/gateway@0.3.0. Keep the @turnweave/ scope, because the unscoped turnweave package is unrelated. It requires Node.js 22 or later and ESM.
3. Read these .d.ts files in node_modules/@turnweave/gateway/dist: gateway, tools/tool, config/limits, providers/chat-completions. If they differ from this prompt, trust the .d.ts files.
4. If a <...> placeholder above is still empty and the project does not answer it, ask me. Do not invent services or tables.

## API
import { createGateway, ChatCompletionsAdapter, ProviderError, LimitError, ConfigError, type ModelMessage, type ReadTool } from '@turnweave/gateway'

const ai = createGateway<Context>({
  model, provider,
  instructions,   // system prompt: a string, or (context) => string
  tools, overrides,
  beforeTool, authorize, afterTool, onToolError, onCheckpoint,
  limits, retry, compaction, loop,
})
for await (const event of ai.stream({ messages, context, signal })) { ... }
const { text, messages, usage } = await ai.run({ messages, context, signal })  // when you do not need streaming

- Create the gateway once at startup and share it. The SDK keeps nothing between turns.
- provider: new ChatCompletionsAdapter({ endpoint, apiKey?, headers?, baseUrl? }). endpoint is the full URL of the chat completions API. Omit apiKey entirely if there is no key, because an empty string is an error.
- messages: ModelMessage[] that ends with the new question, { role: 'user', content }. It must not contain system messages.
- History: save event.messages of the done event unmodified, including providerState, and pass it back with the new question on the next turn. If you need to shorten it, only cut right before a user message, so that no tool call is separated from its result.
- tool: { name, description, effect: 'read' | 'write', inputSchema, execute(input, context, signal) }. execute returns a Promise of a string or { content, data?, isError? }. The model only reads content. data is passed to the UI in the tool-result event.
- inputSchema: JSON Schema with type, properties, required, additionalProperties, items, enum, const, anyOf, oneOf, pattern, and min/max limits. $ref and allOf are not supported. The SDK does not fill in defaults.
- Events: text-delta { text, round } | tool-call { id, name } | tool-result { id, name, ok, data? } | usage { usage } | done { text, messages, usage } | suspended { text, messages, usage, state, pending }. A turn ends with done or suspended. On failure the iterator throws. There is no error event.
- If a tool throws, times out, or is called with invalid arguments, the SDK reports it to the model and the turn continues. The actual error only goes to onToolError(error, call, context).
- authorize(call, tool, context, signal) returns 'allow', 'ask', or { deny: 'reason for the model' }.
- 'ask' pauses the turn: the result is suspended instead of done. pending is a list of { id, name, arguments, reason }. Save messages as usual, save state (JSON) on the server, send pending to the UI, and end the request. When the user decides, another request calls ai.stream or ai.run({ state, decisions, context, signal }), where decisions contains { callId, type: 'approve' } or { callId, type: 'reject', reason? }. If the user asks something else, continue with messages and delete state.
- Tools that run in the browser: declare them without execute. The turn pauses with reason 'client-tool'. Return the result with { callId, type: 'result', output }.
- Tools that write: execute(input, context, signal, { callId, operationKey }). Store operationKey with the record, under a UNIQUE constraint. onCheckpoint(state, context, signal) is awaited when the model calls a 'write' tool, and again immediately before and after that tool runs. Overwrite the previous state each time. If it throws, the tool does not run and the turn ends. After a crash, call ai.run({ state, decisions: [], context }): an interrupted tool is in pending with reason 'unknown-outcome' and its operationKey. Look up the key: if it was written, send { callId, type: 'result', output }, otherwise send { callId, type: 'approve' } to run it again with the same key. Delete state when the turn is complete.
- beforeTool returns { arguments } to change the arguments, { output } to answer in place of the tool, or nothing. afterTool(call, result, context, signal) returns a replacement result.
- overrides: { tool_name: { execute } } replaces part of an existing tool.
- limits: maxRounds 5, maxToolCalls 20, toolTimeoutMs 30000, maxToolOutputBytes 32768. maxOutputTokens and deadlineMs are not set by default. Exceeding a limit of the turn throws a LimitError with a code.
- compaction: { maxInputTokens } shortens long conversations and is off by default. Set it to about 80% of the model's context window. done.messages is then the compacted conversation, and there is an additional event, compaction { summarized, beforeTokens, afterTokens }. Do not write your own code to cut or summarize the history.
- loop: off by default. loop: {} makes the model write a contract, work, and verify its answer against the tool results before it is shown. Use it for tasks whose answer must be right, not for plain chat: it adds at least 2 model requests per task, and the answer arrives in one piece. Defaults become maxRounds 30 and maxToolCalls 100. Extra events: phase { phase }, contract { contract }, held-back { text, issues } (never show it as an answer). done also has outcome 'verified' | 'blocked' | 'answered' and evidence. If the request is unclear, the turn ends with questions to the user and outcome 'blocked' (loop.clarify: false turns this off). Too many rejected drafts throw LimitError no_progress. Hooks for requirements, checks, and outside changes are in dist/loop/loop.d.ts.
- takeMessages: optional, next to messages, context, and signal (also with state). () => { content, images? }[], sync or async: what the user has written since the turn began. The SDK asks between model requests, emits user-message { content, images? } for each, and adds it to messages. Remove what you return from your queue in the same step, and check the queue again after done, because a turn that is ending no longer asks.
- retry: by default, 2 retries if the model is overloaded and nothing has been emitted. Do not add your own retries.

## NOT included in this version
Conversation storage, and exactly-once writes when the backend does not reject duplicates. Do not call APIs that are not in the .d.ts files, and do not write your own tool loop.

## Mandatory rules
1. Run the SDK on the backend only. The model key must never reach the browser.
2. Take the identity from the authenticated session and pass it through context. Never take tenantId or userId from the request body or from arguments generated by the model.
3. Every tool checks permissions on each record. A tool that changes data must declare effect: 'write', which the gateway only accepts together with authorize. For actions that need the user's consent, authorize returns 'ask'.
4. Only register tools that write, delete, send, or pay if my requirements call for them. Never declare them as 'read'. The backend of a tool that writes must reject duplicate operationKeys, and the gateway must have onCheckpoint. If the project has nowhere to store the key, tell me.
   state stays on the server. Read and delete it in a single operation, so that approving twice runs the tool only once. Accept only the turn ID, callId, and the decision from the browser.
5. Return only the fields that the model needs for its answer. Set onToolError to log errors.
6. Set additionalProperties: false and declare required for every inputSchema.
7. When the client disconnects, abort the AbortSignal that you passed to stream.
8. Only save a turn after a done or suspended event. The conversation key must include the tenant and user. Allow only one turn per conversation at a time, and lock the conversation for decisions too.
9. Do not send event.messages of done to the browser, because it contains tool results. { type: 'done' } is enough.
10. The client only sends the new question. Do not accept a messages array from the client.
11. Do not show error messages to users. Log them on the server and return a generic message.
12. Import only from '@turnweave/gateway', never from subpaths.

## Verify before you finish
Write tests with a fake provider, which is an object with async *stream(request) that yields events. Do not call a real model. Each round ends with { type: 'end' }. A tool call is { type: 'tool-call-delta', id, name, argumentsDelta }.
- A question that needs a lookup calls the right tool and streams the answer.
- A user of tenant A cannot read data of tenant B.
- The second turn includes the system prompt and the history of the first.
- If a tool throws, the chat still answers and the exception does not reach the model.
- The done event sent to the client does not contain messages.
- Aborting the signal stops the turn, and the turn is not saved.
- If a tool needs approval: it does not run before approval, runs once if approved twice, and does not run if rejected.
- If a tool writes: when the turn breaks off while the tool runs and is then resumed from state, nothing is written twice.
Run the type check, linter, and tests of the project.

## When you are done, report
The files you added or changed, the environment variables to set, the command to try it, the actual test results, and anything that is not finished.
````
