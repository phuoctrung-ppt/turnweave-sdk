# Turnweave

Gateway AI nhúng cho Node.js. Ứng dụng đăng ký tool theo nghiệp vụ và nhận sự kiện streaming. Đội tích hợp vẫn kiểm soát danh tính, dữ liệu và quyền trên từng bản ghi.

**Mốc hiện tại là monorepo chạy được và một luồng chỉ đọc.** Package gateway dùng độc lập. CLI cũ vẫn mang tên lệnh `keelson`, đã dùng chung một phần lõi qua package coding. Việc chuyển toàn bộ vòng lặp CLI sang gateway còn trong [backlog](docs/02-backlog.md).

## Chạy từ source

Node.js 22 trở lên, npm workspaces. Đứng tại thư mục chứa file này.

```sh
npm ci
npm run build
node examples/orders.mjs
node apps/cli/dist/index.js --version
npm test
npm run check:pack
```

Ví dụ offline có kết quả `DH001 · Đang xử lý`. Không cần API key. `npm run check` chạy build, test và kiểm tra cài package. `npm run dev` mở CLI tương thích, dùng cấu hình Keelson hiện có. Không chạy CLI với repository không tin cậy.

## Cài gateway vào một dự án khác

```sh
# Trong turnweave
npm run build -w @turnweave/gateway
npm pack -w @turnweave/gateway --pack-destination .
# Trong project Node.js của bạn
npm install ~/Desktop/idea/turnweave/turnweave-gateway-0.0.1.tgz
```

Xem [API và giới hạn của gateway](packages/gateway/README.md), [ví dụ ERP](examples/orders.mjs) và [tài liệu di trú](docs/README.md). Chưa xuất bản registry. Đường dẫn tuyệt đối ở trên chỉ minh họa vị trí trên máy hiện tại.

## Nguồn và giấy phép

Tạo từ các file được Git quản lý ở commit `f57664b` của `~/Desktop/coding-agent`, không sao chép cấu hình cá nhân, lịch sử phiên, thay đổi chưa commit, website hay Git history. Mã nguồn dẫn xuất giữ [MIT License](LICENSE). Không đồng bộ tự động với repository gốc. Tên Turnweave là phương án làm việc.
