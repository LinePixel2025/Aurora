# 阶段 07 项目理解、独立工作区与验证修复

**结论：待验。** T07.1–T07.6 的本地实现与核验已完成。真实模型 C、M 对照及阶段 05、06 正式前置仍待验。本轮使用本地合成夹具，未发起付费模型请求。

| 卡号 | 离线或本地完成证据 | 待验项 |
| --- | --- | --- |
| T07.1 | [固定查询集](retrieval-fixture.json)包含 30 条人工指定路径与行号。覆盖同名符号、错误项目、隐私文件、生成物、忽略规则及越界目录联接。 | 无 |
| T07.2 | 独立 Electron 工作进程读取 TS、Vue、清单、依赖与测试。缓存重新检查命中文件和忽略规则。崩溃、超时与禁用索引均有文本回落对照。1 万生成文件下前五命中 30/30，冷建 6.972 秒，热查 p95 8 毫秒，实测进程 RSS 增量 35 MiB。见 [retrieval.json](retrieval.json)。 | 无 |
| T07.3 | Git 真实预检核对项目根、HEAD、工作树登记、冲突与未提交状态。无明确选择时保留原目录并拒绝创建。见[工作树审计](worktree-audit.md)。 | 无 |
| T07.4 | 写前快照、文件工具、项目规则与查询使用同一受管根。恢复和越界联接对照通过。无归属的遗留目录保持原样。 | 完整阶段前置仍待验 |
| T07.5 | 私有输入副本逐文件核对，验证绑定工作区和内容版本。实际 Node 测试覆盖通过、基线失败与修复、回归、零测试、跳过、测试文件改动、运行后改动和错误工作区。实际 AppContainer 跑过 Node 测试与 TypeScript 通过及故意类型错误。阶段 04 的修复上限沿用原内核。 | 自定义验证脚本及缺失的项目依赖报告环境不可用。真实模型修复对照待验。 |
| T07.6 | 本地差异与外部 Git 目录核对，草稿列出命令创建的未跟踪文件、二进制、已有改动、快照来源和失效的验证，不发起远端操作。 | 真实对照待验 |

## 运行方式

设置 `AURORA_REPO_MAP=1` 开启项目地图，设置 `AURORA_MANAGED_WORKTREES=1` 开启独立工作区创建。桌面本地会话需先绑定项目。

1. `/worktree create` 创建独立工作区。源项目有未提交内容时，由用户决定是否用 `/worktree create --committed`。
2. `/worktree check node-test` 从干净基点固定验证。`/worktree task <要求>` 使用该验证方案执行受控任务。
3. `/worktree review` 写本地交付草稿。`/worktree release` 解除会话绑定并保留工作树。

## 本轮验证

- Windows 11 build 26300，Node v24.15.0，Electron 44.11.3。工作树位于 `risk/agent-recovery-closure`，包含基点 `b76db12` 及本地前置改动。
- 11 组定向 Vitest 共 209/209，AgentHost 回归 131/131。发起项目地图基准时，将 `AURORA_REPO_MAP_BENCH` 指向本目录 `retrieval.json`。
- `pnpm build:packages`、桌面生产构建、全仓类型检查、Prettier 与改动文件 ESLint 通过。`pnpm verify` 26/26，计划入口与阶段报告的 43 个相对链接均有效。
- 桌面构建产物运行 `AURORA_SMOKE=1`、`AURORA_SMOKE_PHASE=worktree`，同时开启两个内部试用开关，真实 IPC / Git / Electron 工作进程 / AppContainer 专项 9/9。撤掉阶段筛选和试用开关后，全量离线冒烟 338/338。证据位于本机 `node_modules/.cache/aurora-stage07-final-66605e90c8194f959884cacc58436999/`。
- 用 `AURORA_CAPTURE_WINDOWS=chat` 和 `AURORA_CAPTURE_ONLY=chat-task-verification,chat-changed-files` 核对任务待核验与轮终变更卡，DOM 断言与截图均通过 2/2。证据位于本机 `node_modules/.cache/aurora-stage07-built-0c65534b09f747829f2cdfac1c634dd0/capture/`。

## 回退和交接

关闭内部开关停止新建工作区和地图注册。已登记工作区保留绑定护栏，显式释放后才恢复原项目。状态、验证和草稿留在隔离的本地目录，尚未核对的工作树也会保留。真实模型的预算和独立基线仍沿用 [阶段 02 报告](../02/report.md)的待验条件。

阶段 07 的本地验收晚于用户指定的本机 01:30。阶段 08 未开始。
