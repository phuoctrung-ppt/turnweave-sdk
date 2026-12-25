import { defineConfig } from 'vitest/config'

// Talks to a real model. See test/live in the packages.
export default defineConfig({
  resolve: { conditions: ['turnweave-source'] },
  ssr: { resolve: { conditions: ['turnweave-source'] } },
  test: { include: ['packages/*/test/live/**/*.live.ts'], testTimeout: 110_000, maxConcurrency: 4 },
})
