# 05 · Kế hoạch SDK stateless dùng lại được

**Đích đến:** developer cài một gói, khai báo model và tool của họ, rồi có chatbot stream được mà không tự viết vòng lặp hay xử lý tool call. Ai làm agent coding thì cài thêm một gói tool. SDK không giữ gì giữa hai request.

[Hướng dẫn dùng SDK](index.html) · [Prompt cho agent](agent-prompt.md) · [Backlog cũ](02-backlog.md)

## 1. Quyết định

| | Chốt | Vì sao |
|---|---|---|
| **Q1. Phần coding** | Đã gỡ `packages/coding` và `apps/cli` khỏi turnweave. Tool coding sẽ lấy từ `@keelson/coding` hiện tại của `coding-agent` | Hai thư mục chụp từ commit `f57664b`. Từ đó `coding-agent` đã thêm 220 commit và tự tách xong SDK với coding |
| **Q2. CLI Keelson** | Ở lại `coding-agent` với vòng lặp có xác minh | Theo sau Q1. CLI cần kiểm chứng, worktree và subagent, còn chatbot cần gọn và stream ngay. Đổi lại là duy trì hai vòng lặp. **T17 đã đưa phần kiểm chứng vào gateway** dưới dạng tùy chọn |

**Tiến độ:** xong T01–T09, tức đủ phạm vi bản 0.1, và T13–T15. Còn các điều kiện phát hành ở mục 7.

## 2. Đang có gì

`packages/gateway` là điểm xuất phát: nhỏ, không dependency, không ghi file, stream ngay từ ký tự đầu. Bảng dưới so bản 0.0.1 với việc cần làm.

| Người dùng cần | 0.0.1 | Việc cần làm |
|---|---|---|
| Vòng lặp model → tool → model | Có | Giữ |
| Stream | Có | Xong ở T04: `round` cho UI phân biệt lời dẫn và câu trả lời |
| Nhiều lượt chat, system prompt | Chỉ nhận một chuỗi, phải bọc provider | Xong ở T04 |
| Tool lỗi, model gửi sai tham số | Dừng cả stream | Xong ở T05 |
| Override, chặn và sửa tool call | Tự thay trong mảng | Xong ở T06, T07 |
| Retry, timeout, giới hạn output | Chỉ có `maxRounds` | Xong ở T08 |
| Tool ghi, phê duyệt, tool chạy ở client | Có | T10, T11 |
| Provider ngoài Chat Completions | Không | T12 (backlog) |
| Tool coding cài riêng | Không | T13–T15 |

## 3. Kiến trúc

```text
chatbot / ERP / SaaS ──────────────→ @turnweave/gateway   (0 dependency)
agent coding ──→ @turnweave/coding ──→ @turnweave/gateway
Keelson CLI ───→ @keelson/sdk + @keelson/coding           (repo coding-agent)
```

| Phần | SDK lo | Ứng dụng lo |
|---|---|---|
| Hội thoại | Ghép message, cặp tool call và kết quả | Lưu, cắt bớt, xóa |
| Tool | Kiểm tra tham số, gọi, giới hạn, trả lỗi cho model | Logic, quyền trên từng bản ghi |
| Phê duyệt | Dừng run, trả `state` JSON, chạy tiếp | Lưu `state`, xác định ai được duyệt |
| Danh tính | Chuyển nguyên `context` cho handler, không đưa vào model | Xác thực |

**Stateless nghĩa là:** mọi thứ cần để chạy tiếp nằm trong tham số. SDK không có store, không đọc file, biến môi trường hay `AGENTS.md`. Tạo `gateway` một lần rồi dùng chung cho mọi người dùng cũng không lẫn dữ liệu.

## 4. Hợp đồng đích

Khối dưới đã qua `tsc --strict` với kiểu của 0.0.1, nhưng **mới triển khai một phần**: `instructions`, `messages`, `run()`, `round`, `ok`, `data`, `done`, `overrides`, các hook tool, `onToolError`, `limits` và `retry`. Vượt giới hạn của lượt thì throw `LimitError`. Bản đã có truyền thêm `signal` cho hook, `afterTool` nhận `{ content, data, isError }`, và `run()` chưa có `suspended`.

```ts
import type { ModelMessage, ModelUsage, ProviderAdapter, ToolCall } from '@turnweave/gateway'

type Effect = 'read' | 'write' | 'execute' | 'external'
type ToolOutput = string | { content: string; data?: unknown; isError?: boolean }

interface Tool<C> {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  effect: Effect
  /** Bỏ trống: host tự chạy, run trả `suspended` với reason `client-tool`. (0.2) */
  execute?(input: Record<string, unknown>, ctx: C, signal: AbortSignal,
    meta: { callId: string; operationKey: string }): Promise<ToolOutput>
}

type Verdict = 'allow' | 'ask' | { deny: string }

interface GatewayOptions<C> {
  model: string
  provider: ProviderAdapter
  instructions?: string | ((ctx: C) => string | Promise<string>)
  tools?: readonly Tool<C>[]
  /** Khóa là tên tool đã có. Tên lạ báo lỗi lúc khởi tạo. */
  overrides?: Record<string, Partial<Omit<Tool<C>, 'name'>>>
  /** Bỏ trống: read được chạy, mọi effect khác phải hỏi. */
  authorize?(call: ToolCall, tool: Tool<C>, ctx: C): Verdict | Promise<Verdict>
  /** Sửa tham số, hoặc trả kết quả thay cho việc chạy tool. */
  beforeTool?(call: ToolCall, ctx: C): Promise<{ arguments: Record<string, unknown> } | { output: ToolOutput } | void>
  /** Rút gọn, che dữ liệu hoặc ghi log kết quả trước khi gửi cho model. */
  afterTool?(call: ToolCall, output: ToolOutput, ctx: C): Promise<ToolOutput>
  /** Được await trước mỗi tool không phải read. Lưu xong thì tool mới chạy. (0.2) */
  onCheckpoint?(state: RunState, ctx: C): Promise<void>
  /** Nhận lý do thật khi tool lỗi. Model và sự kiện chỉ biết là tool lỗi. */
  onToolError?(error: unknown, call: ToolCall, ctx: C): void
  limits?: { maxRounds?: number; maxToolCalls?: number; maxOutputTokens?: number
    maxToolOutputBytes?: number; toolTimeoutMs?: number; deadlineMs?: number }
  retry?: false | { maxRetries: number; baseDelayMs: number; maxDelayMs: number }
}

/** JSON thuần. Host lưu ở server, không gửi xuống trình duyệt. (0.2) */
interface RunState {
  schemaVersion: 1
  runId: string
  messages: ModelMessage[]
  calls: Array<ToolCall & { status: 'waiting' | 'started' | 'done' }>
  used: { rounds: number; toolCalls: number }
}

type Pending = ToolCall & { reason: 'approval' | 'client-tool' | 'unknown-outcome' }
type Decision = { callId: string } & (
  | { type: 'approve' }
  | { type: 'reject'; reason?: string }
  | { type: 'result'; output: ToolOutput })

type RunInput<C> = { context: C; signal?: AbortSignal } & (
  | { messages: readonly ModelMessage[] }
  | { state: RunState; decisions: readonly Decision[] })

type GatewayEvent =
  | { type: 'text-delta'; text: string; round: number }
  | { type: 'tool-call'; id: string; name: string }
  | { type: 'tool-result'; id: string; name: string; ok: boolean; data?: unknown }
  | { type: 'usage'; usage: ModelUsage }
  | { type: 'suspended'; state: RunState; pending: Pending[] }
  | { type: 'done'; text: string; messages: ModelMessage[]; usage: ModelUsage }

interface Gateway<C> {
  stream(input: RunInput<C>): AsyncIterable<GatewayEvent>
  /** Đọc hết stream và trả sự kiện cuối. */
  run(input: RunInput<C>): Promise<Extract<GatewayEvent, { type: 'done' | 'suspended' }>>
}
```

### Thứ tự xử lý một tool call

```text
tìm tool → kiểm tra tham số → beforeTool → kiểm tra lại tham số
  → authorize ─ deny → báo lỗi cho model
              ─ ask  → suspended, trả state cho host
              ─ allow → onCheckpoint (nếu không phải read) → execute → afterTool → model
```

- **`authorize` chạy sau `beforeTool`** và chạy lại khi resume. Nhờ vậy sửa tham số không vượt được quyền, và quyền bị thu hồi trong lúc chờ duyệt vẫn có hiệu lực.
- **Người duyệt chỉ thay được câu trả lời `ask`.** `deny` luôn thắng.
- **`beforeTool` không chạy lại khi resume.** Tham số đã duyệt là tham số được thực thi.
- **Tool có trạng thái `started` nhưng chưa có kết quả** thì không tự chạy lại. SDK trả `unknown-outcome`, host tra lại hệ thống của mình rồi gửi `result`, hoặc `approve` để chạy lại với cùng `operationKey`.
- **SDK không tự bảo đảm ghi đúng một lần.** Backend phải chống trùng theo `operationKey`.
- **Hai request resume cùng một `state`** là việc host chặn, bằng cập nhật có kiểm tra phiên bản trong database.

### Tương thích

`stream('chuỗi', ctx, signal)` của 0.0.1 tiếp tục chạy ở 0.1. Tool đang trả `string` không phải sửa. Khác biệt có chủ ý: tool lỗi và tham số sai được báo cho model thay vì làm stream throw, và sự kiện có thêm trường.

## 5. Ba bản phát hành

| Bản | Người dùng làm được | Task |
|---|---|---|
| **0.1 Chatbot** | Hỏi đáp nhiều lượt, tool đọc, override, chặn quyền | T01–T09 |
| **0.2 Thao tác ghi** | Phê duyệt, tool phía client, chạy tiếp sau khi server khởi động lại | T10, T11 |
| **0.3 Coding** | Cài thêm `@turnweave/coding` để có tool đọc, sửa file và chạy lệnh | T13–T15 |

Từ 0.1.0-rc.7, `authorize` trả `ask` thì lượt chat dừng. Tool `write` chỉ được nhận khi có `authorize`. Từ 0.1.0-rc.10 có `onCheckpoint` và `operationKey`. Backend vẫn phải từ chối `operationKey` trùng.

## 6. Task

G = `packages/gateway`. K = `~/Desktop/coding-agent/packages`. Mỗi task là một PR, viết test trước.

### Nền

| ID | Sau | Việc | Nghiệm thu |
|---|---|---|---|
| [x] T01 | — | Commit đầu tiên cho trạng thái hiện tại | `git status` sạch. Không có `artifacts/`, `dist/`, `.env` trong commit |
| [x] T02 | T01 | Bỏ `packages/coding`, `apps/cli` và test của chúng khỏi workspace. Cập nhật script, `vitest.config.ts`, CI, README | `npm ci` không tải LanceDB, transformers, Ink. Code cũ vẫn lấy lại được từ commit T01 |
| [x] T03 | T01 | Tạo `G/test/contract`: provider giả theo kịch bản, chạy chung cho mọi thay đổi vòng lặp | Có ca: JSON cắt mảnh, hai tool xen kẽ, thiếu `end`, bị cắt, hủy giữa chừng, hai tenant song song |

### 0.1 Chatbot

| ID | Sau | Việc | Nghiệm thu |
|---|---|---|---|
| [x] T04 | T03 | `stream({ messages, context, signal })`, `instructions`, `run()`. `done` trả `text`, `messages`, `usage` cộng dồn | Đưa `messages` của `done` vào lượt sau chạy được mà không sửa gì. `instructions` không nằm trong `messages`. Mảng của host không bị thay đổi |
| [x] T05 | T03 | Tham số sai, tool lạ và handler throw thành kết quả lỗi cho model. Thêm `onToolError`. Adapter Chat Completions không còn throw khi JSON tham số hỏng | Model sửa được và chạy tiếp. Kết quả gửi model không chứa stack hay nội dung exception. Handler chạy 0 lần khi tham số sai |
| [x] T06 | T05 | `authorize`, `beforeTool`, `afterTool` theo thứ tự ở mục 4. Handler trả được `ToolOutput` với `data` và `isError` | `beforeTool` đổi mã đơn sang đơn bị cấm thì vẫn bị chặn. Từ chối thì handler chạy 0 lần |
| [x] T07 | T05 | `overrides` | Tên lạ, trùng tên hoặc schema sai báo ba lỗi phân biệt được, ngay lúc khởi tạo |
| [x] T08 | T05 | `limits`, `retry`. Chuyển `K/sdk/src/agent/provider-retry.ts` và `output-guard.ts` | Không retry khi lượt đó đã phát text. Tool quá giờ nhận signal hủy. Output dài bị cắt và nói rõ là đã cắt |
| [x] T09 | T04–T08 | Mở rộng schema: `minimum`, `maximum`, `minLength`, `maxLength`, `pattern`, `const`, `anyOf`, `type` dạng mảng, cùng `oneOf`, `exclusiveMinimum`, `exclusiveMaximum`, `minItems`, `maxItems`, `propertyNames` mà Zod 4 xuất ra. `format` là chú thích. Cập nhật guide và prompt. `server.ts` trong guide đang gửi nguyên sự kiện xuống trình duyệt, phải bỏ `messages` khỏi `done` vì có kết quả tool | Schema Zod xuất ra cho object thường dùng được. `$ref` vẫn báo lỗi rõ. Mẫu trong guide bỏ được `withConversation`, `safe`, `overrideTool` |

### 0.2 Thao tác ghi

| ID | Sau | Việc | Nghiệm thu |
|---|---|---|---|
| [x] T10 | T06 | `suspended`, `RunState`, `decisions`, tool không có `execute` | `JSON.parse(JSON.stringify(state))` rồi resume ở tiến trình khác vẫn chạy đúng tham số đã duyệt. Quyết định cho `callId` lạ hoặc `schemaVersion` lạ bị từ chối |
| [x] T11 | T10 | Mở effect ngoài `read`, `onCheckpoint`, `operationKey` | Kill tiến trình sau khi ghi, trước khi lưu kết quả: resume trả `unknown-outcome`, không ghi lần hai. `onCheckpoint` throw thì tool không chạy |

Ollama dùng endpoint tương thích OpenAI, nên không chuyển adapter riêng và không thêm gói `ollama`.

### 0.3 Coding

| ID | Sau | Việc | Nghiệm thu |
|---|---|---|---|
| [x] T13 | T07 | `@turnweave/coding`: `codingTools({ workspaceRoot })` với đọc và tìm file. Mặc định chặn file bí mật. Nguồn: `K/coding/src/tools` | Đường dẫn ra ngoài workspace bị chặn, kể cả qua symlink. Dùng chung mảng `tools` với tool nghiệp vụ |
| [x] T14 | T13 | Tool sửa file và `codingPolicy()` từ `K/coding/src/policy` | File đổi sau lần đọc thì từ chối ghi. Mặc định mọi lần sửa đều hỏi |
| [x] T15 | T14 | Tool chạy lệnh | Hủy thì cả cây tiến trình dừng. Biến môi trường chứa khóa không lọt vào lệnh. Tài liệu ghi rõ đây không phải sandbox |
| [x] T16 | T08 | `compaction` và `ai.compact()` ở gateway: bỏ kết quả tool cũ, rồi tóm tắt. Nguồn ý tưởng: `K/sdk/src/agent/in-task-compaction.ts` | Không tách tool call khỏi kết quả. Câu hỏi đang trả lời và kết quả model chưa đọc giữ nguyên. Tóm tắt lỗi không làm hỏng lượt chat |
| [x] T17 | T15 | `codingAgent()`: ghép tool, `mode`, luật `allow`/`deny`, prompt và `AGENTS.md`. Nguồn: `K/profile.ts`, `K/policy/engine.ts`, `K/prompts` | `deny` thắng mọi `mode`. `allow` không mở lệnh nguy hiểm hay lệnh ghép. Luật sai tên tool báo lỗi ngay |
| [x] T18 | T17 | Skill: builtin trong gói `coding`, thư mục khác do host truyền vào, tool `load_skill`, `skillUsage()`. Nguồn ý tưởng: `K/sdk/src/skills` | Prompt chỉ chứa tên và mô tả. File ngoài thư mục skill và file bí mật không đọc được. Nguồn đứng trước thắng khi trùng tên |

### T17 · Vòng lặp có xác minh của Keelson

[x] Tùy chọn `loop` ở `G/src/loop`. Không bật thì gateway chạy như cũ.

| Keelson | Gateway |
|---|---|
| Preparation, Execute, Verify, Review, sửa JSON hỏng, contract dự phòng, bỏ qua lời chào | Có |
| Evidence theo revision, check, observation, thay đổi từ bên ngoài | Có: `evidence`, `sourceVersion` |
| `completionRequirements`, tự chạy check còn thiếu | Có: `requirements`, `missingCheck` |
| Chặn lặp, nhắc khi dậm chân, `no_progress` | Có |
| Checkpoint của loop | Nằm trong `RunState.loop` |
| Prompt điều khiển và nháp bị từ chối | Chỉ nằm trong request, không vào `messages` |
| Nháp hỏi lại người dùng | Khác: được đi qua với `outcome: 'blocked'`. Keelson giữ lại cho tới khi hết lượt |
| Báo cáo subagent, thay đổi thừa kế, `followUp`, tool nạp sau, ẩn tool ghi khi phân tích | Chưa đưa vào |

### Backlog

Chưa xếp vào bản nào. Chỉ làm khi được chọn.

| ID | Sau | Việc | Nghiệm thu |
|---|---|---|---|
| [ ] T12 | T04 | Chuyển adapter Anthropic, Gemini, OpenAI Responses từ `K/sdk/src/providers` kèm test | `providerState` còn nguyên sau khi qua JSON. Gateway vẫn 0 dependency |

Trong lúc chờ T12, SDK chỉ dùng được provider có endpoint kiểu Chat Completions, hoặc adapter mà host tự viết theo `ProviderAdapter`.

**T10 khác hợp đồng ở mục 4:** `suspended` có thêm `text`, `usage` và `messages`. `messages` là hội thoại hợp lệ nếu không ai trả lời, nên host lưu như `done` và khách hỏi tiếp được ngay. Call chưa chạy không có `status`, vì call có kết quả đã nằm trong `messages`. T11 thêm trạng thái `started`.

**T11 khác hợp đồng ở mục 4:** `onCheckpoint` chạy khi model gọi tool `write`, rồi trước và sau khi tool đó chạy. Lần đầu giữ được lượt chat khi tiến trình chết lúc đang chờ người duyệt. Nhờ lần sau, model lỗi khi tool đã ghi thì chạy tiếp được mà không phải tra lại. `calls` rỗng nghĩa là mọi tool đã xong, tới lượt model. `Pending` có thêm `operationKey` để host tra cứu. `onCheckpoint` throw thì cả lượt dừng, không báo cho model như một tool lỗi. Call chưa tới lượt mang `untouched`, để `beforeTool` vẫn chạy đúng một lần.

**T14 không đợi T11:** `authorize` có thể chờ người duyệt trong cùng lượt chat, đủ cho terminal và ứng dụng một tiến trình. Vì vậy effect `write` đã mở, với điều kiện bắt buộc có `authorize`. Sửa file không ghi trùng khi chạy lại vì phải khớp `expected_sha256`. T10 và T11 vẫn cần cho web, nơi việc duyệt nằm ở một request khác. `codingPolicy()` nay là `editingTools().authorize`.

**Điểm khó của T14:** Keelson nhớ hash file đã đọc trong phiên, còn SDK stateless thì không. Tool đọc phải trả hash, và tool ghi bắt buộc nhận `expected_sha256`.

**Chưa đưa vào 0.3:** tìm code bằng embedding, LSP, worktree và subagent. Chúng kéo dependency nặng hoặc cần trạng thái sống lâu. Bản ở K vẫn dùng được cho CLI.

### Bản đồ `packages/coding` ↔ Keelson

K = `~/Desktop/coding-agent/packages/coding/src`. Thư mục và file cùng tên thì cùng trách nhiệm. Code ở đây viết lại theo kiểu stateless, không chép nguyên.

| `packages/coding/src` | Keelson | Khác ở đâu |
|---|---|---|
| `tools/file-tools.ts` | `K/tools/file-tools.ts` | Hàm `codingTools()` nhận workspace, thay cho mảng cố định. Chỉ gồm tool đọc |
| `tools/file-read.ts` | `K/tools/file-read.ts` | `read_file` trả sha256, không ghi nhớ file đã đọc |
| `tools/file-search.ts`, `ripgrep.ts` | `K/tools/file-search.ts` | `search_code`, `glob_files` |
| `tools/file-edit.ts`, `diff.ts` | `K/tools/file-edit.ts`, `K/session/diff.ts` | `edit_file` thay `str_replace`. Chưa có `apply_patch`, `delete_file` |
| `tools/shell.ts` | `K/tools/shell.ts` | Chưa phát output trong lúc lệnh chạy |
| `tools/process-manager.ts` | `K/tools/process-manager.ts` | Thêm khóa quyền root trên Linux |
| `tools/define.ts`, `output.ts` | `sdk/tools/registry.ts` | Phần dùng chung khi khai báo tool |
| `policy/guards.ts` | `K/policy/guards.ts` | Tách `forbidden` và `dangerous` |
| `policy/command-rules.ts` | `K/policy/command-rules.ts` | Chỉ tách lệnh |
| `policy/permissions.ts` | `K/policy/engine.ts`, `sdk/policy/decision.ts` | Cùng cú pháp luật. Luật sai tên tool là lỗi. Chưa có `readOnlyCommands` |
| `prompts/prompt.ts`, `project-instructions.ts` | `K/prompts/*` | `AGENTS.md` chỉ nạp ở gốc. Ở thư mục con thì model được dặn tự đọc |
| `profile.ts` | `K/profile.ts`, `K/domain.ts` | `codingAgent()` trả tùy chọn cho `createGateway`, không giữ trạng thái |
| `policy/secrets.ts` | `sdk/tools/child-env.ts` | Thêm che giá trị trong output |
| `workspace/workspace-paths.ts` | `K/workspace/workspace-paths.ts` | Kèm danh sách file bí mật |
| `messages/*`, `config/options.ts` | `K/messages/*`, `K/config/schema.ts` | |

Chiều phụ thuộc: `tools` → `policy`, `config` → `workspace` → `messages`. `test/boundary.test.ts` giữ luật này.

| Keelson có, ở đây chưa có | Hướng |
|---|---|
| `context/` | Phần rút gọn đã có ở gateway (T16). Chưa có: ghim kết quả còn cần, đính kèm lại file vừa sửa sau khi tóm tắt |
| `verification/` | Đã có: `loop` ở gateway (T17) và `codingLoop` ở gói này. Check hỏng tự chạy lại sau mỗi lần sửa (`recheck`). Bỏ: cache kết quả check |
| `session/`, `sessions/` | Không đưa vào. Host lưu `messages` |
| `skills/`, `workflows/` | Sau, khi có người dùng cần |
| `code-search/`, `lsp/`, `subagents/` | Không đưa vào gói này: dependency nặng hoặc trạng thái sống lâu |

## 7. Điều kiện phát hành

- [ ] Cài từ tarball ở thư mục trống, Node 22 và 24, dựng được chatbot trong guide.
- [x] Chatbot và phần chạy thử trong guide trùng với file trong `examples/chatbot`. Test chạy chatbot với model giả.
- [ ] Đưa prompt cho một coding agent ở repo trống, agent tạo được chatbot chạy mà không cần đọc source SDK.
- [ ] Hai tenant chạy song song không lẫn context, tool, lịch sử.
- [ ] Đã xác nhận quyền dùng scope `@turnweave` trước khi publish.

## 8. Backlog cũ đi đâu

| Task cũ | Nay là |
|---|---|
| G01 | T03 |
| G02, G04 | Bỏ phần hợp nhất với agent coding. Vòng lặp gateway là bản duy nhất trong repo này |
| G03 | T05–T07 |
| G05 | Đã đúng ở gateway, giữ bằng test hai tenant của T03 |
| G06, G07 | T08, T12 |
| C01–C07 | Đóng. Thay bằng T13–T15 |
| S01–S03 | T10, T11. Store do host giữ, SDK không định nghĩa interface store |
| D01–D05, R03, R04 | Để sau, làm khi có người dùng cần |
| R01, R02 | Mục 7 |

## 9. Bước tiếp theo

**Kế tiếp:** T11, để thao tác ghi không chạy hai lần khi server sập giữa chừng.

Đã thử với `qwen2.5:1.5b` qua Ollama và `free-stack` qua OmniRoute: stream, tool, nhớ hội thoại, hai tenant song song, tool lỗi, từ chối quyền, hủy. Chưa thử việc gửi lại `reasoning_content` với chính DeepSeek. Để phát hành 0.1: thử prompt với một agent ở repo trống, và xác nhận scope `@turnweave`. Bản 0.2 đã có **T10**, còn **T11**.
