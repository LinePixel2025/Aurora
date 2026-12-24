# 阶段 4 · 可观测性与评测 — 实施记录

> 对应任务卡：`04-observability-and-eval.md`（T4.1–T4.3，缺陷 D12）。
> 日期：2026-12-23。实现基线：`1d01ff2`（阶段 3 收口）。

## 1. T4.1 结构化 trace

### 改了什么

- 新增 `packages/agent-core/src/trace/types.ts` / `collector.ts`（纯内存、零文件系统依赖）：
  一次请求产出 `AgentTraceRecord`（`version: 1`）：
  - 请求级：`requestId` / `sessionId` / `origin` / `model` / `providerId` / `startedAt` /
    `endedAt` / `durationMs` / `status`（`done` / `paused` / `aborted` / `error`）/
    `pendingReason` / `error` / `truncated`；
  - 轮级：`promptTokens` / `completionTokens` / `cachedTokens` / `finishReason` /
    `durationMs` / `toolCalls[]`（名称、敏感度、是否错误、起止时间、耗时）；
  - 压缩：`history`（丢弃条数、摘要字数、是否落盘、summarizer 是否失败）、`in-round` /
    `overflow`（前后 token）；重试：`stream` / `overflow` 及原因。
- `agentLoop.ts` 新增可选 `onTrace` 回调（只传元数据）：记录轮内裁剪、溢出恢复、
  流中断重试与每轮 `finishReason` / 耗时；未注入时全部为空操作，不改变事件序列与请求体。
- `KernelAgentHost` 新增两个注入端口：`traceEnabled`（每次请求开始时读一次）与
  `traceSink`。开关关闭或未注入 sink 时不创建采集器、不注入循环回调；开启时从既有
  `usage` / `tool` / `done` / `error` 事件与历史压缩结果汇总，各终态路径统一 `finishTrace`。
  `traceSink` 抛错只记 `warn`，不影响请求。
- 主进程新增 `apps/desktop/src/main/trace.ts`：`TraceWriter` 异步串行写
  `<userData>/traces/trace-YYYY-MM-DD.jsonl`，按天轮转、保留 `TRACE_RETENTION_FILES = 7` 份；
  开关关闭时直接返回、不触碰文件系统；写失败降级为 `warn`；退出前 `close()` 等待队列
  （三个日志收尾点均已接入）。
- 脱敏边界：只落元数据，**不落用户正文、模型正文、工具入参 / 结果原值与凭据**；
  `sanitizeTraceText` 对错误消息等字符串截断到 300 字符并脱敏 Bearer / `sk-` 等形态；
  token 等数值统计字段不受影响。本轮不进 IPC、不新增设置页 UI。

### 测试

- `packages/agent-core/src/trace/collector.test.ts`：字段完整性、错误截断、终态映射。
- `packages/agent-core/src/host/agentHost.test.ts` 新增两条：
  - 开关关闭时即使注入 sink 也不产出记录；
  - 开启时一次请求一条记录，含两轮用量 / finishReason / `echo` 工具，且记录不含正文与工具入参。
- `apps/desktop/src/main/trace.test.ts`：关闭零落盘（目录都不创建）、按天文件与凭据脱敏、
  写失败降级、7 份保留策略、`sanitizeTraceText` 覆盖。

## 2. T4.2 真实模型评测基线（默认 cassette 回放）

- 语料：`evals/agent-core/corpus.json` 16 条固定任务，覆盖单文件问答、跨目录调研、改文件、
  跑命令、计划模式、子代理读 / 写档、长上下文压缩、MCP 只读 / 确认调用、Skill、任务清单、
  `view_image`、项目约定、内置浏览器、Office 读取。
- 回放：`evals/agent-core/cassettes.json`（离线观测夹具，不调用模型、不需要 API Key）。
- 脚本：`scripts/eval-agent-core.mjs` / `pnpm eval:agent`
  - 判据：必需 / 禁止工具、重复调用、项目约定违反、终态、轮次上限、token 上限；
  - `--self-test`：评分 / 重复调用 / 缺失工具 3 条断言 + 回归门禁自检；
  - `--out` 保存结果，`--compare <baseline>` 在通过率 / 工具选择正确率下降、重复 / 约定违反 /
    失败用例上升或单用例通过转失败时退出码 1。
- 基线：`plans/archive/agent-core-hardening/artifacts/04-eval-baseline.json`
  （16/16 通过，工具选择正确率 1，平均 2.5625 轮，token 合计 17035）。
- 口径说明：本机没有配置真实模型凭据，本次基线是 **cassette 回放基线**（验证评分链路与回归
  门禁），不是真实模型效果数据；后续有凭据时用同一判据与语料录制真实观测再更新基线。

## 3. T4.3 CI 手动触发

- `.github/workflows/ci.yml` 的 `workflow_dispatch` 新增布尔输入 `run_agent_eval`（默认 `false`）；
  新增独立 `agent-eval` job（`if: inputs.run_agent_eval == true`），只做 Node 自检与 cassette
  基线对比，不安装依赖、不调用模型。
- 默认 `verify` job 的顺序（install → build packages → format → lint → typecheck → test → build）
  与耗时不变。
- 按 AGENTS.md，`.github/workflows/**` 属发布流程高风险类：该改动在 `risk/agent-eval-ci`
  短生命周期分支提交，经自审 PR #35 squash 合入 `main`（`ab3b81a`），分支已删除；
  其余阶段改动在主树（`64e890b`）。

## 4. 验收实测（2026-12-23）

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 工作区包构建 | `pnpm --filter @aurora/agent-core build` | 通过 |
| 类型检查 | `pnpm typecheck` | 通过 |
| 相关单测 | `pnpm vitest run packages/agent-core/src/trace packages/agent-core/src/host/agentHost.test.ts packages/agent-core/src/loop apps/desktop/src/main/trace.test.ts` | **175 / 175 通过**（5 个文件） |
| 全量冒烟 | `AURORA_SMOKE=1 pnpm dev` | **317 / 317 通过**（与基线一致） |
| 评测自检 | `node scripts/eval-agent-core.mjs --self-test` | 通过 |
| 基线回放 | `node scripts/eval-agent-core.mjs --compare plans/archive/agent-core-hardening/artifacts/04-eval-baseline.json` | 16/16，no regression |
| 格式化 | `pnpm exec prettier --write <本次改动文件>` | 通过 |

## 5. 遗留 / 后续阶段

- 阶段 5（安全与存储）、阶段 6（收尾）尚未开始。
- 真实模型在线录制（调用 provider 产出 cassette / 新基线）未在本机执行：默认口径不引
  `promptfoo` 等依赖、没有可用 API Key；脚本与判据已就绪，接入在线 runner 时只需把观测
  写成同一 cassette 结构。
- trace 只做旁路落盘，本轮不做 UI 面板、不新增 IPC。
