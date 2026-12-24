# 阶段 2 · 协议与计量现代化

> 依赖：T0.3（配置字段）、T0.4（依赖与许可证决策）、T1.1（预算口径）。
> 覆盖缺陷：D07 / D02（计量部分）/ D10 / D11。
> 本阶段改 `agent-core/src/{mcp,tools,llm}/**` + 主进程适配层 → **命中全量冒烟触发面**。

## 阶段不变量

1. **MCP 降级语义不变**：任何失败都降级为状态灯 + 日志，**绝不抛到 Agent 主流程**。
2. **配额与命名不变**：`MCP_TOOL_FACE_LIMIT = 64`、按「服务器名 + 工具名」字典序跨服务器分配、`mcp.<server>.<tool>` 命名、
   断开时按名单 `unregister`（同名内置工具必须被恢复）。
3. **重连语义不变**：stdio 意外断开 1s 起步指数退避、封顶 60s、最多 5 次；主动 `close()` / `reconfigure()` 不重连。
4. **新增依赖默认不进 `agent-core`**：走主进程适配层 + 端口注入（见总文档 §4.2 与 T0.4 结论）。
5. 默认行为逐字不变：新能力全部挂在「用户显式配置 / 显式能力」后面。

## T2.1 官方 MCP SDK 替换自研客户端

**现状**（`packages/agent-core/src/mcp/`）

- `client.ts`：协议钉在 `2024-11-05`、`capabilities: {}`、只实现 `initialize` / `notifications/initialized` / `tools/list`（翻页上限 20 页）/ `tools/call`。
- `normalizeSchema` 只保留 `type` / `properties` / `required` / `additionalProperties` → **`$ref` / `$defs` / `anyOf` / `oneOf` 直接丢**。
- `flattenContent` 把非 text 块（含图片、structuredContent）替换成 `[xxx 内容]` 占位符。
- 无 resources / prompts / sampling / elicitation / OAuth / `tools/list_changed` 处理。
- 传输层自研（`transports.ts` 的 stdio / http）+ `jsonrpc.ts` + `frames.ts`。

**目标**：用 `@modelcontextprotocol/sdk`（MIT）替换**协议层**，保留 `hub.ts` 的全部语义。

**已定（2026-12-23，`artifacts/decisions.md` D-02）**：用户已确认接受官方 SDK 重写自研客户端协议层——**换不换已定**，下面的 spike 只决定**怎么落**。

**先做 spike（T2.1a，限时）**：判定实现落点——「内核 `client.ts` 保留 + 主进程适配层注入 `McpTransport`」还是「整体下沉到主进程」更省事，
判据三条：① `agent-core` 是否仍能零依赖；② 现有 `mcp/*.test.ts`（client / frames / jsonrpc / transports / hub）改动量；
③ 取消 / 超时语义是否与 `llm/transport.ts` 一致（**不一致会重演「换协议后停止按钮失效」**）。spike 结论写 `artifacts/02-mcp-spike.md`。

**关键口径**

- **保留**（不许借机重写）：工具面配额与字典序分配、意外断开重连、失败降级、懒连接、工具名与 `unregister` 恢复语义。
- **新增（按需启用，不要一次全开）**：
  1. 协议版本以服务端回显为准（不再钉死 2024-11-05）；
  2. `tools/list_changed` → 触发 `rebalanceTools()`（现有刷新链路）；
  3. **schema 保真**：`$ref` / `$defs` / `anyOf` 原样透传（否则严格网关会拒，或模型看不到真实约束）；
  4. **图片内容**走现有 `ToolImage` 口径（存路径、跨轮重放），不再变占位符；
  5. `structuredContent` → 与文本并列回填（标注来源）；
  6. `resources` / `prompts`：**先只做只读且不占工具面**（不进 `toLlmTools()`），是否暴露给模型由后续议题决定；
  7. OAuth（HTTP 传输）：**凭据字段不在 v52 清单**（见 D-01）→ 本轮默认留候选池；若要做，另开 v53，凭据必须走 `safeStorage`，
     并同步 `canonicalSecretPath` / `readSecretField` / `writeSecretField` / `toPersisted` + 主进程 `redactSettings` 五处。
- **灰度**：先 stdio 后 http；自研实现保留为降级路径（内核常量开关），冒烟 MCP 段必须绿。

**验收**

- `pnpm vitest run packages/agent-core/src/mcp` 全绿（`fakeMcpServer.mjs` 夹具同步升级）。
- 全量冒烟 MCP 段绿；工具面配额 / 重连 / 降级行为与基线一致。
- 至少手测一个真实 stdio 服务器 + 一个 http 服务器（含断线重连、list_changed、schema 含 `$ref`）。
- 产出 `artifacts/02-mcp-spike.md` 与 `artifacts/02-protocol-and-metering.md`。

**风险与回滚**：SDK 的超时 / 取消 / 断线行为与自研不同 → 保留 feature flag，异常时切回自研实现。

## T2.2 MCP 结果上限与敏感度 / 并发策略

**现状**：`callTool` 把结果全文回填（**无上限**，与内置工具的自我限长不一致）；所有 MCP 工具
`sensitivity: 'confirm'` 且不声明 `parallel` → 每次调用弹卡 + 串行。

**目标**

1. **结果上限**：走 T2.5 的统一兜底口径，超出截断并标注（保留头尾）。
2. **敏感度**：`mcp.servers[].autoApprove = true`（用户显式信任该服务器）→ `safe`；`readonly = true` 或工具注解 `readOnlyHint`
   → 只注册只读工具；其余保持 `confirm`。
3. **并发**：只对「已信任 + 只读」的 MCP 工具声明 `parallel: true`（仍受循环层两道闸门约束：`confirm` 永不并发、非 parallel 是串行屏障）。
4. **审计**：免确认路径仍写 `info` 日志（含服务器名 + 工具名），与 `run_command` 免确认模式同款口径——否则「为什么这次没弹卡片」无从追溯。

**依赖**：T0.3 字段 + T2.1（读工具注解）。

**验收**：单测（三种敏感度组合、只读过滤、并发批次划分、审计日志）+ 冒烟 + 一次真实服务器验证。

## T2.3 真实 token 计量与用量口径修正

**现状**

- 预算按字符（`DEFAULT_MAX_CHARS`），与真实 token 无关。
- `usedTokens` 每轮累加 `usage.totalTokens`（`loop/agentLoop.ts`），**重复计入上下文**；job.budget 与会话 meta.usage 口径因此偏大。

**目标**

1. 注入 `countTokens(text, model?)` 端口：主进程用 `js-tiktoken`（MIT，纯 JS）；**缺省回落字符估算**并在注释写明「预算口径 ≠ 计费口径」。
2. 预算改用 token 口径（T1.1）；工具面 / 系统提示 / 历史用**同一**计量器。
3. 用量统计拆两类：**本轮新增**（completion + 新增 prompt）与**上下文占用**（promptTokens）；
   修正 job.budget 与会话 `meta.usage` 的重复计。
4. 展示口径不变：上下文详解条继续用 provider 回传的 `promptTokens / contextWindow`；估算值必须带 `estimated` 标记，**不得混进计费展示**。

**验收**：单测（计量口径、缺省回落、累计不重复）+ typecheck + 冒烟（usage 断言若变红，必须同改夹具并说明）。

## T2.4 工具入参 JSON Schema 校验

**现状**：`runTool` 只做 `JSON.parse`，参数合法性靠每个工具手写校验（`agent-core` 无 zod / ajv）。

**目标**：`JSON.parse` 成功后按 `ToolDefinition.parameters` 校验一次；失败回填**可执行**错误
（指出字段、期望类型、实际值），**不静默执行**。

**关键口径**

- 校验器走端口注入（`ajv`，MIT）+ **编译缓存**（按工具名缓存 compiled schema，避免每轮重编译）。
- `strict: false`；**`additionalProperties` 默认不报错**——不要把模型常见的小错（多传一个字段）变成硬失败。
- 校验器缺失 → 跳过（与今天一致）；schema 编译失败（如含未解析的 `$ref`）→ 跳过 + `warn`，不阻断调用。
- MCP 工具的 schema 保真依赖 T2.1；在此之前对含 `$ref` 的 schema 走「跳过校验」分支。

**验收**：单测（合法 / 缺必填 / 类型错 / 校验器缺失 / schema 编译失败 / 多余字段不报错）+ 冒烟不变。

## T2.5 工具结果统一上限（循环层兜底）

**现状**：内置工具各自限长（`read_file` 5000 行 + 单行 2000 字符、`web_fetch` 20k、`browser_eval` 20k、`task` 20k、
`run_command` 走 `maxOutputChars`），但**循环层没有兜底** → MCP 工具与插件工具的结果可以无限大。

**目标**：循环层统一兜底上限（内核常量；工具可声明更高），超出截断并标注「已截断 N 字符」；
**保留头尾**（错误信息与堆栈常在尾部，与 `run_command` 的截断口径一致）。

**关键口径**：不改变已有工具的自限行为（它们本就低于兜底）；兜底只吃「异常大」的结果；
截断标记必须让模型知道「还有更多」，否则它会以为读全了。

**验收**：单测（超限截断 / 头尾保留 / 工具自限不受影响 / 标注文案）+ 冒烟不变。

## T2.6 工具错误分类与幂等重试（保守口径）

**现状**：工具抛错一律以文本回填（`runTool` 的 catch 分支），模型自己决定下一步；没有「瞬时 / 永久」区分，
也没有任何幂等重试——瞬时失败（网络抖动、文件被占用）会让模型原样重试或直接放弃，永久失败（路径不存在、权限不足）则可能让它反复撞同一堵墙。

**目标**：给错误分类，并**只对显式声明幂等且只读的工具**提供一次性重试。

**关键口径（安全优先，默认零行为变化）**

- 分类在**工具结果层**做，不在循环里猜：工具可在 `ToolResult` 上标注 `errorKind: 'transient' | 'permanent'`（缺省 = 未分类，按今天行为）。
- 重试**仅当**同时满足：① 工具显式声明 `idempotent: true` 且 `sensitivity !== 'confirm'`（**写盘 / 执行类一律不重试**）；
  ② 错误标为 `transient`；③ 本次调用未产生任何副作用（由工具自报）。最多重试 1 次。
- 永久错误回填文案要**可执行**（缺什么、怎么改），而不是只回一句「执行失败」。
- 与确认链的关系不变：重试不得绕过确认（重试的是同一次已批准的调用，不重新弹卡）。
- **默认不改变任何现有工具的行为**（未标注 = 未分类 = 不重试）。

**验收**：单测（未分类不重试 / 瞬时 + 幂等只读重试一次 / 写盘与执行类永不重试 / 永久错误文案）+ 冒烟不变。

## 阶段验收汇总

- `pnpm vitest run packages/agent-core/src/mcp packages/agent-core/src/tools packages/agent-core/src/llm`（根目录跑）
- `pnpm build:packages` → `pnpm typecheck`
- **全量冒烟** + 至少一次真实 MCP 服务器手测
- 若 T2.2 改了设置页 / 工具面展示：定向截图（MCP 设置页、对话窗工具卡）
- 产出 `artifacts/02-mcp-spike.md`、`artifacts/02-protocol-and-metering.md`
