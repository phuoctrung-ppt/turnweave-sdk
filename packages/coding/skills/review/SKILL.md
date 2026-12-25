---
name: review
description: Review code ở chế độ chỉ đọc, trả về vị trí phát hiện kèm mức độ, lý do và bằng chứng.
when_to_use: Khi người dùng muốn review thay đổi, kiểm tra diff, tìm bug, rủi ro bảo mật hoặc thiếu test trước khi merge.
disable-model-invocation: false
user-invocable: true
allowed-tools: read_file, list_dir, search_code, glob_files, run_command
---
# Review

Review mặc định chỉ đọc. Mục tiêu là tìm vấn đề và chỉ đúng vị trí, không sửa code.

## Cách làm

1. Xác định phạm vi: diff, commit, nhánh hoặc danh sách file. Nếu không rõ, hỏi trước khi review toàn repo.
2. Đọc thay đổi và đoạn code xung quanh để hiểu ngữ cảnh.
3. Tìm: lỗi logic, hành vi sai so với yêu cầu, rủi ro bảo mật, xử lý lỗi thiếu, thiếu test, vi phạm contract.
4. Trả kết quả theo thứ tự mức độ. Mỗi phát hiện ghi: mức độ, vị trí `file:line`, lý do và đề xuất.
5. Nếu không có phát hiện, nói rõ và nêu phần chưa kiểm được.

## Không làm

- Không sửa file và không chạy lệnh có tác động; `run_command` chỉ dùng cho lệnh đọc như `git diff`, `git log`, `git status`.
- Không đưa nhận xét về phong cách khi chưa có vấn đề thực sự.
- Không khẳng định lỗi khi chưa đọc đoạn code liên quan.
