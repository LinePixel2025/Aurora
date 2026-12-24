# 阶段 6 · 文档定稿与全量验收

日期：2026-12-24（UTC+8）
状态：T6.1、T6.2 完成；T6.3 未执行（本轮没有发布决定）。

## 1. T6.1 文档定稿

### 更新内容

- `docs/02-architecture.md`：补齐 `mcp-sdk-client`、Ajv 校验、trace、工具组策略、上下文预算、
  JSONL 编解码、图片双上限 LRU 等模块；说明 Electron / SDK / tokenizer / Ajv 都经桌面端口注入，
  `agent-core` 保持纯 Node。
- `docs/03-tech-stack.md`：用官方 MCP SDK 端口适配替换“永远自研、零依赖”的旧决策；
  新增 `js-tiktoken`、Ajv、trace / 离线评测三项 ADR，并更新依赖风险与许可证口径。
- `docs/06-agent-core.md`：保留当前实现行为，移除新增章节里的阶段编号与过程口吻。
- `docs/07-ui-spec.md`：补充子代理证据区的折叠展示与老快照兼容。
- `docs/08-settings-onboarding.md`：修正 trace 的只读理由，明确它记录元数据而非完整请求正文；
  v52 迁移说明改为描述字段本身。
- `docs/11-privacy.md`：加入本地 trace 文件、保留期与元数据边界；将会话目录改回 `.jsonl`；
  删除“edit_file 无备份 / 每次确认”等旧文案，改为权限档与修改前快照的当前口径。
- `docs/12-aurora-center.md`：同步子代理证据快照的只读展示。
- `docs/04-roadmap.md`：补齐阶段 3–6 的能力、验收与边界。

### 验收

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `pnpm format:check` | 0 | 全仓格式一致 |
| `pnpm verify` | 0 | 26/26；配置 v52；迁移链 52/52 |

## 2. T6.2 验收中发现并修复的问题

### 2.1 旧工具调用形状使上下文预算崩溃

完整截图首次运行时，流式正文、轨迹折叠、流式性能和计划面板共 5 条探针失败。共同错误为：

```text
TypeError: Cannot read properties of undefined (reading 'length')
  at conservativeTokenCount
  at chatMessageTokens
  at compactChatContext
```

旧会话 / 异常流可能留下没有正文或 `arguments` 的工具调用；旧实现直接读取长度为
`undefined` 的字段。`packages/agent-core/src/loop/contextBudget.ts` 现在把缺失正文 / 参数
按空内容计量，裁剪旧调用时也跳过缺失参数的长度访问。新增
`contextBudget.test.ts` 用例锁住旧形状不抛错且仍能正常裁剪。定向 `chat-stream` 截图随之从
失败恢复为 `pass=true`，后续完整主轮为 144/144。

### 2.2 全仓 lint

首次 `pnpm lint` 为 76 个错误：

- 阶段 1–5 留下 4 个未使用符号；
- 72 个来自本机根目录 `promo/*.cjs`。该目录已在 `.gitignore` 中，是宣传片临时脚本，
  不应参与源码 lint；
- ESLint 配置原本已忽略 `scripts/promo/**`，补充同口径的 `promo/**`。

删除未使用的类型 / 变量、死函数 `isEmptyMeta` 与无引用的默认 baseline 常量后，
`pnpm lint` 全仓通过；不改变运行行为。

### 2.3 截图抖动与浏览器选择

- 最终主轮前的一次完整截图运行曾只失败 `chat-parallel-sessions`：
  `act 没有留下并行探针状态`，其余 143/144 通过。定向复跑该场景的全部断言通过，
  随后完整主轮 144/144；这是并行流时序抖动，最终报告没有把它保留为红项。
- `pnpm --filter @aurora/center verify:web` 默认选择本机 Edge 时在浏览器启动阶段失败，
  场景数 0、失败数 0，不属于页面断言失败。设置验收脚本支持的
  `AURORA_CWEB_BROWSER` 为已安装 Chrome 后完整通过 116/116。

## 3. T6.2 最终验收

以下只记录修复后的最终结果。

| 检查 | 命令 / 环境 | 退出码 | 结果 |
| --- | --- | ---: | --- |
| 工作区包构建 | `pnpm build:packages` | 0 | shared / modes / agent-core / center 成功 |
| 类型检查 | `pnpm typecheck` | 0 | 5 个 workspace 工程全通过 |
| 全量单测 | `pnpm test` | 0 | **276 文件 / 3785 用例**全通过 |
| Lint | `pnpm lint` | 0 | 0 错误 |
| 格式 | `pnpm format:check` | 0 | 全仓通过 |
| 全仓构建 | `pnpm build` | 0 | packages / Center Web / desktop main+preload+renderer 成功 |
| 配置验收 | `pnpm verify` | 0 | **26/26**；version=52；迁移 52/52 |
| 评测自检 | `node scripts/eval-agent-core.mjs --self-test` | 0 | 3 条评分断言 + 回归门禁通过 |
| 评测基线 | `node scripts/eval-agent-core.mjs --compare .../04-eval-baseline.json` | 0 | **16/16**，无回归 |
| 全量冒烟 | `AURORA_SMOKE=1 pnpm dev` | 0 | **317/317** |
| Center 构建 | `pnpm --filter @aurora/center build` | 0 | 成功 |
| Center Web | Chrome；`pnpm --filter @aurora/center verify:web` | 0 | **116 场景 / 0 失败** |

插件契约本轮未改，因此不触发 `pnpm verify:plugin`。

### 截图三轮

统一按 `ok === false`、`checked === true && result == null`、`result.pass === false`
的并集判定；三轮使用独立目录。

| 轮次 | 目录 | 退出码 | checks | 失败 |
| --- | --- | ---: | ---: | ---: |
| 主轮（任务书 14 类窗口） | `D:\Temp\aurora-stage6-final-r2-1798072603321` | 0 | **144** | **0** |
| onboarding | `D:\Temp\aurora-stage6-final-onboarding-1798072855580` | 0 | **6** | **0** |
| memory / awareness-glow | `D:\Temp\aurora-stage6-final-memory-glow-1798072870134` | 0 | **3** | **0** |
| 合计 | 三个独立目录 | 0 | **153** | **0** |

当前主轮无恒红项，`chat-model-picker` 实际通过。任务书与旧 AGENTS 的“143 checks”
已滞后；阶段 0 冻结口径同样是主轮 144 + onboarding 6 + memory/awareness 3 = 153。

## 4. 与阶段 0 基线对比

| 项目 | 阶段 0 | 阶段 6 | 差异 |
| --- | ---: | ---: | --- |
| 全量单测 | 263 文件 / 3694 条 | 276 文件 / 3785 条 | +13 文件 / +91 条，全通过 |
| 全量冒烟 | 317/317 | 317/317 | 一致 |
| 桌面截图 | 153/153 | 153/153 | 一致；主轮恒红项本次为绿 |
| Center Web | 116/116 | 116/116 | 一致 |
| 离线 cassette | 16/16 | 16/16 | 一致；无回归 |

离线基线仍是自建 cassette 的评分链路基线，不代表真实模型在线效果；本轮没有 API 凭据，
没有新增在线模型录制。

## 5. T6.3 与交接

T6.3“发布准备”只在用户明确决定发布时执行。本轮未修改版本号、未写 release notes、
未打 tag、未打包、未上传 GitHub Releases / Center 更新源，也没有执行发布脚本自检。

阶段 6 至此满足 T6.1 / T6.2 的本地验收口径，可进入用户决定是否发布的分支。

## 6. 成熟度边界

本计划的完成证明 Aurora 已具备完整的内核加固机制与可重复的内部验收，不证明其真实任务
成功率已经追平 Codex CLI、Claude Code、DeepSeek Harness 等成熟 agent harness。二者
分别回答不同问题：

- 本计划回答“上下文、恢复、协议、计量、子代理、工具面、trace、存储与安全说明是否成体系”；
  答案是已经成体系，并通过当前机器上的自动检查。
- 成熟 harness 还依赖真实模型在大量仓库任务上的成功率、成本、轮数、误操作率和长期稳定性；
  Aurora 当前没有这组在线证据，16 条 cassette 只冻结评分链路。

当前最明显的五项差距是：OS 级隔离与安全默认值；真实模型端到端评测；仓库级索引与 coding
loop；持久 shell / 可恢复任务树 / 副作用幂等；trace 与真实失败的评测回流。它们已记入
`docs/04-roadmap.md` 的「Agent harness 成熟度与下一阶段优先级」，不反向冒充本计划已完成项。
