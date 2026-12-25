# @turnweave/coding

Bốn tool để chatbot dùng [`@turnweave/gateway`](../gateway/README.md) đọc và tìm trong codebase. Chỉ đọc: không sửa file, không cho model chạy lệnh.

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

## Phạm vi truy cập

- **Không đọc ra ngoài `workspaceRoot`**, kể cả qua `../`, đường dẫn tuyệt đối hoặc symlink.
- **Chặn file bí mật** theo tên: `.env` và `.env.*` (trừ mẫu như `.env.example`), khóa riêng (`*.pem`, `*.key`, `id_rsa`...), `.npmrc`, `.netrc`, `.git`, `.ssh`, `.aws`, `.kube`. Khóa viết thẳng trong file nguồn thì không bị phát hiện.
- **Nội dung đọc được sẽ gửi tới nhà cung cấp model.** Chỉ mở repo mà bạn được phép gửi đi.
- `search_code` và `glob_files` bỏ qua `node_modules` và những gì `.gitignore` loại. `read_file` thì vẫn đọc được các file đó nếu biết đường dẫn.
- Đây không phải sandbox. Nếu người khác có thể đổi symlink trong workspace cùng lúc tool chạy, hãy cô lập ở tầng hệ điều hành.

Ví dụ chạy được: [`examples/coding/ask.mjs`](../../examples/coding/ask.mjs).
