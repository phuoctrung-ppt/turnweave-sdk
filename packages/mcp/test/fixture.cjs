// A stdio server for server.test.ts.
let calls = 0
if (process.argv[2]) require('node:fs').writeFileSync(process.argv[2], String(process.pid))
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'tools/call' && params.name === 'hang') return
    if (method === 'tools/call' && params.name === 'disconnect') {
      process.exit(0)
    }
    if (method === 'tools/call' && params.name === 'unknown-tool') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool' } }))
      return
    }
    if (method === 'tools/call' && params.name === 'protocol-error') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'fixture failure' } }))
      return
    }
    const results = {
      initialize: () => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }),
      'tools/list': () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }),
      'tools/call': () =>
        params.name === 'fail'
          ? { content: [{ type: 'text', text: 'no such order' }], isError: true }
          : {
              content: [
                {
                  type: 'text',
                  text: params.name === 'counter' ? String(++calls) : 'x'.repeat(params.arguments.length ?? 0) + params.arguments.value,
                },
              ],
            },
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: results[method]() }))
  })
