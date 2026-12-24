# Aurora Agent 内核加固与开源能力整合 — 计划总览

> **状态：已归档（2026-12-24）。阶段 0–6 已完成并合入 `main`；T6.3 发布准备属条件项，本轮未触发。**

> 本目录是「Agent 内核加固 + 开源 harness 能力整合」议题的**执行计划**。
> **本文件是总文档**：缺陷台账、任务矩阵、阶段依赖、硬约束、分支策略、验收档位、风险与决策记录都在这里；
> 各阶段任务书是同目录的 `0X-*.md`，每张任务卡自包含，可直接当工作指令用。
> 本目录只放计划与产出物，**不放实现代码**；产出物统一写 `plans/archive/agent-core-hardening/artifacts/`。
>
> 议题来源：2026-12-23 对 `packages/agent-core` + 主进程装配层的一次只读评审（缺陷编号 D01–D16 沿用该次评审）。

## 0. 开工指引（先读这一节）

1. **工作目录**：`D:\AICOP\Projects\Aurora`。
2. **先看 git 现状**：本轮工作树已有他人未提交改动（`AGENTS.md` 被修改；`plans/00-baseline-and-git.md` … `plans/05-optimization.md` 与 `plans/README.md` 被删除）。
   `plans/aurora-desktop-performance.md` 与 `plans/artifacts/` 属已跟踪文件（提交 `60a03a0`），本计划不动它们；
   本目录 `plans/archive/agent-core-hardening/` 目前**未跟踪**，是否提交由用户决定。
   硬约定：**禁止** `stash` / `checkout` / `switch` / `reset` / `clean` / `restore`；提交只 `git add` 自己改的文件（绝不 `git add -A` / `commit -a`）；改文件前先 `git status --porcelain <路径>` 确认没被他人改动。
3. **先读**：本文件 → `artifacts/00-baseline.md`（阶段 0 产出，未产出前先跑 T0.1）→ 当前阶段任务书。
4. **命令口径**：
   - 单测一律根目录 `pnpm vitest run <文件或目录>`（**别用** `pnpm --filter <pkg> test`，根 `vitest.config.ts` 的 `include` 是根相对路径）。
   - 改了 `packages/shared/src/**` 或 `packages/agent-core/src/**`：先 `pnpm build:packages`（或单包 build）再跑下游 typecheck；进端到端（dev / smoke / capture）前也必须 build。
   - 跑 Electron 前清 `ELECTRON_RUN_AS_NODE`；无 TTY 时用 `pnpm --config.verify-deps-before-run=false exec …` 绕过（**不要**写进 `package.json`）。
   - 冒烟默认定向（`AURORA_SMOKE_ONLY=<段>`）；命中「全量冒烟触发面」才跑全量（见 §6）。
5. **阶段推进规则**：每阶段 **先改文档（docs-first）→ 再改代码 → 再验收 → 写 artifacts → 才进下一阶段**。任何阶段红了先修，不要带着红基线进下一阶段。

## 1. 议题与结论

**结论**：Aurora 的 Agent 内核工程纪律很好（`agent-core` 纯 Node 零依赖、端口注入、工具配对修复、prompt cache 前缀稳定化、三档权限 + 项目根 realpath + 写前快照），但能力层面停在「单次请求一次性压缩 + 循环内上下文只增不减」阶段。短板集中在四处：**上下文治理、失败恢复、子代理信息继承、MCP 协议代差**。

**开源整合结论**：可以整合，但要分三类——

- **直接接**（依赖 + 主进程适配层注入端口）：官方 MCP SDK、tokenizer（`js-tiktoken`）、JSON Schema 校验（`ajv`）、评测 / trace（`promptfoo` / OpenTelemetry）。
- **只借设计不借代码**：opencode（compaction、工具契约）、Codex CLI（AGENTS.md / rollout）、Aider（repo map）、Letta（记忆分层）、OpenAI Agents SDK / LangGraph（子代理 handoff）。
- **不碰**：Claude Code（闭源）、GPL / AGPL 家族、Vercel AI SDK 整体替换 provider 层、Windows 沙箱（无可抄实现）。

**本轮明确不做**（进 §11 候选池）：OS 级沙箱、Anthropic 原生协议、子代理递归派生、记忆分层、repo map、持久交互式 shell。

## 2. 缺陷台账（D01–D16）

| 编号 | 缺陷 | 证据（相对本文件） | 严重度 | 任务 |
| --- | --- | --- | --- | --- |
| D01 | 循环内上下文只增不减：压缩只在请求开始前做一次，循环内每轮把全部工具结果原样追加；`context_length_exceeded` 全仓零处理 | [agentHost.ts](../../packages/agent-core/src/host/agentHost.ts) · [agentLoop.ts](../../packages/agent-core/src/loop/agentLoop.ts) | 高 | T1.2 / T1.3 |
| D02 | 预算按字符（`DEFAULT_MAX_CHARS = 60_000`）且与模型窗口脱节；`contextWindow` 只用于 UI 进度条；循环从不发 `maxTokens` | [history.ts](../../packages/agent-core/src/session/history.ts) · [schema.ts](../../packages/shared/src/config/schema.ts) · [openai-compat.ts](../../packages/agent-core/src/llm/openai-compat.ts) | 高 | T1.1 / T1.6 / T2.3 |
| D03 | `finishReason` 产出但无人消费：`length` 截断时半截 tool_call 参数原样落盘并以「参数不是合法 JSON」回填 | [agentLoop.ts](../../packages/agent-core/src/loop/agentLoop.ts) | 高 | T1.4 |
| D04 | 流中途失败不可恢复：重试只覆盖响应头阶段（无抖动、不认 `Retry-After`）；流中断走 error 事件、丢弃已累积 tool_call、usage 丢失 | [transport.ts](../../packages/agent-core/src/llm/transport.ts) · [openai-compat.ts](../../packages/agent-core/src/llm/openai-compat.ts) | 高 | T1.5 |
| D05 | 子代理信息饥饿：提示词只有 persona + 工具清单；`mcp.*` 一律排除；不能 ask_user / submit_plan / 递归；回传只有最终正文 | [task.ts](../../packages/agent-core/src/tools/task.ts) | 高 | T3.1 / T3.2 / T3.3 |
| D06 | 工具面无按需裁剪：63 个内置工具全量进每个请求，预算只告警不阻断；插件 64 + MCP 64 无跨来源总闸（最坏 191 > 128）；提示词重复列一遍 name+description | [budget.ts](../../apps/desktop/src/main/tools/budget.ts) · [systemPrompt.ts](../../packages/agent-core/src/context/systemPrompt.ts) | 中 | T3.4 / T3.5 |
| D07 | MCP 客户端停在 `2024-11-05` 子集：无 resources / prompts / sampling / elicitation / OAuth / list_changed；`normalizeSchema` 丢 `$ref` / `$defs` / `anyOf`；图片与 structuredContent 变占位符；结果无长度上限；全部 `confirm` 且不并发 | [client.ts](../../packages/agent-core/src/mcp/client.ts) | 中 | T2.1 / T2.2 / T2.5 |
| D08 | 摘要只在内存（`summaries` Map），自动压缩结果重启即失；quick 窗口模式直接跳过摘要；summarizer 缺失 / 抛错时静默退化为纯截断 | [agentHost.ts](../../packages/agent-core/src/host/agentHost.ts) · [history.ts](../../packages/agent-core/src/session/history.ts) | 中 | T1.7 |
| D09 | 会话存储整文件重写（`JSON.stringify(payload, null, 2)` + 300ms 防抖）+ 2000 条环形上限静默丢最旧；无 append-only 日志 | [store.ts](../../packages/agent-core/src/session/store.ts) | 中 | T5.2 |
| D10 | 无 token / 成本闸门；`usedTokens` 按每轮 `totalTokens` 累加（重复计上下文），只是统计 | [agentLoop.ts](../../packages/agent-core/src/loop/agentLoop.ts) | 中 | T2.3 / T1.9 |
| D11 | 工具入参无 schema 校验（只有 `JSON.parse` + 各工具手写校验）；工具错误一律文本回填，无瞬时 / 永久区分、无幂等重试 | [agentLoop.ts](../../packages/agent-core/src/loop/agentLoop.ts) | 中 | T2.4 / T2.6 |
| D12 | 无 trace / metrics / eval：端到端只有桩 LLM 冒烟，真实模型下的提示词回归、工具选择退化、上下文膨胀不可见 | 全仓无 `otel` / `trace` / `eval` 实现 | 中 | T4.1 / T4.2 / T4.3 |
| D13 | 安全默认值偏宽：默认档 `auto`（完全权限、不弹卡）+ 无 OS 级沙箱；工具结果「视为数据」只靠提示词，无结构隔离 | [schema.ts](../../packages/shared/src/config/schema.ts) · [systemPrompt.ts](../../packages/agent-core/src/context/systemPrompt.ts) | 中 | T5.1 |
| D14 | 四个 god module：`agentHost` 1518 行 / `store` 2037 / `agentLoop` 1405 / `task` 805 | 同名文件 | 低 | T5.4 |
| D15 | 图片缓存进程级不淘汰，长会话内存单调增长 | [agentHost.ts](../../packages/agent-core/src/host/agentHost.ts) | 低 | T5.3 |
| D16 | provider 抛异常时已流给界面的部分正文不落盘（`appendAssistant` 在流循环之后） | [agentLoop.ts](../../packages/agent-core/src/loop/agentLoop.ts) | 低 | T1.8 |

## 3. 任务矩阵与阶段总览

| 阶段 | 任务 | 依赖 | 主要验收 | 分支 |
| --- | --- | --- | --- | --- |
| 0 · 基线与护栏 | T0.1 基线复跑与冻结 / T0.2 缺陷台账与不变量评审 / T0.3 一次性配置迁移 v52 / T0.4 开源依赖与许可证核对 / T0.5 冒烟与单测夹具约定 | — | `pnpm verify` + 全量基线绿 + `THIRD_PARTY_NOTICES` 骨架 | **risk/agent-config-v52**（仅 T0.3） |
| 1 · 上下文与失败恢复 | T1.1 窗口感知预算 / T1.2 轮内上下文治理 / T1.3 溢出反应式恢复 / T1.4 finishReason 贯通 / T1.5 流中断恢复与重试 / T1.6 输出上限 / T1.7 摘要落盘 / T1.8 部分消息落盘 / T1.9 可选硬闸门 | T0.1 / T0.5 | 相关 vitest + 全量冒烟 + typecheck | 改到 IPC / shared-browser 时另开 risk 分支 |
| 2 · 协议与计量 | T2.1 官方 MCP SDK 替换 / T2.2 MCP 结果上限与敏感度策略 / T2.3 真实 token 计量与用量修正 / T2.4 入参 schema 校验 / T2.5 工具结果统一上限 / T2.6 工具错误分类与幂等重试 | T0.3 / T0.4 / T1.1 | `pnpm vitest run packages/agent-core/src/mcp` + 全量冒烟 | 视是否新增依赖而定 |
| 3 · 子代理与工具面 | T3.1 子代理上下文继承 / T3.2 子代理 MCP 只读访问 / T3.3 结果结构化回传 / T3.4 工具面按需裁剪 / T3.5 跨来源工具总闸 | T1.2 / T2.1 | 相关 vitest + 全量冒烟 + 定向截图（子代理页 / 工具面） | 改 shared-browser 时另开 risk 分支 |
| 4 · 可观测性与评测 | T4.1 结构化 trace / T4.2 真实模型评测基线 / T4.3 回归接入 CI（手动触发） | T0.5 | 新增脚本自检 + typecheck + 不影响冒烟基线 | 无（只加 dev 依赖与旁路落盘） |
| 5 · 安全与存储 | T5.1 默认档与工具结果隔离 / T5.2 会话存储改造（完整 JSONL） / T5.3 图片缓存 LRU / T5.4 内核模块拆分 | T1.x / T2.x | 相关 vitest + 全量冒烟 + 迁移回归 | T5.2 单独 `risk/session-jsonl` 分支 |
| 6 · 收尾 | T6.1 文档定稿 / T6.2 全量验收 / T6.3 发布准备（仅用户决定发布时） | 全部 | 全量单测 + 全量冒烟 + 三轮 capture + Center Web | 发布流程改动走 risk 分支 |

依赖关系（简图）：

```
T0.1 基线 ──┬─> 阶段 1（上下文 / 恢复）──┬─> 阶段 3（子代理 / 工具面）──┐
            ├─> 阶段 2（MCP / 计量）─────┘                              ├─> 阶段 5（安全 / 存储）──> 阶段 6
            └─> 阶段 4（trace / 评测，可全程并行）───────────────────────┘
```

阶段 1 与阶段 2 改的是不同文件域（`session/history` + `loop` + `llm` vs `mcp/**` + `tools/registry`），**可以并行**，但都在 `agent-core` 里写文件 → 并行时用 `git worktree`，不要同树切分支（AGENTS.md：开分支前确认没有其它会话 / 子代理在同一工作树写文件）。

## 4. 硬约束与不变量（每阶段都要守住）

1. **`agent-core` / `modes` 不得依赖 Electron / DOM**，保持纯 Node 可独立单测。
2. **`agent-core` 运行时零第三方依赖是现状而非硬规则**：新增依赖必须先在 T0.4 决策——默认走「主进程适配层 + 端口注入」，内核只认接口；确需进内核的，必须纯 JS、无原生绑定、无动态 `require`（`agent-core` 会被内联进 CJS 主进程，见 [electron.vite.config.ts](../../apps/desktop/electron.vite.config.ts)）。
3. **preload 自包含**：改 IPC 契约必须同时改 `packages/shared/src/ipc/channels.ts` 与 `apps/desktop/src/preload/channels.ts`（有编译期双向断言）。
4. **工具配对链不变量**：`assistant(tool_calls)` 之后必须紧跟每个 `tool_call_id` 各自的 tool 消息；任何压缩 / 裁剪 / 落盘改动都要过 `repairToolCallPairs` 的既有口径。
5. **提示词静态前缀稳定**：易变小节一律留在 `VOLATILE_SECTION_TITLES` 之后；工具数组按名字排序；工具清单与请求体同序。
6. **不复活 v34 已删的概念**：轮次上限仍是内核常量 `RUNAWAY_MAX_ROUNDS`；**不把 token 预算 / 轮次上限做成用户设置项**——本轮用「窗口感知压缩 + 可选硬闸门（默认关闭、内核常量）」替代。
7. **桩 LLM 分流**：新增任何会发对话请求的后台链路（压缩器、trace 摘要等）必须带专属标记 + 桩里加分流，并排除在 `chatRequests` / 定型快照之外，否则顶掉冒烟对话链路。
8. **写前快照顺序不能换**：`resolveWithin` → `capture`（存原内容）→ 写盘；主写失败不回滚快照。
9. **确认四态语义不变**：`true` / `'always'` / `'machine'` / `false` 的出处区分不许合并（`approvedByUser` 决定 `allowOutside`）。
10. **改动 `shared` / `agent-core` 后先 build 再下游 typecheck**；进端到端前也要 build。

## 5. 分支与合并策略

- **必须开 `risk/<主题>` 短命分支 + 自审 PR 的四类**（AGENTS.md）：
  - 配置 Schema 迁移 → T0.3（`risk/agent-config-v52`）；
  - IPC 契约 → 任何新增通道 / 事件的任务（阶段 1 的压缩事件、阶段 4 的 trace 开关若走 IPC）；
  - 两端共享渲染资产（`packages/shared/src/browser/**`）→ 上下文详解条口径、子代理页、工具面展示；
  - 发布流程 → 阶段 6（若动 `scripts/release*.mjs` / `electron-builder.yml` / `.github/workflows/**` / `docs/09`）。
- 合并一律 **squash**，合并后删分支；**tag 只能从 `main` 打**。
- PR 不是门禁，检查靠本地命令；需要干净环境时 `gh workflow run ci.yml --ref <分支>`。
- **本计划额外要求开 `risk/` 分支的**（高风险但不在上表四类）：T5.2 会话存储完整 JSONL（`risk/session-jsonl`）；
  T2.1 若把 `@modelcontextprotocol/sdk` 写进主进程 `package.json`（视改动面开 `risk/mcp-sdk`）。

## 6. 验收档位（按 AGENTS.md 的表）

| 阶段 | 提交前必跑 |
| --- | --- |
| 0 | `pnpm verify`（配置层，断言 `version === CONFIG_VERSION` 与迁移条数）+ `pnpm typecheck` + `pnpm vitest run packages/shared/src/config` + T0.1 的基线记录 |
| 1 / 2 / 3 / 5 | 命中「全量冒烟触发面」（`agent-core/src/{agentHost,loop,session,tools}/**`、`main/tools/**`）→ **全量冒烟** + 相关 vitest + `pnpm typecheck`；改渲染层 / 文案再加定向截图；改 `shared/src/browser/**` 两端（桌面 + Center Web）都要截 |
| 4 | `pnpm typecheck` + 新增评测 / trace 脚本自检 + 确认冒烟基线条数未变 |
| 6 | 全量单测 + 全量冒烟 + 全量截图（三轮覆盖 143 checks）+ Center Web `verify:web`（基线 114/114） |

冒烟口径提醒：全量约 40 秒、断言数随本机配置浮动（历史实测 312 / 313），**以当轮 `SUMMARY` 为准**；capture 恒红项是范围外的 `chat-model-picker`，`chat-preview-tool` / `settings-llm-models` 见过轮换红，先问「是不是筛选跑 / 环境抖动」再当回归。

## 7. 开源依赖与许可证（T0.4 落地）

| 候选 | 许可证（**落地前必须复核**） | 用途 | 接入方式 | 主要风险 |
| --- | --- | --- | --- | --- |
| `@modelcontextprotocol/sdk` | MIT | 替换自研 MCP 客户端 | 主进程适配层包一层 `McpTransport` 端口，内核 `mcp/client.ts` 保留 hub 语义 | 依赖 `zod` / `eventsource`；协议行为变化要重写 `mcp/*.test.ts` |
| `js-tiktoken` | MIT | 真实 token 计量 | 端口注入（`countTokens(text, model)`），缺省回落字符估算 | 各模型 tokenizer 不同 → 只作预算口径，不作计费口径 |
| `ajv` | MIT | 工具入参 JSON Schema 校验 | 端口注入 + 编译缓存 | Schema 宽容度（`strict: false`），别把模型的小错变成硬失败 |
| `promptfoo` | MIT | 真实模型评测基线 | **devDependency**，独立脚本（**待确认；默认先自建 cassette**） | 需要真实 API Key 与预算；默认不进 CI |
| OpenTelemetry（JS） | Apache-2.0 | 结构化 trace | 先落本地 JSONL，导出器后置 | 体积与主进程内联；建议只取 `@opentelemetry/api` 语义、落盘自写 |
| opencode（`sst/opencode`） | MIT | compaction / 工具契约 / 权限规则 | **只借设计**（docs/06 §20 已在借） | 无 |
| Codex CLI（`openai/codex`） | Apache-2.0（Rust） | AGENTS.md / rollout / 压缩思路 | **只借设计** | 核心是 Rust，无法直接复用 |
| Aider | Apache-2.0（Python） | repo map 思路 | **只借设计**（候选池） | tree-sitter 原生绑定只能放主进程 / `utilityProcess` |
| Letta / LangGraph / OpenAI Agents SDK | Apache-2.0 / MIT / MIT | 记忆分层、子代理 handoff | **只借设计**（候选池） | 无 |
| Claude Code | 闭源 | — | **不碰** | 许可风险 |
| Vercel AI SDK | Apache-2.0 | provider 抽象 | **不整体替换**（现有 transport 已承载 abort / 代理 / 降级语义） | 丢掉既有不变量 |
| Windows 沙箱 | — | — | **无可抄实现**，自研（候选池） | — |

合规要求：MIT / Apache-2.0 与本项目 MIT 兼容；必须保留版权声明，Apache-2.0 还要处理 `NOTICE`。**新增 `THIRD_PARTY_NOTICES.md`（T0.4）**，并在引入每个依赖时补一条：名称、版本、许可证、用途、是否进运行时 bundle。

## 8. 风险登记

| 风险 | 影响 | 缓解 | 回滚触发条件 |
| --- | --- | --- | --- |
| 轮内压缩破坏工具配对链 → 服务端 400 | 会话彻底不可用 | 压缩只在「整组」边界动刀；复用 `repairToolCallPairs`；单测覆盖半组 / 孤儿 / 环形截断 | 冒烟出现 400 类断言红 |
| 摘要质量下降导致模型「失忆」 | 长任务退化 | 保留最近 N 轮原文 + 摘要只压更早部分；摘要文本带「仅供回忆」标注（已有） | 评测基线（T4.2）长任务成功率下降 |
| 官方 MCP SDK 行为差异（超时 / 取消 / 断线） | MCP 工具不可用或挂死 | 保留 hub 的重连 / 降级 / 配额语义；逐服务器灰度（先 stdio 后 http） | 冒烟 MCP 段红或出现挂死 |
| token 计量与真实计费偏差 | 预算误判 | 明确「预算口径 ≠ 计费口径」；用 provider 回传的 `usage` 做展示与统计 | 出现误压缩 / 漏压缩 |
| 会话存储改造（完整 JSONL，已定）破坏历史读取 / Center 回放 | 历史丢失或界面空白 | 先只读迁移 + 双写校验 + 旧 `.json` 备份；`SESSION_FILE_VERSION` 递增；Center / 渲染层 / 冒烟全回归 | 任一历史读取断言红 |
| 配置迁移 v52 写错 → 整份配置被「备份 + 重建」 | 用户配置全丢 | 迁移只补缺失 / 非法值、不改正值；`modelParams` 走 `normalizeModelParams`；`pnpm verify` 断言版本与条数 | `pnpm verify` 红 |
| 新增后台对话链路顶掉冒烟第一次请求 | 冒烟 use_skill 五条断言齐红 | 专属标记 + 桩分流 + 排除 `chatRequests`（T0.5） | 冒烟基线条数变化 |

## 9. 决策记录（2026-12-23 用户确认）

已确认（原文与理由见 `artifacts/decisions.md`）：

| # | 决策 | 对计划的影响 |
| --- | --- | --- |
| 1 | **允许新增配置字段（CONFIG_VERSION 51 → 52）** | T0.3 按字段清单一次加齐；走 `risk/agent-config-v52` 分支 + `pnpm verify` |
| 2 | **接受用官方 MCP SDK 重写自研 MCP 客户端** | T2.1 直接替换协议层（`@modelcontextprotocol/sdk`），保留 hub 配额 / 重连 / 降级；T2.1a 只决定实现落点（内核保留 `client.ts` + 端口注入 vs 整体下沉主进程） |
| 3 | **会话存储直接上完整 append-only JSONL** | T5.2 按完整版设计（不再先做轻量版）；`SESSION_FILE_VERSION` 递增 + 迁移 + 备份，单独 `risk/session-jsonl` 分支 |

未答复项（**按默认口径继续，不阻塞**；如需改动请告知）：

| # | 问题 | 默认口径 |
| --- | --- | --- |
| 4 | 默认权限档 `auto` 是否调整 | 维持 `auto` 不变；T5.1 只做风险登记 + 工具结果结构隔离 |
| 5 | 是否允许 `promptfoo` 等 dev 依赖与真实模型评测预算 | 先自建 cassette 回放（不引 dev 依赖）；`promptfoo` 作为可选，确认后再加 |
| 6 | 阶段 1 / 2 是否并行 | 串行推进（更稳）；需要并行时用 `git worktree` |

## 10. 产出物约定

- `artifacts/00-baseline.md`：T0.1 的基线数据（typecheck / test / build / 冒烟 SUMMARY / capture 三轮 / Center Web）。
- `artifacts/0X-*.md`：每阶段的实施记录（改了什么、实测数据、踩坑、遗留）。
- `artifacts/decisions.md`：每个待确认问题的最终答复与理由（**先写这里再动代码**；已建，含 2026-12-23 三条确认）。
- `artifacts/licenses.md`：T0.4 的许可证复核结论（与 `THIRD_PARTY_NOTICES.md` 同步）。

## 11. 候选池（本轮不做，避免范围膨胀）

OS 级沙箱（AppContainer / 受限令牌 / 作业对象）· Anthropic 原生协议 provider · 子代理递归派生 · 记忆分层（Letta 式）· tree-sitter repo map（Aider 式）· 持久交互式 shell · 跨 provider 故障转移 · 工具结果语义去重 / 缓存。

## 12. 变更记录（追加）

- 2026-12-23：建立本计划（承接同日内核评审；阶段 0 未开工）。
- 2026-12-23：用户确认三项决策——新增配置字段（v52）、官方 MCP SDK 重写、会话存储完整 JSONL；同步改写 §3 / §5 / §8 / §9 与 T0.3 / T2.1 / T5.2。
- 2026-12-23：阶段 0 完成并冻结；T0.3 提交在 `risk/agent-config-v52`（`ed91f6b`），其余
  阶段 0 改动在主树。`pnpm verify` 26/26、主树冒烟 317/317；详见
  `artifacts/00-stage-summary.md`。
- 2026-12-23：T0.3 经 PR #34 squash 合并进 `main`（`4372bc8`），风险分支与 worktree 已删除；
  阶段 0 全部集成并推送。按用户要求停在阶段 0，不开始 T1.1。
- 2026-12-23：阶段 1（T1.1–T1.9）完成实现与验收：相关单测 360/360、全仓 typecheck、
  全量冒烟 317/317、定向界面截图 2/2；记录见 `artifacts/01-context-and-recovery.md`。
  涉及共享 IPC 契约的改动已提交并合入 `main`（`b73ec90`）；后续阶段从该提交继续。
- 2026-12-23：阶段 2（T2.1–T2.6）完成实现与验收：官方 MCP SDK 主进程适配、信任 /
  只读 / 并发策略、js-tiktoken 计量与用量分账、Ajv 入参校验、结果兜底上限与保守幂等
  重试全部落地；全仓 3739 条单测、全量冒烟 317/317、typecheck / desktop build 通过。
  提交 `079084d` 已合入 `main`，风险分支已合并；记录见
  `artifacts/02-protocol-and-metering.md` 与 `artifacts/02-mcp-spike.md`。
- 2026-12-23：阶段 3（T3.1–T3.5）完成实现与验收：子代理只读上下文继承（24k 预算）、
  带 `readOnlyHint` 的 MCP 只读访问（确认链钉回父会话）、结构化证据回传与快照 / 两端展示、
  工具组登记与 ClassRoom 的 `computerUse` 组裁剪、跨来源总闸 `TOOL_FACE_MAX_TOTAL = 128`
  （内置 → 已信任插件 → 未信任插件 → MCP，字典序确定性）全部落地；
  全仓 3763 条单测、全量冒烟 317/317、typecheck / build 通过，桌面截图 2/2、Center 定向 2/2。
  提交 `ef8bcb4` 已提交到 `main`，记录见 `artifacts/03-subagent-and-tool-face.md`；
  后续阶段从该提交继续。
- 2026-12-23：阶段 4（T4.1–T4.3）完成实现与验收：结构化 trace（内核纯内存采集 + 主进程
  按天 JSONL 落盘 / 7 份保留 / 脱敏 / 异步降级 / 默认关闭零采集）、16 条 cassette 评测语料与
  基线回放脚本、手动触发可选 CI job 全部落地；相关单测 175/175、全量冒烟 317/317、
  typecheck / 包构建通过，评测自检与基线对比 no regression。
  记录见 `artifacts/04-observability-and-eval.md` 与 `artifacts/04-eval-baseline.json`；
  主树提交 `64e890b`，CI 改动经 `risk/agent-eval-ci` 分支与 PR #35 squash 合入
  （`ab3b81a`），后续阶段从该提交继续。
- 2026-12-23：阶段 5（T5.1–T5.4）完成实现与验收：工具结果统一数据边界与权限风险说明、
  图片缓存 64 条 / 32 MiB LRU、会话存储 v8 append-only JSONL（半行恢复、原子 compaction、
  v7 原位迁移 / 可回滚、2000 条触顶告知）与四块纯搬迁全部落地；
  相关内核 715 条单测、全量冒烟 317/317、Center Web 116/116、build / typecheck 全绿。
  JSONL 每消息持久化基准写放大降低 99.29%，阶段记录见 `artifacts/05-safety-and-storage.md`；
  实现提交止于 `77200fa`，下一阶段 T6 尚未开始。
- 2026-12-24：阶段 6（T6.1–T6.2）完成：架构 / 依赖 / 内核 / 设置 / 界面 / 隐私 /
  Center / 路线图与当前实现重新对齐；全仓单测 3785、冒烟 317/317、桌面截图 153/153、
  Center Web 116/116、cassette 16/16，build / typecheck / lint / format / verify 全绿。
  验收中修复旧工具调用缺参数导致上下文预算崩溃的问题，并清理 lint 阻塞。
  提交 `70a0037` 已合入并推送 `main`，记录见 `artifacts/06-final-verification.md`。
  T6.3 等待用户明确决定发布，本计划代码实施阶段至此完成。
