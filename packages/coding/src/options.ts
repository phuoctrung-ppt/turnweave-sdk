export interface WorkspaceOptions<C> {
  /** The directory that the tools can see, or how to find it for whoever asks. Nothing outside is touched, also not through links. */
  workspaceRoot: string | ((context: C) => string | Promise<string>)
  /**
   * Opens files that usually hold secrets, such as .env, private keys and .git. What a tool reads goes to the provider of the model.
   * Default: false.
   */
  allowSecretFiles?: boolean
}
