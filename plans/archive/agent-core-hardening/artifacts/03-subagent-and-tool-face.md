# 阶段 3 · 子代理与工具面 — 实施记录

> 对应任务卡：`03-subagent-and-tool-face.md`（T3.1–T3.5，缺陷 D05 / D06）。
> 日期：2026-12-23。实现基线：`c86f175`（阶段 2 收口）。

## 1. 改了什么

### T3.1 子代理只读上下文继承

- `tools/task.ts`：`TaskToolOptions` 新增 `context?: (parentSessionId) => SubagentReadOnlyContext`
  注入端口；`SubagentReadOnlyContext` 含 `projectInstructions` / `workspaceHint` /
  `perceptionSummary` / `skillCatalog` / `parentSummary` 五段只读信息。
- 注入仍走 `buildSystemPrompt` 既有 parts（顺序与缓存口径不变）：`skillCatalog` 进静态段，
  `parentSummary` → `historySummary`、`workspaceHint` / `projectInstructions` /
  `perceptionSummary` 留在易变段；**不注入完整父历史、不新增任何工具**。
- 总量上限 `SUBAGENT_CONTEXT_MAX_CHARS = 24_000`：按「项目约定 → 工作目录 → 感知 →
  Skill → 父摘要」固定顺序装入，超出截断并记 warn；任一片段读取失败只省略该片段。
  **未注入端口 / 返回空时，系统提示词与阶段 2 逐字一致**（单测用 `buildSystemPrompt` 直接比对）。
- 主进程接线（`main/tools/index.ts` → `main/index.ts`）：按父会话现取项目约定、工作目录、
  感知摘要、`skillBridge.catalogPrompt`，以及较新的 `autoSummary` / `compact` 摘要；
  每段独立 `try/catch` 降级，不阻断子代理。

### T3.2 子代理 MCP 只读访问

- `ToolDefinition` 新增 `readOnlyHint?: boolean`；`mcp/hub.ts` 把工具注解
  `annotations.readOnlyHint === true` 投影到注册的定义上（缺失即不可判定为只读）。
  `mcp.servers[].readonly` 的服务器在 hub 注册阶段已过滤掉非只读工具，两处口径一致。
- `task.ts` 不再整类排除 `mcp.*`：只有 `readOnlyHint === true` 的 MCP 工具可进入子表，
  非只读 / 注解缺失默认不给；`subagentToolNames` 减法钩子与 `ask_user` / `submit_plan` / `task`
  三条排除不变。
- 确认链：未信任的只读 MCP 工具仍是 `confirm` 级，子循环把确认回调交回**父会话**
  （`sessionId` 钉回父会话）；已信任（`safe`）的只读 MCP 工具直接可用；
  `write` / `execute` 档**不会**因此多拿非只读 MCP。

### T3.3 子代理结构化证据回传

- `task.ts`：正文报告仍为第一段（`MAX_TASK_RESULT_CHARS = 20_000` 不变），之后追加
  「### 子代理证据」小节，整体单独限长 `MAX_TASK_EVIDENCE_CHARS = 6_000`：
  - 触及文件：任意工具入参里的绝对路径（Windows 盘符 / UNC / POSIX），去重保序，最多 40 条；
  - 关键工具结果：成功调用的结果首行摘要（工具名 + 单条 240 字符），最多 20 条；
  - 失败 / 未完成：`error` 终态调用、轮次上限、首个执行错误，最多 12 条；
  - 首行记录实际档位与实际模型。
- `SubagentSnapshot.evidence?: SubagentEvidence`（`shared/src/ipc/types.ts`）同步结构化字段；
  桌面端 `SubagentConversation.vue` 与 Center `SubagentCard.vue` 都新增可折叠「子代理证据」区
  （老快照没有该字段时完全不渲染）。

### T3.4 工具组按需裁剪

- 新增 `agent-core/src/tools/toolGroups.ts`：13 个组（`file` / `terminal` / `search` / `office` /
  `browser` / `computerUse` / `notify` / `automation` / `center` / `image` / `plugin` / `mcp` /
  `core`），`core` 不可裁剪，未登记的新内置工具默认归 `core`；插件 / MCP 按固定前缀归组。
- `RunProfile` 新增 `allowedToolGroups` / `hiddenToolGroups` / `toolTrimReason`；
  `composeRunProfiles` 合并规则：`allowedToolGroups` 取交集、`hiddenToolGroups` 取并集、
  原因去重拼接；`KernelAgentHost.buildToolSurface` 在既有 `allowedTools` / `hiddenTools` 之后
  施加组过滤，仍返回同一个 `ToolSource` 视图，提示词清单、使用规范与请求体 `tools` 同源同序。
- 被组开关裁掉的工具进入系统提示词静态小节 `## 本轮不可用的工具`（工具名 + 组 + 原因），
  模型不会反复尝试不存在的工具。
- 现行模式策略（`apps/desktop/src/main/tools/mode-tool-groups.ts`，保守）：
  **ClassRoom Mode 摘除 `computerUse` 组**（需要接管桌面时切到工作模式）；工作模式与普通交互
  保持完整工具面。注册级门控（Computer Use / 浏览器 / 插件 / 图像等）保持原样，不重复实现。

### T3.5 跨来源工具总闸

- `agent-core/src/tools/registry.ts` 新增内核常量 `TOOL_FACE_MAX_TOTAL = 128` 与纯函数
  `capToolFace(source, max)`：在运行档过滤之后对**可见工具**再封顶；三份独立上限保留。
- `ToolRegistry` 记录每个工具的来源（`builtin` / `skill` / `plugin` / `mcp`），MCP 覆盖同名
  内置工具时按 `mcp` 参与排序、注销后恢复原来源；过滤器视图透传 `sourceOf`。
- 最终优先级（已写入 docs/06 §5.4）：**内置（含 Skill 桥接）→ 已信任插件（`safe`）→
  未信任插件（`confirm`）→ MCP**；同级按工具名字典序（UTF-16 码元比较，不用 `localeCompare`），
  与注册 / MCP 连接顺序无关。
- 超限时写 warn（同一会话的摘除集合变化才告警，避免每轮刷屏），并在提示词
  「本轮不可用的工具」中注明「工具总数超过上限 128，按跨来源优先级摘除」。

## 2. 文档更新（docs-first）

- `docs/06-agent-core.md`
  - §5.2：`RunProfile` 新增工具组开关字段与语义；
  - §5.4：工具组登记与模式策略、跨来源总闸（优先级 / 确定性 / 日志 / 提示词说明）；
  - §19 / §19.2 / §19.4 / §19.5 / §19.6：子代理只读上下文继承、MCP 只读访问、
    结构化证据、快照 `evidence` 字段与已知边界更新。
- 未改配置 Schema（本阶段没有新增配置字段）。

## 3. 验收实测（2026-12-23）

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 工作区包构建 | `pnpm build:packages` | 通过（shared / modes / agent-core / center） |
| 类型检查 | `pnpm typecheck` | 通过（5 个包 + desktop node/web） |
| 相关单测（最终合并） | `pnpm vitest run packages/agent-core/src/tools packages/agent-core/src/context/systemPrompt.test.ts packages/agent-core/src/host/agentHost.test.ts packages/agent-core/src/mcp/hub.test.ts apps/desktop/src/main/tools apps/desktop/src/main/computer-use/run-profile.test.ts` | **864 / 864 通过**（52 个文件） |
| 全量单测 | `pnpm test` | **3763 / 3763 通过**（272 个文件） |
| 全量冒烟 | `AURORA_SMOKE=1 pnpm dev` | **317 / 317 通过** |
| 桌面定向截图 | `AURORA_CAPTURE_WINDOWS=chat AURORA_CAPTURE_ONLY=chat-subagent` | **2 / 2 通过**：`chat-subagent-page.png` / `chat-subagent-panel.png`（探针 `convEvidence=1`） |
| Center Web 定向验收 | `AURORA_CWEB_ONLY=subagent-card pnpm --filter @aurora/center verify:web` | **2 / 2 通过**（暗 / 浅，`evidencePresent=true`） |
| 格式化 | `pnpm format:check` | 通过（顺带格式化了阶段 2 遗留未格式化的 `apps/desktop/src/main/mcp-sdk-client.test.ts`，仅空白调整） |
| 改动文件 lint | `pnpm exec eslint <本次全部改动文件>` | 通过 |

说明：

- `pnpm lint` 全仓仍有与本次无关的既有报错，全部集中在仓库根的 `promo/*.cjs`
  （72 条 `require` / `process` / 未用变量规则错误，文件未纳入本次改动）；本次改动的
  全部 `.ts` / `.vue` 文件定向 eslint 通过。
- 全量冒烟第一次跑到 **316 / 317**，唯一失败为
  `毛玻璃窗口使用系统最大化，还原后仍保持 Acrylic`（窗口还原几何未在 350ms 内回位）；
  定向复跑第 3 段 **267 / 267 通过**、再次全量 **317 / 317 通过**，确认是环境时序抖动，
  与阶段 3 改动无关。
- 本次未改 `packages/shared/src/browser/**`，无需两端共享资产全量截图。

## 4. 工具面 token 实测对比（T3.4）

口径：全量内置工具面（Computer Use 开启 + 模型 vision 开启，共 63 个工具），
`js-tiktoken` `o200k_base`（`gpt-4o`）计数。ClassRoom 策略摘除 `computerUse` 组 8 个工具
（`computer_start` / `stop` / `screenshot` / `mouse` / `keyboard` / `ui` / `wait` / `window`）。

| 指标 | 裁剪前 | 裁剪后 | 节省 |
| --- | ---: | ---: | ---: |
| 请求体 tools 数组 JSON token | 14,477 | 11,845 | **2,632（−18.2%）** |
| 系统提示词 `## 可用工具` 清单 token | 7,057 | 6,026 | **1,031（−14.6%）** |

备注：默认出厂配置（Computer Use 关闭）下这 8 个工具本就未注册，普通会话的工具面不变；
该对比衡量的是「Computer Use 已开启且在 ClassRoom Mode」时的实际节省。跨来源总闸把最坏
工具数从 191 封顶到 128（工具数 −33%）；由于插件 / MCP 工具描述长度不固定，token 数随实际
接入的工具而变，不在单测里写死。

## 5. 新增 / 调整的测试

- `agent-core/src/tools/task.test.ts`：上下文注入的有 / 无差异、顺序、预算截断与 warn、
  读取失败降级；MCP 只读档 / 写执行档 / 未接确认链 / 父会话确认链；证据小节与快照字段、
  20k 正文上限不变、证据 6k 与 40 文件上限。
- `agent-core/src/tools/registry.test.ts`：工具组映射；总闸优先级 / 字典序确定性 /
  三处视图同口径 / 来源记录与覆盖恢复。
- `agent-core/src/context/systemPrompt.test.ts`：「本轮不可用的工具」静态小节的位置与省略。
- `agent-core/src/host/agentHost.test.ts`：`hiddenToolGroups` / `allowedToolGroups` 的提示词与
  请求体同源同序、core 不可裁；总闸 128 的请求体 / 提示词 / 日志。
- `agent-core/src/mcp/hub.test.ts`：`readOnlyHint` 投影。
- `apps/desktop/src/main/tools/mode-tool-groups.test.ts`、`toolFaceBudget.test.ts`、
  `computer-use/run-profile.test.ts`：模式策略、token 下降断言、运行档组合规则。
- `apps/desktop/src/main/capture.ts`、`packages/center/verify/scenarios.mjs`：夹具补 `evidence`，
  探针断言证据小节在桌面与 Center 都渲染。

## 6. 遗留 / 后续阶段

- 阶段 4（可观测性与评测）、阶段 5（安全与存储）、阶段 6（收尾）尚未开始。
- `SubagentSnapshot.evidence` 只保留结构化摘要（不存完整工具输出原文）；需要完整证据时可
  从子代理对话视图（`messages` 的 1200 字符投影）查看，原始子代理过程仍按 §19 不落盘。
- 工具组策略目前仅对 ClassRoom Mode 做了保守裁剪；后续若要让工作模式 / 自定义模式按组
  开关，只需在模式策略处声明 `hiddenToolGroups` / `allowedToolGroups`，不改内核。
