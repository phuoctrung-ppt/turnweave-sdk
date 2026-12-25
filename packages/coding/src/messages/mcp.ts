/**
 * MCP connection, authentication and bridge errors. Parameterized messages
 * are functions.
 */
export const MCP_MESSAGES = {
  invalidEnvName:
    'Invalid MCP environment variable name. Use a variable name instead of a direct credential.',
  credentialReadFailed: (name: string) =>
    `Could not read the MCP credential. Check environment variable ${name} and reconnect.`,
  authRejected: (tokenEnv?: string) =>
    `MCP rejected authentication or access. Check ${tokenEnv ?? 'the server credential'} and the token permissions, then reconnect.`,
  timeout: 'The MCP connection timed out. Check the server or increase timeoutMs, then reconnect.',
  connectionLost:
    'Could not keep the MCP connection alive. Check the server, launch command or endpoint, then reconnect.',
  sessionClosed: 'The MCP session is closed. Create a new session to connect.',
  alreadyRegistered: 'The MCP server is already registered. Use reconnect to connect again.',
  notRegistered: 'The MCP server is not registered. Call connect first.',
  connecting: 'The MCP server is connecting. Wait for the current operation to finish.',
  untrusted:
    'The MCP server is not trusted. Check the configuration and grant trust before connecting.',
  connectionClosed: 'The MCP connection closed. Check the server and reconnect.',
  cancelled: 'The MCP connection was cancelled with the session.',
  invalidConfig:
    'Invalid MCP configuration. Check the id, transport, endpoint/command and timeoutMs.',
  processExitUnconfirmed:
    'Could not confirm the MCP process exited. Check the process before reconnecting.',
  processStillRunning:
    'The MCP process did not exit within the timeout. Check the process before reconnecting.',
  notConnected: (serverId: string) => `MCP server "${serverId}" is not connected`,
  toolFailed: 'The MCP tool returned an error',
} as const
