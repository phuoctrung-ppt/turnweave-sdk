export const CONFIG_MESSAGES = {
  invalidNumber: (name: string, least: number, most: number) => `${name} must be a whole number from ${least} to ${most}`,
} as const
