// A stdio server with two tools, for server.test.ts.
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'tools/call' && params.name === 'hang') return
    const results = {
      initialize: () => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }),
      'tools/list': () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }),
      'tools/call': () =>
        params.name === 'fail'
          ? { content: [{ type: 'text', text: 'no such order' }], isError: true }
          : { content: [{ type: 'text', text: 'x'.repeat(params.arguments.length ?? 0) + params.arguments.value }] },
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: results[method]() }))
  })
