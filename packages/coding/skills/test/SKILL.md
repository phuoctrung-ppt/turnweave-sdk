---
name: test
description: Viết hoặc chạy kiểm thử cho hành vi đã chọn, xác nhận test thất bại đúng lý do rồi báo kết quả thực tế.
when_to_use: Khi người dùng muốn viết unit test, thêm test coverage, chạy test suite hoặc kiểm chứng một hành vi bằng test.
disable-model-invocation: false
user-invocable: true
allowed-tools: read_file, list_dir, search_code, glob_files, write_file, str_replace, apply_patch, run_command
---
# Test

Viết test theo convention sẵn có của repo và chỉ báo kết quả khi đã có output chạy thật.

## Cách làm

1. Đọc test hiện có để nắm framework, vị trí file và cách đặt tên test.
2. Liệt kê hành vi và lỗi cần kiểm; mỗi hành vi một test có assertion cụ thể.
3. Khi thêm hành vi mới, chạy test trước khi cài đặt và xác nhận test thất bại vì hành vi chưa có, không phải vì lỗi cú pháp hay import.
4. Chạy lại test liên quan và, nếu có, typecheck hoặc build. Ghi lệnh, exit code và số test đạt/thất bại.
5. Báo cáo: test nào được thêm, lệnh đã chạy, kết quả và phần chưa được kiểm.

## Không làm

- Không sửa assertion để làm test xanh.
- Không skip hoặc bỏ qua test (`skip`, `todo`, xóa test) nếu người dùng không yêu cầu.
- Không tuyên bố test đạt khi chưa có output thực tế.
