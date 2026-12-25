import { writeFileSync, appendFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

const [marker, mode = 'normal'] = process.argv.slice(2)
writeFileSync(marker, JSON.stringify({ pid: process.pid, token: process.env.MCP_TEST_TOKEN, leaked: process.env.PROVIDER_API_KEY }))
if (process.env.MCP_TEST_TOKEN) process.stderr.write(process.env.MCP_TEST_TOKEN)
if (mode === 'stubborn') {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
}
if (mode === 'hang') {
  process.stdin.resume()
} else {
  const server = new Server({ name: 'fixture', version: '1.0' }, { capabilities: { tools: {}, resources: {} } })
  server.setRequestHandler('tools/list', () => ({ tools: [{ name: 'record', inputSchema: { type: 'object' } }] }))
  server.setRequestHandler('tools/call', () => {
    appendFileSync(`${marker}.calls`, 'called\n')
    return { content: [{ type: 'text', text: 'recorded' }] }
  })
  await server.connect(new StdioServerTransport())
}
