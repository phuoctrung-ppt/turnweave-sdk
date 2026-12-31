# Changelog

All packages share one version number. Before 1.0, a minor release (such as 0.2.0) may change the API.

## Unreleased

**`@turnweave/gateway`**

- New option `onProgress`: receives the conversation after each tool result, also from tools that only read, and right before a tool writes. A host can keep the last one when a turn breaks off. `onCheckpoint` is unchanged and is still needed to resume a turn after a crash.

**`@turnweave/mcp`**

- New function `listTools`: returns all tools of a server as data, from every page and without the limit of 30,000 characters. `requestServer` is unchanged.

## 0.3.0

**`@turnweave/gateway`**

- Refactor contracts, Chat Completions adapter, loop, and turn runtime without intentional public API changes.

**`@turnweave/coding`**

- Refactor authorization, file editing and command parsing without intentional behavior changes.
- Reject an invalid context-dependent `mode` before sending the coding agent's prompt to the model, as in 0.2.0.

**`@turnweave/mcp`**

- Add opt-in, host-owned `openMcpSession` for stateful stdio servers. `mcpTool` accepts an optional context-based session resolver; by default it still starts a new process for each call and always requires gateway authorization. A live session survives JSON-RPC errors but closes on timeout, cancellation, or lost connection.

## 0.2.0

**`@turnweave/gateway`**

- New option `loop`: the model writes a contract for the task, works, and has its answer verified against the results of the tools before the user sees it. Off by default, and nothing changes without it.
- New events `phase`, `contract`, and `held-back`, new fields `done.outcome` and `done.evidence`, and the `LimitError` code `no_progress`. All of them only occur with `loop`.
- With `loop`, `done.unproven` names what the user asked for and no tool could show, such as whether they like the result.
- `RunState.schemaVersion` is `2` for a turn with `loop`. States of earlier versions still resume.
- `loop.clarify`: when a request can mean different things, or is broad and a matter of taste ("make it look better"), the model asks the user before it begins, and the turn ends with `outcome: 'blocked'`. On by default within `loop`.
- `loop.recheck`: after a change, a check that had failed runs again without another model request.
- With `loop`, the contract no longer narrows a task to the example that the user gave: it is written before anything is looked at, and the model now settles further cases with the same cause.
- With `loop`, a source that never comes to rest, such as a directory with a growing log, holds a turn up twice at most. Before, the turn ran until its limits.
- With `loop`, a turn that runs out of rounds or tool calls no longer throws. It ends with an answer that says what is done and what is open, and with `outcome: 'unfinished'`. Shortly before, the model is told to finish what it has begun.
- New input `takeMessages` for `stream`, `run`, and `streamContinuations`: the user can write while a turn runs, and the model sees the message with its next request. A new event `user-message` says so. With `loop`, the contract is updated first.
- The `usage` event has a new field `round`, so that a host can tell the requests of a turn apart.
- The SDK guide in the package is now `docs/index.html`.

**`@turnweave/coding`**

- New function `codingLoop` for the option `loop`: test, lint, type check, and build commands count as checks, and changed code must pass one before the user sees the answer. If the model forgets the check, the SDK runs it. If a check failed, the SDK runs it again after the next change, provided that nobody has to approve it.
- `edit_file` takes `edits`, several replacements in one file with one call and one approval. Until now each of them needed a round of its own, because the hash of the file changes with every call.
- The model now gets the first 12 characters of a file hash instead of 64, because models copied the long ones wrong and an edit was refused although nothing had changed. `expected_sha256` takes 12 to 64 characters. `data.sha256` is still the whole hash.
- `read_file` reads up to 500 lines when no `limit` is given, instead of 200, so that most source files need one call.
- `codingAgent` allows 400 tool calls per turn instead of 150. The number of rounds, which is what costs, stays at 50.
- New functions `isCheckCommand` and `detectCheckCommand`.

**`@turnweave/mcp`**

- No code changes. `@turnweave/coding` and `@turnweave/mcp` now need `@turnweave/gateway` 0.2.

## 0.1.3

- The guide, the examples and the prompt for agents now say that only one turn may run per conversation at a time.
- New SDK guide with one page per topic, a turn that you can play step by step, search, a dark theme, and a prompt for coding agents on every page.
- No code changes.

## 0.1.2

- First release on npm.
- `@turnweave/gateway` includes the SDK guide, the prompt template, and the chatbot example. `@turnweave/coding` includes its example.
- No code changes.

## 0.1.1

- The documentation, examples, and package READMEs are now in English.
- No code changes.

## 0.1.0

Initial release.

**`@turnweave/gateway`**

- Stateless chat loop with streaming, tool calls, configurable limits, and conversation compaction. No dependencies.
- Turns can pause for user approval or client-side tools, then resume from `state` in another process.
- `onCheckpoint` and `operationKey` support recovery after a crash. `conversationOf` restores the conversation of an interrupted turn.
- Works with any Chat Completions-compatible API.

**`@turnweave/coding`**

- Tools that read, search, and edit files and run commands, governed by modes and by allow and deny rules.
- Undo for file changes, including files that a shell command modified or deleted.
- Redaction of secrets in command output, and five built-in skills.
- Commands are not supported on Windows.

**`@turnweave/mcp`**

- Access to MCP servers over stdio. Each call starts a new process.
