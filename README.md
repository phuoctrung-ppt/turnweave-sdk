# Turnweave

SDK chatbot stateless cho Node.js. Ứng dụng khai báo model và tool, SDK lo vòng lặp, tool call và stream. Danh tính, dữ liệu và quyền ở lại ứng dụng.

| Cần                          | Đọc                                              |
| ---------------------------- | ------------------------------------------------ |
| Dùng SDK trong ứng dụng      | [Hướng dẫn SDK](docs/sdk-guide.html)             |
| Giao việc tích hợp cho agent | [Prompt mẫu](docs/agent-prompt.md)               |
| Cho chatbot đọc codebase     | [README của coding](packages/coding/README.md)   |
| Xem chatbot mẫu chạy được    | [examples/chatbot](examples/chatbot)             |
| Tra nhanh API                | [README của gateway](packages/gateway/README.md) |
| Làm tiếp                     | [Kế hoạch](docs/05-stateless-sdk-plan.md)        |

## Chạy từ source

Cần Node.js 22 trở lên.

```sh
npm ci
npm run build
node examples/orders.mjs
npm run check
```

Ví dụ chạy offline, không cần API key, và in `DH001 · Đang xử lý`. `npm run check` chạy build, kiểm tra kiểu, test, rồi cài thử gói đã đóng ở một thư mục tạm. Gói chưa có trên npm.

## Thử với model thật

```sh
LIVE_URL=http://localhost:11434/v1/chat/completions LIVE_MODEL=qwen2.5:1.5b npm run test:live
```

Đặt thêm `LIVE_KEY` nếu endpoint cần khóa. Lệnh này tốn token của model, nên không nằm trong `npm test` và CI. Lỗi ghi `called the tool` thường do model quá nhỏ, không chịu gọi tool.

## Nguồn và giấy phép

Tách từ commit `f57664b` của `coding-agent`. Gói coding và CLI chụp từ commit đó đã được gỡ, bản đang phát triển của chúng nằm ở `coding-agent`. Code cũ còn trong commit đầu tiên của repo này. Mã nguồn dẫn xuất giữ [MIT License](LICENSE). Turnweave là tên tạm.

## Các gói

- [Gateway](packages/gateway/README.md): vòng lặp chat
- [Coding](packages/coding/README.md): tool đọc, sửa code, chạy lệnh và hoàn tác
- [MCP](packages/mcp/README.md): dùng MCP server qua stdio

Chạy `npm run check` trước khi đóng gói bằng `npm pack --workspaces --pack-destination artifacts`.
