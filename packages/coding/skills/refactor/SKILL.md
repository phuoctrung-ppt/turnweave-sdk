---
name: refactor
description: Tái cấu trúc code nhưng giữ nguyên hành vi, có test baseline trước và so sánh sau thay đổi.
when_to_use: Khi người dùng muốn đổi cấu trúc, đổi tên, tách module, gộp code trùng hoặc làm code dễ đọc hơn mà không đổi hành vi.
disable-model-invocation: false
user-invocable: true
allowed-tools: read_file, list_dir, search_code, glob_files, write_file, str_replace, apply_patch, run_command
---
# Refactor

Hành vi và public contract phải giữ nguyên. Thay đổi cấu trúc là mục tiêu duy nhất.

## Cách làm

1. Xác định hành vi cần giữ: public API, output, exit code, định dạng dữ liệu.
2. Kiểm tra test bao phủ phần sẽ đổi. Nếu thiếu, thêm characterization test trước khi sửa.
3. Chạy test baseline trước khi sửa và ghi kết quả.
4. Refactor theo bước nhỏ; sau mỗi bước chạy lại test.
5. So sánh sau cùng: test, typecheck và output chính trước/sau. Báo cáo rõ điều gì đã đổi và điều gì được giữ nguyên.

## Không làm

- Không sửa hành vi nhân tiện trong lúc refactor.
- Không đổi public contract trừ khi người dùng yêu cầu rõ.
- Không sửa test để khớp với code mới khi test đó đang kiểm hành vi cũ.
