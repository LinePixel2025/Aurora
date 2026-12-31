# 02 预算与用量口径（T02.4）

[阶段任务书](../../02-evaluation.md) · [实现说明](../../../../docs/06-agent-core.md) · [隐私边界](../../../../docs/11-privacy.md)

## 冻结上限（来自 [00 清单](../00/manifest.json)）

| 维度 | 每次尝试上限 | 当前授权 |
| --- | ---: | ---: |
| 模型请求次数 | 32 | 0（`authorizedRequests=0`） |
| 原始 Token（prompt + completion） | 500000 | — |
| 墙钟 | 300 秒 | — |
| 金额（微单位，1 元 = 1,000,000） | 0 | 0（`authorizedSpendMicros=0`） |

真实批次须在独立运行配置中显式锁定测试模型版本、价格、币种、单次与整批硬预算；本阶段没有修改冻结清单，也没有授予任何非零额度。

## 实现

- `packages/agent-core/src/llm/requestBudget.ts` 的 `RequestBudget`：发请求前**同步**检查并占用次数 / Token / 金额 / 墙钟，并发下不会出现「两个请求各自看到还剩 1 次」。
- `HttpTransport.fetchWithPolicy` 在**每次 HTTP 尝试**（含重试、协议降级、`stream_options` 降级）前预留；预留失败抛稳定错误码 `E_BUDGET`，不发 fetch、不重试。
- 流成功拿到 provider 原始 usage 时按实际 prompt / completion 结算；失败、取消、流中断或 provider 没回传 usage 时按预留额度保守计入（不退成 0）。
- 主对话、摘要与子代理共享同一个 `RequestBudget` 实例（`createProviderFactory` 的 `requestBudget` 选项）；正常应用不注入，行为与从前逐字一致。
- 未知价格（缺 `pricing` 或单价为 0 / 非有限值）、缺输出上限（请求体没有 `max_tokens` 且未注入默认值）一律拒绝启动，原因码稳定（`unknown-cost` / `unknown-tokens` / `requests` / `tokens` / `spend` / `time`）。

## 用量口径

- 费用与性能比较使用 provider 各次请求的原始 usage，经 `main/index.ts` 的 `onUsage` 核对；`agentLoop.ts` 的 `usedTokens` 对重复上下文按新增量记账，不得直接乘单价。
- 缺 usage 或价格记未知，按请求保守预留；无法预留则停。报告只写脱敏别名与参数摘要。
- `scripts/upgrade-eval.mjs --check` 与 `scripts/upgrade-compare.mjs` 把缺 usage 显式记为 `null`，零成功时 `tokensPerSuccess` 记不可计算。

## 验证

- `pnpm vitest run packages/agent-core/src/llm/requestBudget.test.ts`：11/11，其中「预算为 1 次时两个并发请求只有 1 个到达假上游」直接断言假上游调用数 = 1 且另一个请求返回 `E_BUDGET`；重试每次尝试预留；取消 / 无 usage 保守结算；未知价格 / 缺输出上限拒绝。
- `pnpm vitest run apps/desktop/src/main/provider-factory.test.ts`：22/22，含主对话 / 摘要 / 子代理共享同一预算、第三次被拒且假上游不再收到请求。
- `pnpm vitest run packages/agent-core/src/llm`：106/106；全仓 `pnpm typecheck` 通过。

## 回退

停用 `scripts/eval-agent-live.mjs` 并撤销测试凭据访问即可；`RequestBudget` 未被正常应用注入，移除注入点后行为回到基线，不涉及配置迁移或用户数据。
