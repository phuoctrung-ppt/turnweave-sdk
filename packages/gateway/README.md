# @turnweave/gateway

Vòng lặp chatbot cho Node.js 22+, TypeScript ESM: stream, tool call và lịch sử hội thoại. Không dependency, không lưu gì giữa hai lượt.

Bản này là **0.1.0-rc.12**, chưa có trên npm. Cách dùng đầy đủ ở [Hướng dẫn SDK](../../docs/sdk-guide.html).

```ts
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
```

`ai.run(...)` nhận cùng tham số và trả thẳng sự kiện `done`. `ai.stream('câu hỏi', context, signal)` dùng cho câu hỏi đơn, không có lịch sử.

## Kiểm soát tool call

```ts
createGateway<Principal>({
  model,
  provider,
  tools: sharedTools,
  overrides: { read_file: { execute: ({ path }, user) => s3.read(user, String(path)) } },
  beforeTool: async call => ({ arguments: { ...call.arguments, limit: 20 } }),
  authorize: async (call, tool, user) => ((await mayUse(user, call)) ? 'allow' : { deny: 'Bạn chỉ xem được đơn của mình.' }),
  afterTool: async (call, result) => ({ ...result, content: maskCards(result.content) }),
})
```

Thứ tự: kiểm tra tham số → `beforeTool` → kiểm tra lại → `authorize` → chạy tool → `afterTool` → model.

- **`overrides`** thay từng phần của một tool theo tên: `execute`, `description` hoặc `inputSchema`. Tool gốc không bị sửa, nên nhiều gateway dùng chung được.
- **`beforeTool`** trả `{ arguments }` để đổi tham số, `{ output }` để trả lời thay tool, hoặc không trả gì. Tham số mới phải khớp schema.
- **`authorize`** luôn nhận tham số cuối cùng, kể cả khi `beforeTool` trả lời thay. Lý do trong `deny` được gửi cho model. `ask` tạm dừng lượt chat để hỏi người dùng.
- **`afterTool`** nhận kết quả và trả bản thay thế. Trả chuỗi thì bỏ `data`.
- **Hook throw** thì tool không chạy, hoặc kết quả không tới model. Lý do tới `onToolError`, lượt chat vẫn tiếp tục.
- Sửa trực tiếp object `call` không có tác dụng. Lịch sử giữ tham số model đã gửi.

Tool trả chuỗi, hoặc `{ content, data, isError }`. Model chỉ đọc `content`. `data` nằm trong sự kiện `tool-result`, để UI vẽ bảng hay thẻ. `isError: true` báo lỗi nghiệp vụ bằng lời của bạn.

Cấu hình tool sai làm `createGateway` throw `ToolConfigError`, có `tool` và `code`: `invalid_tool`, `duplicate_tool`, `unknown_tool` hoặc `invalid_schema`.

## Chờ người dùng duyệt

```ts
const ai = createGateway<User>({ model, provider, tools, authorize: (call, tool) => (tool.effect === 'write' ? 'ask' : 'allow') })

const result = await ai.run({ messages, context: user })
if (result.type === 'suspended') {
  // Lưu result.messages và result.state (JSON), hiện result.pending cho người dùng, rồi kết thúc request.
}

// Request khác, tiến trình khác cũng được:
await ai.run({ state, decisions: [{ callId, type: 'approve' }], context: user })
```

- Quyết định là `approve`, `reject` (kèm `reason?`), hoặc `result` (kèm `output`) cho tool chạy ở client.
- **Tool không có `execute`** là tool của client: lượt chat dừng với `reason: 'client-tool'` tới khi có `result`.
- **`suspended.messages`** là hội thoại nếu không ai trả lời. Khách hỏi chuyện khác thì đi tiếp với nó và bỏ `state`.
- `authorize` được hỏi lại khi chạy tiếp, và `deny` thắng cả khi đã duyệt. `beforeTool` không chạy lại: tham số đã duyệt là tham số được chạy.
- Các tool call chạy theo thứ tự của model. Call đứng sau một call đang chờ cũng chờ.
- Quyết định sai hoặc `state` hỏng làm SDK throw `TypeError` trước khi chạy bất cứ thứ gì.
- **Giữ `state` ở server, và chỉ cho một request dùng nó**: đọc và xóa trong cùng một lệnh.
- Tiến trình có thể chết khi tool đang ghi: xem [Chống ghi trùng](#chống-ghi-trùng).

Ví dụ đủ: [`examples/chatbot/approval.ts`](../../examples/chatbot/approval.ts).

## Chống ghi trùng

```ts
const pay: Tool<Turn> = {
  /* ... */ effect: 'write',
  execute: (input, turn, signal, { operationKey }) => payments.pay(input, operationKey),
}
const ai = createGateway<Turn>({ model, provider, tools: [pay], authorize, onCheckpoint: (state, turn) => turns.save(turn.id, state) })

// Sau khi server sập, với `state` lưu gần nhất:
const result = await ai.run({ state, decisions: [], context: turn })
// result.pending: [{ id, name, arguments, reason: 'unknown-outcome', operationKey }]
```

- **`onCheckpoint` được đợi khi model gọi tool `write`, rồi ngay trước và sau khi tool đó chạy.** Lưu đè bản cũ. Nhờ lần đầu, tiến trình chết lúc `authorize` đang chờ người dùng thì không phải hỏi model lại. Nó throw thì lượt chat dừng, và tool chưa chạy sẽ không chạy.
- **Tool đang chạy dở không tự chạy lại.** Tra `operationKey` trong hệ thống của bạn rồi gửi `result` (đã ghi), `approve` (chạy lại với cùng key) hoặc `reject` (bỏ, model biết là chưa rõ kết quả).
- **Model lỗi sau khi tool đã ghi** thì chạy tiếp từ `state` như trên, tool không chạy lại.
- **Khách hỏi chuyện khác thay vì chạy tiếp:** `messages: [...conversationOf(state), câu_hỏi_mới]`, rồi bỏ `state`. Model biết tool nào đã xong, tool nào chưa rõ kết quả.
- **SDK không tự bảo đảm ghi đúng một lần.** Backend phải từ chối key trùng, và chỉ một request được dùng một `state`.
- Tool quá `toolTimeoutMs` được tính là lỗi, không phải `unknown-outcome`.

Ví dụ đủ: [`examples/chatbot/checkpoint.ts`](../../examples/chatbot/checkpoint.ts).

## Giới hạn và thử lại

```ts
createGateway({ model, provider, limits: { maxRounds: 8, deadlineMs: 120_000 }, retry: { maxRetries: 3 } })
```

| `limits`             | Mặc định       | Khi vượt                                                               |
| -------------------- | -------------- | ---------------------------------------------------------------------- |
| `maxRounds`          | 5              | Throw `LimitError`                                                     |
| `maxToolCalls`       | 20             | Throw `LimitError`, không tool nào của reply đó chạy                   |
| `maxOutputTokens`    | Theo provider  | Throw `LimitError`                                                     |
| `deadlineMs`         | Không giới hạn | Throw `LimitError`                                                     |
| `toolTimeoutMs`      | 30000          | Tool lỗi, chat tiếp tục. SDK không chờ thêm kể cả khi tool lờ `signal` |
| `maxToolOutputBytes` | 32768          | Cắt sau `afterTool`, và ghi rõ là đã cắt                               |

`retry` mặc định thử lại 2 lần cho mỗi lần gọi model, chờ 500 ms rồi gấp đôi, tối đa 8 giây. Chỉ thử lại lỗi tạm thời và khi chưa phát gì của reply đó. `retry: false` để tắt.

## Hội thoại dài

```ts
createGateway({ model, provider, compaction: { maxInputTokens: 100_000 } }) // khoảng 80% cửa sổ ngữ cảnh của model
```

Mặc định tắt: lịch sử được gửi nguyên vẹn. Khi bật, trước mỗi lần gọi model mà yêu cầu vượt `maxInputTokens`, SDK:

1. Thay kết quả dài của các tool call cũ bằng một ghi chú.
2. Nếu vẫn còn hơn một nửa mức đó, nhờ model tóm tắt phần cũ.

Câu hỏi đang trả lời và các bước mới nhất luôn giữ nguyên văn. Số token là ước lượng, và được chỉnh theo số provider báo.

- **`done.messages` là bản đã rút gọn.** Lưu nó cho lượt sau như thường. Muốn hiện đủ hội thoại cho người dùng thì tự lưu một bản riêng.
- Sự kiện `compaction` có `summarized`, `beforeTokens`, `afterTokens`. Token của lần tóm tắt được cộng vào `done.usage`, nhưng không tính vào `maxRounds`.
- Tóm tắt lỗi thì lượt chat vẫn đi tiếp, không thử tóm tắt lại trong lượt đó.
- `maxInputTokens` nhận cả hàm `(context) => number | undefined`. `undefined` là tắt cho lượt đó.

`await ai.compact({ messages, focus?, signal? })` tóm tắt ngay giữa hai lượt, không cần bật `compaction`. Nó trả `{ messages, summarized, beforeTokens, afterTokens, usage }`, và throw khi model lỗi.

`await ai.contextUsage({ messages, context, totalTokens? })` cho biết cái gì đang chiếm ngữ cảnh: `instructions`, `toolDefinitions` (kèm từng tool trong `tools`), `bytesPerToken` để tự tính một đoạn văn bản, `conversation`, `toolCalls`, `toolResults` và `total`. Hàm này không gọi model. Truyền `totalTokens` là input cộng output provider báo ở lần gọi gần nhất thì `total` đúng bằng số đó. Tỷ lệ giữa các phần luôn là ước lượng theo kích thước.

## Hành vi cần biết

- **`messages` chỉ nhận `user`, `assistant` và `tool`.** System prompt đi qua `instructions`. Lịch sử thiếu cặp tool call và kết quả bị từ chối trước khi gọi model.
- **`done.text`** là câu trả lời của lượt model cuối. Text trước một tool call vẫn được stream, phân biệt bằng `round`.
- **`done.usage`** cộng mọi lượt model. Trường `inputTokens` hoặc `outputTokens` vắng mặt khi có lượt không báo số đó.
- **Tool lỗi không làm hỏng lượt chat.** Tham số sai, tool không tồn tại và handler throw đều được báo cho model, và `tool-result` có `ok: false`. Nội dung exception chỉ tới `onToolError`. Nếu `onToolError` throw thì lượt chat dừng.
- **Stream throw** khi provider lỗi, vượt giới hạn của lượt hoặc `signal` bị hủy.
- **Model có suy nghĩ** (`reasoning_content`, như DeepSeek): phần suy nghĩ nằm trong `providerState` của `messages` và được gửi lại cho đúng endpoint đó. Lưu `messages` nguyên vẹn.
- **Schema** nhận những gì Zod 4 xuất ra cho object thường. `$ref`, `allOf` và từ khóa lạ báo lỗi khi khởi tạo. `default` không được tự điền.
- **Tool ghi phải khai `effect: 'write'`** và cần có `authorize`. Handler tự kiểm tra quyền trên từng bản ghi. SDK không kiểm được lời khai.

## API runtime

- `boundedProvider(adapter, capabilities, firstMs, idleMs)` giới hạn thời gian chờ sự kiện đầu và giữa hai sự kiện. Thời gian bạn xử lý một sự kiện không bị tính. Adapter cần xử lý AbortSignal để giải phóng kết nối.
- `RoundUsage` nhận snapshot qua `observe` và chuyển round bằng `nextRound`. Dùng usage của sự kiện done làm tổng cuối cùng.
- `streamContinuations(ai, { messages, context, signal, state? }, decide)` đọc một lượt qua mọi lần tạm dừng, cho ứng dụng có người dùng ngồi sẵn như terminal. `decide(event)` nhận sự kiện `suspended` và trả danh sách quyết định. Trả mảng rỗng thì sự kiện tới tay bạn và lượt kết thúc. Truyền `state` để chạy tiếp lượt đã lưu.
- `runSubagent` tạo lượt riêng với context do ứng dụng cấp. Caller quyết định quyền và ngân sách.
- `promptImage` tạo metadata và base64 từ ảnh đã mã hóa bằng Web Crypto và Web APIs.

Khi thiếu dữ liệu một round, `minimumInputTokens` và `minimumOutputTokens` lưu phần đã báo. Các trường inputTokens và outputTokens chỉ có giá trị khi đủ số liệu. `imageTokens` ước tính mỗi mảnh 32 × 32 pixel là một token, tối đa 4096 token mỗi ảnh. Đây là mức dự trù cho context và compaction. Provider vẫn quyết định tổng thực tế.
