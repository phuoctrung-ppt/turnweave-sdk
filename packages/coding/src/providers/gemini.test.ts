import { expect } from 'vitest'
import { GeminiAdapter } from './gemini.js'
import { nativeContract } from './native-contract.test-support.js'

nativeContract({
  protocol: 'gemini', endpoint: 'https://gemini.example/v1beta/models/exact-model:streamGenerateContent?alt=sse', authHeader: 'x-goog-api-key',
  create: () => new GeminiAdapter({ endpoint: 'https://gemini.example/v1beta/models/{model}:streamGenerateContent?alt=sse', apiKey: 't09-secret-key' }),
  assertBody: body => expect(body).toMatchObject({ systemInstruction: { parts: [{ text: 'system rules' }] },
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    tools: [{ functionDeclarations: [{ name: 'list_dir', parametersJsonSchema: { type: 'object' } }] }],
  }),
  assertReplay: (body, opaque) => expect(body.contents.slice(1)).toEqual([
    opaque,
    { role: 'user', parts: [
      { functionResponse: { id: 'call-1', name: 'list_dir', response: { output: 'first result' } } },
      { functionResponse: { id: 'call-2', name: 'list_dir', response: { output: 'second result' } } },
    ] },
  ]),
})
