export const SKILLS = {
  intro:
    'Skills are instructions for certain kinds of work. When a task fits one of these, load it with load_skill before you start, and follow it. ' +
    'The user and the project instructions come first, and a skill gives you no more rights. Do not load one that the task does not need.',
  description:
    'Loads a skill: instructions for a certain kind of work. The prompt lists them. Names files of the skill, which you load with `file` when ' +
    'the instructions say so.',
  name: 'Name of the skill, as in the list',
  file: 'A file of the skill, relative to its directory. Leave it out for the instructions.',
  offset: 'First line to load, from 1. For a text that did not fit at once.',
  unknown: (name: string, names: string[]) => `There is no skill "${name}". ${names.length ? `There are: ${names.join(', ')}` : 'There are none.'}`,
  userOnly: (name: string) => `Only the user can start the skill "${name}". Tell them if it would help.`,
  noFile: (name: string, file: string) => `The skill "${name}" has no readable text file ${file}`,
  offsetBeyond: (lines: number) => `The text has only ${lines} lines`,
  more: (lines: number, next: number) => `[${lines} more lines. Go on with offset ${next}.]`,
  files: (directory: string, files: string[], more: boolean) =>
    `[Files of this skill: ${files.join(', ')}${more ? ' and more' : ''}. Load one with ` +
    `load_skill and \`file\`. A command needs the full path: ${directory}/${files[0]}]`,
  called: 'The user has started this skill. Follow it.',
  task: (task: string) => `The user says: ${task}`,
} as const

/** For the host, about a skill that is not used. */
export const SKILL_PROBLEMS = {
  unreadable: 'cannot be read',
  header: 'does not start with a header between two lines of ---',
  name: 'has a name that is empty, longer than 64 characters, or has other characters than letters, digits, ".", "_" and "-"',
  description: 'has no description',
  hidden: (source: string) => `is not used, because ${source} has a skill with the same name`,
  crowded: 'is not shown to the model, because the list is too long. It can still be loaded by name',
} as const
