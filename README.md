# Turnweave

> Stateless TypeScript SDK for building chatbots and coding agents. It handles the agent loop, tool calls, streaming, approvals, and crash recovery, while your app keeps the data. Works with any Chat Completions-compatible API.

You declare a model and a set of tools. Turnweave runs the rest of the chat turn and stores nothing: identity, data, and permissions stay in your application.

- **Agent loop and streaming.** Calls the model, runs tools, and streams the answer as it is generated.
- **Human approval.** Pauses before a sensitive tool runs, then resumes in any process once the user decides.
- **Crash recovery.** Checkpoints the turn around every tool that writes data, so you know what completed if the server stops midway.
- **Coding tools.** Read, search, and edit code, run commands under allow and deny rules, and undo changes.

## Packages

| Package                                            | Purpose                                                     |
| -------------------------------------------------- | ----------------------------------------------------------- |
| [`@turnweave/gateway`](packages/gateway/README.md) | Chat loop, streaming, tools, and approvals. No dependencies |
| [`@turnweave/coding`](packages/coding/README.md)   | Tools and policies for agents that work on a codebase       |
| [`@turnweave/mcp`](packages/mcp/README.md)         | Access to MCP servers over stdio                            |

## Getting started

Turnweave requires Node.js 22 or later.

```sh
npm install @turnweave/gateway
```

The unscoped `turnweave` package on npm is an unrelated project, so always include `@turnweave/`.

```ts
import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'

const ai = createGateway({
  model: process.env.MODEL!,
  provider: new ChatCompletionsAdapter({ endpoint: process.env.CHAT_COMPLETIONS_URL! }),
  instructions: 'You are a sales assistant.',
})

for await (const event of ai.stream('Hello', undefined)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
}
```

To try it without an API key, clone this repository and run the offline example, which prints `ORD001 · Processing`:

```sh
npm ci
npm run build
node examples/orders.mjs
```

## Documentation

| Topic                                    | Read                                    |
| ---------------------------------------- | --------------------------------------- |
| Using the SDK in your application        | [SDK guide](docs/index.html)            |
| Having a coding agent do the integration | [Prompt template](docs/agent-prompt.md) |
| A working chatbot                        | [examples/chatbot](examples/chatbot)    |
| Release history                          | [Changelog](CHANGELOG.md)               |

## Development

| Command             | Purpose                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`     | Runs every check: formatting, linting, build, types, tests, and a clean install of the packages. CI runs the same command |
| `npm run format`    | Formats the code with Prettier                                                                                            |
| `npm run lint`      | Runs ESLint                                                                                                               |
| `npm test`          | Runs the tests only                                                                                                       |
| `npm run docs`      | Rebuilds the SDK guide from `docs/guide` and the examples                                                                 |
| `npm run pack`      | Builds the packages into `artifacts/`                                                                                     |
| `npm run test:live` | Tests against a real model                                                                                                |

`test:live` consumes model tokens, so it is not part of `check`. Set `LIVE_KEY` if your endpoint requires a key. A failed `called the tool` assertion usually means that the model is too small to call tools reliably.

```sh
LIVE_URL=http://localhost:11434/v1/chat/completions LIVE_MODEL=qwen2.5:1.5b npm run test:live
```

## Contributing

1. Create a branch from `main` for each change.
2. Import local files by their real extension: `./gateway.ts`, not `./gateway.js`.
3. Add tests for any behavior you change. `@turnweave/gateway` must remain free of dependencies.
4. Run `npm run check` before opening a pull request.

Never commit API keys or `.env` files.

### Contributors

- [phuoctrung-ppt](https://github.com/phuoctrung-ppt), author

## License

[MIT](LICENSE)
