# @turnweave/gateway

Bản thử nghiệm cho Node.js 22+, TypeScript ESM. Cài từ file .tgz tạo bởi npm pack. Chưa phát hành trên npm.

~~~ts
import { createGateway, ChatCompletionsAdapter } from '@turnweave/gateway'

const ai = createGateway({
  model: process.env.MODEL!,
  provider: new ChatCompletionsAdapter({
    endpoint: process.env.CHAT_COMPLETIONS_URL!, // URL đầy đủ tới endpoint chat completions
    apiKey: process.env.MODEL_KEY
  })
})
for await (const event of ai.stream('Xin chào', undefined)) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
}
~~~

Chạy trên backend. Mỗi stream độc lập. Đăng ký tools qua mảng ReadTool, truyền principal đã xác thực vào tham số thứ hai của stream. Handler nhận input, context và AbortSignal, trả Promise<string>. Chỉ gửi chuỗi đã được phép cho model. Tool đọc do host tin cậy tự kiểm tra quyền bản ghi. Không có sandbox hay cơ chế xác minh handler không ghi dữ liệu.

Gateway nhận tool-call-delta từ provider, ghép arguments, kiểm tra schema, gọi handler tuần tự rồi đưa kết quả trở lại provider. Các sự kiện gồm text-delta, usage, tool-call, tool-result và done. Lỗi làm iterator throw. Không tự retry. maxRounds mặc định 5, bao gồm lượt model trả lời cuối. Truyền AbortSignal ở đối số thứ ba. Chưa hỗ trợ lưu phiên, tool ghi hay phê duyệt.
