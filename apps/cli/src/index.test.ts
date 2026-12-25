import { afterEach, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cli-options-'))
  roots.push(root)
  return root
}
async function cli(args: string[], cwd: string): Promise<string> {
  return (await run(args, cwd)).stdout
}
/** Run the CLI without throwing on a nonzero exit. */
function run(args: string[], cwd: string): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise(resolve => execFile(process.execPath,
    ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./index.ts', import.meta.url)), ...args],
    { cwd, timeout: 15000, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: cwd } },
    (error, stdout, stderr) => resolve({ stdout, stderr, code: error ? (typeof error.code === 'number' ? error.code : 1) : 0 })))
}

it('config commands use the explicitly selected root at any command depth', async () => {
  const root = temporaryRoot()
  const configDir = join(root, 'chosen-config')
  expect((await cli(['config', 'path', '--config-dir', configDir], root)).trim()).toBe(join(configDir, 'config.json'))
  await cli(['--config-dir', configDir, 'config', 'init'], root)
  expect(JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).agent.contextWindow).toBe(1000000)
}, 30000)

it('trust-endpoint writes trust for the selected project and config root', async () => {
  const root = temporaryRoot()
  const project = join(root, 'selected-project')
  mkdirSync(project)
  const configDir = join(root, 'chosen-config')
  await cli(['trust-endpoint', 'https://example.com', '--project', project, '--config-dir', configDir], root)
  const trust = JSON.parse(readFileSync(join(configDir, 'trust.json'), 'utf8'))
  expect(trust).toEqual({ schemaVersion: 1, workspaces: { [realpathSync(project)]: { endpoints: ['https://example.com'] } } })
}, 20000)

it('nested index status reads the selected project', async () => {
  const root = temporaryRoot()
  const project = join(root, 'selected-project')
  mkdirSync(project)
  const output = await cli(['--config-dir', join(root, 'config'), 'index', 'status', '--project', project, '--json'], root)
  expect(JSON.parse(output).workspaceRoot).toBe(realpathSync(project))
}, 20000)

it('reports configuration errors as one line on stderr with exit 2', async () => {
  const root = temporaryRoot()
  const result = await run(['trust-endpoint', 'notaurl', '--config-dir', join(root, 'config')], root)
  expect(result.code).toBe(2)
  expect(result.stderr.split('\n')[0]).toBe('Endpoint must be an http or https URL: notaurl')
  expect(result.stderr).not.toContain('    at ')
}, 20000)

it('takes --image only with a prompt, with paths relative to the shell', async () => {
  const root = temporaryRoot()
  const project = join(root, 'project')
  mkdirSync(project)
  const alone = await run(['--image', 'a.png', '--config-dir', join(root, 'config')], root)
  expect(alone.code).toBe(2)
  expect(alone.stderr).toContain('--image works with --prompt')
  writeFileSync(join(root, 'a.png'), 'not an image')
  const result = await run(['--prompt', 'x', '--image', 'a.png', '--project', project, '--config-dir', join(root, 'config')], root)
  expect(result.code).toBe(1)
  expect(result.stdout).toContain(`${join(realpathSync(root), 'a.png')} is not a PNG, JPEG or WebP image`)
}, 30000)

it('keeps help and config path usable when the config file is broken', async () => {
  const root = temporaryRoot()
  const configDir = join(root, 'config')
  mkdirSync(configDir)
  writeFileSync(join(configDir, 'config.json'), '{ broken')
  const help = await run(['--config-dir', configDir, '--help'], root)
  expect(help.code).toBe(0)
  expect(help.stdout).toContain('Usage: keelson')
  const path = await run(['config', 'path', '--config-dir', configDir], root)
  expect(path).toMatchObject({ code: 0, stdout: `${join(configDir, 'config.json')}\n` })
  const status = await run(['--config-dir', configDir, 'index', 'status'], root)
  expect(status.code).toBe(2)
  expect(status.stderr).not.toContain('    at ')
}, 30000)

it('rejects an invalid search limit', async () => {
  const root = temporaryRoot()
  const result = await run(['--config-dir', join(root, 'config'), 'index', 'search', 'foo', '--limit', 'abc'], root)
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain('must be an integer from 1 to 20')
}, 20000)

it('prints the package version and stays usable with a broken config', async () => {
  const root = temporaryRoot()
  const configDir = join(root, 'config')
  mkdirSync(configDir)
  writeFileSync(join(configDir, 'config.json'), '{ broken')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  for (const flag of ['--version', '-V']) {
    const result = await run(['--config-dir', configDir, flag], root)
    expect(result).toMatchObject({ code: 0, stdout: `${pkg.version}\n` })
  }
}, 30000)
