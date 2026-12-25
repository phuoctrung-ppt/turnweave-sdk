# 03 · Hợp đồng tích hợp

> Trang này mô tả bản 0.0.1. Hành vi của bản đang phát triển nằm ở [README của gateway](../packages/gateway/README.md), hợp đồng đích ở [kế hoạch 05](05-stateless-sdk-plan.md).

## Đang dùng được ở phiên bản 0.0.1

[Ví dụ chạy được](../examples/orders.mjs) dùng provider giả để thấy đầy đủ hai lượt gọi model mà không cần key. Để dùng endpoint thật, xem [README của package](../packages/gateway/README.md). Endpoint phải hỗ trợ Chat Completions streaming và tool calling. Dùng trong backend Node.js.

```ts
import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'

type Principal = { tenantId: string, userId: string }
type Orders = { status(code: string, actor: Principal, signal: AbortSignal): Promise<string> }

export function buildAssistant(service: Orders, endpoint: string, key: string, model: string) {
  return createGateway<Principal>({
    provider: new ChatCompletionsAdapter({ endpoint, apiKey: key }),
    model,
    tools: [{
      name: 'orders_find',
      effect: 'read',
      description: 'Tra trạng thái đơn theo mã hiển thị',
      inputSchema: {
        type: 'object',
        properties: { code: { type: 'string' } },
        required: ['code'],
        additionalProperties: false
      },
      async execute({ code }, principal, signal) {
        if (typeof code !== 'string' || !code.trim()) throw new Error('Thiếu mã đơn')
        return service.status(code, principal, signal)
      }
    }]
  })
}
```

Backend xác thực principal, giới hạn dữ liệu được trả cho model và gọi `assistant.stream(message, principal, signal)`. Adapter tự đọc SSE từ model. Ứng dụng chỉ ánh xạ các sự kiện sang giao diện hoặc giao thức trả về của mình. Khi client ngắt kết nối, hủy signal và đóng iterator.

| Sự kiện | Hành vi đã có | Host nên làm gì |
|---|---|---|
| `text-delta` | Chuyển từng phần nội dung ngay khi nhận | Render dần. Đừng coi text trung gian là xác nhận nghiệp vụ |
| `tool-call` | Có id và name sau khi kiểm tra batch, trước callback | Hiển thị đang tra cứu. Không tự gọi service lần hai |
| `tool-result` | Báo handler đã trả chuỗi. Runtime tự ghép message theo ID | Xóa trạng thái chờ. Nội dung đầy đủ được gửi lại provider, nên handler chỉ trả phần cần thiết |
| `usage` | Số liệu provider phát cho từng lượt | Thu thập theo semantics của adapter, chưa phải tổng chi phí run |
| `done` | Đã nhận end hợp lệ ở lượt cuối không còn tool | Hoàn tất UI. Nếu iterator throw, xử lý lỗi riêng và không đánh dấu thành công |

Hợp đồng hiện tại được định nghĩa tại [gateway.ts](../packages/gateway/src/gateway.ts). Mỗi stream có lịch sử và tập ID riêng, không tự đọc AGENTS.md, không lưu hội thoại. Giới hạn mặc định 5 lượt model tính cả câu trả lời cuối. Dữ liệu truyền qua cloud phụ thuộc endpoint của host. Schema hỗ trợ một tập con JSON Schema, xem [validator](../packages/gateway/src/tools/schema.ts). Chỉ đăng ký handler tin cậy. Thuộc tính read không cô lập tiến trình và không tự cấp quyền nghiệp vụ.

## Hợp đồng đích cho các task tiếp theo

Phần dưới là thiết kế chờ triển khai, không thể gọi bằng bản 0.0.1.

1. **Tool tùy chọn.** Registry kết hợp built-in, service và connector theo danh sách host cho phép. Chọn module, giới hạn cấu hình, thay provider, sau cùng mới thay implementation tường minh. Tách descriptor gửi model khỏi callback, credential, executor và quyền thật. Chỉ metadata được phép xuất hiện trong discovery.
2. **Skill và UI.** `/skills` gọi list theo principal, không dùng LLM. Khi chọn skill, resolve tên theo tenant, nạp nội dung đúng phiên bản, kiểm tra quyền trên tài nguyên. Cache có khóa phiên bản và phạm vi người dùng. Không tự coi instruction trong DB là code có thể chạy.
3. **Hai cách gọi một capability.** Developer biết rõ tham số thì gọi trực tiếp hàm generate/parse để tránh token. Agent dùng wrapper tool trên cùng hàm đó. Cả hai dùng cùng policy, nguồn dữ liệu, schema và validator. Trả artifactRef cho UI, chỉ gửi bản tóm tắt cho model.
4. **Bốn nguồn thực thi.** Callback trong SDK, HTTP tới endpoint đã đăng ký, MCP server hoặc trả yêu cầu cho host gọi rồi resume. HTTP không nhận function JavaScript. Không cho model quyết định endpoint và credential.
5. **Lịch sử do host quản lý.** Một lượt chat liên quan đơn trước chỉ cần activeOrderRef và một số tin gần đây khi cần. Khôi phục tool đang chạy cần checkpoint có thứ tự bước và kết quả ghép cặp. Không tự suy đoán trạng thái transaction từ câu trả lời của model.

### Trace mẫu để nghiệm thu S02 và S03

| Lượt | Bên giữ sự thật | Giá trị minh họa |
|---|---|---|
| Tạo run | Backend xác thực org A, RunStore của ứng dụng cấp run | request req1, session s1, run r1, intent key k1 |
| Tìm đơn | ERP resolve theo tenant và quyền | call c1, code DH001 → order 982 phiên bản 7 |
| Chuẩn bị hủy | ERP tạo action bất biến, host lưu checkpoint | call c2, action a1, approval p1, revision 3 |
| Duyệt sau khi restart | Host kiểm tra lại quyền và nhận quyền tiếp tục nguyên tử | request req2, cùng run r1, approval p1 |
| Hủy | ERP kiểm tra version và lưu biên nhận theo operation key | op1 → receipt tx1 |
| Mất phản hồi | Đọc receipt theo op1. Nếu chưa biết kết quả, chờ đối soát | request req3, cùng run r1. Không tự hủy lần hai |

Không để model tạo principal hay sửa meta.requestId. Trường nghiệp vụ trùng tên nằm trong arguments. Checkpoint do host lưu phải bảo đảm đúng phiên bản và không thể bị trình duyệt sửa nội dung phê duyệt. Chỉ một nơi ghi state cho mỗi transition. Managed storage là chế độ triển khai lựa chọn sau này.

### Trace mẫu cho D05

Ứng dụng lưu file → gateway parse và OCR phần cần thiết → chia đoạn theo cấu trúc → embedding → trả chunks kèm nguồn và phiên bản profile. Khi hỏi, adapter tìm kiếm trong dữ liệu người dùng được phép đọc, gateway rerank và stream kèm nguồn. Nếu embedding model thay đổi, xác nhận tương thích hoặc reindex. So sánh theo kết quả đúng, tính cả chi phí OCR, embedding, truy vấn và kiểm tra thủ công.
