# 01 · Kiến trúc và lựa chọn

> **Đã thay hướng.** Trang này mô tả hướng cũ. `packages/coding`, `apps/cli` và `tests` đã được gỡ, nên các link tới chúng không còn mở được; code nằm trong commit đầu tiên. Hướng hiện tại: [05 · SDK stateless](05-stateless-sdk-plan.md).

## Tên làm việc

| Tên | Ý nghĩa | Đánh đổi |
|---|---|---|
| **Turnweave** | Nối các lượt model, tool và kết quả thành một lượt ứng dụng có thể theo dõi | Phải hướng dẫn cách viết lần đầu. Dùng scope `@turnweave` nhất quán |
| Relayfold | Gợi ý chuyển tiếp và gom sự kiện | Dễ bị hiểu là proxy thuần |
| Runharbor | Gợi ý nơi vận hành nhiều tác vụ | Dễ khiến người dùng nghĩ cần dịch vụ cloud |

Tên đầu tiên được dùng trong workspace. Một truy vấn npm cho `@turnweave/gateway` trả 404 ở thời điểm khảo sát. Cần xác minh quyền sở hữu scope, nhãn hiệu và tên miền trước khi công bố. Giữ binary `keelson` và đường dẫn cấu hình cũ đến khi có kế hoạch đổi tên riêng.

## Thiết kế ngược từ hai ứng dụng

| Quyết định | Chatbot ERP | CLI coding | Chủ sở hữu |
|---|---|---|---|
| Xác thực và dữ liệu | Tenant, user, DB và order service | Workspace được tin cậy, cấu hình local | Host |
| Tool và hướng dẫn | orders_find, skill lấy từ DB | File, lệnh, AGENTS.md, LSP, Git | Domain và host |
| Giao thức model | Stream delta, usage, tool arguments | Cùng hợp đồng, có thêm ảnh và model-specific state | Gateway |
| Khi nào được gọi tool | Quyền trên từng đơn | Phạm vi file, plan mode, approval | Gateway gọi policy do host tin cậy cung cấp |
| Trạng thái | Stateless hoặc adapter của ERP | JSONL và checkpoint | Gateway định nghĩa hook, host chọn store |
| Xác minh | ERP xác nhận giao dịch, phiên bản dữ liệu | Evidence gắn revision, chạy lại test | Domain cung cấp kiểm tra, gateway chặn công bố khi thiếu |
| Giao diện | Web hoặc backend | Ink, headless JSONL | Host |

## Hướng phụ thuộc

```text
apps/cli (keelson) ──→ packages/coding ──→ packages/gateway
        └─────────────────────────────────────────↑
examples/orders.mjs ──────────────────────────────┘
```

Gateway là thư viện ESM để cài trực tiếp. Không yêu cầu HTTP server hay DB riêng. Máy chủ HTTP sau này là host nữa gọi cùng API. `core` trước mắt là các module bên trong gateway. Tách package core riêng khi có ít nhất hai consumer cần vòng lặp mà không cần lớp public SDK và có phép đo cho thấy lợi ích.

## Đối chiếu mã nguồn và đích đến

| Nguồn ở coding-agent | Trong monorepo mới | Quyết định tiếp theo |
|---|---|---|
| `package.json`, `src/cli`, `src/tui` | [apps/cli](../apps/cli) | CLI sở hữu flags, signal, UI, ánh xạ JSONL và exit code |
| `packages/sdk/src/contracts/model.ts` | [contracts/model.ts](../packages/gateway/src/contracts/model.ts) | Giữ ProviderAdapter.stream và kiểu sự kiện, không trộn UI |
| `providers/chat-completions.ts`, `tools/schema.ts`, một phần `agent/tool-call.ts` | [gateway/src](../packages/gateway/src) | Coding đã tham chiếu qua package. Chuyển test adapter, gộp helper còn trùng và thu gọn export |
| `agent/core.ts`, `loop-*`, `tool-batch.ts`, `tool-executor.ts` | [coding/src/agent](../packages/coding/src/agent) | Tách state machine, budget và dispatcher chung. Giữ kiểm tra code trong coding |
| `session/session.ts`, `sessions/`, `context/` | [coding/src/session](../packages/coding/src/session) | Session hiện kiêm lắp ghép nhiều service. Tách state contract khỏi directory, chọn tường minh store và nguồn context |
| `providers/`, `config/` | [coding/src/providers](../packages/coding/src/providers) | Di chuyển router và adapter trung lập. Host nạp env, file, danh sách endpoint tin cậy |
| `skills/`, `commands/`, `prompts/` | [coding/src/skills](../packages/coding/src/skills) | Provider, catalog, resolve dùng chung. Nội dung skill lập trình và slash command CLI thuộc coding |
| `tools/`, `policy/`, `verification/` | [coding/src/tools](../packages/coding/src/tools) | Phân chia theo trách nhiệm. Quyền và xác minh đến từ host, schema chỉ mô tả |
| `code-search/`, `lsp/`, `workspace/` | [coding/src](../packages/coding/src) | Giữ indexing repo, Git và native dependency ngoài gateway. Tái dùng thuật toán embedding sau khi tách dữ liệu đặc thù code |
| `subagents/`, `mcp/` | [coding/src/subagents](../packages/coding/src/subagents) | Tách cơ chế điều phối khỏi worker Git và connector, không cho con tự nâng quyền |

## Các lựa chọn đã cân nhắc

- **Chuyển theo hợp đồng nhỏ.** Bọc nguyên SDK cũ sẽ đưa mặc định workspace và dependency coding vào ERP. Viết lại tất cả sẽ làm mất các điều kiện dừng, approval và recovery. Bản thử nghiệm tách phần thuần trước. Chi phí là hai vòng lặp tạm thời, có nhiệm vụ xóa đường trùng tại G04 và C03.
- **Một package cài đặt cho developer.** Gateway có một entry, không phụ thuộc coding. Package coding còn wildcard export cho các test cũ. Hạn chế public surface sau khi có lối thay cho fixture, tránh khóa người dùng vào implementation nội bộ.
- **Bắt đầu bằng tool đọc.** Đủ kiểm chứng schema, ghép stream và tenant context. Tool ghi cần lưu bền, kiểm soát trùng lệnh và xác minh sau timeout. Chưa có các điều kiện đó thì không kích hoạt ghi trên gateway.
- **Giữ dữ liệu ở ứng dụng.** Mặc định không tự đọc file hay lưu hội thoại. Host phải chịu trách nhiệm về retention và concurrency. Adapter mẫu và bộ kiểm thử dùng lại giúp giảm công tích hợp.
- **Chọn một domain thứ hai có tiêu chí đúng sai rõ ràng.** ERP tra đơn theo quyền. Domain tiếp theo có thể là nút tra cứu tài liệu có trích nguồn hoặc chuyển bảng giá thành mẫu import. Đo lợi ích trước khi đầu tư marketplace, daemon hoặc quản trị cloud.
