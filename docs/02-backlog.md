# 02 · Backlog refactor và migration

> **Đề xuất thay thế:** [05 · SDK stateless](05-stateless-sdk-plan.md) đổi hướng phần coding và ghi mỗi task dưới đây được chuyển đi đâu. Trang này giữ để tra cứu.

[Kiến trúc](01-architecture.md) · [Contract](03-contract.md) · [Cách kiểm chứng](04-migration.md)

Mỗi dòng là một thay đổi có thể review riêng. `[x]` đã có trong workspace này, `[ ]` là công việc còn mở. Cột “Sau” liệt kê phụ thuộc tối thiểu, không phải thứ tự ưu tiên tuyệt đối. Đường dẫn ngắn dùng G = `packages/gateway/src`, C = `packages/coding/src`, H = `apps/cli/src`. Mỗi PR phải chạy test liên quan, giữ được build và tránh thêm import nội bộ.

## M0 · Monorepo và baseline

| ID | Sau | Thay đổi | Nghiệm thu |
|---|---|---|---|
| [x] M01 | — | Chọn snapshot f57664b, giữ MIT, tách thư mục khỏi repo gốc | Không phụ thuộc symlink tới coding-agent, không nhập secret hay user data |
| [x] M02 | M01 | Root private, workspaces apps/* và packages/*, package-lock, manifest và tsconfig | Build theo thứ tự gateway → coding → CLI, Vitest nhận 3 project |
| [x] M03 | M02 | Chuyển host vào apps/cli, lấy đủ bundled skills từ commit, cập nhật đường dẫn và setup test | Cả headless và TUI sử dụng createCodingSession. Entry --version chạy được |
| [x] M04 | M03 | Thay đường dẫn con trong mã production CLI bằng entry package, thêm kiểm tra boundary | Không còn import sâu trong production CLI. Tạm giữ subpath cho test cũ |
| [x] M05 | M02 | Tạo CI Node 22/24 và kiểm tra tarball ngoài monorepo | Script chạy local, cài gateway riêng, compile consumer TS và chạy ví dụ JS. CI remote chưa được chạy |

## M1 · Gateway nhúng và vòng lặp chung

| ID | Sau | Thay đổi | Nghiệm thu |
|---|---|---|---|
| [x] G00 | M02 | Tách model contract, ChatCompletionsAdapter, validateInput, appendToolDelta và toToolCall. Dựng createGateway cho read tool | Ví dụ orders chạy offline. Có test fragment, cancel, schema, tenant, stream lỗi và giới hạn vòng |
| [ ] G01 | G00 | Đóng băng contract sự kiện. Thêm fixture provider chung tại tests/contracts cho cả G và C. Ghi trace rút gọn từng đường | Cùng text, usage, hai tool xen kẽ, providerState và stream lỗi. Giữ khác biệt coding như approval trong fixture riêng |
| [ ] G02 | G01 | Tách hàm đọc một lượt model từ C/agent/core.ts và G/gateway.ts sang G/turn. Truyền output guard, callback và signal qua interface | Stream bị cắt, ID đổi tên, thiếu end hoặc JSON chưa đủ không thực thi. Text đầu tiên đến trước end. Đóng iterator khi hủy |
| [ ] G03 | G01 | Chuyển phần trung lập của C/tools/dispatcher.ts và registry sang G/tools. Tách descriptor, handler, policy, effect, input/output schema | Kiểm tra quyền trước dispatch, kể cả read và gọi trực tiếp theo tên. Trùng tên hoặc sai schema báo lỗi. Từ chối thì callback chạy 0 lần |
| [ ] G04 | G02,G03 | Trích driver điều phối model → tool → model. Cung cấp hook cho budget, policy, evidence và kiểm tra kết thúc. Chuyển G.stream sang driver này | Một nơi duy nhất quản lý pairing. Kết quả có đúng call ID. Không dùng số lần thử tool làm bằng chứng hoàn thành |
| [ ] G05 | G03 | Tách Context theo instance khỏi C/config/settings.ts. Đưa quyền, nguồn instructions, allowlist endpoint và workspace vào host | Hai instance chạy đồng thời với AGENTS.md đánh dấu không lẫn prompt, credentials, tool hoặc cấu hình |
| [ ] G06 | G04,G05 | Hợp nhất C/providers/{registry,router,budget} và retry vào G. Dọn helper provider-state, redact và thông báo trùng. Giữ config local ở CLI | Adapter hiện có vẫn tương thích. Không fallback ra cloud khi cấm. Không replay chuỗi đã stream hoặc thao tác ghi. Usage thiếu phải có cờ |
| [ ] G07 | G04 | Thêm cancellation deadline, giới hạn tool calls, bytes args và output, phân biệt lỗi provider/handler/validation | Dừng được khi model sinh quá nhiều call trong một lượt. Tool lỗi không làm lộ stack, token hoặc dữ liệu tenant |

**Điểm dừng M1:** một host không có Git, file cấu hình hoặc API key thật dùng provider giả để thực hiện hai lượt model qua driver chung. Không sao chép vòng lặp này vào CLI, worker hay server.

## M2 · Chuyển coding thành domain và CLI thành consumer

| ID | Sau | Thay đổi | Nghiệm thu |
|---|---|---|---|
| [ ] C01 | G05 | Tách bootstrap, chọn provider, trust, prompt AGENTS.md, LSP, indexing và lệnh kiểm tra khỏi C/session/session.ts thành createCodingProfile | Profile embedded không chạm workspace. Profile coding giữ plan mode và phát hiện project. Cả hai không tự mở rộng quyền |
| [ ] C02 | G04,C01 | Tách lifecycle, session events và hook xác minh chung. Giữ workspace revision, Git, patch và lệnh recheck tại C | Tool bị từ chối, lỗi đọc và kết quả replay không được tính là evidence mới. Thiếu verifier bắt buộc thì chặn kết luận |
| [ ] C03 | C02,G06,G07 | Nối Agent coding với driver chung. Xóa vòng lặp model/tool cũ sau khi test đối chiếu đạt | Trace G01 tương đương, chỉ còn một nơi đọc model stream và điều phối tool. Giữ gate trước khi công bố kết quả và lifecycle draft |
| [ ] C04 | C03,S01 | Thay nội dung createCodingSession bằng factory sử dụng gateway + profile. Đưa dispatch slash dùng chung vào một controller, giữ xử lý phím và render ở H | Headless và TUI chạy cùng một lệnh ra cùng hành động. Không còn new Session trong UI sản xuất hoặc tự gọi provider |
| [ ] C05 | C03 | Tách quản lý child khỏi C/subagents/worktrees.ts và worker entry. Kiểm tra quyền khi chuyển patch từ child | Child nhận tập con tool, không tự tích hợp patch đã đổi. Kiểm tra cả nguồn và đích rename. Thu hồi worktree khi hủy |
| [ ] C06 | C04,C05 | Chuyển UI strings, command presentation về H. Thay barrel nội bộ tạm bằng API tối thiểu và fixture test riêng. Bỏ wildcard export coding | Không consumer nào cần src, dist hoặc file test-support khi cài tarball. Declaration không import ngược |
| [ ] C07 | C06 | Chạy parity CLI trên gói đóng thật theo [ma trận](04-migration.md). Giữ config cũ và hướng dẫn di trú | Từ thư mục sạch, binary chạy offline với fixture, không có workspace link. Kiểm tra exit code, event JSONL, skill, hủy và resume |

## M3 · Hợp đồng dữ liệu cho business domain

Có thể làm S01 và D01 sau G05, song song về lịch với C02. Các task ghi nghiệp vụ chỉ bật sau khi có cơ chế chống trùng ở backend.

| ID | Sau | Thay đổi | Nghiệm thu |
|---|---|---|---|
| [ ] S01 | G05 | Trích SessionStore và ContextProvider khỏi C/sessions, hỗ trợ host truyền state hoặc adapter. JSONL là tùy chọn của coding | Session không store không tạo file. Replay được JSONL cũ. Mất ghi không làm mất delta trước đó |
| [ ] S02 | S01,G04 | Thêm RunStore, checkpoint có schemaVersion và revision, lưu actionRef trước khi chờ. Hỗ trợ resume có kiểm tra quyền | Hai worker resume cùng revision chỉ một worker nhận việc. Từ chối checkpoint sai tenant, quá hạn hoặc không tương thích |
| [ ] S03 | S02 | Thêm ApprovalProvider, operationKey và biên nhận ERP. Tách quyền phê duyệt khỏi thông tin do model cung cấp | Test timeout sau commit, double click, bản ghi đã đổi, hủy quyền. Không gửi lệnh ghi lần hai khi kết quả chưa rõ |
| [ ] D01 | G05 | SkillProvider bất đồng bộ với list/search/get/resource. Adapter filesystem giữ trong C. UI gọi /skills qua catalog có lọc | Hai tenant trùng tên skill vẫn tách biệt. Liệt kê không gọi LLM. Load đúng phiên bản body khi invoke |
| [ ] D02 | G03,D01 | ToolProvider theo quyền, lazy metadata, executor binding và chọn built-in theo module | Tool bị ẩn không gọi được qua tên hoặc skill. Không gắn quyền từ allowedTools. Báo lỗi nếu thay tool không tường minh |
| [ ] D03 | D02,S01 | Thêm FileProvider, DataProvider, ArtifactStore và một capability báo cáo đơn hàng. Dùng cùng handler cho gọi trực tiếp và qua tool | Dùng datasetRef, ERP tính doanh thu. Đối soát số dòng và tổng. Không gửi toàn bộ bảng vào model |
| [ ] D04 | D03,S03 | Mẫu ERP tích hợp skill báo cáo và hủy đơn có duyệt, chạy ngoài repo | Hai org có cùng DH001, truy xuất đúng order_id. Sau restart lấy receipt chính xác. Không cần coding, shell, LSP |
| [ ] D05 | G06,S01 | Thử domain tài liệu. Trích embedding và retrieval khỏi code-search qua adapter. Chọn một định dạng trước | Ingest → lưu chunks/profile ở host → query có lọc quyền → citation đúng trang. Chặn profile không tương thích |

## M4 · Phát hành và mở rộng

| ID | Sau | Thay đổi | Nghiệm thu |
|---|---|---|---|
| [ ] R01 | C07,D04 | Chốt tên, scope, API public, version tương thích, changelog, migration guide và bộ tarball | Kiểm tra cài gateway riêng và CLI kèm coding ở hai thư mục độc lập trên Node 22/24. Không dùng alias TS hoặc import sâu |
| [ ] R02 | R01 | Phiên bản thử cho một đội ngoài repo, đo tích hợp và hiệu quả | Đo thời gian tới kết quả đúng đầu tiên, p95, chi phí trên kết quả đúng, tỷ lệ cần duyệt. Quyết định phát hành riêng, không tự publish |
| [ ] R03 | S03,D02 | Chỉ thêm apps/server khi có host ngoài Node.js. HTTP/SSE, callback client và reconnect qua seq | Backend thứ hai chỉ cần gọi API. Callback sai run bị từ chối. Không mở shell hoặc endpoint do model chọn |
| [ ] R04 | R02 | Cân nhắc package connector, MCP, OCR, import OpenAPI và gateway managed theo nhu cầu pilot | Mỗi extension có ít nhất một consumer, test quyền và số đo chi phí cài đặt. Không kéo dependency tùy chọn vào core |

**Điểm kết thúc migration CLI là C07.** Các sản phẩm ERP, OCR và server không chặn việc chuyển CLI. Nếu chưa có pilot ghi, giữ phiên bản gateway ở phạm vi đọc và thử riêng C07.
