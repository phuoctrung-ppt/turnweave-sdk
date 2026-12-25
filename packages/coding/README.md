# @turnweave/coding

Biến [`@turnweave/gateway`](../gateway/README.md) thành agent làm việc với codebase: đọc, tìm, sửa file và chạy lệnh, có hỏi trước.

```sh
npm install @turnweave/gateway @turnweave/coding   # chưa có trên npm, hiện cài từ hai file .tgz
```

## Agent ghép sẵn

```ts
import { createGateway } from '@turnweave/gateway'
import { codingAgent } from '@turnweave/coding'

const ai = createGateway({
  model,
  provider,
  ...codingAgent({
    workspaceRoot: '/repo',
    approve: async (request, context, signal) =>
      request.kind === 'change'
        ? hoiNguoiDung(request.change.path, request.change.diff, signal)
        : hoiNguoiDung(request.command.command, request.command.danger, signal),
    permissions: { allow: ['run_command:npm test'], deny: ['run_command:git push *', '*:secrets/**'] },
    instructions: 'Bạn là trợ lý của đội Thanh toán.',
  }),
})
```

`codingAgent` trả `tools`, `authorize`, `instructions` và `limits` (50 vòng, 150 tool call, tool chạy tối đa 610 giây). Muốn thay phần nào thì đặt phần đó sau `...codingAgent(...)`.

| Tùy chọn                                               | Mặc định                                      | Ý nghĩa                                                                                               |
| ------------------------------------------------------ | --------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `workspaceRoot`                                        | Bắt buộc                                      | Thư mục, hoặc hàm `(context) => thư mục`                                                              |
| `approve`                                              | Không có                                      | Hỏi người dùng. Trả `true`, `false` hoặc `{ deny: lý do cho model }`                                  |
| `mode`                                                 | `ask` nếu có `approve`, ngược lại `read-only` | Xem bảng dưới. Nhận cả hàm `(context) => mode`                                                        |
| `permissions`                                          | `{}`                                          | Luật `allow` và `deny`. Nhận cả hàm theo `context`                                                    |
| `instructions`                                         | Không có                                      | Thêm vào prompt có sẵn của gói                                                                        |
| `projectInstructions`                                  | `true`                                        | Đọc `AGENTS.md` (không có thì `CLAUDE.md`) ở gốc workspace vào prompt, đọc lại mỗi lượt, tối đa 32 KB |
| `tools`, `authorize`                                   | Không có                                      | Tool của bạn. Tool `write` cần `authorize` hoặc luật `allow`                                          |
| `env`, `secrets`, `allowSecretFiles`, `maxOutputBytes` |                                               | Như ở các tool bên dưới                                                                               |

| `mode`      | Sửa file và chạy lệnh                              |
| ----------- | -------------------------------------------------- |
| `ask`       | Hỏi `approve`, trừ khi có luật `allow`             |
| `auto`      | Chạy luôn. Lệnh nguy hiểm bị chặn, không hỏi       |
| `read-only` | Từ chối tất cả                                     |
| `plan`      | Từ chối tất cả, và model trả lời bằng một kế hoạch |

### Luật

Luật là `tool` hoặc `tool:mẫu`. `*` là mọi tool của gói này.

- `run_command:npm test` khớp đúng lệnh đó. `run_command:git log *` khớp thêm mọi tham số.
- `edit_file:src/**` so đường dẫn tính từ gốc workspace, kể cả sau khi đi qua symlink.
- **`deny` xét trước, ở mọi `mode`, kể cả với tool đọc.** Lệnh con trong `&&`, `sh -c`, `$(...)` cũng bị xét. Lệnh không phân tích được thì bị từ chối.
- **`allow` không bỏ qua được câu hỏi với lệnh nguy hiểm**, và không áp dụng cho lệnh có `&&`, `|`, `>`, `$`.
- Tên tool sai làm `codingAgent` throw `ConfigError`, để lỗi gõ nhầm không mở ra thứ bạn muốn chặn.
- Luật `deny` theo đường dẫn không lọc kết quả của `search_code` và `glob_files` khi tìm từ thư mục cha, và lệnh shell vẫn đọc được file đó. Muốn giấu hẳn thì để file ngoài workspace.

### Skill

Skill là một thư mục có `SKILL.md`: phần đầu ghi `name` và `description`, phần sau là hướng dẫn cho một loại việc. Prompt chỉ chứa tên và mô tả. Model gọi tool `load_skill` để nạp nội dung khi việc cần đến.

```ts
import { builtinSkills, codingAgent } from '@turnweave/coding'

...codingAgent({
  workspaceRoot,
  skills: [
    { source: 'global', path: '/home/me/.config/my-app/skills' },
    { source: 'project', path: `${workspaceRoot}/.agents/skills` },
    builtinSkills,
  ],
})
```

- Không đặt `skills` thì chỉ có `builtinSkills`: `code-review`, `frontend-design`, `problem-solving`, `repository-discovery`, `skill-creator`. Đặt `[]` để tắt, khi đó không có tool `load_skill`.
- **Trùng tên thì thư mục đứng trước thắng.** Nên để nguồn bạn tin nhất ở đầu, vì skill trong repo lạ có thể viết điều bạn không muốn.
- Skill không cho model thêm quyền: `mode`, luật và `approve` vẫn áp dụng. Luật `load_skill:tên` chặn một skill.
- `disable-model-invocation: true` ở phần đầu nghĩa là chỉ người dùng mới gọi được.
- `loadSkills(directories)` trả `{ skills, problems }` để hiển thị. `skillPrompt(skill, task?)` trả câu cần gửi khi người dùng tự gọi skill.
- `skillUsage(skills, messages)` trả số byte mỗi nguồn đang chiếm. Chia cho `bytesPerToken` của `ai.contextUsage()` để ra token.

`frontend-design` và `skill-creator` theo giấy phép Apache 2.0 kèm trong thư mục của chúng. `skill-creator` đã được sửa so với bản gốc. Nguồn của `problem-solving` ghi ở `references/attribution.md` của nó.

`initPrompt(focus?)` trả câu yêu cầu viết `AGENTS.md`, để làm lệnh như `/init`. `loadProjectInstructions(root)` cho biết file nào đang được dùng.

`reviewPrompt({ diff, leftOut?, focus? })` trả câu yêu cầu review một thay đổi, để làm lệnh như `/review`. Nên chạy ở mode `read-only`. Bạn tự lấy diff, và nội dung đó được gửi cho model, nên hãy bỏ các file mà `isSecretFile(path)` trả `true`: đó là cùng danh sách mà các tool đang giấu.

`AGENTS.md` đến từ repo, nên repo lạ có thể viết vào đó điều bạn không muốn. Prompt nói rõ file này không cho thêm quyền, nhưng đừng dùng `auto` trên repo bạn không tin.

## Dùng riêng từng tool

`codingTools` chỉ đọc. `editingTools` sửa file và `commandTools` chạy lệnh, cả hai hỏi bạn trước mỗi lần.

```ts
import { codingTools } from '@turnweave/coding'

const ai = createGateway({
  model,
  provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...toolCuaBan],
  limits: { maxRounds: 30, maxToolCalls: 100 }, // mặc định 5 vòng là quá ít để đọc code
})
```

| Tool          | Làm gì                                        | `data` trong sự kiện `tool-result`        |
| ------------- | --------------------------------------------- | ----------------------------------------- |
| `read_file`   | Đọc một đoạn file text, kèm số dòng và sha256 | `path`, `start`, `end`, `total`, `sha256` |
| `list_dir`    | Liệt kê một thư mục                           | `path`, `entries`                         |
| `search_code` | Tìm chuỗi nguyên văn trong nội dung file      | `query`, `matches`, `files`               |
| `glob_files`  | Tìm file theo tên                             | `pattern`, `files`                        |

| Tùy chọn           | Mặc định | Ý nghĩa                                                                   |
| ------------------ | -------- | ------------------------------------------------------------------------- |
| `workspaceRoot`    | Bắt buộc | Thư mục, hoặc hàm `(context) => thư mục` khi mỗi người dùng có repo riêng |
| `allowSecretFiles` | `false`  | Mở các file thường chứa bí mật                                            |
| `maxOutputBytes`   | 30000    | Độ dài kết quả. Giữ thấp hơn `limits.maxToolOutputBytes` của gateway      |

## Sửa file

```ts
import { codingTools, editingTools } from '@turnweave/coding'

const edits = editingTools({
  workspaceRoot: '/repo',
  approve: async ({ path, created, diff, added, removed }, context, signal) => hoiNguoiDung(path, diff, signal),
})
const ai = createGateway({
  model,
  provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...edits.tools],
  authorize: edits.authorize, // bắt buộc khi có tool ghi
})
```

| Tool         | Làm gì                                        |
| ------------ | --------------------------------------------- |
| `edit_file`  | Thay một đoạn text trong file có sẵn          |
| `write_file` | Tạo file mới, hoặc thay toàn bộ nội dung file |

`data` của cả hai là `path`, `created`, `added`, `removed`, `sha256`.

- **Chỉ `true` mới được ghi.** Mọi câu trả lời khác là từ chối, và model được dặn không thử lại cách khác. `{ deny: lý do }` cho model biết vì sao.
- **Thứ được duyệt là thứ được ghi.** Mỗi lần sửa phải kèm sha256 của file lúc đọc. File đổi sau đó, kể cả khi đang chờ duyệt, thì không có gì được ghi.
- **`diff` chứa text của model và của file.** Hãy escape trước khi hiển thị trên web hay terminal.
- Thời gian chờ duyệt tính vào `limits.deadlineMs`.
- `edits.authorize` cho tool `read` chạy và từ chối tool `write` khác. Có tool ghi của riêng bạn thì viết `authorize` riêng rồi gọi nó từ đó.
- Không có tool xóa hay đổi tên file.

## Chạy lệnh

```ts
const commands = commandTools({
  workspaceRoot: '/repo',
  approve: async ({ command, cwd, timeoutMs }, context, signal) => hoiNguoiDung(command, signal),
})
const ai = createGateway({
  model,
  provider,
  tools: [...codingTools({ workspaceRoot: '/repo' }), ...edits.tools, ...commands.tools],
  authorize: (call, tool, context, signal) => (call.name === 'run_command' ? commands : edits).authorize(call, tool, context, signal),
  limits: { toolTimeoutMs: 610_000 }, // mặc định 30 giây sẽ cắt ngang lệnh dài
})
```

**Đây không phải sandbox.** Chương trình mà lệnh khởi động có toàn quyền của tiến trình đang chạy: tự đọc được `.env`, ghi được ra ngoài `workspaceRoot`, gọi được mạng. Đừng mở cho người dùng mà bạn không tin, và đừng để `approve` luôn trả `true` trên server.

### Lệnh bị chặn

| Nhóm       | Ví dụ                                                                                                             | Xử lý                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Bí mật     | `cat .env`, `printenv`, `cat ~/.ssh/id_rsa`                                                                       | Luôn từ chối, không hỏi `approve`. Model được dặn dùng mock. Mở bằng `allowSecretFiles`       |
| Quyền root | `sudo`, `su`, `chmod u+s`, `docker run --privileged`                                                              | Luôn từ chối. Trên Linux có `setpriv` thì kernel cũng chặn, kể cả khi `sudo` nằm trong script |
| Nguy hiểm  | `rm -rf src`, `git reset --hard`, `git push`, `psql`, `DROP TABLE`, `curl … \| sh`, `ssh`, ghi ra ngoài workspace | Gọi `approve` với `danger` là lý do. Đừng tự động duyệt những lệnh này                        |

`approve` trả `{ deny: lý do }` để nói cho model biết vì sao. Giá trị trong `.env`, khóa riêng và `.npmrc` ở mọi thư mục của workspace (trừ `node_modules`), cùng những gì bạn đưa vào `secrets`, được thay bằng `[secret]` trong output.

Bộ lọc này đọc nội dung lệnh, nên nó chặn được sơ suất chứ không chặn được lệnh cố tình giấu mình, ví dụ trong một script. Muốn chắc chắn, hãy chạy trong container và đừng để khóa thật ở đó.

- `data` là `command`, `exitCode`, `timedOut`. Exit code khác 0 cho `ok: false`.
- Lệnh kết thúc, hết giờ hoặc bị hủy thì mọi tiến trình nó mở cũng dừng, trừ tiến trình tự tách khỏi nhóm bằng `setsid`.
- Biến môi trường có tên giống khóa (`*_KEY`, `*TOKEN*`, `*SECRET*`, `SSH_AUTH_SOCK`...) hoặc URL chứa mật khẩu bị bỏ. Cần biến nào thì đưa lại qua `env`.
- Model chọn thời hạn, mặc định 120 giây, tối đa 600. Output dài giữ phần đầu và phần cuối.
- Cần `/bin/sh`, nên không chạy trên Windows.

## Phạm vi truy cập

Phần này áp dụng cho tool đọc, tìm và sửa file, không áp dụng cho lệnh.

- **Không đọc hay ghi ra ngoài `workspaceRoot`**, kể cả qua `../`, đường dẫn tuyệt đối hoặc symlink.
- **Chặn file bí mật** theo tên: `.env` và `.env.*` (trừ mẫu như `.env.example`), khóa riêng (`*.pem`, `*.key`, `id_rsa`...), `.npmrc`, `.netrc`, `.git`, `.ssh`, `.aws`, `.kube`. Khóa viết thẳng trong file nguồn thì không bị phát hiện.
- **Nội dung đọc được sẽ gửi tới nhà cung cấp model.** Chỉ mở repo mà bạn được phép gửi đi.
- `search_code` và `glob_files` bỏ qua `node_modules` và những gì `.gitignore` loại. `read_file` thì vẫn đọc được các file đó nếu biết đường dẫn.
- Đây không phải sandbox. Nếu người khác có thể đổi symlink trong workspace cùng lúc tool chạy, hãy cô lập ở tầng hệ điều hành.

Ví dụ chạy được: [`examples/coding/ask.mjs`](../../examples/coding/ask.mjs).

## Đọc nhiều file một lần

`parallelReads: true` thêm tool `read_files`, đọc 2 đến 4 file cùng lúc. Mỗi file qua đúng luật của `read_file` và được một phần tư `maxOutputBytes`. File dài hơn thì kết quả ghi rõ đã đọc tới dòng nào.

Khi chỉ kiểm tra luật mà chưa gắn tool, khai tên các tool đó trong `extensionNames`.

## Hoàn tác

```ts
const history = await Checkpoints.open(workspaceRoot, historyFile) // new Checkpoints() nếu chỉ cần giữ trong bộ nhớ
const ai = createGateway({ model, provider, ...observeCoding(coding, workspaceRoot, mayRead(permissions, workspaceRoot)) })

const { wrote, ran } = history.start(question) // đưa vào context của lượt chat, cùng started và finished
history.preview(id) // file nào sẽ đổi
await history.undo(id, shellPaths)
```

- **`observeCoding(profile, root, allowedPath, consent?)`** báo cho context biết từng tool call và từng file bị đổi, theo `CodingObserver`. `consent` chỉ siết thêm quyền, không nới được.
- **File do lệnh shell đổi** có thể lẫn chỉnh sửa của người dùng. `preview` đánh dấu chúng là `shell`, và `undo` dừng trước khi ghi nếu thiếu đường dẫn nào trong tham số thứ hai.
- **File bị lệnh shell xóa** được tạo lại, kèm thư mục và quyền của nó. `preview` ghi `deleted: true`.
- **Snapshot shell có giới hạn:** chỉ trong repo Git, bỏ qua file bị ignore và link, tối đa 2.000 file, 1 MiB mỗi file và 32 MiB tổng. File chưa commit được ưu tiên. File mới do lệnh tạo ra không bị xóa khi hoàn tác.
- **`historyFile`** giữ nội dung cũ của file, nên đặt ngoài workspace, ở nơi chỉ người dùng đọc được. Nhiều tiến trình dùng chung được. Gọi `await history.refresh()` trước khi hiện danh sách. Lịch sử đổi sau lần xem đó thì `undo` từ chối.
- **Không lưu được lịch sử sau khi đã ghi file** thì tool báo lỗi, nhưng file vẫn đã đổi.
