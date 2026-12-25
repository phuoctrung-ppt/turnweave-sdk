import { it, expect } from 'vitest'
import { readFileSync,readdirSync } from 'node:fs'
import { resolve,relative,join } from 'node:path'

function sources(root:string) {
  return readdirSync(root, {recursive:true,encoding:'utf8'})
    .filter(p => /\.tsx?$/.test(p) && !p.includes('.test.'))
    .map(p => join(root,p))
}

it('gateway sources use only internal relative imports',()=>{
  const root=resolve('packages/gateway/src')
  for (const path of sources(root)) {
    const text=readFileSync(path,'utf8')
    for(const [,specifier] of text.matchAll(/(?:from\s+|import\s*\(?\s*)['"]([^'"]+)['"]/g)) {
      expect(specifier,path).toMatch(/^\./)
      expect(relative(root,resolve(path,'..',specifier)),path).not.toMatch(/^\.\./)
    }
  }
})

it('production CLI imports the two package roots only',()=>{
  for (const path of sources('apps/cli/src')) {
    expect(readFileSync(path,'utf8'),path).not.toMatch(/@keelson\/sdk|@turnweave\/(coding|gateway)\/|\.\.\/packages\//)
  }
})
