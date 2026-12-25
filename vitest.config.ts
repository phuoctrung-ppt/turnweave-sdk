import { configDefaults, defineConfig } from 'vitest/config'

const development = { resolve: { conditions: ['development'] }, ssr: { resolve: { conditions: ['development'] } } }
// .claude/worktrees holds full checkouts of other branches; running their suites
// doubles the load and tests code that is not this working tree.
const exclude = [...configDefaults.exclude, '.claude/**']

export default defineConfig({
  ...development,
  test: {
    exclude,
    projects: [
      { ...development, test: { name: 'gateway', include: ['packages/gateway/test/*.test.ts'] } },
      { ...development, test: { name: 'cli', include: ['apps/cli/src/**/*.test.{ts,tsx}', 'tests/**/*.test.ts'], exclude, setupFiles: ['./apps/cli/src/test-setup.ts'] } },
      { ...development, test: { name: 'coding', root: './packages/coding', include: ['src/**/*.test.{ts,tsx}'], exclude, setupFiles: ['./src/test-setup.ts'] } },
    ],
  },
})
