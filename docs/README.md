# Turnweave · Lộ trình từ Keelson sang gateway

**Tiêu chí hoàn thành:** một đội ngoài repo cài package, cấu hình model và tool của họ, nhận stream mà không tự ghép tool call. CLI cài đúng bản gateway ấy cùng phần mở rộng coding. Cả CLI và ERP vượt cùng bộ test thực thi. Thay một provider không buộc sửa UI hay business service.

| Cần quyết định | Đọc |
|---|---|
| **Dùng SDK trong ứng dụng của bạn** | [Hướng dẫn sử dụng SDK](sdk-guide.html) |
| Giao việc tích hợp cho coding agent | [Prompt để chép](agent-prompt.md) |
| **Kế hoạch hiện hành:** SDK stateless, gói coding cài riêng | [05 · SDK stateless](05-stateless-sdk-plan.md) |
| Chọn tên, package, cách di chuyển và ranh giới core | [01 · Kiến trúc và lựa chọn](01-architecture.md) |
| Chọn việc tiếp theo, file cần sửa và cách nghiệm thu | [02 · Backlog theo phụ thuộc](02-backlog.md) |
| Tích hợp ứng dụng, stream, tool và trạng thái | [03 · Hợp đồng tích hợp](03-contract.md) |
| Chuyển CLI, kiểm tra cài đặt, phát hành và quay lui | [04 · Migration và kiểm chứng](04-migration.md) |
| Lý do nghiệp vụ, ví dụ hủy đơn và các chế độ lưu trữ | [Tài liệu nền trong thư mục idea](../../KEELSON_GATEWAY.md) |

## Mốc đã đạt

- **M0.** Root riêng tư, npm workspaces, lockfile, build ba package. Giữ CLI, TUI, skill và bộ test từ local Git HEAD ban đầu. Các file skill bị xóa ở working tree gốc không được dùng làm baseline.
- **M1 một phần.** Gateway không kéo theo React, Ink, Git, LSP, session JSONL hoặc trình chạy shell. Có ví dụ stream và gọi tool đọc. Đã tách model contract, adapter Chat Completions, kiểm tra schema và logic ghép JSON arguments dùng chung.
- **Chưa đạt M2–M4.** Hai đường điều phối cấp cao vẫn tồn tại. Agent coding cũ giữ guard, kiểm tra kết quả và phục hồi. Không chuyển tool ghi sang vòng lặp chỉ đọc của bản thử nghiệm.

## Phạm vi sprint tiếp theo

> Đề xuất thay bằng T01, T03, T04 và T05 trong [kế hoạch 05](05-stateless-sdk-plan.md). Đoạn dưới là phạm vi của backlog cũ.

Bắt đầu với G01, G02 và G03. Trước khi thêm OCR hay HTTP server, cần chứng minh một lần sửa lỗi streaming hoặc tool dispatch có hiệu lực cho cả chatbot và CLI. Mỗi task hoàn thành khi có commit/PR, test tái hiện hành vi và bằng chứng không làm đổi hợp đồng CLI. Các checkbox ghi nhận trạng thái trong thư mục này, không cập nhật ngược repo gốc.

Đối chiếu bổ sung nếu có repo gốc trên máy: `~/Desktop/coding-agent/docs/superpowers/plans/2026-12-16-sdk-domain-split-roadmap.md` và `keelson-sdk-architecture-refactoring-blueprint.md`. Bản này chọn giữ compatibility host trong package coding trước, sau đó chuyển phần trung lập từng bước. Không di chuyển tất cả module chỉ dựa vào tên thư mục.
