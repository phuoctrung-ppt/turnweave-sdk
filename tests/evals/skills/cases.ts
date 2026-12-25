export type SelectionCase =
  | { id: string; kind: 'top1'; prompt: string; expect: string }
  | { id: string; kind: 'topK'; prompt: string; expect: string[] }
  | { id: string; kind: 'none'; prompt: string }

export interface InvocationCase {
  id: string
  input: string
  expect: string
}

// Prompt tiếng Việt và tiếng Anh. `none` là tác vụ đơn giản không cần skill nào.
// `topK` là tác vụ nhiều skill cùng phù hợp: mọi skill kỳ vọng phải nằm trong top 3.
export const SELECTION_CASES: SelectionCase[] = [
  { id: 'debug-login-500', kind: 'top1', prompt: 'Debug giúp tôi lỗi login trả về 500 khi email có dấu +', expect: 'debug' },
  { id: 'debug-root-cause', kind: 'top1', prompt: 'Tìm nguyên nhân gốc của lỗi thanh toán bị trùng đơn', expect: 'debug' },
  { id: 'test-unit', kind: 'top1', prompt: 'Viết thêm unit test cho hàm parseDate', expect: 'test' },
  { id: 'review-branch', kind: 'top1', prompt: 'Review thay đổi trong nhánh này trước khi merge', expect: 'review' },
  { id: 'refactor-split', kind: 'top1', prompt: 'Refactor module auth để tách hàm validate ra file riêng', expect: 'refactor' },
  { id: 'document-api', kind: 'top1', prompt: 'Viết tài liệu API cho module config', expect: 'document' },
  { id: 'design-landing', kind: 'top1', prompt: 'Thiết kế landing page với hero section và button icon SVG', expect: 'design' },
  { id: 'english-review', kind: 'top1', prompt: 'Please review the diff for security risks', expect: 'review' },
  { id: 'english-debug', kind: 'top1', prompt: 'Debug why the CLI crashes on startup with a stack trace', expect: 'debug' },
  { id: 'none-version', kind: 'none', prompt: 'Cho tôi biết Node.js version hiện tại là bao nhiêu' },
  { id: 'none-greeting', kind: 'none', prompt: 'Xin chào, bạn khỏe không' },
  { id: 'multi-review-test', kind: 'topK', prompt: 'Review code rồi viết test cho phần lỗi vừa tìm', expect: ['review', 'test'] },
  { id: 'multi-debug-refactor', kind: 'topK', prompt: 'Debug lỗi rồi refactor module để tránh lặp lại', expect: ['debug', 'refactor'] },
  { id: 'multi-document-review', kind: 'topK', prompt: 'Viết tài liệu và review thay đổi', expect: ['document', 'review'] },
]

// Commit/PR bị disable-model-invocation: model không được chọn qua heuristic, chỉ người dùng gọi trực tiếp.
export const MODEL_BLOCKED_CASES: { id: string; prompt: string }[] = [
  { id: 'blocked-commit', prompt: 'Commit các thay đổi hiện tại với message phù hợp' },
  { id: 'blocked-pr', prompt: 'Mở pull request cho nhánh này' },
]

export const INVOCATION_CASES: InvocationCase[] = [
  { id: 'direct-commit', input: '/commit fix login', expect: 'commit' },
  { id: 'direct-pr', input: '/pr', expect: 'pr' },
  { id: 'direct-debug', input: '/debug login 500', expect: 'debug' },
  { id: 'direct-plan', input: '/plan', expect: 'plan' },
]
