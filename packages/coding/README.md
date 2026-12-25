# @turnweave/coding

Tool để chatbot dùng [`@turnweave/gateway`](../gateway/README.md) đọc, tìm và sửa codebase. `codingTools` chỉ đọc. `editingTools` sửa file và `commandTools` chạy lệnh, cả hai hỏi bạn trước mỗi lần.

~~~sh
npm install @turnweave/gateway @turnweave/coding   # chưa có trên npm, hiện cài từ hai file .tgz
~~~

~~~ts
import { codingTools } from '@turnweave/coding'

const ai = createGateway({
  model, provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...toolCuaBan],
  limits: { maxRounds: 30, maxToolCalls: 100 }, // mặc định 5 vòng là quá ít để đọc code
})
~~~

| Tool | Làm gì | `data` trong sự kiện `tool-result` |
|---|---|---|
| `read_file` | Đọc một đoạn file text, kèm số dòng và sha256 | `path`, `start`, `end`, `total`, `sha256` |
| `list_dir` | Liệt kê một thư mục | `path`, `entries` |
| `search_code` | Tìm chuỗi nguyên văn trong nội dung file | `query`, `matches`, `files` |
| `glob_files` | Tìm file theo tên | `pattern`, `files` |

| Tùy chọn | Mặc định | Ý nghĩa |
|---|---|---|
| `workspaceRoot` | Bắt buộc | Thư mục, hoặc hàm `(context) => thư mục` khi mỗi người dùng có repo riêng |
| `allowSecretFiles` | `false` | Mở các file thường chứa bí mật |
| `maxOutputBytes` | 30000 | Độ dài kết quả. Giữ thấp hơn `limits.maxToolOutputBytes` của gateway |

## Sửa file

~~~ts
import { codingTools, editingTools } from '@turnweave/coding'

const edits = editingTools({
  workspaceRoot: '/repo',
  approve: async ({ path, created, diff, added, removed }, context, signal) => hoiNguoiDung(path, diff, signal),
})
const ai = createGateway({
  model, provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...edits.tools],
  authorize: edits.authorize, // bắt buộc khi có tool ghi
})
~~~

| Tool | Làm gì |
|---|---|
| `edit_file` | Thay một đoạn text trong file có sẵn |
| `write_file` | Tạo file mới, hoặc thay toàn bộ nội dung file |

`data` của cả hai là `path`, `created`, `added`, `removed`, `sha256`.

- **Chỉ `true` mới được ghi.** Mọi câu trả lời khác là từ chối, và model được dặn không thử lại cách khác.
- **Thứ được duyệt là thứ được ghi.** Mỗi lần sửa phải kèm sha256 của file lúc đọc. File đổi sau đó, kể cả khi đang chờ duyệt, thì không có gì được ghi.
- **`diff` chứa text của model và của file.** Hãy escape trước khi hiển thị trên web hay terminal.
- Thời gian chờ duyệt tính vào `limits.deadlineMs`.
- `edits.authorize` cho tool `read` chạy và từ chối tool `write` khác. Có tool ghi của riêng bạn thì viết `authorize` riêng rồi gọi nó từ đó.
- Không có tool xóa hay đổi tên file.

## Chạy lệnh

~~~ts
const commands = commandTools({
  workspaceRoot: '/repo',
  approve: async ({ command, cwd, timeoutMs }, context, signal) => hoiNguoiDung(command, signal),
})
const ai = createGateway({
  model, provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...edits.tools, ...commands.tools],
  authorize: (call, tool, context, signal) =>
    (call.name === 'run_command' ? commands : edits).authorize(call, tool, context, signal),
  limits: { toolTimeoutMs: 610_000 }, // mặc định 30 giây sẽ cắt ngang lệnh dài
})
~~~

**Đây không phải sandbox.** Lệnh có toàn quyền của tiến trình đang chạy: đọc được `.env`, ghi được ra ngoài `workspaceRoot`, gọi được mạng. Đừng mở cho người dùng mà bạn không tin, và đừng để `approve` luôn trả `true` trên server.

- `data` là `command`, `exitCode`, `timedOut`. Exit code khác 0 cho `ok: false`.
- Lệnh kết thúc, hết giờ hoặc bị hủy thì mọi tiến trình nó mở cũng dừng, trừ tiến trình tự tách khỏi nhóm bằng `setsid`.
- Biến môi trường có tên giống khóa (`*_KEY`, `*TOKEN*`, `*SECRET*`, `SSH_AUTH_SOCK`...) hoặc URL chứa mật khẩu bị bỏ. Cần biến nào thì đưa lại qua `env`.
- Model chọn thời hạn, mặc định 120 giây, tối đa 600. Output dài giữ phần đầu và phần cuối.
- Cần `/bin/sh`, nên không chạy trên Windows.

## Phạm vi truy cập

Phần này áp dụng cho tool đọc, tìm và sửa file, không áp dụng cho lệnh.

- **Không đọc hay ghi ra ngoài `workspaceRoot`**, kể cả qua `../`, đường dẫn tuyệt đối hoặc symlink.
- **Chặn file bí mật** theo tên: `.env` và `.env.*` (trừ mẫu như `.env.example`), khóa riêng (`*.pem`, `*.key`, `id_rsa`...), `.npmrc`, `.netrc`, `.git`, `.ssh`, `.aws`, `.kube`. Khóa viết thẳng trong file nguồn thì không bị phát hiện.
- **Nội dung đọc được sẽ gửi tới nhà cung cấp model.** Chỉ mở repo mà bạn được phép gửi đi.
- `search_code` và `glob_files` bỏ qua `node_modules` và những gì `.gitignore` loại. `read_file` thì vẫn đọc được các file đó nếu biết đường dẫn.
- Đây không phải sandbox. Nếu người khác có thể đổi symlink trong workspace cùng lúc tool chạy, hãy cô lập ở tầng hệ điều hành.

Ví dụ chạy được: [`examples/coding/ask.mjs`](../../examples/coding/ask.mjs).
