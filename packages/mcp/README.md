# @turnweave/mcp

Cho model dùng MCP server chạy qua stdio. Bản này là **0.1.0-rc.2**.

~~~ts
import { mcpTool, parseServers, requestServer } from '@turnweave/mcp'

const servers = parseServers('{ "mcpServers": { "docs": { "command": "/usr/bin/node", "args": ["/opt/docs/server.mjs"] } } }')
const ai = createGateway({ model, provider, tools: [mcpTool(servers)], authorize })

await requestServer(servers.get('docs')!, signal)                    // liệt kê tool
await requestServer(servers.get('docs')!, signal, 'search', { q: 'x' }) // gọi một tool
~~~

- **`command` phải là đường dẫn tuyệt đối.** Chỉ nhận cấu hình từ nguồn bạn tin.
- **`mcpTool` là tool `write`**, nên `authorize` quyết định từng lần gọi. Chương trình chạy với quyền của người dùng hệ điều hành.
- **Mỗi lần gọi mở một tiến trình mới** ở thư mục home, tối đa 30 giây, rồi đóng. Server cần giữ trạng thái giữa hai lần gọi thì không dùng được.
- Kết quả là dữ liệu không đáng tin, và bị cắt ở 30.000 ký tự kèm ghi chú.
