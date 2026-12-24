# 阶段 1 · 上下文治理与失败恢复

> 依赖：T0.1（基线）、T0.5（夹具约定）；T1.1 依赖 T2.3 的 tokenizer 端口（可先用字符估算占位，
> 但**口径必须一次定死**，避免两套预算）。
> 覆盖缺陷：D01 / D02 / D03 / D04 / D08 / D10（部分）/ D16。
> 本阶段改的是 `agent-core/src/{loop,session,llm,host}/**` → **命中全量冒烟触发面**。

## 阶段不变量（每张卡都要守）

1. 工具配对链不破：任何裁剪 / 落盘改动之后，`repairToolCallPairs` 口径下请求必须可发（单测覆盖半组 / 孤儿 / 环形截断）。
2. **默认行为逐字不变**：所有新逻辑在「未配置 / 未触发」时必须与今天一致（单测断言请求体与事件序列）。
3. 提示词静态前缀稳定：新增小节只能加在 `VOLATILE_SECTION_TITLES` 之后；工具数组仍按名字排序。
4. 不复活 v34 决策：不新增「用户可配轮次上限 / token 预算」设置项。
5. 裁剪 / 摘要**只改本次请求的内存形状**，不改会话存储（会话文件与 UI 历史保持完整）。

## T1.1 窗口感知预算

**现状**：`DEFAULT_MAX_CHARS = 60_000`（`session/history.ts`）是**唯一**预算，主进程也没传 `deps.maxChars`；
而 `llm.providers.<id>.modelParams.<model>.contextWindow` 早已存在，注释写明「只用于对话窗『上下文详解』条的占用比例分母」——
**内核从不读它**。结果：1M 窗口的模型只发约 60k 字符历史（严重浪费），32k 窗口的模型则可能「系统提示 + 工具面 + 60k 历史」直接超窗。

**目标**：预算 = f(`contextWindow`, 工具面, 系统提示, 输出预留)；`contextWindow = 0`（未知）时**回落现有 60k 字符口径，行为不变**。

**关键口径**

- 预算 = `contextWindow × 历史占比常量（建议 0.6）` − `系统提示 token` − `工具数组 token` − `输出预留（maxOutputTokens 或 contextWindow × 0.15）`；
  结果夹在 `[下限常量, 现状等价上限]` 之间，避免小窗口算出负数、大窗口一次放太开。
- 计量优先用 T2.3 注入的 tokenizer；缺失时用保守字符系数估算，并在代码注释里写明「估算，非计费口径」。
- 工具面 token 用**同一份** `toLlmTools()` 结果算（与请求体同源，别另算一份）。

**涉及**：`session/history.ts`（`TruncateOptions` 增 token 口径）、`host/agentHost.ts`（`AgentHostDeps` 增 `contextWindow` / `countTokens`）、
`apps/desktop/src/main/index.ts`（注入 `modelParams.<model>.contextWindow` 与 tokenizer 端口）。

**步骤**：先改 `docs/06` §4（长上下文 / 预算口径）→ 再改代码 → 单测四档窗口（0 / 32k / 128k / 1M）+ 工具面占满 → 冒烟。

**验收**：`contextWindow = 0` 时请求体与今天逐字一致；四档窗口单测绿；typecheck + 全量冒烟绿。

## T1.2 轮内上下文治理（本阶段核心）

**现状**：循环内 `messages` 只增不减（`loop/agentLoop.ts` 起始处构建一次，之后每轮 push 助手消息 + 全部 tool 结果），
压缩只在 `run()` 开始前做一次（`host/agentHost.ts` 的 `compressHistory`）。长任务必然撞墙。

**目标**：在**轮边界**对已完成的工具组做裁剪（必要时摘要），把「请求内上下文」压回预算内，**不重放、不丢配对**。

**关键口径（保守优先，宁可少压）**

1. **只在轮边界动刀**（`onRoundStart` 或轮末结算之后），绝不在一轮中间改 `messages`。
2. **分层保留**：最近 N 轮（常量，默认 3）原样保留；更早轮次里把 **tool 结果正文**换成占位摘要
   （保留 `tool_call_id` 配对 + 工具名 + 结果前 200 字符 + 「已裁剪，原文见会话文件」）。
   **assistant 正文与 tool_call 参数默认保留**（参数是模型自己写的，裁掉会破坏可复现性）；
   但超大参数（如 `write_file` 全文）单独限长，避免一条参数吃掉整窗。
3. **触发阈值**：估算占用 > 预算 80% 才动；一旦开始裁剪就**持续到本请求结束**（避免在阈值附近反复横跳、把 prompt cache 前缀反复打掉）。
4. **只改内存形状**：会话存储与 UI 历史不动；重启后从会话文件重建，裁剪不可见。
5. **摘要（第二步，可选）**：把被裁剪的轮次交给注入的 summarizer 压成一段，注入 `systemPrompt` 的「更早对话的摘要」小节。
   该小节属易变段，**必须留在 `VOLATILE_SECTION_TITLES` 顺序内**（末尾），不得前移。
6. 裁剪与摘要都必须**幂等**：同一条消息不重复裁剪（记已裁剪标记，避免占位摘要被二次摘要）。

**涉及**：`loop/agentLoop.ts`（新增轮内压缩钩子 + 在轮首调用）、`session/history.ts`（新增针对 `ChatRequestMessage[]` 的裁剪纯函数，
或复用 `StoredMessage` 口径但**不要**改 `truncateHistory` 的既有语义）、`host/agentHost.ts`（注入预算与 summarizer）。

**验收**

- 单测：配对完整 / 半组 / 孤儿 / 超大 tool 结果 / 阈值不触发 / 连续多轮不重复裁剪 / 裁剪后请求体可发（走一遍 `repairToolCallPairs` 断言）。
- 造一个「100 轮、每轮一个 20k 字符工具结果」的假 provider 场景，断言请求体大小有界且不出现 400。
- 全量冒烟绿（注意：裁剪不得改变冒烟的定型快照口径；若改变了，必须同改夹具）。

**风险与回滚**：破坏配对链 = 会话彻底不可用（服务端 400）。缓解：裁剪函数单独成模块 + 纯函数单测；
出问题就退回「只在超阈值时整组丢弃最旧轮次（保留配对）」的更粗口径。

## T1.3 上下文溢出反应式恢复

**现状**：`context_length_exceeded` 全仓零处理，一次 400 直接终止任务。

**目标**：识别 → 强制裁剪 → 重试一次 → 仍失败则可解释收尾。

**关键口径**

- 识别集中一处（一个 `looksLikeContextOverflow(message)` 纯函数），别把正则散落在多处；
  覆盖常见措辞：`context length` / `maximum context` / `reduce the length` / `too many tokens` / `context_length_exceeded`。
- 处置：① 用比 T1.2 更激进的口径强制裁剪（只留最近 1 轮 + 摘要）② **重试一次**（同一轮，不重放已执行工具——
  400 发生在请求阶段，本轮工具还没跑）③ 仍失败 → 落可解释错误（不是神秘 400），job 落终态并保留「继续」入口。
- 重试必须走 `fetchWithPolicy` 之外的路径（400 不在 `RETRYABLE` 里），别把退避重试和这次「改请求再发」混为一谈；
  日志要能区分「退避重试」与「溢出裁剪重试」。

**验收**：单测（假 provider 第一次 400 溢出、第二次成功；连续两次 400 → 可解释错误）；冒烟不变。

## T1.4 `finishReason` 贯通

**现状**：两个 provider 都产出 `finishReason`（`llm/types.ts`），但 `loop` / `host` **零引用**。
后果：模型被 max_tokens 截断时，半截 tool_call 参数原样落盘，再以「工具参数不是合法 JSON」回填（`agentLoop.ts` 的 `runTool`），
模型既不知道被截断、也不会换策略。

**目标**

| finishReason | 处置 |
| --- | --- |
| `length` + 有 tool_call | **不执行**这些调用：收敛为 `error`（`outputSummary: '输出被截断'`），补齐 tool 结果配对（复用 `appendInterruptedToolResults`），回填一句可执行提示（「上一轮输出被截断，请拆小这次调用或减少参数」） |
| `length` + 无 tool_call | 正文落盘时标注「（回复被截断）」；`done` 事件带 `truncated: true`（**改事件形状属 IPC 契约 → risk 分支**） |
| `content_filter` | 按可解释错误收尾（不要静默当正常收敛） |
| `stop` / `tool_calls` / `unknown` | 与今天一致 |

**验收**：四类 finishReason 单测；未截断时行为逐字不变；冒烟绿（桩 LLM 只产 `stop` / `tool_calls`）。

## T1.5 流中断恢复与重试策略

**现状**

- 重试只在响应头阶段（`llm/transport.ts` 的 `fetchWithPolicy`），**无抖动、不认 `Retry-After`**。
- 流中断走 `error` 事件（`openai-compat.ts` / `responses.ts` 的 catch 分支），且**错误路径不 yield 已累积的 tool_call** →
  那些调用被静默丢弃；`usage` 也丢失。

**目标**

1. **退避加 full jitter**；429 / 503 带 `Retry-After` 时按头等待（封顶 60s），无头才用指数退避。
2. 流中断时**保留已收到的正文 / 思考链**（已有落盘），并把**已累积但未完成的 tool_call 显式收敛为 error**
   （让循环走既有 `failed` 分支，而不是静默丢）。
3. `usage` 兜底：按已收字符估算并标 `estimated: true`，**只用于展示与统计**，不进预算硬闸门。
4. **绝不重放已执行的工具**：本轮已结算的 tool 结果已在 `messages` 里，重试只重发请求。
5. 可重试判定保持 `E_RATE_LIMIT` / `E_TIMEOUT` / `E_NETWORK` / `E_SERVER`；新增「流中断且已收 > 0 字节」
   → 最多重试 1 次，且**仅当本轮还没有执行过任何工具**。

**验收**：单测（429 带 / 不带 `Retry-After`、流中断有 / 无 tool_call、已执行工具不重放、usage 估算标记）；冒烟不变。

## T1.6 请求级输出上限

**现状**：两个 provider 都支持 `req.maxTokens`（`max_tokens` / `max_output_tokens`），但循环从不传。

**目标**：`AgentLoopOptions` → provider 贯通；**未配置时不下发**（与今天逐字一致），配置后下发
（字段来自 T0.3 的 `modelParams.<model>.maxOutputTokens`，0 = 不下发）。

**依赖顺序**：T1.4 必须先落地——下发了上限就一定会遇到 `length`。

**验收**：单测（未配 → 请求体无该字段；配了 → 有）；冒烟不变。

## T1.7 摘要落盘与一致性

**现状**：自动压缩摘要只在内存（`host/agentHost.ts` 的 `summaries` Map），进程重启即失；quick 窗口模式**刻意**跳过摘要；
summarizer 缺失 / 抛错 / 返回空时 `compressHistory` **静默退化为纯截断**（用户不知道历史被丢了）。

**目标**

1. 自动压缩摘要**落盘**：新增独立 meta 字段（**不要**污染 `/compact` 手动游标 `meta.compact` 的语义——手动有 `upToMessageId`，自动没有）。
2. 重启后 `previousSummary` 从落盘恢复，不再从全量历史重算（省一次 summarize，也避免两次摘要口径漂移）。
3. summarizer 缺失 / 抛错 / 返回空 → **不再静默**：至少 `warn` + 在 job / 会话 meta 上标记「历史被截断且未摘要」，UI 可提示
   （若要新增事件 → IPC 契约 risk 分支）。
4. quick 窗口模式维持现状（不摘要），但要在 `docs/06` §4 写明「quick 会话只带最近 5 分钟上下文，更早内容不进模型」。

**注意**：会话文件形状变化要评估是否升 `SESSION_FILE_VERSION`（`session/types.ts`）；若升，必须走迁移 + Center / 渲染层回归。

**验收**：单测（重启恢复、summarizer 失败可观测、quick 模式不变）；冒烟绿。

## T1.8 provider 异常时的部分助手消息落盘

**现状**：`appendAssistant` 在流循环**之后**（`loop/agentLoop.ts`）；provider 抛异常（不是 yield `error`）时，
已流给界面的正文不落盘 → 界面看到过、历史里没有。

**目标**：把流循环包进 try/catch，异常时按既有 `failed` 分支的口径落盘
（已收 text / reasoning + 未完成 tool_call 收敛为 error + 补齐配对），再转 `error` 事件。

**验收**：单测（provider 抛异常 → 历史里有那条部分消息且配对完整）；冒烟不变。

## T1.9 可选硬闸门（默认关闭）

**尊重 v34 决策**：不做用户设置项。做成**内核常量 + 运行档覆盖**（`RunProfile`），默认关闭。

**口径**：单次请求累计「新增 token」（用 T2.3 口径，**不是**每轮 `totalTokens` 累加）超阈值 → 落 `paused` + `pendingReason: 'budget'`。

**契约影响**：`JobPendingReason` 现在是 `'max-rounds' | 'aborted'`（`packages/shared/src/ipc/types.ts`），
`AgentLoopEvent.done.pendingReason` 同款 → 新增取值属 `shared/src/ipc/**` 契约改动 → **走 risk 分支**，
并用 `pnpm typecheck` 确认 preload 字面量通道表是否需要同步（通道名不变时通常不需要，但必须验证）。

**验收**：默认关闭时行为逐字不变；打开时单测覆盖「超阈值 → paused → 续跑 → done」。

## 阶段验收汇总

- `pnpm vitest run packages/agent-core/src/loop packages/agent-core/src/session packages/agent-core/src/llm packages/agent-core/src/host`（根目录跑）
- `pnpm build:packages` → `pnpm typecheck`
- **全量冒烟**（本阶段命中触发面）：`$env:AURORA_SMOKE='1'; pnpm dev`，记 `SUMMARY n/n`
- 若改了事件 / 契约：定向截图（对话窗「上下文详解」条、任务面板 paused 态）
- 产出 `artifacts/01-context-and-recovery.md`：每张卡的实测数据（裁剪前后请求体大小、溢出恢复是否触发、重试退避实际延迟）
