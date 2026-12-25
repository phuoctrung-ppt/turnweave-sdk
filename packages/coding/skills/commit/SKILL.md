---
name: commit
description: Tạo commit có chọn lọc file, không kéo theo thay đổi không liên quan hoặc thay đổi có sẵn của người dùng.
when_to_use: Khi người dùng gọi trực tiếp /commit để stage thay đổi hoặc tạo checkpoint Git.
disable-model-invocation: true
user-invocable: true
allowed-tools: read_file, run_command
---
# Commit

Chỉ chạy khi người dùng gọi trực tiếp. Model không tự commit theo heuristic.

## Cách làm

1. Chạy `git status` và `git diff` để xem toàn bộ thay đổi.
2. Phân loại: thay đổi thuộc task hiện tại, thay đổi không liên quan, thay đổi có sẵn của người dùng. Chỉ stage nhóm đầu.
3. Stage theo đường dẫn cụ thể. Không dùng `git add -A` khi còn thay đổi lạ.
4. Nếu task yêu cầu kiểm chứng, chạy lệnh đã ghi và ghi kết quả trước khi commit.
5. Viết commit message theo Conventional Commits, mô tả lý do thay đổi.
6. Chạy `git status` và `git log -1` để xác nhận commit và báo hash.

## Không làm

- Không push, không amend, không force, không dùng `--no-verify`.
- Không commit thay đổi chưa được xác định thuộc phạm vi.
- Không bỏ qua hook thất bại; báo lỗi và dừng.
