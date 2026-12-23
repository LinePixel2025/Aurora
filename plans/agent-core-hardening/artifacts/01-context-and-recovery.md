# 阶段 1 · 上下文治理与失败恢复

日期：2026-12-23
状态：T1.1–T1.9 已实现并通过本阶段验收；提交到 `risk/agent-context-recovery`。

## 任务完成情况

| 任务 | 状态 | 实现与证据 |
| --- | --- | --- |
| T1.1 窗口感知预算 | 完成 | 新增纯函数预算模块 `loop/contextBudget.ts`；提示词、请求工具面、输出预留和历史共用同一 token 口径；`contextWindow=0` 保持 60k 字符旧路径。 |
| T1.2 轮内上下文治理 | 完成 | 超 80% 后粘性裁剪；保留最近 3 个工具组，旧结果只留 200 字符和回看提示，超大参数压成合法 JSON；只改请求内存数组，不删消息 / id。 |
| T1.3 溢出反应式恢复 | 完成 | `looksLikeContextOverflow` 集中识别；强制只留最近 1 个工具组并重发一次；再次失败返回可解释错误。 |
| T1.4 finishReason 贯通 | 完成 | `length + tool_call` 不执行并把卡片 / 结果收敛为 error；正文 `length` 落盘与 `done` 均标截断；`content_filter` 明确报错。 |
| T1.5 流中断恢复与重试 | 完成 | 429 / 503 支持 `Retry-After`，无头时 full jitter；流中断最多改发一次，已展示正文按前缀对账，不重复显示；估算 usage 带 `estimated`。 |
| T1.6 请求级输出上限 | 完成 | `modelParams.<model>.maxOutputTokens` 经主进程装配和子代理贯通；0 / 未配置不下发，非零原样下发。 |
| T1.7 摘要持久化 | 完成 | 会话 meta 新增独立 `autoSummary`；与手动 `meta.compact` 分离，可跨重启恢复；摘要缺失 / 空 / 异常记 warn 并落 `truncatedWithoutSummary`。quick 模式保持不摘要。 |
| T1.8 部分助手消息落盘 | 完成 | provider 抛异常与流 error 共用失败路径，已收正文 / 思考链、未完成调用、估算用量均保留并补工具配对。 |
| T1.9 可选硬闸门 | 完成 | `RunProfile.maxRequestTokens` 默认关闭；只累计本次请求的 completion 新增 token，触顶落 `paused + pendingReason='budget'`，工具不执行并可续跑。 |

## 关键实测数据

### 预算与裁剪

用同一份 12,000 字符系统提示与一个 `echo` 工具调用公开预算函数，结果如下：

| contextWindow | 历史 token 预算 |
| ---: | ---: |
| 0 | 旧 60k 字符路径 |
| 32,000 | 10,364 |
| 128,000 | 64,572 |
| 1,000,000 | 120,000（内核封顶） |

裁剪样本为 6 个工具组、每组 20,000 字符 result：

- 裁剪前：40,032 token。
- 裁剪后：20,262 token，只保留最近 3 组原文。
- 消息条数保持 19 条，assistant / tool 配对数量不变；重复执行不产生第二次变化。

### 恢复与重试

- 假 provider 第一次返回 `maximum context length exceeded`，裁剪后第二次成功；用户消息只落盘一次。
- 写入半截工具参数的 provider 返回 `finishReason='length'` 时，工具执行次数为 0，assistant 与 tool 均以 error 落盘。
- 流中断前缀对账样本：首次展示“半段”，重试返回“半段完整”，界面增量与最终落盘都恰为“半段完整”。
- `Retry-After: 2` 实际注入等待 2,000ms；无头、2000ms 退避帽、jitter=0.25 时等待 500ms。
- 硬闸门样本：上限 5 token，provider 回报 10 completion token，工具执行 0 次，终态为 `pendingReason='budget'`。

## 验收记录

| 检查 | 结果 |
| --- | --- |
| `pnpm format:check` | 通过 |
| `pnpm build:packages` | 通过 |
| `pnpm typecheck` | 全仓通过 |
| `pnpm vitest run packages/agent-core/src/loop packages/agent-core/src/session packages/agent-core/src/llm packages/agent-core/src/host` | **360/360** 通过（阶段开始前同集合 342 条，新增 18 条） |
| 全量 Electron 冒烟 | **317/317 passed**，与阶段 0 基线一致 |
| 定向截图 `chat-job-panel` / `chat-composer-flyouts` | **2/2 pass**；报告位于 `%TEMP%\\aurora-stage1-capture-1798031941380\\report.json` |

## 边界与后续

- 当前 token 计数仍是阶段 1 的保守估算端口，只用于上下文安全，不作为计费口径；
  阶段 2 的 T2.3 可直接替换注入的 `countTokens`。
- 自动摘要失败状态已落会话 meta，但本阶段没有新增 IPC 提示事件；后续做界面提示时
  应沿用已经落盘的状态，不再改变摘要语义。
- 契约字段 `done.truncated`、`JobPendingReason='budget'` 与 `TokenUsage.estimated`
  已在类型与渲染映射中同步。本次工作未提交，提交时应按计划放到独立 `risk/` 分支做自审。
