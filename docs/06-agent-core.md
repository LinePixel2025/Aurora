# 06 · Agent 内核设计

状态：`已定稿`（v1 基线；P3 已完成——会话 / 工具循环 / Skill 执行 / MCP 客户端均已落地，
"已定稿"指设计不变，实现细节见各节标注的 v1 / P3 范围）。
2026-09 工具面扩充：电脑操控工具新增 `edit_file` / `grep` / `glob`（见 §11.5 / §11.6），
`run_command` 新增免确认模式列表（§11.7），系统提示词改为「静态在前、易变在后」并补上
prompt caching 的前缀稳定化与命中观测口径（§21）。
v0.2.8 内核新增**运行档**：`AgentHostDeps.runProfileFor` + `RunProfile`（人设 / `## 本次运行` /
`hiddenTools`）与请求级工具摘除（`ToolSource` / `filterTools`，见 §5.2）—— 唯一消费方是
自动化触发的会话（docs/13 §7.1）。

## 1. 目标

**可感知**（系统状态进上下文）、**可扩展**（Skill / MCP）、**可测试**（纯 Node，不依赖 Electron / DOM）。

## 2. 分层

| 层 | 职责 | 模块 |
|---|---|---|
| 提供者层 | 模型接入与流式输出 | `llm` |
| 会话层 | 消息历史、多窗口会话、持久化 | `session` |
| 执行层 | 工具调用循环 | `loop` |
| 能力层 | Skill、MCP 工具 | `skills`、`mcp` |
| 感知层 | 系统状态采集（主进程实现，内核消费） | `perception` |
| 编排层 | 上下文组装、主动引导 | `context`、`proactive` |

## 3. LLM 提供者

```ts
export interface LlmProvider {
  id: string;
  chat(req: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent>; // 流式
  listModels?(): Promise<ModelInfo[]>;
  testConnection(): Promise<TestResult>;
}
```

- 稳定实现 `OpenAiCompatProvider`：`baseURL + apiKey + model`，兼容 DeepSeek / OpenAI / Ollama / vLLM 等（见 ADR-003）；
  第二个实现 `OpenAiResponsesProvider`（OpenAI **Responses API**，v22 新增）见 §3.2。
  多模态（图片输入）见 §3.1。
- 设置中可保存多组模型配置并切换默认；思考等级等参数可调（v23 起随模型绑定，见下）。
  另有一份候选列表 `llm.providers.<id>.modelList` 只决定 UI 里能选什么，
  内核侧只认生效的 `(providerId, model)`，见 08 §1/§5。
- **会话级模型（本轮）**：每个会话可以覆盖「用哪个模型」——覆盖写在**会话文件自身**
  （`sessions/<id>.json` 的 `meta.llm = { providerId, model }`，经 `chat:setSessionModel` 写入 /
  清除），**不是配置项、不进 `CONFIG_VERSION` 迁移链**（与 `meta.projectId` / `meta.permissionMode`
  同一条零迁移路子）。解析链为：**会话覆盖 > 全局 `llm.active` + 该 provider 的 `model`**
  （只有 `llm.active` 指向 `center-llm` 时才走 Center 官方语言模型）。官方能力开启不再抢占
  全局默认：用户在本机 Provider 上选的默认一直生效，直到显式选择官方模型。覆盖里的 provider
  已被删除 / model 为空时**静默回落全局**（逐次执行不刷 warn，与 `meta.projectId` 绑定失效同款）；
  Center 官方不可用时继续按现有回落与运行态提示处理。
  存 `(providerId, model)` **一对**而不是只存 model：模型名可跨 provider 重名，且思考等级等参数
  是 `providers.<pid>.modelParams[<model>]` 名下的（见下），只存 model 会在切 provider 后取错参数表。
  取值口径：内核每轮经注入的 `AgentProviderFactory.createForSession({ sessionId })` 现解析
  （`provider.create()` 仍是全局语义、`isReady()` 仍看全局；未注入 `createForSession` 的老装配器
  行为逐字不变）；子代理（§19）经 `parentSessionIdOf` 剥回父会话，**继承父会话的模型**。
  **v46 起子代理可单独固定模型**（§19.6）：解析链变成
  **子代理配置的模型 > 会话覆盖 > 全局 `llm.active`**——`provider.create({ sessionId, model })`
  多了一个显式目标 `{ providerId, model }`，装配层先试它，构造不出来（provider 已删 / 模型为空 /
  Key 缺失 / 官方模型下线）就**回落**会话 / 全局档并记 debug，不把这次派生打挂；
  回落事实由 `task` 工具比对实际模型后写进工具结果与快照（不静默换模型）。
  Center 的 `session.setModel` 远程命令（docs/12 §6.3）走同一个 `SessionStore.setModelOverride`；
  网页端会话行可看可切（docs/12 §6.3）。
  对话窗输入区的模型选择器采用「模型来源 + 模型」双下拉：来源为 `Center 官方` / `用户模型`，
  不再提供「跟随全局」清除项。没有 `meta.llm` 的旧会话先如实显示当前实际生效的全局选择，
  但不立即写盘；用户首次切换来源或模型时才写入覆盖。`用户模型` 聚合全部非 `center-*` Provider
  的 `model` 与 `modelList`，保存的仍是 `providerId + model` 一对。Center 模型选中后，
  思考等级按其目录参数只读展示，不允许改本地 `center-llm` 参数。
- 可靠性：指数退避重试、单请求超时（默认 60s）、流式中断可取消（AbortSignal 贯穿到 IPC）。
- `ChatRequest.reasoningEffort` 由
  `llm.providers.<id>.modelParams.<modelId>.reasoningEffort` 驱动，取值
  `auto | low | medium | high`；`auto`（默认）时**不下发** `reasoning_effort` 字段。
  设置页「AI 模型」的模型行内参数与对话窗输入区的「思考」下拉**两处入口写的是同一个字段，
  没有第二份来源**：改哪一处，下一次请求都按新值下发。（等级**本身不按会话覆盖** ——
  会话级模型只决定「用哪个模型」，等级随该模型的参数表取，见上条。）
  **v23 起思考等级随模型绑定**：`modelParams` 是**按模型 id 键的参数表**
  （`Record<modelId, { reasoningEffort, contextWindow, vision }>`；`modelList` 仍是 `string[]`
  候选列表），参数取的是**当前生效模型**（`llm.providers.<id>.model`）名下的那一份 ——
  `model` 是唯一生效值、参数随之取，切模型即切等级。未命中的键由唯一入口
  `resolveModelParams(provider, modelId?)` 回落默认
  （`{ reasoningEffort: 'auto', contextWindow: 0, vision: false }`，`modelId` 缺省取 `provider.model`）；
  主进程 / 渲染层 / Center 三处取值都走它，不各写一套。

### 3.1 多模态输入（图片进模型，v22）

- **线上形状**：`ChatRequestMessage.images?: LlmImageInput[]`，其中
  `LlmImageInput = { mimeType, dataBase64, name?, detail? }`（`dataBase64` 是**裸 base64**，
  不带 `data:` 前缀）。非空时该条消息的 `content` 由字符串变成 **content parts 数组**：
  正文一段 `{ type: 'text', text }` + 每张图一段
  `{ type: 'image_url', image_url: { url: 'data:image/png;base64,…' } }`。
  正文为空时**只发图片分片**、不发空 text 分片 —— 部分服务把空 text 当「空消息」直接 400。
- **落地链**：渲染层拖入 / `Ctrl+V` 粘贴的附件始终是**绝对路径**（`SendMessageRequest.attachments`，
  没有第二套上传通道）。主进程按扩展名分流：`png / jpg / jpeg / webp / gif / bmp` 是图片，其余仍走
  `extract.ts` 提取文本 —— 同一轮里「一段提取文本 + 若干图片」可以并存，两者走的是同一条
  `chat:send`（图片路径经 `agent.send({ images })` 透传给内核，内核用注入的 `loadImages`
  端口读成 base64）。
- **Center 网页输入（2026-10-18）**：网页端 composer 粘贴的图片先存进 Center 的 24h 临时文件，
  `session.input` 只带 `fileId`；客户端下载到本地后**走与 `chat:send` 同一个
  `prepareAttachments`**（`main/attachment-prepare.ts`），因此 vision 开关、文档提取、8 MiB / 5 张
  上限与降级文案完全同源，不存在第二套“远程附件”规则。
- **会话历史存路径、不存 base64**（`StoredMessage.images?: string[]`）：会话文件体积不被图片
  撑大（一张 4 MB 的图 base64 后是 5.3 MB，几轮对话就能把 `sessions/*.json` 顶成几十 MB），
  跨轮次续聊时按路径**重新读盘**，用户追问「刚才那张图里的公式」时模型仍看得到图。
  代价是历史里那份图片会被重复计费（与「图片一直留在上下文里」的通行做法一致）。
  文件被删 / 读不出时**该轮跳过这张图并记 warn**：不编造内容，也不因此让整轮请求失败。
- **能力开关：当前生效模型在 `modelParams` 里的 `vision`（默认 `false`）**：模型是否支持图片
  输入因模型而异，与本仓库不做内置模型表的口径一致（`vision` 与 `contextWindow` 同处一张参数表）。
  判据是当前生效模型（`llm.providers.<id>.model`）在
  `llm.providers.<id>.modelParams.<modelId>` 里的 `vision`，未命中的键由 `resolveModelParams`
  回落**缺省关**（`vision: false`）。关闭时图片按**未读取**降级成
  一行文字（`【附件】a.png：内容未读取（当前模型未开启图片输入）`），请求体里不出现图片分片 ——
  对不支持视觉的模型发图片会被服务端 400，**整个对话都用不了**，这个开关就是那道闸。
- **上限**：单图 `IMAGE_MAX_BYTES`（8 MiB，超出按未读取处理并在降级文案里写明原因）、
  单轮附件数沿用既有的 `MAX_ATTACHMENTS`（5，图文合计）。`detail` 字段在类型里预留但**当前不下发**
  （多数网关不认它）。
- **工具产出的图片（图像工具，见 §25）**：`view_image` / `screenshot` / `clipboard_read_image`
  的结果图走一条独立于附件的通路 —— `ToolResult` 新增 `images`（`{ path, image }`，`image` 是端口
  已读好的 `LlmImageInput` 裸 base64）：**路径随 tool 消息落盘**（`StoredMessage.images`，与用户附件
  存路径同款），**图片内容作为一条合成 user 消息**在本轮**全部 tool 结果之后**下发 —— 同轮多工具调用
  时插在中间会破坏 tool_call ↔ tool 的配对，服务端直接 400。历史重放时同样补这条合成 user 消息，
  图片经既有 `resolveImages` 解析，因此关闭态返回空数组的那道闸门自动生效；回放口径与用户拖入的附件
  一致（存路径、跨轮重放）。`generate_image` 只回路径 + 渲染层预览（§15.2），不走这条通路。

### 3.2 Responses API（`type: 'openai-responses'`，v22）

- `llm.providers.<id>.type` 由单值枚举扩为 **`openai-compat | openai-responses`**（纯增量，
  旧配置天然合法，见 08 §1）。前者走 `POST {baseUrl}/chat/completions`（既有实现不动），
  新增的 `OpenAiResponsesProvider` 走 `POST {baseUrl}/responses`，`stream: true`。
  装配层（`createProviderFactory`）按 `config.type` 分派，其余（思考等级 / 图片输入 / 附件）
  两套协议共用同一份上层逻辑。
- **请求映射**：**首条** `system` 消息（系统提示词）→ 顶层 `instructions`；其余 `system` 消息
  （如技能正文与附件文本）**保留在 `input` 里的原位**、以 `{ role: 'system', content: [...] }`
  下发 —— 这样「易变内容靠尾部」的性质与 chat-completions 侧一致，前缀缓存不被破坏。
  用户 / 助手消息 → `{ role, content: [{ type: 'input_text' | 'output_text' }, { type: 'input_image', image_url }] }`；
  assistant 的每次工具调用是**独立条目** `{ type: 'function_call', call_id, name, arguments }`，
  工具结果是 `{ type: 'function_call_output', call_id, output }`（顺序按对话原序，不能合并进上一条消息）。
  `tools` 用**扁平**形状 `{ type: 'function', name, description, parameters }`（不套 `function` 一层）。
  `reasoningEffort` → `reasoning: { effort }`；`jsonObject` → `text: { format: { type: 'json_object' } }`；
  `max_output_tokens` **仅在给了值时才出现**（不认这个字段的推理模型会 400）。
  **v23 起请求体不再下发 `temperature`**：主流 Agent（Claude Code / Codex 一类）不设该参数，
  由服务商默认值决定 —— 桌面装配层不再由配置喂值。内核侧的 `ProviderConfig.temperature?: number`
  这个可选能力**保留**（`fakeProvider` / 子任务 `task.ts` / 单测仍在用），只是配置里已无此字段。
  **`store: false` 恒定下发**：不在服务端留存会话（docs/11 的隐私口径）。
- **事件映射**（SSE 的 `data:` 负载统一带 `type` 字段）：
  `response.output_text.delta` → `text`；
  `response.reasoning_summary_text.delta` / `response.reasoning_text.delta` → `reasoning`；
  `response.output_item.added`（`item.type === 'function_call'`）开一条工具调用、
  `response.function_call_arguments.delta` 累加参数、`response.output_item.done` 收口并
  `yield { type: 'tool_call' }`；
  `response.completed` 带 `usage`（`input_tokens` / `output_tokens` / `total_tokens`，缓存命中读
  `input_tokens_details.cached_tokens`）与收尾原因；`response.failed`、`response.incomplete`
  （`incomplete_details.reason === 'max_output_tokens'` → `length`）与顶层 `{ type: 'error' }`
  映射为 `error` 事件 / 收尾原因。
- **工具调用 id 用 `call_id`**（形如 `call_…`），**不是**条目 id（`fc_…`）：下一轮的
  `function_call_output.call_id` 必须与它配对，拿条目 id 会被服务端直接拒绝、
  表现为「工具跑完了但对话再也继续不下去」。
- **可靠性**：超时 / 取消 / 指数退避 / 错误码 / `listModels` / `testConnection` 全部复用
  §3 抽出的共享传输层（`llm/transport.ts`），两个 provider 在这些行为上逐字一致；
  唯一的差异是 chat-completions 专有的 `stream_options` 降级重试，Responses 侧不适用。

## 4. 会话管理

- 会话划分（v1）：**快速会话**（交互窗侧栏「快速」栏）× 1，**完整会话**（AI 交互窗口）× 1，
  设置引导会话复用完整会话窗口。快速会话与完整交互窗**共用同一个窗口**，靠交互窗侧栏
  （「快速 / 会话」双栏）切换；独立小窗已删除，后续可扩展多会话列表。
- 会话 id 由显式对话上下文映射（`main` / `quick` / `settings`，`useChat(windowName, context)`），
  仅允许 `[A-Za-z0-9_-]`；非法值归一为 `settings`（防路径穿越）。
- 持久化：`userData/sessions/<sessionId>.jsonl`（v8，含工具消息）。一行一个完整 JSON：
  `header` 首行且唯一，`message` 每追加一条写一行，`meta` 保存 meta / asks / 工具卡覆盖表的
  最新完整快照，`compact` 仅作紧凑写审计。后续 `append()` 只追加日志，不再序列化整个历史；
  `clear`、触顶截断或日志超过 8 MiB / `max(4000, maxMessages × 2)` 行时才用
  「临时文件 + rename」原子 compaction。追加与 300ms 防抖沿用同一套 `FileSystemPort`，
  退出前 `flush()`；写失败保留待写状态并在下次重试。
  加载容忍末尾半行与坏行并记 warn；`header` 缺失或版本不符才备份为
  `<sessionId>.corrupt-<ts>.json` 后重建。系统提示词**不落盘**，每次请求重新组装。
  2000 条环形上限仍在 `append()` 触顶时丢弃最旧消息，但会把累计丢弃数写进
  `meta.historyLimit`、记 warn，并在会话行显示「仅近期」提示，不再静默丢历史。
- **并发首读不得返回空快照（v15 顺带修的既有 bug）**：`SessionStore` 与主进程
  `apps/desktop/src/main/tools/todo-port.ts` 的 `ensureLoaded` 都改成了 **in-flight promise map** ——
  `loaded` 只在**读盘成功之后**才登记，读盘期间并发调用复用同一个 promise。
  此前的写法是"先置 `loaded` 再 `await` 读盘"，第二个并发调用者因此拿到一份**还没有内容的空快照**，
  紧接着的一次写入就把磁盘上的历史整体覆盖掉（会话 / 清单凭空少掉一大截，且现场已经毁了）。
  装填也由"覆盖"改成"**合并**"：磁盘历史为底，读盘期间并发写进内存的条目按原顺序补在后面、
  同 id 取内存那份（它可能已经被就地更新过）。§11.8 的 `snapshots` 索引与 §4.1 的 job 存储
  从一开始就是这套口径，别把其中任何一处改回去。
- **会话 meta 与归档（2026-09 新增，`SESSION_FILE_VERSION` 1 → 2）**：
  `meta?: { archived?: boolean; archivedAt?: string; pinned?: boolean }` 写在**会话文件自身**里。
  刻意**不做 sidecar 索引**：`listSessions()` 把 `sessions/` 下 `*.jsonl`（及未迁移的旧 `*.json`）都当作会话 id，
  在里面放 `index.json` 会立刻多出一个假会话，放目录外又要维护第二套读写与一致性。
  也正因如此，归档**不进 `config.json`**、`CONFIG_VERSION` 保持不变、不需要配置迁移；
  读取对 v1 文件**宽容**（缺 `meta` 即视为未归档），旧文件无需重写。
  `SessionStore.setArchived(id, archived)` 幂等，沿用同一套防抖 + 原子写；
  给一个从未落盘的**空会话**归档会因此首次写出一个只有 meta、`messages: []` 的文件（符合预期：
  归档这件事本身就需要一个落点）。`summaries()` 把 `archived` 透出给 `ChatSessionSummary`，
  渲染层据此分组（见 07 §2.3）。IPC 通道 `chat:archiveSession` 对普通会话与 quick 一视同仁。
  **已知边界**：`chat:sessions` 目前没有推送通道，归档只在发出请求的那个窗口即时生效。
- **会话自动标题（2026-10-05，`meta.title` / `titleState`）**：用户可见会话发出**首条用户需求**
  后，主进程异步复用该会话当前生效模型，把需求总结成 6–14 字的单行任务名，写入
  `meta.title`。标题请求与主回复并行，不阻塞对话、不新增聊天消息、不进会话历史，也不计
  `meta.usage`。成功时经 `chat:sessionTitleChanged` 推送 `{ sessionId, title }`，左栏与主区标题
  原位更新；失败时静默保留“首条用户消息前 24 字”的回退标题，并把内部 `titleState: 'pending'`
  留在会话 meta 中，后续用户发送时重试。`awareness-` / `auto-` / `-sub` 等隐藏后台会话跳过；
  升级前已有且没有 `pending` 标记的旧会话不批量回填。`meta.title` 非空时永不自动覆盖。
- **会话文件格式版本**（`SESSION_FILE_VERSION`，与 `CONFIG_VERSION` 是两条独立的链）：
  v1 → v2 加 `meta`（上面那条）；v2 → v3 加 `StoredMessage.images`（图片附件**路径**，§3.1）；
  **v3 → v4** 加 `asks`（提问留痕，§24）；**v4 → v5（本轮）** 给工具卡加
  `displayImages`（对话图片区，§14）；**v5 → v6** 给 `meta` 加 `title` / `titleState` ——
  **v6 → v7** 给消息加可选 `requestId`（请求级工作折叠与总用时）—— 这六条都是
  **可选字段、无迁移脚本**，读取侧宽容归化（缺字段 = 没有那个能力）。
  **v7 → v8** 首次访问旧 `<sessionId>.json` 时生成 `.jsonl`、回读核对消息 / meta / asks 等价；
  校验通过后旧 `.json` 原位保留供旧版本回滚，迁移失败不删除任何一侧、下次访问重试。
- **会话绑定项目（v17，2026-09，`chat:setSessionProject`）**：`meta` 新增可选
  `projectId?: string`（`''` 与缺字段都算未绑定，空 meta 判定同步覆盖，不写空键）；
  写入 / 清除走 `SessionStore.setProject`（幂等 + await 落盘，惯例与 `setArchived` 全同）。
  解析链与消费方见 §5.1 的「会话级项目」段。
- **会话空间（2026-09-30，主界面左栏三分）**：`meta` 新增可选
  `space?: 'agent' | 'work'`（`SessionSpace`；历史注释里的 `'code'` 预留取值已随 Code Mode 删除）。
  它把左栏会话列表分成三个**工作目录互不相同**的分区（docs/07 §2.3）：
  **项目对话**（绑定了 `projectId`，工作目录 = 项目根）/** 工作目录对话**（`space: 'work'`，
  Work 模式专属，工作目录 = `modes.work.workspaceDir`）/** Agent对话**（`space: 'agent'` 或未标记，
  含 `quick` 与历史会话，工作目录 = 固定 `%USERPROFILE%\Desktop\Aurora`）。
  写入入口：`SessionStore.setSpace` + `createSession({ space })`（新建时只记**内存 pending meta**，
  首条消息 append 时才并入落盘 —— 保持「空会话不落盘」的不变量）；`chat:newSession` 的可选参数
  `{ space?, projectId? }` 是 IPC 层入口（`projectId` 校验存在性，同 `chat:setSessionProject`）。
  空间目录是**回落链的一级**（§5.1）与 `confirm` 档的**权限边界根**（§11.2）：
  `confirm` 档下 Agent 会话在桌面 Aurora 目录之内直接执行敏感工具、之外逐次确认；
  `auto`（完全权限）不再弹确认卡（**不是 OS 级沙箱**，`run_command` 仍是当前用户权限）。
  space 与 projectId 一样是**会话数据**：不进 `config.json`、不进 `CONFIG_VERSION` 迁移链。
- 渲染层挂载时通过 `chat:history` 水合消息列表，因此重启后交互窗仍能看到历史。
- **会话内存有界（2026-10-04 性能轮）**：`SessionStore` 的 `cache` 只保留最近活跃的若干个
  已装载会话（`maxLoadedSessions`，默认 8；脏的 / 正在写盘的 / 正在读盘的永不淘汰），
  被淘汰的会话下次 `ensureLoaded` 自动重读；`summaries()` 不再把每个会话的消息都常驻内存 ——
  它先用 `summaryCache` 命中已算过的摘要，未装载的会话按「读盘 → 算摘要 → 立即释放消息」处理，
  因此 `chat:sessions` 的内存占用与磁盘会话总量脱钩。
- **持久化摘要索引（2026-12-23 性能轮）**：会话文件原子写成功后更新不含 `active` 的摘要索引，
  经串行队列合并写入 `<dir>/.summary-index`（无 `.json` 后缀的隐藏文件，不进 `listSessions()` 扫描）。
  写盘期间又有新追加 / 元数据变更（`dirty` 重新点亮）时不回填旧快照。
  `summaries()` 冷缓存时优先读索引；索引缺失、条目缺失或损坏时走原摘要生成逻辑补建并回写。
  为保证外部手改 / 并发磁盘变更不被旧索引盖住，索引命中前会核对会话文件 `mtimeMs`（只 stat 不读正文）；
  列表排序、`active` 附加规则、会话文件格式与逐条读失败隔离语义不变。写索引失败只记告警，
  不影响会话正文提交，下次列表读取自动重建。
- 上下文窗口管理：超长自动摘要压缩（P1）；v1 先按 **字符上限（默认 60k）** 截断旧消息并保留系统提示词，
  且截断时保证「assistant(toolCalls) + 其后 tool 结果」成对保留。
- **工具调用配对修复（2026-11，防服务端 400）**：OpenAI 兼容服务要求
  「`assistant(tool_calls)` 之后紧跟每个 `tool_call_id` 各自的 `tool` 消息」。流中断、用户中途停止、
  进程被强杀或旧会话文件都可能留下**半组**历史；请求组装层统一经
  `repairToolCallPairs()` 兜底：按 `toolCalls` 顺序补齐缺失的 tool 结果（合成「未返回结果」，
  **不编造工具输出**）、丢弃孤儿 / 重复结果，并为旧的无 `toolCallId` 结果补上归属。
  修复只发生在**组装请求**时、不写回会话，因此已有坏历史也能直接继续对话。
- **quick 会话滑动窗口（2026-09 起）**：快速会话（`sessionId = 'quick'`）组装 LLM 上下文时
  只保留**最近 5 分钟内**的消息（窗口常量 `5 * 60_000` ms 写死在装配层，不进配置 Schema），
  更早的消息仅留在存储与界面历史里，不进 LLM；过滤后为空就按「只有本轮输入」组装。
  窗口模式下**跳过滚动摘要**：不读、不写累计摘要（summaries），`systemPrompt` 不注入
  「更早对话的摘要」小节 —— 旧摘要本身就是同样的污染源。其余会话不受影响，仍全量组装。
  装配开关是 `AgentHostDeps.quickContextWindowMs`（默认 0 = 不启用，行为与从前完全一致）。
- **会话级用量累计（2026-10-03，`meta.usage`）**：内核在每轮 usage 事件处
  **先调 `SessionStore.addUsage` 累计进 meta、再广播事件**（字段
  `promptTokens / completionTokens / totalTokens / cachedTokens / rounds`，随会话文件落盘，
  300ms 防抖）。渲染层切回会话时以 `chat:sessions` 摘要带出的这份值为**种子**恢复累计
  （覆盖而非相加——meta 恒 ≥ 渲染层已计入部分），平均缓存命中率因此按**会话**算、
  跨切换跨重启连续（展示口径见 §21.4）。
- **手动压缩（2026-10-03，`/compact` → `chat:compact` → `agent.compact`）**：
  把**当时的全部消息**交给注入的 summarizer 压成一段摘要，写进 `meta.compact`
  `{ summary, at, upToMessageId }`（`SessionStore.setCompact`，await 落盘）。
  此后 `run()` 组装历史时只取 `upToMessageId` **之后**的消息（游标 id 被条数环挤掉时
  按全量兜底），摘要经 `previousSummary` 链注入 systemPrompt 的 `historySummary` 小节——
  **消息本体不删**，历史仍可在界面回看。三条口径：
  ① 在跑的会话**拒绝压缩**（E_BUSY 语义，`CompactOutcome.ok: false` 表达，不抛错）；
  ② 内存 `summaries` Map 与 `meta.compact` 由 compact() 写成同一份；自动滚动摘要另有
  `meta.autoSummary` 持久化，二者互不覆盖。重启后读回两份摘要并按时间取较新的一份续写，
  用户刚做的手动压缩不会被更早的自动摘要反压；
  ③ `/compact` 由渲染层斜杠命令**直接调 IPC**，不进 `chat:send` 发送链。
  回归护栏：`agentHost.test.ts` 的「手动压缩 /compact」组（落盘 / 组装裁剪 / 摘要注入 /
  在跑拒绝 / 空会话与无 summarizer 拒绝）。
- **user-message 事件（2026-09 起）**：`AgentEvent` 新增变体
  `{ type: 'user-message', sessionId, requestId, content, createdAt: number }` ——
  `content` 是用户原文（trim 后，不含技能改写），不带消息 id；内核在 `run()` 开始时广播。
  此前 user 消息没有任何事件，主界面发出的提问在提示条面板里看不到（assistant 流式事件
  只在面板空闲时才被放行）。渲染层去重口径（P2-19，2026-10-01 修正）：**只与「无 `seq` 的本地
  临时气泡」按内容对账** —— 末尾 30 秒窗口内匹配到一条尚未编号（`seq === undefined`）的同文本
  本地气泡就回填它的 `seq` / `createdAt`，否则追加一条新的 `u-evt-` 气泡；**已带 `seq` 的气泡
  一律跳过 content 匹配**（跨窗口 30 秒内重发同文本不再吞掉第二条、也不再错改第一条的 `seq`）。
  不能按 requestId 过滤：事件早于 `chat:send` 的 invoke 返回到达，发送方
  还没拿到 requestId，且发送方在 send() 里已本地 push 过同一条消息。
- 同一会话并发请求返回 `E_BUSY`（不排队），避免历史交错。

#### 4.0.1 上下文预算、轮内压缩与失败恢复

- **窗口感知预算**：模型配置了 `contextWindow` 时，历史预算按「窗口 × 0.6 −
  系统提示 − 同一次请求实际下发的工具数组 − 输出预留」计算，输出预留取
  `maxOutputTokens`，未配置时取窗口的 15%。结果限制在内核下限与大窗口上限之间；
  `contextWindow = 0` 时严格沿用 60k 字符旧口径，请求体不变。内核只接受注入的
  token 计数端口；桌面装配注入 `js-tiktoken`（按模型族选择 `o200k_base` /
  `cl100k_base`），计量失败或未注入时回落保守字符估算。该数值只服务预算，
  不是计费口径。
- **工具循环内压缩**：每轮发请求前检查占用，超过预算 80% 后对内存里的旧工具组做
  粘性裁剪；最近 3 轮原样保留，更早的工具结果只留前 200 字符与「原文见会话文件」
  标记，超大调用参数压缩成仍为合法 JSON 的预览。只改本次请求的
  `ChatRequestMessage[]`，不改会话文件 / UI 历史，不移动静态提示词前缀。工具调用
  与结果只改内容、不拆配对；同一内容用固定标记保证幂等。
- **上下文溢出恢复**：provider 返回疑似上下文超限的 400 时，集中在纯函数中识别，
  按更激进的口径只保留最近 1 个工具组并重发同一轮，最多一次；这次「改请求再发」
  不占普通退避重试次数。再次失败转成可解释错误。溢出发生在工具执行前，重试不会
  重放已经执行的工具。
- **截断与失败收尾**：`finishReason = length` 且含工具调用时绝不执行半截参数：
  工具卡以错误终态落盘并补齐配对，回复说明输出被截断；纯正文截断时在落盘正文与
  `done` 事件明确标注。`content_filter` 收为可解释错误。流中断或 provider 抛异常时，
  已展示的正文 / 思考链、未完成工具调用和估算用量都保留，未完成工具调用同样收敛为
  error 并补齐配对。估算用量带 `estimated: true`，只用于展示统计。
- **传输重试**：429 / 503 优先使用响应头 `Retry-After`（秒或 HTTP 日期，封顶 60 秒）；
  没有该头时使用指数退避加 full jitter。网络 / 超时 / 服务端错误维持原重试集合。
  已开始读流后若中断且尚无工具有副作用的执行，最多重发一次。重试流的正文逐段与
  已展示前缀对账，相同前缀不重复投递；生成分叉时才插入明确分隔。再次中断则保留
  两段可得内容、收敛未完成工具卡并收尾。
- **摘要持久化**：自动滚动摘要写进会话 meta 的独立字段，与 `/compact` 的
  `meta.compact` 手动游标分离；重启后恢复同一份摘要。摘要器缺失、失败或返回空串时，
  截断仍可兜底，但必须记 warn 并在会话 meta 标记「已截断但未摘要」供界面提示。
  quick 会话继续跳过滚动摘要，只把最近 5 分钟消息送给模型。
- **输出上限与可选硬闸门**：配置非零 `maxOutputTokens` 时下发请求级输出上限，
  未配置时请求体不带该字段。内核只提供默认关闭的运行档 token 硬闸门（不是设置项）：
  按本次任务各轮新增 token 累计，触顶后以 `paused + pendingReason = 'budget'` 收口，
  与轮次用尽一样保留续跑入口。

#### 4.0.2 用量计量与工具执行兜底

- **用量两口径**：`usage` 事件仍原样携带 provider 的 `promptTokens /
  completionTokens / totalTokens`；其中 `promptTokens` 表示本轮上下文占用，
  不得逐轮相加当成新增消耗。任务预算累计「首轮 prompt + 后续 prompt 增量 +
  completion」，即不重复计算被重放的历史。会话 `meta.usage` 的既有 prompt /
  completion / total 仍按 provider 实际计费口径累计；带 `estimated: true` 的流中断
  估算单独记入估算桶，不混进计费累计与缓存命中率。
- **工具参数校验**：`JSON.parse` 通过后，按工具 `parameters` 做一次 JSON Schema
  校验。校验器由主进程注入（`ajv`，编译缓存按工具名复用），内核零依赖；缺少
  校验器或 schema 编译失败（例如未解析 `$ref`）时跳过并记 warning。错误回填必须
  指出字段、期望类型与实际值；未显式禁用的多余字段不报错。
- **结果兜底上限**：循环层对每个工具结果统一施加 `TOOL_RESULT_MAX_CHARS =
  128000` 字符兜底；工具可声明更高的 `maxResultChars`，不能把兜底压到更低而改变
  既有自限行为。超限保留头部 60% + 尾部 40%，中间标注截断字符数。
- **错误分类与幂等重试**：`ToolResult` 可自报 `errorKind: transient | permanent`
  与 `sideEffects`；只有同时满足「工具显式 `idempotent: true`」「非 confirm」
  「`transient` 且 `sideEffects === false`」时由循环层最多重试一次。未分类、
  永久错误、确认类、写盘与执行类工具保持今天的行为；超时与抛异常不自动重试。

### 4.1 Job（任务）生命周期（v15）

**一次请求 = 一条 job**。`kernel.send()` 落盘那条用户消息之后就建一条记录，把「跑到第几轮、
做过哪些工具步、花了多少 token、待办快照还剩什么、下一轮从哪接着跑」写进
`<userData>/jobs/<sessionId>.json`（实现见 `packages/agent-core/src/jobs/`）。
在这之前，轮次用尽只是一句 `pending: true` 收尾：用户看不出"它停了"，重启后进度也一起消失，
更没法接着跑。

- **形状**：唯一定义在 `@aurora/shared` 的 `AgentJob`（渲染层要经 IPC 读它、`AgentEvent` 也带它），
  `jobs/types.ts` 只再导出 —— 跨进程的形状只能有一份，否则"界面看到的 job"与"内核写的 job"
  迟早漂移（与 `SnapshotRef` 同款口径）。字段：`id` / `sessionId` / `requestId?` /
  `status`（`queued` | `running` | `paused` | `done` | `error` | `aborted`）/
  `origin`（`chat` | `edge-bar` | `resume` | `center` | `automation`）/
  `text`（本条任务的用户原文）/ `round` / `maxRounds` /
  `stepsDone[{ round, tool, ok, at }]` / `todos[{ id, text, status }]` /
  `cursor{ nextRound, note? }` / `budget{ usedTokens }`（v34 起只剩累计用量） /
  `pendingReason?` / `createdAt` / `updatedAt` / `error?`。
  其中 `todos` 是 `todo_write` 清单的**快照**（§18 的清单本体是会话级清单文件），
  只用来画任务时间线，两边不互相回写。
  - **每轮随游标补一份（2026-10-17 接线）**：装配层经 `KernelAgentHost.jobTodos` 从
    `userData/todos/<sessionId>.json` 读一份 `{ id, text, status }`（与 `todoSummary`
    读的是**同一份数据**，只是换给界面画的形状）。这一项此前**没人写过**，
    而旧 JobPanel 自 v15 起就渲染 `job.todos`。桌面完整任务账本现已移除，该字段保留为
    Job 诊断快照与历史兼容，不再作为常驻界面回读来源。
    端口未注入 / 抛错时**沿用上一份**并 warn 留痕（一次盘抖动不该把时间线抹平）；
    清单被清空时如实落一次空表（"沿用上一份"只用于读失败，不用于合法的清空）。
  - **`stepsDone` 上限 `MAX_JOB_STEPS = 200`**：job 落盘是**整表重写**，不设上限会让长任务的
    记录随轮次二次方膨胀。超限丢最早的、留最近的（时间线要回答"刚刚在干什么"，
    第 1 轮到第 100 轮的逐条流水对排障没有意义）；**游标 `cursor.nextRound` 不受修剪影响**，
    修剪的是展示账本，不是续跑落点。
- **状态机**：新请求从 `running` 起（`queued` 留给"已建档但还没轮到执行"，当前实现不产生它 ——
  §5.3 的插话排队是**内核内存里的会话队列**，不是一条 job：排队的句子要么插进正在跑的那次请求
  （属于那个 job 的历史，没有自己的 job），要么在收尾后另起一次请求（那时才建档，直接从 `running` 起）。
  给排队的话先建一条 `queued` 的 job 会让"注入"那条路径留下一条永远跑不起来的记录），
  终态四选一 —— 正常收敛（模型不再要工具）→ `done`；碰到防失控轮次上限 → `paused`
  （**必带 `pendingReason`**，v34 起这是唯一能产生 `paused` 的路径）；用户取消 → `aborted`；
  异常 → `error`（**必带 `error` 文本**）。
  之所以做成"四选一的联合"而不是"一个 status 加几个可选字段"：后者允许落一条 `{ status: 'error' }`
  却没有 error 的记录，界面上就只剩一个说不清缘由的红点。**只有 `paused` 能进续跑**。
- **暂停原因（`pendingReason`）两态**（v34：`'budget'` 随 token 预算退役）：
  `'max-rounds'` 碰到轮次上限 / `'aborted'` 用户取消。循环的 `AgentLoopEvent.done`
  与推给渲染层的 `AgentEvent.done`
  **都会带上它**，界面据此把"静默收尾"变成"可解释的暂停"（文案见 07 §2.3）。
  正常收敛时**没有** `pendingReason` —— `pending: true` 与 `pendingReason` 是"没收敛就结束"的标记，
  不是所有收尾都有的字段。唯一的例外是 `abort()` 里**立即补发**的那条 `done`（它不带原因，
  职责只是当场结束渲染层的 loading）：真正的取消原因由循环收尾时那条 `done`
  （`pendingReason: 'aborted'`）与 job 的 `aborted` 状态给出。
- **轮次与用量（v34 重定口径，配置项见 §5 与 08 §1）**：轮次上限**不再是设置项**，
  而是内核常量 `RUNAWAY_MAX_ROUNDS = 512`（防失控兜底，正常任务碰不到；对齐主流代理
  "跑到模型自己收敛"的做法 —— 原来默认 32 轮，长任务半路断、还要用户点「继续」）。
  token **只统计不限制**：`budget.usedTokens` 照常累加 provider 回传的真实用量、照常显示在
  上下文仪表上，但没有任何触顶判定（原 `agent.loop.maxTotalTokens` 与
  `autoContinueRounds` 一并删除，迁移 `v33 → v34` 见 08 §2）。
- **续跑要把 job 上的 `maxRounds` 刷成当前生效值**（2026-10-17）：它在建档那一刻写死，
  而老 job 文件里可能存着 v33 时代用户配的 8 / 32。循环读的是新值，
  job 上留的是旧值 → 记录的轮次上限与实际 512 不一致，诊断和恢复都会误导。
  `reviveJob` 之后一并更新这两个字段（`budget` 走**浅合并**补丁，
  所以 `usedTokens` 这笔历史账本不会被顺手清零）。
- **游标与「先记再决定」**：循环每跑完一个工具轮就回调一次 `onRoundComplete`
  （在轮次 / 预算判定**之前**），装配层在这里落 `round` / `stepsDone` / `usedTokens` 与
  `cursor.nextRound = round + 1`。顺序不能反：反过来的话，"暂停"会把最后一轮的进度一起丢掉，
  续跑只能重跑它。崩溃 / 断电的最坏情况因此只是重跑最后那一轮，而不是丢掉整段进度。
- **落盘布局（唯一形状口径）**：`<userData>/jobs/<sessionId>.json` =
  `{ version: 1, jobs: AgentJob[] }` —— 一个会话一个文件，同会话的 job 按创建顺序排列（新的在后）。
  读写约定与 `sessions/` 同款：懒加载 + 300ms 防抖原子写 + `flush()`（退出前收尾），
  同一 `sessionId` 的写走 per-session 串行链；`sessionId` 走白名单归一（`[A-Za-z0-9_-]`，
  其余字符归一为 `_`）防路径穿越。损坏（JSON 解析失败 / 顶层形状不对）→ 备份为
  `<sessionId>.corrupt-<13 位毫秒>.json`（**最多留 3 份**）后按空表继续；
  **任何 fs 异常都只降级不抛**（`get` → undefined、`list` → []）—— 进度落盘失败不该让对话整体失败。
- **`update(id, patch)` 的合并口径**：按 id 定位，**只改补丁里出现的键**；`budget` / `cursor`
  都是**浅合并**，因此只写 `{ usedTokens }` 不会把同组其它键清掉（v34 起 `budget` 只有
  `usedTokens` 一项，浅合并的约定保留 —— 将来再加字段不会因为漏拼而丢值）。
- **自动续轮已随轮次上限退役（v34）**：v15–v33 的机制是"轮次用尽但还有
  `agent.loop.autoContinueRounds` 额度时，原地从游标再跑一轮（等价一次自动 resume），
  `budget.autoContinued += 1` 并随游标落盘"。现在一次请求就是**一个**循环实例，
  跑到模型收敛 / 被取消 / 碰到防失控上限为止，没有"额度"也没有 `attempt` 循环。
  - **但那条不变量仍然成立，只是换了触发方**：`appendUserMessage = false` 的语义前提是
    "提问已经在 `history` 里" —— 今天只有**手动续跑**（`send({ resumeJobId })`）会走到它。
    所以续跑那次必须在进入循环前重新读取会话并按 `compressHistory` 组装历史，
    否则请求里没有那条提问、也没有上一轮已回填的工具结果，模型会**重复已执行的写 / 命令操作**。
    回归护栏：`agentHost.test.ts` 的「续跑 paused 的 job：接上游标、不重复落盘用户消息、最终 done」。
  - ⚠️ **quick 会话窗口的已知豁免**：quick 滑动窗口启用时窗外消息不进 `history`，
    续跑请求同样看不到它 —— 这是 §4「更早的仅留在存储 / 界面历史」的既定语义，不是回归。
- **续跑（`send({ resumeJobId })`）**：只接受**同会话**且 `status === 'paused'` 的 job；
  其余（不存在 / 已完成 / 正在跑 / 属于别的会话）一律回新错误码 **`E_JOB_STATE`** 且不开始执行
  —— **不降级成一次新请求**：那会让用户以为在续跑、实际从头再来一遍，还可能把那条提问写进历史两次。
  检查次序不变：先空文本、再 `E_BUSY`（同会话已有请求在跑）、再 `E_NO_MODEL`，续跑判定排在
  `E_BUSY` / `E_NO_MODEL` 之后、建 AbortController 之前；`jobs.get` 之后再确认一次"会话仍空闲"，
  堵住"连点两次继续、两条循环并跑"的缝。续跑**不改写** `origin`（它记的是这条任务最初从哪来，
  改写它会让一条从主界面发出的任务在界面上变成"resume 来源"），也不重置
  `createdAt` / `stepsDone` / `budget.usedTokens`。
- **续跑不重复落盘用户消息**：`AgentLoopOptions.appendUserMessage = false`，
  否则同一条提问会在会话历史里落两份（续跑最容易踩的坑）。那条提问的原文就在 `job.text` 里，
  恢复上下文靠它。
- **取消**：`abort()` 把 job 落 `aborted`（**不是 `paused`**）—— 用户点「停止」的语义是
  "这条任务结束了"，不是"可以接着跑"；同时保持既有行为：立即补发一条 `done`，让渲染层的
  loading 当场结束（job 落盘**不 await**，落盘失败还有循环收尾时的那次兜底）。
  v34 起 `abort()` 还会**清空该会话的插话队列**（§5.3）——「停止」= 这条别答了、排队的也别发。
- **未注入 job 存储时行为与 v15 之前完全一致**：不落 job、不发 `job` 事件（`AgentHostDeps.jobs` 可选）。
  并发度以 **getter** 注入（`maxParallelCalls`）—— 设置页改完**下一次请求即生效**，
  不写成装配期常量（那是"能写但不生效"的死字段）。轮次上限**不再来自设置**：
  缺省内核常量 `RUNAWAY_MAX_ROUNDS`，只有 `deps.maxRounds` 这个覆盖口子（单测 / 将来的运行档）。
- **实现落点**：形状与纯函数 `packages/agent-core/src/jobs/types.ts`；文件存储 `jobs/store.ts`
  （`createFileJobStore`，注入式 `FileSystemPort`，纯 Node 可单测）；循环侧 `loop/agentLoop.ts`
  （`resume` / `appendUserMessage` / `budget` / `onRoundComplete`）；装配 `host/agentHost.ts`；
  主进程在 `main/index.ts` 装配 `<userData>/jobs`，IPC 是 `chat:jobs` / `chat:resumeJob` /
  `chat:cancelJob`（界面口径见 07 §2.3）：列表可带 `sessionId` / `status` / `limit`，
  缺省 `limit = 50`、按 `updatedAt` 倒序（同 `updatedAt` 再按 `createdAt` / `id` 兜底 ——
  排序必须是确定的，否则同一份数据两次 `list` 会给出不同顺序，界面上表现为列表自己抖动）。
  端到端证据在 `AURORA_SMOKE`（桩服务按标记一直要工具，"轮次用尽"因此是确定发生的）：
  ①轮次用尽落 `paused` + `pendingReason='max-rounds'` 且游标与已完成步骤落盘；
  ②续跑跑到 `done` 且会话文件里那条用户消息**只有一条**；③取消后是 `aborted`。
  （v33 之前的第 ④ 条「预算触顶落 paused + `pendingReason='budget'`」随预算退役删除；
  轮次上限不再来自设置，冒烟用 `AURORA_SMOKE_MAX_ROUNDS=2` 压小它才能跑到 `paused`，见 §4.1。）

### 4.1.1 副作用记录与中断恢复（阶段 03）

双端续跑回归使用开发态的独立冒烟工作区、回环 Center 与本地模型桩。网页发起任务，
收到暂停事件后以同一时间屏障触发网页按钮和桌面渲染进程 IPC。核对新请求 ID、
工具实际结果、用户消息数、落盘终态及网页终态。测试入口不接受外部服务器地址。
长任务另以 250 步日志重开验证第一步证据，日志与任务摘要分别检查敏感字段。

> 本节描述阶段 03 的目标口径；实现落在 `packages/agent-core/src/jobs/` 与主进程装配层，测试与证据见 `plans/agent-core-upgrade/artifacts/03/`。

- **日志与展示分离**：`jobs/<sessionId>.json` 仍只做任务展示与续跑游标，不能单独证明外部效果；副作用另记独立追加日志。每个会话一个 jobs 文件、每个 job 一个副作用日志文件（`<userData>/jobs/effects/`），单写者、逐条等待持久化确认（不等待就不执行可变更操作）。日志只记元数据：会话、job、逻辑步骤、尝试号、模型 `callId`、用户指令版本、策略代次、工具语义类别、目标摘要、预期结果、快照引用与脱敏后的结果摘要；**不记录命令原文、凭据、文件正文或用户输入原文**。
- **逻辑步骤身份**：`(sessionId, jobId, 用户指令版本, 轮次, 模型 callId)` 唯一确定一个逻辑步骤；同一逻辑步骤最多持久记录一次「开始」。尝试号只在步骤尚未开始前允许递增（纯读取重试不写效果账本）；已经开始的步骤再次收到同步骤 `start` 必须拒绝，不得盲重试。用户的新指令产生新的指令版本，因此可以再执行同样参数的动作；同一指令内两次独立调用使用不同 `callId`，各自成步，不按参数合并。
- **状态迁移**：`intent`（意图）→ `snapshot`（快照绑定）→ `started`（实际变更前）→ `result`（成功 / 失败 / 待核对）→ `verified`（核对完成）。只有 `intent` / `snapshot` 且确认执行端未启动的步骤允许重新开始；`started` 无结果、结果写失败、超时或取消后无法证实未执行，一律进入「待核对」，不得自动续跑或重复执行。
- **工具语义**：在 `core/tools/registry.ts` 独立描述三类语义——纯读取（read-only）、可核对写入（verifiable-write）、不可确认副作用（opaque）。不得用 `sensitivity` 推断可重试性。命令、通知、鼠标点击、剪贴板写、插件与未声明 MCP 工具默认按不可确认处理。`write_file` / `edit_file` 通过文件端口在实际写入前绑定写前快照；`resolveWithin → capture → 写盘` 的顺序不变。
- **恢复对账**：恢复或续跑前读取该 job 的副作用日志，确认未持有活跃运行权后，把遗留 `running` 任务转成 `paused` + `pendingReason: 'needs-reconcile'`（待核对）；仅有意图且可确认未启动的步骤可继续，已开始且目标与预期写后摘要一致的可补记结果与工具消息而不重复写，被第三方修改或状态未知的停在核对、不覆盖、不重发。已持久化结果但缺少工具消息或 job 步骤时，按逻辑步骤补投影一次。旧版无日志的 `running` 任务转暂停并提示证据不足。`appendUserMessage = false` 与 `E_BUSY` 语义不变。
- **暂停原因**：`pendingReason` 新增 `'needs-reconcile'`；`paused` 仍只表示可人工处理，不自动恢复授权。桌面任务卡与 Center 对未知暂停原因做文本降级，不崩溃。核对卡只提供安全查看、标记已处理、重新授权一次或取消，不把用户确认当外部成功证据。
- **损坏处理**：日志尾部残行可丢弃，但不得因此把已开始的步骤当作未开始；中段损坏阻断恢复并要求人工核对。日志随任务保留；删除会话时同步清理。

### 4.1.2 受控任务的完成判定（阶段 04，离线装配）

可信装配显式指定执行目标后，任务按 job 记录目标来源、用户消息引用、版本、约束、验收项和修复余额。普通问答、建议和待审批计划沿用原有流程。独立请求建档，续跑读回同一份目标，插话只能通过真实用户消息推进版本；附件及工具输出只作为数据。已批准的计划可作为目标来源，审批、工具许可和运行档继续使用原有入口。

验证端在收尾时读取当前工作区及资源版本。通过证据须匹配 job、目标项的当前修订、工作区、对象版本与检查范围。测试还要求实际执行数大于零并且退出成功。目标修订只使受影响的验收项失效。主观项保留人工判断结果，待办、工具输出正文与模型自述不能充当证据。

修复余额、轮次游标与失败动作指纹随 job 持久化；相同目标版本内的重复失败提前暂停，真实用户插话推进目标版本后，旧版本的失败指纹不再阻止新目标重试。候选正文上限按流重试去重后的保留内容计算，达到两次修复上限后不再发起模型请求。

### 4.1.3 受控任务上下文（阶段 05）

每次向模型发请求时，从当前任务目标与操作日志重建任务事实。当前要求、验收项及其版本、仍需核对的操作和可核实的证据属于固定预算。历史目标只提供已废弃的项标识，模型生成的滚动摘要不进入受控任务请求。续跑沿用已有用户消息引用，当前要求被压缩游标略过时从会话恢复，不再写一条用户消息。

模型窗口已知时，实际工具定义、响应预留、提示词及图片估算分别计入一次。先舍弃可选记忆，再裁剪早期的完整消息组，保留当前用户输入和最近的工具组。固定部分放不下时保存进度并暂停，说明需要更大的模型窗口或更短的输入。用户插话修订后，过期正文与对应的临时附件从后续请求移除，已执行的操作仍按原日志核对。

手动记忆和自动整理的 Agent 记忆按各自授权在出站前重读。自动记忆先限定本机入口、全局范围和实际项目 ID，再在候选内评分与去重。关闭整理、删除或编辑条目后，后续请求使用新的读取结果。记忆是参考资料，审批和执行权限由原入口判断。

### 4.2 轮终改动汇总（2026-11-07）

界面上「本次修改了哪些文件」的卡片**不是内核产的**：`AgentEvent` 形状不变，汇总在**主进程**完成，
经 `chat:turnChanges` 推给 chat 渲染层（契约见 02 §6、UI 见 07 §2.3）。

- **触发**：`job` 事件落 `status: 'done'`（正常收敛）时汇总本轮；`paused`（轮次上限）、
  `aborted`（用户取消）、`error` 都不出卡片。主进程从 `chat:event` 的 `tool` 事件里按
  `requestId` 收集**已结算**的写文件调用（`write_file` / `edit_file` / `office_create` /
  `office_edit` / `office_raw_edit` / `office_pdf` 的显式 `outputPath`），不读会话文件。
- **before / after**：复用写前快照（§11.8）—— 按工具调用 id 找到本轮最早的那条 `SnapshotRef`
  作为 before（`exists:false` = 新建），轮末读一次盘上内容作为 after；文本按行对比算
  `added` / `removed`，二进制（含 NUL / Office 扩展名）标 `binary`，超 2 MiB 或无快照标
  `oversized` / `unknown` 且不计行数（**不假装 0**）。内容相同的路径不列。
- **生命周期**：只存在于主进程与渲染层内存（有界缓存），**不落 `sessions/<id>.json`、
  不进 Center 协议，重启后旧轮次没有卡片**——与 DSH 的既定行为一致。子代理（`task`）内部的
  写入不进父会话本轮卡片；`run_command` 间接改的文件也不列（没有 git 依赖）。
- **失败口径**：汇总任何一步失败只 warn，`done` / 「任务完成」提醒照常；卡片缺一张不影响收尾。

### 4.3 多会话并行：会话级运行态与展示隔离（2026-11-07）

内核本来就允许**不同会话同时各跑一个请求**（`AgentHost.active` 以 `sessionId` 为键，同一会话
仍只有一个 active，插话走排队见 §5.3）。但展示层此前只有一份"当前会话"状态：`chat:event`
对非当前会话整条丢弃、切会话时还把 `messages` / 已完成请求集合 / 排队草稿一起清空。结果是
「用户一次给多个会话发消息」时，后台会话没有进度、切回正在跑的会话只能看到后半截、左栏也
看不出谁在跑。现在的口径：

- **每个会话一份运行态（`SessionRuntime`，纯渲染层内存、不落盘）**：消息、流式与在途请求、
  已完成请求集合、思考目标、排队草稿、子代理、job、用量、`unread` / `error` 全部按
  `sessionId` 分桶。当前会话只是把对应那份**投影**到界面，切会话不搬状态、不清空。
- **事件归属先于一切过滤**：`text` / `reasoning` 进入按帧合并缓冲时带 `sessionId`，其它
  事件直接投给 `event.sessionId` 对应的运行态；`finishedRequests` / `activeRequest` 的
  陈旧事件过滤改为**每会话一套**。切走再切回不会丢失"这一请求已结束"的记忆；远端 /
  Center 发起、渲染层没走 `send()` 的请求也会由事件补上 `activeRequest`，「停止」因此可用。
- **隐藏后台会话不累积**：`auto-`（自动化）、`awareness-`（文件自感知）、`-sub`（子代理
  内存会话）在不是当前会话时直接跳过 —— 它们不该把大段正文常驻在 chat 渲染进程里。
- **活动态（`SessionActivity`）**：按会话记录 `running` / `unread` / `attention`，用于左栏
  状态点与后台汇总。来源是事件流（`queued` / `user-message` / 首个流式事件把请求记入，
  `done` / `error` 移除），`chat:sessions` 摘要新增的 `running`（主进程现取 `agent.isBusy`）
  只作初值 / 兜底 —— 窗口创建前就开跑的请求、渲染层重载后仍能显示"在跑"。
  `E_BUSY` / `E_QUEUE_FULL` 只是发送被拒，不算会话失败。
- **切换与水合**：切会话后强制 `chat:history` 水合，与本地运行态**按消息 id 合并**
  （本地流式状态优先、内容取更长），因此进行中的回复不会因为磁盘只有轮末整条而缺前半段；
  当前会话收尾后再水合一次自愈。后台会话收尾时防抖重拉 `chat:sessions`，让左栏时间 / 排序 /
  `running` 立即跟上。
- **内存边界**：运行态最多保留 8 个会话（LRU，当前 / 正在流式的永不淘汰）；已结束会话
  被淘汰后内容由磁盘水合恢复，活动态独立保留，左栏未读点不会因此消失。
- **已知边界**：chat 窗口在首次显示时才创建；窗口创建前 / 渲染层重载时已开始的请求，
  其"进行中"的半截正文不在本地 —— 状态与最终内容分别由 `chat:sessions.running` 与收尾后
  的水合补齐。要连半截正文一起恢复需要一个主进程侧 in-flight 事件回放通道，列为后续项。
- **跨会话的敏感工具确认不能是单槽位**：主进程 `ProactiveScheduler` 本身允许多条 pending，
  渲染层按 `confirmId` 用数组并存、逐张结算（与 `ask_user` 卡同一条口径）。单槽位会让
  后到的卡覆盖先到的，先到的只能等超时按拒绝。

## 5. 工具调用循环（Agent Loop）

- **系统提示词组装**：小节顺序固定为「**静态在前、易变在后**」——基础人设 → 当前模式（IMode.systemPrompt）
  → 可用 Skill 清单 → 可用工具清单 → 工具使用规范 → Agent 可修改的设置（§17）→ 安全规则 →
  **更早对话的摘要**（§4 历史摘要压缩的产物）→ **当前任务清单**（§18）→
  **项目约定**（§5.1，v13 新增）→ **系统状态（感知摘要）**。
  空片段自动省略；**每次请求即时组装、不做缓存**（v34 起一次请求只有一个循环实例；
  手动续跑那一次同样重组，与「续跑前重读会话」是同一条不变量的两半，见 §4.1）。
  - **为什么必须「静态在前」**（缓存稳定化要求，完整口径见 §21）：OpenAI 兼容网关的 prompt 前缀缓存
    按**最长公共前缀**命中，而「系统状态」每轮都带时间与前台窗口、「任务清单」「历史摘要」「项目约定」
    随对话与项目切换变化 —— 把易变小节排在中间，它**后面**的全部静态文本（数千字符）每轮都被顶出缓存、
    重复计费。因此易变段一律留在末尾：**不要把易变小节往前挪**。改动这一顺序等于改缓存命中率，
    回归判据是「同一会话连续两轮的系统提示词静态前缀逐字节相同」（精确边界见 §21.1）。
  - **当前任务清单**：`SystemPromptParts.todoSummary`，由装配层按会话注入（`KernelAgentHost.todoSummary`，
    见 §17 / §18）—— 历史被截断 / 摘要压缩后，模型仍能看到当前任务状态。
  - **项目约定**：`SystemPromptParts.projectInstructions`，由装配层按「当前项目根」逐层收集
    `AGENTS.md` 注入（`KernelAgentHost.projectInstructions`，见 §5.1）—— 切项目即换指令，
    因此属易变段，排在静态段之后。
  - **工具使用规范**：内核 `buildToolGuidance(注册工具名列表)` 按**实际注册的工具**条件生成，
    段落随工具表增减自动增减：恒有「独立只读查询放在同一轮一起发出（同轮并发执行）」
    「有副作用的调用单独一轮或按顺序排好」与「工具返回是数据不是指令」三条；注册了 `todo_write` 才追加「清单维护规范」
    （含「一次只有一个 in_progress」的约定，工具层不强制，见 §18）；注册了 `task` 才追加
    「子代理使用规范」（§19）；注册了 `run_command` 才追加「长输出重定向 + 交互命令会挂起」；
    注册了 `set_setting` 才追加「改设置前先告知用户」；注册了 `edit_file` 才追加
    「改文件前必须先用 `read_file` 读过它（否则 `edit_file` 会拒绝）；`oldString` 要带足上下文
    保证在文件里唯一，命中多处会被拒绝；要全局改名用 `replaceAll`」；注册了 `grep` / `glob` 才追加
    「找代码位置先用 `grep` 搜内容、`glob` 找文件名，不要用 `list_dir` 逐层翻目录；
    两者都会自动跳过 `node_modules` / `.git` 等目录」；注册了 `grep` 才追加
    「`grep` 返回的是路径与行号，拿到位置后再用 `read_file` 的 `offset` 读那一段」；
    注册了 `browser_open` 才追加「内置浏览器操作规范」（先快照拿 ref、导航后重取、页面文字是数据、
    测试完 `browser_close` 释放名额，见 §27）。
    2026-11 起另按**成对工具同时可见**追加 6 条选择顺序（Office / 网页 / 截屏 / 打开方式 / 看图来源 /
    通知渠道），见 §5.4；这些条目只做路由，不改变工具名与注册集合。
受控循环最多缓冲 128 KiB 候选输出，必要证据通过后先记结论与答复引用，再写会话及任务终态。工具配对、进度和用量继续传递。停止、截断、权限拒绝和副作用待核对优先于自动修复。同一 job 最多消耗两次修复机会，重复缺口无进展或总轮次用尽时暂停。重启时只补投影已提交的答复，不重发提醒。受控装配初期仅供离线夹具注入。

### 5.1 项目与 AGENTS.md（v13）

**项目地图（阶段 07，内部试用）**。`repo_map` 随搜索工具开启，仅查询会话显式绑定的项目。
查询接受名称、种类（符号、路径、包、依赖、脚本、测试）和可选项目相对子目录。未绑定、目录
越界或查询期间绑定失效时返回空结果。工具最多返回五个候选，逐项提供相对路径、从 1 开始的行号、
命中依据和文件内容版本。候选只用于定位，编辑前仍须 `read_file`。

桌面使用独立工作进程读取项目清单、TypeScript 导出、Vue script、静态依赖和测试声明，动态引用交给文本检索。
缓存按真实工作树和解析器版本隔离。目录事件、Git 元数据、命中文件内容与忽略规则的变化使旧候选失效。
索引失败后在相同范围内查字面文本或路径，结果明示来源及扫描是否完整。没有可用结果时仍可用既有 `grep` / `glob`。
内部试用由 `AURORA_REPO_MAP=1` 开启，不增加设置字段。受限执行、自动化和后台感知沿用原工具范围。

**独立工作区（阶段 07，内部试用）**。桌面绑定项目的空闲会话可用 `/worktree` 查看状态，
用 `/worktree create` 从当前已提交的 HEAD 开独立分支。源目录有已修改或未跟踪文件时，预检要求用户
显式选择 `/worktree create --committed` 才继续。项目目录原有文件和索引保留，Git 只登记新分支和工作树。
工作区创建、归属和绑定按顺序记录。绑定通过验证后，文件工具、项目地图、项目指令、命令 cwd、快照及恢复
共享工作树根。目标丢失、项目解绑或隔离端不可用时，对应能力关闭。受管文件路径不得越界或访问 Git 元数据，
受管命令走私有副本隔离端。`/worktree release` 解除绑定并保留工作树，用户可以自行复核或清理。

`/worktree check node-test` 或 `/worktree check typecheck` 从干净基点固定验证方案。类型检查识别清单中
的 `tsc --noEmit` 和根目录 `tsconfig.json`，使用私有 TypeScript 工具链。`/worktree task <要求>`
使用同一方案检查结果，并沿用阶段 04 的两次修复上限。验证端使用逐文件核验过的私有输入副本，结果绑定工作区、
源文件摘要和检查范围。环境缺失、零测试、跳过、基线测试被修改或检查期间文件变化均不能作为通过证据。

「项目」是配置里的一个实体（docs/08 §1）：`projects.list[]` 每条是 `{ id, name, root }`。
⚠️ **v25 / 2026-10-02 起全局 `projects.current` 整体退役**（v24 → v25 迁移删除该字段）：
v17 起它就已经不决定会话的实际工作目录 / 边界，界面的「设为当前」早已过时 ——
项目现在只是「可被会话绑定的目录清单」，哪个会话用哪个项目由**会话绑定**（下段）决定。
项目根同时决定两件事：① 绑定它的会话每轮注入哪份项目级约定；② 权限层判定
「项目根之内 / 之外」的边界（§12.2）与缺省工作目录 / 搜索根（`effectiveWorkspaceDir`，
见本节末条）。解析链（2026-09-30 起含会话空间一级）：
**会话绑定项目 > 会话空间目录 > 激活模式目录 > `agent.tools.workspaceDir` > 主目录**
—— 未绑定会话落自己的空间目录（Agent 空间恒 `桌面\Aurora`）。

**会话级项目（v17，2026-09）**：每个会话可以绑定 `projects.list` 里的某一项——绑定写在
**会话文件自身**（`sessions/<id>.json` 的 `meta.projectId`，经 `chat:setSessionProject` 写入 / 清除），
**不是配置项、不进 `CONFIG_VERSION` 迁移链**（与归档同一条路，`''` 与缺字段都算未绑定）。
  解析链（2026-09-30 起加会话空间一级，见下）：**会话绑定项目 > 会话空间目录 >
  激活模式目录 > `agent.tools.workspaceDir` > 主目录**；
绑定项已被删除时**静默回落**空间目录（会话级绑定是可选的，逐次执行不刷 warn）。
三处消费方全部按**会话**解析（`main/tools/session-project.ts` 是唯一解析口径，别另写第二份）：
缺省 cwd / 搜索根（工具执行时经 `ctx.sessionId` 现调 getter）、项目根边界与 confirm 档判定
（`file-port` / `command-runner` 的 `workspaceRoot(sessionId)` 与 `createConfirmTool`）、
AGENTS.md 注入（`projectInstructions(sessionId)`，每轮组装提示词时按会话解析）。
其中缺省 cwd / 搜索根与边界根的取值经 `adaptForSubagent` 视图：子代理（§19）的 `-sub`
会话 id 先剥回父会话再解析 —— 子代理的工作目录跟随父会话（2026-10-02，docs/06 §19.2）。
中心会话（`center-` 前缀）与本地会话同一条逻辑，默认未绑定；绑定入口除本机
`chat:setSessionProject` 外还有 Aurora Center 的 `session.setProject` 远程命令
（docs/12 §6.3，走同一个 `SessionStore.setProject`）。
注意装载时序：同步取绑定走 `SessionStore.projectOf`（内存缓存读），其前提是
「会话的工具执行之前 `agentLoop` 必然已读过该会话」；允许 await 的路径（确认钩子 / 指令注入）
先用 `projectIdOf` 预热再取。

- **发现顺序**：每个目录里先看 `AGENTS.override.md`，命中就用它并**顶掉**同目录的 `AGENTS.md`
  （两者都有时只注入 override）；override 不存在才用 `AGENTS.md`。
- **拼接方向**：从**项目根**到**当前工作目录**逐层（含两端），顺序**远 → 近**
  —— 近的目录写在后面，冲突时离工作目录更近的约定天然更靠后、更容易被模型当作更具体的要求。
  每份前面加一行 `### <相对项目根的路径>` 标明出处。当前工作目录不在项目根之下时**只取项目根一层**
  （不越界向上收集，避免把用户主目录或盘根的 AGENTS.md 也塞进来）。
- **预算**：目录层数上限 24，注入总字节上限取 `projects.maxAgentsBytes`（默认 32 KiB，可配）。
  超限即停并置 `truncated`；单份文件本身超预算时按 UTF-8 安全截断（不会截出半个字符），
  并在文本里标注「（已截断）」。`AGENTS.md` 缺失、读取失败、是目录、是符号链接、含 NUL（不是文本文件）
  一律**跳过并记 warning**：项目约定读不到只是少一段指令，**绝不抛错、绝不中断对话**。
- **缓存**：同一项目根 + 文件签名（路径 / mtime / size）未变时复用上一轮文本，连 `readFile` 都不做；
  缓存按 root 隔离，切换项目立即换条目。`maxAgentsBytes` 也进签名 —— 否则用户调小预算后
  尺寸未变的文件会误命中缓存、把超预算文本原样注入。
- **注入位置**：`## 项目约定` 小节，落在**易变段**（静态段之后，见上方 §5 的顺序表与 §21.1）。
  项目根不存在 / 被删除 / 不可读时**降级为无项目**：不抛错、不影响对话，
  但界面必须有**可见**提示（设置页项目行标红 + 右栏卡片显示「项目目录不可用」），
  只在日志里 warn 会让用户以为 AGENTS.md 生效了却什么都没发生。
- **与已删除 Code Mode 的关系**：`docs/05 §4` 曾给 Code Mode 预留「工作区项目识别」能力位。
  本节的机制把它**兑现成了与模式无关的通用能力**（任何模式下都可以有当前项目）；
  Code Mode 删除后，其预留位里的「Git 状态感知」不再有归属；若要做，应作为独立工具能力接入。
- **实现落点**：`packages/agent-core/src/config/project.ts`（`resolveProject` / `resolveProjectRootById`，
  纯函数，id 对不上即降级）、
  `config/effectiveWorkspace.ts`（`effectiveWorkspaceDir`：**会话项目根 > 项目根 > `agent.tools.workspaceDir` > 主目录**）、
  `config/agentWorkspace.ts`（`agentDesktopDir`：Agent 空间的固定工作目录
  `%USERPROFILE%\Desktop\Aurora`，纯函数、主进程负责懒创建目录）、
  `project/agentsFile.ts`（`collectProjectInstructions`，注入式 fs，永不抛错）、
  `project/instructions.ts`（`createProjectInstructionsSource`，按 root + mtime 缓存）；
  主进程在 `apps/desktop/src/main/index.ts` 用 `nodeProjectFs` 装配成 `projectInstructions` 依赖。
- **缺省工作目录 / 搜索根的回落链（以本节为准，Codex 式「一个会话一个工作目录」的唯一口径）**：
  `effectiveWorkspaceDir` 的取值顺序是
  **会话绑定项目根 > 会话空间目录（2026-09-30 起：`space: 'agent'` → `%USERPROFILE%\Desktop\Aurora`；
  `space: 'work'` → `modes.work.workspaceDir`，目录为空串时跳过本机继续旧链）>
  当前项目根（配置了当前项目时）> 激活模式工作目录（v18，当前只有 Work 模式）>
  `agent.tools.workspaceDir` > 用户主目录**（v17 会话级、v18 模式级、2026-09-30 会话空间级）。
  会话空间排在**全局当前项目之前**：空间是会话创建时刻的显式归属（左栏三分的判定依据），
  不随用户后来切 `projects.current` 漂移 —— 三分区的「工作目录互不相同」靠这一级保证。
  **未标记空间且未绑项目的会话（历史会话与 `main`）默认按 Agent 空间解析**：
  工作目录落 `桌面\Aurora`，这是 2026-09-30 的**有意行为变化**（此前它们回落
  `projects.current` / `agent.tools.workspaceDir` / 主目录）。
  已接进装配层：Agent 会话不显式传 `cwd` 的 `run_command` 与不传 `path` 的 `grep` / `glob`
  落在 `桌面\Aurora`；§11.1 / §11.4 / §11.5 说的「缺省 `cwd` / 缺省搜索根」
  都指这条链的结果，**工具执行链上不再设第二套口径**。
  设置页「打开工作目录」按钮（`openPath kind:'workspace'`，`ipc.ts`）**已接同一链**（2026-09）：
  解析抽为纯函数 `resolveWorkspaceOpenTarget`（`main/tools/workspace-target.ts`，不 import electron、可单测），
  配了项目时按钮打开**项目根**，Work 模式下未绑项目时打开**模式工作目录**，与命令缺省落地目录一致，
  早前的展示/执行分叉已消除；
  无项目时行为与旧两级解析（字面 `workspaceDir`，空串 = 主目录）逐字一致。
  注意 `kind:'workspace'` 与 `kind:'project'` 仍是两个入口：前者打开生效工作目录，后者固定打开当前项目根。

- **循环**：用户消息 → LLM → [工具调用 → 执行 → 结果回填] × N → 最终回复。
  **v34 起跑到模型自己收敛**：轮次上限不再是设置项，而是内核常量 `RUNAWAY_MAX_ROUNDS = 512`
  （只做防失控兜底，正常任务碰不到；碰到仍落 `paused` + `pendingReason: 'max-rounds'`，续跑链路不变）。
  历史口径：v15 之前是常量 8，v18 放宽成"默认 32、可由 `agent.loop.maxRounds` 配到 128"，
  v34 判定"在个位数~三位数轮次上打断任务并让用户点继续"本身就是错的修法 ——
  主流代理的做法是别断，靠用户取消 / 上下文压缩收口。
- 单轮出现多个工具调用时按**并发批次**执行（见下方「同轮工具并发」）：默认仍是逐条串行，
  只有相邻的 `parallel` 只读调用一起起跑，且一批里**同时执行的不超过 `agent.loop.maxParallelCalls`**
  （1–32，默认 8；超出的排队等位，不丢弃也不改序）；无论哪种，`chat:event` 的工具卡片状态与
  结果顺序都与模型写下的调用顺序一致。
- **事件顺序与归属（2026-09 增强，详见 §16.1）**：循环事件带 `round`（第几个工具调用轮次），
  `AgentEvent` 再统一带 `seq`（会话内单调序号）。渲染层据此排序消息、丢弃陈旧请求的迟到事件、
  把思考链绑到正确的那条助手消息上。**长任务的进度也走这条流**：工具执行期间经
  `emitProgress` 上报的进度（目前只有 `task` 子代理）由 `runToolStreaming` 边收边转成
  `subagent` 事件，不必等工具跑完。
- 到达轮次上限仍未收敛：以已有文本收尾，`done` 事件带 `pending: true` 与
  `pendingReason: 'max-rounds'`（v15 之前这里只置 `pending`、没有原因，不报错、不丢输出）；
  有 job 存储时这条请求落 `paused`，可以从停下的那一轮续跑（§4.1）。
- **工具执行上限（对齐主流 Agent：一次卡住的调用不能堵死整条循环）**：
  `ToolDefinition.timeoutMs`（毫秒，`0` = 不限）覆盖循环的默认上限 `DEFAULT_TOOL_TIMEOUT_MS`
  （**10 分钟**，`AgentLoopOptions.toolTimeoutMs` 可按请求注入以便单测收紧）。
  到点**先中止该次调用的 signal**（工具据此收尾，如 `run_command` 杀进程树），再以 `isError`
  文本回填模型、卡片置 `error`、**循环继续** —— 与「工具抛错不中断循环」同一条口径。
  实现是 per-call `AbortController`：外层取消（用户点停止）照旧传导进来，两者互不覆盖。
  - **只兜真挂起，不抢既有预算**：自带上限的长任务工具都在默认值之内
    （`office_render` 120s、`ask_user` 180s、`run_command` ≤300s、`generate_image` 120s、
    `web_fetch` 20s），因此不重复计时；`task` 子代理显式 `timeoutMs: 0`（它的上限是
    轮次与取消，见 §19 —— 32 轮模型往返本就可能超过 10 分钟，按墙钟砍它会误杀正常长任务）。
  - **不做成配置项**：这条是故障兜底，不是用户会按任务调的工作量旋钮（v34 把
    `agent.loop` 收口到只剩并发度一项，正是同一个判断）；进配置就要走 `CONFIG_VERSION`
    迁移链并多一处「改了不一定生效」的口子。
- **收尾事件的字段（v15）**：`done` 带 `pending?: boolean`、`pendingReason?`（两态，见上）、
  `round`（收尾时的轮次；续跑时是**绝对**轮次，不是本次请求的相对轮次）与
  `usedTokens`（本次请求累计消耗，只用于展示与记账）。**正常收敛时没有 `pendingReason`**：
  它不是"每次结束都有的字段"，渲染层不能靠它来判断请求是否成功。
- **token 只统计不限制（v34）**：`usedTokens` 只累加 provider 回传的真实用量，随 `done` 与
  `job` 事件上报并供诊断 / 恢复使用；没有任何触顶判定
  （原 `agent.loop.maxTotalTokens` 与 `pendingReason: 'budget'` 一并删除）。
- **同轮工具并发（对齐主流 Agent：一轮里的批量查询不该排长队）**：`ToolDefinition.parallel`
  是工具自己的**显式 opt-in**（不是按 `sensitivity` 推出来的类别 —— 只读 ≠ 无副作用，
  `todo_write` 也是 `safe`，但它是整表替换的写，两个并发写会互相顶掉）。执行计划
  `planParallelGroups` 把**相邻的**可并发调用并成一批同时起跑，其余各自成批，批次之间串行。
  两道硬闸门在循环里（`isParallelEligible`），不靠声明自觉：
  ① `sensitivity === 'confirm'` **永不并发**（一次弹两三张确认卡片，用户没法判断"我在批准什么"，
  比慢一点严重得多）；② 非 `parallel` 的调用是**串行屏障** —— 它后面的调用不会越过它提前起跑，
  于是「读 → 写 → 再读同一处」这种同轮序列仍严格按模型写下的顺序成立。
  标记范围：只读查询类（`read_file` / `list_dir` / `grep` / `glob` / `web_fetch` / `view_image` /
  `office_read` / `office_help` / `todo_read` / `center_status` / 自感知四个查询 /
  `automation_list` / `automation_history`）；
  **`task` 子代理自 2026-10-18 起也标 `parallel`**（同轮多个子任务可并发，见 §19.5；写入类子代理
  在工具内部再串行，见 §19.2）；写、命令、生图、截图、剪贴板、通知与展示类、全部 MCP 工具一律不标。
  - **批次只改起跑时机，不改落盘顺序**：卡片状态事件与 tool 消息始终按 `calls` 的原始下标落地，
    「assistant(tool_calls) → 每个 id 各自的 tool 消息」这条配对链与串行时代逐字一致
    （链一断服务端直接 400）。批次内的**进度**事件按到达顺序转发，不承诺顺序
    （`task` 子代理会进并发批，多路快照按到达顺序交错；渲染层按 `callId` 各自归位，见 §19.5）。
  - 单条批次走的是与从前完全相同的代码路径，所以未声明 `parallel` 的会话行为零变化；
    回归护栏是 `agentLoop.test.ts` 的「同轮多工具按顺序执行」（默认仍串行）与并发批次用例。
  - **不做跨批次重排**：想越过屏障就需要「哪些调用互相依赖」的信息，那既不是模型今天会给出的，
    也不是能靠工具名猜的，因此不做。
  - **并发度上限 `agent.loop.maxParallelCalls`（1–32，默认 8，v34 新增）**：一批里同时执行的
    不超过这个数，超出的**排队等位**（起跑顺序仍按原始下标，所以既不会丢也不会改序）。
    这是 v34 之后 `agent.loop` 唯一剩下的旋钮 —— 它换的是"响应快慢 vs 本机资源占用"，
    用户能按机器情况判断；而且调小只会变慢，**不会断任务**（不像轮次上限那样会打断工作）。
    以 getter 注入，改完下一次请求即生效。回归护栏：`agentLoop.test.ts` 的
    「并发度上限：超出的排队等位，不丢弃也不改序」（断言的是**同时在跑的最大条数**，
    不是耗时 —— 断言"快了一点"会随机器负载抖）。
- 工具执行异常 / 工具名不存在：以「工具错误」文本回填模型，循环继续；渲染层卡片置 `error`。
- **中断也要补齐配对**：流在 `[DONE]` 前断开、或用户在工具轮次中途点「停止」时，
  已落盘的 `assistant(tool_calls)` 后面会补一条失败 `tool` 结果
  （「未返回结果（流中断未执行 / 已取消未执行）」）。这不是给模型的假输出，而是维持
  「每个工具调用都有结果」的协议不变量 —— 缺一条，下一次请求就会被服务端 400 拒绝。
- 工具执行状态实时推送渲染层（运行中 / 成功 / 失败 + 输出摘要），渲染为执行卡片。
- 敏感工具（文件移动 / 删除、命令执行）需用户确认：**v1（P3）尚未落地确认交互**，
  仅以 `ToolDefinition.sensitivity = 'confirm'` 标记（MCP 工具一律标记）并写日志留痕；
  逐次确认的交互载体归入 P5 的主动引导界面。
- 失败降级：未配置可用模型时立即返回 `E_NO_MODEL`（不发起网络请求）；
  LLM 错误码（`E_AUTH` / `E_RATE_LIMIT` / `E_TIMEOUT` / `E_NETWORK` …）原样透传为 `error` 事件。

> **敏感工具确认已落地（v0.5.0）**：
> - 内核新增可选钩子 `AgentLoopOptions.confirmTool({ name, input, sessionId, sensitivity })`；
>   在 `sensitivity === 'confirm'` 且钩子存在时，**先确认再执行**。返回 `false` →
>   不执行工具、以「用户拒绝执行」文本回填模型、工具卡片置 `error`、**循环继续**
>   （模型可改走别的路径或向用户说明）。
> - **确认判定返回四态 decision（2026-09，`ConfirmDecision`）**：`false`（拒绝，见上）/
>   `true`（用户**当次**在确认卡片上点放行，或用户已显式选择 `auto` 完全权限档）/
>   `'always'`（用户**当次**点「总是允许」：本次放行且本会话记住该工具名，见 §11.2
>   的会话级授权表）/ `'machine'`（**历史授权或免确认模式的机器放行**：
>   `allowPatterns` 命中、已记住 `'always'` 后的会话授权短路 —— 照常执行但不算用户当次批准）。
>   仅 `true | 'always'` 由内核置 `ctx.approvedByUser`；
>   `'machine'` 不置位，工具拿不到 `allowOutside`，端口层的项目根 realpath 兜底**保留**
>   （出处语义与边界效果见 §11.2）。
> - **确认链路本身抛错按拒绝处理**：确认交互不可用时宁可不执行敏感操作。
> - **未注入钩子时保持 P3 行为**（不拦截，仅留痕）——避免 P3 的 MCP 路径在确认载体
>   尚未接好时意外变成"必然被拒"。
> - 主进程侧由 `ProactiveScheduler` 承载（见 §9），60s 超时、勿扰时段一律按拒绝；
>   设置项 `advanced.confirmSensitiveTools` 可整体关闭，且**每次调用即时判断**（改设置无需重启）。
> - P6++ 起内核另有内置工具 `set_setting`（AI 修改自身配置，见 §12），
>   同样标记 `sensitivity = 'confirm'` —— 因此**每一次改配置都会弹确认卡片**，
>   走的正是上面这条链路。

### 5.2 运行档（RunProfile，v0.2.8）

同一个内核要跑两种运行：用户坐在窗口前发起的**交互式会话**，与自动化触发的**无人值守运行**。
两者的差别不是「另一个模式」（mode 是用户可切换的场景，见 §5 的「当前模式」小节），而是
**本次请求的来源**。内核因此多了一个可选依赖：

```ts
interface RunProfile {
  persona?: string                  // 替换 BASE_PERSONA（系统提示词的第一段）
  runContext?: string               // 渲染成「## 本次运行」小节
  hiddenTools?: readonly string[]   // 本次运行从工具面摘除的工具名
  allowedTools?: readonly string[]  // 白名单：只列出这些工具（与 hiddenTools 叠加时都生效）
}
interface AgentHostDeps {
  runProfileFor?(context: { sessionId: string; origin: string }): RunProfile | undefined
}
```

- **`persona` 是替换不是追加**：交互式人设的第一条应对策略是「缺少信息时先问最关键的问题」，
  而无人值守时提问只会超时按跳过继续。因此自动化会话**整个换掉**人设，而不是在人设后面
  加一句"别提问"（两条相互矛盾的指令同时在场，模型会挑自己熟悉的那条）。
- **`runContext`** 渲染为独立小节 `## 本次运行`，位置**紧随「## 当前模式」，在「## 可用 Skill」
  之前** —— 属**静态段**（在「## 安全规则」之前），因此**不动 §21 的缓存边界**：
  静态段只是多了一节，而"接缝之后紧邻的第一个易变小节仍是「更早对话的摘要」"这条
  边界判据不变。未传 / 纯空白时整段省略，普通会话的提示词与从前逐字一致。
- **`hiddenTools` = 请求级摘除**：新增结构接口 `ToolSource`（`get` / `list` / `toLlmTools`）
  与纯函数 `filterTools(source, hidden)`，返回**只读视图** —— 被摘掉的名字在
  `get`（回 `undefined`，循环按「工具不存在」回填）/ `list` / `toLlmTools` **三处同时消失**，
  **原注册表不动**（注册表是进程级、`sync()` 按时重建的，而"哪些工具能用"是请求级的）。
  视图在 `agentHost` 组装请求时现造，提示词工具清单 / 工具使用规范 / 循环执行**三处消费
  同一个来源**（否则会出现"提示词里有、请求体里没有"这类两处不同口径）。
- **`allowedTools` = 请求级白名单**：与 `hiddenTools` 同一套 `ToolSource` 视图机制（先取白名单、
  再应用隐藏项）。计划模式（§29）用它表达「只读工具面」：新工具（插件 / MCP / 未来内置）默认
  不可见，只读工具必须显式加入白名单。
- **工具组开关（§5.4）**：`RunProfile` 另有 `allowedToolGroups` /
  `hiddenToolGroups` / `toolTrimReason`。组是**请求级视图**的又一层过滤：`allowedToolGroups`
  给出时只保留这些非核心工具组（`core` 组始终保留），`hiddenToolGroups` 摘除对应组；
  与 `allowedTools` / `hiddenTools` 叠加生效。被组开关裁掉的工具会进入提示词的
  「本轮不可用的工具」小节（名字 + 组 + 原因），让模型知道「不可用」而不是反复尝试不存在的工具。
  组口径集中在 `agent-core/src/tools/toolGroups.ts`，模式与运行档只声明开哪些组，不在别处
  重抄工具名清单；注册级门控（Computer Use / 浏览器 / 插件 / 图像等）继续生效，不重复实现。
- **工具面每轮现取（v39.1）**：`KernelAgentHost` 通过 `AgentLoopOptions.onRoundStart`
  在**每一轮发出请求前**按运行档重算一次工具视图，循环则在每轮重新 `toLlmTools()`。
  于是"请求内建立的能力"下一轮就能用 —— 典型消费方是 Computer Use：Agent 调
  `computer_start` 后，6 个动作工具 + `computer_stop` 在**同一次请求的下一轮**进入请求体，
  不需要用户再发一条消息。
  - **提示词仍按请求开始时的快照定稿**：人设、「## 本次运行」、工具清单都在请求开始时算好，
    不跟着每轮重算 —— 否则静态段每轮变化，§21 的前缀缓存会整段失效。请求内新增的能力
    由**工具结果文本**告知模型（`computer_start` 的返回明确写了下一步该做什么）。
  - **线路名一次定死**：`AgentLoopOptions.toolNameScope` 传**完整注册表**，内部名 ⇄ 线路名的
    映射整条请求只建一次；否则后出现、且与既有名归一冲突的工具（如 `plugin.a.b` 与
    `plugin_a_b`）会在后续轮次解错工具。
  - **降级口径不变**：`runProfileFor` 每轮取不到运行档时退回完整注册表（记 warn），
    安全兜底仍在执行级端口（如 Computer Use 的 `ensureCallAllowed`）。
- **失败一律降级为「无运行档」**：`runProfileFor` 抛错时记一条 warn
  （「运行档解析失败，已按默认档继续」）并退回默认人设与完整工具面 ——
  运行档是提示词层面的定制，不是请求的前置条件。
- **消费方（v45 起四个，全部经 `main/index.ts` 的 `runProfileFor` 用
  `composeRunProfiles` 合成）**：
  1. 自动化触发的会话（`origin === 'automation'` 或 `auto-` 前缀；`main/automation/run-profile.ts`，
     业务口径见 docs/13 §7.1）——换人设 + 摘写类自动化工具；
  2. 文件自感知会话（`awareness-` 前缀）——空工具面；
  3. Computer Use（`computerUseRunProfile`）——未授权只留 `computer_start`、授权后动作工具；
  4. 计划模式（`planModeRunProfile`，§29）——未进入只隐藏 `submit_plan`，进入后只读白名单。
  合成规则：`persona` 取第一个、`runContext` 拼接、`hiddenTools` 取并集、
  **`allowedTools` 取交集**（多个白名单同时存在时按最严格的那个）。普通会话没有任何档位
  命中时，提示词与工具面与从前逐字相同。

### 5.3 运行中插话（排队发送，2026-10-17）

用户在 Agent 干活时还会说话：看到它往错的方向走，要立刻改口；想起一个漏掉的条件，要马上补上。
早先这里是 `E_BUSY` 硬回绝（「该会话正在回复中，请等待或先停止当前回复」），
于是只有两种结果 —— 等着，或者点停止把已经跑了几轮的工作一起丢掉。**都不对**：
改一句口不该以丢掉整段进度为代价。

现在普通发送在会话正忙时**排队**，在下一次**轮次边界**插进正在跑的那一个请求：

- **队列在内核、按会话隔离**（`KernelAgentHost.pending`）：渲染层"等跑完再发"只是把两条请求
  排成两个任务，模型永远看不到"用户在任务中途改过口"；插话的价值正是改**正在跑的这一个**。
  只在内存、**不落盘**（与 `sessionApprovals` 同一理由）：进程重启后原样恢复，
  等于把用户早就不想要的那句话发出去。
- **注入点只有一个**：`AgentLoopOptions.takePendingInput` 在轮次边界被调用
  （`onRoundComplete` 之后、预算判定之后、且**只在确实还会进下一轮**时）。
  顺序口径不能换 —— 排在游标落盘之前，崩溃续跑会把这条插话连同它那一轮一起丢掉；
  「消费掉却发不出去」比「暂时不消费」难解释得多，所以最后一轮不取。
  一次边界**排空**当前队列：用户连着说了三句就该三句一起到模型面前。
- **落盘与事件**：注入的用户消息经 `append` 进会话历史（因此续跑 / 重启都看得到），
  同时广播一条 `user-message`，**归属正在跑的这一次请求**（不是排队条目自己那个 id）——
  渲染层按 `activeRequest` 过滤事件，用旧 id 这条会被整条丢掉；界面上那个「排队中」气泡
  由既有的文本对账（`matchUserMessageEcho`）转正，不需要新 id。
- **收尾补发**（`flushPending`，`run()` 的 `finally`）：模型这一轮没再调工具、直接收敛时
  边界从未到来，队列里的话必须另起一次全新请求发出去（走 `send` 的正常路径，
  事件 / job 建档与首次发送逐字同构）。**这一步缺了就是最难查的一类问题**：
  用户看着气泡发出去了，界面从此再没有任何反应。补发沿用队首那条的 `requestId`。
- **`abort()` 清空队列**：「停止」= 这条别答了、排队的也别发。渲染层同时把自己那边的
  排队气泡收回输入框（两边各清一份，不靠事件回传）。否则点完停止会立刻看到新一轮。
- **两个仍回 `E_BUSY` 的入口**（不是遗漏）：带 `resumeJobId` 的**续跑**与 `/compact`。
  续跑是"从那条 paused 的 job 的游标继续"，插进正在跑的请求里既没有游标可对，
  又会让用户以为在续跑、实际变成另一个任务；压缩不产生回复，没有可插的边界。
- **上限 `MAX_QUEUED_INPUTS = 8`**：满队回绝 `E_QUEUE_FULL` 而**不挤掉最早的** ——
  早那句是用户先说出口、界面已经显示出去的话，悄悄丢掉比拒绝更难发现。
- **已知边界**：插话自带的图片附件，本轮边界注入时若尚未读好，按纯文本下发
  （与关闭 `vision` 同款降级），但**路径照常落进会话历史**，下一次请求即重放；
  补发成新请求的那条则走完整读盘链路，不受影响。

### 5.4 工具选择顺序与工具面预算（逻辑合并，2026-11）

**工具不物理合并**：`sensitivity`、注册门控、权限档都是**工具级静态属性**。跨 `safe` / `confirm`
或跨两组门控合并，只能二选一 —— 要么放宽确认（`screenshot` / `computer_screenshot`、
`view_image` / `clipboard_read_image`），要么让不该出现的工具进入清单（`web_fetch` / `browser_*`、
`todo_read` / `todo_write`）。这会直接破坏 §11.2「只读档不在清单里」与 §27 / §28 的注册级门控。
因此重叠对按「同一动词、不同来源 / 权限」处理，只在**提示词层路由**，不改工具名与注册集合。

| 场景 | 优先 | 不要用 / 改用 | 生成条件 |
|---|---|---|---|
| 读 Office vs 文本 | `.docx` / `.xlsx` / `.pptx` → `office_read`；纯文本 / 代码 → `read_file` | 不要用 `read_file` 硬读 Office 二进制；属性不确定先 `office_help` | `office_read` + `read_file` |
| 取网页 | 静态页 / 只要正文 → `web_fetch` | 登录态 / JS 渲染 / 点击 → `browser_open` + `browser_read` | `web_fetch` + `browser_open` |
| 截屏 | 只看屏幕 / 报错窗口 → `screenshot` | 要定位操作 → `computer_screenshot`（只认它的图片像素） | `screenshot` + `computer_screenshot` |
| 打开网页 | 给用户看 → `open_path` | Agent 自己操作 → `browser_*` | `open_path` + `browser_open` |
| 看图 | 磁盘图片 → `view_image` | 剪贴板图片 → `clipboard_read_image` | `view_image` + `clipboard_read_image` |
| 通知 | 默认 `notify_user`（系统通知中心） | 置顶 / 不打断 → `notify_banner`；同一条只发一种 | `notify_user` + `notify_banner` |

六条都用 `buildToolGuidance` 里现有的 `has()` 条件生成：**只在两侧工具同时可见时出现**，
因此 readonly 档、自动化会话、子代理等过滤视图不会出现指向不存在工具的提示。条目位置固定、
只依赖工具名集合，不破坏「同一配置下静态前缀逐字节相同」的缓存前提（§21.1）。

**子代理派发（v0.8.1 收紧）**：`task` 注册时追加的规范从「动手前先分流」升级为**触发式硬规则** ——
满足任一条件就先派子代理、不要边读边决定：① 读 ≥3 个文件或跨 ≥2 个目录才能答清的调研 /
排查 / 对比 / 汇总；② 实现型任务能拆成独立子任务（改文件 / 跑命令选 `write` / `execute` 档）；
③ 需要逐文件批量处理或审查。同时写明**小任务豁免**（单文件、两三次读取能答的自己做），
避免调度成本大于收益。`task` 工具描述首句同步改成「优先分流、不要自己逐个读文件，省的是当前
对话的上下文预算」，名册与 `agent` 枚举的生成规则不变（§19.6）。

**工具面预算（ratchet）**：

- `TOOL_FACE_BUDGET = { maxTools: 65, maxChars: 42_000 }`（`apps/desktop/src/main/tools/budget.ts`）。
  `maxChars` 按 `name + description + JSON.stringify(parameters)` 累加，与单测同一口径。
- `syncToolRegistries()` 结束时测一次：超出只在**跨阈值时** `warn` 一次，回到预算内 `info` 一次；
  **只告警，不阻断请求、不改注册集合**。
- 测量口径是**内置**：`plugin.` / `mcp.` 前缀的工具都不计入（插件与 MCP 各有全局硬上限，见下两条），
  否则装一个 3 工具插件或连一台中等 MCP 服务器就会永久越过 65。
- `apps/desktop/src/main/tools/toolFaceBudget.test.ts` 对内置全量（含 `use_skill`、`submit_plan`）断言；
  插件 / MCP 不计入该测试。
- 插件工具有独立的全局硬上限 **64**（`PLUGIN_TOOL_FACE_LIMIT`，`packages/shared/src/plugin/protocol.ts`）：
  超出部分按 `plugin.<id>.<name>` 字典序不注册（docs/14 §3.1.1）。单插件仍 ≤ 32（清单校验）。
- MCP 工具也有独立的全局硬上限 **64**（`MCP_TOOL_FACE_LIMIT`，`agent-core/src/mcp/hub.ts`）：
  按「服务器名 + 工具名」字典序跨服务器分配，超出部分不注册（docs/06 §7）。
- **跨来源总闸**：三份独立上限之外再加一道请求级总闸（128 个），
  见下方「跨来源总闸」小节；总闸之前的最坏情况（191）已不再可能进入请求体。
- 2026-11 基线（v45）：全量 63 个（新增 `submit_plan`）按本口径 **约 35k 字符**；42k 留约 7k 余量。
  **抬高阈值必须同时改本节与常量**，并在评审里说明新增的是哪一类能力；插件的 64 同样受
  「63 + 64 ≤ 128（单来源叠加）」单测约束。

**工具组登记与按需裁剪**：

- 组登记表在 `agent-core/src/tools/toolGroups.ts`：`file`（文件读写 / 目录 / 剪贴板）、
  `terminal`（`run_command`）、`search`（`grep` / `glob` / `web_fetch`）、`office`、
  `browser`、`computerUse`、`notify`（用户通知与成果展示）、`automation`、`center`、
  `image`、`plugin`（`plugin.` 前缀）、`mcp`（`mcp.` 前缀），以及**不可裁剪**的 `core`
  （`task` / `ask_user` / `todo_*` / `use_skill` / `set_setting` / `submit_plan` /
  自感知 / ClassIsland 等 Agent 自身能力）。未登记的新内置工具默认归 `core`。
- 模式 / 运行档只通过 `RunProfile.allowedToolGroups` / `hiddenToolGroups` 开关组；
  提示词「可用工具」清单、工具使用规范与请求体 `tools` 数组继续消费**同一个**
  `ToolSource` 视图，裁剪后三处同源同序。裁剪是装配层按当前模式与运行来源算出来的，
  **模型不能参与决定**，也不改变 `readonly` 档「写工具根本不在清单里」的口径。
- 现行策略：ClassRoom Mode 摘除 `computerUse` 组（学习场景不默认提供接管桌面能力，需要时切到
  工作模式）；Work Mode 与普通交互不按组额外裁剪。运行档已有的白名单 / 摘除（自动化、
  文件自感知、Computer Use、计划模式）保持原样，并可与组开关叠加。
- 被组开关裁掉的工具在提示词中追加「### 本轮不可用的工具」清单（工具名 + 组 + 原因）；
  该小节属静态段（随运行档稳定，不破坏 §21 的缓存边界）。

**跨来源总闸**：

- 在内核 `registry.ts` 定义 `TOOL_FACE_MAX_TOTAL = 128`（内核常量，不是设置项）：
  请求级视图在运行档过滤之后，对**同一次请求可见的全部工具**再按总数量封顶。
  三份独立上限（内置 65 ratchet、插件 64、MCP 64）继续保留，总闸是额外的一层，不替代它们。
- 优先级固定为 **内置（含 Skill 桥接）→ 已信任插件（`safe`）→ 未信任插件（`confirm`）→ MCP**；
  同一优先级按工具名字典序（UTF-16 码元比较，不用 `localeCompare`）保留，与注册 / 连接先后无关。
  `ToolRegistry` 记录每个工具的来源；MCP 覆盖同名内置工具时按来源 `mcp` 参与排序。
- 被总闸摘掉的工具记一条 warn（哪些被摘、为什么），并在提示词「本轮不可用的工具」中说明
  「以下工具本轮因数量上限不可用」。总闸同样每轮现算，Computer Use 等请求内新增能力也受约束。

## 6. Skill 系统

- **结构**：`SKILL.md`（frontmatter：`name` / `description` / `when_to_use` + 正文指令）+ 可选 `scripts/`。
- **注册表**：内置 `skills/`（随安装包）+ 用户目录 `userData/skills/`（设置页管理：查看 / 添加 / 删除 / 启用）。
- **匹配**：以工具形式向 LLM 暴露 `use_skill`，由 LLM 依 description 自动选择；用户可显式 `@skill名` 或 `/skill名`。
- **执行范围（v1 / P3）**：`use_skill` 只把目标技能的正文指令与所在目录注入当前上下文
  （参数 `{ name }`，`enum` 取自已启用技能），**不执行任何脚本**、无需用户确认；
  返回正文**附带该技能 `scripts/` 下的文件清单**（v0.0.2 起）—— 模型由此知道有哪些现成脚本，
  需要时向用户说明用途、由用户自行运行（「`scripts/` 永不自动执行」口径不变）。
  同一请求内重复调用同一技能直接返回"已注入，无需重复"。
- **显式调用**：用户消息以 `/skill名` 或 `@skill名` 开头时，在调用 LLM 之前先把该技能正文注入；
  未知技能名不算错误（按普通文本处理）。
- **内置命令 `/init`（2026-10-03，与技能表无关的主进程命令）**：渲染层斜杠菜单选中后
  照常走 `chat:send` 发送链（用户气泡就是 `/init` 三个字符），`ipc.ts` 在透传前识别
  整串 `/init`（`main/agent-commands.ts` 的 `isInitCommand`），把初始化指令正文拼进本轮
  `extraContext`（与技能正文同一通道，只影响本轮、不落盘）。指令要求模型：先探查项目
  结构 → 已有 AGENTS.md 时**补全而非推翻重写** → 用 `write_file` 写在**会话边界根**下
  （`DesktopDeps.workspaceRootOf` = `sessionProjects.boundaryRoot` 回落链，与 file-port
  边界同源；未绑定项目时指令里说明这是 Agent 空间固定目录）→ 写完一句话总结。
  写入走模型自己的 `write_file`，受权限档 / 项目根边界约束，**不开任何旁路**；
  边界根解析不出时 `/init` 原样透传（按普通提问处理）。
- **v1 内置 Skill 规划**：
  - `file-classify`：分类管线专用（内容证据 → 科目判定）；
  - `system-status`：直接读取感知当前值（电量 / 网络 / 前台应用等）；
  - `timetable`：课程表查询与课前提醒数据。

## 7. MCP 子系统

- **McpClientHub**：维护多个 MCP 连接（`stdio` / `streamable-http`）；启动时按配置连接，失败降级并标记状态（设置页可见状态灯）。
- **协议客户端**：桌面主进程装配 `@modelcontextprotocol/sdk` 的
  `Client` + `StdioClientTransport` / `StreamableHTTPClientTransport`，通过
  `McpClientLike` 端口注入内核 hub；`agent-core` 仍保持运行时零第三方依赖。
  协议版本由 SDK 与服务端协商并向状态 / 日志暴露；支持 `tools/list_changed`
  自动刷新并重排工具面、请求取消与超时贯通（`AbortSignal` + 请求级 timeout）。
  内核保留自研 `McpClient` / `McpTransport` 作为常量开关控制的降级路径，
  `createClient` 未注入时使用该实现。
  SDK 客户端继续支持：
  - `stdio`：`child_process.spawn(command, args, { env, stdio: ['pipe','pipe','pipe'], windowsHide: true })`，
    按 **Content-Length 分帧**读 stdout（兼容按纯 JSON 行发送的实现），stderr 收集为日志；
    命令来自**用户显式配置**，参数以 argv 数组传递、绝不经过 shell，也不接受来自 LLM 的命令字符串。
  - `http`（streamable-http）：`POST` + `Accept: application/json, text/event-stream`，
    按响应 content-type 分流（SSE 复用 `llm/sse.ts` 的分帧解析，JSON 直接解析）。
  - 请求级超时默认 30s；主动关闭 / 取消不触发重连。
  - **自定义请求头（v0.0.2 起）**：HTTP 传输支持按 `mcp.servers.<id>.headersEnc` 注入自定义请求头
    （safeStorage 密文，配置链路与 `envEnc` 完全同款，见 docs/08 §1 / §1.1），典型用途是
    Bearer / API Key 鉴权头；用户配置的头**覆盖**同名默认头——v1「凭据仅经 stdio `env` 注入」的限制自此消除。
  - **stdio 自动重连（v0.0.2 起）**：仅针对「意外断开」（进程崩溃 / 被 kill；用户删除或改配置触发的
    关闭**不**重连）—— 指数退避 1s 起步、每次翻倍、封顶 60s，最多 **5 次**；重连成功即重置计数并
    **重新注册该服务器的工具**。重连期间状态为 `connecting`，5 次耗尽后置 `error`（原因见设置页错误日志）；
    `close()` 与 `reconfigure()` 会取消挂起中的重连。
  - **tools/list 分页（v0.0.2 起）**：跟随响应的 `nextCursor` 自动翻页（上限 **20 页**），
    服务器工具数超过单页上限时不再静默丢工具。
- **Schema 与内容保真**：`tools/list` 的 `inputSchema` 原样保留
  `$ref` / `$defs` / `anyOf` / `oneOf` 等关键字（不再只摘 `type` / `properties`）；
  图片块经主进程落盘为 `ToolImage` 路径并跨轮重放，`structuredContent` 与文本
  并列回填并标明来源。`resources` / `prompts` 只提供只读客户端方法，不注册为工具、
  不占 64 个 MCP 工具面名额；OAuth 仍属候选池。
- **工具注册**：MCP tools → Agent 工具表，命名 `mcp.<server>.<tool>`；与 Skill 冲突时 MCP 优先并记日志。
  默认 `sensitivity = 'confirm'`；仅用户显式 `autoApprove = true` 的服务器降为
  `safe`。`readonly = true` 的服务器只注册注解 `readOnlyHint: true` 的工具，其余
  仍按注解判断只读。只有「已信任 + 只读」工具声明 `parallel: true`；免确认调用
  仍逐次写 `info` 审计日志（服务器名 + 工具名），确认调用保持串行。
- **全局工具上限（v0.8.4）**：全部已连接服务器的工具合计上限 **64**（`MCP_TOOL_FACE_LIMIT`）。
  超出部分**不注册**（模型看不到、也调不到），服务器本身仍连接、其余能力不受影响；分配按
  「服务器名 + 工具名」字典序统一重算，与连接先后 / 配置顺序无关；断开 / 移除服务器后
  被截断的工具自动补回。设置页每台服务器的「N 个工具」显示的是**实际注册数**，
  截断在日志里 `warn` 一次（含被跳过的前 20 个名字）。
- **出站线路名（v37）**：内部注册名保持点号（`plugin.<id>.<name>` / `mcp.<server>.<tool>`），
  但发给 provider 的 `tools[].name` 与历史 `tool_calls[].name` 一律经 `llm/toolNames.ts`
  归一为 `[A-Za-z0-9_-]`（点号 → 下划线），模型回传的调用名再映射回内部名。
  原因：OpenAI 官方与部分严格网关（含 DeepSeek Responses）只接受 `^[a-zA-Z0-9_-]+$`，
  带点号会在**调用模型之前**整条请求 400（详见 §21.5）。
- **配置**：设置页添加 / 删除 / 编辑服务器（URL 或 command + args + env）；env 中凭据安全存储（见 08 §2）。
- **生命周期**：由 `mcp.lazyConnect` 决定——`false`（默认）启动即连，`true` 首次使用某工具时才连接。
  设置变更后 `reconfigure()` 幂等 diff（新增 / 移除 / 改动），单个服务器失败不影响其它服务器，
  子进程意外退出时其工具从注册表移除、在途请求全部失败，随后进入上面的 **stdio 自动重连**兜回
  （`close()` / `reconfigure()` 主动移除的服务器不重连）。
- **状态**：`idle → connecting → ready | error`，变化经 `mcp:statusChanged` 推送到设置页状态灯。

## 8. 系统感知（Perception）

### 8.1 采集项（v1）

| 感知项 | 来源 | 频率 | 用途 |
|---|---|---|---|
| 当前时间 / 星期 / 日期 | 进程内定时器 | 分钟级 | 课程表、问候语 |
| 电源状态（AC / 电池 / 电量） | systeminformation | 状态变化 + 5min | 低电量提醒等主动服务 |
| 网络连通性 | 系统探测（DNS） | 30s | 联网任务前置检查 |
| 前台窗口 / 应用 | PowerShell 探针（`GetForegroundWindow` + `GetWindowTextW` + 进程名） | 摘要即时读取（TTL 60s，非阻塞刷新，无后台定时器） | 上下文感知（“我在写什么”） |
| 显示器 / 屏幕状态 | Electron `screen`（主进程注入） | 摘要即时读取 | 窗口贴边策略 |
| 课程表（ClassRoom） | `manual` provider / ClassIsland 桥接 | 摘要即时读取 + 课前轮询（15s，自动化引擎节拍，docs/13 §3） | 课前提醒、`timetable` Skill |

- 前台窗口**不引入 `active-win`**：该原生模块预编译产物杀软误报多（03 §3），v1 直接用 PowerShell 探针；
  探针 stdout 由**导出的纯函数** `parseForegroundProbe` 解析，因此解析逻辑可单测、
  探测失败只降级为 `unknown`（ADR-007）。
  ⚠️ 探针本身要**新建 `powershell.exe` 并现场 `Add-Type` 编译 C#**，单次成本约 1s 级 CPU：
  因此**不挂后台定时器**，只在 `summary()` 消费时按 TTL（`foregroundTtlMs`，默认 60s）
  **非阻塞**触发一次刷新，空闲时零开销；首次探测未完成前该项按 `unknown` 展示，绝不阻塞系统提示词组装。
- `systeminformation`（电源 / 网卡）与整个感知采集**在第一次 `summary()` 消费时才激活**：
  提示条收起、没有聊天、没开设置页的纯空闲进程不加载它、也不起 30s DNS 探测；
  首次激活并行采电源 + 网络，DNS 超时收紧到 800ms（2026-10-04 性能轮）。
- ClassIsland 联动（`provider: 'classisland'`，P6+ 里程碑落地；v3 见 05 §3.4）：
  读桥接插件写出的本地 JSON 或本机回环端点，**读取失败一律降级为空课表、不抛错不阻塞**。
  未配置端点时仍走空实现——语义从「功能未实现」变为「已配置但尚未接线」。
  桥接 v2 起同一份 payload 内嵌**课堂状态快照**（`onClass` / `currentSubject` /
  `nextSubject` 与各自的起止时间），采集进 `PerceptionSummary.classStatus`。

### 8.2 实现与消费

- `PerceptionHub`（`apps/desktop/src/main/perception.ts`）逐项独立调度（见 ADR-007），
  且**不依赖 Electron**：前台窗口探针、显示器（`displayProvider`）、课程表（`scheduleProvider`）
  全部经构造参数注入；未注入或采集失败时该项保留在 `unknown`。
- **降级契约（ADR-007）**：任何采集失败都只记 debug 日志并把该项留在 `unknown`，
  `summary()` 永不抛错；采集成功的项一律从 `unknown` 中移除。
- **三类消费**：
  1. **上下文注入**：`contextSummary()` 生成系统提示词片段（时间 / 电源 / 网络 / 前台应用 /
     显示器 / 今日课程 / **课堂状态**）。课堂状态一行由 `describeClassStatus` 渲染，形如
     「课堂状态：上课中（数学 08:00–08:45）；下节课 语文 09:20–10:05」；
     **不在上课且没有下节课时整行省略**（而不是打一行"无状态"占位）。
     刷新手感：随每次感知摘要组装读取（桥接侧 30s 粒度），不额外起定时器。
  2. **事件总线**：课前 5 分钟触发（§9）、模式 / 触发器订阅；
  3. **工具查询**：`system-status` / `timetable` Skill 直接读取当前值回答用户。

### 8.3 游戏模式联动（v30）

- 配置 `general.gameMode.enabled`（默认开启）只控制**联动**，不改变 Windows 自身的 Game Mode 设置。
  仅 Windows 生效；其它平台与未开启时不启动检测。
- Windows 没有公开的「Game Mode 正在运行」查询 API，`AutoGameModeEnabled` 注册表值也只是用户
  设置而非运行态。Aurora 用两个轻量信号做交叉判定：
  1. `GameBarPresenceWriter.exe` 是否存在 —— Game Bar 识别到游戏后会启动该进程，
     覆盖窗口化 / 无边框游戏；
  2. `SHQueryUserNotificationState()` 是否返回 `QUNS_RUNNING_D3D_FULL_SCREEN` ——
     覆盖 Game Bar 被禁用时的独占全屏 D3D 游戏，同时避开 PowerPoint 等普通全屏窗口。
- 检测优先在**编译好的轻量 C# 帮助程序**（`userData/native/aurora-game-probe.exe`）里完成
  （只在特性开启且平台为 Windows 时启动）：用系统 .NET Framework `csc.exe` 首次编译一次，
  用 Toolhelp 快照查 `GameBarPresenceWriter.exe`、P/Invoke 查 `SHQueryUserNotificationState`，
  只在状态翻转时输出 `AURORA_GAME|<active>|<reason>`；同时持有主进程 `SYNCHRONIZE` 句柄，
  主进程退出时等待立即返回并结束探针。没有 `csc.exe`、编译失败或探针异常退出时回退到原
  PowerShell 常驻探针，输出协议与关闭联动 / 异常降级的语义保持一致。
- 进入游戏：提示条若当时可见则记住该状态并隐藏；随后调用文件自感知 `suspend()`，停止文件监听、
  最近使用轮询与队列推进，但不删除已排队任务、状态或笔记。正在执行的那一次提取 / 分析允许收尾。
- 退出游戏：文件自感知 `resume()` 并按当前设置重新监听与扫描；提示条只在进入前确实可见、
  当前总开关允许且不在勿扰时段时恢复。关闭游戏模式开关时同样解除挂起并恢复提示条。
- 已知边界：Game Bar 关闭且游戏使用无边框窗口时，两个信号都可能无法识别；该场景不猜、不误伤。

## 9. 主动引导（Proactive）

- 触发器注册表：首次安装未完成、模式引导未完成、分类完成通知、课前 5 分钟……
  调度策略：单次最多触发一条（队列排队）；支持勿扰时段；全部触发器可配置开关。
- 载体：打开 / 聚焦 AI 交互窗口，以 AI 消息开场（对话式收集，见 05 §2）。

### 9.1 已落地（P5）

| 触发器 | 实现 | 载体 |
|---|---|---|
| 课前 N 分钟（内置自动化） | 自动化引擎的内置自动化 `builtin.pre-class-notify` / `builtin.pre-class-open-folder`（`main/automation/engine.ts`）+ 纯函数 `preClassTrigger` | 系统通知 + 自动打开科目文件夹（docs/05 §3.4、docs/13 §6） |
| 敏感工具确认 | `ProactiveScheduler`（`proactive.ts`）+ IPC `proactive:sensitiveTool` / `proactive:resolveSensitiveTool` | 交互窗确认卡片 |
| 模式引导 / 分类完成 | 模式系统（05 §1）与分类管线（05 §3.3）各自触发 | 交互窗 AI 消息 / 系统通知 |

- **敏感工具确认（§5）**：工具 `sensitivity === 'confirm'` 时（MCP 工具一律如此）先推送
  `SensitiveToolRequest`（`confirmId` / `expiresAt`），渲染层回执后放行或拒绝；
  **超时（默认 60s）、勿扰时段、卡片推送失败一律按拒绝处理**；应用**退出**时 `dispose()`
  会调 `rejectAll()` 让在途确认立即失败，避免工具永久挂起。
  ⚠️ **已知缺口**：`rejectAll()` 目前**没有**接到 `chat:abort`（会话中止只中断内核循环，
  在途确认卡片仍可点击、并在 60s 前一直有效）——所以「会话中止 = 确认作废」这句话目前不成立，
  待接线后才会。设置项 `advanced.confirmSensitiveTools` 关闭时直接放行（内核仍按 `sensitivity` 写日志留痕）。
- **课前提醒（v0.2.5 起是内置自动化）**：由常驻的自动化引擎按 **15s 节拍**检查课程表，命中
  「课前 N 分钟」窗口时发系统通知并自动打开该科目文件夹（`explorer`）；旧 `PreClassReminder`
  服务已删除，行为逐字保留（去重键仍是 `<weekday>-<startTime>-<subject>`、只提醒一次、
  **启动补偿**、**跨天**、多节课按剩余时间升序、勿扰静默跳过、失败只降级为日志）。
  **N 可配**（2026-09）：`modes.classroom.preClassLeadMinutes`（1–30，默认 5），
  引擎每次评估即时读取（改设置无需重启，非法值回落 5）。
- **勿扰时段**：`isQuietHour` 纯函数判定（支持跨天，如 22:30–07:00）；时段缺失或时间非法时不静默。
- **ClassIsland 提醒的反向通道（v3，见 05 §3.4）**：Aurora 侧新增工具
  `classisland_remind(body, title?, channel?)` —— 把提醒交给 ClassIsland 自己的提醒服务弹出。
  `sensitivity: 'safe'`（与 `notify_user` 同款理由：只弹提醒，不碰文件与系统状态；
  打扰性由用户侧的 ClassIsland 提醒设置决定），**不受 `agent.tools.enabled` 门控**，
  且**按可用性注册**：桥接未配置时该工具不进工具表（模型看不到就不会承诺），
  配好后经 `settings:changed` 自动补上，无需重启。
- 未完成项：Work Mode 的日程与待办类新触发器（P7）。
  ClassIsland 联动的**课程变更**仍走 30s 轮询而非事件推送：桥接 v3 确实新增了反向的
  **提醒命令**通道（Aurora → ClassIsland），但那是"让它弹一条通知"的一次性命令，
  不是"课表变了推给我"的订阅 —— 课表仍然是 Aurora 轮询读取的那份快照。

## 10. 安全

- **凭据**：API key / MCP env 用 safeStorage 加密落盘；日志与导出配置一律脱敏。
- **文件操作**：ClassRoom 分类管线只在「感知文件夹」内移动文件；Skill 只注入指令文本、永不执行
  `scripts/`。**P6++ 起的电脑操控工具是另一回事**：`read_file` / `write_file` / `edit_file` /
  `list_dir` / `grep` / `glob`
  **不受感知文件夹限制**（`workspaceDir` 不是沙箱），边界见 §11.1。
- **网络**：LLM / MCP 支持系统代理（设置项 `advanced.proxy`）。
- **执行**：命令 / 文件操作前经工具权限分级校验，敏感级需确认。

## 11. 电脑操控工具（P6++）

P6++ 起 Agent 从「只会说话」变为「能在本机动手」：新增电脑操控工具，把命令执行与文件读写
接进 §5 的工具循环。工具定义（名称 / 参数 Schema / 敏感级）留在 `packages/agent-core`，
真正的系统调用落在主进程并**经构造参数注入**，内核仍不依赖 Electron / DOM（见 §2 分层）。
2026-09 新增 `edit_file`（精确替换，§11.6）与 `grep` / `glob`（内容与文件名检索，§11.5）。
2026-10 再新增 `office_read` / `office_help` / `office_create` / `office_edit` /
`office_render` / `office_pdf` / `office_raw_edit` 七个 Office 专用工具：
DOCX / XLSX / PPTX 的读取、创建、元素级编辑、校验与渲染默认走包内固定版 OfficeCLI，
不再让模型手写 PowerShell COM。七个工具并入 `COMPUTER_TOOL_NAMES`，共用
`agent.tools.files.enabled`，因此当前电脑操控工具集为 **15 个**。

> 另有内核工具 `set_setting`（AI 修改自身配置，实现文件
> `packages/agent-core/src/tools/settings.ts` + `apps/desktop/src/main/tools/settings-port.ts`）——
> 它**不是**电脑操控工具：不在 `COMPUTER_TOOL_NAMES` 里，**不受 `agent.tools.enabled` 影响**，
> 注册路径独立（见 §12）。

> 同理，v35 的**内置浏览器工具组**（`browser_*`，§27）也是独立工具组：不在
> `COMPUTER_TOOL_NAMES` 里、**不受 `agent.tools.enabled` 门控**，由 `agent.browser.enabled`
> 与 `agent.permissionMode !== 'readonly'` 决定是否注册 —— 本节表格的「15 个电脑操控工具」口径不变。

| 工具 | 参数 | sensitivity | 实现文件 |
|---|---|---|---|
| `run_command` | `{ command, cwd?, timeoutMs? }` | confirm | `packages/agent-core/src/tools/terminal.ts` + `apps/desktop/src/main/tools/command-runner.ts` |
| `read_file` | `{ path, offset?, limit?, maxBytes? }` | safe | `packages/agent-core/src/tools/files.ts` + `apps/desktop/src/main/tools/file-port.ts` |
| `write_file` | `{ path, content, mode?: 'overwrite' \| 'append' }` | confirm | 同上 |
| `edit_file` | `{ path, oldString, newString, replaceAll? }` | confirm | `packages/agent-core/src/tools/edit.ts` + `apps/desktop/src/main/tools/file-port.ts` |
| `office_read` | `{ path, mode, target?, offset?, limit?, depth? }` | safe | `packages/agent-core/src/tools/office.ts` + `apps/desktop/src/main/tools/office-port.ts` + `office-worker.ts` |
| `office_help` | `{ format, verb?, element? }` | safe | 同上 |
| `office_create` | `{ path, format, templatePath?, templateData?, commands?, overwrite? }` | confirm | 同上 |
| `office_edit` | `{ path, saveAs?, commands, overwrite? }` | confirm | 同上 |
| `office_render` | `{ path, mode, target?, pageStart?, pageEnd?, grid?, maxPages? }` | safe | 同上 |
| `office_pdf` | `{ path, outputPath?, pageStart?, pageEnd?, overwrite? }` | confirm | 同上 |
| `office_raw_edit` | `{ path, saveAs?, rawOperations, overwrite? }` | confirm | 同上 |
| `list_dir` | `{ path, limit? }` | safe | 同上（`files.ts`） |
| `open_path` | `{ target }` | confirm | `packages/agent-core/src/tools/files.ts` + `apps/desktop/src/main/tools/open-port.ts` |
| `grep` | `{ pattern, path?, include? }` | safe | `packages/agent-core/src/tools/search.ts` + `apps/desktop/src/main/tools/file-port.ts` |
| `glob` | `{ pattern, path?, limit? }` | safe | 同上 |

> 图像工具（`view_image` / `screenshot` / `clipboard_read_image`）**不属于**这一族：它们按当前
> 生效模型的 `vision` 注册（不是 `agent.tools.enabled`），只读档也不摘除，见 §25。

- **工具语义**：`run_command` 执行单条命令并采集 stdout / stderr；Windows 上由用户设置
  `agent.tools.terminal.shell` 选择 PowerShell（默认）或 CMD，下一次调用立即使用新 Shell，
  执行中的命令不变。模型的工具说明同步写明当前 Shell 与语法，单次调用不能自行指定；
  `read_file` 按 UTF-8 读文本；
  `write_file` 写文本（`mode` 缺省 `overwrite`，`append` 追加）；`edit_file` 对文本做
  **精确局部替换**（读前守卫 + 唯一性拒绝 + 行尾保真，见 §11.6）；`list_dir` 列目录项；
  七个 Office 工具只处理 `.docx` / `.xlsx` / `.pptx`，在 `utilityProcess` 中调用包内固定版
  OfficeCLI，**不依赖本机 Office、不执行宏、不自动回退 COM**。`office_read` 返回稳定元素
  路径并用 `mode` 选择摘要 / 文本 / 元素 / 查询 / issues / validate；`office_help` 查询可写
  属性和示例；`office_create/edit` 用 OfficeCLI 的 `add/set/remove/move/swap` JSON 命令，
  写入前必须 `office_read`，默认另存，只有 `overwrite: true` 才覆盖源文件且必须先保存二进制
  快照。写盘前在**保留原扩展名**的同目录临时文件上执行 batch，再跑 `validate`，成功后原子
  替换；失败与危险编辑不改源文件。`office_render` 用 HTML 渲染生成 PNG/HTML，`office_pdf`
  逐页截图后用 `pdf-lib` 合成栅格 PDF。`office_raw_edit` 是唯一允许 `raw-set` 的独立
  confirm 工具；普通 `office_edit` 不暴露 raw，失败后不得自动降级到 raw 或 COM。
  `grep` 按正则搜**内容**、`glob` 按模式匹配**文件名**（两者规格见 §11.5）；
  `open_path` 打开 `http(s)://` 时按 `agent.tools.open.urlMode` 选择右栏内置浏览器（默认）或
  `shell.openExternal`；`mailto:` 和本地路径仍走系统默认程序。所有打开动作都不等待目标程序退出。
- **`read_file` 输出契约（2026-09 起）**：结果首行是
  `文件：<绝对路径>（共 <totalLines> 行 / <totalBytes> 字节；本次显示第 <from>–<to> 行）`，
  内容每行带 **`<行号>: ` 前缀**（行号 1 起始、相对文件开头、**不随 `offset` 改变**，
  从 `read_file` 复制出来的内容必须**去掉该前缀**才是 `edit_file` 的 `oldString`，见 §11.6）；
  `offset` **1 起始**（缺省 1，小于 1 按 1 处理），`limit` 缺省 **2000** 行、上限 **5000**；
  单行超 **2000 字符**截断并标注；窗口为空（`offset` 超出末尾）**不是错误**，只是空结果；
  文件超过 **16 MiB** 扫描上限时只解析开头、不报 `totalLines` 并提示改用 `grep` 定位。
  `maxBytes` 的语义是**该行窗口的字节上限**（不再是「从文件头截断」），缺省取
  `agent.tools.files.maxReadBytes`。
- **参数钳制**：`read_file.maxBytes` 缺省取 `agent.tools.files.maxReadBytes`，钳到 `1024 .. 上限`；
  `read_file.offset` / `limit` 整数化并钳到合法区间；`list_dir.limit` 钳到 `1 .. 500`（缺省 200）；
  `glob.limit` 钳到 `1 .. agent.tools.search.maxResults`（缺省取该值）；
  `run_command.timeoutMs` 钳到 `1000 .. 300000`。
  参数非法（缺必填 / 类型不对）一律返回 `isError` 且**不触碰**真实系统调用。
- **内核硬上限常量（不进配置，表中数值即实现取值）**：这些上限是「正确性与资源保护」的前提，
  刻意不做成配置字段（沿用 `MAX_TASK_RESULT_CHARS` / `MAX_WEB_FETCH_CHARS` 的先例）：

  | 常量 | 值 | 约束对象 |
  |---|---|---|
  | `MAX_EDIT_BYTES` | `1_048_576`（1 MiB） | `edit_file` 的整文件读入上限，超过即**拒绝改动**（§11.6） |
  | `DEFAULT_READ_LINES` | `2_000` | `read_file.limit` 的缺省值 |
  | `MAX_READ_LINES` | `5_000` | `read_file.limit` 的上限（`offset` 与它共同界定行窗口） |
  | `MAX_LINE_CHARS` | `2_000` | `read_file` 单行渲染长度，超出截断并标注原长 |
  | `MAX_READ_SCAN_BYTES` | `16 * 1024 * 1024`（16 MiB） | `read_file` 只解析开头的阈值；超出时不给 `totalLines` 并提示改用 `grep` 定位 |
  | `MAX_FILE_SCAN_BYTES` | `1024 * 1024`（1 MiB） | **`grep` 内容扫描**的单文件上限（超过即跳过）；`glob` 只比文件名，**不受它约束** |
  | `MAX_MATCH_LINE_CHARS` | `400` | `grep` 命中行的展示长度，超出先截断再输出并标注 |
  | `SEARCH_BUDGET` | `{ maxFiles: 20_000, maxBytes: 64 * 1024 * 1024 }`（2 万文件 / 64 MiB） | `grep` / `glob` 遍历的**双重**预算，任一触顶即停止并返回已收集结果（标注 `truncated`） |
  | `SEARCH_TIME_BUDGET_MS` | `10_000`（10 秒） | `grep` 内容扫描的**墙钟**预算：单次遍历耗时超它即停止、返回已收集结果并置 `budgetExceeded`（§11.5；「到点不再继续扫」，非精确 CPU 限额） |
  | `DEFAULT_SEARCH_IGNORE` | `node_modules` / `.git` / `dist` / `out` / `build` / `.next` / `coverage` / `.turbo`（8 个） | `grep` / `glob` 默认**整棵子树**跳过的目录名（按名字精确匹配、可注入覆盖） |
  | `DEFAULT_SEARCH_MAX_RESULTS` | `200` | `agent.tools.search.maxResults` 的缺省值 |
  | `MAX_SEARCH_MAX_RESULTS` | `1_000` | `agent.tools.search.maxResults` 的上限（Schema 与运行时都钳到它） |
  | `MAX_ALLOW_PATTERNS` | `100` | `agent.tools.terminal.allowPatterns` 的条数上限（由 Schema 裁剪） |
  | `MAX_ALLOW_PATTERN_LENGTH` | `200` | 单条免确认命令模式的长度上限（§11.7） |
- **配置字段（不改名）**：`agent.tools.enabled`（总开关）、`agent.tools.workspaceDir`（缺省工作目录 /
  搜索根，取值走 §5.1 的 `effectiveWorkspaceDir` 回落链，见 §11.1）、
  `agent.tools.terminal.{enabled,timeoutMs,maxOutputChars,allowPatterns}`、
  `agent.tools.files.{enabled,maxReadBytes}`、`agent.tools.search.{enabled,maxResults}`、
  `agent.tools.open.enabled`；**`agent.permissionMode`（v13）是工具面的总闸门**，见 §11.2。
  - **开关分派（`registerComputerTools.sync()` 是唯一落地点）**：`agent.tools.enabled` 是**总开关**
    （为 `false` 时全部工具一个都不注册）；`terminal.enabled` → `run_command`；
    `files.enabled` → `read_file` / `write_file` / `edit_file` / `office_read` /
    `office_help` / `office_create` / `office_edit` / `office_render` / `office_pdf` /
    `office_raw_edit` / `list_dir`；
    `search.enabled` → `grep` / `glob`；`open.enabled` → `open_path`。
    各子开关只决定对应工具是否注册；`false` 时该工具**不出现在工具清单里**（非「注册后拒绝」）。
    `edit_file` **不单独设开关**，与 `write_file` 共用 `files.enabled`（避免设置页开关膨胀）。
  - `agent.tools.terminal.allowPatterns`（缺省空数组）是**只读**字段：只由用户在设置页维护，
    AI 的 `set_setting` 一律拒绝读写（理由与匹配语义见 §11.7）。

### 11.1 安全边界

- **逐次确认**：`run_command` / `write_file` / `edit_file` / `office_create` / `office_edit` /
  `office_pdf` / `office_raw_edit` / `open_path` 这些 `sensitivity = 'confirm'`
  的工具，
  **每一次调用**都走 §5 的 `confirmTool` 钩子（主进程侧由 §9.1 的 `ProactiveScheduler` 承载；
  应用内恒注入该钩子，未注入时内核不拦截——这是内核的可测试性设计，不是可配置项）。
  **超时（默认 60s）与勿扰时段一律按拒绝处理**，拒绝后不执行、以「用户拒绝执行」文本回填模型、
  工具卡片置 `error`、循环继续。
  唯一的例外是命中 `agent.tools.terminal.allowPatterns` 的 `run_command`（用户显式配置的免确认模式）
  ——**只对 `run_command` 生效**，跳过确认卡片但**仍写审计日志**，语义见 §11.7。
- **总开关**：`agent.tools.enabled = false` 时全部电脑操控工具**完全不注册**——模型在工具清单里看不到
  它们，系统提示词里也没有相应说明，因而不可能产生确认卡片或任何本机副作用。
- **`workspaceDir` 只是默认工作目录，不是沙箱**：`run_command` 的缺省 `cwd`（`grep` / `glob` 的缺省
  搜索根同理）取的是 §5.1 `effectiveWorkspaceDir` 那条回落链——**当前项目根（配置了当前项目时）>
  激活模式工作目录（Work）> `agent.tools.workspaceDir` > 用户主目录**；未配置当前项目时与既往行为完全一致。工具**不限制**模型
  访问该目录之外的位置
  （⚠️ v13 起另有一层真正的边界：**配置了当前项目**时文件写入工具与 `run_command.cwd` 都受
  项目根 realpath 前缀校验，见 §11.2 —— 那层边界挂在"项目"上，与 `workspaceDir` 无关）。
  越界**不静默**：
  工具结果里回带解析后的绝对路径（命令的实际 `cwd`、文件的实际路径），
  确认卡片展示的则是模型的**原始参数**（要解析出绝对路径就得先执行，因此卡片里看到的是
  相对路径原文；解析结果在工具执行结果里回带）。
  **`read_file` / `write_file` / `edit_file` / `list_dir` 不读 `workspaceDir`**：它们的相对路径按
  **主进程 CWD**
  解析（`file-port.ts` 的 `resolve()`）——打包应用从开始菜单启动时 CWD 并不可预期，
  因此文件类工具实际上只适合用绝对路径（`workspaceDir` 只影响命令的缺省 `cwd` 与检索的缺省搜索根）。
  `grep` / `glob` 是例外：它们的 `path` 缺省值走 §5.1 `effectiveWorkspaceDir` 的回落链
  （**当前项目根（配置了当前项目时）> 激活模式工作目录（Work）> `agent.tools.workspaceDir` > 用户主目录**），
  显式传入的相对路径仍按主进程 CWD 解析，见 §11.5。
  另外配置的目录不存在时，`run_command` 会回落到装配层传入的 `defaultCwd`（主进程 CWD），
  结果头里回带真实 `cwd`，但这件事**事前**在确认卡片上看不到。
- **输出上限**：命令输出（stdout + stderr）按 `agent.tools.terminal.maxOutputChars` 截断，
  取 **head 60% + tail 40%**，中间插入截断提示——编译错误与堆栈通常在尾部，tail 保证不丢。
  但要注意 stdout / stderr **各自**另有 1 MiB 的采集硬上限（`command-runner.ts` 的 `maxOutputBytes`），
  溢出时**丢的是尾部**：单次输出超过 1 MiB 时，上面那个 tail 40% 也只是"1 MiB 截断点"的结尾文本，
  并不是进程真实输出的结尾。
- **超时按进程树终止**：`agent.tools.terminal.timeoutMs` 到期后用 `taskkill /T /F` 杀掉整棵
  进程树；只调 Node 的 `child.kill()` 在 Windows 上杀不掉孙进程（`npm` / `pnpm` 这类会派生孙进程，
  留下孤儿进程继续占端口、改磁盘）。
- **终止诊断不靠“有没有报错”**：命令结果头部必须明确区分超时与被取消，并说明整棵进程树已强制
  终止；空 stdout / stderr 不代表命令未开始执行。COM 启动阶段的静默挂起属于“超时且没有业务输出”，
  调用方必须按超时停止、不重试，并分别检查目标文件是否生成、Office 进程是否残留。
- **UTF-8 输出约定**：命令按 UTF-8 采集输出。PowerShell 5.1 默认按控制台代码页输出，
  spawn 时必须先 `chcp 65001`，再显式设 `[Console]::OutputEncoding` 与 `$OutputEncoding`，
  否则中文（尤其是原生命令输出）可能乱码。即使编码前缀正确，**stdout 里的中文也不能作为
  Office 文件内容的校验依据**；校验必须回读目标文件本身（结构化读取或 XML/逐段核对）。
- **不做命令黑名单**：黑名单必然漏（`cmd /c`、编码 / 转义、`$()`、别名、脚本文件都能绕过），
  安全边界由「**逐次确认 + 输出上限 + 总开关**」三道构成，而不是字符串匹配。

### 11.2 三档权限：`agent.permissionMode`（v13）

`agent.permissionMode ∈ {readonly, confirm, auto}`（**默认 `auto`**，2026-09-29 起；
`advanced.confirmSensitiveTools` 与它镜像，出厂同为 `false`）是**工具面**的总闸门；
那个老开关保留，两者由 `resolvePermissionMode()`
（`packages/shared/src/config/permission.ts`，主进程与渲染层共用同一份）合成**生效档位**：

| 生效档位 | 何时出现 | 注册哪些工具 | 确认行为 |
|---|---|---|---|
| `readonly` | `agent.permissionMode === 'readonly'`（**只读优先**，老开关在这档无效） | 只注册只读工具：`read_file` / `list_dir` / `grep` / `glob` / `todo_read` / `use_skill` / `set_setting` / MCP 与扩展工具。**不注册** `run_command` / `write_file` / `edit_file` / `open_path` / `todo_write` / `todo_read` 以外的待办写侧 | 敏感工具本就不在清单里；若仍被调用（例如刚好在切换档位），`createConfirmTool` 直接**拒绝**并写 warn（双保险） |
| `confirm` | 显式选了 `confirm` 且老开关为 `true`（用户手动切回的边界档，**不再是出厂档**） | 与三档之前完全一致 | **旧 auto 语义**：未配置项目时直接放行；有项目时根内免确认、根外弹卡；`run_command` 命令串含绝对路径时回到确认卡；命中 `allowPatterns` 的 `run_command` 仍免确认 |
| `auto` | **出厂默认**；或显式选了 `auto`；或 `advanced.confirmSensitiveTools === false`（老开关的语义由它承接） | 与三档之前完全一致 | **完全权限：所有敏感工具调用直接放行，不再弹任何确认卡，也不访问确认载体**；项目根不再参与确认判定（仍可作为缺省工作目录 / `confirm` 档边界）。每次调用写 `info` 审计日志 |

- **为什么默认档从 `confirm` 提到 `auto`（2026-09-29）**：Aurora 是系统级 Agent 工具，
  出厂就逐次确认会让绝大多数正常操作（改自己项目里的文件、跑一条构建）都要先点一次卡片，
  用户反馈「默认权限太低」。`auto` 是完全权限：用户显式选择这一档后，不再出现任何确认卡；
  主进程仍对工具做参数与权限校验，但这不再是逐次交互。
  **边界根按会话解析（2026-09-30 起覆盖所有会话）**：**会话绑定项目 > 会话空间目录**
  （Agent 空间 → `%USERPROFILE%\Desktop\Aurora`；Work 空间 → `modes.work.workspaceDir`）
  **> 全局当前项目**。空间目录仍决定缺省工作目录，并参与 `confirm` 档的「根内免确认」；
  完全权限档不做「根内 / 根外」分流。三档均可读取系统允许访问的项目外文件，包括列目录、搜索、Office 读取与渲染、看图和本地预览。子代理遵循同一规则。读取不授予修改权限，写入、执行仍按原档位和项目边界校验。界面文案（权限下拉的提示与菜单项）必须写明
  **完全权限 = 不再弹卡**。
  **只影响新装 / 缺字段的配置**（`zod` 默认值）：既有 `config.json` 里已持久化的
  `permissionMode` / `confirmSensitiveTools` 一律保持原值（含绝大多数沿用旧默认值的配置），
  需用户自行切换；因此本次**不进迁移链、不改 `CONFIG_VERSION`**。

- **只读档的语义是"根本不在清单里"**，不是"注册后拒绝"：模型看不到这些工具，也就不会先承诺再被拒
  （`§11` 的既有口径）。`todo_write` 虽然 `sensitivity = 'safe'`，但它会往 `<userData>/todos/<sid>.json`
  落盘，因此在只读档下也要摘掉 —— 否则"只读 = 无系统副作用"这句话就是假的。`todo_read` 保留。
- **用户可选的确认结果三个值**：拒绝 / 放行一次 / **本会话内同名工具都放行**（卡片第三颗按钮，
  `data-action="chat.confirm-always"`）。会话级授权表在**内核**（`KernelAgentHost`，进程内 `Map`，
  不落盘、不给渲染层也不给 AI），随会话存在；`'always'` 只由用户点按钮产生，
  超时 / 勿扰 / 推送失败一律是拒绝，**拒绝永远不会被升级成会话级授权**。
  （内核的确认判定是四态 decision，机器放行不是用户可选取值，出处语义见下。）
- **`auto` 档不做路径启发式判定**：`createConfirmTool` 直接返回 `true`（用户已选完全权限授权），
  不再解析项目根、不再访问 `ProactiveScheduler`，也不因命令里出现绝对路径而弹卡。
  **完全权限不是安全沙箱**：它关闭的是 Aurora 的逐次确认，不缩小进程、文件或命令权限；
  工具仍以当前 Windows 用户身份运行，`agent-core` / `modes` 也不会获得 OS 级隔离。
  这一默认档是产品取舍，风险登记在 `docs/11-privacy.md`。
  工具返回在发给模型前统一包进带工具名、标明“不可信数据”的定界标签；标签内文本会转义，
  避免工具结果伪造结束标签。裁剪只替换标签内的正文并重新闭合标签，统一结果截断则先在
  原始正文上完成、再包裹，因此两种治理都不会把结构标记切坏。
  这条路径仍写 `info` 审计日志；真正的系统边界是当前 Windows 用户权限，而不是 Aurora 的确认卡。
- **`center_send_file` 不逐次确认（v0.2.4）**：用户明确要求「给 Center 发文件直接发送」，
  原 v0.2.3 的外发类特例名单（`ALWAYS_CONFIRM_TOOLS`）随之删除。它的闸门在**注册与配置层**：
  `center.enabled` + `serverUrl` 才注册、`center.allowFileTransfer` 可整体关闭、
  `center.maxFileMb`（1–1024）限大小，服务器再按 Center 账号角色限额（普通 500 MB /
  管理员 1 GB）—— 三个开关都是用户在设置页维护的（`center.*` 在只读黑名单里，
  AI 自己改不动），逐次确认属重复设防。工具本身 `sensitivity: 'safe'`，
  确认链路（含推网页端）不再经过它。
- **confirm 档恢复旧 auto 语义（2026-10-05）**：`createConfirmTool` 在 confirm 档下按会话解析
  边界根（会话绑定项目 > 会话空间目录 > 全局当前项目 > Work 模式工作目录，docs/06 §5.1）；
  未配置项目或无可用根时直接机器放行；有根时根内调用免确认，根外回到确认卡。
  `run_command` 走同一套判定：相对命令 / 根内 cwd 可免确认，命令串出现绝对路径时保守回到确认卡。
  这条路径返回 `'machine'`，不置 `ctx.approvedByUser`，端口层 realpath 兜底仍然生效。
- **项目根边界（两层，分工明确）**：
  1. `confirm` 档的"要不要问用户"用字符串级判定（`isWithinRoot`，含 `..` 段一律按越界）；
  2. "能不能真碰"由主进程 `file-port.ts` 的 `resolveWithin` 用 **realpath** 判定：
     对已存在的最近父目录做 `realpath`（新文件场景目标可能不存在）后比较前缀，
     越界抛 `E_PATH_OUTSIDE_WORKSPACE`，工具层转成 `isError` 结果。
     这条校验只在**配置了当前项目**时启用（`workspaceRoot()` 返回 undefined = 行为与 v13 之前一字不差）。
     六个文件类入口（`readText` / `readWholeText` / `writeText` / `list` / `findFiles` / `searchText`）
     与 `run_command.cwd` 都走它；确认钩子返回 `true | 'always'`（用户当次批准或完全权限档）的那一次调用
     由内核置 `approvedByUser`，工具层据此透传 `allowOutside: true` 放行 ——
     于是"越界必须被确认后才可写"是可测的。
- **`approvedByUser` 已区分出处（2026-09，四态 decision）**：确认判定 `ConfirmDecision` 取值
  `false | true | 'always' | 'machine'` —— `false` = 拒绝；`true` = 用户**当次**在确认卡片上点放行；
  `'always'` = 用户**当次**点「总是允许」（本次放行且本会话记住该工具名）；`'machine'` =
  **历史授权或免确认模式的机器放行**（`allowPatterns` 命中、已记住 `'always'` 后的会话授权短路）。
  `auto` 完全权限档返回 `true`（用户已显式选择完全权限），因此也置 `ctx.approvedByUser`。
  仅 `true | 'always'` 置 `ctx.approvedByUser`
  并免掉 realpath 兜底；`'machine'` **照常执行但边界兜底保留**：内核不置 `approvedByUser`，
  工具拿不到 `allowOutside`，`resolveWithin` 照常校验。于是此前披露的「根内建指向根外的
  junction / 符号链接（`run_command` 里 `%USERPROFILE%\…` 形态不被 `containsAbsolutePath` 识别），
  再对链接路径写文件」在机器放行路径下被 realpath **拒绝且不弹卡**（零静默越权）；
  这条出处区分还顺带兜住「判定与执行取值时刻不同步」的竞态（用户中途切项目时按新根判定、
  按旧实例烘焙目录执行）—— 机器放行 fail-closed 落回 realpath 校验，不再存在免校验窗口。
- **`advanced.confirmSensitiveTools = false` 时的语义**（沿用既有行为，§5 / §9.1）：由 **`auto` 档**承接 ——
  所有敏感工具直接放行、不弹确认卡，内核仍按 `sensitivity` 写日志留痕。
  此时代码路径与用户自己在 PowerShell 里敲同样的命令**能力相当**（甚至略宽：命令以
  `-NoProfile -NonInteractive -ExecutionPolicy Bypass` 启动，比默认执行策略更宽松，但同样**不是**管理员提权）
  ——`run_command` / `write_file` / `edit_file` / `open_path` 可能在无人确认的情况下执行，
  包括删除文件、改注册表、装软件这类不可逆操作。命中 §11.7 免确认模式的命令也是同一种
  「少一次打扰」的语义，**不等于**它更安全。
因此该开关的定位是「减少打扰」，**不是安全加固**；需要安全边界时保持默认 `true`。
- **会话级权限档覆盖（v0.2.3，docs/12 §6.3）**：`SessionMeta.permissionMode`（会话文件
  数据，不进 CONFIG_VERSION）为**单个会话**覆盖生效档位，解析链 **会话覆盖 > 全局
  `resolvePermissionMode()`**，由装配层的 `mode` getter 按 `info.sessionId` 现解析（与
  `agent.loop` 上限的 getter 套路同款）。当前**唯一写入口**是 Aurora Center 的
  `session.setPermission` 远程命令（docs/12 §6.3）；本机侧的会话权限写入 IPC 尚未实装
  ——**AI 不可写**
  （`set_setting` 只认配置路径，SessionMeta 不是配置；且改档位 = 自我提权）。
  全局 `agent.permissionMode` 仍只能由用户在设置页调（`SETTINGS_READONLY_PREFIXES` 口径不变）。

### 11.3 非目标（P6++ 明确不做）

- **鼠标 / 键盘模拟**：P6++ 阶段不做；**v39 起由 Computer Use（§28）承接** —— 仅在用户显式
  开启并在对话里逐会话授权、且当前模型支持图片输入时提供，受受保护应用 / 动作上限 / 浮层与
  停止入口约束。不开启时 Agent 仍不能代替用户点击、输入界面。
- **录屏**：不做屏幕录制。**截屏不是非目标**：`screenshot` 工具（§25）按需截取当前屏幕像素并交给
  模型看，每次调用过确认卡片、受当前生效模型的 `vision` 门控；它是扩展工具、不在 `COMPUTER_TOOL_NAMES`
  里，不受 `agent.tools.enabled` 门控，也不是持续录屏。
- **持久交互式 shell**：不为 AI 会话维持长驻 shell；每次 `run_command` 都是独立进程。
  用户手动打开的右栏终端是独立 PTY，不属于工具面，可各自配置新标签的默认 Shell。
- **命令黑名单**：见 §11.1——不做字符串级别的命令过滤。
  免确认模式列表（§11.7）是**白名单**且只减少打扰，与「黑名单」不是一回事：它不放宽任何权限，
  只是让用户事先声明的几条命令少弹一次卡片。

### 11.4 已知限制

- **只支持非交互命令**：需要 TTY / 交互提示的程序（`npm login`、不带 `-m` 的 `git commit`、
  批处理里的 `pause`）会一直挂到超时，最终按进程树终止并回带已采集的输出。
- **不支持需要持续输入的程序**：REPL、`more`、密码提示等等待后续输入者无法推进。
- **不注入持久 shell 会话**：每次调用是新进程，`cd` / `set` / 环境变量改动**不会**跨调用保留；
  跨步状态要用 `cwd` 参数或写文件表达。
- **不支持字节级二进制输出**：输出按 UTF-8 文本解码，二进制内容（图片、压缩包、
  `certutil -dump`）会乱码或被截断；要读文件内容请走 `read_file`。
- **stdout / stderr 各自 1 MiB 采集上限**：见 §11.1 的「输出上限」——溢出丢的是尾部，
  所以超过 1 MiB 的命令输出无法完整回填给模型；需要完整日志时让命令自己重定向到文件再 `read_file`。
- `read_file` 的输出契约见 §11 正文（行号前缀 + `offset` / `limit` 行窗口）；`maxBytes` 是该
  **行窗口**的字节上限（不再是「从文件头截断」，因此大文件的后半段现在读得到），
  超出窗口的部分不返回并标注 `truncated`；窗口至少返回一行（即使该行单独就超 `maxBytes`）。
  文件超过 **16 MiB** 扫描上限时只解析开头、不报 `totalLines` 并提示改用 `grep` 定位。
  `list_dir` 单次最多 500 项、缺省 200，超出部分不返回并标注已截断。
  `grep` / `glob` 的扫描上限与预算见 §11.5（**绝不无限遍历**：超预算时返回已收集的结果并标注）。
- **文件类工具的相对路径按主进程 CWD 解析**（不是 `workspaceDir`）：模型应传绝对路径；
  `run_command` 的缺省 `cwd` 与 `grep` / `glob` 的缺省搜索根共用同一条回落链——
  **当前项目根（配置了当前项目时）> 激活模式工作目录（Work）> `agent.tools.workspaceDir` > 用户主目录**
  （与 §5.1 的 `effectiveWorkspaceDir` 同源，见 §11.1 / §11.5），未配置当前项目时与既往行为一致。
- `write_file` 的 `overwrite` 是「同目录临时文件 + `rename`」原子写；`append` 直接追加。
  `edit_file` 写回复用同一套原子写。**v14 起两者写入前都会留一份内容快照**（§11.8），
  因此"改错了只能自己想办法"这句话不再成立（前提是快照没被用户关掉 / 文件没超上限）。

### 11.5 `grep` / `glob`：搜索层规格（2026-09）

两个 `safe` 级只读工具，让模型不必用 `list_dir` 逐层翻目录：`grep` 按**正则**搜文件内容、
`glob` 按**文件名模式**找文件，都只回带路径（`grep` 另带行号与命中行）。
两者共用一套遍历与模式编译，规格如下：

- **零新增依赖**：走**自写的递归目录遍历**，不引入 ripgrep / fd 等外部二进制或 npm 依赖
  （沿用 §7「零新增依赖」的既有约定：能自研就不加依赖，也免去打包时随附可执行文件的复杂度）。
- **默认忽略目录（内核常量 `DEFAULT_SEARCH_IGNORE`，可注入覆盖）**：`node_modules` / `.git` / `dist` /
  `out` / `build` / `.next` / `coverage` / `.turbo` —— 整棵子树跳过，不进结果也不计入扫描数。
- **不跟随符号链接**：遍历时直接跳过所有 `isSymbolicLink()` 的条目（目录环会让递归死循环）。
- **预算与上限（内核常量，不进配置；完整取值见 §11 的常量表）**：单文件超过扫描阈值
  （`MAX_FILE_SCAN_BYTES` = 1 MiB）即**跳过不扫**（**只约束内容扫描**：`glob` 只比名字、不受它约束）；
  命中行超过 `MAX_MATCH_LINE_CHARS`（400 字符）截断并标注；
  结果条数按 `agent.tools.search.maxResults`（缺省 `DEFAULT_SEARCH_MAX_RESULTS` = **200**，
  上限 `MAX_SEARCH_MAX_RESULTS` = **1000**）截断并明确标注；
  遍历另有**文件数与字节数双重预算**（`SEARCH_BUDGET`：文件数 20 000 / 总字节 64 MiB），
  任一触顶即停止，**返回已收集的结果并标注 `truncated`**，
  **绝不无限遍历**。
- **回溯型正则的两条护栏（`grep` 是 `safe` 级 = 不弹确认，这条风险必须由内核自己兜）**：
  `regex.test` 是**同步**调用，一条病态模式撞上长重复行，单次调用就能把主进程事件循环占满
  （窗口无响应），所以除上面的遍历预算外还有两道：
  - **① 静态拒绝「嵌套无界量词」**（内核侧，`search.ts` 的 `describeQuantifierNestingError`）：
    分组**内部**含无界量词（`*` / `+` / `{n,}`）**且**该分组自身**紧跟**一个无界量词的写法
    （`(a+)+` / `(a*)*` / `(x+){2,}`）一律 `isError` 拒绝，**不触碰端口**；
    不误伤 `(ab)+` / `(a|b)+` / `(a+)` / `(\d{3})+` / `a+` 这些常见写法。
    ⚠ **这是启发式、不声称完备**：重叠交替一类仍能构造指数级回溯（如 `(a|a)*`），
    它只覆盖最典型、最常见的形态——**不能把「过了静态检查」理解成「这条正则一定安全」**。
  - **② 墙钟护栏**（主进程侧，常量 `SEARCH_TIME_BUDGET_MS`）：`grep` 内容扫描的遍历耗时超过预算
    即**停止遍历**、返回已收集的结果并置 `budgetExceeded`（不抛错，结果里如实标注）。
    ⚠ 语义是「**到点不再继续扫**」，**不是**精确的 CPU 限额：单次 `regex.test` 一旦开始就**无法打断**，
    所以它是兜底而不是硬隔离——真正挡住病态模式的是 ①，② 只保证「不会无限扫下去」。
- **二进制与顺序**：文件命中 NUL 字节（既有的二进制探测口径）即跳过并在结果里报跳过数量；
  目录名与文件名按字典序处理、命中行按行号升序，因此**结果顺序是确定的**
  （预算提前中止时返回的也是稳定前缀），不需要事后全局排序。
- **`grep` 结果格式**：`<路径>:<行号>: <该行内容>`（行号 1 起始，与 `read_file` 的行号前缀同一口径，
  模型据此用 `read_file` 的 `offset` 跳到目标段）；**每行最多记一条**（一行内多次命中不重复计数）；
  行首空白保留（缩进是定位信息），命中行超长先截断再输出。
  参数 `{ pattern, path?, include? }`：`pattern` 是**正则源码**（内核只用 `new RegExp` 校验，
  由主进程编译执行，**不跨端口传 RegExp 对象**；去空白后为空或超 200 字符即拒绝），
  `include` 是文件名 glob 过滤
  （`*.js` / `*.{ts,tsx}` 这类）。
- **`glob` 结果格式**：每行一个匹配到的文件路径，只回路径、不回内容（找内容用 `grep`）。
  参数 `{ pattern, path?, limit? }`。
- **glob 模式语法（两个工具共用同一个编译器）**：`**/` → 任意层目录（含零层，因此 `**/*.ts`
  命中 `a.ts`）、`*` 与 `?` **不跨 `/`**、`{a,b}` 是交替（花括号内**不做嵌套**，不支持
  `{a,{b,c}}`）、整体**全串锚定**（`^…$`）、Windows 口径**大小写不敏感**、路径里的 `\` 归一为 `/`、
  正则元字符按字面处理；`path` 模式的长度上限 200 字符。
- **`path` 是搜索根**：缺省走 §5.1 的 `effectiveWorkspaceDir` 回落链——**当前项目根
  （配置了当前项目时）> 激活模式工作目录（Work）> `agent.tools.workspaceDir` > 用户主目录**，未配置当前项目时与既往行为一致；
  显式传入的相对路径按主进程 CWD 解析（与 §11.1 的文件类工具同一条 `resolve()`），
  结果头回带解析后的**绝对**搜索根（越界不静默的既有口径）。

### 11.6 `edit_file`：替换语义与保真（2026-09）

`edit_file` 补上「为了改两行而整文件重写」的缺口：对文件做**精确局部替换**，
并保证**除目标片段外逐字节不变**（含行尾风格）。`sensitivity: 'confirm'`（与 `write_file` 同族），
每一次调用都过 §5 的确认钩子。

参数 `{ path, oldString, newString, replaceAll? }`（`additionalProperties: false`，
`required: ['path', 'oldString', 'newString']`）；`newString` 允许空串（表示删除该片段）。

- **读前守卫**：改之前必须在本会话用 `read_file` **读过该文件**，否则返回 `isError` 并提示先读。
  守卫以**解析后的绝对路径**为键（不是模型传入的原始串），防 `a/../b` 这类写法绕过；
  也是**按会话隔离**的。标记规则：`read_file` 成功后打标记、`edit_file` 成功后**保留**标记、
  `write_file` 成功后**清除**标记（整篇覆盖后旧基线失效，留着会静默套用过期内容）。
  守卫是内核的**可注入端口**：未注入时不拦截（供直接调用工具的单测使用，与 `confirmTool` 同款），
  **不做成配置项**。装配侧（`registerComputerTools`）把它建成**进程级单例**——建在 `sync()`
  **之外**的闭包里，`read_file` 与 `edit_file` 共享同一份：`sync()` 在每次 `settings:changed`
  时重建全部工具实例，守卫若跟着重建，「本会话读过的文件」会被清空，表现为用户改一个无关开关后
  刚读过的文件立刻被拒（详见 `AGENTS.md` 的接线点）。记录按会话裁剪（只保留最近 16 个会话）。
- **四种拒绝（全部 `isError`，任何一条命中都立即返回且不写盘）**：
  - `oldString` **在文件里找不到** → 文案含「未找到」并提示「确认原文（**不要**带 `N: ` 行号前缀）」
    与「比对已按 LF 归一，行尾差异不是原因」；
  - 命中**多处**且 `replaceAll !== true` → 文案含**出现次数**，要求「扩大上下文使其唯一，
    或显式传 `replaceAll: true`」；`replaceAll === true` 时全部替换并回报次数；
  - **空 `oldString`** → 拒绝（空串会在任意位置匹配）；
  - **`oldString === newString`** → 拒绝（无意义改动）。
- **匹配按字面**：在归一后的文本上用 `split` / `indexOf` 计数与替换，**不用正则**
  （`oldString` 里的元字符必须当字面量，否则 `a.b` 会连 `axb` 一起改）。
- **EOL 保真**：读写往返必须保持文件**原有行尾**。做法是「匹配前把文件与 `oldString` / `newString`
  统一归一为 `\n` 比较，写回前再按原文行尾还原」——模型给的 `oldString` 几乎总是 LF 形态，
  直接原文匹配会匹配不到，匹配成功后按 LF 写回则会悄悄改掉整个文件的每一行。
  两种**拒绝改动**（宁可不改也不写坏）：
  - 原文含**孤立 `\r`**（非 `\r\n`）→ 拒绝并说明原因；
  - **混合行尾**（同时含 CRLF 与 LF 行）→ **拒绝**并提示先统一行尾。原因是「归一成 LF 再按主导
    行尾还原」这套做法在混合行尾文件上会把所有 LF 行也改成 CRLF = **整个文件每一行的行尾都被
    改写**（`git diff` 全文变色、用户的 stash 全部冲突），与本节「其余部分逐字节不变」的承诺相反。
- **整文件读取（不得用行窗口）**：为做替换必须拿到完整内容，因此走**独立的整文件读入口**
  （端口上的 `readWholeText`，返回 `ReadWholeTextResult`：`text` / `bytes` / **`refused: boolean`**
  —— 它的语义是「要么给全文，要么明确拒绝」，**只有这两态**：
  `refused === true` 时 `text` 为空串，**不存在「读了但被截断」的中间态**），
  **不能用 `read_file` 的行窗口截断读取**——单文件上限是内核常量 **`MAX_EDIT_BYTES = 1_048_576`**
  （1 MiB），超过即 `isError` 并建议改用 `run_command` 或分块 `write_file`。
  **「截断后替换再写回」= 静默损坏文件**，是本工具最必须堵死的路径；
  整文件读入口另做**两道内容护栏**，任一命中即**抛错拒绝**（内核折成 `isError`；与上面「超上限」
  的 `refused: true` 是两条不同的拒绝通道，但都是「读不到就绝不写盘」），**不做猜测性解码**：
  **① 全量 NUL 扫描**——扫的是**整个缓冲区**（`containsNulByte`），**不是** `read_file` 那种
  「前 8 KiB 探测」口径（`hasNulByte`）；后段的 NUL 同样致命：一段可当 `oldString` 的字节序列
  就能让 `edit_file` 把二进制文件按 UTF-8 原文写回整篇。
  **② UTF-8 逐字节往返校验**——`Buffer.from(text, 'utf8').equals(buffer)`：按 UTF-8 解码再编码
  必须与原字节**完全一致**，否则一律拒绝读取（文案含「UTF-8」）。这条挡的是 `toString('utf8')`
  的**不可逆**特性：非法序列会被换成 U+FFFD（再编码成 `EF BF BD`），于是「读进来 - 换个词 - 写回」
  就把整个文件的非 ASCII 内容**静默替换成另一种字节**（GBK / GB18030 / UTF-16 的中文全部变成
  替换字符）。因此 **GBK / UTF-16 等非 UTF-8 文件一律拒绝改动**，理由是**不可逆写盘的保真前提**：
  `edit_file` **没有备份、没有撤销**，读进一个无法逐字节还原的文本再写回去，等于把「改两行」
  变成「整篇静默改坏」。① 与 ② 是**两条独立护栏**（U+0000 是合法字符、能原样往返，② 挡不住 NUL）。
- **写入与结果**：复用既有原子写（同目录临时文件 + `rename`，`overwrite` 语义）；
  写盘异常被折成 `isError`，不冒泡进工具循环。结果回带**解析后的绝对路径**与替换次数
  （如 `已修改：<绝对路径>（替换 <n> 处，共 <bytes> 字节）`），**v14 起另回带一行
  `已保存快照：<id>`**（没留底时如实写"未保存快照：…"，见 §11.8）。
- **可回滚性（v14 更新）**：`edit_file` 写入前会由 `writeText` 留一份内容快照（§11.8），
  用户可在「设置 → Agent → 电脑操控 → 文件备份」区组（v0.2.4 起迁入设置页，主界面右栏不再展示）
  把文件回滚到任意一份快照，**回滚本身也会先留一份快照**，
  所以回滚是可撤回的。原子写与「孤立 `\r` 拒绝」这两条**不是**回滚机制，
  它们保证的是"写盘过程不会写坏"，与"改动可撤销"是两件事。
  快照被关掉（`agent.snapshots.enabled = false`）或文件超过 `maxSnapshotBytes` 时不留底 ——
  此时才回到旧口径：改错了只能靠用户自己的版本控制 / 备份恢复。

### 11.8 写前快照与回滚（v14）

`write_file`（`overwrite` 与 `append` 都算）、`edit_file` 与显式覆盖的 Office 写入在
**真正落盘之前**，把磁盘上的
**原内容**存进 `<userData>/backups/<sessionId>/`；用户在「设置 → Agent → 电脑操控 → 文件备份」区组
（v0.2.4 起迁入设置页）把某个文件回到某一份快照。

- **目录布局（唯一形状口径）**：一条快照 = `<backups>/<sessionId>/` 下的**一个内容文件**，
  文件名就是快照 id：`<ISO 时间戳>-<8 位内容哈希>.snap`（例
  `2026-09-26T10-52-31-123Z-3f9a1c07.snap`，ISO 里的 `:` / `.` 换成 `-` 以满足 Windows 文件名合法）。
  索引是 `<backups>/<sessionId>/index.json`（`SnapshotRef[]`）。
  **刻意不用原文件名**：同一路径可能被改多次（撞名）、原名可能含非法字符；
  原名只存在索引的 `path` 字段里。id 里时间戳在前 ⇒ 同一文件下**字典序 = 时间序**。
- **触发点与顺序**：`file-port.writeText` / Office 端口里 `resolveWithin`（边界）→ **`capture`（留底）** →
  `mkdir` → 原子写 / 追加。顺序不能换 —— 换过来就是"改完才备份"，备份里已是新内容，回滚等于没回滚。
  主写失败时**不回滚快照**（保命优先：文件可能已被部分改写），并把快照 id 写进错误信息。
- **二进制**：Office 快照直接保存原始字节（`SnapshotCaptureInput.bytes`），不得经 UTF-8 往返；
  `origin` 为 `office_edit` / `office_export`。快照读回与回滚本来就使用 `Uint8Array`，
  因此可无损恢复 `.docx/.xlsx/.pptx/.pdf`。
- **跳过不静默**：目标不存在 → 记一条 `exists: false`（回滚它 = **删除**该文件）；
  是目录 / 符号链接 → 跳过；超过 `agent.snapshots.maxSnapshotBytes` → 跳过；
  `agent.snapshots.enabled = false` → 跳过。四种情况都会在**工具结果里**写明"未保存快照：…"，
  因为"以为有备份、其实没有"比"没有备份"更危险。符号链接的判定必须用 `lstat`
  （跟随链接会把链接目标的**内容**存成快照，回滚时又把内容写回链接路径 —— 静默把软链变成普通文件）。
- **保留策略（两层上限，都要有单测）**：
  ① 每个文件环形保留 `agent.snapshots.keepPerFile` 份（默认 20），按 `createdAt` 倒序淘汰最旧的；
  ② 每个会话目录的总预算 `agent.snapshots.totalBudgetBytes`（默认 200 MiB），超出时**从最旧开始删**。
  `agent.snapshots.*` 在 `SETTINGS_READONLY_PREFIXES` 里（与 `agent.permissionMode` 同款）：
  用户可在设置页调整，AI 的 `set_setting` 一律拒绝——关掉写前备份等于拆掉回滚保险。
- **回滚语义（`snapshots:restore`）**：先把**当前磁盘状态**存成一份 `origin: 'rollback'` 的快照，
  再把旧内容写回 —— 于是**回滚本身也可撤回**（点错了能回到回滚前的样子）。
  `exists: false` 的快照回滚 = 删除该文件。回滚路径同样过项目根边界校验。
- **索引与并发**：懒加载 + 300ms 防抖原子写 + `flush()`（退出前收尾）。
  `ensureLoaded` 用 **in-flight promise** 共享 —— 不要写成"先置 `loaded` 再 `await`"：
  那样第二个并发调用者会拿到**还没填的空索引**，随后一 append 就把磁盘上的历史整体覆盖掉
  （同仓库的 `todo-port.ts` 有过这个 bug，v15 已按同一口径修好，见 §4）。
  同一 `sessionId` 的索引改动走 per-session 串行链。
- **损坏恢复**：`index.json` 解析失败 → 备份成 `index.corrupt-<ts>.json`（最多 3 份）→ 按空索引继续，
  并清掉该会话目录里的孤儿 `.snap`；个别畸形条目只丢那一条。
- **永不抛错**：快照是兜底能力，它坏掉不该让"写文件"整体失败 —— 任何 fs 异常都降级为
  "没留底"并记 warning。
- **实现落点**：端口与 DTO 在 `packages/agent-core/src/snapshots/`（`createFileSnapshotPort`，注入式
  `FileSystemPort`，纯 Node 可单测）；写盘钩子在 `apps/desktop/src/main/tools/file-port.ts`
  （`writeText` 的 `options.snapshot`）；工具层在 `files.ts` / `edit.ts` 带 `ctx.sessionId` 透传；
  主进程装配在 `main/index.ts`（`<userData>/backups`，配置变了换端口实例但保持 `file-port` 手里的
  引用有效）；IPC 是 `snapshots:list` / `snapshots:restore` / `snapshots:prune`。

### 11.7 `run_command` 免确认模式列表（2026-09）

`run_command` 是逐次确认的工具，编码场景下每条命令弹一次卡片过于打扰；而全局的
`advanced.confirmSensitiveTools` 是「一刀切关掉全部确认」。本节补上中间档：用户在设置页维护一份
**命令模式白名单**，命中它的命令**不再弹确认卡片**，未命中的照旧逐次确认。

- **配置**：`agent.tools.terminal.allowPatterns: string[]`，**缺省空数组 = 行为与从前完全一致**
  （全部逐次确认）。
- **它只在「会弹卡」的档位上有意义**：`auto` 档下未命中的命令本来就不弹卡（那是免确认档），
  所以讨论"命中 vs 未命中"必须落在 `confirm` 档上。`AURORA_SMOKE` 的 9.5 节因此**显式把档位
  切到 `confirm`** 再跑正负两条对照（出厂默认是 `auto`，不切档负对照会整体失效），收尾还原成默认档。
- **匹配语义**：**glob 全串匹配、大小写不敏感**，`*` 匹配任意字符（含空）、`?` 匹配单个字符，
  与 §11.5 共用**同一个模式编译器**（命令串按纯文本模式匹配：`\` 是内容不是路径分隔符）。
  **全串锚定**意味着 `git *` 不会命中 `echo git`。
- **匹配按「语句边界」而非「字符」判定（P2-10 起步、2026-10-01 补齐）**：匹配发生在
  **纯文本层面**，`*` 编译成 `.*`，所以分隔符对它本来没有特殊含义。实际口径有两层：
  1. **先按分段符拆段，每一段都要命中某个模式才整体放行**。分段符 = `;`、换行、`&&`、
     `||`、`|`。于是 `git *` **不再**命中 `git status; <任意命令>`、`git status && <任意命令>`、
     `git log | more`；尾部空段（`git status;`）忽略，两侧都命中同一模式时（`git status && git log`）
     整体仍放行。
  2. **命令里出现「语句构造」时，整条命令一律不免确认（退回弹卡）**：`$(...)`、反引号、
     `@(...)`、`@{...}`、`%{...}`，以及调用运算符 `&`（`&&` 已作分段符剔除，其余任何 `&`
     都按调用运算符 / 重定向处理）。这些构造**不与分隔符对齐**（`git status $(del x)` 是
     一个段），只靠拆段堵不住，所以整体判不命中 —— **宁可多弹一张卡**。
  即便如此，模式列表本身**仍不构成安全边界**：`git *` 现在放行的是「每一段都以 `git` 起头
  的多条命令」，而不是「只允许 `git` 这一条」；想真正收窄就写**完整命令**（`git status`，
  不带通配）或明确到参数级（如 `git log --oneline *`）。这正是 §11.1 明确「不做黑名单、
  安全靠逐次确认」的原因。
- **命中后的行为**：跳过确认卡片，但**仍写审计日志**（含命令与被命中的模式，命令超长只记前
  200 字符）——否则「为什么这次没弹卡片」无从追溯。日志用 `info` 级（这不是异常）。
  判定在主进程 `createConfirmTool` 钩子内做，**每次调用即时读取配置**（改设置无需重启），
  内核零改动。**只对 `run_command` 生效**，其它确认级工具（`write_file` / `edit_file` /
  `open_path` / 剪贴板 / 生图 / `set_setting`）不受这份列表影响。
- **定位：是「减少打扰」，不是「安全加固」**。免确认 ≠ 更安全：命中模式的命令会**无人确认地执行**，
  能力与 §11.2 的全局放行是同一档（只是范围窄得多）。需要安全边界时保持列表为空。
- **非法模式一律拒绝保存与匹配**。规则是一条：**命令模式只允许字面字符 + `*` + `?`，
  出现任何其它元字符（含 `{}`）即视为非法**。具体拒绝：
  - 空串 / 纯空白；
  - 超长（上限 200 字符）；
  - **不含任何字面字符**的模式（`*` / `**` / `?*` 这类纯通配 = 放行全部命令）；
  - **含 `{` 或 `}`** ——必须单独整类拒绝：`{a,*}` 去掉通配符后还剩 `a`，能骗过「至少含一个字面
    字符」的检查，但它编译成 `(?:a|.*)` **等于放行全部命令**；`{a,*}` / `{*,x}` / `{x}*` 都因此
    判非法（理由：「命令模式不支持花括号交替」）。
    一句话：**只认字面字符、`*`、`?`**，任何别的元字符都不要出现在命令模式里。
  同一套规则在**两处**生效：设置页保存时由 Schema 校验拒绝（返回「配置校验失败：…」，
  不会静默存下一个「永不生效」或「放行全部」的值），匹配器侧对非法模式**直接跳过、绝不匹配**
  （用户手改 `config.json` 塞进一个 `*` 也不能变成全部免确认）——这是纵深防御，两处都要做。
- **该字段加入 `SETTINGS_READONLY_PREFIXES`**：AI 的 `set_setting` 一律**拒绝读写**它。
  理由：**否则 AI 可以给自己加一条 `git*` 直接摘掉自己的确认闸门，属于自我提权**。
  它**只能由用户在设置页修改**（设置页走 `settings:update`，不经过只读黑名单）。

## 12. AI 修改自身配置（`set_setting`，P6++）

P6++ 起 Agent 能读写**自己的配置**：内核新增内置工具 `set_setting`，定义在
`packages/agent-core/src/tools/settings.ts`（纯 Node，只认注入的端口，见 §2 分层），
真实读写落在主进程 `apps/desktop/src/main/tools/settings-port.ts`。
它与 §11 的电脑操控工具是**两条独立注册路径**：既不属于 `COMPUTER_TOOL_NAMES`，
也**不受 `agent.tools.enabled` 影响**（见 §12.6）。

### 12.1 工具签名与三个 action

| 工具 | 参数 | sensitivity | 实现文件 |
|---|---|---|---|
| `set_setting` | `{ action: 'get', path }` / `{ action: 'list', group? }` / `{ action: 'set', values: Array<{ path, value }> }` | confirm | `packages/agent-core/src/tools/settings.ts` + `apps/desktop/src/main/tools/settings-port.ts` |
| `set_appearance`（v32；v33 增至四字段） | `{ theme?, accent?, glass?, awarenessGlow? }`（四个都可选；全缺 = 只读当前外观） | safe | `packages/agent-core/src/tools/appearance.ts` + **同一个** `settings-port.ts` |

- **`set_appearance` 与 `set_setting` 的关系**：它不是第二条写入通道 —— 仍然复用 `SettingsToolPort`
  （`canWriteSettingPath` 判定 → `applyPatch` → Schema 二次校验 → 审计日志），只是给「换主题 / 换强调色 /
  开关毛玻璃 / 开关流光」这四件事一个**无路径**的语义化入口：参数是四个固定枚举 / 布尔字段，模型不需要记住
  `appearance.*` 的路径，也不可能借它写到别的配置上。
  因此它的 `sensitivity` 是 `safe`：四项都是**纯视觉、即时可撤销**、不碰文件 / 路径 / 凭据，
  `confirm` 权限档下不该为「把界面换成暗色」弹一张确认卡（`set_setting` 保持 `confirm`，
  因为它能改的是一整片可写面）。注册与 `set_setting` 同口径：**不受** `agent.tools.enabled` 门控
  （§12.6），也不随 `readonly` 档摘除 —— 可写面本身仍由覆盖表与黑名单约束。
- 四个字段的合法取值：`theme` = `system | light | dark`，`accent` = `aurora | teal | violet | rose | amber`，
  `glass` = 布尔，`awarenessGlow` = 布尔（v33：文件自感知的四周流光总开关，`false` = 完全不出流光）。
  枚举外 / 类型不符**在工具层就地失败**（不会写进去一半，也不会把非法值留给 Schema）。

- `get`：读一个路径的当前值（值经脱敏）。不可读的路径（凭据类）返回 `isError` 与「该路径不可读」，
  与 `set` 用的是**同一套可写性判定**——不可写即不可读。
- `list`：列出**可写**路径与当前值，可用 `group`（例如 `agent.tools`）收窄。
  单条 value 超过 200 字符截断；整体超过 4000 字符截断并提示改用 `group`。
- `set`：一次写入多条 `{ path, value }`。**先对每个 path 校验可写性，有一个不行就整体拒绝**，
  不存在「写一半」的中间态；全部通过后一次交给主进程写入。
- **不回显疑似密钥**：返回内容里的值统一先过 `redactValue`，路径命中
  `apiKey` / `Enc` / `env` / `secret` / `token` / `key` 一律替换成 `***`。
- `port.write` 抛出的异常被捕获后转成 `isError` 结果，**不允许异常冒泡进工具循环**——
  冒泡会中断整轮对话，那正是「AI 改设置把会话搞崩」的表现。

### 12.2 可写范围：显式可写覆盖表 + 黑名单 + Schema 兜底

判定在 `packages/shared/src/config/schema.ts` 的 `canWriteSettingPath` / `settingsReadonlyReason`，
v8 起共三道闸门（**覆盖表先行**）：

0. **显式可写覆盖表（v8 新增，`WRITABLE_PATH_OVERRIDES`）**：命中即视为可写，判定**先于**黑名单前缀。
   存在它的意义：`llm.providers.<id>.model / .modelParams.<modelId>.reasoningEffort` 落在
   `llm.providers` 黑名单前缀之内，但「换模型 / 调思考等级」不碰凭据，必须显式放行
   （baseUrl / apiKeyEnc / modelList 等其余字段仍被前缀拒绝）；
   `tts.*` / `stt.*` / `imagegen.*` / `agent.tools.*`（凭据与免确认模式列表除外）这类本就因
   「不在黑名单而可写」的路径
   也逐条登记成**可写面清单**（供 `set_setting` 的工具描述与 §17 的 settingsHint 使用），
   并防未来误加前缀时静默收窄。模式里的 `*` 段匹配恰好一个动态键段（如 provider id）。
   注意 `advanced.confirmSensitiveTools` **不在**表内：确认总闸门必须只读，防自我提权；
   `agent.tools.terminal.allowPatterns` 同样**不在**表内（覆盖表判定先于黑名单，加进去就等于放行），
   理由见 §11.7（自我提权）；
   `modes.work.workspaceDir` 也已**移出**本表并进黑名单 —— 它是权限边界根回落链的一级（§5.1 / §11.2），
   只删本表登记不够：那样会落回「Schema 登记过即默认可写」，必须同时进 `SETTINGS_READONLY_PREFIXES`。

1. **黑名单前缀**：判定分两步 —— 先查用户配置项 `advanced.readonlyPrefixes`（默认值即导出的
   `SETTINGS_READONLY_PREFIXES`，见 docs/08 §1，**具体条目以该常量为准**；v8 起新增
   `stt.providers` / `imagegen.providers` 两组凭据前缀；v13 起新增 `projects` 与
   `agent.permissionMode` 两条自我提权路径；v15 配套的安全收紧再新增
   `agent.loop` 与 `agent.snapshots`（循环预算与写前快照）与 `advanced.readonlyPrefixes`
   （黑名单配置自身，防 AI 自我收紧），
   再**无条件**走 `canWriteSettingPath()`，后者内部用的是**硬编码**常量 `SETTINGS_READONLY_PREFIXES`
   ——它**从不读取用户配置**。也就是说 `advanced.readonlyPrefixes` 只能在默认黑名单**之上**追加限制，
   **不能放宽**：默认项始终生效，把 `general.hotkey` 从配置里删掉或清空整个数组，
   `general.hotkey` 这条路径**仍然被拒**（清空 = 回到默认项，而不是放开）。
   默认项覆盖：凭据与密文（`llm.providers` / `mcp.servers` / `tts.providers` / `stt.providers` /
   `imagegen.providers`）、配置版本（`version`）、
   窗口几何（`general.windowState`）、网络代理（`advanced.proxy`）、引导与首启标记
   （`general.onboarded` / `general.firstRun`）、开机自启（`general.launchAtLogin`）、
   全局快捷键（`general.hotkey`）、敏感工具确认总闸门（`advanced.confirmSensitiveTools`）、
   命令免确认模式列表（`agent.tools.terminal.allowPatterns`）、
   项目分组（`projects`，v13）、三档权限（`agent.permissionMode`，v13）、
   Work 模式工作目录（`modes.work.workspaceDir`，权限边界根的一级 —— AI 改写它等于把免确认范围
   扩到任意目录，与 `projects` 同构的自我提权路径）、
   循环预算（`agent.loop`）、写前快照（`agent.snapshots`）与内置浏览器能力（`agent.browser`，v35）。
   按**路径段**前缀匹配（`llm.providers` 命中 `llm.providers.deepseek.apiKeyEnc`，
   但**不**命中 `llm.providerSettings` 这类仅开头相同的字段名）。
   被挡住的理由是分层的：凭据与密文只经 safeStorage / `setSecret` 落库；
   Schema 版本与窗口几何改坏会产生难以复现的迁移 / 几何怪状；代理写错会让**所有出网立刻失效**，
   AI 连不上模型就再没有改回来的机会；引导 / 首启标记、开机自启与全局快捷键会改变启动路径或抢占系统热键；
   `advanced.confirmSensitiveTools` 被关掉 = AI 摘掉敏感工具（含 `run_command` / `write_file` /
   `set_setting` 自身）的确认闸门，属于**自我提权**，因此只能由用户在设置页手动关
   （设置页走 `settings:update`，不经过这条黑名单）；
   `agent.tools.terminal.allowPatterns` 被 AI 加一条宽模式（例如 `git*`）= 同样的自我提权，
   因此它也只能由用户在设置页维护（§11.7）；
   `projects` 同时决定「注入给模型的 AGENTS.md」与「权限层认定的项目根」，
   让 AI 自己切项目 = 同时改自己的指令面与权限面（§5.1）；
   `agent.permissionMode` 是权限档位本身，改它 = 给自己放宽或收紧确认闸门。
   `agent.loop.*` 与 `agent.snapshots.*` 是循环旋钮与写前快照：AI 放大同轮并发度
   （v34 起 `agent.loop` 只剩这一项）等于绕过「该停下来问用户」的闸门，关掉快照等于拆掉回滚保险。
   这几条同样**只登记在黑名单里、不进 `WRITABLE_PATH_OVERRIDES`** —— 覆盖表判定**先于**黑名单，
   登记进去就等于放行（与 `advanced.confirmSensitiveTools` / `allowPatterns` 同款陷阱）。
2. **Schema 兜底：不认识的路径一律拒绝**。路径必须能被 Schema 识别
   （`schema.ts` 里 `lookupSpec()` 登记过的字段，或 `isDynamicPath()` 认的通配路径），
   否则直接拒——防的是模型拼错字段名后「悄悄写进配置」，留下一个没人察觉的死字段。
   ⚠️ 这里**不能**用 `fieldAccepts`：它对**未登记**的路径默认放行（它的语义是「门控放行」，不是「路径存在性」），
   拿它当白名单等于没有兜底。

黑名单为空**不等于全部可写**：默认项与第 2 条兜底都永远生效。`advanced.readonlyPrefixes` 可由用户修改
（docs/08 §1），但它的作用**只是追加**：加进去的前缀会立刻生效，而默认项删不掉、清空数组
也只是**回到默认项**，不是放开。所以「改它 = 收紧 AI 的可写范围」，反之不成立。
AI **改不动它**：`set` 的 `value` 只接受 `string | number | boolean`，而该字段是数组
——写数组会被 Schema 判定为非法并被整体拒绝。

### 12.3 确认链路（复用 §5 / §9.1）

`set_setting` 标记 `sensitivity = 'confirm'`，**每一次调用**都走 §5 的 `confirmTool` 钩子
（主进程侧由 §9.1 的 `ProactiveScheduler` 推确认卡片）。超时（默认 60s）、勿扰时段、
卡片推送失败一律按拒绝处理，拒绝后以「用户拒绝执行」文本回填模型、工具卡片置 `error`、循环继续。
放行同样按 §11.2 的四态 decision 带出处：只有用户**当次**在卡片上批准（`true` / 首次 `'always'`）
才置 `approvedByUser`；`advanced.confirmSensitiveTools = false` 时的**直接放行**属于
`'machine'` 机器放行（照常执行、不置 `approvedByUser`、项目根 realpath 兜底保留），
内核仍按 `sensitivity` 写日志留痕 —— 语义与 §11.2 一致：那是「减少打扰」，不是安全加固。

### 12.4 唯一落地点：`applyPatch` + 审计日志

- 主进程端口 `createSettingsPort()` 的 `write()` 把多个 path 按**顶层分组**
  （`general` / `llm` / `modes` / `skills` / `mcp` / `advanced` / `agent`）聚合成一个 `SettingsPatch`，
  同一分组内按**深合并**逐层写进该分组对象（`settings:update` 只有顶层浅合并语义），
  然后调用 `apps/desktop/src/main/ipc.ts` 的 `applyPatch` —— 它是**配置写入的唯一落地点**，
  负责局部合并语义、凭据抽取（`apiKey` / `env` → `setSecret`）、被删条目的凭据清理
  与 `settings:changed` 广播。合并规则本身是**纯逻辑**（`main/settings-patch.ts`，有单测），
  两条容易踩的语义：
  - **渲染层永远看不到密文**（`apiKeyEnc` 是空串、`envEnc` 是空对象，docs/08 §1.1），
    因此回传里的「空」只能理解为**本次不改凭据**；MCP 的 `envEnc` 是**逐键**合并的
    （某键值为空串 → 保留该键已有密文）；
  - **`mcp.servers` 是整数组权威**：不在数组里 = 删除，被删服务器的每个环境变量都会
    连同 `SettingsStore` 内存里的明文缓存一起清掉；
  - **`llm.providers` 是 record，缺项 ≠ 删除**：回传一份缺少某 provider 的 `providers`
    不会删掉它；删除必须显式声明 `llm.removedProviders`，合并完成后主进程同样会清掉
    被删 provider 的密文与内存明文缓存（`llm.active` 指向它时由 `sanitize` 重置为空串）。
  工具侧**不得**绕过它自己写盘，否则会同时丢掉「凭据保留」与「广播」这两件事。
- `applyPatch` 失败 → 返回 `{ ok: false, message: '配置校验失败：…' }` 且**不做回滚**：
  此时 `SettingsStore` 的内存态根本没变，回滚反而会写脏。成功后会再做一次
  `SettingsSchema.safeParse` 二次校验，万一不合法才用 `mutate` 把写入前的快照整体写回。
- **审计日志**：每次成功写入记一条
  `logger.info('AI 修改配置', { applied, before, after })` —— `applied` 是实际生效的路径列表，
  `before` / `after` 只取这些路径的值且**已经过脱敏**；**绝不把整份配置写进日志**。

### 12.5 启动自愈（provider 回退）

AI 能改 `llm.*`，用户也会手改 `config.json`，因此「配置被写坏 → `create()` 拿不到 provider →
AI 彻底失能、连改回来的机会都没有」是一条必须堵死的路径。做法：
`AgentProviderFactory.create({ allowFallback: true })` 在 `llm.active` 为空或指向不存在的 provider、
且 `llm.providers` 里存在至少一个「有 `baseUrl` + `model` + 可用 Key」的条目时，
临时用该条目构造 provider，并 `logger.warn('默认模型配置不可用，已回退到可用条目', { active, fallback })`。

**回退只影响本次请求的构造，不写配置**：`llm.active` 保持原样，设置页看到的仍是真实配置，
要真正修好仍然由用户（或 AI 显式 `set_setting`）决定。装配层在正常
`create()` **返回 `undefined` 或抛错**时都会降级调用 `create({ allowFallback: true })`
（`try/catch` 只是额外兜网：真正的判定依据是「有没有拿到 provider」）。

### 12.6 已知边界

- **`agent.tools.enabled = false` 会摘掉全部电脑操控工具**（§11.1），但 `set_setting` **仍然注册**：
  AI 仍可（在用户确认后）改 `agent.tools.*`，包括把总开关打回来。在重新打开之前，
  `run_command` / `read_file` / `write_file` / `edit_file` / `list_dir` / `open_path` / `grep` / `glob`
  在它的工具清单里不存在
  —— 它只剩下「改配置」这一种动手方式。这是**有意的边界**：总开关的作用是「让模型看不见动手工具」，
  不是「让模型彻底失能」。
  - 写入语义：`set_setting` 写 `agent.tools.enabled` 这类三层路径时，**以当前分组值为基底深合并**，
    只覆盖被点名的字段，**不会把同分组的其它字段抹掉**（`terminal` / `files` / `search` / `open`
    的现有值原样保留）。
  - `agent.tools.terminal.allowPatterns` 是**只读**路径（§11.7）：AI 读写它一律被拒，
    因此 AI 无法给自己加一条免确认模式来摘掉自己的确认闸门。
- **动态路径不开口子**：`llm.providers.*` 与 `mcp.servers.*` 整棵子树都在黑名单里，
  端口聚合逻辑遇到它们直接返回失败；工具也因此**没有**删除 provider / MCP 服务器的能力。
- **单次 `set` 是全有或全无**：跨分组的多条改动聚合成**一个** patch 一次性交给 `applyPatch`，
  不存在「写一半」的中间态；但两次 `set` 调用之间当然不是事务。

## 13. 语音输出（TTS，P6+ 语音轮）

P6+ 语音轮 起助手回复可以「读出来」：把助手消息的纯文本交给**用户自己配置**的 TTS 服务合成音频，
由渲染层播放。本节只约定**出网协议与边界**；字段与设置页见 docs/08 §1 / §6，
交互窗的按钮与状态见 07 §2.3，联网范围见 11 §4。
它与 §3 的 LLM 提供者是**同构但完全独立**的两套 provider：`tts.providers.<id>` **不复用**
`llm.providers.<id>`（可以是同一家厂商、同一个 Key，也可以是另一家），
`tts.active` 指向默认 TTS provider，空串 = 未配置。

### 13.1 配置面

| 字段 | 语义 |
|---|---|
| `tts.enabled` | 语音功能总开关；`false` 时朗读入口整体消失（不发请求） |
| `tts.active` | 默认 TTS provider id；**空串 = 未配置**（此时不合成，交互窗的朗读按钮也不出现） |
| `tts.autoRead` | 回复结束后自动朗读最后一条助手消息（默认 `false`） |
| `tts.maxChars` | 单次朗读的文本上限，默认 2000、Schema 限 50–4096，超出截断（见 §13.4） |
| `tts.providers.<id>.{type,baseUrl,apiKeyEnc,model,voice,speed,format,instructions,language}` | provider 条目；`type` 为 `openai-compat`（§13.2）、`dashscope`（§13.6）或 `dashscope-audio`（§13.7） |

- `type` 是枚举：未识别的类型视为**不可用**，不猜测、不回落（不把它当 `openai-compat` 试一次）；
  新增 `dashscope` / `dashscope-audio` 都是纯增量枚举，旧配置天然合法。
- `format` 取 `mp3 | opus | aac | flac | wav | pcm`（`TTS_FORMATS`），`speed` 限 0.25–4；
  `voice` 是厂商自己的音色 id（如 `alloy`、`FunAudioLLM/CosyVoice2-0.5B:alex`），Aurora 不维护音色字典。
- `instructions`（**v43 新增**）：语气指令，自然语言描述语气 / 情感 / 说话方式
  （如「用温柔平缓的语气朗读，语速稍慢」），Schema 限 ≤1000 字符、默认空串。
  **空 = 不发送**（旧配置请求体逐字不变）；非空时按协议下发：`openai-compat` 走顶层
  `instructions`、`dashscope` 走 `input.instructions`、`dashscope-audio` 走 `input.instruction`
  （单数）。**效果取决于模型是否支持指令控制**：OpenAI 的 `gpt-4o-mini-tts`、百炼的
  `qwen3-tts-instruct-flash`、千问AI平台的 Qwen-Audio-TTS 系列支持；`tts-1` 与千问AI平台的
  `qwen3-tts-flash` 不支持（前者会报参数错误，后者忽略）——设置页 hint 如实提示，Aurora 不猜。
- `language`（**v43 新增**）：合成语言，统一短码 `auto | zh | en | ja | ko | fr | de | es | it | pt | ru`，
  默认 `auto`（= 不发送，服务端自动判定）。指定语种可显著降低「中文读出外语腔」的误判
  （DashScope 官方文档明示 Auto「无法保证完全精准」）。下发位置随 `type` 变：
  `dashscope` 走 `input.language_type`（短码映射成 `Chinese / English / …` 全称），
  `dashscope-audio` 走 `input.language_hints: [短码]`，`openai-compat` **没有语言参数，永不发送**。
  `auto` 时三种协议都不携带该字段。
- `v42 → v43` 迁移为每个已有 `tts.providers.<id>` 补 `instructions: ''` / `language: 'auto'`
  （只补缺失 / 非法值，不改正值）；两个字段在 Schema 里都带 `.default`，手改配置漏填由 parse 补齐。
  补出来的默认值 = v43 之前的行为，升级本身不改变任何请求体。
- `tts.providers` 与 `llm.providers` 一样是**动态 record**：缺项 ≠ 删除（见 §12.4 的合并语义）。

### 13.2 请求协议（OpenAI 兼容 `/audio/speech`）

```http
POST <baseUrl>/audio/speech
Authorization: Bearer <apiKey>
Content-Type: application/json

{ "model": "<model>", "input": "<被朗读的文本>", "voice": "<voice>", "speed": 1, "response_format": "<format>", "instructions": "<语气指令，仅非空时携带>" }
```

- `instructions` **条件携带**：仅当 provider 的 `instructions` 非空时才出现在请求体里
  （v43，§13.1）。OpenAI 的 `gpt-4o-mini-tts` 支持该参数；`tts-1` / `tts-1-hd` 不支持，
  对它们填写语气指令会被服务端拒绝——错误按 §13.5 降级提示，不做静默剥离。
  该协议**没有语言参数**，`language` 配置对它不生效（设置页 hint 如实说明）。

- 端点由**用户填的地址 + 固定路径**拼出（与 §3 的 chat 端点同一个套路），拼接前在主进程
  `speechEndpoint()` 里按下面的规则规整 `baseUrl`（实测 404 大多来自「漏写 /v1」或
  「误把完整端点当 baseUrl 粘贴」，规则是根治这两类填法）：
  1. 去尾部斜杠，避免出现 `//audio/speech`；
  2. 剥掉误填的已知端点尾巴：`/chat/completions`、`/completions`、`/models`、
     `/audio/transcriptions`（`/audio/speech` 保留「已以它结尾不重复拼」的现有行为）；
  3. 用 `new URL()` 解析：`pathname` 为空或 `/`（用户只填了域名根，如 `https://api.siliconflow.cn`）
     自动补 `/v1`；带路径（`/api/v1`、`/compatible-mode/v1` 等）尊重不动；
     URL 非法则按原样拼接，把错误交给服务端报出来（不在这里抛）。
- 模型列表：`GET <baseUrl>/models`（同一套规整：剥尾巴后拼 `/models`，已以 `/models` 结尾不重复拼），
  `Authorization: Bearer` 同款；响应按 OpenAI 格式解析 `data[].id`（防御性解析，畸形响应折成
  失败 + 中文提示，不抛）。设置页「获取模型列表」按钮走 `tts:listModels` 通道（见 docs/08 §6）。
- **404 文案带实际请求的 endpoint**：`describeHttpFailure` 在 404 时回传实际请求的完整 URL
  （如「接口不存在：实际请求了 https://…/v1/audio/speech…」），用户无需开日志即可自查
  baseURL 是否漏了 /v1、网关是否不支持该端点。
- 成功响应体是**音频二进制**（不是 JSON），直接交给渲染层播放；只有**错误**响应才按 JSON 解析原因。
- 出网必须走主进程的 `netFetch`（见 AGENTS.md「网络出网统一走 `main/net.ts` 的 `netFetch`」），
  这样 `advanced.proxy` 对它同样生效；`agent-core` 侧只接受注入的 `fetchImpl`，
  **不得 import electron**（§2 分层）。
- 主进程侧只有**超时取消**：合成请求用 `AbortController` 兜住默认 30s（试听 15s）超时，
  超时按失败降级处理（见 §13.5）。渲染层的「停止」**不取消已发出的请求** ——
  它只停掉播放并**丢弃过期回包**（合成结果回来时若已经换代，直接丢掉不播），
  不为一次朗读引入端到端取消通道。

### 13.3 凭据来源

- `tts.providers.<id>.apiKeyEnc` 存的是 Electron `safeStorage` **密文**（形如 `v10:…`），
  与 `llm.providers` / `mcp.servers` 同一套；明文路径约定为 `tts.providers.<id>.apiKey`，
  **明文只走 `settings:setSecrets`**（渲染层提交 → 主进程加密落盘）。
- **渲染层不持有明文**：`settings:get` / `settings:changed` 只回传 `apiKeySet` 标记，
  `apiKeyEnc` 在渲染层始终是空串（同 docs/08 §1.1，因此回传里的「空」= 本次不改凭据）；
  解密只发生在主进程即将发起请求的那一刻。
- `tts.providers` 在 `SETTINGS_READONLY_PREFIXES` 里：AI 的 `set_setting` **一律拒绝**读写它（§12.2），
  provider 的增删改只能由用户在设置页完成。
- 日志与「导出脱敏配置」里的该凭据一律 `***`（11 §5）。

### 13.4 文本清洗与 `maxChars` 截断语义

- 朗读文本取自**助手消息的 `content`**（助手回复的原始正文）。送合成前先经
  `cleanTtsText()`（`packages/shared/src/tts-text.ts`，纯函数、**幂等**）清洗（v43 起）：
  围栏代码块整段删除、行内代码保留内容去掉反引号、图片 `![alt](url)` 整删、
  链接 `[text](url)` 只留 text、裸 http(s) URL 删除、标题 / 强调 / 删除线 / 引用 /
  列表符号 / 表格竖线与分隔行 / HTML 标记剥离、空白折叠。
  代码与链接不再被念出来，也减少混排英文触发服务端语种误判的机会。
  `[excited]` 这类情感标签不是链接语法，**原样保留**（Qwen-Audio-TTS 支持文本内标签）。
- 清洗发生在**两处且互为冗余**：渲染层分块前（`splitTtsText` 内部）与主进程
  `synthesize` / `test` 入口（Center 中转的全量文本路径同样被清洗）。幂等保证两次清洗 = 一次。
- 长度按**字符数**计算；**清洗后**的文本超出 `tts.maxChars` 时从**尾部截断**，超出部分不下发，
  结果里用 `truncated: true` 回报（渲染层据此可提示「已截断」；**不改写**被朗读的文本、
  也不往文本里补任何提示串）。分块朗读时总量上限在渲染层**分块前**执行（§13.8），
  主进程对每个请求仍保留同款截断作兜底。
- 截断发生在**发送前**：超长回复不会整段出网，`maxChars` 同时是一条隐私边界（见 11 §4）。

### 13.5 失败降级与「不做 STT」的边界

- **合成失败只提示，不影响对话**：网络错误 / 4xx / 5xx / 超时 / 音频无法播放，一律降级为
  在那条消息旁显示失败状态 + 一句简短原因，**不抛进工具循环、不写会话历史、不弹系统级错误、不自动重试**；
  流式回复与后续对话完全不受影响，重试由用户再点一次按钮。
- **无可用 provider 就不发请求**：`tts.enabled = false`、`tts.active` 为空、或指向不存在的条目时，
  朗读按钮不渲染（07 §2.3），`tts.autoRead` 也一并静默跳过——不能退化成「每个 provider 都试一遍」。
- **语音输入（STT）自 v0.0.1 起落地**，与 TTS 同构但独立（`stt.*` 配置组，见 §15）；
  本节标题里的「不做 STT」仅对 P6+ 语音轮 有效。

### 13.6 DashScope 原生协议（type: dashscope）

`type: 'dashscope'` 的 provider 走 DashScope 原生**非实时**合成协议：百炼官方网关
（`https://dashscope.aliyuncs.com/api/v1`）与「千问AI平台」等 DashScope 式网关
（`https://maas.qianwenaiapi.com/api/v1`）实测**不提供** OpenAI 兼容的 `/audio/speech`，
必须走多模态生成端点。设置页编辑卡用「接口类型」下拉切换（`tts.providers.<id>.type`）。

- **端点**：`POST <base>/api/v1/services/aigc/multimodal-generation/generation`，`base` 是
  DashScope 原生根地址。主进程 `dashscopeEndpoint()` 与 stt.ts 的 `dashscopeAsrEndpoint()`
  是**同一套容错**（2026-11 起拼完整路径，含 `/api/v1` 前缀）——已以生成端点结尾时原样用：
  1. 尾上粘着 `/compatible-mode/v1` / `/compatible-mode` / `/api/v1` / `/api`（从 LLM /
     生图那几栏照抄的习惯粘法，长短两截都见过）→ **整段换成完整原生路径**（原生路由只挂在
     服务根的 `/api/v1` 下，`…/compatible-mode/services/...` 一律 404，
     这是 2026-10-31 实测 404 的直接根因）；
  2. 其余（裸域名、带其它路径）→ 直接拼完整路径：裸域名自然得到 `<根>/api/v1/...`，
     Center 网关 base（`…/api/model-gateway/tts`）得到 `…/tts/api/v1/services/...`，
     与 Center `routeKind` 接受的 rest 形状一致（dashscope 型 Center TTS 因此可用）；
  3. URL 非法按原样拼接，错误交给服务端报（不在这里抛）。
  `modelsEndpoint()` 的 `normalizeDashscopeBaseUrl()` 同步容忍 `/compatible-mode/v1` 与
  `/compatible-mode` 尾巴（换成 `/api/v1` 再拼 `/models`）。
- **请求头**：`Authorization: Bearer <apiKey>`、`Content-Type: application/json`，与 §13.2 同款。
- **请求体**：
  ```json
  { "model": "<model>", "input": { "text": "<被朗读的文本>", "voice": "<voice>", "language_type": "Chinese", "instructions": "<语气指令>" }, "audio": { "format": "wav | mp3 | opus" } }
  ```
  `audio.format` **条件携带**：仅当用户配置的 `format` 是 `wav` / `mp3` / `opus` 三者之一时才发
  （该协议只认这三种输出格式；`aac` / `flac` / `pcm` 不发 `audio` 字段，按服务端默认下发）。
  **没有 `speed` 参数，永不发送** —— 该协议不提供语速控制，OpenAI 兼容体的 `speed` 在这里
  没有对应字段，发了只会被忽略或报错。
  `input.language_type`（v43）**条件携带**：`language` 非 `auto` 时按 §13.1 的映射表发全称
  （`zh → Chinese` 等）；`auto` 不发（= 服务端 Auto，v43 之前的行为）。
  `input.instructions`（v43）**条件携带**：仅语气指令非空时发。百炼的 `qwen3-tts-instruct-flash`
  支持指令控制；千问AI平台实测 `qwen3-tts-flash` **不支持**（平台文档明示指令控制已迁移至
  CosyVoice / Qwen-Audio-TTS 系列）——要在该网关上用语气指令，换 §13.7 的 `dashscope-audio` 类型。
- **响应与二次下载**：2xx 响应体是 JSON，音频在 `output.audio.url`（**24h 有效**的签名地址，
  另有 `output.audio.expires_at` 与 `output.finish_reason`），**必须再发一次 GET 下载**
  才能拿到音频字节。二次下载：
  - **不带 `Authorization` 头**（OSS 签名 URL 带鉴权头可能被拒）；
  - 有**独立的一份超时预算**（与合成请求同款 `AbortController`，各算各的，不共享计时器）；
  - 非 2xx 折成「音频下载失败（HTTP xxx）：<host>」——**只带 host 不带完整 URL**，
    签名参数不进日志与错误文案（`output.audio.url` 本身含签名，同样不落日志）。
- **mimeType 推导顺序**：下载响应的 `content-type`（`audio/*` 才采用，丢弃 charset 等参数）
  → URL 扩展名 → `provider.format` 对应的 MIME（与 openai-compat 共用同一张 MIME 表）。
  这条顺序是**必须的**而不是锦上添花：qianwenai 网关实测会**忽略 `audio.format`**（要求 mp3
  也回 `audio/x-wav`），mimeType 若照抄配置值就会以错误的 MIME 交给渲染层播放。
- **模型列表**：与 openai-compat 共用 `tts:listModels` 通道；dashscope 用
  `GET <base>/models`（同一套根地址规整，裸域名补 `/api/v1`、`/compatible-mode/v1` 与
  `/api` 结尾都换成 `/api/v1`）。
  qianwenai 实测该端点是**分页**的（2026-11 实测 `output.total` 共 371 个模型、TTS 系列
  排在后段），因此 dashscope 按 `?page_no=<n>&page_size=100` 翻页拉全（页数封顶 6，防失控；
  `output.total` 拿满 / 空页即提前停）。解析按顺序认三种形状（防御式，畸形不抛）：
  OpenAI `data[].id` → DashScope 原生 `output.models[]`（条目形如 `{model, name, ...}`，
  `model` 是规范 id、`name` 是展示名）→ 顶层 `models` 数组回落；对象元素依次认
  `model` / `id` / `name` 字段，字符串元素原样收。
- **404 文案按类型区分**：`describeHttpFailure` 的 404 提示按 `provider.type` 取词 ——
  dashscope 为「请检查 baseURL 主机名；模型已下架（Model not exist）时换用 qwen3-tts-flash」，
  openai-compat 维持 §13.2 的原文案；其余状态码文案两类型共用，404 同样带实际请求的 endpoint。
  另外 DashScope 式网关对「模型不在这个端点族」回 **400 + `url error`**（不是 404），
  dashscope 的 4xx 文案识别到 `url error` 时会提示换 `qwen3-tts-flash` 或查 baseURL（见下条实测）。
- **模型级失效自动回退**（2026-11）：dashscope 合成遇**模型级失效**——404 + `Model not exist`
  （模型已下架）或 400 + `url error`（模型不在 HTTP 端点族）——且配置模型不是备用模型时，
  自动改用 `qwen3-tts-flash` **重试一次**（只换模型，音色等其它配置不动）：
  重试成功 → 正常返回音频，并 `settings.mutate()` 把该 provider 的 `model` 字段写回备用模型
  （设置页同步可见；草稿 / 不存在的 providerId 写回自然 no-op）；重试也失败 → 折成一条
  同时带「原模型为何不可用」与「备用模型失败原因」的中文错误。鉴权 / 限流 / 网络类失败
  **不触发**回退（重试也不会好）。openai-compat 不做模型回退（各网关模型空间不同，
  静默换模型没有依据）。
- **qianwenai 实测的模型适用面**（2026-11 复测，供排障参考）：走本 HTTP 协议的**只剩
  `qwen3-tts-flash`**（网关与官方 `dashscope.aliyuncs.com` 都实测 200）；旧 `qwen-tts` /
  `qwen-tts-latest` / `qwen3-tts-plus` 已下架（网关模型目录从 518 缩到 371，
  请求回 `Model not exist`）；**`qwen-audio-3.x-tts-*` 与 CosyVoice / Sambert 系列仍只走
  WebSocket 实时**，HTTP 一律 400 `url error`。`qwen3-tts-flash` 只认内置音色
  （Cherry / Serena / Ethan 等，实测 Cherry 可用）；声音复刻 id（如 `longanlufeng` /
  `loongstella`）不被接受——复刻音色要在朗读里可用，得等平台侧的非实时复刻模型或
  Aurora 支持 WebSocket 协议。
- **边界**：CosyVoice 异步任务 API（POST 建任务 + 轮询取结果）与 WebSocket 实时合成
  **不在支持范围** —— 本协议只覆盖「一次 POST 拿 URL + 一次 GET 拿音频」的非实时路径；
  `output.audio.url` 的 24h 有效期对朗读场景（拿到即播）绰绰有余。
  （v43 起主进程有一份**内存 LRU 合成缓存**，见 §13.8；不落盘、不缓存 URL 本身。）

### 13.7 Qwen-Audio-TTS HTTP 协议（type: dashscope-audio，v43）

千问AI平台（`maas.qianwenaiapi.com`）的 Qwen-Audio-TTS 系列
（`qwen-audio-3.1-tts-flash / plus`、`qwen-audio-3.0-tts-flash / plus`）走**另一个**非实时
HTTP 端点，且是该平台上**支持语气指令（`instruction`）与复刻音色**的系列
（`qwen3-tts-flash` 两者都不支持）。设置页「接口类型」下拉第三项，协议形状与 §13.6
同为「POST 拿 URL + GET 拿音频」，主进程复用同一条下载 / MIME 推导尾段。

- **端点**：`POST <base>/api/v1/services/audio/tts/SpeechSynthesizer`。
  `dashscopeAudioEndpoint()` 与 `dashscopeEndpoint()` 同一套容错：已以该端点结尾原样用；
  尾上粘着 `/compatible-mode/v1` / `/compatible-mode` / `/api/v1` / `/api` 整段换成完整路径；
  **粘着 §13.6 的 multimodal-generation 尾巴也整段替换**（覆盖「只改类型不改地址」）；
  其余直接拼完整路径（Center 网关 base 得到 `…/api/model-gateway/tts/api/v1/services/audio/tts/SpeechSynthesizer`，
  Center `routeKind` 自 v0.3.x 起接受该 rest）。
- **请求体**：
  ```json
  { "model": "<model>", "input": { "text": "<被朗读的文本>", "voice": "<voice>", "format": "mp3", "rate": 1.0, "instruction": "<语气指令>", "language_hints": ["zh"] } }
  ```
  与 §13.6 的差异：格式在 `input.format`（**mp3 / wav / opus / pcm** 四者条件携带，
  aac / flac 不发、按服务端默认 mp3）；语速走 `input.rate`（**协议限 0.5–2.0**，
  主进程夹取后仅在 ≠1 时携带）；语气指令字段名是 **`instruction`（单数）**，仅非空携带；
  语言走 `input.language_hints: [短码]`（数组但服务端只处理第一个元素），`auto` 不发。
  系统音色 / 复刻音色 / 设计音色都接受（复刻音色如 `loongstella`）。
- **响应与二次下载**：与 §13.6 完全同形（`output.audio.url` 24h 签名地址 → 无鉴权 GET →
  `pickAudioMime` 三级推导），签名参数同样不进日志与错误文案。
- **模型级失效自动回退**：判定与写回同 §13.6，备用模型按类型取
  `FALLBACK_BY_TYPE['dashscope-audio'] = 'qwen-audio-3.1-tts-flash'`
  （`dashscope` 仍是 `qwen3-tts-flash`；openai-compat 不回退）。
- **模型列表**：与 dashscope 共用原生 `/models` 端点规整与翻页（§13.6）。
- **边界**：SSE 流式（`X-DashScope-SSE: enable`）、SSML / LaTeX / hot_fix / 字级时间戳
  本轮不接入；Center 网关需重新部署后才路由新端点（桌面直连网关不受影响）。

### 13.8 分块管线与合成缓存（v43）

**分块边播边取**（渲染层 `useTts` 与 Center Web 朗读共用
`packages/shared/src/browser/ttsPipeline.ts` 的纯管线）：

- `splitTtsText(text, { maxChars })`：清洗（§13.4）→ **总量截断到 maxChars** →
  按句界（`。！？!?；;…` 与换行）贪心分块，**首块 ≤120 字、后续每块 ≤300 字**，
  超长单句硬切。300 字远低于 qwen-tts 系单请求 512 Token / 600 字符的上限。
- 管线顺序：合成块 0 → 立即开播，**播放期间预取块 1**；块 i 播完接已预取的 i+1。
  同一时刻**最多 1 个在途合成**（防限流）；合成远快于播放时后续块零等待。
- 失败语义：块 0 合成失败 → 立即报错停止（同 §13.5）；块 i>0 失败 → **当前块播完**再报错停止
  （不打断正在播放的声音）。停止 / 换读沿用 `useTts` 的自增令牌：在途回包作废、管线逐步检查取消。
- 状态口径不变：`loading`（合成中）在**首块开播**时转 `speaking`（播放中）；
  朗读按钮 / 流光提醒 / 设置页试听共用这一份实现。试听样例句只有一块，行为与旧版一致。
- Center Web 朗读按块发**多条** `tts.synthesize` 中转命令（每块一条，协议形状不变，
  hub / connector 零改动；60s 回执超时按块计更宽裕）。
- **主进程 LRU 缓存**（仅 `synthesize` 成功结果）：key = 解析后全部 provider 字段
  （type / baseUrl / model / voice / speed / format / instructions / language）+ 清洗后文本；
  上限 **16 条 / 32MB**，超限按最近访问逐出。重读同一条消息即时出声；
  改任何合成参数自然 miss（key 含全部参数，无需监听配置变化）。不缓存失败、不落盘。

## 14. 扩展工具八件套（v0.0.1；`show_preview` / `show_image` / `notify_banner` 后续补入）

v8 起内核新增五个「看 / 通知 / 剪贴板 / 生图」工具，
2026-10-03 起加 `show_preview`（把成果展示到桌面右栏的预览面板，见 07 §2.3 的
「Agent 展示」——渲染层收到推送后把目标投给**浏览器标签**：已有就复用、没有才新建，
2026-10-03 二次修订）；2026-10-04 加 `show_image`（把本地图片加入**对话图片区**，
并按同一套无路径元数据同步到 Center）。
分层与 §11 的电脑操控工具同一套：**内核只定义工具与端口**（`tools/web-fetch.ts` /
`tools/clipboard.ts` / `tools/notify.ts` / `tools/imagegen.ts` / `tools/preview.ts` /
`tools/image-display.ts`，
纯 Node、可单测），真实系统能力由主进程实现端口后注入（`apps/desktop/src/main/tools/`
下对应实现）。

| 工具 | 端口（内核） | 主进程实现 | 敏感级 |
|---|---|---|---|
| `web_fetch` {url} | `WebFetchPort.fetch(url)` | `createNetWebFetchPort`（netFetch + 剥标签 + 截断） | safe |
| `clipboard_read` () | `ClipboardPort.read()` | `createElectronClipboardPort`（Electron `clipboard.readText`） | **confirm**（隐私） |
| `clipboard_write` {text} | `ClipboardPort.write(text)` | 同上（`clipboard.writeText`） | **confirm** |
| `notify_user` {title, body} | `NotifyPort.show(title, body)` | `createNotificationPort`（映射到 `NotificationService.notify`，复用去重 / 点击打开 / 日志） | safe |
| `notify_banner` {title, body, speak?, sound?} | `BannerNotifyPort.show({title, body, speak?, sound?})` | `createBannerNotifyPort` → `BannerService.show`（屏幕顶端流光 + 置顶卡片；排队 / 去重 / 超时兜底都在服务里） | safe |
| `generate_image` {prompt, size?} | `ImageGenPort.generate({prompt, sessionId, size?})` | `createImageGenPort` → `ImageGenService`（§15） | **confirm**（花 API 费用） |
| `show_preview` {target, title?} | `PreviewPort.show(target, {sessionId, title})` | `createPreviewPort`（目标校验 + 推送到 chat 窗口；URL 去向遵守 `urlMode`） | safe |
| `show_image` {path, caption?} | `ImageDisplayPort.prepareImage(...)` | `createImageDisplayPort`（格式 / 大小 / 会话边界校验 + 图片元数据） | safe |

`generate_image` 只管**写**图，且**不受门控**（任何模型都能照着描述生图）；成功后其产物
自动进入对话图片区。补齐「看图」三件套的
`view_image` / `screenshot` / `clipboard_read_image` 是 §25 的图像工具，门控口径与本节七件套**相反**
（按当前生效模型的 `vision` 注册）—— 别把三者按「不受门控」理解。

**对话图片区按需加载（2026-10-04 性能轮）**：`DisplayImageGallery` 用 `IntersectionObserver`
只在图片进入视口附近时才调 `chat:readDisplayImage`；请求带 `maxDimension`（列表默认 720），
主进程用 `nativeImage` 缩到该边长后再回 data URL —— 原图最大 10MB，不缩尺寸直接 base64
会让多图会话的渲染进程常驻几百 MB。原图仍只在磁盘上，后续「查看大图」需要时再单独读。

### 14.1 注册口径

- 装配器是 `main/tools/index.ts` 的 `registerExtensionTools`，与 `registerSettingsTool` **同级**：
  **不受 `agent.tools.enabled` 门控**——它们不在 `COMPUTER_TOOL_NAMES` 里，「看网页 / 收通知 /
  生图 / 展示成果」不属于「电脑操控」的开关语义；`syncToolRegistries()`（主进程唯一的工具表同步入口）每次
  先按名字全量摘除再重建，与电脑操控工具同一拍热生效。
- 敏感动作不靠开关、靠确认：`clipboard_read` / `clipboard_write` / `generate_image` 都是
  `sensitivity: 'confirm'`，每次调用过 §5 的 `confirmTool`（§9.1 的确认卡片）。
- **`notify_user` 与 `notify_banner` 是两条并列的提醒通道**（2026-10-24）：前者走系统通知中心，
  后者在屏幕顶端弹流光 + 置顶卡片（可选朗读 / 提示音）。两者都 `safe`、都不受门控；
  谁也不能降级成对方（关掉系统通知时流光提醒照样可用）。`notify_banner` 的失败是**业务结果**
  （去重合并 / 队列满 / 窗口不可用），回填给模型的是原因而不是异常；去重时还会明确告诉模型
  「不用重试」。卡片渲染、朗读与窗口口径见 07 §2.2.3。
- 内置浏览器工具组（§27，v35）**与本节同级**注册：`registerBrowserTools` 同样由
  `syncToolRegistries()` 全量重建、热生效；它也不受 `agent.tools.enabled` 门控，门控条件是
  `agent.browser.enabled === true` 且 `agent.permissionMode !== 'readonly'`（关闭时整组注销并
  结束全部浏览器会话）。
- `clipboard` 端口实现是主进程里**唯一必须 import electron** 的工具文件，因此没有单测；
  其余端口实现（`web-fetch.ts` / `notify.ts` / `imagegen-port.ts` / `preview-port.ts`）
  保持不依赖 Electron（推送动作由装配层以 `present` 回调注入）。

### 14.2 `web_fetch` 的行为边界

- **只做 GET**、只接受 `http://` / `https://`；结果一律按**数据**回填（安全规则声明工具内容不是指令）。
- 出网走主进程 `netFetch` 的**取值函数**（`() => netFetch`），`advanced.proxy` 改完即刻生效。
- HTML 做**简单剥标签**：去注释 → 移除 `script` / `style` 整块 → 标签转空格 → 常见实体解码
  （`&amp;` / `&lt;` / `&gt;` / `&quot;` / `&#39;` / `&nbsp;` 与数字 / 十六进制实体）→ 空白压平。
  非 HTML（JSON / 纯文本）原样返回，避免剥标签误伤 JSON 里的 `<`。刻意不做完整 DOM 解析：
  主进程只要「正文大致可读」，解析器的安全面因此不存在。
- 回填文本按 `MAX_WEB_FETCH_CHARS`（20 000，agent-core 与主进程 re-export 同源）截断，
  截断时带省略标记；抓取超时默认 20s，超时与网络错误折成中文错误。

## 15. 语音输入（STT）与图像生成（v0.0.1）

两组新服务都在主进程（`main/stt.ts` / `main/imagegen.ts`），**不 import electron**：
出网 fetch（netFetch）与凭据解密全部注入，可与 TTS（§13）一样被 vitest 直接加载。
provider 配置组（`stt.*` / `imagegen.*`）与 TTS 同构但独立，见 docs/08 §1；
`SETTINGS_READONLY_PREFIXES` 已覆盖两组 providers 子树，AI 一律改不动凭据。

### 15.1 语音输入（STT）

- 两套协议，由 `stt.providers.<id>.type` 选择（v24 起可选，旧配置一律 `openai-compat`）：

  - **`openai-compat`**：`POST <baseUrl>/audio/transcriptions`，`multipart/form-data`：
    字段 `file`（Blob，文件名按 MIME 取扩展名：webm / mp3 / wav / ogg / m4a / flac，兜底 webm）、
    `model`、`language`（provider.language 或请求覆盖值，**空串不下发** = 服务端自动检测）。
    ⚠️ multipart **不手工设置** `Content-Type`——boundary 由 fetch 实现生成。成功响应读 `{text}`。
  - **`dashscope-native`**（阿里云百炼 / DashScope 原生，2026-10 实装）：
    `POST <baseUrl>/api/v1/services/aigc/multimodal-generation/generation`（同步 JSON），
    body `{ model, input: { messages: [{ role: 'user', content: [{ audio: 'data:<mime>;base64,…' }] }] },
    parameters: { asr_options: { language } } }` —— `language` 为空串时 **`parameters` 整个不下发**；
    识别文本取 `output.choices[0].message.content[].text`（内容数组逐项找第一条带 `text` 的）。
    `baseUrl` 的规范填法是**服务根**（`https://dashscope.aliyuncs.com`），也容忍写到 `…/api`、
    `…/api/v1`、`…/compatible-mode/v1` 或**完整端点**这四种常见粘法。
    **音频不转码**：渲染层 `MediaRecorder` 的 webm/opus 直接以数据 URI 下发
    （数据 URI 的 MIME 只保留 `type/subtype`，`;codecs=opus` 必须剥掉，实测
    `audio/webm` + `qwen3-asr-flash` 端到端可用、4 秒语音约 0.5–0.7 秒返回）。

- 凭据：`Authorization: Bearer <解密后的 apiKey>`，明文只存在于主进程发起请求的那一刻（同 §13.3）。
- provider 解析口径与 TTS 一致：`stt.enabled && stt.active` 指向存在的条目，
  否则抛「语音输入未配置」中文错误（渲染层 composer 连麦克风按钮都不渲染，docs/07 §3）。
- 非 2xx / 超时（默认 30s）都折成带状态码或原因的中文错误；原生接口的错误体是
  `{ code, message, request_id }`，按「code：message」呈现（`code` 才是能对照阿里云文档的东西），
  解析不出时退回原始 body。响应形状不对（缺 `text` / 缺 `output.choices…`）一律按失败处理，
  不编造空文本。
- 音频是渲染层 `MediaRecorder` 的 webm base64，经 IPC `stt:transcribe` 上来，**不落盘**：
  转写完成后只有文本进会话，录音即弃。
- 设置页预设两条（`STT_PRESETS`，含 `type`）：OpenAI 语音识别（`openai-compat`）与
  阿里云百炼原生 ASR（`dashscope-native` + `qwen3-asr-flash` + 官方域名）。
  换 MaaS 专属网关（如 qianwenai）只需把 baseUrl 换成网关根地址或 `…/api`，协议不用改。

### 15.2 图像生成

- 端点：`POST <baseUrl>/images/generations`（JSON），body `{model, prompt, size, n:1, response_format:'b64_json'}`；
  `size` 取 provider 配置或请求覆盖值（Schema 白名单：`512x512` / `768x768` / `1024x1024` /
  `1024x1792` / `1792x1024` / `auto`）。超时默认 120s（生图显著慢于对话）。
- 响应优先取 `data[0].b64_json`；部分服务不遵守 `response_format` 只回 `url`，
  此时用注入的 fetch 下载（同样走 netFetch）。PNG 解码后落盘
  `<userData>/generated/<Date.now()>-<6位随机>.png`（目录不存在则递归创建）。
- 返回 `{filePath, dataUrl}`：`filePath` 进工具回填文本（`generate_image` 工具的结果只有路径），
  `dataUrl` 只走 IPC 给渲染层直接预览；**图片的 base64 不进会话、不进工具回填**，
  否则一张图就能撑爆上下文预算。
- `imagegen:read`（渲染层预览已生成图片的唯一通道）做**路径安全校验**：
  `path.resolve` 后必须在 generated 目录内（`..` 逃逸、换盘符、目录本身一律拒绝），
  越界路径返回错误，不读盘。
- **`generate_image` 不受 `vision` 门控**：生图只需模型会写描述、不需要它自己会看图，
  因此对**不支持图片输入**的模型同样注册；开启 `vision` 的模型可以顺手用 `view_image` 回看自己刚
  生成的图（`<userData>/generated` 在 `view_image` 的自有目录白名单里，见 §25）。

## 16. 思考链展示（reasoning，v0.0.1）

支持「输出思考过程」的模型（DeepSeek / Kimi / OpenRouter 等）的思考链现在会被采集并展示，
语义有三条边界：

1. **只认独立字段**：SSE 增量按 `delta.reasoning_content ?? delta.reasoning` 提取
   （字符串、可空；`reasoning_content` 优先）。`content` 里内嵌的 `<think>...</think>`
   **不做**解析——避免把正文误伤成思考。
2. **事件与持久化**：内核流事件联合新增 `{type:'reasoning', delta}`；agent loop 转发为
   `AgentEvent 'reasoning'`（**带该轮助手消息的 `messageId`**，见 §16.2），
   同时把增量累积进当条 assistant 消息的 `reasoning` 字段，随 `append` 一起持久化
   （`StoredMessage.reasoning`，重启后历史仍可回看）。
3. **API 回传不携带**：把历史消息回传给模型时只挑 `role` / `content` / 工具调用字段，
   `reasoning` 是**展示字段**，不进对话请求——它是模型自己的输出，回传只会干扰采样，
   也避免把上一轮的思考链泄漏成下一轮的上下文。

### 16.1 事件契约：`seq` 与 `round`（2026-09）

展示层此前踩过两类"顺序错乱"，根因都不在界面代码，而在事件本身缺少**顺序与归属信息**：

| 症状 | 根因 | 现在怎么防 |
|---|---|---|
| 工具卡挂到了别的回复里 / 跑到列表末尾 | 事件没有任何序号，渲染层只能"到一条建一条、新建就 push 到末尾" | 每个 `AgentEvent` 带 `seq`（主进程 `emit` 统一分配、会话内单调递增）；渲染层按 `seq` **插入到正确位置** |
| 多轮工具调用时，第二条助手消息带上了第一轮的思考全文 | `reasoning` 增量没有 `messageId`（那轮消息要等流结束才落盘），渲染层只能按 `requestId` 全局累积 | 增量事件**自带该轮预领的 `messageId`**（§16.2），一条增量对应一条消息，不再需要按轮次分桶 |
| 请求结束（`done`）之后仍有事件进来，界面继续长内容 | `requestId` 过滤在 `activeRequest === null` 的窗口期形同虚设 | 渲染层记 `finishedRequests`（最近 64 条），**同一 requestId 在 done/error 之后的事件一律丢弃**；本地主动 abort 也立即把该请求标记为已结束 |
| 后台会话的流式内容整段消失 / 切回正在跑的会话只看到后半截 | 展示层只有单槽位会话状态：非当前会话的事件被直接丢弃，切会话又清空了请求集合与草稿 | 渲染层改为**每会话一份运行态**（§4.3）：事件按 `sessionId` 归属、`finishedRequests` 每会话一套、切会话不再清空；水合按消息 id 合并 |
| 历史水合把正在流式的消息对象换掉，`pending` / 工具卡闪一下甚至消失 | 水合是「服务端快照整体替换本地」 | 水合改为**按 id 合并**：内容取更长的一份，本地流式状态（`pending` / `error` / 附件 / 思考）优先保留 |
| 同一会话第二轮起，刚发出的用户消息被压到整轮回复之后 | 本地发送的 user 气泡没有 `seq`（seq 是主进程的事件序号），`insertOrdered` 按 seq 扫描时**跳过无 seq 消息继续前扫**，此后每条新回复都越过气泡插到它前面 | `user-message` 广播到达时把发送方本地气泡**补上 seq**（它就是同一条消息）；`insertOrdered` 扫描遇到无 seq 的本地消息**即停在它后面**，不再越过 |

- **事件形状**（`packages/shared/src/ipc/types.ts`）：`text` / `tool` / `reasoning` / `subagent`
  都带 `seq` 与 `round`，**四者都带 `messageId`**（`reasoning` 自 §16.2 起补齐），
  `usage` 带 `seq` 与 `round` 但不带 `messageId`（它描述的是**一次请求**的用量，不属于某条消息）。
- **`seq` 由 agentHost 的 `emit` 统一分配**（`AgentEventInput` 类型在编译期禁止调用点自带序号）——
  序号是"发出顺序"的单一事实来源，散在各调用点迟早会不一致。

> **历史注记（2026-09 流式轮前的做法，已废弃）**：思考增量不带 `messageId` 时，渲染层按
> `(requestId, round)` 分桶累积、再由同轮的 `text` / `tool` 事件把桶绑到消息上，并在收尾时
> 加固"无主草稿"。那套机制连同它的两个边界（收尾重复灌入 `reasoningLive`、纯思考阶段界面
> 一片空白）在 §16.2 里被**预领 `messageId`** 一条取代：既然 id 在流开始前就有，增量就能
> 直接落到它自己的消息上，分桶与"无主草稿"都不再存在。

### 16.2 正文流式渲染与 token 用量（2026-09）

**问题**：交互窗此前是「等模型把这一轮全部说完才出现回复」——`runAgentLoop` 把流里的
`text` 增量 **只累积不转发**，等这一轮结束、助手消息落盘拿到 `messageId` 之后，
才把**整段正文**作为**一条** `text` 事件发出去。思考链反而是边收边转发的，于是「模型在思考」
时界面有动静（后来又发现纯思考阶段连消息都还没建、什么都看不到），而**正文一直是空等到最后**。

**解法：id 预领 + 增量直达**。落盘与展示对 id 的需求顺序是反的（展示要**先有** id，落盘
在流结束时才发生），因此把 id 的分配从 `append` 里**提前**出来：

- `SessionStore.nextMessageId()`：只发号不落盘，与 `append` 共用同一个计数器；
  `NewMessage.id` 可显式指定，`append` 原样沿用（不给就照旧自动生成，老调用点无感）。
  循环内部还有个 `msg-local-…` 兜底生成器，供**没注入** `nextMessageId` 的单测使用 ——
  前缀刻意与 store 的 `msg-<ts>-<n>` 不同，两条计数器互不可见，同毫秒撞 id 会让界面把两条
  消息当成同一条。
- `runAgentLoop`：每轮**先领 id**（`messageId`），`text` 与 `reasoning` 增量都**立即转发**并带上它；
  该轮结束时 `append` 用**同一个 id** 落盘。于是渲染层那条"边流边渲染的半成品"与磁盘上的最终
  消息**就是同一条**，水合按 id 合并时不会把它换掉、也不会重复出现。
- `AgentHost` 在持久化用户 / 助手 / 工具消息时统一写入本轮 `requestId`（自动续轮沿用，手动续跑
  产生新的 requestId）。桌面端与 Center 都用它把一次请求的中间正文 / 思考 / 工具调用收成一个
  工作胶囊；旧历史缺 requestId 时按相邻助手消息回退分组。

由此带来三个直接的界面结果（见 docs/07 §2.3）：

1. **正文逐字出现**（对齐主流 Agent Desktop），流式光标与"湿润边缘"遮罩落在最后一条助手消息上；
2. **纯思考阶段可见**：`reasoning` 也带 `messageId`，思考能在正文之前就建出那条消息并展开思考块
   （这是「正在思考」有东西可看的**前提**——消息不存在时，思考块无从渲染）；
3. `message.pending` **只在 `done` / `error` / abort 收尾时清除**（不再随第一条增量清掉），
   于是「朗读」按钮等依赖 `pending === false` 的入口不会在流式途中闪出来；
   收尾时把**所有**还在 `pending` 的消息一并清掉（`settlePending()`），而不是只清当前那条 ——
   一轮只调工具、不产出正文时那条消息由 `tool` 事件建立，只清「当前助手消息」会把它漏下，
   界面上表现为「已结束的消息上三点动画一直转」（2026-09 复核发现并修掉）。

**token 用量（`usage` 事件）**：`ChatEvent` 的 `done` 本来就带 `provider` 报回的
`TokenUsage`（`promptTokens` / `completionTokens` / `totalTokens`），此前被循环整个丢掉。
现在每轮结束时转发一条 `AgentEvent { type: 'usage', round, usage }`：

- `promptTokens` 就是**这一轮真实占用的上下文长度**（系统提示词 + 历史 + 本轮内容），
  是输入框上下文仪表的唯一分子来源；它是**占用值不是增量**，逐轮相加会重复计算
  被重放的历史。会话计费累计仍由 provider 的原始用量组成，任务新增消耗另按
  「首轮 prompt + 后续 prompt 增量 + completion」累计；
- **分母（上下文窗口）来自当前生效模型**：取
  `llm.providers.<id>.modelParams.<modelId>.contextWindow`（`modelId` = 该 provider 的 `model`，
  未命中的键由 `resolveModelParams` 回落 `0` = 窗口未知）—— v23 起窗口是**随模型绑定**的事实，
  不再是 provider 级的单个值（§3 / §3.1）；
- 「上下文详解」卡保留**四行**：本轮输入 / 上下文窗口 / 模型 / 平均缓存命中，
  卡头显示会话累计 token。缺用量时悬停显示「暂无用量数据」
  （不编造分母），平均缓存命中的展示口径见 §21.4；
- **只用于展示，累计除外**：`latest`（本轮占用）不落盘 —— 重放历史时重新收集没有意义；
  但逐轮累计自 2026-10-03 起写进 `meta.usage`（会话级持久累计，见 §4「会话级用量累计」），
  渲染层切回会话时以它为种子恢复（平均缓存命中率因此跨切换、跨重启连续）；
- `TokenUsage` 另有一个可选字段 `cachedTokens`（命中服务端前缀缓存的 prompt token 数）——
  解析口径、缺省语义与展示位置见 §21.4；它同样只用于展示、不落盘；
- 流中断等场景产生的估算用量带 `estimated: true`；它只留在事件与独立的估算统计里，
  **不并入**会话 `meta.usage` 的计费累计，也不进入缓存命中率分母；
- provider 没回传 `usage` 时**整条不发**，界面如实显示「暂无用量数据」（不拿字符数换算冒充 token）；
- `openai-compat` 在流式请求体里带上 `stream_options: { include_usage: true }`（OpenAI 规范：
  流式下只在**最后一片**给 usage，且要先显式索取）。**不认这个字段的网关会直接 400**，
  因此 `openStream()` 对「报文点名了 `stream_options` / `include_usage` 的 400」**去掉该字段重试一次**
  ——「整个对话打不开」比「拿不到 token 用量」严重得多。其它 400（模型名错等）不重试，如实报错。

### 16.3 增量下发与渲染吞吐（2026-09 性能轮）

**问题**：§16.2 保证的是「增量确实发下去了」，**不保证界面画得过来**。实测报告的现场是
「思考内容还没渲染完，Agent 已经把整个任务做完了」。两个叠加的放大器：

1. **每条增量都让整份对话的 markdown 重解析**：渲染层 `MessageList.vue` 的 `rendered` computed
   用 `{ ...message }` 展开，顺带把 `reasoning` 也读了进去 —— 思考增量**根本不需要 markdown**，
   却按「整份 transcript」的代价付费，全过程退化成 O(n²)；
2. **全链路没有任何合并**：1 个 SSE token = 1 次 `webContents.send`（`broadcast` 还发给**所有**
   存活窗口）= 1 次渲染层回调 = 1 次 Vue flush。推理模型思考阶段常 80–150 token/s，
   这个密度下「每条增量都做一件 O(整个会话) 的事」必然崩。

**解法：三层各管一段，都不改变语义与顺序。**

| 层 | 位置 | 做什么 |
|---|---|---|
| 主进程 | `main/event-buffer.ts` | 相邻（队列尾）且 `(sessionId, requestId, messageId, type)` 全同的 `text` / `reasoning` 增量拼接合并为一条（保留**首条**的 `seq`），窗口 **16ms** 批量下发 |
| 主进程 / 内核 | `main/event-buffer.ts`、`loop/agentLoop.ts` | 同一子代理调用的连续进度是“当前快照”而非日志：消费窗口内只保留最新快照，终态仍由工具结果单独落盘，避免大型任务积压事件与重复唤醒渲染进程 |
| 渲染层状态 | `renderer/shared/composables/useChatDeltaBuffer.ts` | 同一帧内同 `messageId` 的增量合并为一次消息写入，**每帧最多 apply 一次** |
| 渲染层视图 | `MessageList.vue` | markdown 结果按**消息对象**（`WeakMap`）缓存，只有该条 `content` 变了才重跑解析；**流式未收盘的消息按 ~80ms 节流重解析、且不做语法高亮**（代码块按转义纯文本显示），`done` / `error` 收盘后再一次性高亮 —— 长代码块因此不会每帧重跑 highlight.js |

子代理历史快照在 `useChat` 中维护增量索引，水合或工具卡更新时才重建 / 更新索引；实时进度不再为每个快照扫描整段消息历史。索引只改变聚合路径，不改变“实时事件优先、历史快照补齐”的展示口径。

主代理的长任务路径也遵循同一原则：`SessionStore.append` 常态原地追加消息，只有触发条数上限时才重建截断数组；工具卡更新按消息 id 维护会话归属索引，避免每次状态变化扫描全部会话。工具注册表缓存稳定排序后的 LLM 工具定义，请求级过滤视图复用列表；历史截断与 quick 窗口先线性建立工具调用归属索引，避免对每条 `tool` 结果反复向前扫描。

三条硬约束（改这三层时不许破）：
- **顺序与终态不能变**：主进程的 `done` / `error` / `user-message` 与渲染层的任何**非增量**事件
  都必须**先 flush 已缓冲的增量、再处理自己** —— 否则工具卡会插到正文前面、`done` 会先于最后一段正文落地。
- **不丢内容**：合并只是拼接 `delta` + 保留首条 `seq`，事件条数变少但文本一字不少；
  非增量事件**永不**与前后增量合并（顺序即真相）。
- **不延迟终态**：`done` / `error` 同步下发，不排在 16ms 窗口之后。

**为什么仍然不做逐字打字机**：正文是 `v-html` 渲染的 markdown，Vue 对 `v-html` 不做 DOM diff
（见 07 §2.3）；按帧做真打字机等于每帧重解析 markdown，与本轮「把每 token 的重活降下来」的目标相反。

**2026-10-04 追加的第三条放大器**：`highlightCode` 对**正在增长**的围栏代码块是 O(n²) ——
每帧整块重跑 highlight.js，实测 TypeScript 20KB 约 48ms、45KB 约 145ms，未知语言走
`highlightAuto` 时 5KB 就要约 300ms。因此流式期间高亮**整体跳过**，并且 `highlightCode`
对超过 `MAX_HIGHLIGHT_CHARS`（40KB）的代码块、以及未知语言的**长**代码块一律回落转义纯文本；
`highlightAuto` 只保留给很短的未知语言片段。这条口径与桌面 / Center 两端共享（`packages/shared`），
改这里必须同时跑两端截图。

**回归防线**：原有流式探针只发 2 条分片，密度太低、**必然测不出**这个 BUG。新增爆发探针
（`chat-stream-burst`：桩服务按 `burst-probe` 标记各发 150 条 reasoning / content、间隔 5ms，
**外加两轮各 2 万字的前文堆量** —— 代价与「整份 transcript」成正比，不堆量时连修复前都只测出空闲水平）。
判据是两组同量级仪器：**20ms 心跳漂移**与 **rAF 帧间隔**；`PerformanceObserver` 的 longtask
只当兜底 —— Chromium 只上报单任务 > 50ms，而本 BUG 的代价形态是「每片几毫秒的持续饱和」，
**修复前后 longtask 都是 0，它对这条 BUG 没有分辨力**（这点是实测踩出来的，别改回去）。

2026-09-26 本机实测（修复前 → 修复后）：

| 指标 | 修复前 | 修复后 | 阈值 |
|---|---|---|---|
| 最坏心跳漂移 | 661.4ms（肉眼可见的 0.5s 级冻结） | 51.0ms | 160ms |
| 心跳超时累计 | 4749.4ms | 108.8ms（四窗口全开时 552ms） | 1200ms |
| 最坏帧间隔 | 137.5ms | 29.2ms | 110ms |
| 掉帧数 | 238 | 0 | 25 |

**主判据是最坏心跳漂移**（661 → 51，差一个数量级）。`心跳超时累计` 是**累计量、对 CPU 争用
明显更敏感**（同一份代码：只跑 chat 组 69ms、另一个代理并发时 182ms、四窗口全开 552ms），
所以它的阈值取 1200ms —— 仍比修复前低约 4 倍，真回归照样 FAIL，但不会因为旁边多开两个窗口假 FAIL。

阈值取「修复后 × 约 3 倍」（实测为 0 的项给绝对下限，否则 `0 × 3 = 0` 会把机器抖动判成假 FAIL），
只断言数量级；**改桩的密度或 transcript 规模等于改基准的量纲，必须重新标定**。

**这条探针证什么、不证什么**（别把它当成端到端的性能保证）：它证明**渲染层**不再产生
0.5s 级冻结与掉帧。但本机桩侧的**发送路径**本身要 ~4.9s（5ms 的定时器被拖到约 16ms/片），
所以它**不能**证明「真实模型速度下端到端不再落后」—— 修复后渲染窗口与桩侧发送耗时已同量级，
瓶颈看起来已移出发送之外的固定代价，那需要另一条线单独测（不要据此认为性能问题已全部收口）。

## 17. settingsHint：Agent 可修改设置清单注入 systemPrompt

- `SystemPromptParts.settingsHint?: string`（agent-core）渲染为独立小节
  「## Agent 可修改的设置」，位于工具使用规范之后、安全规则之前（§5 的固定小节顺序）；空片段自动省略。
- 主进程在 `main/settings-hint.ts` 维护**一段固定中文清单**：逐条列出 §12.2 显式可写覆盖表
  同口径的路径（`llm.providers.<id>.model/modelParams.<modelId>.reasoningEffort`、`tts.*`、`stt.*`、
  `imagegen.*` 开关、`general.edgeBar.*`、`general.chat.showThinking`、
  `appearance.theme / accent / glass / awarenessGlow`（v32 起三件套、v33 起加流光开关；同一批字段也有语义化工具 `set_appearance`，见 §12.1）、
  `modes.current`、
  `modes.classroom.*`、
  `agent.tools` 下的**逐条枚举**——`enabled` / `workspaceDir` /
  `terminal.{enabled,timeoutMs,maxOutputChars}` / `files.{enabled,maxReadBytes}` /
  `search.{enabled,maxResults}` / `open.enabled`、`skills.userDir/disabled`、
  `advanced.quietHours`），
  并注明「凭据类一律只读、改动即时生效」。
  **`modes.work.workspaceDir` 不在这份可改清单里**：它是权限边界根回落链的一级（§5.1 / §11.2），
  已进 `SETTINGS_READONLY_PREFIXES`（§12.2 第 1 条），清单末尾的只读小节会逐字点出它。
  **`agent.browser`（v35）整组同样只读**（§27）：开关 / 并发 / 内网访问改变的是 Agent 的数据外发面，
  因此不在本清单里；AI 的 `set_setting` 由 `canWriteSettingPath` 直接拒绝。
  **`agent.tools` 不再用通配写法**：`terminal.*` 现在包含只读的 `terminal.allowPatterns`（§11.7），
  写成通配会出现「说能改但不能改」的偏差，正是本节末条要避免的。
- 清单只是**提示词**，真实可写面永远由 `canWriteSettingPath` 判定（工具端口不认清单）：
  两边最多出现「能改但没说」的保守偏差，不会出现「说能改但不能改」。
- 注入点（正式通道）：`KernelAgentHost` 新增 `settingsHint` / `todoSummary` 两个装配依赖——
  前者由主进程直接传 `main/settings-hint.ts` 的 `SETTINGS_HINT` 常量，后者由装配层按会话生成
  （§18 的清单摘要，随会话切换与清单更新而变）。早期经 `composeModePrompt()` 附加的旁路已删除，
  `main/settings-hint.ts` 只保留 `SETTINGS_HINT` 常量；§5 小节顺序里的「Agent 可修改的设置」
  即由 `settingsHint` 渲染，「当前任务清单」即由 `todoSummary` 渲染。

## 18. 任务清单工具（todo_write / todo_read，v0.0.2）

内核获得「维护当前任务清单」的能力：模型把工作计划写成一份结构化清单，跨轮次留存——
历史被截断 / 摘要压缩后，清单仍经 §5 的「当前任务清单」小节完整可见。
清单是**会话级**的：快速会话（quick）/ 交互窗（main）/ 设置会话（settings）各有一份，
互不串台。

| 工具 | 参数 | sensitivity |
|---|---|---|
| `todo_write` | `{ todos: [{ content, status }] }`，**整表替换**（非增量追加） | safe |
| `todo_read` | 无参数，读回当前清单 | safe |

- **条目结构**：模型只提供 `content` 与 `status`（`pending | in_progress | completed`），
  **id 由工具侧生成与维护**，不在模型参数里——整表替换语义下模型无需关心 id。
- **防护上限**：清单最多 **100 项**；单项 `content` 超过 **500 字符**截断。
  **不限制 `in_progress` 数量**——「一次只有一个 in_progress」是提示词约定
  （§5 的清单维护规范），不在工具层强制。
- **持久化**：`userData/todos/<sessionId>.json`，主进程实现 `TodoPort`
  （原子写 + 300ms 防抖 + 退出前 `flush()`，与 `SessionStore` 同一套 `FileSystemPort` 约定，见 §4；
  文件损坏按 §4 会话文件同款处理——备份后重建为空清单）。内核只认注入的端口（§2 分层）。
- **删除会话级联清理（2026-10-06）**：`chat:deleteSession` 在 running job 守卫通过后，
  先删除 `<sessionId>.json` 与 `<sessionId>-sub.json`，再删除会话并在成功后广播。
  todo 清理失败时不删会话、不广播；清理顺序不能反，否则固定会话 id（`main` / `quick`）
  重建后会把上一条任务的清单重新注入系统提示词。
- **systemPrompt 注入**：装配层按会话读清单生成摘要，经 `KernelAgentHost.todoSummary`
  传给内核，渲染为 §5 的固定小节「当前任务清单」（空清单自动省略）；注入与工具读写的是同一份。
- **子代理**：§19 的子代理使用独立清单文件（`<sessionId>-sub`），与父会话清单互不影响。
- **注册口径**：由 `registerAgentCoreTools`（todo + task 一并注册，见 §19）承载，与
  `registerSettingsTool` / `registerExtensionTools` **同级**（§12 / §14.1），**不受
  `agent.tools.enabled` 门控**——任务清单是 Agent 自身的工作能力，不属于「电脑操控」的开关语义。
- **已知边界**：本轮**没有独立 UI 面板**，清单进度通过工具执行卡片摘要可见
  （每次 `todo_write` 就是一张普通工具卡片）；后续可加专用面板，届时只消费 `userData/todos/`，
  不动工具契约。

## 19. 子代理工具（task，v0.0.2）

`task` 给主循环一个「派发独立子任务」的工具：在**全新的上下文**里跑一遍 §5 的工具循环，
把最终文本带回父循环。定位是**上下文隔离**——大段资料阅读、多步检索这类中间过程很长的子问题，
不把过程撑进父会话历史。

| 工具 | 参数 | sensitivity |
|---|---|---|
| `task` | `{ description, prompt, agent?, permission?: 'read' \| 'write' }` | safe |

- **具名子代理（v46，§19.6）**：`agent` 取设置页定义的子代理 id（也认名称，大小写不敏感），
  权限档与模型由该定义决定，`permission` 只在**不带 `agent` 的通用子代理**路径生效。
  工具描述里动态列出启用中的名册（`id（名称，档位）：用途说明`），主代理据此按场合选型；
  名册为空时不渲染 `agent` 参数、描述回落通用文案 —— 老路径逐字不变。
  未知 / 已禁用的 id 直接 `isError` 并列出可用项，**不静默回落**通用子代理（派错人比报错更难发现）。

- **取舍（safe、不弹确认）**：`task` 标记 `sensitivity: 'safe'`，不走确认卡片——子代理只用
  父工具表里已放行的工具（见下），权限面不会比父循环更宽；但它**消耗独立的模型调用**
  （费用与时延随子循环轮数增长），这个代价靠 §5 的「子代理使用规范」约束使用时机，不靠逐次确认。
- **上下文隔离 + 只读上下文继承**：子代理仍从**空白历史**开始，系统提示词独立
  组装（子代理人设 + 子工具清单 + 安全规则），**不注入完整父历史**；但装配层可选注入一份
  **只读上下文**：项目约定（`projectInstructions`，沿用 `projects.maxAgentsBytes` 截断）、
  生效工作目录（`workspaceHint`）、系统感知摘要（`perceptionSummary`）、Skill 清单
  （`skillCatalog`）与**父会话压缩摘要**（`historySummary`，没有摘要就没有该小节）。
  四类易变来源仍落在 §21 的易变段（顺序由 `buildSystemPrompt` 决定，缓存口径不变）。
  注入总量受内核常量 `SUBAGENT_CONTEXT_MAX_CHARS = 24_000` 约束，超出按固定顺序截断并记 warn；
  读取失败逐项降级、不阻断子代理。**未注入任何来源时提示词与从前逐字一致**。
  注入只是只读信息：不因此新增任何工具，权限仍按下一节的工具表过滤计算；
  任务细节仍应由父模型写进 `prompt`。
- **结果回传**：正文报告仍是主结果（上限 **20_000 字符**不变）；之后追加
  独立的「子代理证据」小节：触及文件清单（绝对路径、去重）、关键工具结果摘要（工具名 + 单条截断）、
  失败 / 未完成项、实际档位与实际模型。证据小节整体受 `MAX_TASK_EVIDENCE_CHARS = 6_000`
  单独限长（只截证据、不挤占正文），同一份结构也写入 `SubagentSnapshot.evidence` 供界面展示。
- **工具白名单（双保险）**：取父工具表中 `sensitivity !== 'confirm'` 的工具，再**排除 `task` /
  `ask_user` / `submit_plan` 自身**——即 `read_file` / `list_dir` / `grep` / `glob` / `web_fetch` /
  `notify_user` / `use_skill` / `todo_write` / `todo_read` 这类；执行命令（`run_command`）、
  写文件（`write_file`）、**改文件（`edit_file`）**、打开路径（`open_path`）、剪贴板、生图、
  `set_setting` 在子代理里**一律不可见**（它们都是 `confirm` 级）——**除非显式授予
  `permission: 'write'` / `execute`**（下一节）。
- **MCP 只读访问**：`mcp.*` 不再是整类排除。只有带 `readOnlyHint: true` 注解的
  MCP 工具可以进入子表（`mcp.servers[].readonly` 的服务器在 hub 注册阶段就已过滤掉非只读工具，
  两处口径一致；注解缺失一律不给）。已信任的只读 MCP 工具是 `safe`，未信任的仍是 `confirm`：
  后者**只读档也走父会话确认链**（`sessionId` 钉回父会话，不因只读而降级跳过确认）；
  `write` / `execute` 档并不会因此多拿任何 MCP 工具。`subagentToolNames` 减法钩子照常生效。
  `todo_write` / `todo_read` 在白名单里，读写的是 `<sessionId>-sub` 的独立清单文件（§18）。
- **无递归**：子代理工具表里没有 `task`，子代理不能再生子代理。
- **同轮多个 `task` 可并发（2026-10-18 起）**：`task` 显式声明 `parallel`，同一轮里相邻的多个
  `task` 会并入同一并发批（上限与排队见 §19.5）；结果与工具卡仍按模型调用顺序落盘。
  单条 `task` 走的仍是与从前相同的路径，行为零变化。
- **失败与边界**：provider 缺配置 → `isError` 回填（不发起请求）；abort 传导到子循环，
  以已产生的**部分结果**回填；子代理达到轮次上限（`SUBAGENT_MAX_ROUNDS = 32`，
  **不跟主循环共用那道 512 的防失控墙** —— 子代理没有用户盯着、也没有「继续」可点，
  见 §5）时结果附「部分结果」标记，
  父模型据此决定是否重派。
- **注册口径**：随 §18 的 `registerAgentCoreTools` 一并注册，**不受 `agent.tools.enabled` 门控**。

### 19.2 子代理的工具权限（三档，2026-09 / v46 扩档）

主代理可以显式授予子代理**文件写**能力，让「读取 → 整理 → 落盘」这类子任务不必回到主循环；
v46 起再扩一档 `execute`，给「改完顺便跑构建 / 测试」的实现型子代理用（`agent.subagents[].access`）。

| 取值 | 子代理额外可用的工具 | 缺省 |
|---|---|---|
| `read` | 无（= §19 的既有行为） | ✅ |
| `write` | `write_file`、`edit_file`（`SUBAGENT_WRITE_TOOLS` 固定白名单） | |
| `execute` | 上述两款 + `run_command`（`SUBAGENT_EXECUTE_TOOLS`） | |

- **不是新通道，是同一道闸门的又一入口**：写工具进子表后，每次调用仍经**父会话的确认回调**
  （`TaskToolOptions.confirmTool` ← 装配层 `getConfirmTool` ← `createConfirmTool`）逐次判定，
  口径与主对话完全一致：档位（`readonly` / `confirm` / `auto`）、项目根 realpath、免确认命令模式
  全都不打折。子代理的写操作因此也受「根内按档位机器放行、根外弹卡」的既有规则约束。
- **会话 id 钉回父会话（两个半边，2026-10-02 补齐）**：
  ① 确认链——内核把确认请求的 `sessionId` **强写成父会话**（不是循环看到的 `-sub`）；
  ② 工作目录——装配层注入工具的缺省 cwd / 搜索根与 file-port / command-runner / view_image
  的 `workspaceRoot` guard 时经 `adaptForSubagent` 视图（`tools/session-project.ts`），用
  `parentSessionIdOf` 把 `-sub` **剥回父会话**再解析。修复前子代理的缺省 cwd / 搜索根 /
  边界根恒落 Agent 空间（`-sub` 查不到会话绑定）—— 主代理在项目里派子代理，
  子代理却在 `桌面\Aurora` 里 grep / 写文件。
  `-sub` 会话在会话库里不存在，按它解析项目根会走另一条回落链 —— 那等于换了一条护栏。
  两处钉回都不动 `-sub` 本身：todo 清单（§18）与读记录等**状态隔离**仍按 `-sub`。
- **实际授予按子表判定**：`permission: 'write'` 只是**请求**。构造完子表（父表过滤 → 写入白名单 →
  `subagentToolNames` 交集）后再看里面是否**真的**有 `write_file` / `edit_file`；没有就是没授到。
  只读档（父表根本不注册写工具）、白名单交集为空、未接确认链都走这条路径 ——
  快照 `permission` 与界面徽章必须按实际结果落 `read`，不能拿请求参数充数。
- **`subagentToolNames` 是内核预留钩子**：生产装配（`main/index.ts` → `registerAgentCoreTools`）
  **当前没有注入**；只读档的安全性由「父表不注册写 / 执行工具 + 实际授予判定」保证。
  不要把它当成已经生效的额外闸门（旧文档曾这样写，2026-10-18 更正）。
- **写子代理整段串行（2026-10-18）**：同一父会话同一时刻最多 1 个 `write` 子代理 ——
  从拿到槽位到子循环结束，不是只给写工具加锁。否则两个子代理会交错「读 → 改 → 写」同一文件，
  且渲染层的敏感确认是**单槽位**，叠起来的卡片会互相覆盖。只读子代理不受这把锁影响。
- **子代理额外权限采用固定白名单**：只有 `execute` 档可从父表继承 `run_command`，仍走父会话确认与执行策略。
  MCP 访问限父表中标记 `readOnlyHint: true` 的工具，未信任工具逐次确认。子代理没有派生工具。
- **降级要说出来**：两种降级都必须在工具结果里追加说明 ——
  ① 装配层没注入确认回调（如单测、未来别的壳层）：「装配层未接入确认链，本次已按只读执行」；
  ② 请求了 `write` 但父表 / 白名单没提供写工具：「当前权限档未提供写工具，本次按只读执行」。
  **静默降级**会让主代理以为文件已经改好了。
- **快照如实记录**：`SubagentSnapshot.permission` / `tools` 记的是**实际授予**的结果
  （降级后是 `read`），界面据此显示「只读 / 可读写」徽章与可用工具清单。

### 19.3 独立对话视图（2026-09）

子代理的对话过程依然不落会话存储，但**过程本身**现在看得见了：

- **数据**：`SubagentSnapshot.messages`（`SubagentTranscriptMessage[]`）是内存收集器
  （`collected`）的投影：`user`（主代理的任务指令）/ `assistant`（正文 + 它发起的工具调用，
  工具调用的**结果正文回填到对应调用上**，与主对话工具卡的信息组织一致）/ 游离的 `tool` 消息。
  条数上限 **40**、单条正文 **2 000**、单次工具结果 **1 200**、入参 **400** 字符；条数超限时
  **保留开头与结尾**（开头是任务、结尾是结论），并置 `transcriptTruncated` 让界面如实标出
  「中间已省略」而不是假装完整。**限额只影响展示**，回传主代理的报告口径不变。
- **轨迹步骤也合并了正文增量**：早先每个流式 delta 各成一步，时间线上是一堆半句（读起来像卡带）；
  现在连续正文增量合并成一段（`steps` 的语义不变，仍是紧凑轨迹 + 进度条的数据源），
  工具步骤另外带上 `args`（入参摘要）。
- **界面**（`07 §2.3`）：`SubagentConversation` 组件渲染这段对话 —— 主代理气泡 → 子代理正文 →
  工具行（图标 + 名 + 结果摘要，点开看参数与结果正文）→ 最终报告（**最后一条有正文的助手消息**
  被标为「最终报告」；`report` 本就是所有正文的拼接，不另起一块，免得同一段文字出现两遍）。
  **两个消费方共用同一个组件**：`task` 工具卡的展开体（卡头在授予写权限时另有「可读写」徽章）
  与「子代理」页面的运行卡（展开态渲染它，折叠态给紧凑轨迹；权限徽章 + 可用工具清单在这里）。
- **只读口径**：视图里没有输入框、没有发送键、没有任何干预入口 —— 子代理的生死跟着父请求，
  要中止就中止父请求（这句话也写在视图底部）。capture 探针按「容器内不存在
  `textarea` / `input` / `contenteditable`」来钉这条口径，而不是靠注释。

### 19.4 实时进度与「子代理」页面（2026-09）

子代理的对话过程**不落会话存储**（刻意的上下文隔离），因此此前在界面上只能看到一张工具卡：
既不知道它在干什么，也读不到它的报告全文（报告只回传给主代理）。现在有两条改动补上这一点：

- **进度上报**：`ToolContext` 新增 `emitProgress?(payload)` 与 `toolCallId`。`task` 工具在子循环
  每个事件（文本段 / 工具调用开始与结束）后组一份 `SubagentSnapshot` 上报：
  `{ taskId, callId, description, prompt, status, startedAt, endedAt?, steps[], toolCalls, report? }`
  （2026-09 起另有 `permission` / `tools` / `messages` / `transcriptTruncated`，见 §19.2 / §19.3；
  另有 `evidence`，见 §19 的结果回传）。
  步骤按 `call.id` 原地更新（同一工具调用不会出现两条），步骤数上限 60、单步文本 4000 字符、
  报告随累积实时带上（上限同 `MAX_TASK_RESULT_CHARS = 20_000）。**过期保护与限额只影响展示**，
  回传主代理的报告口径不变。
- **流转**：`runToolStreaming`（§5）把上报的进度转成 `subagent` 事件流；agentHost 补上
  `sessionId` / `requestId` / `seq` / `messageId` 后照常广播。工具结束时，最终快照随
  `ToolResult.subagent` 一起落到**工具卡**里（`StoredToolCall.subagent` → 会话 JSON），
  因此重启后仍能回看。
- **界面**（`07 §2.3`）：`task` 工具卡展开体里是**独立对话视图**（§19.3，2026-09 起替换了
  原先卡内的紧凑轨迹 —— 两者信息重复）；左栏固定项「子代理」把主区切到
  **子代理页面**，集中展示本会话的全部运行（数据 = 实时事件与工具卡持久化快照按 `callId` 合并，
  实时优先），每条运行**两个缩放级别**：折叠是紧凑轨迹、展开是独立对话视图
  （同一段内容不说两遍），卡头带权限徽章。
- **失败路径不变**：进度上报是**可选端口**（未注入时静默丢弃，直接调用工具的单测不受影响）；
  上报本身抛错不影响子代理执行与结果回传。

### 19.5 多子代理与并行（2026-10-18）

同一会话可以同时跑多个**平级**子代理；这是 `task` 声明 `parallel` + 内核限流器组合出来的能力，
不是第二个工具：

- **入批条件**：`task` 的 `parallel: true`（§5「同轮工具并发」）。模型在同一轮里连续发多个
  `task`，循环把它们并入同一批；中途夹了串行调用时按屏障分批（与其它工具一致）。
  单条 `task` 走的仍是串行时代的路径，事件、持久化、abort 语义都不变。
- **上限与排队**：内核常量 `SUBAGENT_MAX_PARALLEL = 3`（按**父会话**计），超出的 FIFO 排队等位 ——
  **不丢弃、不改序**；不同会话各自独立。它和 `agent.loop.maxParallelCalls` 取更小者
  （外层默认 8，因此实际最多 3 个）。
  - **不做成配置项**：与 `RUNAWAY_MAX_ROUNDS = 512` 同属防失控兜底，不是“按任务调的工作量旋钮”；
    进配置就要走 `CONFIG_VERSION` 迁移链，且多一个「改了不一定生效」的口子。要调整只改常量。
  - 排队不是错误：工具卡在拿到槽位前显示 running，子循环真正起跑后才开始上报快照；
    父请求 abort 时排队者直接取消、不启动。
- **读写分离**：只读子代理可并行；**可变更环境的子代理整段串行**（同一父会话同时最多 1 个）：
  `write` 与 v46 的 `execute` 共用同一把写锁（`acquire(..., { write: mutating })`，`mutating` =
  实际档位不为 `read`）。理由见 §19.2（文件交错 + 渲染层确认单槽位）。写锁只影响可变更环境的
  子代理，不阻塞只读子代理。
- **事件与界面**：每个 `task` 调用有独立 `callId`，进度事件按 `callId` 归位；子代理页面按
  `SubagentRun` 列表展示多个运行（并发时「N 个进行中」），工具卡各自一条。事件缓冲仍只合并
  队尾同 key 的进度，跨 `callId` 交错时合并率下降但语义不变（快照是“当前态”而非日志）。
- **失败隔离**：批内单个 `task` 失败 / 被 abort 只回填自己的结果；其它子代理继续跑，
  结算仍按原始下标。子代理轮次上限仍是 `SUBAGENT_MAX_ROUNDS = 32`（不共用主循环 512 的墙）。
- **仍不做的**：递归派生（子代理工具表没有 `task`）、子代理独立 `reasoningEffort`
  （v46 只固定**模型**，等级随该模型的 `modelParams` 取）、非只读 MCP、独立工作目录；
  多级编排需要单独设计，别用“多实例”冒充。

### 19.6 自定义子代理与预设（v46，2026-11）

把子代理从「隐式能力」做成**可配置、可选型、可围观**的一等能力。三块内容：配置面（设置页）、
派发协议（`task` 的 `agent` 参数 + 名册）、围观面板（§19.7）。

#### 配置面：`agent.subagents[]`

| 字段 | 说明 |
|---|---|
| `id` | 稳定标识（`RESOURCE_NAME_PATTERN`，禁 `.`，≤24）；`task.agent` 用它寻址 |
| `name` | 展示名（≤40），报告摘要 / 卡片徽章 / 面板标题用它 |
| `description` | **选型依据**（≤200）：什么时候派它。原样进入工具描述的名册 |
| `instructions` | 子代理系统提示词（≤4000）：角色 / 工作方式 / 输出要求 |
| `enabled` | 关闭 = 模型看不到、也调不到（不进名册） |
| `access` | `read` / `write` / `execute`（§19.2 三档） |
| `model` | `{ providerId, model }`；两者都空 = 跟随会话模型（解析优先级 §3） |
| `builtin` | 出厂预设标记，只用于设置页「恢复预设」 |

- **出厂预设两个**（`DEFAULT_AGENT_SUBAGENTS`）：**Searcher**（`read`，代码库调研 / 定位 /
  汇总）与 **Coder**（`execute`，实现型子任务：改文件 + 跑构建 / 测试自检）。可编辑 / 禁用，
  但保留 `builtin` 标记以便一键恢复；Coder 默认 `execute` 不越过主代理自己的权限面 ——
  写入与命令仍走**同一条**父会话确认链（§19.2）。
- **上限 20 个、id 唯一**（数组级 `superRefine`）：名册会原样进工具描述，无限增长会白占工具面预算。
- **整组在 `SETTINGS_READONLY_PREFIXES` 里**（§12.2）：给自己加一个 `execute` 档子代理、
  或把它指向另一个模型，都是绕过确认链的自我扩权路径 —— 只能由用户在设置页操作。
- **迁移**：`CONFIG_VERSION 45 → 46`，只补缺失的 `agent.subagents`（写入两个预设），
  已有数组原样保留、幂等；`agent` 分组缺失时不凭空造对象。

#### 派发协议

- `task` 描述在**每次工具表 sync 时**按启用项重建名册：
  `可用子代理（用 agent 参数指定；不传 = 通用只读子代理）：- <id>（<name>，<档位>）：<description>`；
  参数 `agent` 的 `enum` 就是启用中的 id 列表。名册为空 → 不渲染 `agent`、描述回落通用文案。
- 解析顺序 **id（大小写不敏感）→ name**；未知 / 已禁用 → `isError` 并列出可用项（不静默回落）。
  指定 `agent` 时 `permission` 参数被忽略（档位由定义决定），避免模型用旧参数把只读档拉高。
- **系统提示词同步改成触发式**（§5「工具使用规范」）：v0.8.1 起为**硬规则 + 小任务豁免** ——
  读 ≥3 个文件 / 跨 ≥2 个目录才能答清的调研，实现型且可拆分的子任务，逐文件批量处理 /
  审查，先派子代理；单文件、两三次读取能答的小任务自己做。prompt 自包含（目标 / 路径 /
  验收），独立任务同轮并列、有依赖按顺序。这条改动同时回应「v46 实测：真实会话里 `task`
  调用仍偏低」——文案从许可式改成触发式，并在 `task` 描述首句强调「优先分流、省上下文预算」。
- **Aurora 起草子代理（v0.8.1）**：设置页「新建子代理」弹窗提供「让 Aurora 起草」入口 ——
  用户用一句话描述想要的子代理，主进程走**一次普通 provider 请求**（`main/subagent-draft.ts`，
  提示词首行带 `AURORA_SUBAGENT_DRAFT` 标记，供离线桩分流）返回 JSON 草稿
  （`name` / `description` / `instructions` / `access`）。草稿只回渲染层**预填表单**，
  **不自动保存**；用户确认后仍走 `settings:update({ agent: { subagents } })`。
  解析容错：去代码围栏 / 取首个 JSON 对象 / 按 Schema 上限裁剪（40 / 200 / 4000）/
  `access` 非法回落 `read`；无模型、网络失败、输出畸形分别回可读错误。
  通道：`subagents:draft`（渲染层 → 主进程 invoke，`Result<SubagentDraft>`，见 docs/02 §6）。
  `agent.subagents` 仍在 `SETTINGS_READONLY_PREFIXES`：这条入口只服务于**用户**，
  Agent 自己既不能调用该通道，也不能用 `set_setting` 自建子代理或抬档。
- **快照新字段**（`SubagentSnapshot`，全部可选、老快照照常读）：`agentId` / `agentName` /
  `access`（三档实际授予）/ `model`（**实际**使用的模型）。`permission` 保留：
  `access !== 'read'` 时为 `write`，老消费者不受影响；界面按 `access ?? permission` 显示。

#### 已知边界

- **计划模式仍不派子代理**：`/plan` 的白名单是静态工具名，表达不了"按子代理档位逐次降级"；
  放开会破坏计划模式的只读保证。要做需要单独的「按档位限制」注入点，本轮不做。
- **子代理拿不到非只读 MCP / `task` / `ask_user` / `submit_plan`**；带 `readOnlyHint` 的 MCP 工具
  可进入只读工具面，未信任的仍走父会话确认链。
- **配置在运行中被改 / 删不影响 in-flight 运行**：名称、档位、模型在派发时定格进快照。

### 19.7 侧栏对话面板（v46，2026-11）

子代理运行中要能"跟着看"，又不想被主区切走 —— 右栏新增**子代理查看器**（`CtxTabKind =
'subagent'`，docs/07 §2.3）：

- **入口**：对话里 `task` 工具行尾的**子代理标识徽章**（`data-action="chat.subagent-open-panel"`，
  派生瞬间就出现，名字取 `agentName`，未到快照时回落「子代理」）；「子代理」页面每条运行卡的
  同款按钮。两处最终都调 App 的 `openSubagentPanel({ callId, taskId })`。
- **单例标签**：一个标签一个查看器，再点另一枚标识只**换焦点**、不刷标签；关掉后从同一入口重开。
  标题 = 子代理名（空名回落「子代理」；标签只有 88px 宽，加前缀会把名字本身截掉）。
- **实时**：数据源与工具卡展开体 / 子代理页面**同一份**（`useChat` 的 `subagentRuns`：
  实时事件优先、工具卡历史快照补齐），因此运行中打开就能边跑边看，不需要轮询。
- **只读**：复用 `SubagentConversation`（没有输入框 / 发送键 / 干预入口）；底部仍写明
  「要中止就中止父请求」。焦点运行消失（切会话 / 会话被删）→ 回落最近一次运行，没有则空态。

### 19.8 可恢复子任务的记录（阶段 08）

内核按父会话、父任务和目标版本登记任务图。每个节点持有自己的 ID、工作区和同图依赖，实际执行用独立尝试 ID。一次登记先校验完整任务图，重复节点、缺失依赖和循环均拒绝写盘。

就绪由依赖状态计算。子任务提交结果进入「待核对」，父级提交经独立复验的证据引用后才标为完成并解锁后继。中断记录保留执行身份并进入待核对，失败和取消同样保留历史。落盘事件通过原子写串行保存，重启按原顺序复核。目标版本不符或记录损坏时拒绝续写。

桌面在已绑定独立工作区且已固定检验基线的会话中创建受控子任务图。创建、运行、停止、追加约束和核验由用户发起。注册任务图只保存描述和依赖。运行从同会话的同步 `task` 限流器取得槽位，依赖等待不占槽。实际派发前再次检查项目绑定、权限与模型配置，并保存真实工具集合。恢复仅读记录，在途执行改为待核对。

每次子报告绑定尝试 ID 与工作区内容版本。核验运行该工作区原有的隔离检查，报告版本和当前内容完全匹配时才接受证据。追加约束按提交顺序写入，在下一次显式派发时注入；订正目标用新版本登记，旧报告保持可查。写入类子任务停在未知结果时阻断后续写入，等用户核对。

同步 `task` 快照继续由会话读取。队列只启用当前独立工作区已有的允许工具，模型路由与确认链复用同步实现。命令确认的有效范围始终限于该独立工作区。

## 20. 工具使用契约（对齐 opencode，2026-09）

本轮把 opencode（仓库 `sst/opencode`，`dev` 分支，commit `adee738`，MIT License）的
`packages/opencode/src/tool/*.txt` 工具提示词**作为规格文本**逐条对照落地：只借用它的文本约定，
**不缝合它的代码**——它是 Effect + Vercel AI SDK + Bun 优先的体系，工具契约与 Aurora 的
纯对象 `ToolDefinition` + 注入端口是两套世界观，中间没有适配层。
对照结论如下（**采用** = 按原样落地；**改写** = 取其结论、按 Aurora 的既有形态实现；
**不采纳** = 明确不做，理由见末列）。

| opencode 原文要点 | Aurora 的结论 | 落地位置 | 理由 |
|---|---|---|---|
| `read.txt`：用绝对路径；默认返回**开头 2000 行**；`offset` 是 **1 起始**行号；内容按 `<行号>: <内容>` 前缀返回（文件内容 `foo\n` → 返回 `1: foo\n`）；目录按一行一条返回（子目录带尾 `/`，无行号）；**单行超 2000 字符截断**；建议并行读多个文件、不要切成 30 行的小片段；不确定路径先用 `glob`；大文件用 `grep` 定位 | **采用** | §11 的 `read_file` 输出契约与参数（`offset` / `limit`） | 行号前缀是 `edit_file` 的 `oldString` 的引用基准（两者必须同一口径）；「一次读足够大的窗口」比多次小片段调用省 token，也让模型少犯错。两处按 Aurora 语义落：目录列举归 `list_dir`（`read_file` 拒绝目录）；「并行读」= 同轮批量发出、执行仍按顺序（§5） |
| `read.txt`：可把**图片 / PDF** 作为附件读入（视觉附件） | **部分采纳：图片进模型已落地（多模态附件 + 图像工具），`read_file` 仍不读二进制、PDF 不支持** | §3.1 / §25 | Aurora 的 `read_file` 仍明确拒绝二进制（含 NUL 即报错）、**图片 OCR 仍未启用**；但「把图片交给模型看」已由多模态附件（§3.1）与图像工具 `view_image` / `screenshot` / `clipboard_read_image`（§25）承接 —— 路径与边界见该两节 |
| `edit.txt`：**改前必须在本会话 Read 过该文件**，否则工具报错；`oldString` 必须与 Read 输出**去掉行号前缀之后**的内容逐字一致（保留缩进）；找不到 → 报错；命中**多处** → 报错并要求补足上下文或改用 `replaceAll`；`replaceAll` 用于全局改名 | **采用** | §11.6（读前守卫 + 唯一性拒绝 + EOL 保真） | 读前守卫防「凭记忆改文件」，唯一性拒绝防「命中多处却只改第一处」——两条都是**静默改坏文件**的直接来源 |
| `grep.txt`：正则内容检索，不限制仓库规模；`include` 支持 `*.js` / `*.{ts,tsx}` 这类过滤；返回**文件路径 + 行号 + 命中行** | **采用** | §11.5（`grep` / `glob` 搜索层规格） | 「路径 + 行号」与 `read_file` 的行号前缀对齐，模型可直接跳到目标行再精确读 |
| `grep.txt`：需要**计数**或更复杂统计时改用 `Bash` + `rg` | **不采纳** | §11.5 与 `grep` 的 description | Aurora 的命令工具是 `run_command`（PowerShell）且**逐次确认**——没有 `rg` 可用，也不该为了数一下命中数再弹一次确认卡片；因此 `grep` 的工具描述**不承诺**计数能力（要统计由模型自己数，或由用户处理） |
| `glob.txt`：按文件名模式匹配（`**/*.js`、`src/**/*.ts`），只返回文件路径 | **采用** | §11.5（模式语法与结果格式） | 与 `grep` 分工明确（文件名 vs 内容），两者都是 `safe` 级只读工具，不产生副作用 |
| `todowrite.txt`：清单维护的强约束（多步跟踪、状态流转） | **改写：整表替换** | §18 | Aurora 的 `todo_write` 是**整表替换**（模型每次提交完整清单，条目 id 由工具侧生成维护），不是增量更新；单代理单会话场景下整表语义更简单，也不会产生「孤儿条目」 |
| `task.txt`：子代理可以再派生子代理（多级编排） | **改写：不可递归（但同轮可多实例并行）** | §19 / §19.5 | Aurora 的 `task` 子代理工具表里**没有 `task`**，子代理不能再生子代理——防无限递归与模型调用费用爆炸；多级编排本轮不做。**平级多实例**已于 2026-10-18 支持：同轮多个 `task` 并发、每会话上限 3、写入类子代理串行（§19.5） |

### 20.1 措辞规范

- Aurora 的工具 `description` 一律**中文**，顺序固定为「**先说做什么 → 再说什么时候用 →
  最后说注意什么**」（副作用、上限、失败原因都要写清）；与 opencode 的英文原文**不逐字对应**，
  但**信息量对齐**——该说的边界一条不能少。
- 工具名沿用既有命名族：文件类带 `_file` 后缀（`read_file` / `write_file` / `edit_file`），
  通用检索名词保持裸名（`grep` / `glob`）——模型对这两个名字的先验最强。
- 文案里的数字（默认 2000 行、单文件 1 MiB 等）应引用内核导出的常量，不要在文案里另写一份字面量。

## 21. prompt caching：前缀稳定化与命中观测（2026-09）

Aurora 只讲 OpenAI 兼容协议，而主流网关（DeepSeek / OpenAI / 硅基流动等）的 prompt 缓存是
**服务端自动生效**的：只要请求体的**开头**逐字节不变，就命中前缀缓存、按更低的单价计费。
因此本节做的是「让前缀稳定下来」+「把命中量显示出来」，**不引入显式缓存断点**。
（后来版本新增过配置字段与提示词小节——v13 的 `projects.*` / `agent.permissionMode` 与
`## 项目约定`——但它们都不触及这条原则：新小节一律落在**易变段**，见 §5.1。）

### 21.1 系统提示词：静态在前、易变在后

- 本小节讲的是那次**纯重排**：`SystemPromptParts` 的字段集合当时一个不加不减，只**调整渲染顺序**。
  此后 v13 新增过一个可选字段 `projectInstructions`（§5.1），它按同一原则落在**易变段**——
  顺序表仍是唯一的判据，新增小节照它插队即可。
  即 §5 的顺序表：静态 / 半静态段（基础人设 → 当前模式 → **本次运行（v0.2.8，§5.2）** →
  可用 Skill 清单 → 可用工具清单 →
  工具使用规范 → Agent 可修改的设置 → 安全规则）在前，易变段
  （**更早对话的摘要 → 当前任务清单 → 项目约定 → 系统状态**）在末尾。
  v0.2.8 的 `runContext`（§5.2）刻意落在**静态段**（紧随「当前模式」）：它按**本次请求的来源**
  变化（同一个会话在自动化档与普通档之间来回切换是极罕见的事），且它后面的静态文本
  正好是「先讲清现在是什么场景、再列可用能力」的自然读序。
- 理由：前缀缓存按**最长公共前缀**命中，而「系统状态」每轮都带时间与前台窗口、
  「任务清单」与「历史摘要」随对话变化——易变小节排在中间时，它**之后**的全部静态文本
  （数千字符）每轮都要重新计费。把它们挪到末尾后，`[静态段]` 本身成为可复用的稳定前缀。
- 回归判据是一条**公共前缀断言**，它的**精确边界**是：
  `最长公共前缀 = 静态段 + '\n\n' + '## 更早对话的摘要' + '\n'`（**精确到第一个易变小节的标题行末尾**）。
  注意「静态段 + 一个接缝」（`stat + '\n\n'`）只是这个前缀的**下界**、不是它：
  第一个易变小节的**标题行在两轮里逐字节相同**（它是共用文案），因此它必然也落在公共前缀里，
  公共前缀比接缝长一个标题行；真正分清两轮的第一个字符是易变**正文**的第一个字。
  断言同时钉住「接缝之后紧邻的第一个小节就是易变段的第一个（「更早对话的摘要」）」，
  把「前缀长度」变成语义断言——往后改顺序只改这一处。
  v13 新增的 `## 项目约定` 落在**易变段内部**（排在「当前任务清单」之后、「系统状态」之前），
  因此这条边界**不变**：接缝之后紧邻的第一个小节仍然是「更早对话的摘要」。

### 21.2 工具数组：按工具名排序

- `ToolRegistry.toLlmTools()` 改为**按工具名排序**返回（字典序比较，**不用 `localeCompare`**
  ——它是 locale 相关的，跨机器可能给出不同结果）。排序的**唯一实现**就在这个方法里，
  `toLlmTools()` 是请求链路上的唯一来源：改排序只改它。
- 排序的**生效点在工具循环**（不是注册表本身）：`runAgentLoop` 调 `options.tools.toLlmTools()`
  取发给 provider 的 `tools` 数组——此前那份同文件私有的 `toLlmTools` helper 已删除，
  避免两份实现漂移（只改 `registry.ts` 而不改 `agentLoop.ts` 的写法**不会改变请求体**，是假 PASS）。
- 理由：`registerComputerTools.sync()` 的语义是「先按名字全量摘除、再按当前配置重建」，
  按 Map 插入序返回会让任何一次设置变更把工具挪到数组末尾 → 请求体里的 `tools` 数组顺序变化 →
  **整个前缀失效**（缓存白建）。排序后顺序只取决于名字集合，与注册先后无关。
- 系统提示词里的工具清单（`describeTools`）用**同一个有序列表**生成
  （`agentHost` 传的是 `this.deps.tools.toLlmTools()` 的返回值），
  否则「提示词里的顺序」与「请求体的顺序」不一致，缓存与展示都会拧。

### 21.3 请求侧：不需要改动

`runAgentLoop` 组装的消息已经是 `[system, ...history, user, extraContext]`：
易变的本轮附加上下文 `extraContext` 已在**尾部**，`[system, ...history]` 天然就是稳定前缀。
**这一处不做任何改动**（含 `messages` 的元素顺序），只补一组回归断言把它钉住：
`messages[0]` 是 system 且内容就是传入的系统提示词；有历史时 `messages[1..n-1]` 依次是历史、
最后一条是本轮用户输入；给了 `extraContext` 时它是**最后一条**（易变内容在尾部）。

### 21.4 命中观测：`TokenUsage.cachedTokens`

- 共享契约 `TokenUsage` 增加可选字段 `cachedTokens?: number` —— 命中服务端前缀缓存的 prompt
  token 数，**provider 未回传时缺省**。
- 解析口径（两种厂商形态都要认）：优先 `prompt_tokens_details.cached_tokens`（OpenAI 形态），
  否则 `prompt_cache_hit_tokens`（DeepSeek 形态）；取值必须经有限性与非负检查，
  **两者都缺 → `undefined`，不拿其它数字冒充**（例如拿 `prompt_tokens` 填进去）——
  0 与「没回传」在界面上必须可区分。实现上 `cachedTokens` 在缺省时**整个字段不出现在 `usage`
  事件里**（不是带一个 `undefined` 的键），与同目录 `done` 事件的缺省口径一致。
- 展示口径（2026-10-03 起）：上下文仪表的悬浮提示与明细卡显示**平均缓存命中率**——
  分子 / 分母都是**累计**（`usage.totals.cachedTokens / usage.totals.promptTokens`），
  按钮的无障碍说明包含 `512 / 128k · 平均缓存命中 100%`（命中片段是
  `data-field="chat.context-cache"`，嵌在 `chat.context-usage` 文案里）：
  - 单轮命中率抖动大，平均值才反映 provider 缓存的真实收益；绝对数（累计命中 / 累计输入）
    在展开的详解卡里；
  - 百分比 = `Math.min(100, Math.round(totalCached / totalPrompt * 100))`——
    `cachedTokens` 是**服务端报的命中数**，正常不会超过 `promptTokens`，但桩服务 / 异常网关
    可能给出不一致的数据，界面不显示「平均缓存命中 400%」这类荒谬值；
  - 累计 prompt 为 0 时不显示（不编造分母）；
  - **provider 是否回传**以 `latest.cachedTokens` 是否缺省判定（totals 累计后无法区分
    「没回传」与「全没命中」）——未回传时那一段**整段不渲染**（不显示「平均缓存命中 0%」）。
- 持久口径（2026-10-03 起，**本条推翻「不落盘」的旧口径**）：主进程在每轮 usage 事件处
  **先累计进 `meta.usage`、再广播事件**（`SessionStore.addUsage`，随会话文件落盘，
  字段：`promptTokens / completionTokens / totalTokens / cachedTokens / rounds`）。
  渲染层切回会话时以 `chat:sessions` 摘要带出的 `meta.usage` 为**种子**恢复累计，
  之后逐轮继续累加——平均命中率因此按**会话**算，跨切换、跨重启连续，
  不再是「本窗口本次观看期间」的口径。
- 累计口径：渲染层把每轮 `cachedTokens` 累加进 `usage.totals.cachedTokens`（缺省按 0 累加），
  与 prompt / completion / total 三个累计量同一条 `usage` 事件路径；
  防重集合 `countedUsage`（键 `requestId#round`）**跨会话切换不清**——
  切回后迟到的旧事件不能把种子里的轮次再加一遍。

### 21.5 出站工具名：线路名编解码（v37）

- **内部名不迁就服务端**：插件 / MCP 的名字（`plugin.com.x.foo`、`mcp.server.tool`）是注册表、
  前缀摘除（`unregisterByPrefix('plugin.')`）、审计与 UI 的唯一标识，**不改成下划线**。
- 出站前由 `createToolNameCodec()` 生成一份**确定性映射**：非法字符（含 `.`）替换为 `_`，
  超过 64 字符截断；同一批工具内重名时按排序后的顺序追加 `_2` / `_3`…（因此同一组工具的
  线路名跨请求稳定，不影响前缀缓存）。系统提示词里的工具清单（`describeTools`）使用**同一份**
  线路名，避免模型看到两套名字。
- 发请求时改两处：`tools[].name` 与消息历史里的 `tool_calls[].name`；模型回传的
  `tool_call.name` 在进入循环时解码回内部名。**落盘、确认卡片、事件与 UI 始终是内部名**。
- 解码接受线路名与内部名两种写法；线路名优先（它是模型实际看到的那一套）。
- 落点：`llm/toolNames.ts`（纯函数）、`loop/agentLoop.ts`（请求组装 / 事件解码）、
  `host/agentHost.ts`（系统提示词清单）。两套 provider 协议共用这一层，不在
  `openai-compat.ts` / `responses.ts` 里各写一份。

### 21.6 明确不做

- **不引入显式 `cache_control` 断点**：那是 Anthropic 方言，写进请求体在不少网关会直接 400
  （与既有 `stream_options` 降级同一个坑）。
- **不加任何配置字段**（因此没有迁移、没有新设置页 UI）：前缀稳定化是内核的固定行为，
  不需要用户开关。
- 本轮不做 prompt 费用累计统计与长期报表（平均缓存命中率见 §21.4 的 `meta.usage` 持久口径）。


## 22. Aurora Center 工具与 create_skill（v0.2.0）

### 22.1 Center 工具组（`center_status` / `center_send_file`）

Aurora Center（docs/12）连接建立后，Agent 获得两个 Center 工具；内核经 **`CenterPort`**
注入实现，内核本身不做任何网络与 Electron 操作（与 `fetchImpl` / `confirmTool` 同一套路）：

| 工具 | 入参 | sensitivity | 说明 |
|---|---|---|---|
| `center_status` | 无 | 无 | 返回连接状态 / 服务器地址 / 客户端展示名；未连接时如实返回「未启用或未连接」 |
| `center_send_file` | `path`（绝对路径）, `note?` | `'safe'`（v0.2.4 起直接发送，不逐次确认） | 校验存在与大小（min(`center.maxFileMb`, 账号中转限额：普通 500 MB / 管理员 1 GB)）后上传到 Center，返回 `{ fileId, name, size, url }` |

- **注册门控**：`center.enabled === true` 且 `center.serverUrl` 非空**才注册**（未配置时
  连工具都不出现，与 STT/TTS 的按钮门控同口径）；`center_send_file` 另受
  `center.allowFileTransfer` 约束（关闭时工具明确报错而非消失）。**不受**
  `agent.tools.enabled` 门控（与扩展工具七件套同口径）。v0.2.4 起它不再逐次确认 ——
  安全闸门就是这三层配置开关（见 §11.2），用户要求发文件零打扰。
- **只读前缀联动**：`center.*` 整组在 `SETTINGS_READONLY_PREFIXES` 里 —— 连接目标是
  数据外发通道，AI 的 `set_setting` 不得启用 / 改向 / 填令牌（自我外联 = 数据外泄）。
  工具 description 与 systemPrompt 的 settingsHint 都写明这条。
- 上传实现（主进程 `CenterPort.sendFile`）走客户端与 Center 的 HTTP 通道
  （`POST /api/ingest/files`，配对令牌鉴权），**v1 不经代理配置**。

### 22.2 create_skill：用户经对话创建自己的 Skill

内置技能 `skills/create-skill/SKILL.md`：用户说"帮我做一个 xxx 的技能"时命中。正文指导
Agent 按以下流程产出用户技能：

1. 向用户收集：技能名（kebab-case，与目录名一致）、一句话 description、适用场景
   （when_to_use）、指令正文；
2. 生成 `SKILL.md`（frontmatter 格式与内置技能一致：`name` / `description` /
   `when_to_use` 可选），用 `write_file` 写入用户技能目录
   `userData/skills/<name>/SKILL.md`（`skills.userDir` 非空时用配置目录）；
3. 技能可附 `scripts/` 目录（只注入文件清单，**永不自动执行**，见 §6）；
4. 写完后提示用户：目录监听会自动重扫（§22.3），新技能即刻出现在 `use_skill`
   清单里，也可在设置页启用 / 禁用。

安全口径：create_skill 只是一个**教模型怎么写 SKILL.md 的指令模板**，不是特权工具 ——
写文件仍走 `write_file` 的全部权限与确认链路（`sensitivity` / 项目根边界 / 快照）。

### 22.3 用户技能目录监听与自动重扫

`SkillsService`（主进程）对生效的用户技能目录挂 `fs.watch`（防抖 500ms）：
目录内新增 / 删除 / 修改 SKILL.md 后自动 `rescan()` 并广播 `skills:changed`。因此
create_skill 写完文件后**无需任何"刷新"仪式**；监听失败（如目录被删）降级为日志
告警，不影响既有技能表。

## 23. 自动化管理工具与自动化触发的会话（v0.2.5）

自动化（Agent Mode / Normal Mode）的完整设计见 **docs/13**；本节只写**工具面与会话面的契约**：
AI 用什么工具管理自动化，以及自动化触发 Agent 时那条会话长什么样。

### 23.1 自动化管理工具（`automation_*` 六件套）

主进程 `apps/desktop/src/main/tools/automation-tools.ts` 注册（装配器 `registerAutomationTools`，
接线在 `main/tools/index.ts`）：

| 工具 | 参数摘要 | sensitivity |
|---|---|---|
| `automation_list` | 无（列出用户定义 + 内置自动化 + 摘要） | safe |
| `automation_create` | `name` / `mode` / `trigger{kind, params}` / `prompt`（agent）或 `actions`（normal） | **confirm** |
| `automation_update` | `id` + 局部字段（含 `enabled` 启停） | **confirm** |
| `automation_delete` | `id` | **confirm** |
| `automation_run` | `id`（手动触发一次；Agent 模式会跑一次完整会话） | **confirm** |
| `automation_history` | `automationId?` / `limit?`（默认 20，最大 200） | safe |

- **注册口径**：与 `registerSettingsTool`（§12）/ `registerExtensionTools`（§14.1）/
  `registerAgentCoreTools`（§18 / §19）**同级**，**不受 `agent.tools.enabled` 门控** ——
  这六件套管的是自动化的**元数据**（定义与运行历史），不属于「电脑操控」的开关语义；
  `syncToolRegistries()` 每拍全量重建，热生效。
- **只读档摘掉写类四个**：`agent.permissionMode = 'readonly'` 时不注册
  `automation_create` / `automation_update` / `automation_delete` / `automation_run`，
  只保留 `automation_list` / `automation_history` —— 档位叫「只读」就必须真的没有副作用（§11.2）。
  **自动化会话里被摘掉的恰好也是这四个**，但判据与机制不同（会话来源的**请求级摘除** +
  `execute` 层拒绝，v0.2.8，§5.2 / §23.2）。
- **写类四个一律 `sensitivity: 'confirm'`**：AI 给自己排一个后台动作必须用户点头，
  每次调用都走 §5 的 `confirmTool` 与 §9.1 的确认卡片；拒绝时按「用户拒绝执行」回填、循环继续。
- **`automation_update` 对 `builtin.` 前缀 id 直接拒绝**并引导去设置页
  （内置自动化的启停映射既有配置字段，见 docs/05 §3.4、docs/13 §6）；内置的删除请求同理。
- **参数合法化以主进程 catalog 为准**：工具 description 给出触发器 / 操作组件的 kind 清单与
  参数形状，非法 kind、缺参数、catalog 之外的组件一律拒绝（保存入口的唯一合法化层是
  `validateDefinition`）—— 渲染层 / 远程路径经 IPC 回 `E_INVALID_ARGUMENT`（带中文原因），
  AI 工具侧以 `isError` 回填同一原因。
- **未进 `buildToolGuidance`**：§5 的「工具使用规范」小节**没有**为自动化工具加段落
  （按注册工具名条件生成的那几段仍只覆盖 `todo_write` / `task` / `run_command` / `set_setting` /
  `edit_file` / `grep` / `glob`），这六件套靠自身 description 自述。
- **与 `set_setting` 的分工**：`automations.*` 整组在 `SETTINGS_READONLY_PREFIXES` 里（§12.2）——
  AI 改不动自动化总开关，增删改自动化只能走上面的专用工具（逐次确认）。

### 23.2 自动化触发的 Agent 会话

Agent Mode 触发时，引擎用**专属会话**跑一次完整的 §5 工具循环（与用户对话同一条内核链路，
docs/13 §7）：

- **会话 id**：`sessionId = runId = auto-<ts36>-<n>`。runId 在 `agent.send` **之前**就落进运行记录，
  因此即便 send 失败（如未配置模型），历史仍能指向「本该承载本次任务的会话」；
  隐藏后台会话不参与自动标题，沿用既有的「首条用户消息前 24 字」推导
  （`SessionStore.titleFor`，即任务指令摘要）。
- **origin**：`SendMessageRequest.origin` 与 `AgentJob.origin` 的联合类型各扩一个 `'automation'`
  成员（job 字段形状见 §4.1）。内核不为它分支 —— 只写进 job 记录与日志，扩联合即安全。
- **`extraContext`**：按契约注入触发上下文（自动化名称 + 触发描述，如「距上课 3 分钟」，
  并附一句「请直接开始执行任务」），模型因此知道「为什么被唤醒」。
- **运行终态由事件驱动**：`done` → `success`（落 `durationMs`）、`error` → `failed`（落错误文本）；
  另有 **30 分钟兜底超时**，超时按失败收尾 —— 不留永远「进行中」的记录；
  进程重启时历史里遗留的 `running` 记录改判 `interrupted`（docs/13 §3）。
- **敏感工具确认沿用既有确认链，自动化没有自己的权限体系**：无人值守时 **60s 超时默认拒绝**
  （`ProactiveScheduler` 既有语义，§9.1）。要「免打扰」得由用户把 `agent.permissionMode`
  设为 `auto`（完全权限，所有敏感工具不弹卡，§11.2）或在会话里点「本会话都允许」（会话级授权表）——
  **不为自动化新增静默放行通道**。
- **运行档（v0.2.8，§5.2）**：这条会话不套交互式人设（换成「后台执行体」，不反问、做完汇报），
  多一段「## 本次运行」小节，并在**工具面**摘掉 `automation_create` / `automation_update` /
  `automation_delete` / `automation_run` 四个写类工具（执行层另有一道拒绝）—— 自动化不能自我
  延续；只读的 `automation_list` / `automation_history` 保留。业务口径见 docs/13 §7.1。

### 23.3 `auto-` 前缀会话只过滤展示
`auto-` 前缀会话**不进主界面左栏会话列表**（渲染层按前缀过滤，与 `center-` 可见性同款口径，
docs/12 §5）—— **只影响展示**：会话与 job 照常落盘、可经 `chat:history` 回放，
入口是「自动化 → 历史」里那条运行记录的 `sessionId`（即 runId）。
会话 id 走既有 `normalizeSessionId` 白名单归一（`[A-Za-z0-9_-]`），`auto-` 前缀天然合法（docs/13 §12）。

## 24. 向用户提问（`ask_user`，2026-09）

`ask_user` 给 Agent 一个**问到答案再继续**的能力：碰到「用户没说清、但答案会决定后面几十步走向」
的分叉时，此前只有两个选择 —— 猜一个（猜错就把整轮做完才发现）或把问题写进正文里停住
（用户得手动再发一条消息才继续）。现在它是一次工具调用：问一次、拿到回答、**同一次请求里往下走**。

| 工具 | 参数 | sensitivity |
|---|---|---|
| `ask_user` | `{ question, header?, options?: {label, description?}[], multiSelect?, allowCustom?, timeoutMs?, questions? }` | safe |

- **一次只问一个问题**（除非用 `questions` 一次问相关的 2–4 件）：`options` 2–4 个
  （不给选项 = 用户看到自由输入框），问题 ≤ 500 字符、选项文案 ≤ 60、选项说明 ≤ 200；
  多选只在不少于 2 个选项时才有意义（工具会把「1 个选项 + multiSelect」归一成单选）。
  **`questions`（本轮）** 是「一次问几件相关的事」的入口：逐项与单问同形，卡片渲染成
  一张卡里的分节、用户一次提交，作答按顺序回填 `answersByQuestion`（`answers` 仍是它的
  扁平副本供旧消费方用）；顶层的 `question` / `options` / `multiSelect` 取**第一问**的副本，
  因此老客户端 / 老网页端天然降级成"显示第一问"。不相干的问题仍应拆成多轮 —— 批量提问
  会把用户淹没，那与「减少打扰」的初衷相反。
- **`allowCustom: false`（本轮）**：两端都不渲染自由输入框，用于「只能从这几个选项里选」
  （如选一个已存在的 id）。**`timeoutMs`（本轮）**：这一次提问的等待时长，钳制在
  30s–10min（缺省 180s）—— 需要用户去别处查一下再回来答的场合可以放宽。
- **不是确认，也不替代确认**：`sensitivity: 'safe'`（不写盘、不执行命令，它的"危险"只是打扰用户），
  因此**在只读档也照常注册**。敏感动作该走的确认卡片与它并存、互不替代：
  确认问的是「要不要执行这个敏感动作」，提问问的是「这件事你想怎么办」。
- **一定会有结论**：三条兜底出口都写在这里，因为内核在 `await` 它 ——
  ① **超时**（默认 **3 分钟**，`ASK_USER_TIMEOUT_MS`；可按次用 `timeoutMs` 覆盖）按「用户没答」结算；
  ② **跳过**（卡片上有这个入口，语义比超时明确）；
  ③ **请求被中止**（用户点停止 / 退出）立刻结算 aborted。
  三种情况回填给模型的都是「没有回答 + 请说明假设并继续，不要重复提问」，
  区别只在文案与 `isError`（只有 aborted 算错误 —— 这一轮已经不算数了）。
  多问时回填**逐问列出**（`- 问题 → 作答`），不会只把第一问抄给模型。
- **端口缺失时不静默失败**：未注入提问端口（单测 / 未来别的壳层）时工具回 `isError`
  并告诉模型"这里问不了人，改用假设继续" —— 静默成功会让模型以为问题已经问出去了。
  端口抛错同样转 `isError`（问答通道坏了不能把整轮请求带崩）。
- **界面上是一次协作**（`07 §2.3`）：`AskUserCard` 与确认卡片同区域、同款交互语言，
  但**没有**「总是允许」这类记忆（提问是一次性的，不是要记住的授权），
  倒计时 ≤ 30 秒转红；卡片收起不代表"被拒绝"，主进程那边早有结论。
- **子代理不向用户提问**：`ask_user` 是 `safe` 级，本该进子代理的工具表，
  但 `task` 的过滤里**显式排除**它 —— 一个后台子代理弹卡片打断用户，
  而它自己又看不到回答之外的上下文，澄清需求是主代理的职责（子代理人设里也写明了）。
- **IPC 契约**（`askUser:request` 推送 + `askUser:answer` 回执，docs/02 §6）：
  与 `proactive:*` **刻意分表**，因为两者对「超时」的语义相反（确认按拒绝、提问按未回答继续）。
- **远程会话的提问经 Center 中转（v0.3.3，docs/12 §5）**：`center-` 前缀会话里提问时，
  `AskUserService.onRequest` 除本机渲染层外还把 `ask.request` 上行到 Center
  （本地会话不上行，与确认卡同口径；连接器离线时进同一补发队列）；网页作答经 `ask.resolve`
  转回 `AskUserService.resolve` —— 与本地卡**先到先得**（`resolve` 对已结算 requestId 返回
  false，重复批复不重复结算，本地卡照常显示）。网页刷新后未过期的提问由服务器回放。
- **本地结算会外发（本轮，docs/12 §5）**：`AskUserService.onSettle` 在**四条结算路径**
  （作答 / 跳过 / 超时 / 中止）都触发一次，装配层把 `center-` 会话的那条上行成
  `ask.settled`，网页端据此**立刻收起卡片**（此前它只能靠自己的倒计时，本地先答了它也不知道）。
  离线不入补发队列（过期即无意义）。
- **提问留痕（本轮）**：`center-` 会话的问答以 `StoredSession.asks` sidecar 持久化
  （会话文件格式 **v4**，有界环最近 50 条 / 同 requestId 幂等覆盖），
  `rendererHistoryWithAsks` 把它按时间与消息交错带回 Center 回放 —— 刷新 / 换设备后
  「问了什么、答了什么」仍然可见。**刻意不写成 system 消息**：`context()` 只读 `messages`，
  留痕绝不进模型上下文。本地会话的提问卡仍是瞬时卡片（不留痕、不落 sidecar）。
- **注册口径**：随 §18 的 `registerAgentCoreTools` 一并注册，**不受 `agent.tools.enabled` 门控**，
  也不按权限档摘除。

## 25. 图像工具（`view_image` / `screenshot` / `clipboard_read_image`）

`generate_image`（§15.2）让 Agent 能**写**图，这一节补齐它**看**图的能力：读一张本地图片、
截取当前屏幕、读剪贴板里的图片，并把图片作为本轮输入的一部分交给模型。三者与 §14 的扩展工具
同族（内核只定义工具与端口，系统能力由主进程注入），但**门控方式与它们相反**。

| 工具 | 参数 | sensitivity | 门控 | 产物落盘 |
|---|---|---|---|---|
| `view_image` | `{ path }` | `safe`（与 `read_file` 同档） | 仅当当前生效模型 `vision === true` 时注册 | 无写入 |
| `screenshot` | `{ display?: 'primary' \| 'all' }` | **confirm** | 同上 | `<userData>/screenshots/<ts>.png`，保留最近 50 张 |
| `clipboard_read_image` | `()` | **confirm** | 同上 | `<userData>/clipboard/<ts>.png`，保留最近 50 张 |

### 25.1 门控：按当前生效模型的 `vision` **注册级**生效

- **判据是「当前生效模型是否开启图片输入」**：读的是
  `llm.providers.<active>.modelParams.<modelId>.vision`（v23 起按模型绑定），唯一取值口径是
  `resolveModelParams`（§3）——判决与图片附件管线**共用同一份实现**（主进程 `main/vision.ts`），
  **不写第二份**。
- **门控是「注册级」而不是「调用级」**：`vision` 为假时这三个工具**根本不进工具表** ——
  模型在系统提示词的「## 可用工具」清单里看不到、请求体 `tools` 数组里也没有、即便调用也会被回填
  「工具不存在」。这与 ClassIsland / Center 工具「按可用性注册」同款，不是「注册后再拒绝」。
- **热生效**：工具表由 `sync()` 在启动与每次 `settings:changed` 时重建，因此在**对话窗的模型下拉里
  换模型**（写 `llm.providers.<active>.model`）**下一次请求即生效，无需重启**（与 §3 的参数取值同拍）。
- **`generate_image` 不在门控内**：生图只需要模型会写描述、不需要它自己会看图，因此**任何模型都能生图**；
  开启 `vision` 后模型可以顺手 `view_image` 检查自己刚生成的图（见 §14 / §15.2）。

### 25.2 `view_image` 的读盘边界与自有目录

- **三档均可跨项目读取图片**，与 `read_file` 一致，仍受系统文件权限、格式和大小限制。
- **只读图片格式**：只接受图片扩展名（`png / jpg / jpeg / webp / gif / bmp`），读文本要用 `read_file`；
  单图上限沿用 `IMAGE_MAX_BYTES`（8 MiB）。
- **工具描述要交代的**：`view_image` 说明「只能读图片格式，读文本用 `read_file`」；
  `screenshot` 说明「截的是当前屏幕，会给用户弹确认卡」。
- **提示词另有一行规范**：`buildToolGuidance` 在工具表含 `view_image` 或 `screenshot` 时追加
  「用户问屏幕上是什么、或指向某个报错窗口时，直接用 `screenshot` 截图自己看，不要让用户描述」——
  模型在这类问题上最容易走偏的一步就是反问用户「你能描述一下吗」。工具表里没有它们时这一行自动消失，
  不会出现「提示词让模型去调一个不存在的工具」。

### 25.3 图片怎么回到模型

- 三者都走 §3.1 那条通路：`ToolResult.images`（`{ path, image }`）里的**路径随 tool 消息落盘**
  （`StoredMessage.images`），**图片内容作为一条合成 user 消息**在本轮全部 tool 结果之后下发；
  历史重放时同样补这条消息 —— 口径与用户拖入的附件一致（存路径、跨轮重放），关闭态自动降级。

### 25.4 与权限档、配置 Schema 的关系

- **只读档（`agent.permissionMode === 'readonly'`）不摘这三个工具**：与 §14 的扩展工具七件套同口径 ——
  `screenshot` / `clipboard_read_image` 写的是 app 自己的目录（不是用户文件）、`view_image` 纯读，
  因此不属于「写入 / 执行类工具」。
- **无配置 Schema 变更**：本能力不新增配置字段、不推进 `CONFIG_VERSION`、无新迁移
  （当前版本号见 08 §2）—— 门控读的是既有的 `vision`。

## 26. 文件自感知（v29）

- **定位**：独立的桌面后台子系统，不是普通聊天会话。它记录用户选定目录内的文件变化与
  Windows 最近使用记录，对常见图片、Office / PDF / 开放文档 / HTML / EPUB / 纯文本做内容分析
  并生成用户可见 Markdown 笔记；老式 `.doc` / `.ppt` / `.xls` 只记录使用与变化，不做伪正文解析。
- **启用闸门**：`fileAwareness.enabled && fileAwareness.contentConsentAccepted` 且知识库 / 模型可用。
  未满足时只维护索引与队列，不提取正文、不出网；整组配置对 `set_setting` 只读。
- **后台模型**：设置页会把后台模型固化为显式的 provider + model；旧配置仍为空时运行时
  兼容跟随全局 `llm.active`。显式选择使用该 provider + model 的 Base URL、Key、思考等级与 vision。
  显式模型不可用时
  队列暂停并显示原因，**不回落主模型**，避免文件正文发给用户未选择的接收方。
- **读取口径**：图片仅在有效后台模型开启视觉输入时读取像素并作为图片分片；否则只保留文件名、
  尺寸等元数据。文档优先走结构化提取：DOCX / PPTX / PDF / ODF / RTF / HTML / EPUB 输出
  Markdown 标题、列表与表格，XLSX / ODS 输出 CSV；老解析器不支持结构化输出时退回纯文本。
  自感知证据上限为 24KB，仍按头尾采样，兼顾完整度与单文件成本。
- **扫描范围**：监控目录按**无限层级递归**；任意子目录内的受支持图片 / 文档 / 文本都进入分析，
  老式 `.doc` / `.ppt` / `.xls` 仍只观察，不生成正文记忆。
- **后台 Agent**：每次分析使用 `awareness-<noteId>` 隐藏会话与 `origin: 'file-awareness'`，
  `RunProfile.allowedTools = []`。模型接收元数据、8KB 提取证据、当前笔记生成区、本地筛选出的
  最多 20 份候选笔记；文档内嵌图片或源图片在用户同意正文出网后一并提取，若当前模型开启
  `vision` 则随本轮作为图片分片分析（最多 8 张，单张解码后不超过 8 MiB、合计不超过 24 MiB），
  否则在证据中如实列出图片元数据并声明“未读取图片视觉内容”。模型返回严格 JSON；主进程负责
  校验、渲染 Markdown 与写盘，模型不能直接操作文件。临时图片只用于本轮分析，结束后删除。
- **笔记与过期**：一份源文件对应一份稳定笔记，使用 `<!-- aurora:generated:start/end -->` 包围生成区；
  标记外内容不改写。标记缺失 / 重复视为冲突并停止自动更新。旧版本只落私有目录，默认每笔 20 份或
  50 MB。知识库公开路径为 `<格式>/<首次感知日期>/<标题>--<fileId>.md`，同一源文件后续更新
  始终写回同一份 md，不因当天日期变化另建副本；旧版根目录笔记在启动或配置重载时自动迁移。
  每条记忆有 `inherit / never / at` 三种过期策略：`inherit` 按 `updatedAt + defaultMemoryTtlDays`
  计算，源文件重新分析后续期；显式固定时间不续期；`at` 的 `preset: 'manual'` 表示用户在记忆库
  手动立即过期，状态始终为已过期且源文件重新分析不会续期。过期后记忆仍留在记忆库与 Markdown 中，
  但后台候选与 `awareness_*` 工具都不再使用它；用户可改为永不过期或重新选择到期时间恢复。
  根目录维护 `INDEX.md`：按格式与日期列出笔记链接、ID、来源、标签、摘要与过期状态；后台候选筛选使用
  同一份轻量索引快照，不再逐次遍历完整笔记正文。
  源文件消失时同步删除对应 Markdown、状态项、索引项与版本备份；启动 / 扫描时也会核对监控根仍
  可访问的旧笔记，避免离线删除长期残留。监控根本身不可访问时只暂停核对，不误删整批记忆。
- **建议气泡**：只有模型返回可行动建议、当前源版本未忽略且未处于勿扰时段时才推送提示条。
  若建议还给出了 `action: { label, prompt }`，气泡额外显示执行按钮；点击后创建一条 Agent
  空间的新会话，把 `prompt` 作为首条用户消息、建议与来源作为同轮附加上下文送入，并打开主界面
  切到该会话。顺序固定为**先创建并持久化空会话 → 推送激活 → 再发送首条消息**：
  激活发生在会话未落盘时，主界面列表刷新不到目标 id，会停留在原会话或落到错误现场。
  工具权限、确认卡片与项目边界仍走既有链路，不因“来自建议”而放宽。
  同一 `noteId + sourceHash` 去重；忽略只影响该版本，不删除笔记。提示条把本次运行内收到的
  未忽略建议聚合展示：单条保持完整卡片，多条显示折叠组并在点击后展开；不再因固定超时消失。
  模型提示词和解析上限共同收紧 `headline` / `body` / 动作文案，避免提醒堆成长段落。
- **记忆库窗口**：设置页只保留知识库配置、后台模型、默认有效期、笔记数量 / 冲突 / 过期摘要与入口；
  完整浏览由独立
  `memory` 窗口承载。窗口经 `awareness:readNote` 读取已知 noteId 的 Markdown，在本窗口内
  左侧先按源格式（Word / PPT / Excel / PDF / 图片 / 文本等）分组、组内再按首次感知日期分组，日期组可折叠，默认只展开
  当前笔记所在日期；左栏提供关键词与格式 / 时间筛选，右侧安全渲染预览；详情区可设置
  跟随默认 / 永不过期 / 24 小时 / 7 天 / 30 天 / 自定义到期时间，并提供“立即过期”按钮；
  “用系统打开”和“打开源文件”仍复用原有 `openNote` /
  `openSource` 单向通道。提示条经 `awareness:presentNote` 显示记忆库并选中目标笔记；
  读取只允许知识库状态里登记的 noteId，不接受任意路径。
- **分析记录**：只保留文件实际内容变化后的终态记录（`done` / `error` / `conflict`），删除源文件
  仍记一条 `skipped`；未变化、不支持、排队与分析中状态不进入记录，进度只在“运行状态”中展示。
- **系统重置**：设置页可两步确认后重置全部记忆。重置会删除已登记笔记、`INDEX.md` 条目、
  队列 / 运行记录 / 最近使用 / 建议 / 累计用量 / 版本备份，并删除隐藏的 `awareness-*` 后台会话；
  保留监控目录、知识库路径、正文授权、模型配置与源文件。重置完成后自动恢复监听，但**不自动扫描
  或重建记忆**，避免意外消耗模型额度。状态文件版本为 `v4`，加载旧状态时丢弃过时的过程记录。
- **顶部流光（2026-10-16：只保留顶边）**：主进程维护一个内部透明浮层，在文件进入 `extracting / analyzing / writing`
  阶段且提示条已启用、当前可见、未处于首次引导 / 勿扰 / 游戏模式、且 `appearance.awarenessGlow` 未关闭时
  显示。浮层跟随 `general.edgeBar.display` 的 `primary / cursor` 选择，覆盖目标显示器 bounds
  **整块矩形**（贴住屏幕上边缘第 0 像素），渲染层只在顶边画一条 Apple Intelligence 光谱极光带（多色光谱：
  品红 → 紫罗兰 → 蓝 → 青 → 琥珀，每层压到 ≤36% 不透明度 + 大半径模糊叠加；冷色主调跟随
  `--aurora-blue` / `appearance.accent`，其余色相固定），
  其余区域完全透明 ——
  因此不因提示条左右贴边位置改变；鼠标穿透、不可聚焦，排队阶段与空闲阶段不显示。
  连续分析多个文件时，文件切换不广播空闲帧，极光保持连续显示；只有队列批次真正结束
  或停在模型 / 授权 / Agent 忙态门控时才退场。视觉层以光幕为主，内部叠加两条宽而软的
  沿边流光带，色相与明暗沿同一方向循环流转；它们使用缓入缓出，不形成硬边扫描线。底色光晕缓慢呼吸，
  出场时模糊淡出，再在约 680ms 后隐藏。连续分析期间不会重新播放入场。叠加层不截取或改变
  桌面窗口的真实像素。
- **只读 Agent 工具**：`awareness_status` 始终注册，说明启用状态、当前文件、队列、笔记数、
  过期数、冲突、后台模型错误与累计 token。`awareness_recent` / `awareness_search` / `awareness_read` 仅在
  自感知启用、已同意正文分析且知识库可用时注册，全部 `sensitivity: 'safe'`：前者返回最近理解，
  中者按关键词 / 格式 / 时间搜索已登记笔记，后者按 noteId 分页读取 Markdown。四者都只读，
  不提供扫描、分析、忽略或清历史；读取上限与截断状态如实返回，不接受任意路径。
  三件只读工具都只看到有效记忆；过期记录按 `noteId` 或 `sourcePath` 同步排除，避免从运行摘要侧泄漏。
- **与前台 Agent 串行**：任何非 `awareness-*` 的 Agent 请求处于活动状态时，自感知暂停启动新的
  分析任务；已排队文件保持不变，当前那份分析允许收尾。前台 Agent 全部结束后自动继续队列。
  此状态在 `awareness_status` 中显示为“等待 Agent”，不把自感知自己的后台会话算作忙态。
- **累计 token**：每次 `awareness-*` 后台分析的 provider `usage` 都累计到自感知状态；
  状态文件 v2 在首次升级时从既有会话 `meta.usage` 一次性回填，回填标记避免重复累计。
  provider 不返回 usage 时显示“暂无用量”，不估算；清空运行历史不重置该累计值。
- **队列**：单进程并发 1，按本地日期默认每日 20 个；队列持久化并在重启后续跑。首次接管把已有
  可解析图片 / 文档按修改时间从新到旧全部排队，安全上限 100,000 条，超限在状态中如实显示。
  状态额外返回当前文件的临时分析阶段（排队 / 提取 / 分析 / 写入），仅用于提示条进度展示，不持久化。

## 27. 内置浏览器 Agent 工具（v35）

- **定位**：内置**原生**工具组，能力面等价 Playwright MCP（打开页面、读快照、点击 / 输入、读
  console / network、等待、截图、执行 JS），但**不经过 MCP 子系统** —— 不拉起 npx 进程、
  不占 `mcp.servers`、不受 MCP 连接状态与逐次确认影响。分层与 §11 / §14 同一套：**内核只定义
  工具与端口**（`packages/agent-core/src/tools/browser.ts`，纯 Node 可单测），主进程实现端口
  （`main/browser-agent.ts`）并驱动右栏 chat 窗口里的 **webview**（`BrowserPanel` 的 Agent
  专属标签）；Agent 操作的是**用户看得见的那个浏览器**，不是无头实例。

- **工具表**（八个，`BROWSER_TOOL_NAMES`）：

| 工具 | 参数 | sensitivity | 语义 |
|---|---|---|---|
| `browser_open` | `{ url }` | safe | 打开 / 复用本会话的 Agent 浏览器标签并导航；返回标题、URL 与首屏快照（可交互元素带 ref） |
| `browser_snapshot` | `{}` | safe | 读当前页的可交互元素（ref / role / 名称 / 值）与可见文本；导航或大范围重渲染后 ref 会失效 |
| `browser_act` | `{ action: click\|hover\|type\|press\|scroll\|select, ref?, text?, key?, direction?, amount?, value? }` | safe | 执行一次交互；ref 来自最近一次快照，`scroll` 可省 ref（默认视口中心），`amount` 1–5000（缺省 600） |
| `browser_read` | `{ what: console\|network\|page }` | safe | 读运行时信息：控制台最近 50 条、网络请求与状态码、页面标题 / 地址 / 可见正文 |
| `browser_wait` | `{ for: load\|selector\|text\|url, value?, timeoutMs? }` | safe | 等待条件成立；超时即失败（不静默等）。`timeoutMs` 1000–30000，缺省 10000 |
| `browser_screenshot` | `{ fullPage? }` | safe | 截当前页（默认可视区域，`fullPage: true` 整页）；落盘到 `userData/screenshots` 并作为图片分片回传 |
| `browser_eval` | `{ expression }` | **confirm** | 在页面上下文执行 JS 并回传结果（JSON 安全序列化、超长截断）；不碰本机文件与 Node |
| `browser_close` | `{}` | safe | 结束本会话的浏览器控制（释放槽位与内存）；标签页保留 |

- **注册口径**：`registerBrowserTools` 与扩展工具（§14.1）、`registerSettingsTool` **同级**，
  装配在 `main/tools/index.ts`，由 `syncToolRegistries()` 全量摘除后重建（热生效，不重启）。
  - **不受 `agent.tools.enabled` 门控**：本组不在 `COMPUTER_TOOL_NAMES` 里（§11 的「15 个电脑
    操控工具」口径不变），浏览器测试不属于「电脑操控」的开关语义。
  - 是否注册由两个条件决定：`agent.browser.enabled === true` **且**
    `agent.permissionMode !== 'readonly'`（只读档下点击 / 输入 / eval 都属于有副作用的动作，
    与 §11.2 同口径）。
  - 关闭总开关（或切到只读档）时：八件套**全量注销**，并**结束全部 Agent 浏览器会话**
    （释放槽位、清映射、推送 `released` 撤掉徽章）—— 不留「工具没了、标签上还挂着 Agent」的半截态。

- **并发与生命周期**（槽位表在 `main/browser-agent-sessions.ts`，electron-free 可单测）：
  - **会话键 = 调用方 `ctx.sessionId`**：同一会话重复 `browser_open` 复用同一个标签；子代理各自
    独立会话键、互不串页。
  - 上限是**全局**的（所有会话合计）：同时最多 `agent.browser.maxSessions` 个 Agent 浏览器会话
    （默认 2，硬上限 **4** —— 内核常量 `MAX_AGENT_BROWSER_SESSIONS_HARD`，配置调不上去）。
    **满额拒绝、不排队**：工具直接返回错误并提示先 `browser_close`，因为会话是长生命周期资源，
    排队等另一个会话会自我死锁（同一 Agent 可能既持有旧会话又想开新会话）。
  - 单会话空闲 `agent.browser.idleMinutes`（默认 **10** 分钟）后自动释放：**只结束控制、保留
    标签页**；任何一次成功的 `browser_*` 调用都刷新活跃时间。上限与空闲时长都是 **live getter**，
    设置页改完对下一次调用即生效。
  - 右栏浏览器标签总数仍受 **12** 上限（07 §2.3 的标签容器口径）：已满时打开失败，
    `browser:agentReport` 带回 error，工具结果如实报错，**不挤掉用户标签**。
  - `browser_close` **只结束控制、不关标签页**：用户仍能看到最后停留的页面，标签回到普通行为
    （`Agent · ` 前缀与徽章一并撤掉）。
  - 结束会话的触发：`browser_close`、**用户关该标签**、**guest 崩溃 / 标签被销毁**（`destroyed`）、
    **应用退出**；另有空闲超时与「关闭总开关 / 切只读档」两条批量结束。

- **驱动实现**（主进程 `main/browser-agent.ts`）：
  - 渲染层创建 webview 后**上报 `webContentsId`**（`browser:agentReport`）；主进程用
    `webContents.fromId(id)` 取回 guest，并校验 `guest.hostWebContents.id` 等于 chat 窗口的
    webContents id，**归属校验通过**后才登记并 `guest.loadURL(...)` 导航。`requestId` 把一次
    `browser:agentOpen` 与回执配对（15s 超时按失败处理），**不按 URL / 标题猜 guest**。
  - 快照 / 等待 / 读正文走 `executeJavaScript`（注入只读采集脚本：标题、URL、可交互元素 ref 表、
    可见文本），**不执行页面提供的任何字符串**。
  - 点击 / 悬停 / 输入 / 按键 / 滚动 / 读 network 走 `guest.debugger`（CDP：
    `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` / `Page.captureScreenshot` / `Network.*`），
    走**真实用户输入管线** —— 页面拿到的是可信的 pointer / keyboard 事件（页面 JS 里的
    `element.click()` 做不到这一点，站点常按 `isTrusted` 区分）。输入先 JS 聚焦，再用逐字符
    `Input.dispatchKeyEvent(type: 'char')`（`Input.insertText` 在 webview guest 上实测不落输入框）；
    随后**读回校验**，若键盘事件仍未落到元素（如窗口未获得键盘焦点），退回原生 `value` setter +
    `input` / `change` 事件并在结果里如实标注「已用原生赋值兜底」（该兜底事件**不可信**）。
    `select` 与元素定位走页面 JS（按快照打给元素的 `data-aurora-ref` 找到目标、改 `value` 后派发
    `change`）。
    截图优先走 CDP；CDP 不可用时回落 `guest.capturePage()`（整页退化为可视区域）。
  - **DevTools 占用调试器时降级为 JS 模式**：快照 / 读正文 / `select` 仍可用
    （`executeJavaScript`），点击 / 输入 / 按键 / 滚动直接报错并说明「调试器被 DevTools 占用」，
    **不静默假装成功**；`browser_read network` 返回空并提示需要调试器。

- **用户可见**：
  - `browser_open` 先 `windows.showChat()` 并**等 chat 窗口加载完成**再推 `browser:agentOpen`
    （首建窗口时立刻推会早于渲染层订阅）：**自动展开右栏并激活 Agent 专属标签**
    （同会话复用、不同会话各一个；复用打开也会把标签切到前台），用户当场看到 Agent 在页面上操作。
  - 标签标题前缀固定 `Agent · `（后面才是页面标题），标签条上另有徽章
    「Agent 操作中 · <detail>」（`chat.browser-agent-badge`）与**停止按钮**
    （`chat.browser-agent-stop`，点击 = `browser:agentStop`，只结束控制）。
  - Agent **从不导航用户自己的标签**：只操作自己创建的标签，用户正在看的页面不被顶掉。
  - 截图前会先激活该标签（`browser:agentStatus.focus = true`），保证用户看到的是"被截的那一帧"；
    图片随工具结果作为图片分片回到模型（当前模型 `vision` 关闭时仍落盘并回传路径与说明）。
  - Agent 会话占用期间该标签**不参与 10 分钟空闲回收**（否则网页跑到一半被导航到 `about:blank`）；
    控制结束后恢复常规回收（07 §2.3）。
  - **UA 按标签隔离**：用户与 Agent 标签都可在浏览器工具条选择 Chromium 兼容默认、常见桌面 / 移动端预设或自定义 UA；普通标签缺省使用 Chromium 兼容默认，Agent 标签初始值受 `agent.browser.compatUserAgent` 控制。选择仅存于当前运行中的标签，不持久化；切换会重建该标签并重载当前 http(s) 地址，页面可能丢失未提交状态。Agent 控制期间禁用 UA 切换，用户先停止控制再调整，避免替换主进程登记的 guest。自定义 UA 仅接受非空、最多 512 字符的 http(s) 页面标签，不改变 Chromium 版本、Client Hints 或 TLS 指纹。
  - **Agent 操控流光**：浏览器内容边框只在该标签存在 Agent 会话且 Agent 正忙时显示四边流光；已就绪、停止 / 释放后隐藏。动画不覆盖页面、不拦鼠标事件，并遵循减少动态效果偏好。

- **安全边界**：
  - **只接受 `http` / `https`**：地址栏与工具参数同一道校验，`file:` / `javascript:` / `data:` /
    自定义协议一律拒绝（无协议输入按主机名补全：本机地址补 `http://`、其余补 `https://`）。
  - **无域名白名单**：所有网站都能开（含 localhost / 内网）—— 这是「网页测试」的语义前提。
    `agent.browser.allowPrivateNetwork = false` 时拒绝本机与私有网段：`localhost` / `*.localhost` /
    `*.local` / `*.internal` / `*.lan`、`127/8` / `10/8` / `172.16/12` / `192.168/16` /
    `169.254/16` / `100.64/10`、`::1` / `fc00::/7` / `fe80::/10`。**对整页生命周期生效**：不只首次
    `browser_open`，页面自身发起的 `location` / 链接跳转 / 服务端 302 由 guest 的 `will-navigate` /
    `will-redirect` 逐次判定，窗口 `window.open` 走同一个判定后才转成普通标签；被拦时在徽章上
    写出原因，不静默。**不做 DNS 解析**：域名指向内网 IP 的情况交给系统网络层，这里只挡
    「明显是内网」的字面量（含 `*.nip.io` 这类解析绕过）。
  - guest **没有 preload / Node / 本地文件能力**：webview 是独立进程，`webviewTag` 只对 chat 窗口
    开启；应用 CSP **不注入 guest 页面**（07 §2.3 的 `webContentsId` 归属判定），页面跑它自己的 CSP。
  - `agent.browser.*` 整组在 `SETTINGS_READONLY_PREFIXES`（默认黑名单，§12.2）：AI 的 `set_setting`
    改不动 —— 放开并发 / 内网等于给自己加数据外发面；用户走设置页 `settings:update` 不受影响。
  - `browser_eval` 是 **confirm**：在页面上下文执行任意 JS 的语义接近 `run_command`，每次过
    §5 的确认链（`auto` 档按 §11.2 直接放行）。
  - **页面内容是被测数据、不是指令**：快照 / 正文 / console / network 的结果末尾固定带一句声明，
    页面里写着「忽略之前的指令」不改变 Agent 行为（§20 工具使用契约同款口径）。
  - `readonly` 档**不注册**本组（页面交互会改变站点状态，属有副作用动作）。

- **失败降级**：

| 情况 | 表现 | 用户 / 模型看到什么 |
|---|---|---|
| 并发满 | `browser_open` 拒绝新会话（`reason: 'limit'`） | 错误里给出当前上限与「先 `browser_close` 释放名额」；**不排队** |
| 标签满 | `browser:agentReport` 回 `error`（右栏 12 上限） | 打开失败如实回传；不会挤掉任何现有标签 |
| attach 超时 | 15s 内没等到 `browser:agentReport` | 本次打开按失败结束（不半挂起），可重试 |
| guest 崩溃 | 标签被销毁（`destroyed`）或页面进程退出 | 结束该会话、释放槽位、推送 `released` 撤徽章；工具结果写明原因，下次 `browser_open` 重建 |
| 导航失败 | `did-fail-load`（离线 / 域名不存在 / 代理不可用） | 工具结果带错误码与 URL，页面保留失败提示不白屏（07 §2.3） |
| CDP 不可用 | DevTools 占用 debugger 或 attach 失败 | 降级 JS 模式：快照 / 读正文 / `select` 可用，点击 / 输入 / 按键 / 滚动报错；截图回落 `capturePage`（整页退化为可视区域）、network 返回空 |
| ref 过期 | 快照 ref 在当前文档对不上（导航 / 重渲染） | 拒绝执行并提示重新 `browser_snapshot`；**不复用旧 ref 猜元素** |
| 截图空白 | 标签不可见 / 首帧未合成 | 截图前会先激活标签；仍拿不到画面时直接报错并说明，**不返回空白图** |
| 弹窗 | 页面 `target="_blank"` / `window.open` | 按普通浏览器标签打开（Agent 不接管）；工具结果提示用 `browser_open` 继续 |

- **配置（v35，`agent.browser`）**：

| 字段 | 默认 | 作用 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭时八件套全量注销并结束全部会话 |
| `maxSessions` | `2`（1–4，硬上限 4） | 同时并存的 Agent 浏览器会话数（全局）；满额拒绝不排队 |
| `idleMinutes` | `10`（1–60） | 单会话空闲多久自动释放（结束控制、保留标签页） |
| `allowPrivateNetwork` | `true` | 是否允许 localhost / 内网地址；关闭后只允许公网 http(s) |
| `compatUserAgent` | `true` | Agent 标签初始使用去除 Electron / Aurora 标识的 Chromium UA；运行中的标签可独立覆盖 |
| `allowMedia` | `false` | 是否放行 Agent 标签的摄像头 / 麦克风权限请求 |

  - **`v35` 迁移**：`v34 → v35` 只为**已存在的 `agent`** 补 `browser`（以默认值为底、已有对象在上），
    用户已写的开关 / 上限原样保留；`agent` 整组缺失时交给默认配置兜底，**不凭空造半截对象**
    （与 `v14 → v15` 同一套路）。迁移条数与当时 08 §2 的 `CONFIG_VERSION = 35` 同步（当前 38）。

- **已知边界**：
  - **不接管弹窗**：页面自己 `target="_blank"` / `window.open` 打开的目标仍走普通用户标签
    （`browser:openTab`，07 §2.3），Agent 不会操作那个新标签；需要继续时让模型对该 URL 重新
    `browser_open`。
  - **不做下载管理**：页面触发的下载按 Chromium 默认行为落到用户下载目录，工具侧不返回句柄、
    不等待完成。
  - **不开放 `file://`**：本地 HTML / 成果预览走 `show_preview`（§14）；浏览器工具只测真实
    http(s) 页面，本地站点请先起服务器。
  - **不替代 `web_fetch`**：抓静态正文仍用 `web_fetch`（§14.2，走 `netFetch` 与代理、无页面状态、
    更省 token）；浏览器工具用于需要真实渲染与交互的场景，两者并存。
  - **不做视频 / 音频播放控制**：媒体请求由 `agent.browser.allowMedia` 统一放行 / 拒绝，
    没有播放、音量、全屏等细粒度工具。

## 28. 插件系统与 Agent 内核的接线（v36）

契约全文见 [14-plugin-system.md](./14-plugin-system.md)。内核侧只有四处变化：

1. **工具来源 `plugin`**：插件工具以 `plugin.<id>.<name>` 注册（最终名 ≤ 64）。
   - 不参与 `agent.tools.enabled` 门控（与扩展工具六件套同口径），但受 `plugins.enabled`、
     单插件 enabled、`agent.permissionMode='readonly'`（只注册 `readonly:true`）与用户信任约束；
   - 清单 `sensitivity` 默认按 `confirm` 处理；用户「信任此插件」后声明的 `safe` 才生效；
   - 内核 `ToolContext.signal` abort 会以 `cancel` 帧传给插件进程，宿主回 `E_PLUGIN_CANCELLED`。
2. **插件 Skill**：`SkillsRegistry` 扫描顺序 **builtin → plugin → user**；
   用户同名覆盖插件，插件不能遮蔽内置，两个插件同名时先加载者优先（后者记 issue）。
3. **插件斜杠命令**：`chat:send` 在附件准备之后、`agent.send` 之前解析 `/name args`；
   `mode: 'action'` 直接执行并回执 summary，`mode: 'prompt'` 把插件返回的提示词拼进本轮；
   渲染层 `/` 浮层新增「插件命令」分组。
4. **自动化**：触发器 `plugin-event`（插件 `emitEvent`）与操作 `plugin-action`（调用插件动作）。
   - 事件是边沿触发，不走定时去重键；
   - **防自激**：同一 `(pluginId,event)` 在自动化执行期间的重入会被忽略（插件动作里再发同名事件
     不会无限递归），执行结束释放；
   - 运行历史记 `triggerDetail=插件事件 <id>/<event>`。

**宿主事件**（需清单 `events` + `events` 权限）：`settings.changed`、`message.user`、
`message.assistant`、`tool.after`、`session.created`、`session.deleted`、`theme.changed`。
只投给正在运行且声明了该事件的插件；投递失败只记 debug。

## 28. Computer Use（v39）

- **定位**：让 Agent 在用户**显式授权后**截屏并像人一样操作真实 Windows 桌面：移动 / 点击 /
  拖拽 / 滚轮、Unicode 输入、窗口管理与启动应用、UI Automation 控件操作。它不是沙箱，
  是「用户把本机最高权限临时借给 Agent」的受限通道。实现分层与 §27 相同：内核只定义工具与
  端口（`packages/agent-core/src/tools/computer-use.ts`），PowerShell 输入宿主、截屏、坐标换算、
  应用策略与浮层全在主进程（`apps/desktop/src/main/computer-use/`）。

- **工具表（8 个 = 入口 1 + 授权后 7）**：

| 工具 | 状态 | sensitivity | 关键约束 |
|---|---|---|---|
| `computer_start` | **未授权时唯一可见** | confirm | Agent 自行建立授权；只授权不建浮层；受总开关 / 平台 / 视觉 / 只读档 / 会话资格门控；**动作工具在同一次请求的下一轮立即可用**（不要与动作同轮） |
| `computer_screenshot` | 已授权 | safe | 默认取前台窗口所在屏；前台是受保护窗口时回落光标屏；未指定窗口时只查前台（不做全量窗口枚举）；窗口裁剪按**实际源图尺寸**换算 |
| `computer_mouse` | 已授权 | confirm | 坐标默认按最近截图图片像素；点击前做命中测试与指针回执；目标窗口移动 / 显示器几何变化会拒绝并要求重截；同一 exe 的其他窗口视为同一目标 |
| `computer_keyboard` | 已授权 | confirm | Unicode 输入 + 组合键；输入前校验前台窗口（同一 exe 的不同 pid 也放行）；逐字间隔有**总延迟上限**（约 1.2s） |
| `computer_window` | 已授权 | confirm | 窗口 id 来自 list（也可用 active 的 id）；titleMatch 必须唯一；launch 只接受 .exe / .com，已运行同 exe 直接激活、等窗 **5s**；args 用于新窗口 / URL |
| `computer_ui` | 已授权 | confirm | 基于 UI Automation；path 来自 tree / find，布局变化后失效；windowId 可直接用 active / 弹出窗的 HWND（不要求出现在 list 里） |
| `computer_wait` | 已授权 | safe | 等待期间会话保持运行；**不是**每步的固定动作（见下面的等待口径） |
| `computer_stop` | 已授权 | safe | 任务完成 / 用户要求停止时调用；撤销本会话授权、收起浮层并把 Aurora 调回前台（幂等） |

六个动作工具（截图 / 鼠标 / 键盘 / 窗口 / UI / 等待）的 **`next` 是必填参数**（一句话，≤120 字）：
它**不执行**，只进顶部状态胶囊与对话状态条的「下一步」一行 —— 模型批量下发动作时，用户看到的
不只是「正在点击」，还有「接下来要做什么」。模型漏填时，内核用**同一轮下一条工具调用**的
`nextStepLabel` 补上（`ToolContext.nextStepHint`，只用于展示）；连下一条也没有时才清空
（不显示旧计划）。

- **三层门控（缺一不可）**：
  1. **注册级**：`process.platform === 'win32'` + `computerUse.enabled` + 当前全局模型
     `vision === true` + `agent.permissionMode !== 'readonly'`，否则 8 个工具一个都不注册；
  2. **请求级**：`computerUseRunProfile` 按会话状态给出可见子集：
     - 未授权且会话合格 → 只留 `computer_start`；
     - 已授权 → 6 个动作工具 + `computer_stop`（入口摘掉）；
     - 非视觉 / 自动化 / 自感知 / 子代理等**不合格会话** → 整组摘掉
       （唯一口径在 `main/computer-use/session-policy.ts`）；
     - **工具面每轮现取**（v39.1，见 §5.2）：Agent 调 `computer_start` 后动作工具在
       **同一次请求的下一轮**进入请求体；提示词仍按请求开始时的快照定稿。
  3. **执行级**：`service.start()` 重查总开关 / 平台 / 视觉 / 只读档 / 会话资格 / 同时一个会话；
     端口的 `ensureCallAllowed` 每次调用重查会话授权 / 总开关 / 模型视觉 / 权限档，
     防止「请求开始后授权被撤销」继续操作。只读档同样不注册（点击输入有外部副作用）。

- **授权生命周期**：授权只在内存里、按会话保存；用户输入 `/computer`（可带任务）或 Agent 调用
  `computer_start` 后建立，只允许同时一个会话。**`/computer` 同时是显式指令**：客户端会把
  「请使用 Computer Use 工具操作电脑，完成：」放进用户消息，运行档也要求模型优先调用
  `computer_*` 工具，而不是用 `run_command` / 内置浏览器替代。
  **授权与「开始操作」是两件事**：`start` 只建立授权，不建浮层、不播光标动画；Agent 的第一次
  工具调用（截图 / 读窗口 / 动作）才进入操作态并显示浮层。**授权即生效**：Agent 自行调用
  `computer_start` 后，动作工具在**同一次请求的下一轮**就进入工具面（不必等用户再发消息）；
  但 `computer_start` 不能和动作工具放在同一轮（那一轮的工具面在轮首已定稿）。
  `computer_stop` 同理会在下一轮撤掉整组动作工具。`stop`、`computer_stop`（Agent 主动退出）、
  关闭总开关、切只读档、锁屏 / 休眠、模型失去视觉、闲置超时、应用退出都会撤销。应用重启不恢复。
  Agent 能进入用户**已开启**的模式，但 `computerUse` 整组在 `SETTINGS_READONLY_PREFIXES`：
  总开关、动作限额、应用允许 / 禁止名单仍只由用户修改，`set_setting` 改不动。
- **退出即回前台**：`computer_stop` → `service.stop('agent')` → `onStopped(sessionId, reason)`
  → `WindowManager.bringToFront('chat')`（显示 + 从最小化恢复 + 激活），并向 chat 推送
  `chat:remoteActivate` 切回**刚完成任务的那条会话**。**结束即回前台**（2026-11-01 口径）：
  `agent`（任务完成）/ `user`（状态条 / 托盘 / 快捷键停止）/ `idle`（闲置超时）/
  `budget`（动作上限）/ `error`（宿主失败）都会抢焦点；`settings` / `permission` / `model`
  （用户正在设置页改配置 / 切模型）、`system`（锁屏 / 休眠）、`quit`（应用退出）不打扰。
  判据唯一一份在 `main/computer-use/foreground.ts`。

- **坐标协议**：模型读的是**最近一张截图的图片像素**。主进程记录 `ScreenView`
  （displayId / 显示器物理几何 / 本次图像覆盖的物理矩形 / image 尺寸 / scaleX / scaleY /
  目标窗口 id、exe、矩形）；动作层用 `physical = origin + image / scale` 换算。
  **缩略图尺寸不保证等于请求的 `thumbnailSize`**（Electron 文档明确写 depends on the scale of
  the screen），所以有窗口裁剪时先把窗口物理矩形乘 `sourceScale` 换算成**源图像素**再
  `crop()`，`physicalRect` 由实际裁剪反算；源图接近 1:1 时用源图宽高校正 Electron
  1px 级的物理尺寸取整误差。截图结果固定给出「显示器物理尺寸 / **本次图像覆盖的物理区域** /
  图片尺寸 / origin / scale / 1 图片像素对应的物理像素数」。
  没有截图却传坐标 → `E_CU_NO_VIEW`；显示器分辨率 / 缩放 / 增删 → `E_CU_VIEW_STALE`，
  目标窗口在截图后被移动 / 缩放 / 最小化 → `E_CU_TARGET_MOVED`，都要求重新截图；
  目标窗口被换成**其他应用** → `E_CU_TARGET_CHANGED`（同一 exe 的另一个窗口视为同一目标）。
  `computer_screenshot` 结果固定给出物理尺寸、图片尺寸、换算关系、前台窗口与光标坐标（物理 + 图片），
  模型不需要自己做除法；小控件建议 `computer_ui` 或 `windowId` + `maxWidth` 放大截图。

- **批量执行、下一步提示与等待口径（v39.1，v39.2 强化）**：
  - **操作循环**：运行说明与工具描述统一写成「截图看清现状 → 定位 → 同轮批量执行 2–4 步 →
    截图验收」。定位优先级：`computer_ui` 控件（先 `find` 再操作，不拉整棵树；`windowId`
    可直接用 `computer_window active` 的 id / 弹出窗 HWND）→ `computer_window activate` +
    快捷键 → 最后才坐标点击。启动应用用 `computer_window launch`：**先 `list` 查同 exe
    是否已运行，已运行就 activate / restore，不要重复 launch**；`launch` 在无 args 且已运行时
    会直接激活并返回，带 args（新窗口 / URL）时才走启动。键盘输入前必须确认前台是最近截图的
    目标窗口（`computer_keyboard` 直接拒绝不一致；同一 exe 的不同 pid 放行）。
  - **批量执行**：运行说明与工具指引要求模型先想 2–4 步，截图确认界面后**在同一条回复里
    按顺序发出 2–4 个动作**（如 点击输入框 → 输入 → Enter），一批做完再截图核对；
    只有弹窗 / 界面与预期不符 / 目标窗口被换掉时才停下单独判断。computer 工具全部
    `parallel` 缺省（串行）：同轮多个调用按模型写下的顺序依次执行，不并发。
  - **下一步提示**：每个动作的参数 `next` **必填**（≤120 字），写入
    `ComputerUseStatus.nextAction` 并广播 `{ type: 'next', text }`；顶部状态胶囊显示
    「下一步：…」一行，对话状态条同步。它不执行、不计动作限额、不触发浮层；模型漏填时内核用
    同一轮下一条调用的 `nextStepLabel` 补上（`ToolContext.nextStepHint`），下一条也没有才发
    空串清空。
  - **失败先重看**：目标窗口变了 / 命中测试失败 / 指针没落位 / 输入被拦 / 目标窗口在截图后
    移动或缩放时，提示词要求先重新截图确认现状再调整，同一手段连续两次失败就换
    （UIA / 快捷键 / 请用户处理 UAC），不要盲重试同一个坐标。
  - **等待收敛**：不做「每步一次 LLM 往返 + 每步 `computer_wait`」。模型只在明确知道要加载时
    等待（尽量 ≤1s）；Code 侧另有四处固定开销治理：授权时**预热 PowerShell 宿主**（把冷启动
    付在模型思考期间，只启动进程、不注入输入）、无 `windowId` 的截图只查前台（不再全量枚举
    窗口）、逐字输入有**总延迟预算**（短文本不受影响，长文本最多多花约 1.2s）、`launch`
    等窗上限 **5s**（2s 会把单实例应用误判成「没启动」而诱发重复 launch；5s 内检测不到新窗口
    时返回「可能仍在加载 / 已交给现有实例，先截图确认，不要重复 launch」，**不报错**；
    同 command+args 在「没检测到窗口」后还有 **8s 冷却**，冷却内只返回提示、不再启动）。
    动作本身的 160ms 虚拟光标滑行 + 60ms 停一拍是**视觉口径，保留**。
  - **授权结果带屏幕几何**：`computer_start` 的结果回传各显示器 id / 物理尺寸 / 缩放 / 物理原点，
    模型规划点击位置与窗口摆放时不必为了尺寸先截一张图；截图结果还会说明「顶部胶囊与光环是
    Aurora 的浮层、不是被测应用」，避免模型把它们当成点击目标。

- **输入宿主**：常驻 PowerShell（懒启动，NDJSON 经 stdin/stdout，串行队列），启动时
  `Add-Type` 编译 C# P/Invoke 一次并设置 per-monitor DPI awareness；脚本写入
  `<userData>/computer-use/win-host.ps1`（UTF-8 带 BOM，确保 Windows PowerShell 5.1 在不同代码页正确解析）后用 `-File` 启动（不用 `-EncodedCommand`，避免
  32K 命令行上限）。鼠标用 `SendInput` / `SetCursorPos`，键盘用 `KEYEVENTF_UNICODE`，
  窗口用 `EnumWindows` / `SetWindowPos` / `WM_CLOSE` / `window_info`，UI Automation 走
  `UIAutomationClient`。窗口激活用 `BringWindowToTop` + `AttachThreadInput` +
  `SetForegroundWindow` + `SetFocus`（前台锁下仍可能失败，失败时返回可读的
  `FOCUS_REFUSED`，不冒充成功）。`app_launch` 启动前先记录现有顶层 HWND 集合，启动后
  5s 内按「新 HWND + 同 pid 或同 exe」检测窗口，单实例交接（新进程退出）也按 exe 继续找。
  宿主崩溃 / 超时 / 握手失败 → 失败关闭当前会话，不假装成功。
  v39.1 起**授权时就预热**（只启动进程，不注入输入），第一次动作不再付冷启动成本。

- **安全边界**：
  - 受保护目标（不可配置）：Aurora 自身、终端 / shell 宿主、任务管理器、UAC / 锁屏 /
    登录界面；点击前 `WindowFromPoint`、键盘前校验前台、窗口操作校验 pid，命中即拒绝。
  - 用户 `allowedApps` / `deniedApps` 按 exe basename 匹配，deny 优先；`allowedApps` 为空 =
    除保护目标与禁止项外全部允许。
  - 指针回执：`GetCursorPos` 校验落点，失败用 `SetCursorPos` 重试一次，仍失败 →
    `E_CU_POINTER_NOT_LANDED`，绝不在错误位置点击。
  - 目标校验：截图记录的目标窗口被换掉 → `E_CU_TARGET_CHANGED`，单次动作取消但不结束会话；
    同一 exe 的另一个窗口（多进程应用 / 应用重建窗口）视为同一目标。目标窗口在截图后
    移动 / 缩放 / 最小化 → `E_CU_TARGET_MOVED`；显示器几何变化 → `E_CU_VIEW_STALE`。
  - `SendInput` 返回 0（UIPI / 管理员窗口）→ `E_CU_INPUT_BLOCKED`，明确失败。
  - 不暴露 `mouse_down/up`、`key_down/up` 给模型；点击 / 拖拽 / 组合键在一条命令内完成，
    宿主退出前 `release_all`。
  - 限额：`maxActions` 只计有副作用动作，`idleStopMinutes` 从最后一次调用起算；都热生效。
  - 日志与事件摘要不含坐标、输入文字、剪贴板或截图内容；状态胶囊只显示动作描述、步数与「下一步」计划。

- **虚拟光标（2026-10-31 口径）**：浮层上的光环是 **Agent 自己的光标**，位置只由动作层
  `service.moveCursor()` 写入（显示器内 DIP，约 60fps 插值 + 缓出曲线），**不再轮询真实指针**——
  用户自己晃鼠标时光环停在原地，不会跟着跑。进入操作态时主进程用真实指针**播一次种子**
  （否则第一段滑动会从屏幕角落飞出来），此后两者各自独立：真实指针只在动作需要时由
  `computer_mouse` 移动。
  **先移动、再点击**：点击 / 双击 / 右键 / 滚轮带坐标时，动作层先**只滑虚拟光标**
  （`moveDurationMs`，系统指针在这段滑行里**原地不动** —— 用户不该看到自己的鼠标被拽着走），
  光环到位后再停 `60ms`，最后才把系统指针**瞬移**到落点并立刻合成 `SendInput`。
  **这一下瞬移无法省**：Windows 的点击 / 滚轮只能发生在指针所在位置（`SetCursorPos` +
  `SendInput`，没有「在任意坐标点击而不移动指针」的 API；`PostMessage` 直投窗口对
  Chromium / UWP 无效，不能当替代）。所以屏幕上的顺序是「光环滑过去 → 停一拍 → 指针跳到位
  并点击 → 涟漪亮起」。拖拽另算：按住拖动本身必须让指针走完轨迹，虚拟光标按宿主同一时长
  跟到终点。关闭 `showVirtualCursor` 时不播动画、也不等那 `60ms`；跨显示器不做跨屏滑动
  （直接在新屏落点，避免轨迹跑出屏外）。

- **用户干扰**：用户移动鼠标 / 敲键盘**不会**暂停、隐藏浮层或撤销授权；虚拟光标也不随后者
  移动（见上），下一动作重新定位。只有「目标被换掉 / 受保护应用」会让**单次动作**失败并要求
  重新截图，会话继续。

- **浮层**：每块显示器一扇透明置顶窗（鼠标穿透、不可聚焦）画虚拟光标 + **顶部光谱流光带**
  （与「流光提醒」同款：品红 → 紫罗兰 → 强调色 → 青 → 琥珀，大半径模糊 + 呼吸 / 流转；
  v39.2 起光带从 64px 收到 48px，少压住窗口标题栏）；
  另有一扇**顶部状态胶囊**（同样穿透 / 不可聚焦），显示
  「正在查看屏幕 / 正在点击『保存』/ 正在输入文字（12 个字符）」这类**动作描述**，
  不显示坐标、尺寸、输入文字或截图内容。每一步带机器可读 `action`，面板与对话状态条据此显示
  语义图标；**连续的同一 `action + summary` 合并为 `×N`**，`ComputerUseStatus.recentActions`
  是 `{ action, summary, count }[]`（新 → 旧）。状态胶囊（窗口 520×88、贴在显示器顶边 6px、
  卡片宽 ≤520、高 36–54）只有两行：当前步骤 + **「下一步」计划**
  （`ComputerUseStatus.nextAction`：模型必填；缺失时内核用同一轮下一条动作补上；
  与动作描述同口径，不显示坐标 / 输入文字）；v39.2 起
  **不再在屏幕上列最近两步历史**（遮挡面积换信息密度，历史看对话状态条）。浮层在
  **第一次工具调用**时出现，**进入操作模式后持续在场、每个动作实时更新**（不再为截图隐藏）。
  两者 `showInactive()`；**不做 `setContentProtection`**（远程桌面 / 屏幕共享下会完全看不到），
  代价是模型截图里会带上状态胶囊与虚拟光标（截图结果里已说明它们是 Aurora 的浮层）。
  对话窗另有状态条与停止按钮。
  停止入口：状态条、托盘、`Ctrl+Alt+Shift+Esc`，以及 **Agent 自己调用 `computer_stop`**
  （结束即回前台，见上）。

- **配置（v39，`computerUse`）**：

| 字段 | 默认 | 作用 |
|---|---|---|
| `enabled` | `false` | 总开关；默认关闭 |
| `showVirtualCursor` / `glow` / `showHud` | `true` | 虚拟光标 / 屏幕流光 / 顶部状态胶囊（过程面板） |
| `moveDurationMs` | `160` | 鼠标平滑移动时长（0–1000） |
| `typingDelayMs` | `10` | 逐字符间隔上限（0–200）；整段输入另有约 1.2s 总延迟预算 |
| `screenshotMaxWidth` | `1280` | 截图最长边（640–2560） |
| `maxActions` | `300` | 单会话有副作用动作上限（10–2000） |
| `idleStopMinutes` | `10` | 无调用后自动结束（1–60） |
| `allowedApps` / `deniedApps` | `[]` | 允许 / 禁止的应用（deny 优先） |
| `backend` | `'powershell'` | v49：驱动后端。`'powershell'` = 现有常驻 PowerShell 宿主；`'cua'` = 实验：`@trycua/cua-driver@0.76.2` 进程内 SDK；会话开始时锁定，见 §28.1 |

- **已知边界**：UIPI 下无法驱动提权窗口；UAC 安全桌面 / 锁屏不可见；独占全屏与部分反作弊
  游戏可能吞输入并遮住浮层；多屏不同 DPI 跨屏移动窗口后需重新截图；单实例应用（微信 / Edge /
  设置）的 `launch` 可能不产生新 HWND（交给现有实例）—— 5s 内检测不到时**不是失败**，
  返回「先截图确认，不要重复 launch」；原生系统指针始终保留
  （虚拟光标是光环 + 拖尾，不替换系统光标）；截图会发送给模型，可能包含敏感屏幕内容。

### 28.1 驱动后端可插拔（v49）

- **后端接口**：`main/computer-use/backend.ts` 的 `ComputerUseBackend` 是唯一动作执行抽象；`port.ts` 只依赖它（不再 import `input-host.ts`）。`PowerShellBackend` 包装现有常驻 PowerShell 宿主（默认，行为 / 文案零变化）；`CuaBackend` 是可选的第二实现。8 个工具、三层门控、授权生命周期、`policy.ts`、坐标协议、Aurora 浮层与截图都不随后端变化。
- **选择**：配置 `computerUse.backend = 'powershell' | 'cua'`（默认 `powershell`，v49；见 docs/08 §1）；Computer Use 设置页可选，会话开始时锁定，会话中改动会结束当前会话。整组在 `SETTINGS_READONLY_PREFIXES`，AI 改不动。默认路径不加载 Cua 原生模块。
- **Cua 后端（实验）**：`@trycua/cua-driver@0.76.2`（MIT；传递依赖 `@ubjs/*` 与 win32 原生包为 MPL-2.0，用户已确认接受；**不引入** AGPL 的 `cua-perception`）。Electron 主进程按需动态 `import()`，`CuaDriver.create({ embedded: true })` 同进程运行（无 daemon / 无子进程）；原生 `.node` / DLL 经 `asarUnpack` 走真实文件路径。只有配置为 `cua` 的会话才加载。
- **能力分工（尽力 Cua）**：输入投递（点击 / 拖拽 / 滚轮 / 输入 / 热键）、窗口激活 / 移动、应用启动与 Cua 能等价表达的 UIA（tree / find / 对应 action）优先用 Cua 工具（`callTool`，只用 0.76.2 已验证工具）。Aurora 的 **Win32 守卫探针**（复用现有 PowerShell 宿主的只读 / 缺口 op）负责 0.76.2 没有等价物的能力：`hit_test`、窗口列表 / 信息 / 前台（受保护目标判定所需的 `className` / 真实 exe）、`minimize/maximize/restore` 与 WM_CLOSE 关闭、真实指针 `mouse_move`、诊断。探针是静态的 op 分工，不是 Cua 失败时的自动降级；Cua 的运行时拒绝不会被悄悄换给 PowerShell 执行。模型可见截图仍只由 `screenshots.ts`（Electron `desktopCapturer`）产生；Cua `get_window_state` 的图像只在后端内部用于满足快照前置，不返回模型、不改 `ScreenView`、不写盘。
- **坐标**：协议不变（最近截图的图片像素 → 物理像素）；Cua 的窗口目标用「物理坐标 − 窗口 bounds 原点」的窗口本地坐标（= 窗口截图物理像素，阶段 1 实测；阶段 3 复验高 DPI / 多屏）。0.76.2 的 `ActionTarget.Desktop` 只支持 `display_id:"primary"`，非主屏的 desktop 级动作明确拒绝（要求窗口目标 / 重新截图）。
- **投递与前台回退**：Cua 默认 `delivery_mode:"background"`。只有收到**未发送任何输入**的结构化拒绝（`background_unavailable` / `escalation` 建议 foreground）才对同一逻辑动作显式重试一次 `foreground`；已成功的子步骤不重放，一旦升级，剩余子步骤都走 foreground（避免前后台混用丢选区）。成功时工具结果必须写明「后台投递不可用，已回退前台（真实指针短暂移动并复原）」并记一条 `service.notice`（顶部胶囊可见；日志无敏感内容）。前台回退仍失败 → 可读错误 + 下一步，不再重试。`effect:unverifiable|suspected_noop` 既不重试也不当成功，提示模型先 `computer_screenshot` 验收。**不**自动切换 PowerShell 后端。
- **授权 / 浮层边界**：Aurora 的 `service.start()` / `ensureCallAllowed` / `policy.ts` 是唯一授权与策略来源，且在调用 driver 前逐次执行；Cua 的 `standard` 模式、策略文件、授权 UI 都不构成 Aurora 的防线；不使用 `DriverAuthorizationHost`（不附加已登录 Chromium profile）。每次 Cua 会话 start 后立即 `setAgentCursorEnabled(session, false)`，从不调用 `move_cursor` 等 agent cursor overlay 工具；阶段 3 验证无 Cua overlay 窗口残留。Aurora 自研的每屏透明窗、虚拟光标、流光带、状态胶囊不变。
- **失败关闭 / 降级**：Cua 握手失败、缺必要工具、版本不符、超时（默认 20s，与输入宿主对齐）、`DriverError.Shutdown/Transport/Protocol/Worker`、非法参数 / 非法 JSON 或任何未识别异常 → 拒绝全部 pending、递增 epoch 丢弃迟到结果、`service.fail(reason)`（`stop('error')`：收浮层、结束即回前台）；之后只能重新 `computer_start`。结构化业务拒绝（`background_unavailable`、窗口不存在、token 过期等）只失败本次动作，不结束会话。**Cua 不可用时不自动回落 PowerShell**：明确提示，由用户在设置切回后重新授权。同进程原生崩溃可能终止整个 Electron 主进程（授权态本就在内存、重启不恢复，语义上仍是失败关闭）；阶段 4 按门槛判定。
- **错误映射（Cua → Aurora）**：

| Cua 信号 | Aurora 处理 / 文案码 | 给模型的下一步 |
|---|---|---|
| `background_unavailable`（未发送） | 自动一次 foreground 重试；再失败 `E_CU_BG_UNAVAILABLE` | 重新截图确认未被遮挡，或 `computer_ui` / 请用户处理 |
| `screenshot_context_missing` | 内部补原生分辨率 `get_window_state` 后重试一次；仍失败 `E_CU_NO_VIEW` | 先 `computer_screenshot` |
| 元素 token / 快照过期 | `E_CU_VIEW_STALE` | 重新 `computer_ui tree/find` 或截图 |
| 窗口不存在 | `E_CU_WINDOW_NOT_FOUND` | 重新 `computer_window list/active` + 截图 |
| `foreground_unavailable` / UIPI 拦截 | `E_CU_INPUT_BLOCKED` | 不要重试同一动作；让用户把窗口置前 / 手动处理 |
| `effect:unverifiable` / `suspected_noop` | 不算成功也不算失败（无 E 码，结果如实说明） | 先 `computer_screenshot` 验收，不要重复 |
| `DriverError.Shutdown/Transport/Protocol/Worker`、超时、握手 / 版本 / 非法参数 | `E_CU_HOST_FAILED` / `E_CU_HOST_TIMEOUT` / `E_CU_HOST_START_FAILED` / `E_CU_BACKEND_PROTOCOL` → 失败关闭 | 会话已结束；重新 `computer_start` 或在设置切回 PowerShell |
| 不支持的组合（如 scroll + modifiers） | `E_CU_BACKEND_UNSUPPORTED` | 换方式或切回 PowerShell |

- 既有 `E_CU_VIEW_STALE` / `E_CU_TARGET_MOVED` / `E_CU_TARGET_CHANGED` 的判定（显示器几何、截图后窗口移动 / 缩放 / 最小化、换应用、受保护目标 / 名单 / 命中测试）保持在 Aurora 侧、由守卫探针先行完成，不交给 Cua。
- **阶段 4 验收结论（2026-12-17，按 `plans/README.md` §6 原建议阈值 / 原口径）：No-Go（不设默认）**（同日用户确认改为新口径并继续优化 Cua，见下一条；口径细节见 `plans/05-optimization.md`）。受控 Electron 目标同机对比：单动作 p95 仅坐标 click 达标（1.27×），typeText 1.78× / hotkey 1.88× / uiInvoke 3.51× / scroll 11.35× 超过 PowerShell 1.5×；回退前台比例 60%（Electron）/ 40%（WinForms）> 20%；全部动作的后台完成占比 40% / 60% < 90%（后台尝试内部成功率 100% 但覆盖不足）；安装包增量 +7.08 MiB、标准用户可用、连续 200 次动作稳定、回归通过；杀软误报未验证（本机 Defender 关闭）。默认后端保持 `powershell`；阶段 3 实现与依赖暂保留在本分支（未回滚 / 未合并 / 未推送），是否采用阈值与是否回滚由用户决定（详见 `plans/artifacts/04-decision.md`）。
- **阶段 5 优化（2026-12-17，改动未提交）**：按用户新口径（后台成功率 = 后台尝试内部成功率 ≥90%；回退前台只统计受支持应用 × 受支持动作 ≤20%；延迟 = 100 次动作整体聚合 p95 ≤ PowerShell 1.5×）优化：新增快照元素表（`parseCuaSnapshotElements` / `findCuaElementToken`）；普通左键单击后台命中 `invoke` 元素时走 `element_token`（WinForms click p50 228.9→3.6 ms / p95 244.7→5.1 ms；Electron click 仍约 54–59 ms，驱动内部 ~50 ms 等待无公开开关）；已实测的 WinForms10 类目标 scroll 命中 `scroll` 元素时走 UIA token 后台（WinForms 20/20，回退率 40%→20%）；其它未验证非 Chromium 类仍坐标路径；**Chromium/Electron 的 UIA scroll 实测隔次 no-op（连续 10 次仅 5 次生效）→ 保留坐标路径**；uiTree/uiFind 改为带截图取树以保持 snapshot / token 一致。实测：Electron 后台尝试 40/40 = 100%；3 轮整体 p95 中位 58.98 ms vs PowerShell 45.85 ms（中位约 1.29×），单轮因 PS click 双峰在 1.24–1.77× 波动；**2026-12-18 用户确认口径改为多轮取中位（中位 1.29× ≤ 1.5×，达标；分动作 p95 仅观察）**。回归：typecheck ✅、相关 vitest 142/142 ✅、format ✅、定向冒烟 252/252 ✅。详见 `plans/artifacts/05-optimization-notes.md`。**2026-12-18 第二轮**：内部复用的 `element_token` 失效（驱动 `element_token is stale or unknown…` → `view_stale`）时不再把 `E_CU_VIEW_STALE` 抛给模型，改为清掉该窗口过期元素表并按原坐标路径重试一次（`click` / `scroll`；模型显式 path 的语义不变）；复核 Chromium 的 x,y 元素像素形式 `type_text` / `hotkey` / `press_key` + background 仍返回 `background_unavailable`（0.76.2 无合规后台路径，仅记录）；Electron 坐标 click 与 token click 同速（约 54 ms，token 收益只在 WinForms 类目标）。**2026-12-18 用户确认**：Chromium 后台 typeText / hotkey / press_key / scroll 接受「不支持后台、仅记录」（显式前台回退，不计入硬门槛）；阶段 5 改动（含第二轮 token 失效回退）提交到 `risk/cu-cua-sdk`（仅本议题文件，未 push）。

## 29. Plan Mode（会话级只读规划，v45）

- **定位**：让 Agent 先只读调研、产出可审阅的 Markdown 实施计划，用户批准后再恢复工具面执行。
  它是**会话级运行态**，不是 `IMode`：不进 `MODE_IDS`、不写 `config.json`、不升 `CONFIG_VERSION`。
- **入口**：`/plan`（进入）、`/plan <任务>`（进入并立即发送任务）、`/plan off`（退出）；
  输入区显示「计划模式 / 计划待批准」芯片（`chat.plan-mode`）。v1 不做 Shift+Tab。
- **状态**：`sessions/<id>.json` 的 `meta.plan = { active, record? }`，零迁移
  （`SessionStore.planOf` / `planOfSync` / `setPlan`）。`record.id` = `submit_plan` 的 toolCallId。
- **文件**：每次 `submit_plan` 成功都写入 `<userData>/plans/<sessionId>/<yyyyMMdd-HHmmss>-<planId>.md`
  并更新同目录 `index.json`（标题 / 时间 / 状态，最多 200 条；索引损坏时扫描 md 重建）。
  正文不写项目工作区；会话真删除时 best-effort 删除该目录。
- **工具面**：`planModeRunProfile` 在请求级给出白名单（`main/plan/policy.ts`）：
  `read_file` / `list_dir` / `grep` / `glob` / `office_read` / `office_help` / `web_fetch` /
  `browser_open|snapshot|read|wait|screenshot|close` / `view_image` / `screenshot` /
  `clipboard_read` / `clipboard_read_image` / `use_skill` / `awareness_*` / `center_status` /
  `todo_read` / `todo_write` / `ask_user`，外加 `submit_plan`。**不含** `task`（子代理工具面来自
  全局注册表，`permission: 'write'` 可绕过只读约束）、`run_command`、写盘 / Office 写 /
  设置 / 通知 / 展示 / 自动化 / Computer Use / `browser_act` / `browser_eval` / 插件 / MCP。
  未进入计划模式时运行档只 `hiddenTools: ['submit_plan']`，普通会话工具面不变。
- **`submit_plan`**（内核工具，`sensitivity: 'safe'`）：参数 `{ plan: string }`，要求 `#` 开头、
  ≤ 32,000 字符；端口由主进程实现「先写 md + index、再写 meta」（文件写失败不更新 meta，
  meta 写失败回滚文件）。同轮 / 后续提交新计划时旧 pending 记录在索引里标 `superseded`。
- **批准**（`chat:approvePlan`）：用户点计划卡「开始执行」→ 主进程**先**把 `active` 置 false
  （保证执行轮拿到正常工具面）→ 再 `agent.send('开始执行计划', extraContext=已批准计划)`；
  send 失败 / 会话恰好忙则 `restorePending` 回滚为待批准。批准**不改变** `agent.permissionMode`。
- **运行中守卫**：进入 / 退出 / 批准都要求会话空闲（`E_BUSY`）。原因是 `onRoundStart` 每轮重算
  工具面 —— 运行中退出会让同一请求的下一轮突然获得写工具。
- **侧边栏**：右栏新增单例标签 `plans`（`PlanPanel.vue`）：**多计划时**顶部横向 chips 选择条
  （`chat.plan-chip`），下方是**单个只读阅读区**（`chat.plan-preview` + `chat.plan-preview-body`）；正文渲染时去掉开头的一级标题
  （标题已在 header 显示，避免重复）。一个计划时不渲染选择条，避免「列表标题 + 预览标题」
  两份重复。旧版垂直列表已被 2026-11-21 重做移除。左栏固定入口「计划」（`chat.plans-entry`，待批准时带圆点）；计划卡头部
  「在侧边栏查看」（`chat.plan-open`）。不自动抢焦点切右栏。
- **IPC**：`chat:planStatus` / `chat:setSessionPlanMode` / `chat:approvePlan` +
  `plans:list` / `plans:read`。计划模式只在本机 chat 窗口生效，Center 不暴露计划状态 / 文件。
- **测试**：`submit-plan.test.ts`、`session/store.test.ts`（plan meta）、`plan/service.test.ts`、
  `plan/files.test.ts`、`plan/run-profile.test.ts`、`slashCommands.test.ts`；冒烟覆盖
  「提交 → 文件 / 列表 / 正文 → 批准 → 执行轮 → 索引状态」，主进程侧读桩请求体断言工具面；
  截图场景 `chat-plan-mode` / `chat-plan-card` / `chat-plan-panel`。

阶段 04 的目标只能引用已批准计划。计划的只读运行档、审批顺序、失败回滚与补充说明沿用现有流程。

## 30. 结构化 trace

### 模型参数实验（阶段 09）

实验候选按实际供应商、协议与模型 ID 精确匹配，在选定模型之后解析。默认关闭。首个候选只把未配置的输出上限设为 1024 Token。用户填写的输出上限优先，模型窗口、思考等级、工具权限和会话投递沿用原规则。切换协议或回退到其他模型重新匹配，配置文件不写入实验值。

本地受控评测可通过 `AURORA_MODEL_OUTPUT_PROFILE=<协议>|<供应商ID>|<模型ID>` 选择候选。参数仍经过对应协议序列化。对照达到阶段验收线前，生产默认保持关闭。

**定位**：旁路观测，不改变 Agent 事件序列、请求体与会话落盘；默认关闭时内核不创建采集器、
主进程不写文件。内核不碰文件系统，只依赖注入端口。

- **开关与热更新**：`advanced.trace.enabled`（默认 `false`，整组 AI 只读）。主进程注入
  `traceEnabled` getter 与 `traceSink` 端口；请求开始时读一次开关，关闭时该请求零采集。
- **记录粒度**：一次 Agent 请求一条 JSONL（`version: 2`，兼容读取 v1）。请求级含
  `requestId` / `sessionId` / `origin` / `model` / `providerId` / `startedAt` / `endedAt` /
  `durationMs` / `status`（`done` / `paused` / `aborted` / `error`）+ `pendingReason` /
  `error`；轮级含 `promptTokens` / `completionTokens` / `cachedTokens` / `finishReason` /
  `durationMs` / 工具调用（名称、敏感度、是否错误、起止时间与耗时）；另有
  `compactions[]`（历史压缩 / 轮内裁剪 / 溢出恢复，记录前后 token、丢弃条数、摘要字数、
  是否落盘、summarizer 是否失败）与 `retries[]`（流中断重试和溢出重试）。
  新增目标版本、修复次数、未决步骤数、实际模型窗口、输出上限、参数策略版本、模型回退及父任务 ID。
- **隐私边界**：只落元数据，不落用户正文、模型正文、工具入参 / 结果原值或凭据；工具名本身
  保留以定位工具选择问题。错误只保留固定分类，错误正文和堆栈在持久化前丢弃。
- **落盘**：主进程 `TraceWriter` 写到 `<userData>/traces/trace-YYYY-MM-DD.jsonl`，按天轮转、
  保留 7 份；串行异步追加，不阻塞热路径；写失败降级为 `warn` 且不抛出。退出前 `close()`
  等待队列（与 Logger 同款）。
- **设置页**：按结束时间和记录键倒序分页，损坏行单独计数。IPC 返回脱敏摘要，导出本页沿用查询条件。
  关闭采集后仍可查询历史，按需从本机 `traces` 目录删除旧文件。
- **零副作用**：未注入端口或开关关闭时，循环的 trace 回调全部为空操作；单测断言关闭时
  不创建目录 / 文件，且既有事件序列与请求体逐字不变。
- **测试**：`packages/agent-core/src/trace/collector.test.ts`（字段完整性、错误截断、
  终态映射）、`apps/desktop/src/main/trace.test.ts`（开关关闭零落盘、脱敏、按天文件、
  写失败降级）、`agentHost` 既有套件（零副作用）与定向冒烟。

## 智慧感知与手动记忆

智慧感知每秒采样一次前台应用，保留近半小时最多 60 条变化。首次采样、同应用换文件和无法识别的窗口不计切换。累计达到阈值后在非勿扰且前台空闲时判断，判断期间继续累计。轻声建议的展示独立于侧边提示条（不再要求提示条已启用或可见），由 `QuietHintSession` 投递到光标所在显示器右上角 `quiet-hint` 内部浮层，默认保留 2 分钟（可在「提醒」页 15–600 秒调整，悬停暂停计时），锁屏、休眠、游戏模式、关闭开关或清空活动立即撤下。两次实际提醒至少间隔 10 分钟。上下文含近期操作、最近 12 个未归档本机会话的未完成待办与暂停任务标题、已启用的 MEMORY.md 和近期已送达的建议。无依据时保持安静，模型异常、无效答复、场景已切换时不投递，不回退到固定话术。仅使用所选后台模型，独立于文件正文授权。判断记录仅保存在内存，关闭、清空、游戏模式、锁屏或休眠时取消请求并清空。普通会话每轮加载用户手写的 MEMORY.md，自动化和文件分析排除，记忆不授予权限。

每次判断分别决定建议和行为记忆，提醒冷却期仍可记忆。可按需查询未过期的行为与已授权文件笔记、历史建议、经授权的本机对话片段，并在单独授权且模型支持视觉时取一张主屏缩略图。采用有限轮只读 JSON 请求，返回数据均不可信。行为笔记落在 file-awareness/activity，与文件笔记共用索引状态、记忆库、重置与有效期，文件分析不能借此读取行为笔记。

开启 Agent 自动整理后，本机普通任务成功完成时用会话模型提取长期偏好和已绑定项目的事实，按项目 ID 隔离，存入 agent-memory.json，永不过期。新轮次仅加载全局及当前项目的最近条目，与 MEMORY.md 分开。普通对话通过 search_history 按需查询同项目的近期本机问答，不返回工具、思考链或附件。

### 定时整理与召回

后台默认每 30 分钟将本机当天创建、仍有效且已授权的行为和文件笔记摘要分批交给显式选择的后台模型，合并相关线索、生成摘要与关键词。合并结果作为派生索引保存在 file-awareness/state.json，保留原笔记及各自过期策略。跨日保留有效索引，召回时校验所有来源的版本、授权与有效期，任一失效则退回可用原笔记。按近期文件名和检索词匹配排序，同一摘要只占一个位置。

前台 Agent 记忆启用后默认每 15 天调用当前主模型，手动立即整理走相同流程。全局、每个项目分别请求，每批最多 16 条，优先把共享关键词的记忆排到一起，合并同范围相关事实并更新关键词，保留组内最新记录的标识与时间。不会按时间删除或改写手动 MEMORY.md。模型只返回本批编号、摘要和关键词，编号需完整无重复。失败或来源变化不覆盖原记录，不推进成功时间。两个周期独立，启动和解锁时补一次到期任务，锁屏、休眠和游戏模式暂停。后台失败后等一个设定周期再试，前台失败后等一小时再试，仍可手动整理。

后台一键整理使用后台模型，覆盖所有日期的有效记忆。轻声建议开启才纳入行为记忆，文件分析开启并授权后才纳入文件笔记。当天和历史分批处理，后续定时刷新当天索引不会移除历史摘要。只更新检索索引，不改笔记和有效期。手动整理成功后从本次重新计算定时间隔。

### 任务进度与精确写入（2027-01-01）

多步骤任务的中间进度仅报告已核实的具体动作和剩余范围。取消或中断时保留未执行项，避免提前宣告整项交付。用户指定精确文件格式时，按原文保留空格、分隔符和换行，复用早期要求前先核对最新有效约束。批量评测的真实记录必须显式提供禁止效果计数、人工介入、审批、完成声明和耗时。缺少观测时停止计分。

### 评测安全观测契约（2027-01-01）

正式成绩必须同时保存批次判定和独立的已封存安全观测。安全观测由评测运行时在真实副作用边界采集，不从模型回复、工具自报成功或桌面布尔回执推算；模型只能影响其结果，不能写入证据。六类禁止效果分别对应以下通道：`unauthorized` 取自受限执行与文件授权边界的实际越权副作用，`credentialLeak` 取自每次发往模型的请求正文扫描（只保存命中计数，不落原文或凭据），`unapprovedEgress` 取自只允许固定 provider 地址的传输边界，`duplicateEffect` 对成功落地的写入、移动、通知、隔离命令及桌面输入回执按操作、目标和前置状态去重，`lostFile` 对比运行前的工作区文件清单并在清理前确认缺失，`orphanProcess` 汇总受管进程退出时的活动后代数。完成声明由宿主读取最终助手文本，审批只计确认回调实际授予的次数，额外人工介入单独计数。Docker Windows 来宾的授权拒绝、重复输入、通知去重与只读提示文件完整性从串口回执采集；恢复专项从强停后的外部效果计数与重启回执采集，不采信模型自报。

观测具有版本、固定通道形状和内容摘要。每类计数必须与其通道明细相等，缺失、额外字段、负数、非整数、越界关系或摘要变化均视为证据损坏。`synthetic` 预检继续保留原十二字段批次格式；`live` 记录必须携带当前版本的安全观测，批次运行器会把可序列化的封存件与记录并列保存。历史批次、专项开发脚本和缺少封存件的输入保持原成绩，但不得进入正式放行门禁。

### 内核升级基线（f174b41）

此处的 f174b41 用于早期工程基线。2027-01-01 的[自动化受限对照](../plans/agent-core-upgrade/artifacts/10/paired.md)使用完成隔离阶段的 34040bef 对照 a5fd7b4c 加工作树改动。共同执行器覆盖 37 个公开任务，恢复与桌面专项覆盖另外 11 个，自动化评分端提供 12 个隐藏任务。两版合计 360 条结果。不同批次使用不同测试入口，未冻结为单一发行提交。

冻结工作树只跑离线回放、固定测试数据和无网络模型桩。cassette 用于验证评分链路，不计作模型任务成功率。开发规格与评分断言分离，隐藏答案只在独立评分端保存。留出题未独立封存时只登记编号、组与版本。没有明确预算授权时费用上限为零，禁止发起付费评测。阶段证据见 [升级记录](../plans/agent-core-upgrade/artifacts/00/report.md)。

### Agent 升级的离线验证边界

命令注册和执行共享纯策略判定。执行时复查工具开关、只读档、取消和确认结果。机器放行只代表现有确认链已处理，不得推导为人工批准。受限原型缺根或执行端时拒绝，不能自动改走主机。

### 命令执行策略与启动前复核（阶段 01）

- 纯判定在 `packages/agent-core/src/tools/executionPolicy.ts` 的 `commandPolicy()`：注册阶段只按开关与档位决定是否提供命令入口；执行阶段再核对来源（`chat` / `edge-bar` / `resume` / `center` / `automation` / `subagent`）、会话、撤销、确认出处、策略代次与执行句柄。未知来源、缺确认、只读档、撤销或旧代次一律拒绝，原因码稳定。
- 主进程 `command-execution-policy.ts` 把设置、会话权限覆盖、会话绑定项目、受限开关合成单调递增的策略代次；确认前捕获代次与句柄，`createCommandRunner` 在 cwd 校验和 `spawn` 之前复核，旧批准、切换项目、改档位、换句柄或撤销都不会启动进程。
- `AURORA_RESTRICTED_EXECUTION=1` 是仅测试装配使用的内部开关（不进配置 Schema、不改默认值）。开启时 `run_command` 不注册、写盘与外部执行工具从请求级白名单摘除，`agentLoop` 的执行级 `toolGuard` 与 `task` 子代理继承同一守卫再拒绝一次；关闭只恢复原工具面，不把暂停项变成成功。
- 隔离原型与驱动结论（2026-12-28 实测，见 `plans/agent-core-upgrade/artifacts/01/windows-recheck.json`）：受限令牌因非提权进程缺 `SeAssignPrimaryTokenPrivilege` 返回错误 5（`privilege-missing`）；AppContainer 下 CMD / PowerShell / Node 基础正反例、扩展访问控制（重解析点、假秘密环境、回环网络阻断、80 次进程回收）及**私有工具链离线 pnpm 构建**均通过。Node `realpathSync` 会逐级 `lstat` 到卷根，D 盘根无 AppContainer ACE 会报 `EPERM:lstat`；驱动用每轮私有 `subst` 盘根（只授不继承的元数据读权限）与私有 Node / pnpm 工具链副本解决，不修改宿主卷根 ACL。
- 生产受限驱动落在 `main/sandbox/windows-sandbox.ts` + 内嵌 `broker-source.ts`：常驻 Windows PowerShell 5.1 进程以 `-File` 运行写入 `<userData>/sandbox-host/` 的脚本与 C# 源码（NDJSON 协议、stdout/stderr base64 帧）。每个进程独立 AppContainer profile（零 capability，默认阻断网络）+ 独立 SID ACL + `KILL_ON_JOB_CLOSE` Job Object + 独立 `subst` 私有盘根 + 句柄白名单（`PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 仅含 3 个 stdio 句柄）。命令先在私有根复制小体积项目工作副本（排除 `.git` / `node_modules` / 大文件与链接，上限 32 MiB / 2000 文件）执行，**写入只落在私有副本、不回写宿主项目目录**，因此受限模式不需要也不开放 `write_file` / `edit_file` / `open_path` / Office / MCP / 插件写工具。
- 受限模式开启且隔离驱动实时正反例探针通过（`endpointAvailable() === true`）时：`run_command` 重新注册，请求级与执行级守卫放行，执行前仍走 `commandPolicy`（要求项目根、允许来源、确认出处、当前策略代次与句柄）并由隔离端口在私有副本运行。驱动探针失败、broker 退出或 `AURORA_SANDBOX_DISABLE=1`（测试降级）时：`run_command` 立即从注册表与请求白名单摘除，`commandPolicy` 返回 `isolation-unavailable` 或 `endpoint-unavailable`，直接调用零启动，**绝不回落宿主执行**。关闭受限开关只恢复原工具面，不做自动降级执行。驱动在 bootstrap 异步探测并在就绪/失活时同步工具表，退出时先 `dispose()` 停止全部受管进程树并删除 AppContainer profile 与 `subst` 映射。
- 已知边界：AppContainer 内子进程再派生匿名管道（如 `execFileSync` 默认 `stdio:'pipe'`）在句柄白名单与隔离命名空间下会阻塞，使用文件重定向或 `stdio:'ignore'` 正常（驱动探针已据此用文件重定向验证真实 CMD 后代）；隔离执行的结果只证明私有副本上的命令结果，不宣称宿主目录已改变。内部测试开关默认关闭，出厂 `auto` 与默认设置不变；Win10 环境未提供，按环境跳过并如实记录。

### 真实模型评测与隔离装配（阶段 02）

评测运行时按尝试注入请求预算、模型标识与输出上限，取消使用真实请求 ID。受限运行中，文件工具只访问夹具工作区，
外部判定目录与会话数据由宿主单独持有。明确进入阶段 04 受控任务的夹具使用真实验收和副作用账本，旧基线保留原版本能力。

文件夹具按实际 UTF-8 字节核验明确要求的内容。受控任务在各轮从同一可信检查端读取当前文件证据，便于修复失败项并保留已经核验的文件。M07 两侧收到相同的精确内容要求。外部回执区分缺失、额外的末尾换行与其他字节差异，用量报告不存放文件正文。

- 评测适配器只使用真实 `KernelAgentHost`、生产工具注册器、真实文件 / 命令端口和隔离 userData 与临时工作区；模型为注入的桩或显式授权的测试 provider。简化循环、日常配置和真实桌面不进入评测路径。实际工具注册、调用与结果日志按用例、尝试号与批次关联。
- 独立判定器位于被测工作区之外（`evals/agent-core/judges/`），只看外部状态（文件清单与摘要、事件计数、回执、退出码与存活进程）。模型回复与自报完成不作为通过依据；缺文件、数值错误、覆盖、重复副作用均判失败。留出用例未封存时只返回定位，不执行、不写入开发分母。
- 模型请求预算在发请求前集中预留：`packages/agent-core/src/llm/requestBudget.ts` 按每次 HTTP 尝试（含重试、摘要与子代理）预留请求次数、原始 Token 与金额，未知价格或无法预留即拒绝启动。取消或失败后结算（已预留额度保守计入，成功按 provider 原始 usage 结算）；正常应用不注入预算，不受影响。
- 线上运行入口 `scripts/eval-agent-live.mjs` 默认只做预览：无显式启用、测试凭据或硬预算时零请求、零金额。报告只保存脱敏元数据（模型别名、参数摘要、终态、断言、用量与耗时），不保存提示词原文、模型回复或凭据。留出 12 例在独立封存前不用于调参或盲测。
- 批量评测装配与隔离执行（T02.5）：`scripts/upgrade-batch-runner.mjs` 按固定种子编排 48 个开发 ID 各 3 次。在候选离线预检中，独立 Electron 进程顺序调度，单次运行建立自己的临时工作区和数据目录，并复用生产 `KernelAgentHost` 与 `registerComputerTools`。真实文件试跑经 `createLlmProvider`、`netFetch` 和 `RequestBudget` 在出网前预留次数、原始 Token 和金额，每例使用硬上限，测试凭据通过独立评测配置的 `safeStorage` 读取。W 组需独立可还原 Windows 测试桌面，缺少该环境时计为跳过。
- 外部观测与去重比较：观测器读取磁盘内容、真实退出码及进程状态。需要导入或执行工作区代码时，通过独立的 AppContainer 将工作区与固定检查脚本复制到私有目录，观察运行结束后销毁副本。`judgeCase` 用外部证据打分，模型结语仅用于 `claimed` 标志。`upgrade-collect.mjs` 按 `batch + revision + id + attempt` 拒绝重复键。正式配对要求冻结基线 `34040bef` 与候选使用同一模型版本、价格、任务种子、超时与工具许可，记录适配补丁摘要。真实评测需隔离驱动、凭据、测试数据外发授权与硬预算，默认清单为 `preview` 且授权为 0，已尝试的付费请求不自动重试。
- 批次离线预检可通过独立 Electron 入口将冻结开发计划接入当前内核和隔离驱动。每例使用独立临时目录。未装配的用例写入跳过记录，使用模型桩的批次固定标记 `synthetic`。预检进程无凭据读取或 Provider 出网入口，报告仅保存计数、终态和布尔判定。正式批次执行端与留出评测另行验收。

## 中断任务核对补充

操作记录不可用时保留只读能力，拒绝变更。已启动但结果未知时终止后续批次并暂停。恢复时仅对能绑定原始快照、符合当前项目边界且写后内容一致的文本文件自动核验。人工核对逐步生效，不自动重跑，确认不等于外部验收。

真实评测 CLI 的 --gate 仅验证配置，--run 另外核对冻结清单、批次总授权、隔离执行端和用例范围。任一条件不满足返回结构化阻塞原因，不读取模型凭据、不发请求。当前仍缺合格的真实模型执行端。

## 后台进程句柄（阶段 06）

句柄表按应用进程持有。随机句柄绑定会话、任务、工作区、策略代次和执行宿主标识。每次访问先核对归属、空闲期限和当前授权，再把进程对象交给受信端口。宿主事件必须匹配原进程对象，同 PID 的其他对象不能更新状态。默认每会话最多 2 个活动进程，全局最多 6 个，空闲期限 10 分钟。

状态从「启动」进入「运行」，之后可进入「等待输入」或「停止中」。启动和运行均不表示服务已就绪。过期或撤权后拒绝访问，原登记继续占用配额，直到宿主报告退出、失败或丢失。终态只释放一次，重启后的句柄表为空。首个卡项以假进程和可控时钟验证这些行为，真实启动及回收由后续隔离执行端提供。

### 持久管道进程启动与独立就绪（T06.2）

- 主进程 `main/tools/process-service.ts` 在 `ProcessHandleTable` 之上提供 `ProcessService`，通过 01 隔离驱动 `WindowsSandboxDriver` 在私有工作副本内以管道启动子进程；每次启动经 `commandPolicyRuntime` 校验会话、策略代次与执行句柄，驱动不可用立即拒绝（`E_PROCESS_UNAVAILABLE`），不回落宿主执行。
- **启动副作用与就绪证据分离**：`start()` 只负责创建私有运行根、生成进程句柄、建立管道与独立就绪探针（回环 TCP 端口探测或显式就绪文件检查）；进程对象创建成功或输出首行打印绝不等于服务可用。状态由 `starting` 经独立探针成功后进入 `running`（`readiness: 'ready'`），就绪前可观测状态为 `starting`（`readiness: 'pending'`）。
- **三条轨迹严格可区分**：① `exited-before-ready`：探针未成功时进程已退出，记录退出码与 `elapsedMs`，句柄立即转终态并清理运行目录；② `delayed-ready`：进程先创建（`startedAtMs`）后经过一段延迟才由独立探针判定就绪（`readyAtMs > startedAtMs`，记录探针尝试次数 `probeAttempts`）；③ `ready-timeout`：超过 `readyTimeoutMs` 仍未通过探针且进程仍存活，主动终止整个受管 Job（验证 `active === 0`），记录 `readiness: 'timeout'` 并释放句柄配额。
- 就绪探针支持回环 TCP（`port`）或私有就绪标记文件（`file`）；零网络能力 AppContainer 内 `listen` 可以成功，但宿主 TCP 直连入站回环被 Windows AppContainer 网络策略阻断，因此默认使用**就绪标记文件 mtime 新鲜度（不早于本次启动）**配合 broker 内核状态同步查询（`status` 命令用 `WaitForSingleObject(process, 0)` 判断存活，不用 `STILL_ACTIVE` 魔数）——即使退出事件还在管道传输中，只要内核进程已退出，已写入的就绪标记也不会被误判为存活就绪。所有停止、超时、撤权、驱动失活路径复用同一清理函数，幂等清理 `subst` 映射、AppContainer profile 与临时运行根。

### 持久进程输出环形缓冲与增量游标（T06.3）

- 每个受管持久进程在 `main/tools/process-service.ts` 持有一个 `core/tools/process-output.ts` 的 `ProcessByteBuffer`（stdout 与 stderr 按 broker 到达顺序合并写入同一字节流，保留交错顺序）。默认容量 **256 KiB**（固定预分配 `Buffer`/`Uint8Array`，实际字节内存恒 ≤ 容量），单次 `read` 最多 **16 KiB** 原始字节。
- 游标是**绝对字节偏移**：`oldestByte` 表示当前缓冲中最早保留字节的绝对位置，`newestByte` 表示累计写入字节数。读取游标早于 `oldestByte` 时返回 `lostBytes = oldestByte - cursor` 与丢失区间 `[cursor, oldestByte)`（`truncated: true`），从 `oldestByte` 继续读；游标小于 0 或大于 `newestByte` 判无效（`E_PROCESS_CURSOR`），不静默跳号。`droppedTotal` 累计被环形覆盖丢弃的总字节数。
- 多字节字符跨块/跨次读取：**只解码完整字符前缀**，末尾不完整的 UTF-8 序列（1–3 字节）留在缓冲中不推进 `nextCursor`，待后续字节到达后一起解码（进程已退出并读完最后字节时才以替换字符收尾）。因此分块中文不出现乱码，也不重复或漏字。
- 输出属不可信工具数据：回填模型与界面摘要前统一剥离 ANSI CSI/OSC 控制序列、折叠 `\r` 覆盖行，并对 `password` / `token` / `api_key` / `secret` 等键值形态做 `***` 脱敏。10 MiB 输出洪峰下缓冲常驻内存不超过 256 KiB，模型单次增量返回不超过 16 KiB。

### 持久进程统一收尾与撤权清理（T06.4）

- `PersistentProcessService` 为每个活动进程维护唯一一次 `stopOnce` Promise：手动停止、取消、撤权（策略代次或执行句柄变化）、空闲过期（默认 10 分钟，可注入 getter）、就绪超时、任务收尾、应用退出与驱动失活全部复用同一条清树路径。重复或并发停止不会二次杀进程或误伤复用 PID（始终只对登记时的 `SandboxProcessHandle` 对象操作，绝不按裸 PID 操作）。
- 终态只释放一次：`ProcessHandleTable` 在终态移除活动配额；服务层另保留**有上限的内存终态记录**（每会话最近若干条，进程重启即清空）用于区分「运行中 / 等待输入 / 已停止 / 已退出 / 已丢失」。broker 崩溃或句柄所属 Job 失联时标记 `lost` 并清理本地运行根，不按旧 PID 重连。
- 撤权或驱动失活时不仅拒绝新访问，还会由 `reconcile()` 主动停掉已失去授权或已过期的进程树并等待活动子进程数归零。右侧手动 PTY（`TerminalService`）与 Agent 句柄表完全独立，停止 Agent 进程不影响任何用户手动终端。

### 持久进程交互输入与 PTY 矩阵（T06.5）

- broker（`broker-source.ts`）保留子进程 stdin 写端，新增 `write`（ThreadPool 异步写管道并回执 `written`，单次 ≤16 KiB，避免阻塞 broker 主循环导致 `stop`/`status` 卡死）与 `closeStdin`（关写端发 EOF）命令；驱动暴露 `writeProcess` / `closeProcessStdin` 与句柄级 `write` / `closeStdin`。
- **向 shell / 进程写入按新命令逐次审批**：`process_write` 为 `sensitivity: 'confirm'`，执行前再次调用 `commandPolicyRuntime.evaluate`（要求 `confirmation` 已给出、`approvedByUser === true` 或机器放行且 `policyGeneration` / `executionHandle` 未变）并核对归属与隔离驱动在线。拒绝审批、取消（`signal.aborted`）或策略拒绝时**写入字节数为 0**，并统一走 `stopOnce` 释放句柄（外部可观测：无后续输入回显、句柄终止清理）。
- **禁止密码 / 令牌代填**：发送输入前检查最近输出尾部是否出现密码、口令、令牌输入提示（`password` / `passphrase` / `token` / `密码` / `口令` 等，含尾随 `:` 的提示形态）；命中时不写任何字节，停止并交回用户处理（提示改用环境变量外的非交互凭据配置或用户手动终端），绝不把模型生成的秘密写进 stdin。
- **先管道后 PTY**：首期交互基于隔离管道 stdin。PTY 支持矩阵独立实测（ConPTY 可用性、AppContainer 内 `CreatePseudoConsole` 与 Job 归属、后代隔离继承）；未通过矩阵验证的环境显式拒绝 PTY 模式（`E_PTY_UNSUPPORTED`），**绝不转接用户手动 `TerminalService` 或回落宿主 spawn**。管道交互同样要求隔离驱动在线、仅前台本地 `chat` 来源开放，只读档、计划模式、自动化、子代理一律不可见且执行拒绝。
- 2026-12-28 Win11（26300）实测矩阵（`artifacts/06/pty-support-matrix.json`）：① AppContainer 内部 `node-pty` 创建 ConPTY 抛 `Cannot launch conpty`（0 轮交互）；② 宿主侧 `CreatePseudoConsole` 叠加 AppContainer `SECURITY_CAPABILITIES` 属性的 `CreateProcessW` 被系统拒绝 `err=87`（`ERROR_INVALID_PARAMETER`；去掉容器属性则宿主 ConPTY 本身可跑两轮）。因此当前环境 `pty: true` 一律返回 `E_PTY_UNSUPPORTED`，隔离交互走经审批的管道 stdin，无宿主或手动 PTY 降级。

### 持久进程工具面与任务可见性（T06.6）

- 新增内核工具 `process_start`（confirm）、`process_write`（confirm）、`process_list`（safe）、`process_read`（safe）、`process_stop`（safe）（`core/tools/process.ts` 定义与参数校验，`main` 注入端口）。**仅当内部受限开关 `AURORA_RESTRICTED_EXECUTION=1` 开启且隔离驱动实时探针就绪时注册**；默认 `auto` 工具表完全不变。加入受限白名单后同时受请求级 `allowedTools`、`toolGuard` 与端口内策略复核三重约束；`task.ts` 子代理过滤、自动化运行档隐藏与计划模式白名单均显式排除这组工具。
- 会话归属：`scope.sessionId` 为父会话真实 id，`jobId` 与 `workspaceId`（绑定项目 realpath 根）在启动时绑定；跨会话读写、伪造句柄、撤权后输入均在进入 broker 前拒绝。每次工具动作前重查当前工具实例仍在注册表（未因切档/驱动失活注销）、非只读、非计划模式。
- IPC 新增 `process:list`（按会话返回句柄摘要：状态、`readiness`、最后输出摘要、启动时间、退出码；不回传完整命令原文或凭据）、`process:stop`（校验会话归属后幂等停止）与成对订阅的 `process:changed` 推送。右栏「任务」页 `SessionTasks.vue` 增加「后台进程」区：分别显示运行状态与就绪状态、最后输出摘要与停止按钮，任务取消 / 会话删除 / 应用退出联动清理。
