// Heuristic defence in depth for commands and file writes. These patterns catch
// common mistakes and obvious leaks; they are not a security boundary — approval
// and the policy engine remain the gate for anything they miss.
import { extname } from 'path'
import { GUARD_MESSAGES } from '../messages/agent.js'
import { splitSegments } from './command-rules.js'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface GuardResult {
  allowed: boolean
  reason?: string
  warning?: string
}

// ── Readonly guard ─────────────────────────────────────────────────────────

const READONLY_FILES = new Set([
  'package-lock.json',  // managed by npm
  'yarn.lock',
  'pnpm-lock.yaml',
])

/** Directory names whose contents are never written (matched as whole path segments). */
const READONLY_DIRS = new Set(['.git'])

/** `.env` and `.env.<name>` hold secrets; committed templates are ordinary files. */
const ENV_FILE = /^\.env(\.[^/\\]+)?$/
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist)$/

const READONLY_EXTENSIONS = new Set([
  '.pem',   // certificates
  '.key',   // private keys
  '.cert',
  '.p12',
])

export function readonlyGuard(filePath: string): GuardResult {
  // Compare whole path segments so .gitignore, .github/** and .envrc stay editable.
  const segments = filePath.split(/[\\/]/).filter(segment => segment !== '' && segment !== '.')
  const fileName = segments.at(-1) ?? ''
  const ext = extname(fileName).toLowerCase()

  const protectedFile = READONLY_FILES.has(fileName)
    || (ENV_FILE.test(fileName) && !ENV_TEMPLATE.test(fileName))
    || segments.some(segment => READONLY_DIRS.has(segment))
  if (protectedFile) {
    return {
      allowed: false,
      reason: GUARD_MESSAGES.protectedFile(fileName),
    }
  }

  if (READONLY_EXTENSIONS.has(ext)) {
    return {
      allowed: false,
      reason: GUARD_MESSAGES.protectedExtension(ext),
    }
  }

  return { allowed: true }
}


// Patterns are tested against each simple command segment (split on ; && || | &).
const BLOCKED_PATTERNS = [
  /^(sudo\s+)?mkfs(\.\w+)?\b/i,          // format disk linux
  /^format\s+[a-z]:/i,                 // format C:
  /^(sudo\s+)?dd\b.*\bof=\/dev\//i,      // dd nuke disk

  // Credential leaks: reading a .env file or dumping the environment
  /^(sudo\s+)?(cat|less|more|head|tail|bat|strings|xxd|od|nl)\b.*(^|[\s/'"=])\.env(\.[\w.-]+)?(?=$|[\s'"])/i,
  /^echo\b.*password/i,
  /^(sudo\s+)?printenv\b/i,

  // Privilege escalation
  /^sudo\s+rm\b/i,
  /^sudo\s+chmod\s+777\b/i,
  /^(sudo\s+)?chmod\s+-R\s+777\s+\/(\s|$)/i,

  // Shutdown/reboot as a command, not as a substring (grep asphalt, npm run shutdown-test)
  /^(sudo\s+)?(shutdown|reboot|halt|poweroff)\b/i,
]

// Network exfiltration: piping a download into a shell (checked on the whole command).
const PIPE_TO_SHELL = /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/i

/** rm with a recursive flag aimed at /, ~, * or their direct children. */
function isCatastrophicRemove(segment: string): boolean {
  const words = segment.trim().split(/\s+/)
  if (words[0] === 'sudo') words.shift()
  if (words[0] !== 'rm') return false
  const args = words.slice(1)
  const recursive = args.some(arg => arg === '--recursive' || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(arg))
  if (!recursive) return false
  return args.some(arg => !arg.startsWith('-') && /^(\/|\/\*|~|~\/|~\/\*|\*|\.\/?\*?|\$HOME\/?\*?)$/.test(arg.replace(/^['"]|['"]$/g, '')))
}

const WARN_PATTERNS: Array<{ pattern: RegExp; message: string }> = [
  {
    // Any recursive rm: -r, -rf, -fr, -Rf, -r -f, --recursive.
    pattern: /\brm\b[^;&|\n]*\s(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$)/i,
    message: GUARD_MESSAGES.recursiveDelete,
  },
  {
    pattern: /git\s+reset\s+--hard/i,
    message: GUARD_MESSAGES.hardReset,
  },
  {
    pattern: /git\s+push\s+.*--force/i,
    message: GUARD_MESSAGES.forcePush,
  },
  {
    pattern: /drop\s+table/i,
    message: GUARD_MESSAGES.dropTable,
  },
  {
    pattern: /truncate\s+table/i,
    message: GUARD_MESSAGES.truncateTable,
  },
  {
    pattern: /npm\s+publish/i,
    message: GUARD_MESSAGES.npmPublish,
  },
  {
    pattern: /npx\s+prisma\s+migrate\s+reset/i,
    message: GUARD_MESSAGES.prismaReset,
  },
]

export function commandGuard(command: string): GuardResult {
  const segments = splitSegments(command)
  const blocked = PIPE_TO_SHELL.test(command)
    || segments.some(segment => isCatastrophicRemove(segment) || BLOCKED_PATTERNS.some(pattern => pattern.test(segment)))
  if (blocked) {
    return {
      allowed: false,
      reason: GUARD_MESSAGES.blockedCommand(command),
    }
  }

  for (const { pattern, message } of WARN_PATTERNS) {
    if (pattern.test(command)) {
      return {
        allowed: true,
        warning: message,
      }
    }
  }

  return { allowed: true }
}

// ── Write content guard ────────────────────────────────────────────────────

const DANGEROUS_CONTENT_PATTERNS: Array<{ pattern: RegExp; message: string }> = [
  {
    pattern: /process\.exit\s*\(\s*[^)]\s*\)/,
    message: GUARD_MESSAGES.processExitWarning,
  },
  {
    pattern: /eval\s*\(/,
    message: GUARD_MESSAGES.evalWarning,
  },
  {
    pattern: /require\s*\(\s*['"]child_process['"]\s*\)/,
    message: GUARD_MESSAGES.childProcessWarning,
  },
]

export function writeContentGuard(content: string): GuardResult {
  for (const { pattern, message } of DANGEROUS_CONTENT_PATTERNS) {
    if (pattern.test(content)) {
      return {
        allowed: true,
        warning: message,
      }
    }
  }

  return { allowed: true }
}
