# @turnweave/coding

Tool để chatbot dùng [`@turnweave/gateway`](../gateway/README.md) đọc, tìm và sửa codebase. `codingTools` chỉ đọc. `editingTools` sửa file, và hỏi bạn trước mỗi lần ghi. Chưa có tool chạy lệnh.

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

## Phạm vi truy cập

- **Không đọc hay ghi ra ngoài `workspaceRoot`**, kể cả qua `../`, đường dẫn tuyệt đối hoặc symlink.
- **Chặn file bí mật** theo tên: `.env` và `.env.*` (trừ mẫu như `.env.example`), khóa riêng (`*.pem`, `*.key`, `id_rsa`...), `.npmrc`, `.netrc`, `.git`, `.ssh`, `.aws`, `.kube`. Khóa viết thẳng trong file nguồn thì không bị phát hiện.
- **Nội dung đọc được sẽ gửi tới nhà cung cấp model.** Chỉ mở repo mà bạn được phép gửi đi.
- `search_code` và `glob_files` bỏ qua `node_modules` và những gì `.gitignore` loại. `read_file` thì vẫn đọc được các file đó nếu biết đường dẫn.
- Đây không phải sandbox. Nếu người khác có thể đổi symlink trong workspace cùng lúc tool chạy, hãy cô lập ở tầng hệ điều hành.

Ví dụ chạy được: [`examples/coding/ask.mjs`](../../examples/coding/ask.mjs).
