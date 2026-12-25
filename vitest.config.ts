import { defineConfig } from 'vitest/config'

// The package resolves to its sources, so tests need no build.
const development = { resolve: { conditions: ['development'] }, ssr: { resolve: { conditions: ['development'] } } }

export default defineConfig({
  ...development,
  test: {
    projects: [
      { ...development, test: { name: 'mcp', include: ['packages/mcp/test/**/*.test.ts'] } },
      { ...development, test: { name: 'gateway', include: ['packages/gateway/test/**/*.test.ts'] } },
      { ...development, test: { name: 'coding', include: ['packages/coding/test/**/*.test.ts'] } },
      { ...development, test: { name: 'examples', include: ['examples/**/*.test.ts'] } },
    ],
  },
})
