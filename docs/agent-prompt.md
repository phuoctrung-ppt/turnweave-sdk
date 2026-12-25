# Prompt cho coding agent

Chép khối dưới vào agent đang mở ở repo của bạn (Claude Code, Codex, Cursor...), điền phần **Yêu cầu của tôi**, rồi gửi. Agent không cần đọc tài liệu SDK.

Prompt này đúng với **`@turnweave/gateway` 0.0.1**. Task T09 trong [kế hoạch](05-stateless-sdk-plan.md) sẽ cập nhật cho 0.1.

````text
Bạn sẽ tích hợp @turnweave/gateway 0.0.1 vào dự án này để làm chatbot AI.

## Yêu cầu của tôi
- Chatbot dùng để: <mô tả, ví dụ: khách hỏi trạng thái đơn hàng>
- Dữ liệu hoặc service cần tra: <đường dẫn file hoặc tên hàm có sẵn>
- Cách xác thực người dùng hiện tại: <middleware, session, JWT...>
- Nơi lưu lịch sử chat: <bảng hoặc ORM đang dùng>
- Đường dẫn tới gói .tgz: <đường dẫn>

## Trước khi viết code
1. Đọc cấu trúc dự án, framework, cách xác thực và cách test. Dùng lại những gì đang có.
2. Cài gói: npm install <đường dẫn .tgz>. Cần Node.js 22 trở lên và ESM.
3. Đọc node_modules/@turnweave/gateway/dist/gateway.d.ts và dist/providers/chat-completions.d.ts. Nếu khác với prompt này, tin file .d.ts.
4. Nếu phần yêu cầu còn chỗ <...> chưa điền mà dự án không cho câu trả lời, hỏi tôi. Không tự bịa service hay bảng dữ liệu.

## API có thật ở 0.0.1
import { createGateway, ChatCompletionsAdapter, ProviderError, ConfigError } from '@turnweave/gateway'

createGateway<Context>({ model, provider, tools?, maxRounds? }).stream(input: string, context, signal?)

- provider: new ChatCompletionsAdapter({ endpoint, apiKey?, headers?, baseUrl? }). endpoint là URL đầy đủ tới chat completions. Bỏ hẳn apiKey nếu không có khóa, vì chuỗi rỗng sẽ báo lỗi.
- tool: { name, description, effect: 'read', inputSchema, execute(input, context, signal): Promise<string> }
- maxRounds mặc định 5, tính cả lượt trả lời cuối.
- Sự kiện: text-delta { text } | tool-call { id, name } | tool-result { id, name } | usage { usage } | done. Lỗi thì iterator throw, không có sự kiện error.
- inputSchema chỉ nhận: type, properties, required, enum, items, additionalProperties, description, title, default. Từ khóa khác báo lỗi khi khởi tạo.

## Những thứ 0.0.1 KHÔNG có
Không có system prompt, lịch sử, lưu phiên, retry, phê duyệt, tool ghi, override hay hook. Đừng gọi API không có trong .d.ts. Hai hàm dưới bù phần cần thiết, hãy chép nguyên:

import type { ModelMessage, ProviderAdapter, ReadTool } from '@turnweave/gateway'
type Turn = { role: 'user' | 'assistant'; content: string }

function withConversation(base: ProviderAdapter, system: string, history: readonly Turn[]): ProviderAdapter {
  const prefix: ModelMessage[] = [{ role: 'system', content: system }, ...history]
  return {
    stream: (request, signal) => base.stream(
      { ...request, maxOutputTokens: 2048, messages: [...prefix, ...request.messages] }, signal),
  }
}

export function safe<C>(tool: ReadTool<C>): ReadTool<C> {
  return {
    ...tool,
    async execute(input, ctx, signal) {
      try { return await tool.execute(input, ctx, signal) } catch (error) {
        if (signal.aborted) throw error
        console.error(`Tool ${tool.name} lỗi`, error)
        return 'Không thực hiện được tra cứu này. Hãy báo người dùng thử lại sau.'
      }
    },
  }
}

Tạo gateway mới cho mỗi lượt chat với provider: withConversation(base, system, history). history chỉ gồm message user và assistant dạng text.

## Quy tắc bắt buộc
1. SDK chỉ chạy ở backend. Khóa model không xuống trình duyệt.
2. Danh tính lấy từ phiên đã xác thực và truyền qua context. Không lấy tenantId hay userId từ body hoặc từ tham số do model tạo.
3. Tool tự kiểm tra quyền trên từng bản ghi. effect: 'read' không cấp quyền và không chặn được handler ghi dữ liệu.
4. Không đăng ký tool ghi, xóa, gửi hay thanh toán, kể cả khi khai báo nó là 'read'. Nếu yêu cầu cần thao tác ghi, dừng và báo tôi.
5. Bọc mọi tool bằng safe(). Chỉ trả cho model các trường cần để trả lời.
6. Đặt additionalProperties: false và khai báo required cho mọi inputSchema.
7. Khi client ngắt kết nối, hủy AbortSignal đã truyền vào stream.
8. Chỉ lưu lượt chat sau sự kiện done. Khóa hội thoại phải gồm tenant và user.
9. Không đưa message của lỗi xuống người dùng. Ghi log ở server và trả câu thông báo chung.
10. Chỉ import từ '@turnweave/gateway'. Không import đường dẫn con, không dùng @turnweave/coding.

## Kiểm tra trước khi báo xong
Viết test với provider giả, là object có async *stream(request) phát sự kiện, không gọi model thật:
- Câu hỏi cần tra cứu gọi đúng tool và stream được câu trả lời.
- Người dùng tenant A không đọc được dữ liệu tenant B.
- Lượt thứ hai gửi kèm system prompt và lịch sử lượt trước.
- Tool throw thì chat vẫn trả lời, nội dung exception không tới model.
- Hủy signal thì dừng, và lượt đó không được lưu.
Chạy typecheck, lint và test của dự án.

## Khi xong, báo cho tôi
File đã thêm hoặc sửa, biến môi trường cần đặt, lệnh chạy thử, kết quả test thật, và phần chưa làm được.
````
