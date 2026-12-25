import { afterEach, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyCliOverrides, settings, userConfigDir } from './settings.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'json-settings-')); roots.push(root)
  const config = join(root, 'config'); await mkdir(config)
  await writeFile(join(config, 'config.json'), JSON.stringify({ schemaVersion: 1, ollama: { model: 'json-model' }, agent: { contextWindow: 16384 } }))
  const probe = join(root, 'probe.mjs')
  await writeFile(probe, `await import(${JSON.stringify(new URL('../../../../apps/cli/src/cli/bootstrap.ts', import.meta.url).href)}); const {settings,userConfigDir}=await import(${JSON.stringify(new URL('./settings.ts', import.meta.url).href)}); console.log(JSON.stringify({model:settings.ollama.model,context:settings.agent.contextWindow,config:userConfigDir(),project:settings.project.dir,dotenv:process.env.CONFIG_TEST_DOTENV_MARKER??null}))`)
  const run = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--conditions=development', '--import', import.meta.resolve('tsx'), probe, ...args], {
      cwd: root, timeout: 10000,
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: root,
        CODING_AGENT_CONFIG_DIR: '/wrong-env-config', OLLAMA_MODEL: 'wrong-env-model', CODING_AGENT_CONTEXT_WINDOW: '1024' },
    })
    return JSON.parse(stdout)
  }
  return { root, config, run }
}

it('reads JSON settings without importing .env or using application environment overrides', async () => {
  const { root, config, run } = await fixture()
  await writeFile(join(root, '.env'), 'CONFIG_TEST_DOTENV_MARKER=must-not-load\nOLLAMA_MODEL=dotenv-model\n')
  expect(await run('--config-dir', config)).toMatchObject({ model: 'json-model', context: 16384, config, dotenv: null })
})

it('does not interpret a prompt value as a bootstrap config-directory option', async () => {
  const { config, run } = await fixture()
  expect(await run('--prompt', '--config-dir=/wrong-prompt-config', '--config-dir', config)).toMatchObject({ config, model: 'json-model' })
})

it('applies the explicit workspace before reading project configuration during startup', async () => {
  const { root, config, run } = await fixture()
  await mkdir(join(root, '.keelson'))
  await writeFile(join(root, '.keelson', 'config.json'), '{malformed')
  const project = join(root, 'actual-project'); await mkdir(project)
  expect(await run('--config-dir', config, '--project', project)).toMatchObject({ project })
})

it('uses the last explicit config directory consistently with CLI option precedence', async () => {
  const { root, config, run } = await fixture()
  const bad = join(root, 'bad'); await mkdir(bad)
  await writeFile(join(bad, 'config.json'), '{malformed')
  expect(await run('--config-dir', bad, '--config-dir', config)).toMatchObject({ config })
})

it('applies LSP config when switching the trusted user config directory', () => {
  const previous = userConfigDir()
  const directory = mkdtempSync(join(tmpdir(), 'lsp-config-'))
  const config = { enabled: true, servers: [{ id: 'ts', command: '/trusted/server', args: ['--stdio'], languages: ['typescript'] }] }
  writeFileSync(join(directory, 'config.json'), JSON.stringify({ schemaVersion: 1, lsp: config }))
  try { applyCliOverrides({ configDir: directory }); expect(settings.lsp).toEqual(config) }
  finally { applyCliOverrides({ configDir: previous }); rmSync(directory, { recursive: true, force: true }) }
})

it('uses the config root and project given to bootstrapSettings, not process.argv', async () => {
  const { root, config } = await fixture()
  const probe = join(root, 'bootstrap-probe.mjs')
  await writeFile(probe, `const s=await import(${JSON.stringify(new URL('./settings.ts', import.meta.url).href)}); s.bootstrapSettings({configDir:${JSON.stringify(config)},projectDir:${JSON.stringify(root)}}); console.log(JSON.stringify({config:s.userConfigDir(),model:s.settings.ollama.model,project:s.settings.project.dir}))`)
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), probe, '--config-dir', '/wrong-argv-config'], { cwd: root, timeout: 10000, env: { PATH: process.env.PATH, HOME: root } })
  expect(JSON.parse(stdout)).toMatchObject({ config, model: 'json-model', project: root })
})
