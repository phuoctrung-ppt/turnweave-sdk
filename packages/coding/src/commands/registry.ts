import { COMMAND_REGISTRY_MESSAGES as MSG } from '../messages/commands.js'

export type CommandOutput =
  | { kind: 'text'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'exit' }

export interface SlashCommand<C> {
  name: string
  aliases?: string[]
  description: string
  run(args: string, host: C): Promise<CommandOutput> | CommandOutput
}

export function parseSlash(input: string): { name: string; args: string } | null {
  const match = /^\/(\S+)\s*([\s\S]*)$/.exec(input.trim())
  if (!match) return null
  return { name: match[1], args: match[2].trim() }
}

export class CommandRegistry<C> {
  private readonly commands = new Map<string, SlashCommand<C>>()

  register(command: SlashCommand<C>): void {
    for (const key of [command.name, ...(command.aliases ?? [])]) {
      if (this.commands.has(key)) throw new Error(MSG.duplicate(key))
    }
    this.commands.set(command.name, command)
    for (const alias of command.aliases ?? []) this.commands.set(alias, command)
  }

  /** A name or alias that is already a built-in command; a same-named skill may not shadow it. */
  has(name: string): boolean {
    return this.commands.has(name)
  }

  list(): SlashCommand<C>[] {
    return [...new Set(this.commands.values())]
  }

  /** Return null when the input is not a slash command so the UI can send it to chat. */
  async dispatch(input: string, host: C): Promise<CommandOutput | null> {
    const parsed = parseSlash(input)
    if (!parsed) return null
    const command = this.commands.get(parsed.name)
    if (!command) return { kind: 'error', text: MSG.unknown(parsed.name) }
    return command.run(parsed.args, host)
  }
}
