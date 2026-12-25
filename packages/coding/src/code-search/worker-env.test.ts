import { expect, it } from 'vitest'
import { workerEnv } from './worker-env.js'

it('passes proxy and temp settings but never provider credentials', () => {
  const env = workerEnv({ PATH: '/bin', HOME: '/h', HTTPS_PROXY: 'http://proxy', TMPDIR: '/tmp/x', ANTHROPIC_API_KEY: 'secret', OPENAI_API_KEY: 'secret', NODE_OPTIONS: '--require x' })
  expect(env).toEqual({ PATH: '/bin', HOME: '/h', HTTPS_PROXY: 'http://proxy', TMPDIR: '/tmp/x' })
})
