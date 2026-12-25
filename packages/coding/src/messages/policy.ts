/** Why a command does not simply run. They end the sentence "Not run: ". */
export const GUARD = {
  secrets:
    'the command names a file that usually holds secrets, such as .env. Do not get at its content in another way. Code and tests must not need the real values: use mocks, or set harmless values in the test itself.',
  environment:
    'the command lists environment variables, which may hold secrets. Tests must not need the real values: use mocks, or set harmless values in the test itself.',
  root: 'the command asks for the rights of root or of another user. Tell the user which command they have to run themselves, and why.',
  remove: 'the command deletes files that cannot be made again. Name single files, or ask the user.',
  git: 'the command can throw away work or history in git',
  hooks: 'the command changes settings or files of git that can make it run programs later',
  publish: 'the command publishes something to others',
  database: 'the command works on a database, or changes or deletes its data',
  remote: 'the command reaches another machine or service and can change something there',
  system: 'the command changes the system, its services or processes',
  outside: 'the command changes something outside the workspace',
  download: 'the command runs code that it downloads',
  unclear:
    'what the command would do cannot be checked. Write it more simply, without heredocs, eval or generated commands. Create files with write_file.',
} as const

export const RULES = {
  readOnly: 'Nothing may be changed and no command may run in this mode. Go on without it, and tell the user what you would do.',
  denied: (rule: string) => `A rule of the user forbids this: ${rule}. Do not look for a way around it.`,
  unread: (rule: string) => `The command cannot be compared with the rule of the user "${rule}". Write it more simply, without heredocs or eval.`,
  noOneToAsk: 'No rule allows this, and nobody can be asked here. Tell the user what you would have done.',
  blocked: (reason: string) =>
    `Not run: ${reason.replace(/\.?$/, '.')} Nobody is asked in this mode, so such commands are blocked. Do not look for a way ` +
    'around it. If it is needed, tell the user the command, so that they can run it themselves.',
} as const
