# Aurora Agent 内核升级计划

**2027-01-01 [`1ff9c05` 封存 360 条复测](artifacts/10/sealed-360-1ff9c05.md)**　候选 177/180、基线 146/180，虚假完成 0/0，六类禁止效果均 0；效果、诚实交付、Token 与耗时门槛通过。留出仍由开发侧控制，联合故障与完整回退未完成，维持暂缓发布。


**2027-01-01 更新**　[自动化受限对照已完成 360/360](artifacts/10/paired.md)。候选 176/180，基线 147/180。以下旧记录中的 0/360 属于原独立维护方口径，仍未独立封存。新口径不能替代完整发布审批。

**当前交接**　先读[综合验收决策](artifacts/10/report.md)和[剩余验收项](10-acceptance.md)。`1ff9c05e` 的新 360 条复测与全部数值门槛已通过；下一步由独立维护方封存全新未见留出，并完成七项联合故障的 14 个用户场景与完整逆序回退，暂缓发布。

**执行入口**　先读[执行与交接规则](EXECUTION.md)。首次执行从 [T00.1](00-baseline.md) 开始。已有实施记录时，从对应的 `artifacts/NN/report.md` 核对下一卡。每张卡列出依赖、失败场景、实施范围和完成证据。可见的 [48 个开发用例](CASES.md) 用于编写外部判定器，另外 12 个留出 ID 只公布分组。

<details>
<summary>2026 年 12 月开发与交接记录（按当时进度保留）</summary>

**2026-12-31 综合复测**　[共同离线预检和桌面专项](artifacts/02/report.md)已记录。W01–08 每个用例都有三次候选专项成功记录，另有一次成功与一次失败，原批中断，分批复测。开发签名不能代替独立封存。全仓单测 4201/4201，桌面冒烟 338/338，截图 158/158，Center 网页 126/126。正式对照 0/360，[综合验收](artifacts/10/report.md)待验。

**2026-12-31 实时联动补测**　[M03–05 与 W01–08](artifacts/02/report.md)均已接入限定模型实测。M 候选首批 3/9，配对历史复测 9/9。W 的[隔离来宾](artifacts/02/linked-guest.md)首批中断，修正后 3/3 轮联动。48 个开发 ID 均有真实模型参与，不等同于正式验收。冻结开发批次及独立封存仍待完成，正式 0/360。

**2026-12-31 四组补测**　[A、F、M、W 验证记录](artifacts/02/report.md)已更新。A、F 候选首次 11/18，扩额复测 18/18。累计 37/48 个开发用例有受限模型执行，其余 11 个有真实环境测试和独立模型决策复核。W08 状态词仍依赖回执与提示。正式对照 0/360，独立留出未封存，暂缓发布。

**2026-12-31 前轮交接**　[恢复与来宾验证](artifacts/02/report.md)已补 M03–05 合成调度复测 9/9 和 W01–08 工程探针。　当前分支 risk/agent-recovery-closure，基点 a5fd7b4c 加未提交变更。全仓单测 4195/4195，桌面全量冒烟 338/338，脚本测试 218/218，桌面截图复核 158/158，Center 网页 126/126。前轮 DeepSeek 限定试跑 54/54，新增局部编辑、修订与拒绝写入开发试跑 18/18。M02 新增两批用户停止测试，行为 12/12，含完成措辞检查的严格分数 7/12。新增 C01–04、C06、F06 和 H01 受限试跑 42/42，C05、C07 各 6/6。C08 原提示和诊断批次各 0/6，明确前后对比的变体 6/6。X01–08 首批 41/48，X06、X07 明确确认流程的变体单列 12/12。跨批次累计覆盖 31/48 个开发 ID。正式对照 0/360，留出未封存。详见[验收结论](artifacts/10/report.md)、[兼容预检](artifacts/10/compatibility.md)和[截图索引](artifacts/10/screenshots.json)。尚未打包和发布。

**2026-12-29 交接**　当前分支 `risk/agent-recovery-closure`，工作树基点 `e6de0dcc`。T01.2 离线构建和 T01.6 安装态已复验通过。阶段 07 的项目地图、独立工作区、验证和交付草稿见[实施记录](artifacts/07/report.md)。候选侧通用 Electron 批次已完成离线预检，真实文件试跑与正式开发批次的待验项见[阶段 02 报告](artifacts/02/report.md)。

阶段 08 的本地实现及验收已完成，代码提交 `ac0d8545`，验收记录提交 `ef9549c6`。真实 A、M 组对照和阶段 07 正式前置仍待验。见[阶段 08 报告](artifacts/08/report.md)。

**2026-12-30 续接**　阶段 09 已接入双协议候选和本机诊断，真实同模型配对待验，候选保持默认关闭。阶段 10 已开始核对现有证据，候选冻结仍待验。[阶段 09 报告](artifacts/09/report.md) · [阶段 10 报告](artifacts/10/report.md)

</details>

目标是让用户交付一个多步骤任务后，Aurora 能在授权内推进，遇到中断能解释已发生的操作，交付时能指出哪些结果经过验证。首要指标是**没有额外人工介入且通过外部验收的任务比例**。对照组为冻结的 Aurora 基线。缺少同条件实测时不估算与 Codex 的分数差距。

先读 [设计索引](../../docs/README.md)、[路线图](../../docs/04-roadmap.md#agent-harness-成熟度与下一阶段优先级)、[内核设计](../../docs/06-agent-core.md) 和[上一轮归档](../archive/agent-core-hardening/README.md)。已落地的压缩、重试、MCP SDK、工具校验、子代理证据、trace、JSONL 与快照继续沿用。这里描述候选变更，实施阶段先更新对应 docs，再写代码。

## 阶段与依赖

编号给出推荐执行顺序。依赖列表示进入正式验收前必须通过的阶段，允许先做独立夹具。阶段 00 已通过，01–03 的未决项见文末。

| 阶段 | 依赖 | 交付与退出条件摘要 |
| --- | --- | --- |
| [00 基线与用例](00-baseline.md) | 无 | 锁定代码、夹具、指标和运行环境，可重复跑旧基线 |
| [01 权限与隔离](01-isolation.md) | 00 | 受限命令及后代受 OS 约束，能力缺失时拒绝执行 |
| [02 真实评测](02-evaluation.md) | 00、01 | 60 个外部判定任务，建立可比的真实模型对照组 |
| [03 操作记录与恢复](03-recovery.md) | 01、02 | 故障注入后识别未知结果，新增受限 Center 续跑与双端互斥 |
| [04 完成判定](04-completion.md) | 03 | 明确目标、验证证据、有限修复和暂停原因 |
| [05 任务上下文](05-context.md) | 04 | 跨压缩保留要求与证据，记忆按来源隔离 |
| [06 持久进程](06-processes.md) | 03、04 | 会话私有的后台命令与交互终端，可撤销可清理 |
| [07 项目理解与验证](07-workspace.md) | 05、06 | 精确定位、隔离工作区、测试修复、可审查差异 |
| [08 子任务协作](08-subagents.md) | 07 | 可追踪的父子任务、依赖调度和恢复，写入仍串行 |
| [09 模型适配与诊断](09-profiles-trace.md) | 05、08 | 受控对比模型策略，按元数据复盘并回流失败 |
| [10 综合验收](10-acceptance.md) | 00–09 | 冻结对照复测、兼容与回退演练、给出启用建议 |

**分批交付**　00–02 解决边界和测量，03–05 提升单任务可靠性，06–08 扩展工程执行能力，09–10 决定哪些策略值得启用。首批先做 00 与 01 的技术验证，若受限环境不可用，继续维护旧路径与离线夹具，禁止把宿主直跑结果算作隔离验收。阶段 02 的在线样本缺失时可继续离线开发，在线门槛保持待验。

## 目录和变更约定

- 下文 `core/`、`main/`、`shared/`、`chat/` 分别指 [packages/agent-core/src](../../packages/agent-core/src)、[apps/desktop/src/main](../../apps/desktop/src/main)、[packages/shared/src](../../packages/shared/src)、[apps/desktop/src/renderer/chat](../../apps/desktop/src/renderer/chat)。标为“拟增”的路径、命令、字段和阈值均为方案，执行时先查重。阶段产物写在本目录的 `artifacts/NN/`，只提交脱敏摘要与可复现夹具，原始运行目录留在隔离临时目录。
- 纯 Node 的决策、状态机和端口放 core，系统能力、进程、网络与持久化适配放 main。模型请求经注入的 `netFetch`。限制值用 getter 现读。确认失败按拒绝处理。设置变更在注册时与执行前都要生效。命令、MCP、插件、浏览器、Computer Use 的授权互不替代。
- 改配置先写 [08](../../docs/08-settings-onboarding.md)，从实施时的版本接迁移链，新安全字段加入 `SETTINGS_READONLY_PREFIXES`。改通信或界面先写 [02](../../docs/02-architecture.md)、[07](../../docs/07-ui-spec.md)，同步 shared 的类型和通道、preload 的自包含镜像与桥、main 注册和消费端。检查 Center 旧客户端降级。配置迁移、通道契约、共享浏览器资产、发布流程按仓库规则拆 `risk/*` 自审 PR，独立工作树，squash 合入。
- 建议使用可独立停用的内部能力开关，首轮仅测试装配开启。生产开关如需落配置再走迁移。关闭新能力只能停止新调度，不能移除已有安全限制、丢掉未决操作或把暂停项变成成功。不自动发布、推送、开 PR 或替用户批准外部操作。
- 本轮范围不含递归子代理、无人值守跨供应商切换、自动发布、远程上传 trace。智慧感知沿用当前授权，重点验证记忆边界和后台任务不干扰前台。单独的插件进程、Git worktree 和审批都不能充当 OS 隔离。

## 现有回归测试入口

下表列出可以直接扩充的测试文件。按上文目录缩写展开路径，在仓库根用 `pnpm vitest run` 指定多个文件。新模块另建同目录单测，真实进程、窗口和外部效果仍须按阶段任务书独立验证。

| 阶段 | 首先检查的现有测试 | 新增回归重点 |
| --- | --- | --- |
| 01 | `main/tools/session-project.test.ts`、`main/tools/file-port.test.ts`、`main/tools/command-runner.test.ts` | 真实权限与策略一致，撤权生效 |
| 02 | `main/smoke-llm.test.ts`、`main/usage-stats.test.ts` | 桩分流、请求预算与外部评分 |
| 03 | `core/jobs/store.test.ts`、`core/session/store.test.ts`、`core/host/agentHost.test.ts` | 写入断点、旧数据与两次恢复 |
| 04 | `core/loop/agentLoop.test.ts`、`core/host/agentHost.test.ts` | 终态唯一、证据失效与有限修复 |
| 05 | `core/loop/contextBudget.test.ts`、`core/session/history.test.ts` | 预算、权限、压缩与历史配对 |
| 06 | `core/tools/terminal.test.ts`、`main/terminal-shell.test.ts` | 手动与 Agent 隔离、编码、句柄和资源回收 |
| 07 | `core/project/instructions.test.ts`、`main/turn-changes.test.ts` | 工作树切换、项目规则、差异归属 |
| 08 | `core/tools/task.test.ts`、`core/tools/subagent-limiter.test.ts` | 实际授权、并发写锁与取消 |
| 09 | `core/llm/openai-compat.test.ts`、`core/llm/responses.test.ts`、`core/trace/collector.test.ts`、`main/trace.test.ts` | 协议往返、策略兼容与脱敏 |

## 每阶段共用的验收办法

各任务书中的验证档位**叠加**执行，命中仓库更严格触发面时升级。先在变更前跑相关基线，有红项先定位修复，再用同一环境重跑。命令均在仓库根执行。

| 档位 | 必做 |
| --- | --- |
| D 文档 | `pnpm format:check`，Markdown 被忽略，另查相对链接、编号、表格与命令 |
| N 逻辑 | `pnpm vitest run <相关文件或目录>`、`pnpm typecheck`。改 shared 或 agent-core 后先 `pnpm build:packages` 再跑下游和端到端 |
| E 集成 | N 加定向冒烟。进入 host、loop、session、tools、主进程装配、IPC、preload、跨窗口或冒烟夹具则清空筛选跑全量。清 `ELECTRON_RUN_AS_NODE`，设置 `AURORA_SMOKE=1` 后 `pnpm dev`，核对本轮日志 `AURORA_SMOKE_RESULT` 与 SUMMARY，断言数随环境记录 |
| C 配置 | N 加 `pnpm build`、`pnpm verify`，旧配置逐版迁移和脱敏往返，禁止静默提权 |
| V 界面 | N 加定向截图。独立进程清冒烟变量，设 `AURORA_CAPTURE` 为每轮新目录，筛选相关窗口和场景后 `pnpm dev`。核对 report.json 实际命中数、断言和图像。涉及共享渲染资产再跑 Center build 与 verify:web |
| L 真实效果 | 按 [02](02-evaluation.md) 运行相关子集，记录基线和候选的逐例差异。无凭据、预算或合格测试环境标待验，不能用桩替代 |

每阶段交付 `artifacts/NN/report.md`，写明提交、文档变更、环境、开关、命令、夹具版本、实际分母、失败和跳过、脱敏证据路径、回退结果。结论仅用 **通过 / 失败 / 待验**。任一必测项失败即失败，缺证据为待验。后续发现回归时重开对应阶段。所有数字均为首轮拟定验收线，除已注明的实测外，不能当成现有成绩。

阶段 00 **通过（留出未封存）**：T00.1–6 全部通过，留出 12 项按计划标明未封存、不用于盲测，详情见 [实施记录](artifacts/00/report.md)。2026-12-27 复核：离线 16/16、清单 60 ID / 135 断言与评判器定位器、冻结树矩阵 15/15、相关单测 1331/1331、类型检查 0、全量冒烟 336/336 均已核对。

阶段 01 **部分通过（Win11 内部受限开关）**。T01.2 离线 pnpm 构建经私有 `subst` 根与私有工具链副本修复通过，`audit.ps1` 退出 0。T01.6 生产 AppContainer broker 已接入内部受限开关：开发态与打包安装态外部探针各 3/3、全量冒烟 337/337、设置截图 1/1。Win10 19045 与 Win11 26300 的 AppContainer 原型均完成命令、构建、网络拒绝及 80/80 回收复测。受限令牌仍缺特权，Win10 安装态未验，默认权限与 Schema 未改。[实施记录](artifacts/01/report.md)

阶段 02 **自动化受限评测完成，独立验收待验**。公开组每版各 144 次，基线 120 次成功，候选 143 次成功。隐藏组每版各 36 次，基线 27 次成功，候选 33 次成功。[分项结果与限制](artifacts/10/paired.md)

阶段 03 **待验**。历史 Electron 强停矩阵 160/160。本轮真实 Electron + Center + Edge 同时续跑、250 步证据重开、恢复时撤权、效果日志与任务摘要脱敏已通过。仍缺前置阶段和 F/M/X 真实对照。[实施记录](artifacts/03/report.md)

阶段 04 **待验（离线卡项全部通过）**：T04.1–T04.5 的目标分类、证据版本、候选结语缓冲、两次有限修复、终态去重与桌面 / Center 展示通过，详情见[实施记录](artifacts/04/report.md)。2026-12-27 实测：相关单测 9 文件 271/271、全量冒烟 336/336、桌面定向截图 1/1、Center 定向网页 2/2、`pnpm verify` 26/26、构建 / 类型检查 / lint / 格式通过。仍缺阶段 03 前置与真实 M、C、F 的 L 档，不提前判定正式通过。

阶段 05 **待验（离线实现与记忆装配通过）**。T05.1–T05.4 已验证当前任务事实、出站记忆授权、窗口不足暂停和跨压缩恢复。相关单测 20 文件 509/509，长历史 20/20，Electron 全量复跑 336/336。T05.5 仍依赖阶段 04 正式验收及真实 H/M 对照。 [实施记录](artifacts/05/report.md)

阶段 06 **待验（T06.1–T06.6 离线 / 本地隔离维度通过）**。T06.1 句柄表 11/11；T06.2 就绪状态机真实 AppContainer 四轨迹；T06.3 256 KiB 字节环缓冲 + 16 KiB 游标增量读（10 MiB 洪峰、分块中文、控制序列剥离与秘密脱敏）；T06.4 单飞 `stopOnce` / 撤权空闲清树 / 手动 PTY 隔离（真实 20×4=80 次压力最长 547ms，运行根与 `subst` 零残留）；T06.5 管道 stdin 逐次审批 + 密码提示写 0 字节并释放句柄，隔离 PTY 矩阵两种组合实测不支持 → `E_PTY_UNSUPPORTED` 明确拒绝（零宿主 / 手动终端降级）；T06.6 五个 process 工具（仅内部受限开关 + 驱动就绪时注册）、策略门面、spawn 前配额占位、IPC 与任务侧栏后台进程区（定向截图 1/1），全量冒烟 **338/338**、`pnpm verify` 26/26。仍缺阶段 03/04 正式前置与 X/C 真实模型对照（已获 DeepSeek 测试授权，文件试跑不覆盖隔离命令）。[实施记录](artifacts/06/report.md) · [PTY 矩阵](artifacts/06/pty-support-matrix.json) · [清理压力](artifacts/06/product-process-cleanup.json)
