# 阶段 4：验收、量化对比与决策（2026-12-17）

> 执行位置：`D:/AICOP/Projects/Aurora`，分支 `risk/cu-cua-sdk`，HEAD `84d6bb9`。
> 本阶段只新增验收报告 / 指标摘要并更新 docs / plans；**未修改实现代码、未提交、未推送、未合并、未回滚**。
> 原始数据：`plans/artifacts/04-metrics.json`；临时基准脚本与逐动作日志在 `%TEMP%/aurora-stage4-harness`
> （不进仓库；结果文件 `results/electron-v2-*.json`、`winforms-v2-cua.json`）。

## 0. 结论摘要

**按 `plans/README.md` §6 的建议阈值（原值，未修改）判定：No-Go——不把 Cua 设为默认，也不作为通用替代后端。**

- 硬指标 **2 项明确不达标**：需回退前台比例 40%（WinForms）/ 60%（Electron）> 20%；单动作 p95 延迟 5 类中 4 类超过 PowerShell 的 1.5 倍（typeText 1.78×、hotkey 1.88×、uiInvoke 3.51×、scroll 11.35×；仅 click 1.27× 达标）。
- 后台动作成功率按「全部动作中以后台投递完成并验收」口径：WinForms 60/100 = 60%、Electron 40/100 = 40%，均 < 90%；后台尝试内部成功率为 100%（WinForms 60/60、Electron 40/40），但覆盖面不足且触发上一项回退不达标。
- 另有硬指标 **1 项未验证**：杀软无误报（本机 Windows Defender 处于关闭状态，MpCmdRun 自定义扫描失败 exit 2 / 0x80004005，未取得扫描结论）。
- 达标项：安装包增量 **+7.08 MiB**（≤30 MB，按 `Aurora-Setup-0.9.1.exe` 差值）；无需管理员（标准用户运行）；稳定性 200/200 动作通过；回归全绿（已知基线红项除外）。
- **默认后端保持 `powershell`**（v49 默认未变）。阶段 3 的 5 个实现提交与依赖 `@trycua/cua-driver@0.76.2` **暂未回滚**：阈值仍是 §9 第 5 条待用户确认的建议值，且 README §5 规定提交 / 回滚类操作需用户明确授权；是否回滚、是否合并分支留给用户决定（回滚步骤见 §6）。

## 1. 环境、方法与被测目标

- 环境：Windows 11 build 26300 x64；单显示器 2560×1600 @150% DPI；Node v24.15.0；Electron 44.11.3；PowerShell 7.6.11（pwsh）；`@trycua/cua-driver@0.76.2`（embedded 同进程）；会话非提权（admin=False）。
- 方法：通过仓库真实后端实现直接驱动（`PowerShellBackend` + `ComputerUseInputHost`；`CuaBackend` + 注入的同一 PowerShell 守卫探针，真实 `@trycua/cua-driver`）；目标应用自发写状态 JSON（DOM / WinForms 事件），判定以状态实际变化为准（不依赖驱动 `effect`）。延迟只计后端调用本身（不含状态轮询、预热、UI 树刷新）；每类动作 20 次；`uiInvoke` 前刷新 UI 树（不计时）。基准脚本 v2 使用独立 userData、以 PID 精确匹配窗口、采样进程 `windowsHide=true`，避免旧窗口与焦点干扰。
- 受控目标 A（Electron / Chromium）：`Chrome_WidgetWin_1`，窗口 bounds 1383×1083；控件为 `Inc` 按钮、`Editor` 文本框、`Items` 列表（500 行）。动作 5 类 × 20 次（typeText / click / hotkey Ctrl+K / uiInvoke / scroll）。
- 受控目标 B（WinForms，受支持 Win32 环境）：`WindowsForms10...`，bounds 1410×1140；同 5 类动作 × 20 次（仅 Cua 后端）。
- 稳定性：Electron 目标上每后端连续 200 次动作（100 click 坐标点击 + 100 hotkey Ctrl+K 交替），逐动作状态验收；采样 harness（Node/主进程侧）与 PowerShell 宿主的工作集 / 句柄数，检查 `cua-driver.exe` 进程数。
- 临时 harness 与原始 JSON 留在 `%TEMP%/aurora-stage4-harness`；未加入仓库。

## 2. 门槛对照表

> 阈值来自 `plans/README.md` §6（建议值，**本阶段未修改**）；§9 第 5 条「是否采用建议值」尚未获得用户确认。下表按原建议值判定。

| 指标 | 门槛 | PowerShell 实测 | Cua 实测 | 判定 |
|---|---|---|---|---|
| 后台动作成功率（受支持应用） | ≥ 90% | 不适用（全前台；100/100 动作成功） | 全部动作中后台完成：**WinForms 60%（60/100）**、**Electron 40%（40/100）**；后台尝试内部成功率 60/60 = 100%、40/40 = 100% | ❌ 不达标（按全部动作口径；后台尝试口径见说明） |
| 需回退前台的比例 | ≤ 20% | 不适用（PowerShell 恒前台） | **WinForms 40%（40/100：hotkey 20 + scroll 20）**；**Electron 60%（60/100：typeText + hotkey + scroll）**；合计 100/200 = 50% | ❌ 不达标 |
| 单动作 p95 延迟（同机同应用 Electron 对比） | ≤ PowerShell 1.5× | 见 §2.1 | 见 §2.1 | ❌ 不达标（5 类中 4 类超限） |
| 安装包增量 | ≤ 30 MB | 基线 `Aurora-Setup-0.9.1.exe` = 213,639,546 B | 新包 = 221,065,270 B，**+7,425,724 B = +7.08 MiB（+7.43 MB）**；解包目录增量 +30,814,399 B = +29.39 MiB | ✅ 达标（按设计 §2.9 以安装包差值判） |
| 权限 / 杀软 | 无需管理员、无杀软误报 | 标准用户 admin=False | 标准用户下 Cua embedded runtime 加载与执行通过，无 UAC 提权；**杀软误报未验证**：本机 Defender AntivirusEnabled=false / RealTimeProtectionEnabled=false，MpCmdRun 自定义扫描 exit 2（0x80004005，日志 Feature disabled），`Get-MpThreatDetection` 前后均 0 条 | ⚠️ 权限部分 ✅；杀软项 ⬜ 未验证（不计达标） |
| 稳定性（连续 200 次动作） | 无宿主崩溃、无 pending 泄漏 | 200/200 验收通过；11.457 s；pwsh 宿主 WS 229.2→232.2→221.1 MB、句柄 601→601→598；harness 句柄 204 恒定；0 崩溃 | 200/200 验收通过；9.028 s；harness（含同进程 runtime）WS 86.8→82.6→83.8 MB、句柄 347→347→347（dispose 后 338）；activeHandles 7 恒定；`cua-driver.exe` 进程 0；dispose 8.49 ms；全部 promise 已结清（无 timeout / pending） | ✅ 达标（尚未构造原生 panic 场景，见 §7） |
| 回归 | 定向冒烟 3.9 + CU 截图全绿；全量冒烟不低于基线 | 定向冒烟 **252/252**；全量冒烟 **314/314**；定向截图 `report.json` **checks=126，失败 1（已知恒红 `chat-model-picker`，范围外）**，CU 相关 `computer-use-overlay` / `computer-use-hud` / `settings(Computer Use)` 全部 ok；typecheck ✅ / format:check ✅ / 相关 vitest 131/131 ✅ / verify 26/26 ✅ | （同左，Cua 改动已在分支内） | ✅ 达标（唯一失败为既有已知基线问题） |

### 2.1 单动作 p95 延迟明细（Electron 受控目标，各 20 次）

| 动作 | PowerShell p50 | PowerShell p95 | Cua p50 | Cua p95 | p95 比值（Cua/PS） | 判定 |
|---|---:|---:|---:|---:|---:|---|
| typeText | 3.66 ms | 11.69 ms | 11.17 ms | 20.85 ms | **1.78×** | ❌ |
| click（坐标） | 33.48 ms | 48.81 ms | 53.87 ms | 61.92 ms | 1.27× | ✅ |
| hotkey（Ctrl+K） | 4.86 ms | 8.65 ms | 13.70 ms | 16.30 ms | **1.88×** | ❌ |
| uiInvoke | 12.86 ms | 17.81 ms | 55.50 ms | 62.50 ms | **3.51×** | ❌ |
| scroll | 1.11 ms | 2.08 ms | 22.19 ms | 23.61 ms | **11.35×** | ❌ |
| 100 动作合计（参考） | 5.14 ms | 47.98 ms | 22.48 ms | 61.92 ms | 1.29× | 仅参考；按「单动作」5 类中 4 类超限，判不达标 |

- 投递模式：Cua 在 Electron 上仅 click / uiInvoke 为 background（20/20 均状态验收通过）；typeText / hotkey / scroll 全部经「background 拒绝 → 显式 foreground 重试一次」并验收通过（各 20/20）。PowerShell 后端全部为 foreground（uiInvoke 由 UIA InvokePattern 执行，回执无 delivery 字段，按后端定义恒前台）。
- Cua 的 100 次动作 `effect` 全部为 `unverifiable`（驱动提示模型先截图验收）；本表以目标状态变化为准，全部 100/100 实际生效。
- WinForms（受支持应用，Cua 单端参考）：typeText 97.0/108.7 ms（p50/p95，background，20/20）、click 228.9/244.7 ms（background，20/20）、uiInvoke 6.6/8.2 ms（background，20/20）、hotkey 12.5/14.6 ms（foreground 回退，20/20）、scroll 22.4/23.6 ms（foreground 回退，20/20 聚合验收 `scrollTop 0→36`）；合计 p95 232.79 ms。**WinForms 上 Cua 的后台 click / typeText 绝对延迟明显偏高**（尤其 click 约 229 ms），因未做 WinForms 上的 PowerShell 同应用对拍，此项仅作风险记录、不单独计入上表判定。

## 3. 回归结果（与阶段 0 基线对比）

| 检查 | 阶段 4 实测 | 与基线相比 |
|---|---|---|
| `pnpm typecheck` | ✅ 5 个工作区项目 | 一致 |
| `pnpm format:check` | ✅ | 一致 |
| 相关 vitest（`apps/desktop/src/main/computer-use` + `packages/agent-core/src/tools/computer-use.test.ts`） | ✅ 12 文件 / 131 用例 | 阶段 3 同口径通过 |
| `pnpm verify` | ✅ 26/26（config.version=49，迁移链 49/49） | 一致（阶段 4 未改 Schema） |
| 定向冒烟 `AURORA_SMOKE_ONLY=3.9` | ✅ `SUMMARY 252/252 passed` | 与阶段 3 相同（基线 251/251，新增 v49 断言 +1） |
| 全量冒烟 `AURORA_SMOKE=1` | ✅ `SUMMARY 314/314 passed` | 阶段 3 同 314/314；> 阶段 0 的 251/251（断言数随功能增长） |
| 定向截图（`edge-bar,chat,settings,computer-use-overlay,computer-use-hud`） | report.json checks=**126**，失败 **1**（`chat-model-picker`：`result.pass=false`，为 AGENTS.md 记录的既有恒红范围外项）；CU 三个探针全部 ok | 无新增失败；CU 场景全绿 |
| 构建 + 打包（`electron-builder --win --publish never --config.directories.output=release/alt-step4-cua`） | ✅ 生成 `Aurora-Setup-0.9.1.exe`（221,065,270 B）、blockmap、latest.yml；`app.asar.unpacked` 含 @trycua/@ubjs；licenses 3 份在位 | 阶段 3 打包 --dir 通过；本阶段补齐完整 NSIS 安装包 |

> 注：截图筛选跑说明见 AGENTS.md；本次唯一 FAIL 为 `chat-model-picker` 已知恒红项，未尝试修复（范围外、非本议题引入）。

## 4. 结论与理由

1. **按 §6 建议阈值，结论为 No-Go**：后台完成占比（60% WinForms / 40% Electron）< 90%；回退前台比例（40% / 60%）> 20%；单动作 p95 4/5 超 PowerShell 1.5×；杀软项未验证。任一硬指标不达标默认 No-Go，故 **不把 Cua 设为默认后端，也不视为可替代现有 PowerShell 后端的通用方案**。
2. **Cua 的适用面比预期窄**：在 WinForms 上 background click / typeText / UIA invoke 均 100% 生效（但 click 慢），hotkey / scroll 仍需前台回退；在 Chromium/Electron 上只有坐标 click 与 UIA invoke 能后台，文本 / 热键 / 滚轮全部回退前台。后台尝试本身的成功率是 100%，但覆盖率（60%/40%）不足以满足 90% / 20% 的组合门槛。
3. **延迟是主要短板**：同机 Electron 对比，Cua 的 UIA invoke（3.51×）、scroll（11.35×）、hotkey（1.88×）、typeText（1.78×）p95 均超 1.5×；只有坐标 click 的 1.27× 达标。总体合计 p95 为 1.29× 仅因动作权重结构，不能代表单动作达标。
4. **非功能项达标**：安装包增量 +7.08 MiB（远低于 30 MB）；无管理员依赖；200/200 稳定性通过且内存 / 句柄平稳、无 `cua-driver.exe` 子进程、无 pending 泄漏；回归全绿（既有恒红除外）。Cua 原生 DLL/.node 的 Authenticode 签名有效（安装器本身按项目配置不签名）。
5. **不作为默认与不推广**：默认 `computerUse.backend` 仍为 `powershell`（`CONFIG_VERSION = 49` 未变），Aurora 的授权 / 策略 / 浮层 / 坐标协议 / 失败关闭均未改。Cua 代码与依赖暂保留在 `risk/cu-cua-sdk` 分支（未合并、未推送）。

## 5. 后续动作清单

1. **用户决策（阻塞后续）**：
   - 是否采纳 `plans/README.md` §6 的这组建议阈值作为正式门槛（本阶段按原值判定）。
   - 是否执行 **No-Go 回滚**（见 §6 回滚方式）：撤销阶段 3 的 5 个实现提交与 `@trycua/cua-driver` 依赖、恢复 v48 文档 / 打包配置；或仅保留为显式实验可选后端（默认仍 PowerShell、不推广、不合入 main）。
   - 分支 `risk/cu-cua-sdk` 是否合并到 main（按计划为 squash PR，自审清单 `.github/PULL_REQUEST_TEMPLATE.md`）——本阶段未合并、未推送、未提交 stage 4 改动（README §5）。
2. **若保留为实验后端继续优化**：把「受支持应用 / 动作」矩阵写入用户文档与设置页提示；评估给 Cua 增加操作前显式前台确认或仅在受支持 op 上默认 background；排查 Cua uiInvoke / WinForms click 的高延迟来源（0.76.2 同步语义 / 快照 / 等待确认）；推动上游或调大 `get_window_state` 超时；补测 V10 提权目标、V11 多屏、V13 打包版完整主进程 UI 流程、V14 v48 旧版回读；在启用 Defender 的机器上复跑杀软误报扫描。
3. **若执行回滚**：按 §6 保存本报告与设计（`plans/artifacts/*`），再回滚实现与文档；回滚后复跑 typecheck / test / verify / 定向冒烟 / 构建，确认默认后端 PowerShell 且 Schema 回到 v48。
4. 本阶段未决的验证项保持记录：V10（提权 / UAC，需交互同意）、V11（多屏，本机单屏）、V13（打包版完整主 UI 流程未驱动）、V14（旧版回读未执行）、杀软误报（本机 Defender 关闭）。

## 6. 回滚方式（未执行，待用户确认）

> 约束：工作区有他人 14 个未提交改动（含 `docs/09-packaging-release.md` 他人 +7 行）；**禁止** stash / checkout / switch / reset / clean / restore；只处理本议题文件；不 push、不打 tag。以下均为待用户确认后的操作草案，本阶段没有运行。

1. 记录并保留本报告与设计：`plans/artifacts/04-decision.md`、`04-metrics.json`、`02-design.md`、`03-implementation-notes.md`（如提交需只 `git add` 这些文件）。
2. 在 `risk/cu-cua-sdk` 上按逆序 `git revert` 阶段 3 提交：`2dff9d6`、`4c7b20a`、`92199cb`、`183b98f`、`11bb47c`；如需撤阶段 2 文档先行再处理 `8caa796`（保留 plans 设计与报告副本）。`docs/09` 的他人未暂存段必须用 blob / 手工 hunk 方式保留，冲突时以他人原文为准。
3. 删除新增依赖：`apps/desktop/package.json` 移除 `"@trycua/cua-driver": "0.76.2"`，同步 `pnpm-lock.yaml`（`pnpm install --lockfile-only` 或 `pnpm remove @trycua/cua-driver --filter @aurora/desktop`，按仓库环境执行）。
4. 清理打包配置与许可资源：`apps/desktop/electron-builder.yml` 移除 `asarUnpack` 中 `@trycua/cua-driver/**`、`@trycua/cua-driver-win32-x64-msvc/**`、`@ubjs/**` 与 `extraResources` 的 3 个许可项；移除 `apps/desktop/resources/licenses/` 的 3 份 Cua 许可文件（可先回收站）。
5. 文档 / Schema 恢复：按 revert 结果把 `CONFIG_VERSION` 回到 48、迁移链 48 条，`docs/06 §28.1`、`docs/08`（v49）、`docs/02`、`docs/07` 的 Cua 相关段落恢复为阶段 2 前状态；`docs/04` 记录本次评估结论。
6. 复跑：`pnpm --config.verify-deps-before-run=false typecheck`、`pnpm test`、`pnpm verify`（version=48、count=48）、定向冒烟、`pnpm build`，确认默认后端为 `powershell`、无 Cua 原生模块进入包体；更新 `plans/README.md` 进度日志与未决项。

## 7. 风险与未验证项备注

- R16（同进程原生崩溃 / panic 无法在应用内恢复）：本阶段 200 次稳定性未复现崩溃，但未构造 panic；若保留 Cua 仍需接受该风险。
- R13：本阶段 PowerShell 基准中调用 `window_activate` 后探针回报 `visible=false`（Electron 受控目标），但动作仍验收通过；未进一步定位。
- 杀软：本机 Defender 关闭，无法给出无误报结论；无 `Get-MpThreatDetection` 记录仅为参考。
- 多屏 / 提权 / 打包主 UI / 旧版回读未验证，原因见 §5 第 4 条。
- 阶段 4 改动（本文件、`04-metrics.json`、`docs/06`、`docs/04`、`plans/README.md`）保持未提交；按 README §5 待用户明确要求后再提交 / 回滚 / 合并。
