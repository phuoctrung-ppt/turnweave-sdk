import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const dir = mkdtempSync(join(tmpdir(), 'turnweave-consumer-'))
const npm = (args, cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {cwd, encoding:'utf8'})
try {
  const [pack] = JSON.parse(npm(['pack','--json','--pack-destination',dir], resolve('packages/gateway')))
  writeFileSync(join(dir,'package.json'), JSON.stringify({type:'module',private:true}))
  npm(['install','--offline','--no-fund','--no-audit','--ignore-scripts','./'+pack.filename],dir)
  copyFileSync('examples/orders.mjs',join(dir,'demo.mjs'))
  const output = execFileSync(process.execPath,['demo.mjs'],{cwd:dir,encoding:'utf8'}).trim()
  assert.equal(output,'DH001 · Đang xử lý')
  writeFileSync(join(dir,'consumer.ts'), `
    import { createGateway, type ProviderAdapter } from '@turnweave/gateway'
    declare const provider: ProviderAdapter
    const ai = createGateway({model:'demo', provider})
    for await (const event of ai.stream('hello', undefined)) {
      if (event.type === 'text-delta') event.text.toUpperCase()
    }
    const { messages, text } = await ai.run({ messages: [{ role: 'user', content: 'hello' }], context: undefined })
    await ai.run({ messages: [...messages, { role: 'user', content: text }], context: undefined })`)
  writeFileSync(join(dir,'tsconfig.json'), JSON.stringify({compilerOptions:{module:'NodeNext',target:'ES2022',strict:true,noEmit:true,types:[]}}))
  execFileSync(process.execPath,[resolve('node_modules/typescript/bin/tsc'),'-p','.'],{cwd:dir,stdio:'inherit'})
  console.log(pack.filename, pack.size, 'bytes. Clean install + TS + tool + stream OK:',output)
} finally {
  rmSync(dir,{recursive:true,force:true})
}
