# @turnweave/mcp

Gives a model access to MCP servers over stdio. Current version: **0.1.3**.

```sh
npm install @turnweave/gateway @turnweave/mcp
```

```ts
import { mcpTool, parseServers, requestServer } from '@turnweave/mcp'

const servers = parseServers('{ "mcpServers": { "docs": { "command": "/usr/bin/node", "args": ["/opt/docs/server.mjs"] } } }')
const ai = createGateway({ model, provider, tools: [mcpTool(servers)], authorize })

await requestServer(servers.get('docs')!, signal) // list the tools
await requestServer(servers.get('docs')!, signal, 'search', { q: 'x' }) // call a tool
```

- **`command` must be an absolute path.** Only load configuration from sources you trust.
- **`mcpTool` is a `write` tool**, so `authorize` decides on every call. The server runs with the permissions of the operating system user.
- **Each call starts a new process** in the home directory, with a 30-second time limit. Servers that need to keep state between calls are not supported.
- Treat the output as untrusted data. It is truncated at 30,000 characters, with a note that says so.
