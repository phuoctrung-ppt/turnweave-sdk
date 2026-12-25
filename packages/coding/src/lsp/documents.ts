import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
export interface DocumentVersion { path: string; version: number; hash: string; content: string }
export class DocumentSync {
  private readonly versions = new Map<string, DocumentVersion>()
  private readonly counters = new Map<string, number>()
  hashContent(content: string): string { return createHash('sha256').update(content).digest('hex') }
  open(path: string, content = readFileSync(path, 'utf8')): DocumentVersion { return this.change(path, content) }
  change(path: string, content: string): DocumentVersion {
    const hash = this.hashContent(content)
    const previous = this.versions.get(path)
    if (previous?.hash === hash) return previous
    const version = (this.counters.get(path) ?? 0) + 1
    const document = { path, version, hash, content }
    this.counters.set(path, version)
    this.versions.set(path, document)
    return document
  }
  close(path: string): void { this.versions.delete(path) }
  get(path: string): DocumentVersion | undefined { return this.versions.get(path) }
  list(): DocumentVersion[] { return [...this.versions.values()] }
}
