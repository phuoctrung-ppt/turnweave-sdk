# @turnweave/mcp

Gives a model access to MCP servers over stdio. Current version: **0.3.2**.

```sh
npm install @turnweave/gateway @turnweave/mcp
```

```ts
import { listTools, mcpTool, parseServers, requestServer } from '@turnweave/mcp'

const servers = parseServers('{ "mcpServers": { "docs": { "command": "/usr/bin/node", "args": ["/opt/docs/server.mjs"] } } }')
const ai = createGateway({ model, provider, tools: [mcpTool(servers)], authorize })

await listTools(servers.get('docs')!, signal) // [{ name, description, inputSchema }], for your application
await requestServer(servers.get('docs')!, signal) // the same as text for a model, truncated
await requestServer(servers.get('docs')!, signal, 'search', { q: 'x' }) // call a tool
```

- **`command` must be an absolute path.** Only load configuration from sources you trust.
- **`mcpTool` is a `write` tool**, so `authorize` decides on every call. The server runs with the permissions of the operating system user.
- By default, **each call starts a new process** in the home directory, with a 30-second time limit. This also applies to `mcpTool(servers)` unless you supply a session resolver.
- Treat the output as untrusted data. It is truncated at 30,000 characters, with a note that says so.

## Stateful stdio servers (opt-in)

For a server that keeps state between calls, open a session and pass it to the tool for the context that owns it:

```ts
import { mcpTool, openMcpSession } from '@turnweave/mcp'

// One session for this trusted user/conversation, not a global session for all users.
const session = await openMcpSession(servers.get('docs')!, signal)
try {
  const ai = createGateway({
    model,
    provider,
    tools: [
      mcpTool(servers, (name, context) => {
        if (context.userId !== userId) throw Error('Wrong session owner')
        return name === 'docs' ? session : undefined
      }),
    ],
    authorize, // still required for every MCP call, including tool listing and resume
  })
  // Reuse `ai` and `session` for later turns of this conversation.
  // Save suspended state through your gateway workflow before continuing.
  await ai.run({ messages, context: { userId }, signal })
} finally {
  // The conversation is over, or the host is shutting down.
  await session.close()
}
```

`session.request(signal, tool?, args?)` lists or calls tools through the same process. Close the session when its owning conversation ends, not between turns if the server must retain state. The host owns session storage, isolation, and cleanup; a process restart does not restore server state. Direct calls to `session.request` bypass gateway authorization, so the host must authorize them itself. Returning `undefined` from the resolver uses the original one-process-per-call behavior. Do not reuse a session across users or concurrent turns. Each request has a 30-second limit. A JSON-RPC error from a still-connected server (such as an unknown tool) is thrown without closing the session; a timeout, cancellation, or lost connection closes it, and the host must explicitly open a new one. No automatic replay occurs: reconcile an uncertain write using the gateway's `operationKey` and checkpoint before retrying. This connection is stdio-only; it is not a sandbox and the server runs with the host's OS permissions.
