import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'
import { codingTools } from '@turnweave/coding'

const ai = createGateway({
  model: process.env.MODEL,
  provider: new ChatCompletionsAdapter({
    endpoint: process.env.CHAT_COMPLETIONS_URL,
    ...(process.env.MODEL_KEY && { apiKey: process.env.MODEL_KEY }),
  }),
  instructions: 'Bạn trả lời câu hỏi về codebase. Dùng tool để đọc code trước khi trả lời, và nêu tên file.',
  tools: codingTools({ workspaceRoot: process.cwd() }),
  limits: { maxRounds: 30, maxToolCalls: 100, deadlineMs: 300_000 },
})

for await (const event of ai.stream(process.argv[2] ?? 'Dự án này làm gì?', undefined)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  if (event.type === 'tool-result') console.error(`· ${event.name}`, event.data ?? 'lỗi')
}
