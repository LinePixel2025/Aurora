# 阶段 10 兼容预检

结论**待验**。本轮直接复用阶段 09 本机工作树和隔离夹具。正式冻结后仍需按新装、升级、试用开关开启与关闭四组运行。

| 检查 | 本机证据 | 缺口 |
| --- | --- | --- |
| 新配置、旧配置与凭据 | `pnpm verify` 26/26。独立临时目录覆盖新建、损坏恢复、v0 到 v55 迁移和脱敏配置导出。 | 仍需旧版本真实应用数据的升级与回退副本。 |
| 默认设置与桌面交互 | Windows 11 Electron 全量冒烟 338/338，诊断设置截图 5/5。 | 待核对联合用例及旧系统支持范围。 |
| 工作区和试用队列 | AppContainer 子任务专项 20/20，源工作树保留、命令确认、状态与报告版本一致。 | 待整套试用开关联合运行后从活动执行状态回退。 |
| 桌面跨进程续跑 | 同一临时用户目录下，两次独立 Electron 进程，准备轮全量 338/338、续跑 3/3。游标 2 → 3，持久任务转为完成，用户消息仍为 1 条。 | 联合故障矩阵中的强制中断和双端竞争仍待正式复跑。 |
| 旧会话与任务界面 | 真实窗口将合成旧会话迁移为 JSONL，保留原文件供回退。暂停侧栏、验收暂停、操作核对和改动文件卡的截图探针 4/4。核对场景验证两条未决操作中确认一条后仍留一条。 | 待对照冻结旧安装和兼容矩阵复跑。 |
| 诊断档案 | 旧版记录分页可读。v2 写入、固定目录查询、导出摘要和关闭零落盘均有合成对照。 | 系统保存对话框未纳入自动探针。 |
| 既有工具与回放 | `pnpm eval:agent` 16/16。 | 冻结后运行 60 例真实全集。 |
| Center 网页续跑和旧客户端 | 浅色与深色 4/4，续跑命令绑定 requestId，旧客户端及待核对状态仅提示返回桌面。系统 Edge 首次启动失败，显式使用本机 Chrome 后成功。 | 待正式的本机与远端同时恢复联合场景。 |

全仓构建、类型、ESLint 和格式检查通过。全仓 Vitest 首跑 4186 通过、1 跳过、1 项 Git 工作树夹具超过 5 秒。以 `pnpm exec vitest run --maxWorkers=2 --minWorkers=2` 复跑，316 个文件、4187 项通过、1 项可选仓库地图基准按条件跳过。测试超时保持原设定。

跨进程首跑 2/3，`app.exit()` 跳过生产退出事件，在会话防抖落盘前退出，下一进程读到用户消息数为 0。冒烟夹具现显式等待任务与会话两个存储写完，检查磁盘文件和用户消息数量。正式退出路径继续沿用既有收尾。

阶段 09 的报告列出本机日志位置。本轮另存 `workspace-build.log`、`vitest-full-recheck.log`、`resume-recheck-verify.stdout.log`、`center-job-resume-chrome/report.json` 与 `stage10-task-capture/report.json`。结果适用于当前 Windows 11 工作树及对应夹具。

## 2026-12-30 工程回归

下表使用未冻结工作树。本机日志相对 node_modules/.cache，缓存可清理。严禁将分开运行的专项合计为联合故障验收。

| 项目 | 结果 | 本机证据 |
| --- | --- | --- |
| 全仓单测 | 318 文件，4191/4191。设置 AURORA_REPO_MAP_BENCH 输出基准，两个 worker。首次发现插件并发替换文件偶发 EPERM，修复后通过。 | upgrade-audit-vitest.log、upgrade-audit-bench.json |
| 配置、离线回放、脚本测试 | 26/26、16/16、207/207 | upgrade-audit-verify.log、upgrade-audit-eval-agent.log、upgrade-207.log |
| Electron | 全量 338/338，跨进程 3/3，工作树 9/9，子任务 20/20。后两项启用项目地图、工作树及子任务，未同时打开受限命令。 | upgrade-e2e-audit 下的 full、resume、worktree、child-tasks 日志 |
| 强停矩阵 | 16 个适用断点各 10 次，160/160，另 2 点不适用。 | upgrade-with-revision.json |
| 桌面与 Center 竞争续跑 | node packages/center/verify/run.mjs --desktop-race 连续三次通过。两端触发相差 0、12、8 ms。各有一次接受，另一次返回 E_BUSY 或 E_JOB_STATE。退出后从独立会话 JSONL 回读，M05 判定器确认原文一次、单一续跑执行者、最终文本一致。使用桩模型，未接入通用付费批次。 | upgrade-audit-race-1.log 至 3.log |
| Center 网页 | 126/126，系统 Chrome | upgrade-web30/report.json |
| 桌面截图初次复核 | 157/158。chat-preview-tool 点击后没有观察到新页面。改为一次性回环 HTTP 服务并检查归属与命中位置。单项首次复测新页已打开，但文件列表依赖前一用例生成的报告。改查本场景创建的 assets 目录，随后独立运行连续 3/3。 | upgrade-e2e-audit 下三份 report.json、upgrade-preview-1 至 4 |
| 桌面截图最终复核 | 主窗口组 149/149，引导 6/6，记忆与感知 3/3。逐项检查失败标志、缺失结果及跳过状态。与 Center 共 284 份 PNG，均已核对文件头并计算摘要。 | upgrade-e2e-releasecheck 下三份 report.json 和[截图索引](screenshots.json) |

最终脚本命令为 `node --test scripts/upgrade*.test.mjs scripts/eval-agent-live.test.mjs`。此前仅使用 upgrade 前缀时未覆盖 3 条付费入口保护测试。新增三条恢复专项和 Windows 10 证据检查后全量 207 项通过，零跳过。生产构建、类型检查、格式检查和 ESLint 通过。

四组兼容（新装、升级各自开关两态）、七类故障各两种用户和逆序回退均待正式冻结后运行。不能用当前单机工程回归代替旧安装数据、活动进程、未决操作和独立工作树的跨版本回退。

### Windows 支持范围补测

[Windows 10 和 11 的隔离原型](../01/report.md)已分别实测，AppContainer 受测配置通过。受限令牌因系统特权不足拒绝。Windows 10 桌面安装态和隔离 PTY 仍不计通过。[Windows 11 来宾](../02/report.md)联网激活后已断网复测输入与拒绝行为，另验证快照磁盘还原。未将这些独立测试计为正式故障矩阵或视觉模型运行。

### 2026-12-30 文件写入与桌面回归

[DeepSeek 开发试跑](../02/report.md)后，全仓首轮单测 4193 通过、1 失败。Windows 在替换文件感知 notes/INDEX.md 时返回 EPERM。文件感知与插件现按文件串行写入，对 EPERM 和 EBUSY 最多重试 4 次。定向测试 12/12，覆盖短暂占用、持续失败保留旧文件、临时文件清理与后续写入恢复。

修复后全仓 Vitest 319 个文件、4195/4195 通过。桌面类型检查、相关 ESLint 和常规桌面构建通过，产物不含 eval-file-pilot.js。使用常规构建运行 Electron 全量冒烟，日志汇总 338/338 通过。本轮未重跑安装升级、跨版本回退或截图矩阵。

## 2026-12-31 版本回退与撤权复测

- 从 v0.9.9 标签 8ca06309 归档 packages/shared/src，在临时目录用 esbuild 打包该版本的 index.ts 为 Node CommonJS。执行 node plans/agent-core-upgrade/artifacts/10/rollback-check.mjs 后接旧模块的绝对路径。新建、从 v53 升级两条路径分别开关 trace，重启后读回并关闭，四项通过。旧版仅打开升级前的 v53 副本，合成凭据及模型可读，原件字节未改。使用测试凭据端口，不覆盖真实安装替换、系统凭据迁移或所有试用开关组合。
- node plans/agent-core-upgrade/artifacts/10/run-revoke.mjs 以临时配置运行 Electron，真实 AppContainer 内的服务与后代在撤权时从 3 个活动进程降至 0。并发子会话启动被拒，宿主手动终端能读回同一随机标识，末次复测用时 91 ms。这里直接调用进程服务，未走完整子代理的模型决策路径。
- 冒烟首次 335/338。宿主检测到游戏，记忆整理按设计暂停，导致 3 项依赖整理运行的断言失败。仅在冒烟隔离配置关闭游戏模式，日志确认退出游戏模式后复测 338/338。正式设置和暂停逻辑未更改。
- 真实桌面截图主批 147、引导 6、记忆与感知 3、轻声提醒 2，共 158 项检查无失败。Center 网页 126/126。全仓初次 1 项 Git 工作树超时，单独复跑 5/5，限制 6 个 worker 后全仓含万文件性能用例 4201/4201。万文件检索前五命中 30/30，冷建 10523 ms，热查询 p95 为 12 ms。脚本 227/227，配置磁盘检查 26/26，离线 Agent 回放 16/16，类型、格式、ESLint、普通生产构建均通过。
