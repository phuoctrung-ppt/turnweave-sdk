import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { MESSAGES as MSG } from './messages.js'

/** A mistake that the model can correct. Its message is written for the model. */
export class ToolFailure extends Error {}

export interface Target {
  /** The real place of the file, after all links. Open this one, not the path that was asked for. */
  full: string
  /** Relative to the root of the workspace, with `/`. Empty for the root itself. */
  path: string
}

/** Files and directories whose content must not reach a model provider, by any part of the path. */
const SECRET_NAMES = [
  /^\.env(\..+)?$/, /\.(pem|key|p12|pfx|jks|keystore)$/, /^id_(rsa|dsa|ecdsa|ed25519)$/,
  /^\.(npmrc|netrc|pgpass|git-credentials|pypirc)$/,
  // .git/config may hold a token in the address of a remote.
  /^\.(git|ssh|aws|gnupg|kube)$/,
]
const TEMPLATE = /^\.env\.(example|sample|template|dist)$/

export function isSecret(path: string): boolean {
  return path.toLowerCase().split('/').some(name => !TEMPLATE.test(name) && SECRET_NAMES.some(pattern => pattern.test(name)))
}

export class Workspace {
  private constructor(readonly root: string, private readonly allowSecretFiles: boolean) {}

  static async open(root: string, allowSecretFiles: boolean): Promise<Workspace> {
    return new Workspace(await realpath(root), allowSecretFiles)
  }

  hides(path: string): boolean {
    return !this.allowSecretFiles && isSecret(path)
  }

  /** Where a path of the model leads. Fails for one that leaves the workspace, also through a link, or is protected. */
  async locate(input: string): Promise<Target> {
    const asked = resolve(this.root, input)
    // Before the disk is asked, so that nothing tells whether a file outside exists.
    const askedPath = this.inside(asked)
    if (askedPath === undefined) throw new ToolFailure(MSG.outside(input))
    if (this.hides(askedPath)) throw new ToolFailure(MSG.protectedFile(input))
    let full: string
    try { full = await realpath(asked) } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      throw new ToolFailure(code === 'ENOENT' || code === 'ENOTDIR' ? MSG.missing(input) : MSG.unreadable(input))
    }
    const path = this.inside(full)
    if (path === undefined) throw new ToolFailure(MSG.outside(input))
    if (this.hides(path)) throw new ToolFailure(MSG.protectedFile(input))
    return { full, path }
  }

  private inside(full: string): string | undefined {
    const path = relative(this.root, full)
    return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path) ? undefined : path.split(sep).join('/')
  }
}
