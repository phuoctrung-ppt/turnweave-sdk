# 04 · Chuyển CLI, kiểm tra và phát hành

> **Đã thay hướng.** Trang này mô tả hướng cũ. `packages/coding`, `apps/cli` và `tests` đã được gỡ, nên các link tới chúng không còn mở được; code nằm trong commit đầu tiên. Hướng hiện tại: [05 · SDK stateless](05-stateless-sdk-plan.md).

## Tình trạng chuyển đổi

Nguồn ban đầu đã dùng npm workspaces và một SDK có agent loop. Việc cần sửa là phụ thuộc vào nhiều chi tiết nội bộ và mặc định coding trong đường chạy nhúng. Khi khảo sát `src/` ở f57664b có 44 lượt tham chiếu tới 24 đường dẫn con @keelson/sdk, bỏ qua file test.

Hiện [headless](../apps/cli/src/cli/headless.ts) và [TUI](../apps/cli/src/tui/app.tsx) dùng chung [createCodingSession](../packages/coding/src/index.ts) qua entry package. CLI production không còn đường dẫn sâu sang SDK. Đây là bước tạo điểm thay thế. Factory vẫn tạo Session của coding. CLI chưa dùng trực tiếp vòng lặp `createGateway().stream()`.

| Hiện tại | Khi đóng C07 |
|---|---|
| H → createCodingSession → Session → Agent coding → helper chung | H → createCodingSession → gateway driver + coding profile |
| ERP demo → createGateway → stream chỉ đọc → helper chung | ERP → createGateway → cùng driver + policy ERP |
| Còn hai nơi quản lý vòng lặp và guard khác nhau | Một driver, domain cung cấp hook xác minh và tài nguyên |
| Wildcard export coding phục vụ test cũ | Consumer và fixture đi qua entry được khai báo |

**Giữ lại trên CLI:** xử lý argv, terminal, bàn phím, màu, chọn config, trả exit code, hiển thị approval và chuyển sự kiện sang JSONL. **Chuyển vào gateway:** đọc stream, ghép tool call, kiểm tra input, điều phối callback, ghép kết quả, cancellation và giới hạn lượt. **Giữ trong coding:** file, shell, trust project, skill lập trình, Git, LSP, lập chỉ mục, kiểm tra thay đổi và worker workspace.

## Chuyển từng bước, có đường quay lại

1. Thu fixture từ provider giả có script cố định ở cả hai host. So theo nội dung và thứ tự sự kiện, chuẩn hóa UUID và timestamp. Không ghi key, code dự án hoặc dữ liệu khách hàng vào fixture.
2. Trích trình đọc stream trước, sau đó dispatcher và driver. Mỗi PR chuyển một nơi gọi thực tế và chạy lại fixture. Tránh thêm package chỉ để chuyển tiếp tên class.
3. Chọn driver tại factory trước khi bắt đầu session. Session cũ theo driver cũ đến khi đóng hoặc migrate checkpoint đã kiểm tra version. Không chuyển driver giữa một thao tác ghi.
4. Test đối chiếu bằng fixture thuần. Không chạy cả hai driver trên cùng tool ghi ngoài đời để so sánh.
5. Nếu sai thứ tự sự kiện, guard bị bỏ qua hoặc resume lỗi, quay factory về driver trước cho phiên mới. Giữ checkpoint và receipt cũ để đối soát. Không rollback dữ liệu ERP bằng cách chạy lại prompt.
6. Khi test đạt và bản đóng gói hoạt động, xóa đường cũ, cờ chọn driver và export chuyển tiếp không còn consumer. Không xóa JSONL cũ của người dùng.

## Ma trận nghiệm thu

| Ca | Điều cần khẳng định |
|---|---|
| Prompt chỉ có text, Unicode chia fragment | TUI có delta đầu ngay, headless có đúng một sự kiện kết thúc với exit code tương ứng |
| Hai tool xen kẽ, ID trùng, JSON dở dang | Ghép đúng call/result, không chạy batch sai. Các quy tắc phục hồi lỗi được kiểm thử theo domain |
| Hủy khi stream hoặc trước tool | Ngắt provider, ngăn handler chưa chạy, đóng worker. Không in thành công giả |
| Hành động cần phê duyệt | Headless không tự duyệt. TUI hiển thị đúng tham số, từ chối thì không ghi |
| Plan mode, AGENTS.md, recheck | Coding giữ đúng hành vi. Embedded không nhận prompt từ workspace |
| Resume và phiên bản checkpoint | Mở lại JSONL cũ, không mất cặp call/result. Phiên bản không tương thích báo lỗi rõ ràng |
| Subagent, Git worktree, MCP | Quyền con không vượt cha. Patch đổi sau duyệt bị từ chối. MCP không được tự mở rộng quyền |
| Package ngoài workspace | Node và TypeScript nhận cùng API. CLI đọc đủ skill đi kèm. Không yêu cầu đường dẫn source hoặc node_modules của repo gốc |

## Lệnh và bằng chứng tại mốc khởi tạo

Từ root monorepo, sau khi cài dependencies:

```sh
npm run check
npm run test:gateway
node examples/orders.mjs
node apps/cli/dist/index.js --version
npm pack -w @turnweave/gateway --pack-destination .
```

- [check-pack.mjs](../scripts/check-pack.mjs) đóng gói gateway, cài offline trong thư mục tạm, chạy demo JS và compile consumer TypeScript không dùng types của workspace. File tạm được dọn sau test.
- [Boundary test](../packages/gateway/test/boundary.test.ts) kiểm tra import tĩnh và dynamic import có đường dẫn literal. Test này chưa thay thế việc kiểm tra các dependency phát sinh trong declaration hoặc worker khi release.
- Kiểm tra cục bộ trên Node 24.21.0 đạt **1.896 test thuộc 146 file**. Tarball gateway được cài riêng và trả `DH001 · Đang xử lý`. Cài thêm hai tarball coding và CLI ở thư mục tạm khác chạy được `keelson --version` và `--help`. Đây là smoke test gói, chưa phải mọi ca parity C07.
- Baseline dùng npm offline có cache với install scripts bị tắt. Chưa gọi provider trả phí, ERP thật hoặc chạy CI từ xa. Không coi số test của coding cũ là độ phủ đầy đủ cho gateway.
- Không phát hành khi chưa chốt scope và quyền sở hữu tên. Bản đầu giữ private cho coding và CLI. Muốn phát hành CLI, cần công bố dependency trước hoặc chọn phương án bundle được kiểm tra bằng tarball.
