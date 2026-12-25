---
name: implement
description: Thực hiện một task trong kế hoạch, chạy kiểm chứng và giữ liên kết task với bằng chứng.
when_to_use: Khi người dùng chỉ định một task ID trong kế hoạch để triển khai.
disable-model-invocation: true
user-invocable: true
allowed-tools: read_file, list_dir, search_code, glob_files, write_file, str_replace, apply_patch, delete_file, run_command
---
# Implement

Thực hiện đúng task được chỉ định. Không tự mở rộng sang task khác hoặc tự chuyển về `/plan` khi chưa được yêu cầu.

## Trước khi sửa

1. Đọc kế hoạch và task ID được chỉ định.
2. Đọc code hiện tại, test và cấu hình liên quan.
3. Xác nhận tiêu chí nghiệm thu và lệnh kiểm chứng của task.

## Trong khi sửa

- Giữ thay đổi trong phạm vi task; không sửa file ngoài phạm vi nếu không cần.
- Không chạy lại mutation khi kết quả thực thi chưa rõ.
- Không bỏ qua test hoặc hạ thấp tiêu chí để làm test xanh.

## Kiểm chứng và liên kết task

- Chạy lệnh kiểm chứng đã ghi trong kế hoạch.
- Ghi lại task ID, lệnh, exit code/kết quả và output quan trọng.
- Chỉ đánh dấu task hoàn thành khi có output kiểm chứng thực tế thành công.
- Nếu kiểm chứng thất bại hoặc chưa chạy được, giữ task ở trạng thái chưa hoàn thành và ghi rõ lý do.
- Báo cáo cuối phải liên kết `Txx` với bằng chứng kiểm chứng tương ứng; không thay bằng tóm tắt không có output.
