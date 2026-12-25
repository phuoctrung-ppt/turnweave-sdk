import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ConfigError } from './schema.js'
import { isEndpointTrusted, loadTrustStore, trustEndpoint } from './trust.js'

let base: string
let trustPath: string
let workspace: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'trust-'))
  trustPath = join(base, 'user', 'trust.json')
  workspace = join(base, 'ws')
  mkdirSync(workspace, { recursive: true })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('trust store', () => {
  it('starts empty when no trust file exists', () => {
    const store = loadTrustStore(trustPath)

    expect(isEndpointTrusted(store, workspace, 'http://localhost:11434')).toBe(false)
  })

  it('trusts the endpoint for the workspace it was granted in only', () => {
    trustEndpoint(trustPath, workspace, 'http://localhost:11434/api')
    const store = loadTrustStore(trustPath)

    expect(isEndpointTrusted(store, workspace, 'http://localhost:11434')).toBe(true)
    expect(isEndpointTrusted(store, join(base, 'other'), 'http://localhost:11434')).toBe(false)
  })

  it('keeps earlier grants when a new endpoint is trusted', () => {
    trustEndpoint(trustPath, workspace, 'http://a.local:1')
    trustEndpoint(trustPath, workspace, 'http://b.local:2')
    const store = loadTrustStore(trustPath)

    expect(isEndpointTrusted(store, workspace, 'http://a.local:1')).toBe(true)
    expect(isEndpointTrusted(store, workspace, 'http://b.local:2')).toBe(true)
  })

  it('refuses to read a corrupt trust file instead of trusting everything', () => {
    mkdirSync(join(base, 'user'), { recursive: true })
    writeFileSync(trustPath, '{ not json', 'utf-8')

    expect(() => loadTrustStore(trustPath)).toThrow(ConfigError)
  })
})
