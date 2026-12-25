import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'

const ai = createGateway({
  model: process.env.MODEL,
  provider: new ChatCompletionsAdapter({
    endpoint: process.env.CHAT_COMPLETIONS_URL,
    apiKey: process.env.MODEL_KEY, // omit if the endpoint needs no key
  }),
  instructions: 'Keep your answers short.',
})

for await (const event of ai.stream('Hello', undefined)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
}
