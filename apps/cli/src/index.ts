#!/usr/bin/env node
import './cli/bootstrap.js'
import { join, resolve } from 'path'
import { VERSION } from '@turnweave/coding'
import { Command, InvalidArgumentError } from 'commander'
import { applyCliOverrides, setConfigDir, settings, trustStorePath, userConfigDir } from '@turnweave/coding'
import { ConfigError, isHttpUrl } from '@turnweave/coding'
import { trustEndpoint } from '@turnweave/coding'
import { initUserConfig } from '@turnweave/coding'
import { runHeadless } from './cli/headless.js'
import { formatSkillCatalog } from '@turnweave/coding'
import { runCodeIndex, parseSearchLimit } from './cli/code-index.js'
import { WORKFLOWS } from '@turnweave/coding'
import { createDefaultSkillRegistry } from '@turnweave/coding'
import { CLI_MESSAGES as MSG } from '@turnweave/coding'

interface GlobalOptions {
    model?: string
    ollamaHost?: string
    provider?: string
    prompt?: string
    image?: string[]
    project?: string
    configDir?: string
}

const writeLine = (line: string) => process.stdout.write(`${line}\n`)
const writeError = (line: string) => process.stderr.write(`${line}\n`)
const workflowNames = WORKFLOWS.map(workflow => workflow.name).join(', ')

/** Validate and apply global flags; commands that need a valid configuration call this first. */
function applyGlobalOptions(command: Command): GlobalOptions {
    const options = command.optsWithGlobals<GlobalOptions>()
    applyCliOverrides({
        ollama: { host: options.ollamaHost, model: options.model }, provider: options.provider,
        projectDir: options.project, configDir: options.configDir,
    })
    return options
}

/** Paths on the command line are relative to the shell, not to --project. */
function imagePaths(options: GlobalOptions): string[] | undefined {
    return options.image?.map(file => resolve(file))
}

/** Config management must work while the configuration itself is broken. */
function selectConfigDir(command: Command): string {
    setConfigDir(command.optsWithGlobals<GlobalOptions>().configDir)
    return join(userConfigDir(), 'config.json')
}

function searchLimit(value: string): number {
    const limit = parseSearchLimit(value)
    if (limit === undefined) throw new InvalidArgumentError(MSG.invalidLimit)
    return limit
}

const program = new Command()
    .name('keelson')
    .version(VERSION)
    .description(MSG.programDescription)
    .option('--model <name>', MSG.modelOption)
    .option('--ollama-host <url>', MSG.ollamaHostOption)
    .option('--provider <id>', MSG.providerOption)
    .option('--project <path>', MSG.projectOption)
    .option('--config-dir <path>', MSG.configDirOption)
    .option('--prompt <text>', MSG.promptOption)
    .option('--image <file>', MSG.imageOption, (file: string, files: string[] = []) => [...files, file])
    .action(async (_options: GlobalOptions, command: Command) => {
        const options = applyGlobalOptions(command)
        if (options.prompt !== undefined) {
            process.exitCode = await runHeadless(options.prompt, { write: writeLine, images: imagePaths(options) })
            return
        }
        if (options.image) {
            writeError(MSG.imageNeedsPrompt)
            process.exitCode = 2
            return
        }
        // The TUI pulls in Ink/React; load it only when it is actually used.
        const { startCLI } = await import('./tui/app.js')
        return startCLI()
    })

program
    .command('workflow <name> [args...]')
    .description(MSG.workflowDescription(workflowNames))
    .action(async (name: string, args: string[], _options, command: Command) => {
        const options = applyGlobalOptions(command)
        if (!WORKFLOWS.some(workflow => workflow.name === name)) {
            writeError(MSG.unknownWorkflow(name, workflowNames))
            process.exitCode = 2
            return
        }
        process.exitCode = await runHeadless(`/${name} ${args.join(' ')}`.trim(), { write: writeLine, images: imagePaths(options) })
    })

const codeIndex = program.command('index').description(MSG.indexDescription)

codeIndex.command('build').description(MSG.indexBuildDescription)
    .option('--embeddings', MSG.indexEmbeddingsOption)
    .option('--force', MSG.indexForceOption)
    .option('--json', MSG.jsonOption)
    .action(async (options: { embeddings?: boolean; force?: boolean; json?: boolean }, command: Command) => {
        applyGlobalOptions(command)
        process.exitCode = await runCodeIndex('build', options, { write: writeLine, writeError })
    })

codeIndex.command('status').description(MSG.indexStatusDescription)
    .option('--json', MSG.jsonOption)
    .action(async (options: { json?: boolean }, command: Command) => {
        applyGlobalOptions(command)
        process.exitCode = await runCodeIndex('status', options, { write: writeLine, writeError })
    })

codeIndex.command('search <query...>').description(MSG.indexSearchDescription)
    .option('--path <path>', MSG.indexPathOption)
    .option('--limit <count>', MSG.indexLimitOption, searchLimit, 5)
    .option('--json', MSG.jsonOption)
    .action(async (query: string[], options: { path?: string; limit: number; json?: boolean }, command: Command) => {
        applyGlobalOptions(command)
        process.exitCode = await runCodeIndex('search',
            { json: options.json, search: { query: query.join(' '), path: options.path, limit: options.limit } },
            { write: writeLine, writeError })
    })

program.command('skills').description(MSG.skillsDescription)
    .command('list')
    .description(MSG.skillsListDescription)
    .action((_options, command: Command) => {
        applyGlobalOptions(command)
        writeLine(formatSkillCatalog(createDefaultSkillRegistry(settings.project.dir)))
    })

program
    .command('trust-endpoint <url>')
    .description(MSG.trustEndpointDescription)
    .action((url: string, _options, command: Command) => {
        applyGlobalOptions(command)
        if (!isHttpUrl(url)) throw new ConfigError(MSG.invalidEndpoint(url))
        trustEndpoint(trustStorePath(), settings.project.dir, url)
        writeLine(MSG.trustedEndpoint(new URL(url).origin, settings.project.dir))
    })

const config = program.command('config').description(MSG.configDescription)

config
    .command('init')
    .description(MSG.initDescription)
    .action((_options, command: Command) => {
        const result = initUserConfig(selectConfigDir(command))
        writeLine(result.status === 'created' ? MSG.initCreated(result.path) : MSG.initExists(result.path))
    })

config
    .command('path')
    .description(MSG.configPathDescription)
    .action((_options, command: Command) => {
        writeLine(selectConfigDir(command))
    })

/** Configuration and usage errors are reported as one line; unexpected errors keep their message, not a stack. */
program.parseAsync().catch((error: unknown) => {
    writeError(process.env.DEBUG && error instanceof Error && error.stack ? error.stack : error instanceof Error ? error.message : String(error))
    process.exitCode = error instanceof ConfigError ? 2 : 1
})
