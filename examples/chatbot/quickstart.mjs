import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'

const ai = createGateway({
  model: process.env.MODEL,
  provider: new ChatCompletionsAdapter({
    endpoint: process.env.CHAT_COMPLETIONS_URL,
    apiKey: process.env.MODEL_KEY, // bỏ dòng này nếu endpoint không cần khóa
  }),
  instructions: 'Trả lời ngắn gọn bằng tiếng Việt.',
})

for await (const event of ai.stream('Xin chào', undefined)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
}
