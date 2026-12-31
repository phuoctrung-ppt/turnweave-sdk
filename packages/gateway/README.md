# @turnweave/gateway

A chat loop for Node.js 22+ and TypeScript ESM, with streaming, tool calls, and conversation history. It has no dependencies and stores nothing between turns.

```sh
npm install @turnweave/gateway
```

Current version: **0.3.1**. This package includes the full documentation. Open `node_modules/@turnweave/gateway/docs/index.html` in a browser, or give `docs/agent-prompt.md` to your coding agent.

```ts
import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'

const ai = createGateway<{ userId: string }>({
  model: process.env.MODEL!,
  provider: new ChatCompletionsAdapter({ endpoint: process.env.CHAT_COMPLETIONS_URL! }),
  instructions: 'You are a sales assistant.',
  tools: [],
  onToolError: (error, call) => console.error(call.name, error),
})

const messages = [...history, { role: 'user' as const, content: 'Hello' }]
for await (const event of ai.stream({ messages, context: { userId }, signal })) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  if (event.type === 'done') await save(event.messages) // the history for the next turn
}
```

`ai.run(...)` takes the same arguments and returns the final event directly. For a single question without history, use `ai.stream('question', context, signal)`.

## Controlling tool calls

```ts
createGateway<Principal>({
  model,
  provider,
  tools: sharedTools,
  overrides: { read_file: { execute: ({ path }, user) => s3.read(user, String(path)) } },
  beforeTool: async call => ({ arguments: { ...call.arguments, limit: 20 } }),
  authorize: async (call, tool, user) => ((await mayUse(user, call)) ? 'allow' : { deny: 'You can only view your own orders.' }),
  afterTool: async (call, result) => ({ ...result, content: maskCards(result.content) }),
})
```

Order of execution: validate arguments → `beforeTool` → validate again → `authorize` → run the tool → `afterTool` → model.

- **`overrides`** replaces parts of a tool by name: `execute`, `description`, or `inputSchema`. The original tool is not modified, so several gateways can share it.
- **`beforeTool`** returns `{ arguments }` to change the arguments, `{ output }` to answer in place of the tool, or nothing. New arguments must match the schema.
- **`authorize`** always receives the final arguments, even when `beforeTool` answers in place of the tool. The reason in `deny` is sent to the model. `ask` pauses the turn for the user.
- **`afterTool`** receives the result and returns a replacement. Returning a string drops `data`.
- **If a hook throws**, the tool does not run or its result does not reach the model. The error goes to `onToolError`, and the turn continues.
- Mutating the `call` object has no effect. The history keeps the arguments that the model sent.

A tool returns a string or `{ content, data, isError }`. The model only reads `content`. `data` is included in the `tool-result` event so that your UI can render a table or card. Use `isError: true` to report a business error in your own words.

An invalid tool configuration makes `createGateway` throw a `ToolConfigError` with `tool` and `code`: `invalid_tool`, `duplicate_tool`, `unknown_tool`, or `invalid_schema`.

## Waiting for user approval

```ts
const ai = createGateway<User>({ model, provider, tools, authorize: (call, tool) => (tool.effect === 'write' ? 'ask' : 'allow') })

const result = await ai.run({ messages, context: user })
if (result.type === 'suspended') {
  // Save result.messages and result.state (JSON), show result.pending to the user, and end the request.
}

// In another request, or another process:
await ai.run({ state, decisions: [{ callId, type: 'approve' }], context: user })
```

- A decision is `approve`, `reject` (with an optional `reason`), or `result` (with an `output`) for tools that run on the client.
- **A tool without `execute`** is a client tool. The turn pauses with `reason: 'client-tool'` until it receives a `result`.
- **`suspended.messages`** is the conversation if nobody answers. If the user asks something else, continue with it and discard `state`.
- `authorize` is called again on resume, and `deny` takes precedence over an earlier approval. `beforeTool` does not run again: the approved arguments are the ones that run.
- Tool calls run in the order given by the model. A call that follows a pending call also waits.
- An invalid decision or a corrupt `state` throws a `TypeError` before anything runs.
- **Keep `state` on the server and let only one request use it.** Read and delete it in a single operation.
- A process can stop while a tool is writing. See [Preventing duplicate writes](#preventing-duplicate-writes).

Full example: `examples/chatbot/approval.ts`, included in this package.

## Preventing duplicate writes

```ts
const pay: Tool<Turn> = {
  /* ... */ effect: 'write',
  execute: (input, turn, signal, { operationKey }) => payments.pay(input, operationKey),
}
const ai = createGateway<Turn>({ model, provider, tools: [pay], authorize, onCheckpoint: (state, turn) => turns.save(turn.id, state) })

// After a crash, with the last saved `state`:
const result = await ai.run({ state, decisions: [], context: turn })
// result.pending: [{ id, name, arguments, reason: 'unknown-outcome', operationKey }]
```

- **`onCheckpoint` is awaited when the model calls a `write` tool, and again immediately before and after that tool runs.** Overwrite the previous state each time. Because of the first checkpoint, a process that stops while `authorize` waits for the user does not need to query the model again. If `onCheckpoint` throws, the turn ends and no further tool runs.
- **An interrupted tool never reruns on its own.** Look up `operationKey` in your system, then send `result` (it was written), `approve` (run again with the same key), or `reject` (abandon it, and the model learns that the outcome is unknown).
- **If the model fails after a tool has written**, resume from `state` in the same way. The tool does not run again.
- **If the user asks something else instead of resuming**, send `messages: [...conversationOf(state), newQuestion]` and discard `state`. The model knows which tools completed and which outcomes are unknown.
- **The SDK alone does not guarantee exactly-once writes.** Your backend must reject duplicate keys, and only one request may use a given `state`.
- A tool that exceeds `toolTimeoutMs` counts as failed, not as `unknown-outcome`.

Full example: `examples/chatbot/checkpoint.ts`, included in this package.

## Limits and retries

```ts
createGateway({ model, provider, limits: { maxRounds: 8, deadlineMs: 120_000 }, retry: { maxRetries: 3 } })
```

| `limits`             | Default             | When exceeded                                                                                  |
| -------------------- | ------------------- | ---------------------------------------------------------------------------------------------- |
| `maxRounds`          | 5                   | Throws `LimitError`                                                                            |
| `maxToolCalls`       | 20                  | Throws `LimitError`. No tool of that reply runs                                                |
| `maxOutputTokens`    | Set by the provider | Throws `LimitError`                                                                            |
| `deadlineMs`         | None                | Throws `LimitError`                                                                            |
| `toolTimeoutMs`      | 30000               | The tool fails and the turn continues. The SDK stops waiting even if the tool ignores `signal` |
| `maxToolOutputBytes` | 32768               | Output is truncated after `afterTool`, with a note that says so                                |

By default, `retry` allows 2 retries per model call, starting with a 500 ms delay that doubles up to 8 seconds. Only transient errors are retried, and only if nothing of that reply has been emitted. Set `retry: false` to disable retries.

## Several models and providers

One adapter serves every model of a provider. `createModelCatalog` lists them, so that a user can switch:

```ts
const catalog = createModelCatalog([
  {
    id: 'main',
    adapter: new ChatCompletionsAdapter({ endpoint: MAIN_URL, apiKey }),
    models: ['small', { id: 'large', name: 'Large', contextWindow: 200_000 }],
    defaultModel: 'large',
  },
  { id: 'local', adapter: new ChatCompletionsAdapter({ endpoint: LOCAL_URL }), models: ['coder'] },
])

catalog.list() // for a menu: IDs, names and models, never the adapter or its key
const { model, provider, info, choice } = catalog.select({ provider: 'main', model: 'small' })
const ai = createGateway({ model, provider, tools })
```

- **To switch, call `select` again and create a gateway for the next turn.** Pass it the same `messages`. A turn that is already running keeps its model.
- **When the provider changes, leave out `model`** to get its default one, or let the user pick from its `models`. A model of another provider throws a `ConfigError`. The SDK never picks a different one silently.
- **Your application saves `choice`**, for each user or conversation. The catalog does not remember a selection, so one catalog can serve all users.
- `info.capabilities` and `info.contextWindow` are not applied on their own. Pass them to `boundedProvider` and `compaction`. A smaller context window may need compaction before the conversation fits.
- Reasoning is only sent back to the endpoint it came from. A provider's prompt cache usually starts over after a switch, so the next request may cost more.

## Long conversations

```ts
createGateway({ model, provider, compaction: { maxInputTokens: 100_000 } }) // about 80% of the model's context window
```

Compaction is off by default, and the history is sent unchanged. When it is on and a request exceeds `maxInputTokens`, the SDK does the following before calling the model:

1. Replaces long results of earlier tool calls with a note.
2. If the request is still above half of the limit, asks the model to summarize the older part.

The current question and the latest steps are always kept verbatim. Token counts are estimates, calibrated with the numbers that the provider reports.

- **`done.messages` is the compacted conversation.** Save it for the next turn as usual. To show users the full conversation, store a separate copy.
- The `compaction` event contains `summarized`, `beforeTokens`, and `afterTokens`. Tokens used for the summary are added to `done.usage` but do not count toward `maxRounds`.
- If summarizing fails, the turn continues without another attempt.
- `maxInputTokens` also accepts a function, `(context) => number | undefined`. Return `undefined` to turn compaction off for that turn.

`await ai.compact({ messages, focus?, signal? })` summarizes the conversation between two turns, even when `compaction` is off. It returns `{ messages, summarized, beforeTokens, afterTokens, usage }` and throws if the model fails.

`await ai.contextUsage({ messages, context, totalTokens? })` reports what fills the context window: `instructions`, `toolDefinitions` (with each tool in `tools`), `conversation`, `toolCalls`, `toolResults`, and `total`. It also returns `bytesPerToken`, so that you can estimate any other text. It does not call the model. If you pass the input plus output tokens that the provider last reported as `totalTokens`, `total` matches that number exactly. The split between the parts is always an estimate based on size.

## Verified answers

```ts
createGateway({
  /* ... */ loop: {
    requirements: (contract, { changed }) => ({ check: changed }),
    evidence: (call, result) => (call.name === 'run_tests' ? { kind: 'check', name: 'tests', passed: !result.isError } : undefined),
  },
})
```

`loop: {}` is enough to start. The model writes a contract with acceptance criteria, works with the tools, and has its answer verified before the user sees it.

- **The SDK decides, not the model.** A pass is rejected if it cites no evidence, rests only on lookups from before the last change, or skips a criterion. The draft goes back to the model with the reasons.
- **`done.outcome`** is `verified`, `blocked` (the answer asks for something or says what prevents the task), `unfinished` (out of rounds or tool calls: the answer says what is open, unverified), or `answered` (nothing to verify). `done.evidence` lists the calls behind the answer. With `verified`, `done.unproven` names what no tool could show, such as whether the user likes the result: show it to them.
- **Events:** `phase`, `contract`, and `held-back` with the rejected draft and its `issues`.
- **Hooks:** `requirements` adds duties, `evidence` says what a call showed, `missingCheck` lets the SDK run a missing check itself, and `sourceVersion` detects changes made by others.
- **Limits:** the defaults become 30 rounds and 100 tool calls. After 3 rejected drafts in a row without new work, the turn throws `LimitError` with the code `no_progress`.
- **Cost:** at least two more model requests per task, and the answer arrives in one piece. Leave it off for plain chat.
- The contract and evidence are in `state`, so approvals and checkpoints work as usual. Such a state has `schemaVersion: 2` and needs a gateway with `loop`.

## Messages during a turn

```ts
for await (const event of ai.stream({ messages, context, signal, takeMessages: () => queue.splice(0) })) {
  if (event.type === 'user-message') showAsSent(event.content)
}
if (queue.length) startNextTurn(queue.splice(0)) // written too late for this turn
```

With `takeMessages`, the user can add to a task or correct it while the model works. Your application keeps the queue and returns `{ content, images? }[]`, oldest first. The function may be async, so the queue can also be in a database.

- The SDK asks before each request to the model after the first one, and never interrupts a tool. For each message it emits `user-message`, and the message becomes part of `done.messages`.
- **Returning a message hands it over.** Remove it from the queue in the same step. With `onCheckpoint`, the state is saved right after.
- **Check the queue again after `done`.** A turn that is about to finish, or has almost used up its limits, no longer asks.
- With `loop`, the model updates the contract first, which costs one more request, and the answer is verified against the new contract.

## Behavior to know about

- **`messages` accepts only `user`, `assistant`, and `tool`.** The system prompt goes in `instructions`. A history with unpaired tool calls and results is rejected before the model is called.
- **`done.text`** is the answer from the last model round. Text that precedes a tool call is also streamed. Use `round` to tell them apart.
- **`done.usage`** is the total of all rounds. `inputTokens` or `outputTokens` is omitted if any round did not report it.
- **A failing tool does not break the turn.** Invalid arguments, unknown tools, and handlers that throw are all reported to the model, and `tool-result` has `ok: false`. Exception details go only to `onToolError`. If `onToolError` itself throws, the turn ends.
- **The stream throws** when the provider fails, a turn limit is exceeded, or `signal` is aborted.
- **Reasoning models** (`reasoning_content`, as in DeepSeek): the reasoning is kept in `providerState` within `messages` and sent back to the same endpoint only. Save `messages` unmodified.
- **Schemas** may use what Zod 4 generates for plain objects. `$ref`, `allOf`, and unknown keywords are rejected at startup. `default` values are not filled in.
- **Tools that write must declare `effect: 'write'`** and require `authorize`. Handlers must check permissions on each record. The SDK cannot verify the declaration.

## Runtime API

- `boundedProvider(adapter, capabilities, firstMs, idleMs)` limits the wait for the first event and between events. The time you spend handling an event does not count. The adapter must honor its `AbortSignal` to release the connection.
- `RoundUsage` takes snapshots through `observe` and moves to the next round with `nextRound`. Use the usage in the `done` event as the final total.
- `streamContinuations(ai, { messages, context, signal, state? }, decide)` reads a turn through all of its pauses, for applications where the user is present, such as a terminal. `decide(event)` receives the `suspended` event and returns a list of decisions. If the list is empty, you receive the event and the turn ends. Pass `state` to resume a saved turn.
- `runSubagent` runs a separate turn with a context you provide. The caller decides on its permissions and budget.
- `promptImage` creates metadata and base64 data from an encoded image, using Web Crypto and other Web APIs.
- `minimumInputTokens` and `minimumOutputTokens` hold what was reported when some rounds are missing. `inputTokens` and `outputTokens` are set only when the data is complete.
- `imageTokens` estimates one token per 32 × 32 pixel patch, up to 4,096 tokens per image. It is used for context and compaction estimates. The provider determines the actual count.
