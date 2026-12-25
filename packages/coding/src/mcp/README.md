# MCP connections (T17)

`McpConnectionManager` owns connections for one session. The host supplies its
session `AbortSignal`, workspace, trust policy and optional status observer.
Aborting the signal starts cleanup; `await manager.close()` waits for cleanup.
Create a new manager for a new session. Stdio cleanup waits for the direct
SDK-owned server process to exit; servers remain responsible for their own
descendant/helper processes (the SDK does not create an isolated process group).

```ts
const manager = new McpConnectionManager({
  sessionId,
  workspace,
  signal,
  isTrusted: (server, context) => trustPolicy.allowsMcp(server, context),
  onEvent: event => updateMcpStatus(event),
})

try {
  const client = await manager.connect({
    id: 'docs',
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    tokenEnv: 'DOCS_MCP_TOKEN',
    timeoutMs: 10_000,
  })
  const capabilities = manager.status('docs')?.capabilities
  // T18 consumes this SDK client through the policy-controlled bridge.
} finally {
  await manager.close()
}
```

- `stdio` accepts `command`, `args`, optional `cwd` (relative to the workspace)
  and `envRefs`, mapping child environment names to host environment variable
  names. For example `{ ACCESS_TOKEN: 'DOCS_MCP_TOKEN' }`. It uses the SDK's
  minimal inherited environment and never inherits all provider credentials.
- `http` uses Streamable HTTP with optional bearer auth via `tokenEnv`.
  Missing/invalid credentials fail before network I/O. Interactive OAuth is not
  implemented. Redirects and automatic auth retries are disabled.
- Trust defaults to deny for **both** transports. The callback must be owned by
  the host; project/server configuration cannot grant its own trust. Bind an
  approval to the supplied workspace and exact server configuration, including
  executable, arguments, working directory, endpoint and env references. The
  manager snapshots this configuration before trust evaluation and I/O.
- `timeoutMs` defaults to 10 seconds and bounds trust evaluation, startup and
  handshake. Finite HTTP requests, including session termination, are also bounded. A
  standalone SSE stream has a header deadline; its body stays open until the
  server closes it or the session is cancelled.
- `reconnect(id)` closes the previous connection, checks trust again, resolves
  current credentials and negotiates a new connection. No tool call is replayed.
  Disconnects never abort the parent session or another manager's connections.
- Status events contain only host-authored messages and validated server IDs.
  Raw server stderr and SDK errors are not logged. Render these events through
  the existing TUI instead of writing directly to stdout/stderr. Capability
  metadata is untrusted data, not an instruction or a permission grant.
- The returned SDK client is for the internal bridge. T18 must enforce policy,
  handle request errors safely and provide `/mcp`/config wiring; T17 does not
  expose arbitrary SDK calls directly as agent tools. Client capabilities are
  empty: no server-initiated sampling or elicitation is enabled.
