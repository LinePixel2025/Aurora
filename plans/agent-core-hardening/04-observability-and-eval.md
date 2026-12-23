# 阶段 4 · 可观测性与评测

> 依赖：T0.5（夹具约定）、T0.3（`advanced.trace.enabled`，若用户允许新增字段）。
> 覆盖缺陷：D12。
> 本阶段**不改 Agent 行为**，只加旁路观测与评测；可与阶段 1 / 2 全程并行。

## 阶段不变量

1. **不得新增会发对话请求的后台链路**（否则顶掉冒烟第一次请求）；trace 只记录，不调用模型。
2. 观测代码不得改变事件序列、请求体、落盘内容——**默认关闭时零副作用**（单测断言）。
3. 脱敏口径与现有 Logger 一致：凭据一律 `***`；工具入参按现有 `rendererToolInput` 的思路只留形状 / 展示字段，不落原值。
4. 不引入运行时重依赖进 `agent-core`；评测工具只作为 **devDependency**。

## T4.1 结构化 trace

**现状**：全仓无 trace / metrics / eval 实现；只有按天轮转的 Logger。真实模型下的提示词回归、工具选择退化、上下文膨胀**完全不可见**。

**目标**：一次请求落一条结构化 trace（JSONL），可回答「这一轮花了多少 token、跑了哪些工具、压缩有没有触发、为什么失败」。

**字段建议**（实施前定稿）

- 请求级：`requestId` / `sessionId` / `origin` / `model` / `providerId` / `startedAt` / `endedAt` / 终态（`done` / `paused` / `aborted` / `error`）+ `pendingReason`。
- 轮级：`round` / `promptTokens` / `completionTokens` / `cachedTokens` / `finishReason` / `durationMs` / `toolCalls[]`（名称、敏感度、是否错误、耗时）/ 是否触发轮内压缩或溢出恢复 / 重试次数与原因。
- 压缩级：丢弃条数、摘要字数、是否落盘、summarizer 是否失败。

**关键口径**

- 落盘位置 `<userData>/traces/`，按天轮转 + 保留份数常量；开关走 `advanced.trace.enabled`（默认关）。
- **不进 IPC**（本轮不做 UI 面板，避免契约改动）；写盘异步、失败降级为 `warn`（与 Logger 同款）。
- 不得阻塞热路径；不得在 trace 里落凭据 / 完整工具入参 / 用户正文全文（按需落长度与哈希）。
- 与 `packages/agent-core` 的关系：trace 采集点在内核（循环事件 / host 事件），**落盘实现在主进程**（内核只发事件或调注入端口）。

**验收**：单测（字段完整性、脱敏、开关关闭零落盘、写失败降级）+ `pnpm typecheck` + 冒烟条数与基线一致。

## T4.2 真实模型评测基线

**目标**：用真实模型跑固定任务集，把「提示词 / 工具面 / 上下文治理」的退化变成可比数字。

**任务集建议**（12–20 条，覆盖本轮改动面）

- 单文件问答、跨目录调研（触发 `grep` / `glob`）、改文件（`edit_file`）、跑命令（`run_command`）、
  计划模式（`/plan` → 批准 → 执行）、子代理派生（`task` 读 / 写档）、长任务（刻意触发轮内压缩与溢出恢复）、
  MCP 调用、Computer Use（单独档，可选）。

**判据**：工具选择正确率、是否重复调用同一工具、是否违反项目约定（AGENTS.md 注入是否生效）、
轮次数、token 消耗、是否出现 400 / 截断 / 超时。

**关键口径**

- 工具：**默认先自建 cassette 回放**（不引 dev 依赖）；`promptfoo`（MIT，devDependency）为可选，须用户确认后再引入（见 `artifacts/decisions.md` 未答复项 #5）。
- **默认不进 CI**（需要 API Key 与预算）；基线写 `artifacts/04-eval-baseline.json`，之后每阶段回归对比。
- 可复现：固定 temperature / 记录模型版本与日期；失败用例保留完整 trace（T4.1）。

**验收**：脚本可跑、基线落盘、失败可复现；`pnpm typecheck` 绿；冒烟条数不变。

## T4.3 回归接入 CI（手动触发）

**现状**：CI 按需触发（`format:check → lint → typecheck → test → build`），唯一自动运行的是每周 CodeQL。

**目标**：把评测 / trace 自检做成**可选 job**（`workflow_dispatch` 输入开关），默认路径与门禁完全不变。

**关键口径**：改动 `.github/workflows/**` 属 AGENTS.md 的「发布流程」高风险类 → **走 risk 分支 + 自审 PR**；
不改 `scripts/release*.mjs` / `electron-builder.yml` / `docs/09`。

**验收**：手动触发可跑；默认 CI 顺序与耗时不变。

## 阶段验收汇总

- `pnpm typecheck` + 新增脚本自检
- 冒烟重跑，条数与 `artifacts/00-baseline.md` 一致
- 产出 `artifacts/04-observability-and-eval.md`（trace 样例、评测基线与判据）
