---
name: debug
description: Gỡ lỗi có bằng chứng: tái hiện lỗi trước, kiểm từng giả thuyết rồi mới kết luận nguyên nhân gốc.
when_to_use: Khi người dùng báo lỗi, test thất bại, hành vi sai, crash hoặc cần tìm nguyên nhân gốc.
disable-model-invocation: false
user-invocable: true
allowed-tools: read_file, list_dir, search_code, glob_files, run_command
---
# Debug

Mục tiêu là tìm nguyên nhân gốc bằng bằng chứng, không phải đưa ra một đoán mò nghe hợp lý.

## Cách làm

1. Ghi hành vi mong đợi và hành vi thực tế. Nếu thiếu thông tin, hỏi đúng phần còn thiếu.
2. Tái hiện lỗi: chạy đúng bước hoặc lệnh gây lỗi, lưu output và exit code. Nếu chưa tái hiện được, báo rõ và liệt kê thông tin cần thêm; không chuyển sang kết luận.
3. Lập danh sách giả thuyết, xếp theo khả năng. Với mỗi giả thuyết, kiểm bằng code đọc được hoặc lệnh không thay đổi trạng thái (đọc log, thu hẹp input, so sánh commit).
4. Kết luận nguyên nhân gốc kèm vị trí `file:line` và bằng chứng đã thu thập. Ghi rõ giả thuyết nào đã bị loại và vì sao.
5. Đề xuất fix nhỏ nhất. Chỉ sửa khi người dùng yêu cầu. Sau khi sửa, chạy lại đúng bước tái hiện và báo kết quả.

## Không làm

- Không kết luận nguyên nhân khi chưa có bằng chứng tái hiện.
- Không sửa test hoặc assertion để che lỗi.
- Không chạy lại lệnh có tác động (ghi, xóa, gửi request) chỉ để lấy thêm output khi kết quả trước chưa rõ.
