import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'
import { codingAgent } from '@turnweave/coding'

const ai = createGateway({
  model: process.env.MODEL,
  provider: new ChatCompletionsAdapter({
    endpoint: process.env.CHAT_COMPLETIONS_URL,
    ...(process.env.MODEL_KEY && { apiKey: process.env.MODEL_KEY }),
  }),
  ...codingAgent({ workspaceRoot: process.cwd() }), // không có approve nên chỉ đọc
})

for await (const event of ai.stream(process.argv[2] ?? 'Dự án này làm gì?', undefined)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  if (event.type === 'tool-result') console.error(`· ${event.name}`, event.data ?? 'lỗi')
}
