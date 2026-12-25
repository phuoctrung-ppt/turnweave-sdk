import { expect } from 'vitest'
import { OpenAIResponsesAdapter } from './openai-responses.js'
import { nativeContract } from './native-contract.test-support.js'

nativeContract({
  protocol: 'openai-responses', endpoint: 'https://openai.example/v1/responses', authHeader: 'authorization',
  create: () => new OpenAIResponsesAdapter({ endpoint: 'https://openai.example/v1/responses', apiKey: 't09-secret-key' }),
  assertBody: body => {
    expect(body).toMatchObject({ model: 'exact-model', stream: true, store: false, include: ['reasoning.encrypted_content'],
      input: [{ role: 'system', content: 'system rules' }, { role: 'user', content: 'hello' }],
      tools: [{ type: 'function', name: 'list_dir', parameters: { type: 'object' } }],
    })
  },
  assertReplay: (body, opaque) => expect(body.input.slice(2)).toEqual([
    ...(opaque as unknown[]),
    { type: 'function_call_output', call_id: 'call-1', output: 'first result' },
    { type: 'function_call_output', call_id: 'call-2', output: 'second result' },
  ]),
})
