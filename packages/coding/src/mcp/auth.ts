import { MCP_MESSAGES as MSG } from '../messages/mcp.js'
import { InsufficientScopeError, SdkError, SdkErrorCode, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client'
import { resolveSecret } from '../config/secrets.js'

export type McpErrorCode = 'config' | 'auth' | 'untrusted' | 'timeout' | 'cancelled' | 'closed' | 'busy' | 'connection'

/** Only host-authored messages cross the UI/log boundary; never retain raw SDK errors or causes. */
export class McpConnectionError extends Error {
  constructor(readonly code: McpErrorCode, message: string) {
    super(message)
    this.name = 'McpConnectionError'
  }
}

export function resolveMcpSecret(env: NodeJS.ProcessEnv, name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new McpConnectionError('config', MSG.invalidEnvName)
  }
  try {
    const value = resolveSecret(env, name)
    if (/[\r\n\0]/.test(value)) throw new Error('Invalid credential')
    return value
  } catch {
    throw new McpConnectionError('auth', MSG.credentialReadFailed(name))
  }
}

export function connectionError(error: unknown, tokenEnv?: string): McpConnectionError {
  if (error instanceof McpConnectionError) return error
  if (error instanceof UnauthorizedError || error instanceof InsufficientScopeError
    || (error instanceof SdkHttpError && (error.status === 401 || error.status === 403))) {
    return new McpConnectionError('auth', MSG.authRejected(tokenEnv))
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    return new McpConnectionError('timeout', MSG.timeout)
  }
  return new McpConnectionError('connection', MSG.connectionLost)
}
