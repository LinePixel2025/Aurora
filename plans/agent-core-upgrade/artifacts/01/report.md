# 01 权限与隔离实施记录

阶段**待验（部分通过）**：T01.1、T01.3、T01.4、T01.5 的离线策略 / 复核 / 矩阵 / 迁移通过；T01.2 仅部分支持且未满足生产准入；T01.6 依赖真实隔离执行端与安装态探针，待验。本次提交仅包含阶段 01 产物；未发布、未调用真实模型。

| 卡号 | 结论 | 提交或工作树摘要 | 复现与对照 | 实际命令及有效断言数 | 证据文件 | 未完成项 |
| --- | --- | --- | --- | --- | --- | --- |
| T01.1 | 通过 | 本次提交；新增 `packages/agent-core/src/tools/executionPolicy.ts`、`executionPolicy.test.ts`；接入 `agentLoop.ts` / `terminal.ts` / `registry.ts` / `agentHost.ts` | 表驱动覆盖来源、权限、资源、撤销、确认缺失、策略代次、句柄变化；拒绝路径执行计数 0，允许路径恰好 1 | `pnpm vitest run packages/agent-core/src/tools/executionPolicy.test.ts` 10/10；相关 16 文件 666/666；`pnpm typecheck` 0 | 本报告 + [policy-matrix.md](policy-matrix.md) | 无 |
| T01.2 | 待验（部分支持） | 本次提交；新增 / 修正 `scripts/upgrade-sandbox/WindowsProbe.cs`、`probe.ps1` | 修正探针直接执行夹具，排除嵌套 shell 假阴性；受限令牌三壳 `privilege-missing`，AppContainer 仅 CMD `supported`，PowerShell `unsupported`、Node `timeout`；初始化失败 / 组件缺失各 10 次零启动 | `pwsh -NoProfile -File scripts/upgrade-sandbox/probe.ps1` → `verdict=partial`；输出 10 个 faults + 6 个 observations + 6 行 support | [windows-probes.json](windows-probes.json) | 没有全量合格组合；Win10 / 重解析点 / 网络 / 撤权 / 父进程崩溃 / 构建 / 安装态待验 |
| T01.3 | 通过 | 本次提交；新增 `apps/desktop/src/main/tools/command-execution-policy.ts`；`command-runner.ts` 启动前复核；`main/index.ts` 运行时装配 | 批准后改档位 / 切换项目 / 换句柄 / 撤销均零启动（真实副作用文件不出现）；重新批准后恰好执行一次 | `pnpm vitest run apps/desktop/src/main/tools/command-runner.test.ts` 26/26；`command-execution-policy.test.ts` 3/3；类型检查 0 | 本报告 | 无 |
| T01.4 | 通过 | 本次提交；`main/index.ts` 受限开关 / 白名单 / 执行级守卫；`task.ts` 继承守卫 | 三档 × 五来源 15 格注册与直接调用；未分类插件 / MCP / Office / 子代理反例；受限任务只留只读白名单 | `pnpm vitest run apps/desktop/src/main/tools/upgrade-policy-matrix.test.ts` 16/16；`agentLoop.test.ts` 77/77；相关 16 文件 666/666 | [policy-matrix.md](policy-matrix.md) | 真实 Electron 受限开关未跑（需安装态探针，见 T01.6） |
| T01.5 | 通过 | 本次提交；`packages/shared/src/config/migrations.test.ts` 增补；`settings-port.test.ts` 增补 | v0 空配置、v54 显式三档、缺字段、非法值、二次加载、脱敏回传、AI 只读 | `pnpm vitest run packages/shared/src/config/migrations.test.ts apps/desktop/src/main/tools/settings-port.test.ts` 163/163；`pnpm verify` 26/26 | [migration-report.md](migration-report.md) | 未改默认值，无新迁移条目 |
| T01.6 | 待验 | 本次提交；`AdvancedPage.vue` 安全区说明更新；定向截图已跑 | 设置页显示“命令隔离未通过验证，受限模式保持拒绝”；关闭受限开关只恢复原工具面（单测）；安装态与开发态真实驱动未演练 | 定向截图 `settings-advanced.png`（1 张，report.json ok=true）；`pnpm dev` 退出码 0 | 截图 `<临时目录>/aurora-capture-01-c23938/settings-advanced.png`（未入库） | 真实隔离驱动、安装态探针、受限模式真实禁用 / 回退演练 |

## 验证汇总

- `pnpm build:packages`、`pnpm build`、`pnpm typecheck`：退出 0。
- 相关单测：`packages/agent-core/src/tools/executionPolicy.test.ts`、`apps/desktop/src/main/tools/upgrade-policy-matrix.test.ts`、`command-execution-policy.test.ts`、`command-runner.test.ts`、`index.test.ts`、`packages/agent-core/src/loop/agentLoop.test.ts`、`settings-port.test.ts`、`migrations.test.ts` 等 16 文件 **666/666**（另一次复跑 6 文件 179/179）。
- `pnpm verify`：**26/26**。
- 全量冒烟（真实 Electron，隔离 TEMP/userData，清空 `ELECTRON_RUN_AS_NODE`、`AURORA_SMOKE_ONLY`、`AURORA_SMOKE_PHASE`、`AURORA_SMOKE_WORKSPACE`，设置 `AURORA_SMOKE=1`）：首轮 334/337，失败 3 条均为“检测到游戏，已进入游戏模式”导致记忆整理暂停（阶段 00 已记录的环境问题，非本轮回归）；按阶段 00 方式在隔离工作区预置 `general.gameMode.enabled=false` 后重跑 **337/337，退出码 0**。
- 定向截图：`AURORA_CAPTURE=<新目录>`、`AURORA_CAPTURE_WINDOWS=settings`、`AURORA_CAPTURE_ONLY=settings-advanced`，退出码 0，1 张 PNG、`report.json` `ok: true`；画面确认安全区新文案已渲染。
- 格式 / Lint：改动文件 Prettier 通过；ESLint 修正 3 处后通过。

## T01.2 探针结论（详细）

正式探针（[windows-probes.json](windows-probes.json)）：

- 受限令牌：`cmd` / `powershell` / `node` 均 `privilege-missing`（error 5，非提权进程缺 `SeAssignPrimaryTokenPrivilege`），环境未提供。
- AppContainer：`cmd` `supported`（项目读写、私有临时写入通过；根外读取与哨兵写入被阻止；Job 进程计数 2、清理后 active 0）；`powershell` `unsupported`（exit 1）；`node` `timeout`（4.5s 未完成）。
- 初始化故障（`init`）与组件缺失（`missing`）各 10 次：`started=false`、`processes=0`、`active=0`。
- 结论：**partial**。没有任何组合同时覆盖 PowerShell / CMD / Node / pnpm 与后代，按任务书决策点停在拒绝态；不宣称隔离成功。

## 回退

- 受限开关 `AURORA_RESTRICTED_EXECUTION=1` 是测试装配环境变量，关闭即恢复原工具面；生产默认不设置。
- 删除本轮新增文件（`executionPolicy.ts`、`command-execution-policy.ts`、对应测试、`scripts/upgrade-sandbox/`、`artifacts/01/windows-probes.json`）并还原相关 diff 即可回到基线；不涉及配置迁移或用户数据。
- 探针只在每轮新建临时目录生成固定合成夹具，运行后自动清理；未改宿主 ACL、未联网、未读取个人配置。

## 交接

```text
当前卡号与阶段结论 = T01.1/3/4/5 通过；T01.2 待验（partial）；T01.6 待验；阶段 01 待验
最新用户要求及尚未满足的限制 = 按计划推进下一阶段；真实隔离执行端、Win10、重解析点、网络、撤权、父进程崩溃、安装态与受限模式真实演练尚未完成
已修改文件与关键入口 = 本次提交包含 packages/agent-core/src/tools/executionPolicy.ts；apps/desktop/src/main/tools/command-execution-policy.ts；command-runner.ts；main/tools/index.ts；main/index.ts；agentLoop.ts；AdvancedPage.vue；docs/06/08/11/14；相关测试与 artifacts/01
最后通过的断言、环境与证据位置 = 2026-12-27 13:30 全量冒烟 337/337（隔离工作区、gameMode=false）；相关单测 666/666；verify 26/26；定向截图 1 张 ok；类型检查 0；证据见本报告与 artifacts/01
仍然失败的最小用例及实际输出摘要 = 无开发侧失败项；隔离探针受限令牌 error 5、AppContainer PowerShell exit 1 / Node timeout
已发生的外部操作、运行 ID、尚存进程或工作树 = 已提交（分支 risk/smart-awareness-briefcase）；未发布/未调用模型；冒烟与截图进程已退出；临时目录 <临时根>/aurora-smoke-01b-1c3e97、aurora-capture-01-c23938 保留供复验
需要核对后才能重试的操作 = 真实隔离执行端、Win10 测试机、网络允许 / 拒绝观测、安装态受限开关演练
下一条可执行命令、预计观测和停止条件 = 安装态或独立 Windows 10 测试机上复跑 scripts/upgrade-sandbox/probe.ps1 与受限开关演练；在合格隔离执行端出现前不开放生产受限执行
```

## 2026-12-28 最新交接

T01.2 **失败**。AppContainer 下 CMD、PowerShell、Node 启动和基础边界通过，受限令牌三项错误 5。重解析点、环境、回环和受管进程回收通过。离线 pnpm 在读取卷根元数据时被拒。T01.6 开发态真实注册表、出站工具过滤与回退通过，安装态与真实隔离驱动待验。先执行 `pwsh -NoProfile -File scripts/upgrade-sandbox/audit.ps1`，当前退出 2。[最新探针](windows-recheck.json)

[本轮命令、证据范围与下次入口](../../P0-P1-20261228.md)

## 2026-12-28 隔离构建修复与 T01.6 驱动接入（本轮）

工作树（未提交），基于 `b76db12` 与既有未提交改动。

- **T01.2 通过（Windows 11 x64 AppContainer 组合；受限令牌与 Win10 如实标注环境未提供）**：
  `EPERM:lstat` 根因已定位并解决：Node `realpathSync` 逐级 `lstat` 到卷根 `D:\`，而 AppContainer 令牌不能靠 `BUILTIN\Users` 通过 D 盘根 ACL；此外容器内读不到宿主 `C:\Program Files\nodejs\node.exe`（文件 ACL 只有 `BUILTIN\Users`）。修复在探针中用每轮私有 `subst` 盘根（私有根只授不继承 `ReadAttributes|Traverse`）、复制私有 Node 与完整 pnpm `dist` 并在加载前创建容器 `os.tmpdir()` 目录。`probe.ps1` 三壳 container `supported`、80/80 生命周期通过、`audit.ps1` 退出 **0**，`subst` 零残留。
- **T01.6 通过（内部受限开关维度；配置 Schema 仍为 v55、默认未启用）**：
  新增 `apps/desktop/src/main/sandbox/{broker-source,windows-sandbox}.ts` 与生产驱动测试；`run_command` 在驱动实时探针通过时注册并在私有工作副本执行（不回写宿主项目，写盘 / 外部工具仍排除），驱动失活 / 被强杀时立即摘除且 `commandPolicy` 拒绝、**零宿主回落**；`app:getInfo.commandIsolation` 驱动 `AdvancedPage.vue` 文案与 `data-isolation-state`。
  - 开发态与安装态（`electron-builder --dir` 的 `Aurora.exe`）外部 CDP 探针各 3 场景全绿（`windows-endpoint-dev.json` / `windows-endpoint-installed.json`），含强杀 broker 后 2s 内设置页自动切为拒绝态、`subst` 无泄漏。
  - `pnpm verify` 26/26；全量冒烟 **337/337 passed**（含新增隔离就绪执行 + 失活拒绝断言）；`settings-advanced` 定向截图 1/1 `pass:true`（本机路径 `D:\Temp\aurora-cap-t016-3a7129d9\settings-advanced.png`）；桌面 `typecheck` 通过。
  - 环境跳过：Win10 独立测试机未提供，受限令牌缺 `SeAssignPrimaryTokenPrivilege` 返回错误 5；内部开关默认关闭，未改用户默认权限。

```text
当前卡号与阶段结论 = T01.2 通过（Win11 AppContainer，受限令牌/Win10 环境未提供）；T01.6 内部开关维度通过；阶段 01 仍待 Win10/正式用户开关决策，不提前改默认权限
最新用户要求及尚未满足的限制 = 继续 T02.5 与 T06.2；不得把未封存留出或日常桌面 W 组跑成在线成绩
已修改文件与关键入口 = apps/desktop/src/main/sandbox/*、tools/{index,command-runner,command-execution-policy}.ts、main/index.ts、main/ipc.ts、main/capture.ts、AdvancedPage.vue、shared/src/ipc/types.ts、agent-core/src/tools/executionPolicy.ts、scripts/{upgrade-sandbox/*,verify-sandbox-endpoints.mjs}
最后通过的断言、环境与证据位置 = audit.ps1 退出 0、驱动单测 4/4、开发态/安装态外部探针 3/3+3/3、全量冒烟 337/337、verify 26/26、settings-advanced 截图 1/1；证据在 artifacts/01/
仍然失败的最小用例及实际输出摘要 = 无开发侧必测失败；受限令牌 error 5 与 Win10 缺环境为环境未提供
已发生的外部操作、运行 ID、尚存进程或工作树 = 未提交、未发布、未调用真实模型；本地 electron-builder --dir 产物在 apps/desktop/release/win-unpacked（不入库）
需要核对后才能重试的操作 = 若要把受限模式开放为正式用户配置项，需另行配置迁移与默认权限评审
下一条可执行命令、预计观测和停止条件 = 继续 T06.2（持久进程接隔离执行端与独立就绪探针）与 T02.5（冻结基线/候选适配 + 批量评测链）
```
## 2026-12-30 Windows 10 / 11 隔离原型复核

在本地 Ubuntu 的 KVM 中安装 Windows 10 Enterprise Evaluation 22H2 x64。镜像大小 5550497792 字节，SHA-256 为 ef7312733a9f5d7d51cfa04ac497671995674ca5e1058d5164d6028f0938d668。来宾显示评估许可有效 90 天，断开网络后进行隔离测试。网络正负对照仅在来宾回环接口进行。无宿主数据目录接入测试项目。只读 OEM 目录装载 [安装脚本](win10-install.bat.fixture)、[串口输出脚本](win10-run.ps1.fixture)、探针及测试工具链。

安装脚本初次运行受来宾默认 PowerShell 脚本策略阻止。复测仅对测试进程指定 RemoteSigned，未改系统策略。通过 COM2 把 JSON 单向写到宿主日志，保留测试数值，去除构建文本和不适用的静态 pending 提示。

- Windows 10 19045 [初次报告](windows10-1.json)。三种 restricted 组合返回 privilege-missing。AppContainer 的 CMD 和 PowerShell 通过。直接运行常规安装目录中的 Node 未完成，网络结果缺失，80 次服务均未就绪，审计退出 3。私有工具链离线构建通过。
- 对照调整。Node 的 AppContainer 探针复用构建路径的私有工具链副本，只向本次容器授予副本的读取与执行权限。保留 restricted 路径和拒绝行为。Windows 11 首次回收遇到链接删除被暂拒，清理重试扩展到 UnauthorizedAccessException，最多 10 次，超限仍报错。不修改系统目录 ACL。
- Windows 11 26300 上 [PowerShell 7.6.11](windows11-7.6.11.json) 与 [PowerShell 7.7.0](windows11-7.7.0.json) 均通过 AppContainer 三组、离线构建、网络拒绝及进程回收。每版 80/80，最终复验两组最长均为 31 毫秒。restricted 三组缺特权。阶段正式支持范围仍须单列桌面应用安装态与隔离 PTY。

- Windows 10 [第二轮](windows10-2.json)仅更改 Node 副本仍为 0/80。放弃标准流的子进程未就绪，管道对照也未就绪。随后在启动属性中仅传递本次临时项目的两个输出文件句柄，固定 CMD 后代继承测试进程的标准流。未加入宿主交互输入。这个变化只应用于探针，不据此承诺任意子进程在所有 Windows 版本上可用。
- Windows 10 [第三轮](windows10-3.json)在 PowerShell 7.6.11 下通过。AppContainer 三种入口的项目读写、临时文件、离线构建、哨兵保护、重解析点及假密钥未泄露均已核对。回环允许组能连接，拒绝组超时且监听端未收到连接。两类初始化失败 20/20 未启动进程。撤权、父进程退出、取消、正常退出各 20 次，80/80，最长回收 61 毫秒。三种 restricted 均明确缺特权，没有回退。
- 复算命令为 `node scripts/upgrade-sandbox/check-win10.mjs plans/agent-core-upgrade/artifacts/01/windows10-3.json`。另用 `node --test scripts/upgrade-win10.test.mjs` 验证前两份失败记录与四类破坏数据不能通过。测试后已正常关机，快照 win10-audited 保存在 Ubuntu 的 storage10 中。Windows 11 安装介质备份在本机 node_modules/.cache/aurora-lab-win11.iso，两端 SHA-256 一致，原始系统盘仍在 Ubuntu。
