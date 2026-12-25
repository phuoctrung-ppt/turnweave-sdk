# Thay đổi

Ba gói dùng chung số phiên bản. Trước 1.0, bản tăng số giữa (0.2.0) có thể đổi API.

## 0.1.0

Bản đầu tiên.

**`@turnweave/gateway`**

- Vòng lặp chat stateless: stream, gọi tool, giới hạn số vòng, nén hội thoại. Không dependency.
- Dừng chờ duyệt hoặc chờ client chạy tool, rồi chạy tiếp từ `state` ở tiến trình khác.
- `onCheckpoint` và `operationKey` để khôi phục khi server dừng giữa chừng. `conversationOf` lấy lại hội thoại của lượt bị ngắt.
- Kết nối mọi API tương thích Chat Completions.

**`@turnweave/coding`**

- Tool đọc, tìm, sửa file và chạy lệnh, theo chế độ và luật cho phép/từ chối.
- Hoàn tác thay đổi, kể cả file bị lệnh shell sửa hoặc xóa.
- Che khóa bí mật trong kết quả lệnh. Có 5 skill dựng sẵn.
- Chưa chạy lệnh trên Windows.

**`@turnweave/mcp`**

- Dùng MCP server qua stdio. Mỗi lần gọi mở một tiến trình mới.
