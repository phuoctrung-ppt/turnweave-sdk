# Turnweave

> Stateless TypeScript SDK for building chatbots and coding agents. It handles the agent loop, tool calls, streaming, approvals and crash recovery, while your app keeps the data. Works with any Chat Completions-compatible API.

Ứng dụng của bạn khai báo model và tool. SDK lo phần còn lại của một lượt chat, và không lưu gì: danh tính, dữ liệu và quyền ở lại ứng dụng.

- **Vòng lặp và stream:** gọi model, chạy tool, trả từng phần câu trả lời.
- **Xin duyệt:** dừng trước tool cần người duyệt, chạy tiếp ở bất kỳ tiến trình nào.
- **Khôi phục:** lưu tiến độ trước và sau mỗi tool ghi dữ liệu, để biết việc nào đã xong khi server dừng giữa chừng.
- **Coding:** đọc, tìm, sửa code, chạy lệnh theo luật cho phép/từ chối, và hoàn tác.

## Các gói

| Gói                                                | Dùng để                                                  |
| -------------------------------------------------- | -------------------------------------------------------- |
| [`@turnweave/gateway`](packages/gateway/README.md) | Vòng lặp chat, stream, tool, xin duyệt. Không dependency |
| [`@turnweave/coding`](packages/coding/README.md)   | Agent làm việc với codebase                              |
| [`@turnweave/mcp`](packages/mcp/README.md)         | Dùng MCP server qua stdio                                |

## Bắt đầu

Cần Node.js 22 trở lên. Các gói **chưa có trên npm**, nên hiện phải đóng gói từ source:

```sh
npm ci
npm pack --workspaces --pack-destination artifacts
```

Rồi cài file `.tgz` vào ứng dụng của bạn:

```sh
npm install <đường dẫn>/artifacts/turnweave-gateway-<phiên bản>.tgz
```

```ts
import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'

const ai = createGateway({
  model: process.env.MODEL!,
  provider: new ChatCompletionsAdapter({ endpoint: process.env.CHAT_COMPLETIONS_URL! }),
  instructions: 'Bạn là trợ lý bán hàng.',
})

for await (const event of ai.stream('Xin chào', undefined)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
}
```

Muốn thử không cần API key: `npm run build`, rồi `node examples/orders.mjs` in `DH001 · Đang xử lý`.

## Tài liệu

| Cần                          | Đọc                                       |
| ---------------------------- | ----------------------------------------- |
| Dùng SDK trong ứng dụng      | [Hướng dẫn SDK](docs/sdk-guide.html)      |
| Giao việc tích hợp cho agent | [Prompt mẫu](docs/agent-prompt.md)        |
| Xem chatbot mẫu chạy được    | [examples/chatbot](examples/chatbot)      |
| Biết việc làm tiếp           | [Kế hoạch](docs/05-stateless-sdk-plan.md) |

## Phát triển

| Lệnh                | Việc                                                                                |
| ------------------- | ----------------------------------------------------------------------------------- |
| `npm run check`     | Chạy tất cả: định dạng, lint, build, kiểu, test, cài thử gói. CI cũng chạy lệnh này |
| `npm run format`    | Định dạng code bằng Prettier                                                        |
| `npm run lint`      | Kiểm tra bằng ESLint                                                                |
| `npm test`          | Chỉ chạy test                                                                       |
| `npm run test:live` | Thử với model thật                                                                  |

`test:live` tốn token của model, nên không nằm trong `check`. Đặt thêm `LIVE_KEY` nếu endpoint cần khóa. Lỗi ghi `called the tool` thường do model quá nhỏ.

```sh
LIVE_URL=http://localhost:11434/v1/chat/completions LIVE_MODEL=qwen2.5:1.5b npm run test:live
```

## Đóng góp

1. Tạo nhánh từ nhánh chính, mỗi nhánh một việc.
2. Import file trong repo bằng đuôi thật: `./gateway.ts`, không phải `./gateway.js`.
3. Thêm test cho hành vi bạn thay đổi. `gateway` không được có dependency.
4. Chạy `npm run check` trước khi mở pull request.

Không đưa khóa API hay file `.env` vào commit.

### Người đóng góp

- [phuoctrung-ppt](https://github.com/phuoctrung-ppt): tác giả

## Nguồn và giấy phép

[MIT](LICENSE). Tách từ commit `f57664b` của `coding-agent`, code cũ còn trong commit đầu tiên của repo này. Turnweave là tên tạm.
