import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'
import { codingAgent } from '@turnweave/coding'

const ai = createGateway({
  model: process.env.MODEL,
  provider: new ChatCompletionsAdapter({
    endpoint: process.env.CHAT_COMPLETIONS_URL,
    ...(process.env.MODEL_KEY && { apiKey: process.env.MODEL_KEY }),
  }),
  ...codingAgent({ workspaceRoot: process.cwd() }), // read-only, because there is no approve
})

for await (const event of ai.stream(process.argv[2] ?? 'What does this project do?', undefined)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  if (event.type === 'tool-result') console.error(`· ${event.name}`, event.data ?? 'failed')
}
