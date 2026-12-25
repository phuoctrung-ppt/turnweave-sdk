---
name: pr
description: Soạn và mở hoặc cập nhật pull request từ nhánh đã sẵn sàng, kèm tóm tắt và bằng chứng kiểm chứng.
when_to_use: Khi người dùng gọi trực tiếp /pr để đẩy nhánh lên remote, mở PR hoặc cập nhật mô tả PR.
disable-model-invocation: true
user-invocable: true
allowed-tools: read_file, run_command
---
# PR

Chỉ chạy khi người dùng gọi trực tiếp. Hành động push và tạo PR cần người dùng xác nhận.

## Cách làm

1. Kiểm tra nhánh hiện tại, trạng thái sạch và base branch.
2. Đọc commit trong khoảng so với base (`git log base..HEAD`, `git diff base...HEAD`).
3. Soạn tiêu đề và mô tả: tóm tắt, thay đổi chính, cách kiểm chứng (lệnh và kết quả thật), rủi ro và phần chưa kiểm.
4. Trước khi push hoặc tạo PR, hiển thị nội dung và chờ người dùng xác nhận.
5. Sau khi tạo, báo URL PR và trạng thái kiểm chứng.

## Không làm

- Không push `--force`, không merge, không đổi base branch.
- Không ghi bằng chứng kiểm chứng khi chưa chạy lệnh tương ứng.
- Không đưa thay đổi chưa commit vào PR mà không báo người dùng.
