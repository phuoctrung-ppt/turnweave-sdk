# @turnweave/mcp

Use `parseServers` on trusted JSON containing a `mcpServers` map of names to absolute executable paths (`command`) and optional string arrays (`args`). Call `requestServer(server, signal)` for discovery or supply a tool name and arguments. Each request opens a local stdio process in the user's home directory and closes it after the response.

`mcpTool(servers)` creates a Gateway write tool. Require explicit authorization before starting a server. External programs run with the host user's permissions. Outputs are untrusted. Discovery and tool output are capped at 30,000 characters.
