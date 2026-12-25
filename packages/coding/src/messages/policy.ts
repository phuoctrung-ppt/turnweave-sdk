/** Why a command does not simply run. They end the sentence "Not run: ". */
export const GUARD = {
  secrets: 'the command names a file that usually holds secrets, such as .env. Do not get at its content in another way. Code and tests must not need the real values: use mocks, or set harmless values in the test itself.',
  environment: 'the command lists environment variables, which may hold secrets. Tests must not need the real values: use mocks, or set harmless values in the test itself.',
  root: 'the command asks for the rights of root or of another user. Tell the user which command they have to run themselves, and why.',
  remove: 'the command deletes files that cannot be made again. Name single files, or ask the user.',
  git: 'the command can throw away work or history in git',
  publish: 'the command publishes something to others',
  database: 'the command works on a database, or changes or deletes its data',
  remote: 'the command reaches another machine or service and can change something there',
  system: 'the command changes the system, its services or processes',
  outside: 'the command changes something outside the workspace',
  download: 'the command runs code that it downloads',
  unclear: 'what the command would do cannot be checked. Write it more simply, without heredocs, eval or generated commands. Create files with write_file.',
} as const
