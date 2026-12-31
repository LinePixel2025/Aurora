# 03 记录副作用与中断恢复实施记录

阶段**待验**。原实施已提交为 96da6db，以下原始记录保留历史上下文。请优先阅读文末新版交接。

| 卡号 | 结论 | 提交或工作树摘要 | 复现与对照 | 实际命令及有效断言数 | 证据 | 未完成项 |
| --- | --- | --- | --- | --- | --- | --- |
| T03.1 | 通过 | 新增 `packages/agent-core/src/jobs/effects.ts`、`effects.test.ts`；导出见 `src/index.ts` | 反例：同一逻辑步骤重复 start 被拒、开始后换尝试号被拒、只读工具写账本被拒、缺意图直接 start/result 被拒、换快照 id 被拒、失败结果不可核对为通过、已投影再写不同投影被拒；正例：intent→snapshot→start→result→verify→projection、幂等重复、新指令版本 / 新 callId 各自成步、opaque 免快照、未开始可提高尝试号 | `pnpm vitest run packages/agent-core/src/jobs/effects.test.ts` 20/20 | [effects.test.ts](../../../../packages/agent-core/src/jobs/effects.test.ts) | 无 |
| T03.2 | 通过 | 新增 `jobs/effect-log.ts`、`effect-log.test.ts`；按 job 独立 `.jsonl`，进程内单写者、逐条追加并读回确认、尾部残行清理、中段损坏阻断 | 反例：双写者拒绝、关闭后 append 拒绝、缺意图/重复 start 不落盘、追加失败不留半条、中段坏行/缺 header/header 归属不符/seq 断裂/非法记录阻断恢复、空文件与纯 header 合法；正例：header+seq 递增落盘、并发 append 串行、尾部残行丢弃后可继续、重启读到一致状态、removeSession 清理 | `pnpm vitest run packages/agent-core/src/jobs/effect-log.test.ts` 13/13 | [effect-log.test.ts](../../../../packages/agent-core/src/jobs/effect-log.test.ts) | 无 |
| T03.3 | 通过 | 新增 `tools/semantics.ts`、`semantics.test.ts`、`jobs/recorder.ts`、`loop/agentLoop.effects.test.ts`；改 `tools/registry.ts`（effectSemantics / idempotent / bindEffectStart / effectDigest）、`loop/agentLoop.ts`、`tools/files.ts`、`tools/edit.ts`、`apps/desktop/src/main/tools/file-port.ts`（`beforeWrite` 在快照后、写盘前持久确认） | 反例：可核对写入与 opaque、插件、未声明只读 MCP 均不得盲重试；账本意图/开始/结果写失败时禁止启动或按待核对回报；用户拒绝确认不留意图；纯读取不写账本；已开始步骤不得换尝试号重试。正例：write_file 的 意图→快照→开始→结果、副作用恰一次；两次独立调用各自成步；新指令版本产生新步骤；未注入记录器行为不变 | `pnpm vitest run packages/agent-core/src/tools/semantics.test.ts` 10/10；`agentLoop.effects.test.ts` 10/10；`agentLoop.test.ts` 77/77；`file-port.test.ts` 60/60 | 本报告 + 各测试文件 | `write_file` / `edit_file` 的预期摘要按入参计算；命令类未记录命令原文只记工具名摘要 |
| T03.4 | 通过 | 新增 `jobs/recovery.ts`、`recovery.test.ts`；`host/agentHost.ts` 增 `effects` 依赖、`reconcileInterrupted()`、`resolveReconcile()`、续跑前 `resumeBlockedByReconcile()`、每 job 打开/关闭日志写者、运行中插话递增指令版本；`apps/desktop/src/main/index.ts` 装配 `createFileEffectLog`、启动调用 `reconcileInterrupted()`；`apps/desktop/src/main/ipc.ts` 删会话清理效果日志 | 反例：非 running 不动；旧版无日志/日志损坏转待核对不补投影；已开始无结果、仅意图、历史缺 tool 结果的调用列入待核对；待核对任务续跑被 `E_JOB_STATE` 拒绝且不执行。正例：已有结果缺 tool 消息时补投影一次（不重复执行）、再次重启幂等；核对为 not-started 后可续跑到 done；可变更工具在真实循环里落账并在任务结束后释放写者 | `pnpm vitest run packages/agent-core/src/jobs/recovery.test.ts` 8/8；`packages/agent-core/src/host/agentHost.test.ts` 91/91（含 5 条阶段 03 用例） | 本报告 | 未做真实 Electron 强停恢复（由 T03.7 埋点矩阵覆盖） |
| T03.5 | 通过 | `packages/shared/src/ipc/types.ts` `JobPendingReason` 增 `'needs-reconcile'`；`jobs/store.ts` 白名单同步；`apps/desktop/src/renderer/shared/composables/chatRuntime.ts` `PENDING_REASON_TEXT` 增文案；`packages/center/web/src/lib/format.ts` `pendingReasonLabel` 增文案并保留未知原因降级；`apps/desktop/src/renderer/chat/components/SessionTasks.vue` 待核对卡片显示「需核对」与说明并隐藏「继续」 | 反例：未知 pendingReason 读回为 undefined，不推断成功；旧客户端未知原因原样降级不崩溃（Center format 测试）。正例：四个暂停原因均可落盘再读回；待核对任务仍在 `listResumable`（由宿主续跑前拦截）；done 事件带 needs-reconcile 时写 `pendingNotice`；暂停卡片截图 `chat-task-sidebar.png` ok=true（1 张 PNG，暂停项 1、续跑 1、取消 1、pass=true；改任务卡后复跑仍 ok） | `pnpm vitest run packages/agent-core/src/jobs/store.test.ts` 25/25；`chatRuntime.test.ts` 17/17；`packages/center/web/src/lib/format.test.ts` 2/2；定向截图 `AURORA_CAPTURE=...` 1 张 ok | 本报告；截图 `D:\Temp\aurora-capture-03-92868\chat-task-sidebar.png`、`D:\Temp\aurora-capture-03b-83145\chat-task-sidebar.png` / `report.json`（未入库） | 待核对状态的独立截图尚未种入（当前夹具是 max-rounds 暂停态） |
| T03.6 | 通过（核心路径 + 单测 + 定向网页验收） | 新增 `apps/desktop/src/main/job-resume.ts`（共用原子续跑服务：本地 IPC 与远端共用同一张 `(sessionId, jobId)` 占用表与 `agent.send` 通路；成功回执按 requestId 缓存 10 分钟 / 200 条）、`packages/center/web/src/lib/job-resume.ts` 及测试；改 `packages/shared/src/center/protocol.ts`（可选能力位 `resumeJob` + `session.resumeJob` 三类消息，不表达批准 / 工具参数 / 目标路径）、`apps/desktop/src/main/ipc.ts`（resumeJob 改调共用服务、registerIpc 登记 / 注销 deps）、`center/{session-bridge,connector,remote-control}.ts`、`packages/center/src/{hub,server}.ts`、`web/{commands,JobCard,MessageStream}`、`verify/{scenarios,stub-client}`、`docs/12 §6.6` 等 | 反例：陌生用户 / 跨会话 / 跨设备 / 非 center- 会话拒绝；旧能力 `E_UNSUPPORTED`、`allowRemoteSession=false` `E_REMOTE_DISABLED`；待核对远端 `E_JOB_STATE`、running/done/aborted/error `E_JOB_STATE`、isBusy `E_BUSY`、副作用日志 started/损坏拒绝、跨会话 jobId `E_INVALID_ARGUMENT`；同 requestId 重发回放原回执且 `agent.send` 仍 1 次，同键进行中 `E_BUSY`，失败不缓存。正例：本地与远端同时点击同一暂停任务仅 1 次 `agent.send`、仅 1 个新有效 requestId，另一路 `E_BUSY`；不同任务可并行；新端配对下按钮可见并发出带 requestId 的 `session.resumeJob`；待核对 / 旧客户端无按钮且提示回桌面 | `pnpm vitest run` 8 文件 **234/234**（job-resume 17、session-bridge 19、connector 57、hub 66、server 55、remote-control 12、web job-resume 6、format 2）；定向 `AURORA_CWEB_ONLY=job-resume pnpm --filter @aurora/center verify:web` → 场景 4 / 失败 0（`D:\Temp\aurora-cweb-03-verify\report.json`；子代理首跑 `D:\Temp\aurora-cweb-t036c` 同 4 条） | `t036.md`、`docs/12-aurora-center.md` §6.6、`apps/desktop/src/main/job-resume.ts` | 真实 Electron 双端联调（真实桌面 + 真实 Center + 浏览器同时点击）未做；全量 verify:web 未复跑 |
| T03.7 | 通过（核心断点矩阵） | 新增 `scripts/upgrade-crash-fixture.mjs`、`upgrade-crash-matrix.mjs`、`upgrade-crash-matrix.test.mjs`、`artifacts/03/{crash-matrix.json,t037.md}`；夹具用真实 `dist` 的 KernelAgentHost / SessionStore / FileJobStore / EffectLog / FileSnapshotPort / createFileTools，外部监督进程（child_process.spawn）强停子进程（SIGKILL） | 反例：重复写、漏写文件/命令/通知、丢失未决、丢失投影均被矩阵判失败（`--self-test` 7 项全 detected）；正例：3 类副作用 × 6 断点 = 18 格，16 个适用点各 10/10 通过、2 个「命令/假通知 × 快照后」标 `applicable:false` 并写明原因（opaque 无写前快照）；160 次强停后每次新进程重启两次，重复副作用 0、静默丢失未决项 0、消息配对错误 0，重启 2 恢复规划恒 0/0/0/0、外部计数三次采样一致（生效前 0、生效后 1） | `node --test scripts/upgrade-crash-matrix.test.mjs` 5/5；`node scripts/upgrade-crash-matrix.mjs --self-test` 7 项 detected；`node scripts/upgrade-crash-matrix.mjs --runs=10 --concurrency=4` → `conclusion=pass totalRuns=160 failedRuns=0 applicablePoints=16 inapplicablePoints=2` | `t037.md`、`crash-matrix.json` | 真实 Electron 主进程强停（矩阵夹具复刻生产 FilePort.writeText 顺序，驱动真实 dist 端口与磁盘，不等同真实 Electron 强停） |

## 验证汇总（截至本轮 lead 实测）

- 文档先行：`docs/06-agent-core.md` 新增 §4.1.1（副作用记录与中断恢复）；`docs/02-architecture.md` 增加 `jobs` 职责；`docs/07-ui-spec.md` 补 `needs-reconcile` 暂停提示口径；`docs/11-privacy.md` 增副作用日志隐私边界。随后才改代码。
- 格式 / Lint：改动与新增 TS 文件逐个 `prettier --write`，`eslint` 全部通过（修正 `recovery.test.ts` 未用导入 1 处）。
- `pnpm build:packages`：退出 0。
- `pnpm typecheck`：5 个工作区全部通过，退出 0。
- 相关单测（格式化与接线修正后复跑）：`packages/agent-core/src/jobs`、`host/agentHost.test.ts`、`loop/agentLoop.effects.test.ts`、`loop/agentLoop.test.ts`、`tools/semantics.test.ts`、`apps/desktop/src/main/tools/file-port.test.ts`、`apps/desktop/src/renderer/shared/composables/chatRuntime.test.ts`、`packages/center/web/src/lib/format.test.ts` — **11 文件 333/333**（含确认拒绝 1 条、抛错待核对 1 条）。运行时自查修复：工具抛错 / 超时原先先记 `result(false)` 再 `markUnknown()`，但状态机不允许 `result → reconcile`，真实日志会把步骤停在 `result`；已改为只记 `reconcile(unknown)`（进入待核对），结果落账失败同样补 `reconcile(unknown)`。修复后 `agentLoop.effects.test.ts` 11/11，重建 + typecheck 通过。
- `pnpm build`：退出 0。
- `pnpm verify`：**26/26**（v0→v55 迁移 55/55、脱敏回导；本轮未改配置 Schema，未升 `CONFIG_VERSION`）。
- 全量测试（最终整合后）：`pnpm test` 前两次因并发环境偶发 1 条失败（`packages/center/src/model-gateway.e2e.test.ts` 流式对话用例），**单独复跑 2/2 通过、最终全量 295 文件 4016/4016 通过**，判定为并发环境抖动而非本轮回归。
- T03.6 独立复核：8 文件 234/234；`AURORA_CWEB_ONLY=job-resume` + `AURORA_CWEB_BROWSER='C:\Program Files\Google\Chrome\Application\chrome.exe'` 定向 verify:web → 场景 4 / 失败 0（`D:\Temp\aurora-cweb-03-verify\report.json`）；`pnpm --filter @aurora/center build` 退出 0；全仓 `pnpm typecheck` 通过。
- T03.7 独立复核：`node --test scripts/upgrade-crash-matrix.test.mjs` 5/5、`node scripts/upgrade-crash-matrix.mjs --self-test` 7 项反例全 detected；矩阵 `conclusion=pass totalRuns=160 failedRuns=0 applicablePoints=16 inapplicablePoints=2`。
- 整合后相关套件：`packages/agent-core/src`、`packages/center/src`、`packages/center/web/src`、`apps/desktop/src/main/{job-resume,tools/file-port,center/*,tools/upgrade-eval-harness}.test.ts`、桌面 chatRuntime 等 **97 文件 1600/1600** 通过。
- 全量冒烟（真实 Electron，隔离 TEMP / userData，清空 `ELECTRON_RUN_AS_NODE` / `AURORA_SMOKE_ONLY` / `AURORA_SMOKE_PHASE` / `AURORA_CAPTURE`，设置 `AURORA_SMOKE=1`，隔离工作区 `D:\Temp\aurora-smoke-03-84635\u` 预置 v55 `general.gameMode.enabled=false`）：
  - 首轮未传 `AURORA_SMOKE_WORKSPACE`，用了默认新配置（`gameMode=true`），**333/336**，3 条失败均为已知的“检测到游戏 → 记忆整理暂停”环境问题（`D:\Temp\aurora-smoke-03-84635\smoke.out`）。
  - 传预置工作区重跑 **336/336，退出 0，0 FAIL**（`D:\Temp\aurora-smoke-03-84635\smoke2.out`）。断言数随环境浮动，以当轮 SUMMARY 为准。
  - 真实运行产物：`D:\Temp\aurora-smoke-03-84635\u\jobs\effects\` 下生成 7 个 `.jsonl`（main / quick / smoke-allow / smoke-allow-deny / smoke-integration / smoke-subagent / smoke-subagent-agent / smoke-subagent-multi 等），核对首行 header 与 intent→start→result 记录，只含摘要（`sha256:*`）与工具名，不含命令 / 内容原文；无 `副作用` / `effects` / `needs-reconcile` 报错日志。

## 原提交未完成项（后续进度见文末）

- **真实 Electron 进程强停**：T03.7 用外部监督进程强停真实 Node 子进程、复刻生产 FilePort.writeText 顺序并驱动真实 dist 端口与磁盘完成 160 次矩阵；不等同真实 Electron 主进程强停，列为待验。
- **真实双端联调**：T03.6 的本地并发在服务层用同一个 `resumePausedJob` 断言，桌面 IPC 与远端同表由 `registerIpc` 登记同一份 deps 保证；真实 Electron + 真实 Center + 浏览器同时点击未跑，列为待验。
- **定向截图**：已跑 `AURORA_CAPTURE_WINDOWS=chat` + `AURORA_CAPTURE_ONLY=chat-task-sidebar`（1 张 PNG，report.json `ok: true`，暂停 / 继续 / 取消 / 详情断言通过；改任务卡后复跑仍 ok）；**待核对状态独立截图尚未种入夹具**（当前夹具是 max-rounds 暂停态），列为待验。
- **Center verify:web**：仅定向跑新增 4 条 `job-resume*` 场景（4/4 通过），全量 114+ 基线未复跑；系统 Edge headless 启动失败，改用本机 Chrome（子代理首跑与 lead 复核均用 Chrome），Edge 环境列为待验。
- **L 档真实模型**：沿用阶段 02 待验（无测试凭据、硬预算授权与合格 Windows 测试桌面）。

## 回退

- 新增文件：`packages/agent-core/src/jobs/{effects,effect-log,recorder,recovery}.ts` 及测试、`packages/agent-core/src/tools/semantics.ts` 及测试、`packages/agent-core/src/loop/agentLoop.effects.test.ts`、`apps/desktop/src/main/job-resume.ts` 及测试、`packages/center/web/src/lib/{format,job-resume}.ts` 及测试、`scripts/upgrade-crash-{fixture,matrix,matrix.test}.mjs`、`plans/agent-core-upgrade/artifacts/03/*`。
- 还原改动文件：`packages/agent-core/src/{index.ts,host/agentHost.ts,host/agentHost.test.ts,jobs/store.ts,jobs/store.test.ts,loop/agentLoop.ts,tools/edit.ts,tools/files.ts,tools/registry.ts}`、`apps/desktop/src/main/{index.ts,ipc.ts,tools/file-port.ts,center/session-bridge.ts,center/connector.ts,center/remote-control.ts}`、`apps/desktop/src/renderer/shared/composables/{chatRuntime.ts,chatRuntime.test.ts}`、`apps/desktop/src/renderer/chat/components/SessionTasks.vue`、`packages/shared/src/{ipc/types.ts,center/protocol.ts}`、`packages/center/src/{hub.ts,hub.test.ts,server.ts,server.test.ts}`、`packages/center/web/src/{lib/format.ts,state/commands.ts,components/console/JobCard.vue,components/console/MessageStream.vue}`、`packages/center/verify/{scenarios.mjs,stub-client.mjs}`、`docs/{02,06,07,11,12}-*.md` 即可回到 `535fff8` 语义。
- 未改配置 Schema、未升 `CONFIG_VERSION`；`effects` 端口是可选依赖（未注入时行为与旧版一致）。关闭新能力只需不注入 `effects`；已有待核对任务与效果日志仍需保留（旧版不认识 `needs-reconcile` 会把未知原因丢弃、把 paused 当普通暂停，因此启用过新能力前不应回退到旧版自动恢复）。

## 交接

```text
当前卡号与阶段结论 = T03.1–T03.7 全部通过（核心路径）；阶段 03 待验（仅剩真实 Electron 强停、真实双端联调、待核对独立截图、全量 verify:web / Edge 环境等外部或环境项）
最新用户要求及尚未满足的限制 = 按 plans/agent-core-upgrade「进行下一阶段」推进；真实模型评测、留出封存、合格隔离执行端与 Windows 测试桌面仍待外部条件
已修改文件与关键入口 = packages/agent-core/src/jobs/{effects,effect-log,recorder,recovery}.ts、tools/semantics.ts、loop/agentLoop.ts、host/agentHost.ts、tools/{registry,files,edit}.ts；apps/desktop/src/main/{index,ipc,job-resume,tools/file-port,center/*}.ts；shared JobPendingReason 与 Center protocol；Center hub/server/web/verify；桌面 chatRuntime/SessionTasks 与 Center format；docs/{02,06,07,11,12}；scripts/upgrade-crash-*.mjs；artifacts/03/*
最后通过的断言、环境与证据位置 = 2026-12-27 全量测试 295 文件 4016/4016（最终轮；此前两次偶发 model-gateway 1 条，单独复跑 2/2）；整合相关套件 97 文件 1600/1600；全量冒烟 336/336（D:\Temp\aurora-smoke-03-84635\smoke2.out）；verify 26/26；定向 verify:web 4/4（D:\Temp\aurora-cweb-03-verify\report.json）；crash-matrix 160/160；typecheck 0；build 0
仍然失败的最小用例及实际输出摘要 = 无开发侧失败项；待验为外部 / 环境项：真实 Electron 强停、真实双端联调、待核对独立截图、全量 verify:web / Edge headless
已发生的外部操作、运行 ID、尚存进程或工作树 = 未提交、未发布、未调用真实模型；冒烟与 verify:web 进程已退出；临时目录 D:\Temp\aurora-smoke-03-84635、D:\Temp\aurora-cweb-03-verify、D:\Temp\aurora-capture-03-92868、D:\Temp\aurora-capture-03b-83145 保留供复验；子代理 t036-center / t037-crash 已结束
需要核对后才能重试的操作 = 真实 Electron 强停恢复、真实双端联调、待核对状态截图（种 paused + needs-reconcile 夹具）
下一条可执行命令、预计观测和停止条件 = 继续按 plans/agent-core-upgrade README 推进阶段 04（完成判定）前，先补真实 Electron 强停 / 双端联调或记录为待验；在外部条件具备前不宣称阶段 03 完全通过
```

## 2026-12-27 复核与新交接

从 96da6db 创建 risk/agent-recovery-closure。保留原提交的验收记录，本节替代上次交接。未提交、未发布，未使用真实模型。

| 范围 | 本次实施 | 验收与边界 |
| --- | --- | --- |
| T03.3 | 已装配日志但拿不到写者时阻止变更，保留只读能力。结果未落盘或已启动后抛错，停止后续批次并补齐未执行调用的消息 | 同轮两次变更反例改前失败，改后只执行一次，任务转 needs-reconcile |
| T03.4 | 文件端为绑定快照的文本写入补写后摘要，重启时按会话、调用、快照和当前项目边界核验。内容不符、无快照、原内容相同、超 8 MiB 或不可读时不推断成功 | 匹配、冲突与重复启动单测。自动补记结果不会自动开始下一轮 |
| T03.5 | 新增桌面 chat:reconcileJob。逐项核对、未知时保持暂停，续跑时提供人工结论。原来仅展示提示的缺口已补 | 真 Electron 截图 2/2。两项先标记一项已生效，另一项仍在；再标记未执行，继续入口增加一个 |
| T03.6 | IPC 和远端共用服务补接 effectLogStore，配置了日志但缺少记录时远端拒绝 | job-resume 与 session-bridge 共 37/37。Chrome 全量首轮 119/120，确认卡等待超时；新目录复测 120/120。网页使用真实 Center 与桩客户端 |
| T03.7 | 新增 scripts/upgrade-electron.cjs，使断点矩阵在独立 Electron 主进程内运行 | [160/160 强停报告](electron-crash-matrix.json)。16 个适用断点组合各 10 次，每次恢复两次。复用内核及测试端口，未以完整 Aurora 窗口运行 |

复验命令与范围：

- 仓库根构建工作区后，清除 ELECTRON_RUN_AS_NODE，设置 AURORA_MATRIX_ELECTRON=1，运行 node scripts/upgrade-crash-matrix.mjs --runs=10 --concurrency=4 --out=<独立报告路径>。
- 独立 Electron 工作区基线和最终冒烟均为 336/336。定向截图使用 AURORA_CAPTURE_WINDOWS=chat 和 AURORA_CAPTURE_ONLY=chat-task-sidebar,chat-task-reconcile。
- pnpm build、pnpm typecheck、pnpm verify（26/26）、Node 评测与矩阵脚本测试（158/158）通过。Windows 沙箱内 Electron 启动受 ACL 限制，改在宿主临时目录验证，未修改系统 ACL。
- 原有 Windows 网关夹具清理偶发 ENOTEMPTY，增加有限重试。个人记忆测试等待异步整理完成后核对固定时间，保留次数与时间断言。定向复测 19/19。阶段 01 的 windows-probes.json 仅重排格式，序列化前后数据一致。

最终 pnpm vitest run --maxWorkers=4 --minWorkers=1 通过 295 个文件、4020/4020 项。pnpm format:check、变更文件 ESLint 和 git diff --check 通过。

待验：真实桌面和真实网页同时触发同一条远程任务，Edge 环境，真实模型 L 档。停止后不应重放未决操作。下一步按 03 任务书的双端联调要求准备独立测试连接，04 先做离线判定器与事件顺序测试。未通过依赖前不开放自动执行。

## 2026-12-28 最新交接

T03.6 **通过**。[真实双端联调](desktop-race.json) 仅一次有效请求、一次成功工具调用、一次完成，网页与桌面同终态。Edge 全量 126/126。补 250 步存储重开、撤权反例及授权正例、假秘密日志与任务摘要断言。阶段仍待 T01、T02 和真实 F/M/X。旧记录中双端及 Edge 待验已解除。

[本轮命令、证据范围与下次入口](../../P0-P1-20261228.md)

## 2026-12-29 阶段 03 复验

真实 Electron 强停矩阵 **160/160**，共 16 个有效组合、各跑 10 次。真实桌面、Center 与 Chrome 同时续跑在 3ms 时间差内仅产生一次新请求、一次成功工具调用与一次完成，失败方回 `E_JOB_STATE`。桌面任务与待核对两项截图通过。Edge 在本机没有启动成功，相同场景经 Chrome 核对通过。

本机矩阵证据位于 `node_modules/.cache/aurora-stage34-audit-77bbf927475f438c97c27a053b570357/`，Chrome 与桌面证据分别位于 `node_modules/.cache/aurora-stage34-chrome-e958e300f7384b9881881fedb81fa904/`、`node_modules/.cache/aurora-stage34-ui-955377f1f6314ce9991b8dad58b5f92b/`。正式结论仍为待验，F/M/X 组尚无完整真实对照。

本轮全量桌面冒烟首次 337/338。取消夹具改为在任务进入 `running` 时立即触发并提前监听结束事件，复跑 **338/338**。日志位于 `node_modules/.cache/aurora-stage34-smoke-c4ff616e97fb458e9241d4ebc92d362d/stdout.log`。恢复、完成与评测相关单测 294/294，Node 评测脚本 38/38。

Windows 宿主全量单测 313 个文件、4166 项通过，1 项需外部数据集的性能测试跳过。沙箱首轮中目录连接、本地文件传输及 AppContainer 用例受限，宿主复验通过。配置持久化验收 26/26，类型与格式检查通过。

## 2026-12-30 跨进程专项补测

- M03 反例通过。写入生效后强停，外部修改文件，核对两次重启前后的完整内容。两次均保留外部修改、保持 needs-reconcile，真实续跑请求收到 E_JOB_STATE。仍需验证甲乙改甲丙的完整目标修订、压缩、迟到报告、证据及提醒链路。
- M04 离线专项通过。临时接收端记录送达后强停，前两次重启核对计数，第三次先拒绝未核对的续跑，确认送达后读取已持久化的核对记录再继续。任务最终完成且接收端只有一次。故意重复送达时不允许确认通过。
- M05 离线专项通过。桌面和 Center 真实双端同时续跑，三次均通过落盘判定，见[兼容预检](../10/compatibility.md)。
- 以上分别使用独立强停进程和浏览器，尚未接入两版通用模型运行器，不计入 37 个批次可执行 ID 之外的实际模型成绩。

### M03 需求修订专项追验

首轮只有一次用户消息、目标版本仍为 1，完成门禁正确暂停。排查发现夹具把只读工具语义写为未定义值，修正为 read-only 后，同一任务的两次用户指令均写入历史。

`node --test --test-name-pattern=M03 scripts/upgrade-crash-matrix.test.mjs` 覆盖两个断点。外部编辑反例保留原内容并拒绝恢复。正例在写入甲并持久化结果后强停，经过两次新进程恢复，第三次读取原目标并继续。续跑时真实插话将乙改为丙，写入前检查新指令已在请求中且先捕获快照。结果为首次工具结果仅恢复一条、目标版本 2、甲一次、乙不存在、丙为 gamma，甲丙均有当前版本的验收证据。生产完成记录和外部 M03 判定均通过。

测试使用脚本模型，通知端仅核对夹具文件，尚未覆盖完整桌面提醒、上下文压缩和迟到报告。独立回归脚本 207/207，强停矩阵重新运行 160/160。详见[当前验收表](../10/compatibility.md)。
