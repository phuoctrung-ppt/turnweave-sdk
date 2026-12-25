import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { png } from '../images/images.test-support.js'
import { ImageStore } from '../images/store.js'
import { PolicyEngine } from '../policy/engine.js'
import { dispatchWithPermit } from '../test-utils/tools.test-support.js'
import { fileTools } from './file-tools.js'
import { ToolRegistry, type ToolContext } from './registry.js'

// The workspace must lie outside the temp directory, or every path in it would be allowed as a temp file.
let base: string, root: string, outside: string, temp: string
beforeEach(() => {
  base = mkdtempSync(join(process.cwd(), '.view-image-'))
  root = join(base, 'ws'); outside = join(base, 'out'); temp = mkdtempSync(join(tmpdir(), 'view-image-'))
  for (const dir of [join(root, 'shots'), outside]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(root, 'shots/a.png'), png(1440, 900))
  writeFileSync(join(outside, 'secret.png'), png(5, 5))
})
afterEach(() => { for (const dir of [base, temp]) rmSync(dir, { recursive: true, force: true }) })

function run(name: string, args: Record<string, unknown>, vision = true) {
  const registry = new ToolRegistry()
  for (const tool of fileTools) registry.register(tool)
  const context: ToolContext = { sessionId: 's', agentId: 'main', policy: new PolicyEngine({ mode: 'plan', workspaceRoot: root }), signal: new AbortController().signal,
    ...(vision && { imageStore: new ImageStore(join(temp, 'store')) }) }
  return dispatchWithPermit(registry, { id: 'c', name, arguments: args }, context)
}

describe('view_image', () => {
  it('opens images in the workspace and the temp directory, also in plan mode', async () => {
    writeFileSync(join(temp, 'b.png'), png(390, 844))
    expect(await run('view_image', { paths: ['shots/a.png', join(temp, 'b.png')] })).toMatchObject({ ok: true,
      output: `Image 1: shots/a.png (1440×900 PNG)\nImage 2: ${join(temp, 'b.png')} (390×844 PNG)`,
      images: [{ name: 'shots/a.png', width: 1440 }, { name: join(temp, 'b.png'), width: 390 }] })
  })

  it.each([[[]], [['a', 'b', 'c', 'd', 'e']]])('takes one to four paths (%j)', async paths => {
    expect(await run('view_image', { paths })).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  })

  it('shows the images that open and says which did not', async () => {
    writeFileSync(join(root, 'page.png'), '<html>')
    const result = await run('view_image', { paths: ['shots/a.png', 'page.png'] })
    expect(result).toMatchObject({ ok: true, images: [{ name: 'shots/a.png' }] })
    expect(result.ok && result.output).toContain('page.png is not a PNG, JPEG or WebP image')
    expect(await run('view_image', { paths: ['page.png', 'none.png'] })).toMatchObject({ ok: false, error: { code: 'execution_failed' } })
  })

  it('refuses paths outside, also through links in the workspace or the temp directory', async () => {
    symlinkSync(join(outside, 'secret.png'), join(root, 'link.png'))
    symlinkSync(join(outside, 'secret.png'), join(temp, 'link.png'))
    symlinkSync(outside, join(temp, 'dir'))
    for (const path of [join(outside, 'secret.png'), '../out/secret.png', 'link.png', join(temp, 'link.png'), join(temp, 'dir/secret.png'), join(homedir(), 'x.png')]) {
      expect(await run('view_image', { paths: [path] }), path).toMatchObject({ ok: false, error: { code: 'denied' } })
    }
  })

  it('does not widen read_file to the temp directory', async () => {
    writeFileSync(join(temp, 'x.txt'), 'x')
    expect(await run('read_file', { path: join(temp, 'x.txt') })).toMatchObject({ ok: false, error: { code: 'denied' } })
  })
})

describe('read_file on an image', () => {
  it('shows the image whatever the file is called', async () => {
    writeFileSync(join(root, 'noext'), png(10, 20))
    expect(await run('read_file', { path: 'noext' })).toMatchObject({ ok: true, output: 'Image 1: noext (10×20 PNG)', images: [{ name: 'noext' }] })
  })

  it('says so when the model cannot view images', async () => {
    for (const [name, args] of [['read_file', { path: 'shots/a.png' }], ['view_image', { paths: ['shots/a.png'] }]] as const) {
      const result = await run(name, args, false)
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining("can't view images") } })
    }
  })
})
