import { defineConfig } from 'vitest/config'

// Talks to a real model. See packages/gateway/test/live.
export default defineConfig({
  resolve: { conditions: ['development'] },
  ssr: { resolve: { conditions: ['development'] } },
  test: { include: ['packages/gateway/test/live/**/*.live.ts'], testTimeout: 110_000, maxConcurrency: 4 },
})
