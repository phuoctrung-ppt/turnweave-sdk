---
name: document
description: Viết tài liệu cho module, API hoặc luồng dựa trên code thực tế, có ví dụ và tham chiếu đường dẫn.
when_to_use: Khi người dùng muốn viết tài liệu API, README, mô tả module hoặc giải thích một đoạn code.
disable-model-invocation: false
user-invocable: true
allowed-tools: read_file, list_dir, search_code, glob_files, write_file, str_replace, apply_patch
---
# Document

Tài liệu phải phản ánh code hiện tại. Đọc code trước, không suy diễn từ tên hàm hay comment cũ.

## Cách làm

1. Xác định đối tượng và độc giả: người dùng API, người maintain hay người mới.
2. Đọc code thực tế: export, tham số, kiểu trả về, nhánh lỗi và các giới hạn.
3. Viết theo thứ tự: mục đích, cách dùng nhanh, tham số/kết quả, lỗi thường gặp, giới hạn.
4. Mỗi ví dụ phải chạy được với code hiện tại; ghi đường dẫn file nguồn cho từng mục.
5. Kiểm lại: mọi tên hàm, flag và đường dẫn trong tài liệu đều tồn tại trong code.

## Không làm

- Không viết tài liệu cho tính năng chưa có trong code.
- Không sửa file ngoài phạm vi tài liệu được yêu cầu.
- Không thêm ví dụ mà chưa đối chiếu với code thực tế.
