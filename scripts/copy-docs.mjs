// Puts the guide and the examples into a package before it is packed, because its README refers to them. Git ignores the copies.
import { cpSync, rmSync } from 'node:fs'
import { basename, resolve } from 'node:path'

const CONTENT = {
  gateway: ['docs/sdk-guide.html', 'docs/agent-prompt.md', 'examples/chatbot'],
  coding: ['examples/coding'],
}

const root = resolve(import.meta.dirname, '..')
const target = process.cwd()
for (const directory of ['docs', 'examples']) rmSync(resolve(target, directory), { recursive: true, force: true })
for (const path of CONTENT[basename(target)]) cpSync(resolve(root, path), resolve(target, path), { recursive: true })
