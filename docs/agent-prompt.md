# Prompt cho coding agent

Chép khối dưới vào agent đang mở ở repo của bạn (Claude Code, Codex, Cursor...), điền phần **Yêu cầu của tôi**, rồi gửi. Agent không cần đọc tài liệu SDK.

Prompt này đúng với **`@turnweave/gateway` 0.1.0-rc.11**.

````text
Bạn sẽ tích hợp @turnweave/gateway 0.1.0-rc.11 vào dự án này để làm chatbot AI.

## Yêu cầu của tôi
- Chatbot dùng để: <mô tả, ví dụ: khách hỏi trạng thái đơn hàng>
- Dữ liệu hoặc service cần tra: <đường dẫn file hoặc tên hàm có sẵn>
- Cách xác thực người dùng hiện tại: <middleware, session, JWT...>
- Nơi lưu lịch sử chat: <bảng hoặc ORM đang dùng>
- Đường dẫn tới gói .tgz: <đường dẫn>

## Trước khi viết code
1. Đọc cấu trúc dự án, framework, cách xác thực và cách test. Dùng lại những gì đang có.
2. Cài gói: npm install <đường dẫn .tgz>. Cần Node.js 22 trở lên và ESM.
3. Đọc các file .d.ts trong node_modules/@turnweave/gateway/dist: gateway, tools/tool, config/limits, providers/chat-completions. Nếu khác với prompt này, tin file .d.ts.
4. Nếu phần yêu cầu còn chỗ <...> chưa điền mà dự án không cho câu trả lời, hỏi tôi. Không tự bịa service hay bảng dữ liệu.

## API
import { createGateway, ChatCompletionsAdapter, ProviderError, LimitError, ConfigError, type ModelMessage, type ReadTool } from '@turnweave/gateway'

const ai = createGateway<Context>({
  model, provider,
  instructions,   // system prompt: chuỗi, hoặc (context) => chuỗi
  tools, overrides,
  beforeTool, authorize, afterTool, onToolError, onCheckpoint,
  limits, retry, compaction,
})
for await (const event of ai.stream({ messages, context, signal })) { ... }
const { text, messages, usage } = await ai.run({ messages, context, signal })  // khi không cần stream

- Tạo gateway một lần khi khởi động rồi dùng chung. SDK không giữ gì giữa hai lượt.
- provider: new ChatCompletionsAdapter({ endpoint, apiKey?, headers?, baseUrl? }). endpoint là URL đầy đủ tới chat completions. Bỏ hẳn apiKey nếu không có khóa, vì chuỗi rỗng sẽ báo lỗi.
- messages: ModelMessage[] kết thúc bằng câu hỏi mới { role: 'user', content }. Không được chứa message system.
- Lịch sử: lưu nguyên event.messages của sự kiện done, gồm cả providerState, lượt sau truyền lại kèm câu hỏi mới. Khi cần cắt bớt, chỉ cắt ngay trước một message user, để không tách tool call khỏi kết quả của nó.
- tool: { name, description, effect: 'read' | 'write', inputSchema, execute(input, context, signal) }. execute trả Promise của chuỗi, hoặc { content, data?, isError? }. Model chỉ đọc content. data đi kèm sự kiện tool-result cho giao diện.
- inputSchema: JSON Schema, gồm type, properties, required, additionalProperties, items, enum, const, anyOf, oneOf, pattern và các giới hạn min/max. Không có $ref, allOf. SDK không tự điền default.
- Sự kiện: text-delta { text, round } | tool-call { id, name } | tool-result { id, name, ok, data? } | usage { usage } | done { text, messages, usage } | suspended { text, messages, usage, state, pending }. Lượt chat kết thúc bằng done hoặc suspended. Lỗi thì iterator throw, không có sự kiện error.
- Tool throw, quá giờ hoặc bị gọi sai tham số: SDK tự báo cho model và chat tiếp tục. Lý do thật chỉ tới onToolError(error, call, context).
- authorize(call, tool, context, signal) trả 'allow', 'ask' hoặc { deny: 'lý do cho model' }.
- 'ask' tạm dừng lượt chat: kết quả là suspended thay cho done. pending là danh sách { id, name, arguments, reason }. Lưu messages như bình thường và lưu state (JSON) ở server, gửi pending cho giao diện, rồi kết thúc request. Khi người dùng quyết định, request khác gọi ai.stream hoặc ai.run({ state, decisions, context, signal }), decisions gồm { callId, type: 'approve' } hoặc { callId, type: 'reject', reason? }. Người dùng hỏi chuyện khác thì đi tiếp với messages và xóa state.
- Tool chạy ở trình duyệt: khai báo không có execute. Lượt chat dừng với reason 'client-tool', trả kết quả bằng { callId, type: 'result', output }.
- Tool ghi: execute(input, context, signal, { callId, operationKey }). Lưu operationKey cùng bản ghi, có ràng buộc UNIQUE. onCheckpoint(state, context, signal) được đợi khi model gọi tool 'write', rồi ngay trước và sau khi tool đó chạy; lưu state đè lên bản cũ; nó throw thì tool không chạy và lượt chat dừng. Server sập thì gọi ai.run({ state, decisions: [], context }): tool chạy dở nằm trong pending với reason 'unknown-outcome' và operationKey. Tra key: đã ghi thì gửi { callId, type: 'result', output }, chưa ghi thì { callId, type: 'approve' } để chạy lại với cùng key. Lượt chat xong thì xóa state.
- beforeTool trả { arguments } để đổi tham số, { output } để trả lời thay tool, hoặc không trả gì. afterTool(call, result, context, signal) trả kết quả thay thế.
- overrides: { ten_tool: { execute } } thay một phần của tool có sẵn.
- limits: maxRounds 5, maxToolCalls 20, toolTimeoutMs 30000, maxToolOutputBytes 32768. maxOutputTokens và deadlineMs mặc định không đặt. Vượt giới hạn của cả lượt thì throw LimitError có code.
- compaction: { maxInputTokens } rút gọn hội thoại dài, mặc định tắt. Đặt khoảng 80% cửa sổ ngữ cảnh của model. Khi đó done.messages là bản đã rút gọn, và có thêm sự kiện compaction { summarized, beforeTokens, afterTokens }. Đừng tự viết hàm cắt hay tóm tắt lịch sử.
- retry: mặc định thử lại 2 lần khi model quá tải và chưa có gì được phát. Đừng tự viết thêm retry.

## Bản này KHÔNG có
Lưu hội thoại, và bảo đảm ghi đúng một lần khi backend không chống trùng. Đừng gọi API không có trong .d.ts, đừng tự viết vòng lặp gọi tool.

## Quy tắc bắt buộc
1. SDK chỉ chạy ở backend. Khóa model không xuống trình duyệt.
2. Danh tính lấy từ phiên đã xác thực và truyền qua context. Không lấy tenantId hay userId từ body hoặc từ tham số do model tạo.
3. Tool tự kiểm tra quyền trên từng bản ghi. Tool có thay đổi dữ liệu phải khai effect: 'write', và gateway chỉ nhận khi có authorize. Thao tác cần người dùng đồng ý thì authorize trả 'ask'.
4. Chỉ đăng ký tool ghi, xóa, gửi hay thanh toán khi yêu cầu của tôi cần đến. Không bao giờ khai báo chúng là 'read'. Backend của tool ghi phải từ chối operationKey trùng, và gateway phải có onCheckpoint. Nếu dự án chưa có chỗ lưu key, báo tôi.
   state chỉ nằm ở server. Đọc và xóa nó trong một lệnh, để bấm duyệt hai lần chỉ chạy một lần. Chỉ nhận từ trình duyệt mã lượt, callId và đồng ý hay không.
5. Chỉ trả cho model các trường cần để trả lời. Đặt onToolError để ghi log.
6. Đặt additionalProperties: false và khai báo required cho mọi inputSchema.
7. Khi client ngắt kết nối, hủy AbortSignal đã truyền vào stream.
8. Chỉ lưu lượt chat khi có sự kiện done hoặc suspended. Khóa hội thoại phải gồm tenant và user.
9. Không gửi event.messages của done xuống trình duyệt, vì trong đó có kết quả tool. Gửi { type: 'done' } là đủ.
10. Client chỉ gửi câu hỏi mới. Không nhận cả mảng messages từ client.
11. Không đưa message của lỗi xuống người dùng. Ghi log ở server và trả câu thông báo chung.
12. Chỉ import từ '@turnweave/gateway', không import đường dẫn con.

## Kiểm tra trước khi báo xong
Viết test với provider giả, là object có async *stream(request) phát sự kiện, không gọi model thật. Mỗi lượt kết thúc bằng { type: 'end' }. Tool call là { type: 'tool-call-delta', id, name, argumentsDelta }.
- Câu hỏi cần tra cứu gọi đúng tool và stream được câu trả lời.
- Người dùng tenant A không đọc được dữ liệu tenant B.
- Lượt thứ hai gửi kèm system prompt và lịch sử lượt trước.
- Tool throw thì chat vẫn trả lời, nội dung exception không tới model.
- Sự kiện done gửi xuống client không có messages.
- Hủy signal thì dừng, và lượt đó không được lưu.
- Nếu có tool cần duyệt: chưa duyệt thì tool không chạy, duyệt hai lần chỉ chạy một lần, từ chối thì không chạy.
- Nếu có tool ghi: đứt giữa lúc tool chạy rồi chạy tiếp từ state thì không ghi lần hai.
Chạy typecheck, lint và test của dự án.

## Khi xong, báo cho tôi
File đã thêm hoặc sửa, biến môi trường cần đặt, lệnh chạy thử, kết quả test thật, và phần chưa làm được.
````
