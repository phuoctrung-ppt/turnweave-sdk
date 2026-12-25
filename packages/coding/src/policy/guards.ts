import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { braceExpand, minimatch } from 'minimatch'
import { GUARD as MSG } from '../messages/policy.ts'
import { UNKNOWN, simpleCommands, type Simple } from './command-rules.ts'
import { isSecretFile } from '../workspace/workspace-paths.ts'

export interface Verdict {
  /** Must not run, whoever approves it. */
  forbidden?: string
  /** Can destroy work, reach other machines or not be checked: only with the consent of the user to this very command. */
  dangerous?: string
}

const words = (list: string) => new Set(list.split(' '))

const ROOT = words('sudo su doas pkexec run0 sudoedit visudo gosu su-exec nsenter setcap chroot')
const SHELLS = words('sh bash zsh dash ksh fish ash')
const DATABASES = words(
  'psql mysql mariadb sqlite3 sqlite mongosh mongo redis-cli valkey-cli sqlcmd sqlplus clickhouse-client cqlsh duckdb dropdb dropuser mysqladmin pg_restore',
)
const SYSTEM = words(
  'fdisk sfdisk parted wipefs shred shutdown reboot halt poweroff init telinit systemctl service loginctl launchctl crontab at batch mount umount ' +
    'iptables nft ufw passwd useradd userdel usermod groupadd groupdel kill killall pkill swapoff modprobe rmmod insmod sysctl ' +
    'apt apt-get dpkg dnf yum rpm pacman zypper apk snap flatpak brew',
)
const REMOTE = words('ssh scp sftp ftp nc ncat netcat socat telnet')
/** They only show or look for text, so that what they are given does nothing. */
const HARMLESS = words('grep egrep fgrep rg ag echo printf')
/** They run the command that follows them. The value: options that take a value of their own. */
const WRAPPERS: Record<string, RegExp> = {
  command: /^$/,
  builtin: /^$/,
  exec: /^-a$/,
  nohup: /^$/,
  time: /^-[fo]$/,
  nice: /^-n$/,
  ionice: /^-[cn]$/,
  setsid: /^$/,
  stdbuf: /^-[ioe]$/,
  env: /^-[uCS]$/,
  timeout: /^-[ks]$/,
  xargs: /^-[aEIdLnPs]$/,
  watch: /^-n$/,
  busybox: /^$/,
  caffeinate: /^$/,
  npx: /^(-p|--package)$/,
  bunx: /^$/,
}
const KEYWORDS = words('if then elif else fi while until do done ! { } [ [[ time')
/** Output of tools, which they make again. */
const MADE_AGAIN = words(
  'node_modules dist build out coverage target .next .nuxt .turbo .cache .parcel-cache .vite tmp temp .tmp __pycache__ .pytest_cache .mypy_cache .ruff_cache .tox .venv venv .nyc_output',
)
const CHANGES_FILES = words('rm rmdir mv cp tee ln install touch mkdir truncate chmod chown chgrp unlink rsync')

const DESTRUCTIVE_SQL =
  /\b(drop\s+(table|database|schema|view|index|column|user|role|function|trigger|sequence|type|materialized|owned|keyspace|collection)|truncate\s+(table\s+)?["`[\w]|delete\s+from|update\s+\S+\s+set|insert\s+into|alter\s+(table|database|user|role|schema)|(grant|revoke)\s+[\s\S]+\s(to|from)\s|dropDatabase|flushall|flushdb)/i
const DATABASE_RESET =
  /\b(migrate[: ](reset|fresh|refresh|rollback)|db[: ](reset|drop|wipe|push|seed|rollback)|schema:drop|force-reset|manage\.py\s+(flush|reset_db|sqlflush)|alembic\s+downgrade)\b/i
const DESTRUCTIVE_CODE =
  /rmtree|rmSync|rmdir|unlink|\.rm\(|os\.remove|os\.system|child_process|subprocess|execSync|execFile|spawn|popen|shell_exec|`/i
const INLINE_CODE: Record<string, RegExp> = {
  python: /^-c/,
  node: /^(-[ep]|-pe|--eval|--print)/,
  bun: /^(-e|--eval)/,
  deno: /^eval$/,
  perl: /^-\w*[eE]/,
  ruby: /^-e/,
  php: /^-r/,
}

/**
 * Looks at a command before it runs. This catches mistakes and what a model does when it gets carried away. It cannot stop someone who
 * hides a command, for example in a script: against that only the rights of the process help.
 */
export function checkCommand(command: string, root: string, cwd: string, allowSecretFiles: boolean, depth = 0): Verdict {
  const simple = simpleCommands(command)
  // Only the raw text is left to look at.
  if (!simple) return !allowSecretFiles && namesSecret(command) ? { forbidden: MSG.secrets } : { dangerous: MSG.unclear }
  let dangerous: string | undefined
  const programs = new Set<string>()
  for (const part of simple) {
    if (!allowSecretFiles && [...part.words, ...part.writes].some(namesSecret)) return { forbidden: MSG.secrets }
    const { program, args, viaXargs } = unwrap(part.words)
    programs.add(program)
    if (ROOT.has(program) || opensRoot(program, args)) return { forbidden: MSG.root }
    if (!allowSecretFiles && listsEnvironment(program, args)) return { forbidden: MSG.environment }
    // The text that a shell gets is a command again.
    const inner = innerCommand(program, args)
    if (inner !== undefined) {
      const verdict = depth < 5 ? checkCommand(inner, root, cwd, allowSecretFiles, depth + 1) : { dangerous: MSG.unclear }
      if (verdict.forbidden) return verdict
      dangerous ??= verdict.dangerous
    }
    dangerous ??= danger(part, program, args, viaXargs, root, cwd, inner !== undefined)
  }
  if ((programs.has('curl') || programs.has('wget')) && [...programs].some(program => SHELLS.has(program) || INLINE_CODE[language(program)]))
    dangerous ??= MSG.download
  return dangerous ? { dangerous } : {}
}

/** Every command that would run, also inside `sh -c`, `xargs` and the like: as it stands there and without what wraps it. Undefined when that cannot be told. */
export function commandsIn(command: string, depth = 0): string[] | undefined {
  const simple = simpleCommands(command)
  if (!simple) return undefined
  const found: string[] = []
  for (const { words: all } of simple) {
    const { program, args } = unwrap(all)
    const inner = innerCommand(program, args)
    const nested = inner === undefined ? [] : depth < 5 ? commandsIn(inner, depth + 1) : undefined
    // A program that only the shell knows could be any.
    if (!nested || /[$\u0000]/.test(program)) return undefined
    found.push(all.join(' '), [program, ...args].join(' '), ...nested)
  }
  return found
}

function unwrap([...rest]: string[]): { program: string; args: string[]; viaXargs: boolean } {
  let viaXargs = false
  for (;;) {
    while (rest.length && (/^\w+\+?=/.test(rest[0]) || KEYWORDS.has(rest[0]))) rest.shift()
    const program = basename(rest[0] ?? '').toLowerCase()
    const takesValue = Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program] : undefined
    if (!takesValue || rest.length === 1) return { program, args: rest.slice(1), viaXargs }
    const all = rest.slice(1)
    viaXargs ||= program === 'xargs'
    rest.shift()
    while (rest[0]?.startsWith('-') || (program === 'env' && /^\w+=/.test(rest[0] ?? ''))) if (takesValue.test(rest.shift()!)) rest.shift()
    if (program === 'timeout') rest.shift()
    if (!rest.length) return { program, args: all, viaXargs }
  }
}

function namesSecret(text: string): boolean {
  if (/\/proc\/[^/\s]+\/environ/.test(text)) return true
  // Also inside code and options, such as `readFileSync('.env')` or `--env-file=.env`.
  return expand(text)
    .flatMap(word => word.split(/[\s=:,;'"`()<>|&@!]+/))
    .some(piece => {
      const names = piece.split('/').filter(name => name && name !== '.git')
      // A pattern reaches files whose names start with a dot only when it starts with one itself.
      return names.some(name => isSecretFile(name) || (/^\.[^.]/.test(name) && /[*?[]/.test(name) && minimatch('.env', name, { dot: true })))
    })
}

function expand(text: string): string[] {
  try {
    return text.includes('{') && text.length < 500 ? [text, ...braceExpand(text)] : [text]
  } catch {
    return [text]
  }
}

function listsEnvironment(program: string, args: string[]): boolean {
  if (program === 'printenv') return true
  if (program === 'env' || program === 'set') return args.length === 0
  return /^(export|declare|typeset)$/.test(program) && (!args.length || args.every(arg => /^-\w*[px]/.test(arg)))
}

/** Ways to more rights than the user has. */
function opensRoot(program: string, args: string[]): boolean {
  const all = args.join(' ')
  if (program === 'chmod') return /(^|\s)([ugoa]*[+=]\w*s|[2-7]\d{3})(\s|$)/.test(all)
  if (program === 'docker' || program === 'podman' || program === 'nerdctl') {
    return /--privileged|docker\.sock|--(pid|net|network|userns|ipc)[= ]host|--cap-add|(-v|--volume)[= ]?\/:|(source|src)=\/(,|\s|$)/.test(all)
  }
  return false
}

function innerCommand(program: string, args: string[]): string | undefined {
  if (program === 'eval') return args.join(' ')
  if (SHELLS.has(program)) {
    const at = args.findIndex(arg => /^-\w*c$/.test(arg))
    return at < 0 ? undefined : (args[at + 1] ?? '')
  }
  if (program === 'find' || program === 'fd') {
    const at = args.findIndex(arg => /^(-exec|-execdir|-ok|-okdir|-x|--exec)$/.test(arg))
    return at < 0
      ? undefined
      : args
          .slice(at + 1)
          .filter(arg => arg !== '{}' && arg !== ';' && arg !== '+')
          .map(quote)
          .join(' ')
  }
  return undefined
}
const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`

const language = (program: string) => program.replace(/[\d.]+$/, '').replace(/^nodejs$/, 'node')

function danger(
  { words: all, writes, piped }: Simple,
  program: string,
  args: string[],
  viaXargs: boolean,
  root: string,
  cwd: string,
  hasInner: boolean,
): string | undefined {
  const outside = (path: string) => leaves(path, root, cwd)
  if (writes.some(outside)) return MSG.outside
  if (writes.some(insideGit)) return MSG.hooks
  if (!program) return undefined
  // A program that is named by a variable or a substitution.
  if (!/^[\w.@+:-]+$/.test(program)) return MSG.unclear
  const text = args.join(' ')
  if (SYSTEM.has(program) || program.startsWith('mkfs') || (program === 'dd' && /of=\/dev\//.test(text))) return MSG.system
  if (REMOTE.has(program) || (program === 'rsync' && args.some(arg => /^[^/]+:/.test(arg)))) return MSG.remote
  if (DATABASES.has(program)) return MSG.database
  if (
    !HARMLESS.has(program) &&
    !(program === 'git' && /^(grep|log|commit)$/.test(args[0])) &&
    (DESTRUCTIVE_SQL.test(all.join(' ')) || DATABASE_RESET.test(all.join(' ')))
  )
    return MSG.database
  // It would run whatever comes in, or what a variable holds.
  if (SHELLS.has(program) && !hasInner && (piped || !args.some(arg => !arg.startsWith('-')))) return MSG.unclear
  if ((SHELLS.has(program) || program === 'eval') && args.some(arg => arg.includes(UNKNOWN) || /^\$/.test(arg))) return MSG.unclear
  if (program === 'cd' || program === 'pushd') return args.some(arg => arg !== '-' && outside(arg)) || !args.length ? MSG.outside : undefined

  const recursive = args.some(arg => arg === '--recursive' || /^-[a-z]*r[a-z]*$/i.test(arg))
  const targets = args.filter(arg => !arg.startsWith('-'))
  if (program === 'rm' || program === 'rmdir' || program === 'unlink') {
    if (viaXargs) return MSG.remove
    if (recursive && !targets.every(target => madeAgain(target, outside))) return MSG.remove
  }
  if (program === 'find' && (args.includes('-delete') || (hasInner && /-(exec|ok)(dir)?\s+(\S*\/)?(rm|unlink|shred|mv)\b/.test(text))))
    return MSG.remove
  if (CHANGES_FILES.has(program) && targets.some(insideGit)) return MSG.hooks
  if (CHANGES_FILES.has(program) || (program === 'sed' && args.some(arg => /^(-\w*i|--in-place)/.test(arg)))) {
    // `cp` may read from anywhere.
    if (
      (/^(cp|install|rsync)$/.test(program) ? targets.slice(-1) : targets).some(target =>
        target.startsWith('/') || /^[~$.]/.test(target) ? outside(target) : false,
      )
    )
      return MSG.outside
  }

  if (program === 'git') return git(args)
  if (
    /^(npm|pnpm|yarn|bun|cargo|poetry|uv|gem|twine|docker|podman|helm|vsce)$/.test(program) &&
    /^(publish|unpublish|deprecate|push|upload|yank|npm publish)$/.test(targets[0] ?? '')
  )
    return MSG.publish
  if (
    /^(npm|pnpm|yarn|bun)$/.test(program) &&
    args.some(arg => /^(-g|--global|global)$/.test(arg)) &&
    /^(i|install|add|global|uninstall|remove|rm|update|up)$/.test(targets[0] ?? '')
  )
    return MSG.outside
  if (
    /^(terraform|tofu|pulumi|kubectl|helm|aws|gcloud|az|gh|glab|vercel|netlify|fly|flyctl|heroku|wrangler|firebase|ansible-playbook|serverless|sls)$/.test(
      program,
    )
  )
    return MSG.remote
  if (
    (program === 'curl' || program === 'wget') &&
    !/\b(localhost|127\.0\.0\.1|\[::1\])\b/.test(text) &&
    args.some(
      arg =>
        arg.includes(UNKNOWN) ||
        /^(-\w*[dFT]|--(data|form|upload-file|json|post)[\w-]*(=.*)?)$/.test(arg) ||
        /^(-X|--request=?|--method=)?(POST|PUT|PATCH|DELETE)$/i.test(arg),
    )
  )
    return MSG.remote
  const inline = INLINE_CODE[language(program)]
  if (inline && (args.some(arg => inline.test(arg)) ? DESTRUCTIVE_CODE.test(text) : piped && !targets.length)) return MSG.unclear
  return undefined
}

function git(args: string[]): string | undefined {
  // `git -C dir -c key=value push`
  let at = 0
  while (args[at]?.startsWith('-')) at += /^-[cC]$/.test(args[at]) ? 2 : 1
  const [command, ...rest] = args.slice(at)
  const has = (pattern: RegExp) => rest.some(arg => pattern.test(arg))
  if (args.slice(0, at).some(arg => /alias\.|sshcommand|hookspath|pager/i.test(arg))) return MSG.unclear
  switch (command) {
    case 'push':
      return MSG.publish
    case 'reset':
      return has(/^--(hard|merge|keep)$/) ? MSG.git : undefined
    case 'clean':
      return has(/^(-\w*n\w*|--dry-run)$/) ? undefined : MSG.git
    case 'restore':
      return has(/^(--staged|-S)$/) && !has(/^(--worktree|-W)$/) ? undefined : MSG.git
    case 'checkout':
      return has(/^(--|\.|-f|--force|\S*[*/.]\S*)$/) ? MSG.git : undefined
    case 'switch':
      return has(/^(-f|--force|--discard-changes)$/) ? MSG.git : undefined
    case 'branch':
    case 'tag':
      return has(/^(-[dD]|--delete|-f|--force|-M)$/) ? MSG.git : undefined
    case 'stash':
      return /^(drop|clear)$/.test(rest[0] ?? '') ? MSG.git : undefined
    case 'worktree':
      return rest[0] === 'remove' ? MSG.git : undefined
    case 'filter-branch':
    case 'filter-repo':
    case 'update-ref':
    case 'reflog':
    case 'prune':
    case 'rebase':
      return command === 'reflog' && !/^(expire|delete)$/.test(rest[0] ?? '') ? undefined : MSG.git
    case 'config':
      if (has(RUNS_PROGRAMS) && !has(/^(--get\S*|--list|-l|--unset\S*|get|list|unset)$/)) return MSG.hooks
      return has(/^--(global|system)$/) && !has(/^(--get\S*|--list|-l)$/) ? MSG.outside : undefined
    default:
      return undefined
  }
}

/** Settings whose value git runs. */
const RUNS_PROGRAMS =
  /^(core\.(hookspath|sshcommand|pager|editor|fsmonitor|askpass)|alias\..+|pager\..+|sequence\.editor|diff\.external|gpg\..*program|credential\..*helper|include(if)?\..+|(filter|diff|merge|difftool|mergetool)\..+\.(clean|smudge|process|command|textconv|driver|cmd))(=|$)/i
const insideGit = (path: string) => path.split('/').includes('.git')

function leaves(path: string, root: string, cwd: string): boolean {
  if (path.startsWith(UNKNOWN) || (/^\$(?!\{?(PWD|TMPDIR)\b)/.test(path) && !/^\$\{?HOME\b/.test(path))) return true
  const full = resolve(
    cwd,
    path
      .replace(/^(~|\$\{?HOME\}?)(?=\/|$)/, homedir())
      .replace(/^\$\{?PWD\}?/, cwd)
      .replace(/^\$\{?TMPDIR\}?/, tmpdir()),
  )
  if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(full)) return false
  const within = (parent: string) => {
    const way = relative(parent, full)
    return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way)
  }
  return !(within(root) || (within(tmpdir()) && full !== tmpdir()))
}

function madeAgain(target: string, outside: (path: string) => boolean): boolean {
  if (outside(target) || /[$\u0000]/.test(target)) return false
  const parts = target.split('/').filter(part => part && part !== '.')
  if (isAbsolute(target) && !relative(tmpdir(), target).startsWith('..')) return !parts.at(-1)!.includes('*')
  return parts.length > 0 && !parts.includes('..') && parts.some(part => MADE_AGAIN.has(part))
}
