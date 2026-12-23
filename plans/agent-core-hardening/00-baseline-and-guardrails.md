# 阶段 0 · 基线、护栏与一次性配置迁移

> 依赖：无。产出：`artifacts/00-baseline.md`、`artifacts/00-invariants.md`、`artifacts/licenses.md`、
> `THIRD_PARTY_NOTICES.md`（骨架）、以及 T0.3 的 `risk/agent-config-v52` 分支。
> **本阶段不改任何被测行为**（除 T0.3 的配置字段，且默认缺省不改变现有请求体）。

## T0.1 基线复跑与冻结

**目标**：在动任何代码前，把当前工作树的真实基线跑出来并冻结成文档，后续每阶段与它对照。

**为什么必须先做**：AGENTS.md 明确「先把基线修绿再动被测代码」；而且本轮工作树有他人未提交改动
（`AGENTS.md` 修改、`plans/*` 删除），文档里的历史数字（冒烟 312 / 313、capture 143、Center Web 114）
**不一定等于今天这棵树**。

**步骤**

1. `git status --short` + `git log --oneline -5` 记录现场（**不要** stash / checkout / clean）。
2. `pnpm install`（仅在依赖缺失时）+ `pnpm build:packages`。
3. `pnpm typecheck` → `pnpm test` → `pnpm build`，逐条记退出码与耗时。
4. 全量冒烟：`$env:AURORA_SMOKE='1'; pnpm dev`，结束后读 `%TEMP%\aurora-smoke-logs` 里的
   `AURORA_SMOKE_RESULT`，记 `SUMMARY n/n passed`。跑前清 `ELECTRON_RUN_AS_NODE`。
5. 截图三轮（**每轮独立目录**，同目录会覆盖 `report.json`）：
   - `AURORA_CAPTURE_WINDOWS='edge-bar,chat,settings,automation,widget,plugin-config,banner-card,banner-card-pages,banner-card-progress,banner-glow,banner-glow-progress,computer-use-overlay,computer-use-hud,dialog'`
   - `AURORA_CAPTURE_ONLY='onboarding'`
   - `AURORA_CAPTURE_WINDOWS='memory,awareness-glow'`
   记每轮 checks 数与红项（`chat-model-picker` 恒红属已知；`chat-preview-tool` / `settings-llm-models` 轮换红先当抖动）。
6. Center Web（若本轮会碰共享渲染资产）：`pnpm --filter @aurora/center build && pnpm --filter @aurora/center verify:web`，记 `n/n`。
7. 全部写进 `artifacts/00-baseline.md`：命令、退出码、条数、红项、与文档历史值的差异（**只记录，不修**）。

**验收**：`artifacts/00-baseline.md` 存在且包含上述六项数据；基线全绿（已知的恒红 / 轮换红除外）。
**若基线红**：停下修基线，**不要**开始阶段 1。

## T0.2 缺陷台账与不变量评审

**目标**：把总文档 §2（缺陷台账）与 §4（不变量）变成一份**用户确认过**的清单，避免后面按错误前提施工。

**步骤**

1. 复制总文档 §2 / §4 到 `artifacts/00-invariants.md`，逐条编号。
2. 已确认 / 默认口径先抄进 `artifacts/decisions.md`（2026-12-23 三条：新增配置字段、官方 MCP SDK 重写、完整 JSONL）；剩下逐条确认，重点三条：
   - 不变量 6：**不复活 v34 已删的「用户可配 token 预算 / 轮次上限」**——本轮用窗口感知压缩 + 可选硬闸门替代（仍待逐条确认）；
   - 不变量 2：`agent-core` 是否允许运行时第三方依赖（默认否 → 端口注入；T0.4 逐候选定）；
   - D13：默认权限档 `auto` 是否维持（未答复 → 按默认维持，见 `artifacts/decisions.md` 未答复项表）。
3. 被否决的缺陷从台账移除并写理由；被追加的缺陷补编号。
4. 结论同步回总文档 §2 与 §9。

**验收**：`artifacts/00-invariants.md` 有明确的「确认 / 否决 / 待定」标记，且总文档已同步。

## T0.3 一次性配置迁移（CONFIG_VERSION 51 → 52）

**目标**：把本轮**所有**新配置字段一次加齐，只做一次迁移，避免 v52 / v53 / v54 连跳。

**分支**：`risk/agent-config-v52`（配置 Schema 迁移属 AGENTS.md 四类高风险改动之一）+ 自审 PR。

**字段清单（已确认：允许新增字段，2026-12-23；见 `artifacts/decisions.md` D-01）**

| 字段 | 类型 / 默认 | 用途 | AI 可写性 |
| --- | --- | --- | --- |
| `llm.providers.<id>.modelParams.<model>.maxOutputTokens` | int，0 = 不下发 | T1.6 输出上限 | 与 `contextWindow` / `vision` 同款：**刻意不登记**进 `set_setting` 覆盖表（模型能力事实） |
| `mcp.servers[].autoApprove` | boolean，默认 false | T2.2 免逐次确认 | `mcp.servers.*` 整棵子树已在黑名单 |
| `mcp.servers[].readonly` | boolean，默认 false | T2.2 / T3.2 只读暴露 | 同上 |
| `advanced.trace.enabled` | boolean，默认 false | T4.1 trace 落盘 | 进 `SETTINGS_READONLY_PREFIXES`（AI 不得自行开 trace 外发） |

> **不在 v52 清单里的**：MCP OAuth 凭据字段（本轮 OAuth 留候选池，后续另开 v53）；设置页 UI 字段（只有用户确认要 UI 才加）。

**关键口径**

- **每个字段都要有默认值**：`modelParams` 落在 `z.record` 之下，`SettingsStore` 的字段级回退**不下钻**这棵子树，缺字段会让整份 `SettingsSchema.parse` 抛错 → 走「备份 + 重建出厂配置」，用户配置全丢（schema.ts 里 `LlmModelParamsSchema` 的注释就是这条教训）。
- 迁移**只补缺失 / 非法值，不改正值**；`modelParams` 走 `normalizeModelParams`（唯一「什么算合法」口径），别在迁移里手写第二套范围判断。
- 新增字段若属「AI 不得自我提权」，必须显式进 `SETTINGS_READONLY_PREFIXES`（覆盖表**不是**白名单）。
- 密文路径不受影响（本次不新增密文字段）；若最终加了带凭据的字段，必须同步 `canonicalSecretPath` / `readSecretField` / `writeSecretField` / `toPersisted` + 主进程 `redactSettings` 五处。

**步骤（docs-first）**

1. 改 `docs/08-settings-onboarding.md` §1（Schema 字段表 + 默认值 + 迁移说明）。
2. `packages/shared/src/config/schema.ts`：加字段 + `CONFIG_VERSION = 52`；`LLM_MODEL_PARAM_DEFAULTS` 与 `normalizeModelParams` 同步。
3. `packages/shared/src/config/migrations.ts`：加 `migrateV51ToV52`（只补缺失 / 非法值），并确认 `v0 → 当前` 的条数断言。
4. 设置页：只有用户确认要 UI 时才加（加了就要同步 capture 探针与文案口径：区组说明 ≤45 汉字、hint ≤40 汉字、不写 `docs/xx §n`）。
5. `pnpm build:packages` → `pnpm typecheck` → `pnpm vitest run packages/shared/src/config` → `pnpm verify`。
6. 冒烟定向（配置层相关段）+ 若加了 UI 则定向截图。

**验收**：`pnpm verify` 绿（`version === CONFIG_VERSION`、`v0 → 当前版本` 迁移条数）；旧配置升级后**请求体逐字不变**（新字段缺省 = 不下发）；typecheck / 相关单测绿。

**回滚**：只动 `risk/agent-config-v52`；未合并前 main 不受影响。合并后若发现迁移缺陷，按「备份 + 重建」既有兜底 + 追加 v53 修正迁移，不改历史迁移。

## T0.4 开源依赖与许可证核对

**目标**：把「能不能用别人的代码」从口头结论变成可审计清单。

**已定结论（2026-12-23，见 `artifacts/decisions.md`）**：官方 MCP SDK 重写已获接受（D-02）→ 许可证复核的重点是
`@modelcontextprotocol/sdk` 及其传递依赖（`zod` / `eventsource`）；`promptfoo` 等 dev 依赖仍待确认（默认先不引，自建 cassette）。

**步骤**

1. 逐个候选核对：仓库地址、版本、许可证（读包内 `LICENSE` 与 `package.json` 的 `license` 字段，**不要**只信记忆）、是否含原生绑定、是否带动态 `require`、打包体积、是否进运行时 bundle。
2. 判定「是否与主进程内联兼容」：`agent-core` / `shared` / `modes` 会被内联进 CJS 主进程（`electron.vite.config.ts` 的 `bundleWorkspacePackages`），第三方依赖默认保持 external；**放进 `agent-core` 的依赖会被一起内联** → 必须是纯 JS、无原生模块、无动态 `require`。
3. 每个候选给结论：`接（端口注入）` / `接（进内核）` / `只借设计` / `不接`，写理由。
4. 产出 `THIRD_PARTY_NOTICES.md` 骨架（名称 / 版本 / 许可证 / 用途 / 是否进运行时）与 `artifacts/licenses.md`（复核过程与原文摘录）。
5. **明确禁止 vendoring**：不要把第三方源码拷进 `agent-core`（会污染 ESLint / Prettier / strict TS 口径，也让升级变成手工合并）。

**验收**：`artifacts/licenses.md` 覆盖总文档 §7 全部候选；`THIRD_PARTY_NOTICES.md` 存在；未复核项显式标「未复核（阻塞）」。

## T0.5 冒烟与单测夹具约定

**目标**：为后续会新增的「后台对话链路」（轮内压缩器、摘要器、trace 摘要、评测）定好分流口径，
**避免顶掉冒烟对话链路的第一次请求**（AGENTS.md 记载：桩 LLM 默认按计数寻址，第 1 次对话请求发 `use_skill`，
被顶掉会让 use_skill 五条断言齐红）。

**涉及**：`apps/desktop/src/main/smoke-llm.ts`、`apps/desktop/src/main/smoke.ts`、
`packages/agent-core/src/testing/fakeProvider.ts`、`packages/agent-core/src/testing/fetchStub.ts`。

**约定（写成注释 + 一条单测）**

1. 任何新增的后台对话请求必须带**专属标记**（提示词前缀常量，集中一处定义）。
2. 桩 LLM 按标记分流，并把这些请求**排除在 `chatRequests` / 定型快照之外**。
3. 新增事件类型（循环事件 / host 事件）要么在冒烟里加断言，要么在 `smoke.ts` 显式注释「本轮不断言」——
   口径变了必须同改夹具，否则以「恒红」持续收税。
4. 冒烟基线条数变化必须写进 artifacts（`SUMMARY n/n`），不允许「看起来没红」就算过。

**验收**：冒烟重跑，条数与 `artifacts/00-baseline.md` 一致；约定有注释与至少一条单测护栏。
