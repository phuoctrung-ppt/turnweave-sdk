// ── Workspace evidence tracker ───────────────────────────────────────────────
// Source/input manifest + content fingerprints for external-change invalidation.
// Respects the project ignore list for dependencies, VCS metadata, caches, artifacts.

import { createHash } from 'crypto'
import { readdirSync, readFileSync, lstatSync, realpathSync, readlinkSync } from 'fs'
import { isAbsolute, join, relative, sep } from 'path'
import { Minimatch } from 'minimatch'

export interface WorkspaceSnapshot {
  root: string
  files: Map<string, string> // relative path -> content hash
  createdAt: number
}

export interface WorkspaceTrackerOptions {
  ignore?: string[]
}

/**
 * Inode, size, mtime and ctime identify unchanged content. ctime cannot be set
 * from user space, so a rewrite that restores mtime is still rehashed.
 */
type StatKey = string

const DEFAULT_IGNORE = ['node_modules', '.git', 'dist', '.cache', 'coverage', '*.log', '.superpowers']

export class WorkspaceEvidenceTracker {
  private ignore: Minimatch[]
  private readonly hashes = new Map<string, { key: StatKey; hash: string }>()

  constructor(private root: string, options: WorkspaceTrackerOptions = {}) {
    this.root = realpathSync(root)
    this.ignore = [...new Set([...DEFAULT_IGNORE, ...(options.ignore ?? [])])].map(raw => new Minimatch(isAbsolute(raw) ? relative(this.root, raw) : raw, { dot: true }))
  }

  get rootPath(): string { return this.root }

  private isIgnored(rel: string): boolean {
    const segments = rel.split(sep)
    for (const pattern of this.ignore) {
      if (pattern.match(rel) || segments.some(segment => pattern.match(segment))) return true
    }
    return false
  }

  private collectFiles(dir: string, out: Map<string, StatKey>): void {
    const entries = readdirSync(dir)
    for (const name of entries) {
      const full = join(dir, name)
      const rel = relative(this.root, full)
      if (this.isIgnored(rel)) continue
      const st = lstatSync(full, { bigint: true })
      const key = `${st.isSymbolicLink() ? 'l' : 'f'}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
      if (st.isSymbolicLink()) out.set(rel, key)
      else if (st.isDirectory()) this.collectFiles(full, out)
      else if (st.isFile()) out.set(rel, key)
    }
  }

  private hashFile(rel: string, key: StatKey): string {
    const cached = this.hashes.get(rel)
    if (cached?.key === key) return cached.hash
    // Fingerprint the link itself, without traversing external files or cycles.
    const full = join(this.root, rel)
    const symlink = key.startsWith('l:')
    const hash = createHash('sha256').update(symlink ? 'symlink\0' : 'file\0')
      .update(symlink ? readlinkSync(full) : readFileSync(full)).digest('hex')
    this.hashes.set(rel, { key, hash })
    return hash
  }

  snapshot(): WorkspaceSnapshot {
    const files = new Map<string, string>()
    const stats = new Map<string, StatKey>()
    this.collectFiles(this.root, stats)
    for (const [rel, key] of stats) files.set(rel, this.hashFile(rel, key))
    for (const rel of this.hashes.keys()) if (!stats.has(rel)) this.hashes.delete(rel)
    return { root: this.root, files, createdAt: Date.now() }
  }

  changedSince(snap: WorkspaceSnapshot): boolean {
    return snap.root !== this.root || WorkspaceEvidenceTracker.differs(snap, this.snapshot())
  }

  /** Relative paths added, removed or changed between two snapshots of one root. */
  static changedPaths(left: WorkspaceSnapshot, right: WorkspaceSnapshot): string[] {
    const changed = new Set<string>()
    for (const [rel, hash] of left.files) if (right.files.get(rel) !== hash) changed.add(rel)
    for (const rel of right.files.keys()) if (!left.files.has(rel)) changed.add(rel)
    return [...changed]
  }

  /** Compare two snapshots without walking the workspace again. */
  static differs(left: WorkspaceSnapshot, right: WorkspaceSnapshot): boolean {
    if (left.root !== right.root || left.files.size !== right.files.size) return true
    for (const [rel, hash] of left.files) {
      if (right.files.get(rel) !== hash) return true
    }
    return false
  }

  manifest(): string[] {
    const stats = new Map<string, StatKey>()
    this.collectFiles(this.root, stats)
    return [...stats.keys()].sort()
  }
}
