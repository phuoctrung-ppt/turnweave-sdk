# @turnweave/gateway

Vòng lặp chatbot cho Node.js 22+, TypeScript ESM: stream, tool call và lịch sử hội thoại. Không dependency, không lưu gì giữa hai lượt.

Bản này là **0.1.0-dev**, chưa phát hành. [Hướng dẫn SDK](../../docs/sdk-guide.html) đang viết cho tarball 0.0.1 và sẽ cập nhật khi 0.1 xong.

~~~ts
import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'

const ai = createGateway<{ userId: string }>({
  model: process.env.MODEL!,
  provider: new ChatCompletionsAdapter({ endpoint: process.env.CHAT_COMPLETIONS_URL! }),
  instructions: 'Bạn là trợ lý bán hàng.',
  tools: [],
  onToolError: (error, call) => console.error(call.name, error),
})

const messages = [...history, { role: 'user' as const, content: 'Xin chào' }]
for await (const event of ai.stream({ messages, context: { userId }, signal })) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  if (event.type === 'done') await save(event.messages) // dùng làm history của lượt sau
}
~~~

`ai.run(...)` nhận cùng tham số và trả thẳng sự kiện `done`. `ai.stream('câu hỏi', context, signal)` dùng cho câu hỏi đơn, không có lịch sử.

## Hành vi cần biết

- **`messages` chỉ nhận `user`, `assistant` và `tool`.** System prompt đi qua `instructions`. Lịch sử thiếu cặp tool call và kết quả bị từ chối trước khi gọi model.
- **`done.text`** là câu trả lời của lượt model cuối. Text trước một tool call vẫn được stream, phân biệt bằng `round`.
- **`done.usage`** cộng mọi lượt model. Trường `inputTokens` hoặc `outputTokens` vắng mặt khi có lượt không báo số đó.
- **Tool lỗi không làm hỏng lượt chat.** Tham số sai, tool không tồn tại và handler throw đều được báo cho model, và `tool-result` có `ok: false`. Nội dung exception chỉ tới `onToolError`. Nếu `onToolError` throw thì lượt chat dừng.
- **Stream throw** khi provider lỗi, reply bị cắt, hết `maxRounds` (mặc định 5) hoặc `signal` bị hủy.
- **Chỉ nhận tool đọc.** Handler tự kiểm tra quyền trên từng bản ghi. SDK không ngăn được handler ghi dữ liệu.

Chưa có: override, hook, retry, timeout, phê duyệt, tool ghi. Xem [kế hoạch](../../docs/05-stateless-sdk-plan.md).
