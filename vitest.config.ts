import { defineConfig } from 'vitest/config'

// The package resolves to its sources, so tests need no build.
const fromSource = { resolve: { conditions: ['turnweave-source'] }, ssr: { resolve: { conditions: ['turnweave-source'] } } }

export default defineConfig({
  ...fromSource,
  test: {
    projects: [
      { ...fromSource, test: { name: 'mcp', include: ['packages/mcp/test/**/*.test.ts'] } },
      { ...fromSource, test: { name: 'gateway', include: ['packages/gateway/test/**/*.test.ts'] } },
      { ...fromSource, test: { name: 'coding', include: ['packages/coding/test/**/*.test.ts'] } },
      { ...fromSource, test: { name: 'examples', include: ['examples/**/*.test.ts'] } },
    ],
  },
})
