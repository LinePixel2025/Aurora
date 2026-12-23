# T0.5 · 后台 LLM 请求与冒烟夹具护栏

## 1. 约定

主树新增 `packages/agent-core/src/llm/backgroundPrompt.ts`，集中定义：

- 统一前缀：`AURORA_BACKGROUND_REQUEST`；
- `backgroundPromptMarker(kind)`：生成 `AURORA_BACKGROUND_REQUEST:<kind>`；
- `hasBackgroundPromptMarker(content)`：供离线桩统一识别。

现有三条后台裸 provider 链路改用统一工厂：

- 自动标题：`session-title`；
- 智慧提醒汇总：`smart-digest`；
- 子代理起草：`subagent-draft`。

`smoke-llm.ts` 的通用 `isBackgroundRequest` 统一决定是否进入 `chatRequests` 与
`getRecordedRequests()`，不再维护三份手工排除名单。具体响应仍走各 kind 的专属分支；若新链路
只加前缀却漏掉专属分支，桩明确返回 HTTP 500，不会悄悄落入默认对话分流。

分类请求仍是独立协议分支：继续从 `chatRequests` 排除，但保留在带 `classify: true` 的定型快照中，
以维持既有的分类回归断言。

## 2. 单测护栏

- `backgroundPrompt.test.ts`：统一前缀、空 kind 拒绝、普通文本不误判；
- `smoke-llm.test.ts`：真实本地 HTTP 桩验证普通对话计数、标题后台请求隔离、未知后台 kind 显式 500。

相关 5 个测试文件共 47 条通过：

```text
backgroundPrompt.test.ts
smoke-llm.test.ts
session-title.test.ts
smart-reminder.test.ts
subagent-draft.test.ts
```

## 3. 验收

- agent-core 构建通过；
- 主树 `pnpm typecheck` 通过；
- 主树 `pnpm build` 通过，56.5s；
- 主树全量冒烟：`SUMMARY 317/317 passed`，48.4s，与 `00-baseline.md` 一致；
- 本任务没有新增循环 / Host 事件类型，因此无需增加事件断言。

结论：后续新增压缩器、摘要器、trace 摘要或评测后台请求时，必须复用统一前缀并在
`smoke-llm.ts` 增加对应专属响应分支；否则单测或冒烟会显式失败。
