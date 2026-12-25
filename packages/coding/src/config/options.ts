import { ConfigError } from '@turnweave/gateway'
import { CONFIG } from '../messages/config.ts'

/** Of the user to a question. `deny`: no, with a reason for the model. */
export type Answer = boolean | { deny: string }

export interface WorkspaceOptions<C> {
  /** The directory that the tools can see, or how to find it for whoever asks. Nothing outside is touched, also not through links. */
  workspaceRoot: string | ((context: C) => string | Promise<string>)
  /**
   * Opens files that usually hold secrets, such as .env, private keys and .git. What a tool reads goes to the provider of the model.
   * Default: false.
   */
  allowSecretFiles?: boolean
}

const LEAST_OUTPUT_BYTES = 1_000

export function checkOutputBytes(bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < LEAST_OUTPUT_BYTES) throw new ConfigError(CONFIG.outputBytes(LEAST_OUTPUT_BYTES))
}
