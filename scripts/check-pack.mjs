import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const dir = mkdtempSync(join(tmpdir(), 'turnweave-consumer-'))
const npm = (args, cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, encoding: 'utf8' })
try {
  const [pack] = JSON.parse(npm(['pack', '--json', '--pack-destination', dir], resolve('packages/gateway')))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', private: true }))
  npm(['install', '--offline', '--no-fund', '--no-audit', '--ignore-scripts', './' + pack.filename], dir)
  // The README refers to them.
  for (const file of ['docs/sdk-guide.html', 'docs/agent-prompt.md', 'examples/chatbot/approval.ts'])
    assert.ok(readFileSync(join(dir, 'node_modules/@turnweave/gateway', file)).length)
  copyFileSync('examples/orders.mjs', join(dir, 'demo.mjs'))
  const output = execFileSync(process.execPath, ['demo.mjs'], { cwd: dir, encoding: 'utf8' }).trim()
  assert.equal(output, 'ORD001 · Processing')
  // Bundlers set this condition while an app is developed. It must not lead to the sources, which are not in the package.
  execFileSync(process.execPath, ['--conditions=development', 'demo.mjs'], { cwd: dir })
  writeFileSync(
    join(dir, 'consumer.ts'),
    `
    import { createGateway, type ProviderAdapter } from '@turnweave/gateway'
    declare const provider: ProviderAdapter
    const ai = createGateway({model:'demo', provider})
    for await (const event of ai.stream('hello', undefined)) {
      if (event.type === 'text-delta') event.text.toUpperCase()
    }
    const { messages, text } = await ai.run({ messages: [{ role: 'user', content: 'hello' }], context: undefined })
    await ai.run({ messages: [...messages, { role: 'user', content: text }], context: undefined })`,
  )
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { module: 'NodeNext', target: 'ES2022', strict: true, noEmit: true, types: [] } }),
  )
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', '.'], { cwd: dir, stdio: 'inherit' })

  // The coding tools on top. Their own dependencies may have to come from the registry.
  const [coding] = JSON.parse(npm(['pack', '--json', '--pack-destination', dir], resolve('packages/coding')))
  npm(['install', '--prefer-offline', '--no-fund', '--no-audit', '--ignore-scripts', './' + coding.filename], dir)
  writeFileSync(
    join(dir, 'coding.ts'),
    `
    import { createGateway, type ProviderAdapter } from '@turnweave/gateway'
    import { builtinSkills, codingAgent, codingTools, editingTools, loadSkills } from '@turnweave/coding'
    const provider: ProviderAdapter = { async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user') yield { type: 'tool-call-delta', id: 'a', name: 'search_code', argumentsDelta: '{"query":"NEEDLE"}' }
      else yield { type: 'text-delta', text: last.content }
      yield { type: 'end' }
    } }
    const ai = createGateway<{ root: string }>({ model: 'demo', provider, tools: codingTools({ workspaceRoot: ({ root }) => root }) })
    const edits = editingTools<undefined>({ workspaceRoot: 'workspace', approve: ({ diff }) => diff === '@@ -0,0 +1,1 @@\\n+new\\n\\\\ No newline at end of file' })
    const writer: ProviderAdapter = { async *stream({ messages }) {
      if (messages.at(-1)!.role === 'user') yield { type: 'tool-call-delta', id: 'a', name: 'write_file', argumentsDelta: '{"path":"b.py","content":"new"}' }
      yield { type: 'end' }
    } }
    await createGateway({ model: 'demo', provider: writer, tools: edits.tools, authorize: edits.authorize }).run({ messages: [{ role: 'user', content: '?' }], context: undefined })
    export const agent = createGateway<{ root: string }>({ model: 'demo', provider, ...codingAgent({ workspaceRoot: ({ root }) => root, approve: request => request.kind === 'change', permissions: { deny: ['run_command:git push *'] } }) })
    const { skills } = await loadSkills([builtinSkills])
    if (!skills.some(({ name }) => name === 'frontend-design')) throw new Error('The skills are missing in the package')
    export const answer = (await ai.run({ messages: [{ role: 'user', content: '?' }], context: { root: 'workspace' } })).text`,
  )
  mkdirSync(join(dir, 'workspace'))
  writeFileSync(join(dir, 'workspace', 'a.py'), 'x\nneedle')
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'NodeNext', target: 'ES2022', strict: true, types: [] } }))
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', '.'], { cwd: dir, stdio: 'inherit' })
  const found = execFileSync(process.execPath, ['--input-type=module', '-e', "import('./coding.js').then(m=>console.log(m.answer))"], {
    cwd: dir,
    encoding: 'utf8',
  }).trim()
  assert.equal(found, 'a.py:2:needle')
  assert.equal(readFileSync(join(dir, 'workspace', 'b.py'), 'utf8'), 'new')
  const [mcp] = JSON.parse(npm(['pack', '--json', '--pack-destination', dir], resolve('packages/mcp')))
  npm(['install', '--prefer-offline', '--no-fund', '--no-audit', '--ignore-scripts', './' + mcp.filename], dir)
  const effect = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', "import {mcpTool} from '@turnweave/mcp';console.log(mcpTool(new Map()).effect)"],
    { cwd: dir, encoding: 'utf8' },
  ).trim()
  assert.equal(effect, 'write')
  console.log(mcp.filename, 'Clean install + MCP import OK')
  console.log(coding.filename, coding.size, 'bytes. Clean install + TS + search + edit OK:', found)
  console.log(pack.filename, pack.size, 'bytes. Clean install + TS + tool + stream OK:', output)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
