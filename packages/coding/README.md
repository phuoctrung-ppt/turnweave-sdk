# @turnweave/coding

Turns [`@turnweave/gateway`](https://www.npmjs.com/package/@turnweave/gateway) into an agent that works on a codebase. It reads, searches, and edits files and runs commands, with your approval.

```sh
npm install @turnweave/gateway @turnweave/coding
```

## Ready-made agent

```ts
import { createGateway } from '@turnweave/gateway'
import { codingAgent } from '@turnweave/coding'

const ai = createGateway({
  model,
  provider,
  ...codingAgent({
    workspaceRoot: '/repo',
    approve: async (request, context, signal) =>
      request.kind === 'change'
        ? askUser(request.change.path, request.change.diff, signal)
        : askUser(request.command.command, request.command.danger, signal),
    permissions: { allow: ['run_command:npm test'], deny: ['run_command:git push *', '*:secrets/**'] },
    instructions: 'You are the assistant of the Payments team.',
  }),
})
```

`codingAgent` returns `tools`, `authorize`, `instructions`, and `limits` (50 rounds, 150 tool calls, and 610 seconds per tool). To replace any of them, set it after `...codingAgent(...)`.

| Option                                                 | Default                                     | Description                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `workspaceRoot`                                        | Required                                    | A directory, or a function `(context) => directory`                                                             |
| `approve`                                              | None                                        | Asks the user. Returns `true`, `false`, or `{ deny: reason for the model }`                                     |
| `mode`                                                 | `ask` with `approve`, otherwise `read-only` | See the table below. Also accepts a function `(context) => mode`                                                |
| `permissions`                                          | `{}`                                        | `allow` and `deny` rules. Also accepts a function of `context`                                                  |
| `instructions`                                         | None                                        | Added to the built-in prompt                                                                                    |
| `projectInstructions`                                  | `true`                                      | Adds `AGENTS.md` (or else `CLAUDE.md`) from the workspace root to the prompt. Reread on every turn, up to 32 KB |
| `tools`, `authorize`                                   | None                                        | Your own tools. A `write` tool needs `authorize` or an `allow` rule                                             |
| `env`, `secrets`, `allowSecretFiles`, `maxOutputBytes` |                                             | Same as for the individual tools below                                                                          |

| `mode`      | File changes and commands                             |
| ----------- | ----------------------------------------------------- |
| `ask`       | Calls `approve`, unless an `allow` rule matches       |
| `auto`      | Runs without asking. Dangerous commands are blocked   |
| `read-only` | Rejects everything                                    |
| `plan`      | Rejects everything, and the model answers with a plan |

### Rules

A rule has the form `tool` or `tool:pattern`. `*` stands for every tool in this package.

- `run_command:npm test` matches that exact command. `run_command:git log *` also matches any arguments.
- `edit_file:src/**` is compared with the path relative to the workspace root, after resolving symlinks.
- **`deny` is evaluated first, in every `mode`, including for tools that read.** Commands nested in `&&`, `sh -c`, or `$(...)` are checked too. A command that cannot be parsed is rejected.
- **`allow` never skips the prompt for a dangerous command**, and does not apply to commands that contain `&&`, `|`, `>`, or `$`.
- An unknown tool name makes `codingAgent` throw a `ConfigError`, so that a typo cannot expose what you meant to block.
- A path-based `deny` rule does not filter the results of `search_code` and `glob_files` when they search from a parent directory, and shell commands can still read the file. To hide a file completely, keep it outside the workspace.

### Skills

A skill is a directory with a `SKILL.md` file: a header with `name` and `description`, followed by instructions for one kind of task. The prompt contains only the name and description. The model calls `load_skill` to load the instructions when a task needs them.

```ts
import { builtinSkills, codingAgent } from '@turnweave/coding'

...codingAgent({
  workspaceRoot,
  skills: [
    { source: 'global', path: '/home/me/.config/my-app/skills' },
    { source: 'project', path: `${workspaceRoot}/.agents/skills` },
    builtinSkills,
  ],
})
```

- If you omit `skills`, only `builtinSkills` are available: `code-review`, `frontend-design`, `problem-solving`, `repository-discovery`, and `skill-creator`. Pass `[]` to disable skills, which also removes the `load_skill` tool.
- **If two skills share a name, the directory listed first wins.** List the sources you trust most first, because skills in an unfamiliar repository may contain unwanted instructions.
- Skills do not grant permissions: `mode`, rules, and `approve` still apply. The rule `load_skill:name` blocks a skill.
- `disable-model-invocation: true` in the header means that only the user can invoke the skill.
- `loadSkills(directories)` returns `{ skills, problems }` for display. `skillPrompt(skill, task?)` returns the message to send when the user invokes a skill.
- `skillUsage(skills, messages)` returns the number of bytes used by each source. Divide by `bytesPerToken` from `ai.contextUsage()` to get tokens.

`frontend-design` and `skill-creator` are licensed under Apache 2.0, and their directories include the license. `skill-creator` has been modified from the original. The sources of `problem-solving` are listed in its `references/attribution.md`.

### Prompt helpers

- `initPrompt(focus?)` returns a request to write `AGENTS.md`, for a command such as `/init`. `loadProjectInstructions(root)` tells you which file is in use.
- `reviewPrompt({ diff, leftOut?, focus? })` returns a request to review a change, for a command such as `/review`. Run it in `read-only` mode. You supply the diff, which is sent to the model, so leave out files for which `isSecretFile(path)` returns `true`. This is the same list that the tools hide.

`AGENTS.md` comes from the repository, so an unfamiliar repository may contain unwanted instructions. The prompt states that the file grants no permissions, but do not use `auto` in a repository that you do not trust.

### Verified changes

By default, the first answer of the model is the answer. With `codingLoop`, the model plans the task, and its answer is checked against what the tools really did before the user sees it:

```ts
import { codingAgent, codingLoop } from '@turnweave/coding'

const ai = createGateway({
  model,
  provider,
  ...codingAgent({ workspaceRoot: '/repo', approve, mode, permissions }),
  loop: codingLoop({ workspaceRoot: '/repo', mode, permissions }),
})
```

- **Changed code must pass a check.** Tests, linters, type checks, and builds count, such as `npm test`, `npx tsc --noEmit`, `pytest`, or `cargo test`. A command with a pipe, `;`, or `||` does not count, because it can hide a failure.
- **If the model forgets the check, the SDK runs it.** It goes through `authorize`, so your `mode`, rules, and `approve` still apply. After another change, earlier checks no longer count.
- **A failed check runs again after the next change**, so that the model gets the new result without asking for it. This happens only if `mode` or `permissions` allow the command without a prompt, the check took at most 30 seconds, and it does not rewrite files (`--fix`, `-u`).
- Changes to documentation only (`.md`, `.txt`, and so on) need no check. Neither does a project in which no check command is found.
- A command counts as a change only if the content of a file changed. Files excluded by `.gitignore` and build output are ignored. In a workspace with more than 20,000 files, every command that is not a check counts as a change.

| Option                                           | Default                | Description                                                                                                                                                       |
| ------------------------------------------------ | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceRoot`                                  | Required               | The same directory as for `codingAgent`, or a synchronous function `(context) => directory`                                                                       |
| `check`                                          | `detectCheckCommand()` | The command that checks the project. `false` turns the duty off, which you need if the agent has no `run_command`. Also accepts a function `(context) => command` |
| `review`                                         | `false`                | Adds a second look at changed code, which costs another model request                                                                                             |
| `recheck`                                        | `true`                 | Runs a failed check again after a change, as described above                                                                                                      |
| `mode`, `permissions`, `tools`, `extensionNames` | As for `codingAgent`   | Pass the same values. They decide whether a failed check may run again without a prompt                                                                           |

`detectCheckCommand(root)` finds the `typecheck` and `test` scripts of `package.json`, or else `cargo test` or `go test ./...`. `isCheckCommand(command, cwd)` tells whether a command counts as a check. Events, outcomes, and costs are described under "Verified answers" in the SDK guide.

## Using individual tools

`codingTools` only reads. `editingTools` changes files and `commandTools` runs commands, and both ask for approval each time.

```ts
import { codingTools } from '@turnweave/coding'

const ai = createGateway({
  model,
  provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...yourTools],
  limits: { maxRounds: 30, maxToolCalls: 100 }, // the default of 5 rounds is too low for reading code
})
```

| Tool          | Purpose                                                                                               | `data` in the `tool-result` event         |
| ------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `read_file`   | Reads part of a text file, with line numbers and its SHA-256 (the model sees the first 12 characters) | `path`, `start`, `end`, `total`, `sha256` |
| `list_dir`    | Lists a directory                                                                                     | `path`, `entries`                         |
| `search_code` | Searches file contents for a literal string                                                           | `query`, `matches`, `files`               |
| `glob_files`  | Finds files by name                                                                                   | `pattern`, `files`                        |

| Option             | Default  | Description                                                                               |
| ------------------ | -------- | ----------------------------------------------------------------------------------------- |
| `workspaceRoot`    | Required | A directory, or a function `(context) => directory` if each user has their own repository |
| `allowSecretFiles` | `false`  | Allows access to files that usually contain secrets                                       |
| `maxOutputBytes`   | 30000    | Maximum output size. Keep it below `limits.maxToolOutputBytes` of the gateway             |

## Editing files

```ts
import { codingTools, editingTools } from '@turnweave/coding'

const edits = editingTools({
  workspaceRoot: '/repo',
  approve: async ({ path, created, diff, added, removed }, context, signal) => askUser(path, diff, signal),
})
const ai = createGateway({
  model,
  provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...edits.tools],
  authorize: edits.authorize, // required for tools that write
})
```

| Tool         | Purpose                                           |
| ------------ | ------------------------------------------------- |
| `edit_file`  | Replaces one or more passages in an existing file |
| `write_file` | Creates a file or replaces its entire content     |

Both return `path`, `created`, `added`, `removed`, and `sha256` in `data`.

- **Only `true` permits a change.** Any other answer is a rejection, and the model is told not to look for another way. `{ deny: reason }` tells the model why.
- **What you approve is what gets written.** Every edit must include the SHA-256 of the file as it was read. If the file has changed since, even while waiting for approval, nothing is written.
- **`diff` contains text from the model and from the file.** Escape it before displaying it on a web page or in a terminal.
- Time spent waiting for approval counts toward `limits.deadlineMs`.
- `edits.authorize` allows `read` tools and rejects other `write` tools. If you have your own tools that write, provide your own `authorize` and call this one from it.
- There are no tools to delete or rename files.

## Running commands

```ts
const commands = commandTools({
  workspaceRoot: '/repo',
  approve: async ({ command, cwd, timeoutMs }, context, signal) => askUser(command, signal),
})
const ai = createGateway({
  model,
  provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...edits.tools, ...commands.tools],
  authorize: (call, tool, context, signal) => (call.name === 'run_command' ? commands : edits).authorize(call, tool, context, signal),
  limits: { toolTimeoutMs: 610_000 }, // the default of 30 seconds would interrupt long commands
})
```

**This is not a sandbox.** A program started by a command has all the permissions of the current process. It can read `.env`, write outside `workspaceRoot`, and access the network. Do not offer this tool to users you do not trust, and never let `approve` always return `true` on a server.

### Restricted commands

| Category        | Examples                                                                                                                | Handling                                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Secrets         | `cat .env`, `printenv`, `cat ~/.ssh/id_rsa`                                                                             | Always rejected without calling `approve`. The model is told to use mocks. Override with `allowSecretFiles` |
| Root privileges | `sudo`, `su`, `chmod u+s`, `docker run --privileged`                                                                    | Always rejected. On Linux with `setpriv`, the kernel also blocks them, even when a script calls `sudo`      |
| Dangerous       | `rm -rf src`, `git reset --hard`, `git push`, `psql`, `DROP TABLE`, `curl … \| sh`, `ssh`, writes outside the workspace | Calls `approve` with the reason in `danger`. Do not approve these automatically                             |

`approve` can return `{ deny: reason }` to tell the model why. Values from `.env` files, private keys, and `.npmrc` files anywhere in the workspace (except `node_modules`), as well as the values you pass in `secrets`, appear as `[secret]` in the output.

The filter inspects the text of the command. It catches mistakes, but not commands that hide what they do, for example inside a script. For stronger guarantees, run commands in a container that holds no real credentials.

- `data` contains `command`, `exitCode`, and `timedOut`. A non-zero exit code results in `ok: false`.
- When a command ends, times out, or is canceled, all processes it started are stopped, except those that left the process group with `setsid`.
- Environment variables whose names suggest a credential (`*_KEY`, `*TOKEN*`, `*SECRET*`, `SSH_AUTH_SOCK`, and so on) and URLs with a password are removed. Pass the ones you need through `env`.
- The model chooses the timeout: 120 seconds by default, 600 at most. Long output keeps its beginning and end.
- Requires `/bin/sh`, so commands are not supported on Windows.

## Access restrictions

These restrictions apply to the tools that read, search, and edit files. They do not apply to commands.

- **No access outside `workspaceRoot`**, whether through `../`, absolute paths, or symlinks.
- **Secret files are blocked** by name: `.env` and `.env.*` (except templates such as `.env.example`), private keys (`*.pem`, `*.key`, `id_rsa`, and so on), `.npmrc`, `.netrc`, `.git`, `.ssh`, `.aws`, and `.kube`. Secrets hard-coded in source files are not detected.
- **Everything the tools read is sent to the model provider.** Only open repositories that you are allowed to share.
- `search_code` and `glob_files` skip `node_modules` and anything excluded by `.gitignore`. `read_file` can still read those files if it knows the path.
- This is not a sandbox. If someone else can change symlinks in the workspace while a tool runs, isolate it at the operating system level.

Runnable example: `examples/coding/ask.mjs`, included in this package.

## Reading several files at once

`parallelReads: true` adds the `read_files` tool, which reads 2 to 4 files at once. Each file follows the same rules as `read_file` and gets a quarter of `maxOutputBytes`. For longer files, the result states the last line that was read.

If you validate rules before registering these tools, list their names in `extensionNames`.

## Undo

```ts
const history = await Checkpoints.open(workspaceRoot, historyFile) // or new Checkpoints() to keep it in memory only
const ai = createGateway({ model, provider, ...observeCoding(coding, workspaceRoot, mayRead(permissions, workspaceRoot)) })

const { wrote, ran } = history.start(question) // add to the context of the turn, with started and finished
history.preview(id) // the files that would change
await history.undo(id, shellPaths)
```

- **`observeCoding(profile, root, allowedPath, consent?)`** reports each tool call and changed file to the context, as defined by `CodingObserver`. `consent` can only restrict permissions, not extend them.
- **Files changed by shell commands** may include edits made by the user. `preview` marks them as `shell`, and `undo` stops before writing if any of them is missing from its second argument.
- **Files deleted by shell commands** are restored with their directories and permissions. `preview` marks them with `deleted: true`.
- **Shell snapshots are limited.** They require a Git repository, skip ignored files and links, and cover up to 2,000 files, 1 MiB per file, and 32 MiB in total. Uncommitted files take priority. Files created by a command are not removed by undo.
- **`historyFile`** contains previous file contents. Keep it outside the workspace, readable only by the user. Several processes can share it. Call `await history.refresh()` before showing the list. `undo` refuses to run if the history has changed since then.
- **If the history cannot be saved after a file was written**, the tool reports an error, but the file has already changed.
