# Computer Use 驱动替换评估（Cua Driver）— 计划总览

> 本目录是「评估用 TryCUA 的 Cua Driver 替换 Aurora Computer Use 底层驱动」这一议题的**执行计划**。
> 后续 Agent 续作时：**先完整读本文件**，再按「当前阶段」打开对应步骤文件；步骤文件里的「提示词」是自包含任务书，可直接作为你的工作指令。
> 本目录只放计划与产出物，**不放实现代码**。

## 0. 新对话开工指引（先读这一节）

**当前阶段：阶段 5（Cua 延迟与 Chromium 后台覆盖优化）已完成并定稿（2026-12-18；改动按用户确认提交到 `risk/cu-cua-sdk`、仅本议题文件、未 push）。用户 2026-12-17 确认继续优化 Cua、只改口径数值不变、两者并行；2026-12-18 确认三项决策：整体 p95 改「多轮取中位」、阶段 5 改动提交本议题文件、Chromium 后台 type/hotkey/scroll 接受「不支持后台、仅记录」。首轮（2026-12-17）：WinForms click p95 244.7→5.1 ms、WinForms scroll 后台 20/20（回退 40%→20%）；Chromium UIA scroll 隔次 no-op 不可靠 → 保留坐标路径；Electron 后台尝试 40/40=100%，三轮整体 p95 中位 58.98 vs PowerShell 45.85 ms（比值中位 1.29× ≤ 1.5× 达标）。第二轮（2026-12-18）：复核 Chromium x,y「element px action」形式后台 type/hotkey/press 仍被拒（0.76.2 无合规后台路径）、Electron 坐标 click 与 token click 同速（~54 ms，token 收益只在 WinForms）；修复首轮遗留——内部 `element_token` 失效（`view_stale`）改为清过期元素表并回退原坐标路径重试（不再把 `E_CU_VIEW_STALE` 抛给未传 path 的模型）；typecheck ✅、相关 vitest 144/144 ✅、format ✅、定向冒烟 3.9 252/252 ✅。详见 `plans/artifacts/05-optimization-notes.md` §6；默认后端仍 `powershell`。**

1. **工作目录：`D:\AICOP\Projects\Aurora`（本目录）**。2026-12-15 用户明确要求在本目录开工；
   早期建的隔离工作树 `D:\AICOP\Projects\Aurora-cu` **不再使用**（去留由用户决定，不要自行删除）。
2. **本目录 git 现状（务必先看）**：阶段 2/3 工作分支为 **`risk/cu-cua-sdk`**（用户 2026-12-15 确认，同日 23:29 已切到该分支），HEAD `a6bf3bf`；有 **14 个他人未提交改动**
   （`docs/09-packaging-release.md`、`packages/center/deploy/docker-compose.yml`、`packages/center/package.json`、`plugin-dev-kit/**` 8 个、`scripts/release.mjs`）；本次提交只含阶段 2 改的 `docs/*` + `plans/README.md` + `plans/artifacts/02-design.md`，其余既有 `plans/` 文件（阶段 0/1 产出）仍保持未跟踪（见 §9 第 4 条）。
   硬约定：**禁止** stash / checkout / switch / reset / clean / restore；提交只 `git add` 自己改的文件（绝不 `git add -A` / `commit -a`）；
   改文件前先 `git status --porcelain <路径>` 确认未被他人改动（**`docs/09` 已被他人修改**，要改先协调）；用户已定：阶段 2 完成后提交本议题改的文件，**不 push**；是否合并 / 打 tag / 发布仍由用户决定。
3. **先读**：本文件 → `plans/artifacts/00-baseline.md`（已跑出的基线与踩坑）→ `plans/artifacts/01-spike-report.md`（阶段 1）→ **`plans/artifacts/02-design.md`（阶段 2 定稿设计，阶段 3 必须严格照做）**。
4. **阶段 4 已完成**：结论与实测见 `plans/artifacts/04-decision.md`；是否采用 §6 阈值 / 是否执行 No-Go 回滚 / 是否合并分支待用户决定。阶段 3 任务书仍是 `plans/03-implementation.md`（已完成）。
5. **环境已就绪**：依赖、Electron 44.11.3、OfficeCLI 资源、三个包 `dist` 与 `apps/desktop/out` 都在位；基线全绿。
6. **命令口径**：pnpm 命令一律加 `--config.verify-deps-before-run=false`；
   跑 Electron（冒烟 / 截图）用 `pnpm --filter @aurora/desktop exec electron-vite dev --watch`，**不要用 `pnpm dev`**（前置 fetch-officecli 会网络超时）。
7. **产出物**：写本目录 `plans/artifacts/`（唯一权威副本；`Aurora-cu\plans` 已同步但不再维护）。
8. **开工前需要用户答复的问题**见第 9 节。

## 1. 议题与已定结论

- 议题来源：2026-12-15 评估「TryCUA（trycua/cua）能否替换整个 Computer Use 系统」。
- 结论：**整体替换不建议**；**只替换动作执行引擎**（`input-host.ts` + `win-host-script.ts`，可能含 `screenshots.ts`）**值得限时验证**。
- 必须保留（Aurora 的核心价值，不在替换范围内）：
  - 8 个工具契约与 `next` 必填计划标签（`packages/agent-core/src/tools/computer-use.ts`）；
  - `ComputerUsePort` 端口形态、三层门控（注册 / 请求 / 执行）；
  - `policy.ts` 安全策略（受保护目标、allowed/denied 应用、仅 `.exe`/`.com` 启动）；
  - `service.ts` 授权生命周期（内存态、按会话唯一、`computer_start`/`computer_stop`、闲置 / 锁屏 / 切模型撤销）；
  - 自研浮层（每屏透明窗：虚拟光标 + 顶部流光带 + 状态胶囊）与两行内容规范；
  - 坐标协议（以最近截图图片像素为准）与 `E_CU_NO_VIEW` / `E_CU_VIEW_STALE` / `E_CU_TARGET_MOVED` 失效语义；
  - 提示词里的操作循环（截图 → 定位 → 同轮批量 2–4 步 → 截图验收）。
- 引入候选：`@trycua/cua-driver`（MIT 核心，Rust 原生运行时，Windows 标注 Supported），作为**可选后端**；现有 PowerShell 宿主保留为**默认 + 降级路径**。

## 2. 阶段与文件索引

| 文件 | 阶段 | 目的 | 状态 | 是否改仓库代码 |
| --- | --- | --- | --- | --- |
| `00-baseline-and-git.md` | 0 | 基线与 Git 约定（本目录） | ✅ 已完成（2026-12-15） | 否 |
| `01-spike-cua-driver.md` | 1 | 仓库外独立验证 Cua Driver 真实能力 | ✅ 已完成（2026-12-15，见 `artifacts/01-spike-report.md`） | 否（临时目录 / 独立脚本） |
| `02-design-and-docs.md` | 2 | 文档先行 + 适配层设计定稿 | ✅ 已完成（2026-12-16，见 `artifacts/02-design.md`） | 仅 `docs/**`（08 已按 v49 Schema 文档先行） |
| `03-implementation.md` | 3 | 抽出后端接口并实现 Cua 后端 | ✅ 已完成（2026-12-16，见 `artifacts/03-implementation-notes.md`） | 是（`apps/desktop/src/main/computer-use/**`、装配、打包配置） |
| `04-verification-and-decision.md` | 4 | 量化验收、Go / No-Go 决策、回滚 | ✅ 已完成（2026-12-17，见 `artifacts/04-decision.md`；原口径 No-Go；用户 2026-12-17 调整口径后三项性能达标，继续优化） | 否（仅报告与文档） |
| `05-optimization.md` | 5 | Cua 延迟与 Chromium 后台覆盖优化（用户确认口径） | 🚧 进行中（2026-12-17） | 是（`computer-use/**`） |

产出物统一放 `plans/artifacts/`（报告、对比表、原始日志摘录），文件名带阶段号。

## 3. 当前状态快照（2026-12-15 实测）

**Git / 工作区**

- 工作目录 `D:\AICOP\Projects\Aurora`；阶段 2/3 分支 `risk/cu-cua-sdk`（用户确认）；HEAD `a6bf3bfa06261434a865755ed94d515486910dc7`。
- 14 个**不属于本议题**的未提交改动（清单见第 0 节）。**本议题未触碰它们。**
- 阶段 2 提交只含阶段 2 改的 `docs/*` + `plans/README.md` + `plans/artifacts/02-design.md`（2026-12-16，分支 `risk/cu-cua-sdk`，未 push）；其余 `plans/` 文件（阶段 0/1 产出）仍保持未跟踪。
- 已建但不再使用：工作树 `D:\AICOP\Projects\Aurora-cu` + 分支 `risk/computer-use-cua-driver`（同基线 commit）。
- 最近 tag：`v0.9.1`（桌面发布线）；Center 独立版本线 0.9.0。
- 阶段 2 产出（2026-12-16）：`plans/artifacts/02-design.md`；docs/06 §28.1 + 配置表、docs/02 §2.1/§3.1、docs/08 §1/§2（v49 schema 文档先行）、docs/07 §7。**未改实现代码；`docs/09` 未触碰。**
- 阶段 3 产出（2026-12-16）：`plans/artifacts/03-implementation-notes.md`；5 个提交（`11bb47c` 抽接口、`183b98f` CuaBackend、`92199cb` v49 配置 + 装配 + 设置页、`4c7b20a` 打包/许可、`2dff9d6` 实测修正），全部在 `risk/cu-cua-sdk`、只含本议题文件、未 push。新增依赖 `@trycua/cua-driver@0.76.2`（精确）；`CONFIG_VERSION = 49`、迁移 49 条；`docs/09` 只追加我方段落提交（他人 +7 行仍未暂存）。**验证：typecheck ✅、全量单测 252 文件/3613 用例 ✅、format ✅、verify 26/26 ✅、定向冒烟 252/252 ✅、全量冒烟 314/314 ✅、定向截图 settings-computer-use ✅、electron-builder --dir 打包 + asar.unpacked 原生加载探针 ✅。** 未决项变化：#13 已解决；V10 提权 / V11 多屏 / V13 完整打包主 UI 流程 / V14 旧版回读未做，R13/R16 仍在，新增限制见 notes §4。

- 阶段 4 产出（2026-12-17）：`plans/artifacts/04-decision.md`（门槛对照表 / 回归 / 结论 / 后续 / 回滚方式）+ `04-metrics.json`；docs/06 §28.1 追加阶段 4 结论、docs/04 追加评估记录。**按建议阈值 No-Go（不设默认）**：后台完成占比 60%（WinForms）/ 40%（Electron）< 90%、回退前台 40% / 60% > 20%、单动作 p95 4/5 超 1.5×（仅 click 1.27× 达标）；安装包增量 +7.08 MiB、标准用户可用、200/200 稳定、回归全绿（定向冒烟 252/252、全量 314/314、截图唯一失败为已知 `chat-model-picker`）；杀软误报未验证（Defender 关闭，MpCmdRun exit 2）。默认仍 `powershell`；阶段 3 实现与 `@trycua/cua-driver@0.76.2` **暂未回滚**、未提交 / 未合并 / 未 push；待用户确认阈值、回滚、合并。

**环境**

- Node `v24.15.0`、pnpm `11.15.1`、Windows（PowerShell 7.6）。
- 依赖已装；Electron 44.11.3 ✅；OfficeCLI 资源 ✅；三个包 `dist` 与 `apps/desktop/out` 已构建 ✅。

**基线结果（本目录实测，详见 `plans/artifacts/00-baseline.md`）**

| 检查 | 结果 |
| --- | --- |
| `pnpm typecheck` | ✅ 5 个工作区项目 |
| `pnpm test` | ✅ 248 文件 / 3541 用例全绿（无跳过） |
| `pnpm format:check` | ✅ |
| `pnpm build` | ✅ |
| 冒烟（`AURORA_SMOKE=1`） | ✅ `SUMMARY 251/251 passed`，含 5 条 Computer Use 断言；日志确认宿主就绪 `{"powershell":"7.6.11","uia":true}`；`AURORA_SMOKE_ONLY='3.9'` 本轮未收敛到单节 |
| 截图 | ⬜ 未跑（可选；阶段 3 动浮层前补基线） |

**Computer Use 现状规模**

- `apps/desktop/src/main/computer-use/`：11 个非测试 TS 文件约 4,000 行，其中 `port.ts` 1,211、`win-host-script.ts` 838、`service.ts` 605、`input-host.ts` 336、`coordinates.ts` 305、`screenshots.ts` 241、`policy.ts` 199、`launch.ts` 160、`run-profile.ts` 136、`foreground.ts` 24、`session-policy.ts` 22。
- 单测：`policy` / `run-profile` / `session-policy` / `service` / `foreground` / `coordinates` / `launch` 各自 `.test.ts`，另有 `packages/agent-core/src/tools/computer-use.test.ts`（229 行）。
- 冒烟：`apps/desktop/src/main/smoke.ts` 第 **3.9** 节（默认关闭、未开启时 start 被拒、开启 + 视觉后可建立授权且不显示浮层、stop 幂等）。
- 截图：`capture.ts` 的 `computer-use-overlay`、`computer-use-hud` 两个窗口（**必须显式列进 `AURORA_CAPTURE_WINDOWS`**），另有 `settings-computer-use` 单列场景。
- 配置：`ComputerUseSchema`（`packages/shared/src/config/schema.ts`）字段为 `enabled` / `showVirtualCursor` / `glow` / `showHud` / `moveDurationMs` / `typingDelayMs` / `screenshotMaxWidth` / `maxActions` / `idleStopMinutes` / `allowedApps` / `deniedApps`；整组在 `SETTINGS_READONLY_PREFIXES`。**阶段 2 文档先行为 v49 加了 `backend`（默认 `'powershell'`，见 `artifacts/02-design.md`）；阶段 2 结束时代码仍为 `CONFIG_VERSION = 48`，阶段 3 实现 schema + `v48 → v49` 迁移。**
- 打包：`apps/desktop/electron-builder.yml` 已有 `asar: true` 与 `asarUnpack: node_modules/@lydell/node-pty/**`（原生模块先例），`win.signExecutable: false`、NSIS x64。

**TryCUA 关键事实（2026-12-15 查证，续作时请复核版本）**

- 仓库 `trycua/cua`，核心 MIT；Cua Driver 已用 Rust 重写，跨 macOS / Windows / Linux。
- npm：`@trycua/cua-driver@0.76.2`，ESM，`optionalDependencies` 含 `@trycua/cua-driver-win32-x64-msvc` 与 `@trycua/cua-driver-win32-arm64-msvc`（预编译原生二进制）；依赖 `@ubjs/core` / `@ubjs/node`（固定 `0.31.0-3`）。
- 入口（**2026-12-16 阶段 2 复核修正**）：真正同进程 runtime 是 `CuaDriver.create({ embedded: true })`（`metadata.embedded=true`，无 daemon / 无子进程，阶段 1 实测 8 ms）；`./embedded` 导出的 `EmbeddedCuaDriverHost` 是 **daemon host**（走 socket，需要外部的 `cua-driver` 二进制，npm 包不包含）——不采用；`./electron` **只导出 macOS 权限函数**，Windows 接入不依赖它；另有 `cua-driver mcp`（stdio MCP）与 `cua-driver call` CLI。
- 权限模式 `standard`（默认无提示）/ `bounded`（静态 manifest）/ `unrestricted`，**进程启动时固定**，改需重启；Driver **不渲染自己的授权 UI**，由宿主提供 `DriverAuthorizationHost`（0.76.2 里用于附加已有登录 Chromium profile 的限制授权回调；本议题不暴露、不实现，不用其策略文件当防线）。
- 平台支持（官方 platform-support 页）：Windows = Supported（Win32 / UIA / 原生输入 / 窗口消息，覆盖 Electron、Tauri、WPF、WinUI 3、WebView2）；**部分后台 Chromium 手势与高完整性（提权）目标会拒绝或未验证**。
- 许可证（**2026-12-16 复核 + 用户已确认接受**）：`@trycua/cua-driver` 本体 MIT；`@ubjs/core` / `@ubjs/node` / `@ubjs/node-win32-x64-msvc` 与 win32 原生包（含 copy-mode N-API runtime）为 **MPL-2.0**，原生包 license 字段为 `MIT AND MPL-2.0`。保留许可证 / 源码声明，不改 MPL 文件；**禁止** AGPL-3.0 的 `cua-perception`（OmniParser / `capture_id` 协议）；Cua Spaces / 云沙箱 / CUA-S1 / Lume 与本议题无关。
- 工具缺口（0.76.2 `listToolsJson()` 61 个工具实测）：有 `click/drag/scroll/type_text/hotkey/press_key`（`callTool` 参数带 `delivery_mode` / `modifier`）、`bring_to_front`、`set_window_frame`、`launch_app`、`get_window_state`（elements + `element_token`）；**缺** `hit_test`、真实指针 `mouse_move`（`move_cursor` 只是 Agent overlay）、`window minimize/maximize/restore`、WM_CLOSE 语义的关闭；`list_windows` 字段缺 `className` / `foreground` / `maximized`。缺口由 Aurora Win32 守卫探针承担（静态分工，见 `artifacts/02-design.md` §2.2/§4）。
- 上游迭代很快（0.76.x），接口与文档仍在变化，**所有结论以本机实测为准**（固定 `0.76.2`）。

## 4. 续作流程

1. 读本文件 → 确认「当前阶段」（第 2 节状态列 + 第 8 节进度日志）与「未决问题」（第 9 节）。
2. 打开该阶段文件，复制其中「提示词」整段作为任务书；提示词自包含，不依赖历史对话。
3. 严格按该文件的「产出物 / 验收 / 回滚」执行；**每步结束必须回写本文件**：追加进度日志、更新未决问题、登记新风险。
4. 若实测证据与本文件或步骤文件冲突：**以证据为准**，改本文件并写明「原计划 X → 实测 Y → 改为 Z」，不要静默偏离。
5. 任何需要安装系统软件、执行远程安装脚本、提交、推送、打 tag、发布的动作，**先向用户确认**。
6. 产出物写本目录 `plans/artifacts/`；改动前先确认目标文件没有被他人修改。

## 5. 全局硬约束（每个阶段都适用）

- 遵守 `AGENTS.md` 全部硬规则，尤其：
  - `agent-core` 与 `modes` 不得依赖 Electron / DOM；
  - preload 必须自包含（改 IPC 契约要同时改 `packages/shared/src/ipc/channels.ts` 与 `apps/desktop/src/preload/channels.ts`）；
  - 主进程必须内联工作区包（不要把 `@aurora/*` 加回 `externalizeDepsPlugin`）；
  - 渲染层只允许类型导入，运行时值走 `@aurora/shared/browser`；
  - 重任务走子进程（`utilityProcess.fork`），不阻塞主进程事件循环；
  - 文档先行：改 Schema / IPC 契约 / 窗口交互前先改 `docs/`。
- **权限边界不外移**：`computerUse` 整组仍在 `SETTINGS_READONLY_PREFIXES`；Aurora 的 `policy.ts` / `service.ts` / `ensureCallAllowed` 必须**先于**调用 driver 执行；不得把授权交给 Cua 的 `standard` / `unrestricted` 模式，也不得依赖其策略文件作为唯一防线。
- **契约不动**：不改 8 个工具名 / 参数 / `next` 语义；不改模型可见的坐标协议与失效错误码，除非阶段 2 明确决定并同步 `docs/06 §28` + 提示词 + 冒烟夹具 + 截图断言。
- **许可证**：Cua Driver 本体 MIT；其必需传递依赖 `@ubjs/*` 与 win32 原生包为 MPL-2.0 —— **用户 2026-12-16 已确认接受**（保留许可 / 源码声明，不改 MPL 文件）；禁止 `cua-perception`（AGPL-3.0）；不引入 Cua Spaces / 云沙箱 / CUA-S1 / Lume。
- **安全**：不操作受保护目标（Aurora 自身、终端、任务管理器、UAC、锁屏）；不把凭据写进文件或日志；日志统一脱敏。
- **Git（本目录有他人未提交改动）**：禁止 stash / checkout / switch / reset / clean / restore；只 `git add` 自己改的文件；不动 `main`；提交信息用 Conventional Commits + 中文描述；**未获用户明确要求不提交、不推送、不打 tag、不发布**（阶段 2 已获用户授权提交本议题文件，不 push）。
- **本机安全策略**：递归复制到工作区外、`Remove-Item` 等删除命令会被拦；**不要绕过**，改用正规安装命令或请用户执行。
- **验收档位**按 `AGENTS.md` 表格裁量：主进程 / preload / IPC / 内核 / 跨窗口联动 → 定向冒烟 + 相关单测 + `pnpm typecheck`；命中「全量冒烟触发面」→ 全量冒烟；发布才全量单测 + 全量冒烟 + 全量截图。

## 6. 决策门（阶段 4 判定，建议阈值，可由用户调整）

| 指标 | 建议门槛 | 说明 |
| --- | --- | --- |
| 后台动作成功率（受支持应用） | ≥ 90% | 后台 = 不移动真实指针、不抢前台焦点 |
| 需回退前台的比例 | ≤ 20% | 回退必须显式提示并走 Aurora 现有确认链路 |
| 单动作 p95 延迟 | ≤ 现有 PowerShell 宿主的 1.5 倍 | 同机同应用对比 |
| 安装包增量 | ≤ 30 MB | 含原生二进制与解包配置 |
| 权限 / 杀软 | 无需管理员、无杀软误报 | 含 Windows Defender 扫描结果 |
| 稳定性 | 连续 200 次动作无宿主崩溃、无 pending 泄漏 | 崩溃必须失败关闭并可回落 |
| 回归 | 定向冒烟 3.9 + CU 截图场景全绿；全量冒烟不低于当轮基线 | 以当轮 `SUMMARY` 为准 |

任一硬指标不达标 → 默认 **No-Go**（保留报告，不切默认后端）。

> **2026-12-17 用户确认：本表数值不变（90% / 20% / 1.5×），统计口径按 `plans/05-optimization.md` §0 修订**（后台成功率 = 后台尝试内部成功率；回退比例只统计受支持应用 × 受支持动作，不支持后台的组合只记录；延迟 = 100 次动作整体聚合 p95 ≤ PowerShell 1.5×，分动作仅观察）。阶段 4 原数据按新口径三项性能达标（100% / 0% / 1.29×），杀软误报待复测。**2026-12-18 用户确认：整体聚合 p95 口径改为「多轮取中位」**（同脚本连跑多轮整体聚合 p95，取 Cua / PowerShell 比值中位数判定，数值阈值 1.5× 不变；三轮中位 1.29× 达标）；**Chromium 后台 typeText / hotkey / press_key / scroll 在 0.76.2 内无合规后台路径，接受「不支持后台、仅记录」**（显式前台回退，不计入硬门槛）。

## 7. 风险登记

| 编号 | 风险 | 状态 / 缓解 |
| --- | --- | --- |
| R1 | 本目录有 14 个他人未提交改动，且 `docs/09` 已被他人修改 | ⚠️ 阶段 2/3 分支 `risk/cu-cua-sdk`（用户确认）；禁止 stash/checkout/reset/clean；提交只 add 本议题文件；改文件前查 `git status`；要改 `docs/09` 先与用户协调；不 push |
| R2 | 引入 Rust 原生二进制带来打包、签名、更新通道负担 | 用户选路径 A（SDK 进程内）；仍需 `asarUnpack` 原生 DLL/`.node` + 许可资源；阶段 3 改打包配置 / docs/09 前先与用户协调（`docs/09` 有他人 +7 行未提交） |
| R3 | Electron 主进程（CJS）+ ESM 包 + native 加载的组合问题 | 阶段 2 用户选路径 A（npm SDK 进程内）；**阶段 3 第一道门 V1**：Electron 主进程动态 `import('@trycua/cua-driver')` + `create({embedded:true})` + 打包后 asarUnpack 加载。失败即停下回报，不擅自改子进程 B |
| R4 | 上游 0.76.x 快速迭代，行为与接口会变 | 锁定版本；结论以本机实测为准；不把 Aurora 验收基线绑定到上游行为 |
| R5 | 后台投递在部分 Chromium 手势 / 提权目标上拒绝或未验证 | 显式回退前台 + 可读错误；拒绝场景纳入策略与提示词 |
| R6 | Cua 自带 overlay 与 Aurora 浮层规范冲突 | 显式禁用 Cua overlay，继续用 Aurora 每屏透明窗 + 状态胶囊 |
| R7 | 权限模型不匹配（进程级固定 vs 会话级动态） | Aurora 仍是唯一授权来源；Cua 侧不做授权 UI、不依赖其模式 |
| R8 | 时间盒超期 | 阶段 1 限时 1–2 天、阶段 2 限时 2 天、阶段 3 限时 3–5 天；超期即按当前证据做 Go / No-Go |
| R9 | 本机环境坑：无 TTY 的 pnpm、`pnpm dev` 的 fetch 前置会超时、安全策略拦删除/跨区复制 | 已在 `plans/artifacts/00-baseline.md` 记录替代命令；一律按记录执行，不要绕过策略 |
| R10 | 早期隔离工作树 `Aurora-cu` 与分支 `risk/computer-use-cua-driver` 仍在，可能造成混淆或分支占用 | 计划已声明不再使用；去留由用户决定；本目录不能 checkout 被工作树占用的分支 |
| R11 | Cua 的 Chromium 窗口截图在**被遮挡**时返回纯灰黑图（窗口中前置前台时正常） | 阶段 1 实测；**阶段 2 定**：模型可见截图仍只由 Aurora `screenshots.ts`（Electron `desktopCapturer`）产生；Cua 窗口截图不参与坐标协议，`get_window_state` 仅后端内部满足快照前置（图像丢弃） |
| R12 | 前台回退会**真实移动指针（随后移回）并短暂切换前台**（Notepad 首次 1564 ms，之后 50–150 ms 量级） | 阶段 1 实测；**阶段 2 定**：Cua 默认 background，仅对未发送输入的结构化 `background_unavailable` 做一次显式 foreground 重试；工具结果 + HUD notice 写明；不自动切后端；阶段 3 V5 验证 |
| R13 | Aurora **现有** PS 宿主 `window_activate` 在 Win11 记事本 / 新 Edge 窗口上出现**窗口被隐藏**（`IsWindowVisible=False`，句柄仍在；`ShowWindow(SW_SHOW)` 可恢复；≥2 次复现，根因未定位） | 阶段 1 对照实验发现；阶段 3 写适配层时避开该路径或先修；详见 `artifacts/01-spike-report.md` §4 |
| R14 | Chromium / Electron 的后台 `type_text` / `hotkey` / `press_key` / `scroll` 一律 `background_unavailable`（后台覆盖率取决于应用） | 保留 PS 宿主与前台回退为**必需**；阶段 4 实测：Electron 上 typeText / hotkey / scroll 全部回退前台（回退率 60%），WinForms 上 hotkey / scroll 回退（回退率 40%）；第 6 节「后台成功率 ≥90% / 回退 ≤20%」未达 → No-Go |
| R15 | Cua 必需传递依赖为 MPL-2.0（`@ubjs/*`、win32 原生包）；与初稿「只用 MIT 核心」字面冲突 | 阶段 2 复核发现，用户 2026-12-16 已确认接受；保留 MIT / MPL-2.0 / runtime NOTICE 与源码链接，不改 MPL 文件；AGPL 的 cua-perception 仍禁止 |
| R16 | 同进程 native 崩溃 / panic 可能终止整个 Electron 主进程（无法做会话级恢复） | 用户选路径 A 的已知代价；内存授权态重启不恢复（仍失败关闭）；阶段 3 V9 记录可复现性，阶段 4 稳定性门槛评估 |
| R17 | Cua 0.76.2 缺 `hit_test` / 真实指针 move / 窗口 minimize-maximize-restore / WM_CLOSE close；`list_windows` 缺 `className` / `foreground` | 阶段 2 定：这些 op 由 Aurora Win32 守卫探针（复用现有 PowerShell 宿主）承担，**静态 op 分工**，不是 Cua 失败后的自动降级；Cua 运行时拒绝绝不偷偷换给 PowerShell 执行 |
| R18 | 阶段 3 要改 `docs/09` + `electron-builder.yml`（发布流程高风险），而 `docs/09` 已有他人 +7 行未提交 | 阶段 2 未改 `docs/09`（打包草案只在 `artifacts/02-design.md` §7）；阶段 3 动手前先与用户协调如何在现状上追加，只 add 本议题文件 |
| R19 | Cua 后端的性能 / 覆盖率未达门槛（阶段 4：单动作 p95 4/5 超 PowerShell 1.5×；回退前台 40–60%；WinForms 后台 click p50 229 ms） | 阶段 4 判定 No-Go、不设默认；是否回滚阶段 3 实现与依赖待用户决定（见 `artifacts/04-decision.md`） |
| R20 | 阶段 4 结论 / 回滚需用户决策，且工作区有他人未提交改动、`docs/09` 与他人修改交错 | 未执行回滚 / 提交 / 合并；回滚草案见 `04-decision.md` §6；`docs/09` 不动，冲突以他人原文为准 |

## 8. 进度日志（只追加）

- **2026-12-15**：完成可行性评估与计划初稿；本目录基线 typecheck ✅ / 3541 单测 ✅ / format ✅；未建分支、未提交。
- **2026-12-15（阶段 0，隔离方案）**：建工作树 `Aurora-cu` + 分支 `risk/computer-use-cua-driver`；该工作树基线全绿（单测 247 通过 / 1 跳过，因缺 OfficeCLI）、冒烟 `251/251`。
- **2026-12-15（阶段 0 完成，工作位置改为本目录）**：用户要求在本目录开工。本目录基线：typecheck ✅、test ✅ 248/3541、format:check ✅、build ✅、冒烟 `SUMMARY 251/251 passed`（含 5 条 Computer Use 断言，宿主就绪 `pwsh 7.6.11 / uia:true`）。产出：`plans/artifacts/00-baseline.md`。**未改任何实现代码；他人 14 个改动未触碰；未提交。**
- **2026-12-15（阶段 1 完成）**：产出 `plans/artifacts/01-spike-report.md` + `01-spike-results.jsonl`。路径 A：npm `@trycua/cua-driver@0.76.2` 进程内加载 8 ms、61 工具、`@trycua/*` 28.9 MB；路径 B（用户批准）：独立 `cua-driver 0.73.7`（`-NoAutoStart`，SHA256+Authenticode 通过，遥测已关，安装器遗留的 `serve` daemon 已 stop）。实测：WinUI3（记事本）后台 UIA 点击/PostMessage 输入（含 Unicode）/坐标点击/按键成功；计算器 UIA 元素点击 7×8=56（9–17 ms）；VS Code 后台元素点击菜单/弹窗成功、后台 text/hotkey 被 `background_unavailable` 拒绝、前台 SendInput 输入成功；Edge（Chromium）后台坐标点击成功、后台 text/hotkey/press/scroll 被拒 → 前台回退点击/输入/拖拽/滚轮全成功（指针移动后复原）。发现：Chromium 窗口被遮挡时窗口截图纯灰黑；PS 宿主对照时 `window_activate` 在记事本/新 Edge 窗口上出现窗口被隐藏（≥2 次复现，根因未定位）；用户随后关闭了记事本窗口；测试进程已清理、前台已还给 MiniMax Code。未验证：高完整性目标、多显示器、崩溃/超时、权限模式差异、Defender 扫描。未改仓库任何代码；未提交。
- **2026-12-16（阶段 2 完成）**：用户决定：① 路线 **路径 A：npm SDK 进程内**（`@trycua/cua-driver@0.76.2`）；② **新增 `computerUse.backend` 配置项**（默认 `'powershell'`，走迁移链 → CONFIG_VERSION 48→49，阶段 3 实现）；③ **接受 MPL-2.0 传递依赖**（复核包元数据发现 `@ubjs/*`、win32 原生包为 MPL-2.0，非 AGPL）；④ 覆盖面 **尽力全量 Cua 化**（缺工具 / 缺策略元数据的 op 由 Aurora Win32 守卫探针承担，静态 gap，非运行时降级）；⑤ 工作分支 **`risk/cu-cua-sdk`**，阶段 2 完成后提交本议题改的文件、不 push。产出：`plans/artifacts/02-design.md`（10 点结论 + 接口草案 + op 映射 + 错误码表 + 迁移影响清单 + 打包草案 + 单测/验收 + V1–V14 待验证项）；docs/06 §28.1 + 配置表、docs/02 §2.1/§3.1、docs/08 §1/§2（v49 文档先行）、docs/07 §7；本 README 更新。结论：**有条件 Go 进入阶段 3**；默认 PowerShell 行为零变化，Cua 仅显式启用；阶段 3 第一道门 = Electron 主进程动态加载/打包后 asarUnpack 加载（V1）+ Cua overlay 可禁用（V3），失败即停并回报。**本阶段未改实现代码、未触碰他人 14 个未提交改动、未改 docs/09。** 未决项变化：#4 部分解决（只提交本阶段改的 plans 文件）、#7/#8 解决，新增的路线/开关/许可证/覆盖面决策见 #10–#12；新增 #13（阶段 3 要改 docs/09 需先协调）；#3/#5/#6 仍待定。
- **2026-12-16（阶段 3 完成）**：按阶段 2 设计实现可插拔后端并验证。用户确认：docs/09 已有他人 +7 行未提交改动，在现状上追加、提交时只纳入我方新增段落；阶段 3 按步骤提交（我方文件，不 push、不打 tag）。实际 5 个提交（多出 `2dff9d6` 为实测后修正）：`11bb47c refactor(computer-use): 抽出驱动后端接口，行为不变`、`183b98f feat(computer-use): 新增 Cua 驱动后端（默认不启用）`、`92199cb feat(computer-use): 按配置选择驱动后端`、`4c7b20a chore(packaging): 适配 Cua 驱动原生二进制解包`、`2dff9d6 fix(computer-use): 按实测校准 Cua 坐标 / 拖拽与打包加载`。产出：`artifacts/03-implementation-notes.md` + 本 README 更新；`backend.ts` / `powershell-backend.ts` / `cua-tool-map.ts` / `cua-backend.ts` / `backend-provider.ts` 及单测；v49 schema/migration/defaults（`docs/08` 已先改）；设置页「驱动后端」下拉；打包 asarUnpack + 三份许可资源 + `docs/09` 我方段落。验证：typecheck ✅、全量单测 252 文件/3613 用例 ✅、format ✅、verify 26/26 ✅、定向冒烟 252/252 ✅、全量冒烟 314/314 ✅、定向截图 `settings-computer-use` ✅（1 check ok=true）、`electron-builder --dir` 打包 ✅（`release/alt-step3-cua`）；V1/V3/V4/V5/V6/V7(部分)/V9(单测)/V12(大部分)/V13(加载探针) 有实测证据，V10/V11 未测，V13 完整打包主进程 UI 流程/V14 旧版回读留阶段 4。**偏离设计的三处以证据为准并记录在 notes §2**：① `window_bounds` 与 PowerShell GetWindowRect 有 DWM ~9px 差 → 坐标桥/窗口移动按 Cua 矩形换算；② Chromium/Electron 的 background drag 返回 unverifiable 但无效果 → 对该类窗口直接 Cua foreground（仍非 PowerShell 回退、非 unverifiable 重试）；③ 打包后 JS 留 asar 会导致原生 runtime dlopen asar 内 DLL 失败（os error 126）→ `@trycua/cua-driver/**` 与 `@ubjs/**` 也解包，并从 `app.asar.unpacked` 真实路径动态 import。他人 14 个未提交改动始终未触碰/未暂存（`docs/09` 他人 +7 行仍未暂存）；未 push。
- **2026-12-17（阶段 4 完成）**：按 §6 建议阈值（原值）量化验收与决策。产出：`plans/artifacts/04-decision.md` + `04-metrics.json`；docs/06 §28.1 追加结论、docs/04 追加记录、本 README 更新（均未提交）。实测（受控 Electron 目标 / WinForms 目标，各 5 类动作 × 20 次）：Electron 上 PowerShell 全 100/100 通过（p95：type 11.69 / click 48.81 / hotkey 8.65 / uiInvoke 17.81 / scroll 2.08 ms；整体 47.98 ms）；Cua 全 100/100 通过（p95：type 20.85 / click 61.92 / hotkey 16.30 / uiInvoke 62.50 / scroll 23.61 ms；整体 61.92 ms；仅 click 1.27× 达标，其余 1.78× / 1.88× / 3.51× / 11.35× 超 1.5×）；Cua 后台完成占比 Electron 40%（click / uiInvoke）、WinForms 60%（type / click / uiInvoke），回退前台比例 60% / 40%（> 20%）；后台尝试内部成功率 100%（40/40、60/60）但覆盖不足。稳定性：Cua 200/200（9.028 s，WS 86.8→82.6→83.8 MB，句柄 347 恒定，dispose 8.49 ms，cua-driver.exe 0）；PowerShell 200/200（11.457 s，宿主 WS 229→232→221 MB，句柄 601→601→598，harness 句柄 204）。安装包：`Aurora-Setup-0.9.1.exe` 213,639,546 → 221,065,270 B（+7,425,724 B = +7.08 MiB）；解包 +29.39 MiB；安装器未签名（项目配置），Cua 原生 DLL / .node Authenticode 有效。权限 admin=False；杀软未验证（Defender AntivirusEnabled=false，MpCmdRun exit 2 / 0x80004005）。回归：typecheck ✅、format ✅、相关 vitest 12 文件 / 131 用例 ✅、verify 26/26 ✅、定向冒烟 252/252 ✅、全量冒烟 314/314 ✅、定向截图 checks=126（仅已知恒红 chat-model-picker 失败，CU 探针全绿）✅、构建 + electron-builder --win --publish never（alt-step4-cua）✅。**结论：按建议阈值 No-Go（不设默认、不推广）**；默认仍 powershell；阶段 3 实现与 `@trycua/cua-driver@0.76.2` 暂未回滚；未提交 / 未 push / 未合并。未决：是否采用阈值、是否执行回滚、是否合并分支待用户确认；V10 / V11 / V13 / V14 与杀软误报仍未验证。
- **2026-12-17（阶段 4 提交 + 阶段 5 启动）**：用户决定：① 继续优化 Cua；② 阈值口径调整（数额 90% / 20% / 1.5× 不变：后台尝试内部成功率；回退只统计受支持应用 × 受支持动作；延迟按整体聚合 p95）；③ 阶段 4 文档提交当前分支。已提交 `9790735 docs(computer-use): 阶段 4 量化验收与 No-Go 结论`（5 文件，仅本议题文件，未 push）。按新口径复核阶段 4 原数据三项性能达标；创建 `plans/05-optimization.md`，开始并行优化延迟与 Chromium 后台覆盖（候选：UIA element_token 后台 scroll；WinForms click 走缓存 token invoke；快照元素表 / token 生命周期）。
- **2026-12-17（阶段 5 首轮完成，改动未提交）**：按用户新口径优化 Cua 后端。实现：`cua-tool-map.ts` / `cua-backend.ts` 快照元素表（`parseCuaSnapshotElements` / `findCuaElementToken`）；`ensureWindowSnapshot` 与 `readWindowElements` 改为带截图取树并同步 `snapshotElements` / `uiNodes`；普通左键后台点击命中 `invoke` 元素走 `element_token`；非 Chromium 目标 scroll 命中 `scroll` 元素走 UIA token 后台；Chromium/Electron scroll 保留坐标路径（实测 UIA token 隔次 no-op：连续 10 次仅 5 次生效，403/0 交替）。探针：Chromium 后台 type / hotkey / press_key+modifiers 均 `background_unavailable`；typed click 与 callTool 同为 ~55 ms，`get_config` 无点击等待开关；WinForms 20/20 scroll 后台生效（列表 500→5000 项避免触底）。实测：Electron Cua 100/100 验收，分类 p95 type 12.5–16.6 / click 58.9–59.5 / hotkey 14.3–16.0 / uiInvoke 60.2–62.0 / scroll 23.1–23.7 ms，整体 p95 58.68/58.98/59.39 ms（中位 58.98；阶段 4 61.92）；PS 三轮整体 p95 33.3/45.85/47.24 ms（中位 45.85；click 双峰 32/47 ms 导致 95 分位落在边界），比值 1.77/1.30/1.24（中位 1.29）；WinForms Cua：type 94.2/103.7 bg 20/20、hotkey 11.6/12.5 fg 20/20、click 3.6/5.1 bg 20/20（↓约 50×）、uiInvoke 4.8/6.6 bg 20/20、scroll 58.3/59.8 bg 20/20；后台尝试 80/80=100%，回退 20%（仅 hotkey，≤20%）。回归：typecheck ✅、相关 vitest 142/142 ✅（+11 例）、format:check ✅、定向冒烟 3.9 252/252 ✅；未重跑全量冒烟/截图（仅 Cua 专用路径）。产出：`plans/artifacts/05-optimization-notes.md` + 05-optimization / README / docs/06 §28.1 / docs/04 更新；未提交。未决：整体 p95 口径受 PS click 双峰影响是否调整为多轮中位 / 分位插值 / 分动作；阶段 5 改动是否提交；Chromium 后台 type/hotkey/scroll 无合规路径是否接受「不支持后台、仅记录」。
- **2026-12-18（阶段 5 第二轮完成，改动未提交）**：复核 Chromium 后台路径：`type_text` / `hotkey` / `press_key` 的 x,y 元素像素形式 + background 仍返回结构化 `background_unavailable`（target 状态未变）→ 0.76.2 无合规后台路径；Electron 坐标后台 click 与 token 后台 click 20+20 次同速（p50 53.7/53.7、avg 54.6/54.4 ms）→ 驱动 ~50 ms 等待不可避，token 收益只在 WinForms；`fast_path:'on'` 不降 click 等待（坐标 click 182 ms），保持默认 `off`。修复首轮遗留：内部复用的 `element_token` 失效（驱动 `element_token is stale or unknown…` → `view_stale`）时原会直接抛 `E_CU_VIEW_STALE`（模型并未传过 path）；现 `attemptCoordinateTool` 增加 `allowToken` 上下文，token 失效时通知调用方清掉该窗口 `snapshotElements` 并在同投递模式回退原坐标路径重试一次（`click` / `scroll`；`uiAction` 显式 path 行为不变）；`cua-backend.test.ts` +2 例。回归：typecheck ✅、相关 vitest 12 文件/144 用例 ✅、format:check ✅、定向冒烟 `AURORA_SMOKE_ONLY=3.9` ✅ `SUMMARY 252/252 passed`；未重跑基准。产出：`plans/artifacts/05-optimization-notes.md` §6 + 05-optimization §5 + 本 README / docs/06 §28.1 / docs/04 更新；未提交。未决 #16 三项保持不变（待用户）。
- **2026-12-18（阶段 5 决策确认 + 提交）**：用户确认三项决策：① 整体聚合 p95 口径改为多轮取中位（三轮中位 1.29× ≤ 1.5× 达标）；② 阶段 5 改动提交到 `risk/cu-cua-sdk`（仅本议题文件，不 push）；③ Chromium 后台 typeText / hotkey / scroll 接受「不支持后台、仅记录」。已同步 `plans/05-optimization.md`、`05-optimization-notes.md` §6.4、本 README §6 / #16、`docs/06` §28.1、`docs/04`。提交内容：`cua-tool-map.ts` / `cua-backend.ts` / 两个测试、`plans/05-optimization.md`、`plans/artifacts/05-optimization-notes.md`、本 README、`docs/04-roadmap.md`、`docs/06-agent-core.md`；其余未跟踪的旧 `plans/` 文件（00–04、01-spike-* 等）与其他人未提交改动不纳入。
- （后续每次续作在此追加：日期 + 阶段 + 产出物路径 + 结论 + 未决项变化）

## 9. 未决问题（需用户确认）

1. ✅ **阶段 1 是否允许在本机系统级安装 Cua Driver**：用户已批准；已装 `cua-driver 0.73.7`（`-NoAutoStart`，未注册计划任务；遥测已关）。
2. ✅ **本目录的分支策略**：用户答复「阶段 2/3 在**本目录另建 `risk/<新主题>` 分支**」；实际用 `risk/cu-cua-sdk`（#7）。
3. ⬜ 早期隔离工作树 `D:\AICOP\Projects\Aurora-cu` 是否删除（`git worktree remove` 由用户决定）。
4. ⏳ **部分解决**：用户答「完成后提交我改的文件」→ 本阶段只提交**改过的** `plans/README.md` + `plans/artifacts/02-design.md`（连同 docs）；其余既有未跟踪的 `plans/` 文件（00–04、`artifacts/00-baseline.md`、`01-spike-*`）**未擅自提交** —— 其中 `artifacts/01-spike-report.md` 含本机计算机名 / 用户名等环境标识，是否纳入 / 是否先脱敏由用户后续决定。
5. ✅ **2026-12-17 用户确认：调整统计口径、数值不变（90% / 20% / 1.5×）**——后台成功率按后台尝试内部成功率（实测 100%；≥90%）；回退前台比例只统计受支持应用 × 受支持动作（实测 0%；≤20%；不支持后台的组合只记录）；延迟按 100 次动作整体聚合 p95 对 PowerShell 1.5×（实测 1.29× ≤1.5×；分动作 p95 仅观察）。按新口径阶段 4 三项性能达标；用户要求**继续优化 Cua**（延迟与 Chromium 后台覆盖并行），不执行 No-Go 回滚，详见 `plans/05-optimization.md`；杀软误报仍待复测。
6. ⬜ 是否需要补跑截图基线（可选；阶段 3 改设置页 UI 时至少跑定向 `settings-computer-use`）。
7. ✅ 阶段 2/3 分支名：**`risk/cu-cua-sdk`**（用户确认；2026-12-15 23:29 已切换，HEAD `a6bf3bf`）。
8. ✅ 接入路线：用户选 **路径 A：npm SDK 进程内**（`@trycua/cua-driver@0.76.2`）；不采用 `./embedded` daemon / CLI 子进程；阶段 3 V1 门失败即停下回报用户。
9. ✅ 临时目录 `D:\Temp\aurora-cu-spike`（日志 / 脚本 / 两个隔离 Edge profile）已在 Spike 结束后删除；脱敏动作记录留在 `plans/artifacts/01-spike-results.jsonl`。
10. ✅ 后端开关：用户选**新增 `computerUse.backend` 配置项**（默认 `'powershell'`，走 schema + migrations + `CONFIG_VERSION` 48→49 + docs/08 + `pnpm verify`；阶段 2 仅文档先行，阶段 3 实现）。
11. ✅ 许可证：用户 2026-12-16 **接受 MPL-2.0 传递依赖**（`@ubjs/*`、win32 原生包；非 AGPL），继续；保留许可 / 源码声明。
12. ✅ CuaBackend 覆盖面：用户选**尽力全量 Cua 化**——Cua 有等价工具的能力用 Cua；0.76.2 缺的（`hit_test`、真实指针 move、window show/close、`className`/`foreground` 等）由 Aurora Win32 守卫探针承担（静态 gap；详见 `artifacts/02-design.md` §2.2/§4）。
13. ✅ **阶段 3 docs/09 追加方式已确认**：用户答复「在现状上追加，提交时只纳入我新增的段落」；已用 blob/暂存方式只提交我方段落（`4c7b20a` 初稿、`2dff9d6` V13 修正），他人 +7 行保持未暂存、原文未动。

14. ✅ 2026-12-17 用户决定：继续优化 Cua（不执行 No-Go 回滚）；阈值按新口径修订（数值 90% / 20% / 1.5× 不变）；阶段 4 文档已提交 `9790735`（未 push）。是否合并 `risk/cu-cua-sdk` 到 main 仍未定。
15. ⬜ 杀软误报未验证（本机 Defender 关闭，MpCmdRun exit 2）；V10 提权目标 / V11 多屏 / V13 打包版完整主 UI 流程 / V14 旧版回读仍待补测。
16. ✅ **阶段 5 决策（2026-12-18 用户确认）**：① 整体聚合 p95 口径改为**多轮取中位**（三轮中位 1.29× ≤ 1.5× 达标；分动作 p95 仅观察）；② 阶段 5 改动**提交到 `risk/cu-cua-sdk`**（仅本议题文件，不 push）；③ Chromium 后台 typeText / hotkey / scroll 在 Cua 0.76.2 内无合规后台路径（第二轮复核 x,y 元素像素形式仍返回 `background_unavailable`；UIA scroll 隔次 no-op）→ **接受「不支持后台、仅记录」**（显式前台回退，不计入硬门槛）。
## 10. 参考资料

- Aurora：`docs/06-agent-core.md` §28（Computer Use，v39）、`docs/02-architecture.md`、`docs/08-settings-onboarding.md` §1、`docs/09-packaging-release.md`、`AGENTS.md`。
- TryCUA：<https://github.com/trycua/cua/blob/main/README.md>、<https://github.com/trycua/cua/blob/main/libs/cua-driver/README.md>、<https://cua.ai/docs/cua-driver/concepts/platform-support>、<https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/README.md>、<https://registry.npmjs.org/@trycua/cua-driver/latest>。
