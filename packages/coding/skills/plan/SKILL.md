---
name: plan
description: Khảo sát chỉ đọc, xuất kế hoạch triển khai và tiêu chí nghiệm thu.
when_to_use: Khi người dùng muốn lập kế hoạch, đánh giá phạm vi hoặc chia task trước khi sửa code.
disable-model-invocation: true
user-invocable: true
allowed-tools: read_file, list_dir, search_code, glob_files
---
# Plan

Workflow này chỉ đọc. Runtime sẽ từ chối mọi tool write, execute hoặc external, kể cả khi model yêu cầu.

## Cách làm

1. Xác định mục tiêu, phạm vi và ràng buộc. Nêu giả định nếu thiếu thông tin.
2. Khảo sát code liên quan bằng tool đọc: cấu trúc thư mục, file, symbol và test hiện có.
3. Chia kế hoạch thành task nhỏ, có ID ổn định dạng `T01`, `T02`, ...
4. Với mỗi task ghi rõ:
   - mục tiêu và phạm vi;
   - file/module dự kiến chạm tới;
   - phụ thuộc và thứ tự thực hiện;
   - tiêu chí nghiệm thu (acceptance criteria) kiểm tra được;
   - lệnh kiểm chứng dự kiến (test, typecheck, build) và bằng chứng cần lưu.
5. Nêu rủi ro, phương án dự phòng và phần chưa khảo sát được.
6. Kết thúc bằng kế hoạch đầy đủ và hỏi người dùng có muốn chuyển sang `/implement <task-id>` hay không.

## Không làm

- Không ghi file, không chạy lệnh shell, không tạo nhánh hoặc commit.
- Không tự gọi `/implement`; chỉ người dùng mới được chuyển sang thực thi.
- Không tuyên bố task hoàn thành khi chưa có bước kiểm chứng.
