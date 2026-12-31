# 06 后台命令与持久交互终端实施记录

阶段**待验**。基点为 `risk/agent-recovery-closure@7f863ac`，候选为当前工作树。阶段 03、04 的正式验收仍待补齐。

| 卡号 | 结论 | 复现、对照与证据 | 未完成项 |
| --- | --- | --- | --- |
| T06.1 | 通过 | 在仅按句柄查表的候选中，跨会话调用本应拒绝却进入假进程回调。补入会话、任务、工作区核对后，外部作用计数为 0，归属正确时回调恰好一次。11 个用例通过，覆盖伪造、撤权、代次、空闲期限、旧宿主、PID 复用、配额与状态。见 [句柄表测试](../../../../apps/desktop/src/main/tools/process-service.test.ts) | 无 |
| T06.2 | 待验 | 阶段 01 原型仅固定 CMD 夹具部分通过，主进程没有合格隔离执行端 | T01.6、受限管道启动和独立就绪证据 |
| T06.3–T06.4 | 待验 | 等待 T06.2 的管道及进程所有权端口 | 字节流与游标、真实进程收尾、清理压力测试 |
| T06.5–T06.6 | 待验 | 等待 T06.3、T06.4 | 受限 PTY 和输入逐次授权、工具与界面装配、X/C 真实对照 |

## 验证

- 修改前，命令策略、单次命令、终端 shell、内核终端与证据检查共 **5 文件 72/72**。默认 Vitest 进程池在 Windows 工具沙箱中因 `EPIPE` 退出，线程池仍受沙箱临时路径影响。改用线程池、仓库内独立测试临时目录，在本机运行原有 PowerShell / CMD 夹具后通过。
- 候选在同等环境追加 `apps/desktop/src/main/tools/process-service.test.ts`，共 **6 文件 83/83**。伪造句柄、跨会话 / 任务 / 工作区、过期与换宿主均在调用进程前失败。确认终态只释放一次，启动抛错归还预留，撤权和过期保留名额直至宿主终态。
- 上述两轮用 `node node_modules/vitest/vitest.mjs run --pool=threads --maxWorkers=2 --minWorkers=1` 加明列文件运行。基线文件为 `apps/desktop/src/main/tools/command-execution-policy.test.ts`、`apps/desktop/src/main/tools/command-runner.test.ts`、`apps/desktop/src/main/terminal-shell.test.ts`、`packages/agent-core/src/tools/terminal.test.ts` 和 `packages/agent-core/src/jobs/verification.test.ts`。
- 台架由假的进程对象与可控时钟组成。假对象可以故意复用 PID，状态回报仍必须来自最初登记对象。另建句柄表后，原句柄无法访问；试验无真实持久进程。
- Electron 全量冒烟通过 **336/336**，退出码 0。以 `AURORA_SMOKE=1`、独立 `AURORA_SMOKE_WORKSPACE` 和本地模型桩运行 `pnpm --config.verify-deps-before-run=false dev`。隔离配置预先关闭游戏探针，避免影响记忆测试。日志位于本机 `node_modules/.cache/aurora-upgrade-tests/stage06-smoke-a5eb23add6f546f59b852e5afe457d76/smoke.log`。
- 全仓类型检查、全仓 Prettier、变更文件 ESLint、`git diff --check` 及本报告相对链接检查均通过。Windows 工具沙箱内的 pnpm 校验进程停滞，分别改用本机 `pnpm --config.verify-deps-before-run=false -r --parallel typecheck` 和直接执行 Prettier，已停止旧检查进程。阶段 V 档等待 T06.6 的界面，L 档等待真实 X/C 对照。

## 回退

本轮句柄表仅由离线测试创建，尚未进入工具注册和生产主进程装配。撤回句柄表与对应测试即可移除该试验，无存储迁移。现有命令回归覆盖 PowerShell / CMD、超时和进程树收尾。

## 交接

```text
当前卡号与阶段结论 = T06.1 通过，06 阶段待验
最新用户要求及尚未满足的限制 = 继续内核升级下一阶段，需通过 T01.6 后才可接入真实后台进程
已修改文件与关键入口 = main/tools/process-service.ts、同名测试、docs/02、06、07、11 和本阶段记录
最后通过的断言、环境与证据位置 = Vitest 6 文件 83/83，新卡 11/11，Electron 全量 336/336
仍然失败的最小用例及实际输出摘要 = 离线用例零失败，真实端缺合格隔离能力，见 artifacts/01/report.md
已发生的外部操作、运行 ID、尚存进程或工作树 = 未调用付费模型，无提交或发布
需要核对后才能重试的操作 = 在合格 Windows 环境按阶段 01 检查安装态隔离执行端和后代回收
下一条可执行命令、预计观测和停止条件 = 复跑阶段 01 隔离探针；T01.6 通过后从 T06.2 的受限管道启动和就绪探针继续
```

## 2026-12-28 最新交接

固定 AppContainer 进程夹具通过，Node 回环服务和 CMD 子进程共 [80 次回收记录](process-lifecycle.json)。端口从占用变为可重绑，Job Object 活动计数归零。已覆盖撤权、父进程强停、取消与正常退出。产品执行端、PTY、输出压力、工具与界面、X/C 对照仍待验，下一卡仍是 T06.2，前置是 T01.6。

[本轮命令、证据范围与下次入口](../../P0-P1-20261228.md)

## 2026-12-28 T06.2 持久管道启动与独立就绪

| 卡号 | 结论 | 提交或工作树摘要 | 复现与对照 | 实际命令及有效断言数 | 证据文件 | 未完成项 |
| --- | --- | --- | --- | --- | --- | --- |
| T06.2 | 通过（隔离执行端维度；尚未挂 UI / Agent 工具） | 新增 `packages/agent-core/src/tools/process.ts`（纯就绪状态机）与 `apps/desktop/src/main/tools/process-service.ts` 中 `PersistentProcessService`；broker 增 `status` 同步内核查询 | 反例：启动即 `exit(23)`、写就绪文件后立刻 `exit(9)`、不写标记超时、驱动关闭拒绝；正例：延迟 1200ms 写标记且进程存活才判 `ready` | `pnpm vitest run packages/agent-core/src/tools/process.test.ts apps/desktop/src/main/tools/process-service.test.ts apps/desktop/src/main/tools/persistent-process.test.ts`：纯状态机 3/3、句柄表 11/11、真实 AppContainer 2/2 通过；桌面 typecheck 通过 | 本报告与 `process-readiness.json` | 管道交互输入（T06.5）、10 MiB 输出环形缓冲（T06.3）、跨调用工具与 UI 注册（T06.6）、X/C 真实模型对照仍待后续卡 |

实现中发现并修复的两个真实竞态/边界：
1. **退出事件管道延迟导致误判就绪**：子进程 `process.exit(9)` 后，broker 的 `exit` 帧经管道到达 TS 层有数十毫秒延迟，第一次实现仅凭文件存在 + `exit` Promise 状态会把「已退出但有标记」的进程误判 `ready`。现改为 broker `status` 命令用 `WaitForSingleObject(process, 0) == WAIT_TIMEOUT` 直接查内核存活状态，发现退出后最多再等 500ms 精确退出码，绝不以猜测值替代。
2. **AppContainer 入站回环限制**：零网络 capability 的 AppContainer 内 `listen` 成功，但宿主 TCP 直连 `127.0.0.1` 被系统网络隔离阻断。因此零网络隔离下默认就绪探针用私有就绪标记文件 mtime 新鲜度（`mtimeMs >= startedAt - 20`）+ 内核存活查询，TCP 探针保留给明确允许回环互通的夹具配置。

回退方式：删除 `PersistentProcessService` 与 `process.ts` 即可回到只含句柄表的状态；`run_command` 与手动 PTY 终端路径完全未改。未发布、未调用模型。

## 2026-12-28 T06.3–T06.6 输出缓冲、统一清理、交互输入与工具 / 界面装配

阶段结论仍为**待验**：T06.1–T06.6 的离线与本地真实 AppContainer 卡项全部通过，剩余仅阶段 03/04 正式验收与 L 档 X/C 真实模型对照（本轮未获付费预算授权，零模型请求）。未提交、未发布、未改配置 Schema（仍 v55）与出厂默认权限（`auto` 工具面逐字不变）。

| 卡号 | 结论 | 提交或工作树摘要 | 复现与对照 | 实际命令及有效断言数 | 证据文件 | 未完成项 |
| --- | --- | --- | --- | --- | --- | --- |
| T06.3 | 通过（离线 + 真实 AppContainer） | 新增 `agent-core/src/tools/process-output.ts`（固定 256 KiB 字节环形缓冲、绝对字节游标、完整 UTF-8 边界解码、ANSI 剥离、`\r` 折叠、秘密键值脱敏）与 `PersistentProcessService.read`（默认游标增量续读） | 反例：10 MiB 洪峰（含跨块中文 / ANSI / `password=flood-secret-123`）下缓冲不超 256 KiB、单次 ≤16 KiB、过期游标 `lostBytes` 精确、非法游标 `E_PROCESS_CURSOR`、末尾标记 `FLOOD_FINAL_END_MARK` 正确且无乱码 / 无控制序列 / 无伪秘密；正例：小缓冲 1 字节分块流式解码不重不漏 | `vitest run process-output.test.ts persistent-process-advanced.test.ts`：纯逻辑 5/5；真实 AppContainer 洪峰通过 | 本报告 | 无 |
| T06.4 | 通过（离线 + 真实 AppContainer） | `PersistentProcessService` 单飞 `stopOnce`（取消 / 自然退出并发只停一次树）、终态唯一写入 `finish`、撤权 / 空闲过期 `reconcile()` 主动清树、跨会话与伪造句柄拒绝、`stopForSession`（任务收尾 / 会话删除 / 用户 IPC）；`TerminalService` 手动 PTY 完全独立 | 反例：并发 stop + 自然退出 `child.stop` 恰 1 次；策略代次变化 / 空闲过期停树并拒绝后续输入；真实 20×4 压力=80 次（撤权 / 取消停止 / 崩溃 / 自然退出各 20）全部终态，触发到终态最长 **547ms**（<5s），`leftoverRunRoots=0`、`leftoverSubst=0`；手动 PTY 在 Agent 撤权与 dispose 后仍可输入；模拟 PID 复用不影响无关进程（句柄表既有 11 项） | `vitest run persistent-process-stress.test.ts process-manual-terminal.test.ts`：压力 1/1（80 次逐例）、手动终端隔离 1/1；`process-service.test.ts` 11/11 | `product-process-cleanup.json` | 无 |
| T06.5 | 通过（管道交互逐次审批；隔离 PTY 矩阵未通过，明确拒绝） | broker 保留 stdin 写端并新增异步 `write`（ThreadPool，≤16 KiB，回执 `written` + 内核 `stdinBytes`）与 `closeStdin`；`PersistentProcessService.writeInput` 串行写队列、密码/令牌提示检测（`isPasswordPromptTail`）禁止代填、拒绝 / 取消 / 策略拒绝一律 0 字节并释放句柄；`pty: true` 仅矩阵通过才允许 | 反例：真实管道两轮交互（中文输入回显）；用户拒绝 → 0 字节 + 句柄释放（broker `stdinBytes` 外部核验不增加）；策略拒绝 / 取消 / 密码提示 → 0 字节；隔离驱动不可用 → `E_PROCESS_UNAVAILABLE` 且零 spawn；`pty:true` → `E_PTY_UNSUPPORTED` 且零 spawn。PTY 矩阵实测：① AppContainer 内部 ConPTY 抛 `Cannot launch conpty`；② 宿主 ConPTY + AppContainer `SECURITY_CAPABILITIES` `CreateProcessW` 返回 `err=87`（去掉容器属性可跑两轮，不满足隔离） | `vitest run persistent-process-advanced.test.ts pty-matrix.test.ts`：advanced 11/11（含 6 项假端口与 5 项真实集成）、PTY 矩阵 1/1 | `pty-support-matrix.json`、本报告 | 通过隔离 PTY 的环境（当前 Win11 26300 不支持，已按规则拒绝，不转接手动终端 / 不降级宿主） |
| T06.6 | 通过（离线 + 本地真实装配；L 档 X/C 真实模型对照待验） | 新增 `agent-core/src/tools/process-tools.ts`（`process_start` / `process_write` confirm，`process_list` / `process_read` / `process_stop` safe）、`main/tools/process-port.ts`（来源 / 只读 / 计划 / 受限驱动 / 策略代次与确认复核，策略拒绝也写 0 字节并释放句柄）、`persistent-process-service.ts` spawn 前原子配额占位（满额零额外进程）；`task.ts` 子代理过滤与自动化运行档显式排除；IPC `process:list` / `process:stop` / `process:changed`（共享契约 + preload 镜像 + ipc.ts）；`SessionTasks.vue` 后台进程区（状态与就绪分开、最后输出摘要、停止按钮）与 `chat-bg-process` 定向截图；确认卡拒绝 `process_write` 时经 `agent.onEvent` 释放句柄；任务收尾 / 会话删除 / 驱动失活 / 应用退出统一清理 | 反例：跨会话 / 伪造句柄 / 只读 / 计划模式 / 子代理 / 自动化 / 中心来源全拒绝且零服务调用；配额满时并发第二个 start 抛 `E_PROCESS_LIMIT` 且 `spawnProcess` / `createRunRoot` 调用数保持 1；PowerShell 与 CMD 均完成启动 → 私有就绪文件 → 增量日志 → 停止 → `activeCount=0`；隔离驱动失活时五个 process 工具立即摘除且默认工具表恢复为原样 | `vitest run process-tools.test.ts process-port.test.ts ...`：工具定义 5/5、端口门面 10/10、自动化运行档 7/7、策略矩阵 16/16、工具注册 47/47、工具面预算 6/6、隔离驱动 4/4；**全量冒烟 338/338 passed**（新增 1 条：受限模式随驱动就绪注册 process 工具、失活摘除、默认工具表不变）；定向截图 `chat-bg-process.png` **1/1 pass**（3 行现场：运行中·已就绪 / 运行中·未做就绪探针 / 已停止·已就绪，停止按钮仅活动行出现）；`pnpm verify` 26/26；全仓 typecheck 0；ESLint 0；Prettier 检查通过；桌面生产构建 exit 0 | `png`：`D:\Temp\aurora-cap-06-add1424d\chat-bg-process.png` 与 `report.json`；冒烟日志：`D:\Temp\aurora-smoke-06b-6575e641\smoke.log`；本报告 | 阶段 03/04 正式验收；L 档真实模型 X/C 对照（需显式付费预算授权） |

### 实测中发现并修复的边界

- **就绪判定毫秒竞态**：夹具「写就绪文件后立即退出」在探针命中瞬间进程可能尚未退出。服务在独立探针通过后增加 30ms 存活确认再判 `ready`，使 T06.2 的 `exited-before-ready` / `delayed-ready` / `ready-timeout` 轨迹稳定可复现。
- **CMD / PowerShell 内层双引号转义**：broker 的 C 运行时 `QuoteArg` 会把 `\"` 传给 CMD / PowerShell 破坏脚本引号。持久命令改为写入私有运行根的 `run.cmd`（UTF-8 代码页）或带 BOM 的 `run.ps1` 再 `-File` 执行，stdin 完整留给交互。
- **多字节字符被环形覆盖与 ANSI 跨读**：读取起点若落在续字节则跳到下一个完整 UTF-8 首字节，不产生 U+FFFD；多字节与 ANSI 序列跨块 / 跨游标均不破坏最终末尾标记；秘密键值在进入模型 / 摘要前统一 `***`。
- **10 MiB 洪峰输出**：broker → TS 回调全程流式写入固定大小环，过程中不累积大数组；真实 AppContainer 进程实测 10 MiB 输出后 `oldestByte`/`newestByte` 差 ≤256 KiB。
- **受限 PTY 实测**：Win11 26300 上两种候选组合均不成立（内部 `Cannot launch conpty`；宿主 ConPTY + AppContainer 属性 `err=87`）。`pty: true` 一律 `E_PTY_UNSUPPORTED`；隔离交互走逐次审批的管道 stdin，无宿主或手动 PTY 降级。
- **策略拒绝释放**：`process_write` 的策略复核拒绝 / 取消也以 `confirmed:false` 走服务 `stopOnce`，保证 0 字节写入且句柄释放（用户确认卡拒绝则由主进程 `agent.onEvent` 的 `用户拒绝执行` 路径释放）。

### 回退

关闭内部受限开关（`AURORA_RESTRICTED_EXECUTION` 不置 `1`）即不注册五个 process 工具、`process:list` 为空，出厂工具面保持不变；已存在的活动进程在开关关闭 / 驱动失活 / 权限代次变化后由 `reconcile()` 统一 `stopOnce` 清树并清理运行根与 `subst`。手动终端 `TerminalService` 与 Agent 句柄表无共享句柄。回退代码只需移除 `process-tools.ts` / `process-port.ts` / `persistent-process-service.ts` 与对应 IPC / UI 区段。

### 交接

```text
当前卡号与阶段结论 = T06.1–T06.6 通过（离线 / 本地真实 AppContainer 维度）；阶段 06 仍待验（缺 L 档 X/C 真实模型对照与阶段 03/04 正式前置）
最新用户要求及尚未满足的限制 = 继续内核升级阶段 06；未授权新的付费模型预算，不得把离线 / 桩数据当真实对照成绩；未提交、未发布
已修改文件与关键入口 = agent-core/tools/{process-output,process-tools}.ts、main/tools/{persistent-process-service,process-port,index}.ts、sandbox/{broker-source,windows-sandbox,pty-matrix}.ts、main/{index,ipc,capture}.ts、preload/{channels,index}.ts、shared/ipc/{channels,types}.ts、renderer/chat/{App.vue,components/SessionTasks.vue}、docs/{02,06,07,11}
最后通过的断言、环境与证据位置 = 全量冒烟 338/338（D:\Temp\aurora-smoke-06b-6575e641\smoke.log）；定向截图 chat-bg-process 1/1（D:\Temp\aurora-cap-06-add1424d）；80 次清理压力 80/80 最长 547ms（artifacts/06/product-process-cleanup.json）；PTY 矩阵（artifacts/06/pty-support-matrix.json）；pnpm verify 26/26；全仓 typecheck 0；ESLint 0；生产构建 exit 0
仍然失败的最小用例 = 无开发侧必测失败；隔离 ConPTY 组合实测不可用（明确拒绝，非回归）；L 档 X/C 真实模型对照待付费授权
已发生的外部操作、运行 ID、尚存进程或工作树 = 当前分支 risk/agent-recovery-closure，工作树含本轮未提交改动；零真实模型请求；冒烟 / 截图 / 测试进程已退出，subst 与运行根零残留
需要核对后才能重试的操作 = 取得显式付费预算授权后运行 X/C L 档对照；在支持隔离 ConPTY 的环境或 OS 更新后重跑 pty-matrix；阶段 03/04 正式验收
下一条可执行命令、预计观测和停止条件 = 在授权预算下运行 Stage 02 X/C L 档（或先推进阶段 07 的纯离线卡项 T07.1/T07.2：仓库地图与按需查询）；无授权时保持零请求
```
