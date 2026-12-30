# Kế hoạch refactor Turnweave SDK: Gateway, Coding và MCP

- Ngày lập: 2026-12-30
- Trạng thái: Đã triển khai phần tách mã; còn các mục kiểm chứng/PR chưa hoàn tất (xem ghi chú cuối mục 3)
- Phạm vi: `packages/gateway`, `packages/coding`, `packages/mcp` và test liên quan
- Mốc tham chiếu: SDK 0.2.0. Các số dòng dưới đây trỏ tới mã nguồn trước refactor.

## 1. Mục tiêu và giới hạn

Tách phần điều phối lượt chạy (turn) khỏi xử lý phản hồi model, quản lý bằng chứng và thực thi tool. Sau đợt này, có thể thay đổi cách xác minh một tiêu chí mà không phải sửa luồng retry, duyệt tool hay khôi phục checkpoint.

**Ưu tiên Gateway trước.** Hoàn thành giai đoạn 0–4 rồi đánh giá lại. Không lấy việc di chuyển thư mục, tách Coding hay MCP làm điều kiện bắt buộc để phát triển Gateway.

Trong đợt refactor này:

- Giữ nguyên public exports, chữ ký TypeScript, giá trị mặc định, prompt, định dạng lỗi và thứ tự event. Không thêm lượt gọi model hay tool.
- Không đổi `RunState` v1/v2, `LoopState`, định dạng checkpoint của Coding hay cách tạo `operationKey`. Không đưa trạng thái riêng của một turn vào biến dùng chung của Gateway.
- Giữ SDK stateless. Gateway chỉ import tương đối trong package; Coding và MCP chỉ dùng API công khai của Gateway. Không thêm runtime dependency. Dùng đuôi `.ts` cho import nội bộ.
- Không thêm Working Memory, Step Scheduler, xác minh theo từng criterion, chọn tool động hoặc thay đổi quyền thực thi. Nếu phát hiện lỗi hiện hữu, ghi nhận và sửa ở PR riêng.
- Tên module mới bên dưới là đề xuất. Chỉ tách khi có trách nhiệm độc lập và cách kiểm thử rõ ràng; không tạo thư mục rỗng hoặc chia file chỉ để giảm số dòng.

Ràng buộc: `CONTRIBUTING.md:24`, `packages/gateway/test/boundary.test.ts:11`, `packages/coding/test/boundary.test.ts:7`.

## 2. Các điểm phụ thuộc cần bảo vệ

| Điểm nối hiện tại | Ảnh hưởng nếu thay đổi | Cách kiểm soát |
|---|---|---|
| `packages/gateway/src/index.ts:1`, `packages/coding/src/index.ts:1`, `packages/mcp/src/index.ts:1` | Ứng dụng và các package có thể không còn import được symbol cũ | Giữ entry point; so sánh exports trước/sau, typecheck examples và kiểm tra gói đã đóng gói. |
| `packages/gateway/src/gateway.ts:414`, `packages/gateway/src/agent/run-state.ts:48` | Resume sai thứ tự, chạy trùng thao tác ghi hoặc mất quyết định đang chờ | Dùng fixture trạng thái cũ đã serialize; kiểm tra chuỗi checkpoint, `pending`, `operationKey` và số lần thực thi. |
| `packages/gateway/src/loop/task.ts:230` → `packages/coding/src/loop.ts:103` | Coding đọc `path` từ 300 ký tự đầu của JSON để phân biệt tài liệu và mã nguồn. Đổi thứ tự hoặc độ dài có thể đổi quyết định chạy test. | Giữ nguyên đoạn trích và cách xử lý khi thiếu `path`. Kiểm tra cả hai trường hợp. Thiết kế metadata ở PR khác. |
| `packages/gateway/src/loop/task.ts:329` → `packages/coding/test/loop.test.ts:46` | Fixture Coding đọc JSON trong prompt xác minh | Giữ nguyên nội dung và thứ tự thông tin trong request. Không sửa fixture chỉ để che khác biệt. |
| `packages/coding/src/loop.ts:47`, `packages/coding/src/profile.ts:170` | Tự chạy lại lệnh có thể khác quyền chạy lệnh thông thường | Dùng chung cách quyết định quyền nhưng giữ recheck không tương tác và không tự duyệt lệnh cần hỏi. |
| `packages/mcp/src/index.ts:80` → `packages/gateway/src/agent/tool-runner.ts:83` | Tool bên ngoài có thể đi sai luồng kiểm soát quyền | Giữ `effect: 'write'` và yêu cầu host cấp quyền, kể cả khi liệt kê tool. |

## 3. Thứ tự triển khai

Mỗi ô là một phần việc có thể review độc lập. Không gộp di chuyển file, sửa hành vi và thay đổi API trong cùng PR. Các đường dẫn ở từng giai đoạn tính từ thư mục package được nêu.

### Giai đoạn 0 — Ghi nhận hành vi hiện tại (bắt buộc)

- [ ] Trên Node.js >= 22, chạy `npm run check` trước khi sửa mã. Ghi commit, phiên bản Node/npm, kết quả và lỗi có sẵn vào PR. Nếu chưa có baseline đáng tin cậy, dừng trước khi tách runtime. Baseline đã chạy trên `8cb5329` (Node v26.4.0, npm 11.17.0, 906 test đạt); **chưa có PR để ghi kết quả vào**.
- [ ] Lập danh sách public exports và kiểm tra các consumer trong ba package cùng `examples/`. Phân biệt API công khai với import trực tiếp từ source trong test.
- [x] Rà soát test đã có, chỉ bổ sung trường hợp còn thiếu. Dùng provider giả lập của `packages/gateway/test/contract/scripted.ts:1`, workspace tạm, MCP fixture cục bộ và dữ liệu giả. Không cần mạng, khóa API hoặc database thật.
- [ ] Ghi lại chuỗi request, event, tool call và checkpoint cho các tình huống ở mục 4. Khi so sánh, chuẩn hóa giá trị ngẫu nhiên nhưng vẫn kiểm tra tính nhất quán giữa các lần resume.

**Hoàn tất khi:** có baseline lặp lại được và test sẽ phát hiện nếu đổi thứ tự event, mất checkpoint hoặc chạy trùng thao tác ghi.

### Giai đoạn 1 — Tách hợp đồng công khai của Gateway (rủi ro thấp)

Package: `packages/gateway`.

- [x] Tách `GatewayEvent` và `GatewayResult` từ `src/gateway.ts:31` sang `src/contracts/events.ts`.
- [x] Tách options, input, output và interface `Gateway` từ `src/gateway.ts:103` sang `src/contracts/gateway.ts`. Giữ nguyên overload của `stream` tại `src/gateway.ts:187`.
- [x] Cập nhật type-only imports, gồm `src/agent/runtime.ts:1`. Giữ các export cũ qua `src/index.ts:14`; không export helper nội bộ mới.

**Hoàn tất khi:** API cũ vẫn typecheck ở Coding, MCP và examples; không có vòng phụ thuộc runtime mới hay thay đổi JS ngoài dự kiến.

### Giai đoạn 2 — Tách adapter Chat Completions (rủi ro cao)

Package: `packages/gateway`. Giữ `ChatCompletionsAdapter` tại `src/providers/chat-completions.ts`.

- [x] Tách tạo request và chuyển đổi message tại `src/providers/chat-completions.ts:79` và `:225` sang `src/providers/chat/request.ts`.
- [x] Tách chuẩn hóa lỗi HTTP, `Retry-After` và lỗi stream tại `src/providers/chat-completions.ts:377` sang `src/providers/chat/errors.ts`. Giữ che thông tin nhạy cảm ở mọi nhánh lỗi.
- [x] Tách xử lý SSE tại `src/providers/chat-completions.ts:116` sang `src/providers/chat/stream.ts`. Trạng thái ghép tool delta, usage và `providerState` phải thuộc từng request.

**Hoàn tất khi:** cùng input cho cùng request HTTP và chuỗi `ModelEvent`, kể cả khi stream bị cắt, bị hủy, tool arguments chia nhiều phần hoặc provider yêu cầu tiếp nối reasoning. Không đưa retry của Gateway vào adapter.

### Giai đoạn 3 — Tách trách nhiệm của Task (rủi ro cao)

Package: `packages/gateway`. Giữ `Task` làm điểm điều phối, chưa thay đổi `src/loop/loop.ts:20` hoặc `:117`.

- [x] Tách kiểm tra yêu cầu và verdict từ `src/loop/task.ts:78`, `:116`, `:279` sang `src/loop/verification.ts`. Tách đúng logic cũ, không bổ sung quan hệ criterion–evidence trong PR này.
- [x] Tách tạo request từ `src/loop/task.ts:307` sang `src/loop/requests.ts`. Giữ prompt nội bộ ngoài lịch sử trả cho host.
- [x] Tách ghi nhận và vô hiệu hóa evidence tại `src/loop/task.ts:149` sang `src/loop/evidence.ts`; tách theo dõi lặp và cảnh báo tại `:239` sang `src/loop/progress.ts`. Mỗi phần chỉ cập nhật các trường trạng thái đã xác định.
- [x] Giữ `missingCheck`, `recheck` và việc reset trạng thái sau thay đổi nhất quán với `src/loop/task.ts:130`. Chỉ tách `checks.ts` nếu không tạo thêm nguồn trạng thái thứ hai.
- [x] Nếu cần tái sử dụng, tách bộ đọc JSON từ `src/loop/protocol.ts:30`. Không dùng cơ chế sửa JSON của control phase để tự sửa arguments cho write tool.

**Hoàn tất khi:** verdict, evidence, cảnh báo, recheck và hành vi resume giữ nguyên. Test của cả Gateway và Coding đều chạy với prompt cũ.

### Giai đoạn 4 — Tách runtime một turn (rủi ro rất cao)

Package: `packages/gateway`. Thực hiện theo thứ tự dưới đây, mỗi bước có test riêng. `createGateway()` tiếp tục là public factory.

- [x] Tách `readReply` và `requestReply` tại `src/gateway.ts:231` sang `src/runtime/model-request.ts`. Bảo toàn quy tắc chỉ retry khi chưa phát event ra ngoài, đóng iterator và chuyển tiếp abort.
- [x] Tách logic tóm tắt tại `src/gateway.ts:301` và rút gọn lịch sử tại `:385`. Giữ khác biệt giữa `compact()` chủ động và tự rút gọn khi tóm tắt thất bại.
- [x] Khoanh vùng trạng thái riêng mỗi turn từ `src/gateway.ts:360`: messages, task, rounds, toolCalls, usage, seen và token estimate. Phân biệt trạng thái tạm khi chạy với `RunState` lưu được thành JSON.
- [x] Tách tạo snapshot tại `src/gateway.ts:414`, sau đó điều phối `settle`/`act` tại `:428` và `:508` sang `src/runtime/tool-dispatch.ts`. Tiếp tục dùng `src/agent/tool-runner.ts:27` cho validation, authorization và execution.
- [x] Tách xử lý phase tại `src/gateway.ts:547` sang `src/loop/controller.ts`. Bảo toàn `listen()` tại `:528`, cập nhật contract, giới hạn round và đường chạy không bật `loop`.
- [x] Đưa phần điều phối còn lại vào `src/runtime/turn.ts` nếu giúp làm rõ vòng đời turn. Không truyền cả Gateway vào mọi helper chỉ để thay thế closure.

**Hoàn tất khi:** so sánh với baseline không có thay đổi request, event, usage, checkpoint và số lần chạy tool. Hai turn song song trên cùng gateway không chia sẻ trạng thái. Dừng tại đây để đánh giá trước khi mở rộng phạm vi.

### Giai đoạn 5 — Sắp xếp module Gateway nếu cần (rủi ro thấp–trung bình)

Package: `packages/gateway`.

- [x] Cân nhắc chuyển `src/agent/compaction.ts:1`, `context-usage.ts:1` và `history.ts:1` về `src/context/` khi phần quản lý context đã độc lập. **Quyết định:** giữ nguyên, không có lợi ích phụ thuộc cụ thể từ việc di chuyển.
- [x] Chỉ di chuyển `src/agent/tool-call.ts:1`, `tool-result.ts:1`, `tool-runner.ts:1` hoặc `run-state.ts:1` nếu làm rõ hướng phụ thuộc. Một PR di chuyển file chỉ cập nhật vị trí, import và re-export. **Quyết định:** không di chuyển.

**Hoàn tất khi:** không còn import sai đường dẫn, test boundary và kiểm tra package đã đóng gói đều đạt. Bỏ qua nếu không có lợi ích cụ thể.

### Giai đoạn 6 — Coding profile và quyền thực thi (rủi ro cao)

Package: `packages/coding`.

- [x] Giữ `codingAgent()` tại `src/profile.ts:72`. Tách đăng ký tool tại `:110`, xây dựng instructions tại `:161` và authorization tại `:137`, `:170` thành các module ở root nếu cần. Không để `policy/` phụ thuộc ngược vào `tools/`. **Quyết định:** chỉ tách authorization; tool registration và instructions vẫn ở `profile.ts` vì không cần module riêng.
- [x] Kiểm tra riêng `read_files`, custom tools, quyền theo context và bốn mode `ask`, `auto`, `read-only`, `plan`.
- [x] Sau khi có test tương đương, cân nhắc thay việc dựng cả agent tại `src/loop.ts:47` bằng factory quyết định quyền dùng chung. Giữ điều kiện `recheck` tại `:84` và cách xử lý khi không có shell. **Quyết định:** giữ cách dựng agent hiện tại; phương án thay thế không bảo toàn tập tên tool dùng để kiểm tra rules.

**Hoàn tất khi:** cùng tool, arguments, context và rules cho cùng quyết định; không tăng quyền, bỏ qua yêu cầu duyệt hoặc hỏi duyệt thêm trong recheck.

### Giai đoạn 7 — Coding: lập kế hoạch sửa file và undo (rủi ro rất cao)

Package: `packages/coding`. Tách thành hai PR độc lập.

- [x] `src/tools/file-edit.ts:131` và `:188`: tách `edit-plan.ts` khỏi `edit-write.ts`. Giữ cách tạo diff, kiểm tra SHA trước khi ghi, xử lý CRLF, quyền file, tạo mới độc quyền và thay thế nguyên tử.
- [x] `src/workspace/checkpoints.ts:36`: giữ `Checkpoints` làm API công khai. Tách xử lý lịch sử và khôi phục nếu cần; tái sử dụng `checkpoint-file.ts` và `file-lock.ts`. Không đổi revision, giới hạn dung lượng hay thứ tự undo khi các turn ghi xen kẽ. **Quyết định:** không tách thêm vì khóa, revision và thứ tự undo cần đi cùng nhau.

**Hoàn tất khi:** không ghi đè file thay đổi sau khi duyệt, không mất dữ liệu khi undo có xung đột, vẫn đọc được lịch sử cũ. Checkpoint workspace không được gộp với checkpoint thực thi của Gateway.

### Giai đoạn 8 — Coding: phân tích lệnh (rủi ro rất cao, làm sau cùng trong Coding)

- [x] Ghi nhận quyết định hiện có của `packages/coding/src/policy/guards.ts:74` và `:101` bằng test chuỗi lệnh, không thực thi lệnh nguy hiểm.
- [x] Tách phân tích command tại `:116`, `:168` khỏi phân loại rủi ro tại `:190`, `:273`. Giữ `checkCommand` và `commandsIn` làm điểm gọi cho `packages/coding/src/tools/shell.ts:6` và `packages/coding/src/policy/permissions.ts:5`.

**Hoàn tất khi:** các quyết định từ chối, yêu cầu duyệt và cho phép không thay đổi, kể cả với lệnh lồng nhau hoặc không phân tích được. Không nới quy tắc để test pass.

### Giai đoạn 9 — MCP (tùy chọn, độc lập với Coding)

- [x] Khi có nhu cầu mở rộng MCP, tách cấu hình tại `packages/mcp/src/index.ts:14`, transport tại `:37` và tool adapter tại `:80` thành `config.ts`, `client.ts`, `tool.ts` trong `src/`.
- [x] Giữ `index.ts` xuất `VERSION`, `Server`, `Servers`, `parseServers`, `requestServer`, `mcpTool`. Không đổi cách kiểm tra đường dẫn tuyệt đối, timeout, giới hạn output hay `effect: 'write'`.

**Hoàn tất khi:** fixture cục bộ liệt kê và gọi được tool, bảo toàn lỗi và thông báo cắt kết quả, đóng transport sau thành công, lỗi hoặc hủy. Nếu chưa cần mở rộng, giữ nguyên file hiện tại.

**Ghi chú kiểm chứng còn mở:** Chưa lập bản so sánh public exports/types trước–sau (mục 0.2); lệnh tự động đối chiếu bị chính sách thực thi từ chối, không chạy phương án lách. Chưa ghi trace baseline độc lập cho toàn bộ ma trận mục 4 (mục 0.4); các test hồi quy hiện có và fixture JSON v1 cố định chỉ kiểm tra các trường hợp được nêu trong test. Chưa mở PR nên chưa đáp ứng ghi baseline vào PR (mục 0.1) hoặc hai PR độc lập cho edit/undo (giai đoạn 7). Không đánh dấu các mục đó là hoàn thành.

## 4. Ma trận kiểm thử hồi quy

Các đường dẫn bên dưới là điểm bắt đầu rà soát, không khẳng định mọi tình huống đã được test. Bổ sung phần thiếu trước khi sửa module tương ứng.

| Tình huống cần giữ | Test tham chiếu |
|---|---|
| Event theo thứ tự, retry trước khi phát output, giới hạn và hủy | `packages/gateway/test/contract/stream.test.ts:1`, `packages/gateway/test/contract/retry.test.ts:1`, `packages/gateway/test/contract/limits.test.ts:1` |
| Resume sau approval, client tool, `unknown-outcome`, checkpoint trước/sau ghi | `packages/gateway/test/contract/suspend.test.ts:1`, `packages/gateway/test/contract/checkpoint.test.ts:1`, `packages/gateway/test/contract/tool-control.test.ts:1` |
| Không lộ draft, không bật loop, evidence hết hạn, resume, recheck, hết budget | `packages/gateway/test/contract/loop.test.ts:96`, `:137`, `:207`, `:442`, `:552`, `:619` |
| Tin nhắn bổ sung, lịch sử sau compaction, tool call/result đúng cặp, usage và turn song song | `packages/gateway/test/contract/added-messages.test.ts:1`, `packages/gateway/test/contract/compaction.test.ts:1`, `packages/gateway/test/runtime.test.ts:1` |
| HTTP/SSE, provider state, lỗi và usage | `packages/gateway/test/chat-completions.test.ts:1`, `packages/gateway/test/reasoning.test.ts:1` |
| Phân loại thay đổi tài liệu/code, lệnh kiểm tra và recheck | `packages/coding/test/loop.test.ts:88`, `:108`, `:136` |
| Quyền, mode, lệnh và thao tác file | `packages/coding/test/profile.test.ts:1`, `packages/coding/test/policy/guards.test.ts:1`, `packages/coding/test/tools/shell.test.ts:1`, `packages/coding/test/tools/file-edit.test.ts:1` |
| Undo, xung đột và lịch sử qua nhiều process | `packages/coding/test/checkpoints.test.ts:1`, `packages/coding/test/persistence.test.ts:1` |
| MCP tool, timeout, lỗi, cleanup và output | `packages/mcp/test/server.test.ts:16` |

## 5. Điều kiện merge và rollback

1. Mỗi PR ghi rõ phần tách, consumer chịu ảnh hưởng, test đã chạy và kết quả so với baseline. Khi làm việc, chạy test liên quan; trước khi merge chạy `npm run check` theo `package.json:41` (format, lint, build, typecheck, test và kiểm tra đóng gói). Không cần `test:live` cho refactor thuần túy.
2. Không merge nếu có khác biệt chưa giải thích về public API, quyền, prompt, event, checkpoint, số lượt gọi model/tool hay kết quả ghi file. Không cập nhật snapshot để chấp nhận khác biệt ngoài phạm vi.
3. Nếu phát hiện regression, dừng bước tiếp theo, thêm test tái hiện và hoàn tác PR gây lỗi theo thứ tự ngược phụ thuộc. Không xóa checkpoint hoặc chạy lại write tool có kết quả chưa xác định để khôi phục.
4. Khi hoàn thành giai đoạn 4, quyết định có tiếp tục 5–9 hay không dựa trên nhu cầu thực tế. Lập kế hoạch riêng cho thay đổi hành vi và benchmark model, bắt đầu từ xác minh theo tiêu chí và metadata bằng chứng.
