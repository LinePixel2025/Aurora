# 阶段 5：Cua 后端延迟与 Chromium 后台覆盖优化（第二轮完成并定稿，见 artifacts/05-optimization-notes.md）

> 日期：2026-12-17（第二轮 2026-12-18）。分支 `risk/cu-cua-sdk`（阶段 4 文档提交 `9790735`，未 push）。
> 本阶段目标：按用户 2026-12-17 确认的新验收口径，**并行**优化 Cua 后端的动作延迟与 Chromium 后台覆盖；默认仍 `powershell`，不合并 / 不发布。

## 0. 用户决定（2026-12-17）

1. **继续优化 Cua**（不执行 No-Go 回滚）；阶段 4 文档已提交到当前分支（`9790735`，只含 5 个 stage 4 文件）。
2. **阈值口径调整，数值不变（90% / 20% / 1.5×）**：
   - **后台动作成功率 ≥ 90%**：按「后台投递尝试内部成功率」计（成功 = 目标状态实际变化）；当前 Cua 实测 Electron 40/40 = 100%、WinForms 60/60 = 100%。
   - **需回退前台比例 ≤ 20%**：只统计「受支持应用 × 受支持动作」组合；不支持后台的组合只记录并在文档 / 提示中标明，不计入硬门槛。当前受支持组合：WinForms `click` / `typeText` / `uiInvoke`，Electron `click` / `uiInvoke`（回退 0%）；不支持后台：Electron `typeText` / `hotkey` / `scroll`、WinForms `hotkey` / `scroll`。**2026-12-18 用户确认：Chromium 后台 `typeText` / `hotkey` / `press_key` / `scroll` 在 Cua 0.76.2 内无合规后台路径（第二轮复核 x,y 元素像素形式仍 `background_unavailable`），接受「不支持后台、仅记录」——走显式前台回退，不计入硬门槛。**
   - **单动作 p95 延迟 ≤ PowerShell 1.5×**：按同目标同动作样本（5 类 × 20 = 100 次）**整体聚合 p95** 计；PowerShell 实测 47.98 ms → 上限约 71.97 ms；Cua 61.92 ms（1.29×）达标。分动作 p95 仍记录为观察指标，不作硬门槛。**2026-12-18 用户确认：口径改为「多轮取中位」——同脚本连跑多轮整体聚合 p95，取 Cua / PowerShell 比值的中位数判定（数值阈值 1.5× 不变；三轮实测中位 1.29× ≤ 1.5× 达标）。**
   - 其余门槛不变：安装包增量 ≤ 30 MB、无需管理员 / 无杀软误报（本机 Defender 关闭，仍待复测）、连续 200 次动作稳定、回归全绿。
3. **优化优先级：两者并行**（延迟 + Chromium 后台覆盖），改完用阶段 4 的受控目标 / harness 重测一轮。

### 按新口径复核阶段 4 数据

- 后台尝试内部成功率：Electron 40/40 = **100%**、WinForms 60/60 = **100%** → ✅（≥90%）。
- 受支持组合回退前台比例：**0%** → ✅（≤20%）；全部动作口径的观测回退率仍为 Electron 60%、WinForms 40%（作为覆盖率观察值记录）。
- 整体聚合 p95：61.92 / 47.98 = **1.29×** → ✅（≤1.5×）；分动作观察值：click 1.27×，typeText 1.78×、hotkey 1.88×、uiInvoke 3.51×、scroll 11.35×。
- 安装包 +7.08 MiB ✅；标准用户 ✅；稳定性 200/200 ✅；回归 ✅；杀软误报 ⬜ 未验证。
- **结论（按新口径修订）**：三项性能门槛达标；仍保持实验可选后端、不设默认；本阶段继续优化延迟与后台覆盖。

## 1. 已确认的优化机会（原始探针，2026-12-17）

| 编号 | 观察（原始 `CuaDriver.callTool`，Electron 受控目标） | 优化方向 | 风险 / 约束 |
|---|---|---|---|
| O1 | 坐标 `scroll` 在 Chromium 后台被拒（`background_unavailable`）；但 **UIA 元素 `element_token` + `scroll` 后台成功**（"Scrolled down 3 ticks via UIA (delivery_mode:background)"），实测 61.75–77.74 ms；前台滚轮 22.07–23.57 ms | CuaBackend 在窗口快照元素中按目标点命中带 `scroll` 动作的 UIA 元素时，用 `element_token` 走后台滚动（否则保持坐标路径）；提高 Chromium 后台覆盖率 | 60–78 ms 可能把整体 p95 推高到 71.97 ms 上限附近；实现后必须用 harness 重测整体 p95，超限则回退为坐标前台路径或调整策略 |
| O2 | WinForms 后台 click 坐标路径 p50 228.9 ms / p95 244.7 ms；而 `uiInvoke`（element_token `click`）p50 6.62 ms / p95 8.18 ms | 普通左键单击（无修饰键、count=1）在快照元素中按点命中带 `invoke` 的 UIA 元素时，后台用 `element_token` 调 click；失败 / 需刷新快照则回退原坐标路径（前台重试仍用坐标） | 与 Cua 自身后台点击先做 UIA hit-test 的语义一致；需严格限定条件、token 失效后刷新、补单测 |
| O3 | 快照 / token 生命周期：`ensureWindowSnapshot` 现在不带 accessibility tree（`include_accessibility_tree:false`）；`readWindowElements`（uiTree / uiFind）会生成新 snapshot_id 使旧 token 失效 | 快照缓存增加元素表（token / 截图局部 frame / actions）；每次 get_window_state 都同步替换元素表与几何；`clearSession` / 快照刷新 / uiTree 后保持一致；补单测 | 一次性快照增加 UIA walk 耗时（约 180 ms，仅首次/刷新，不计入单动作延迟）；必须保证 uiNodes 与 snapshots 都不使用过期 token |
| O4 | 带修饰键的 click 继续走 `callTool`（typed click 无 modifier）；Electron 后台 click 固定约 55 ms（typed / callTool 相同，50 ms 为驱动内部等待，公开 config 无对应开关） | 不试图绕过驱动等待；记录为已知上限 | 不做隐式重试 / 不改为 PowerShell 回退 |

## 2. 实施步骤

1. `cua-tool-map.ts`：新增纯函数（元素表解析、按窗口局部点选最深可执行元素 token）并补单测。
2. `cua-backend.ts`：
   - `ensureWindowSnapshot` 改为带元素树（`tree_format:'elements'`、`include_accessibility_tree:true`、`full_output:true`）并缓存元素表；
   - `readWindowElements` 成功后同步刷新几何 / 元素表 / 旧 `uiNodes`；`clearSession` / dispose / 失效路径清理；
   - `scroll`：命中的 UIA 元素 → `element_token` 后台滚动；未命中保持坐标路径（后台拒绝 → 前台回退一次）；
   - `click`：普通左键单击命中 `invoke` 元素 → 后台 `element_token`；其它组合 / 前台重试仍走坐标；
   - 补 `cua-backend.test.ts` 用例（元素命中、token 刷新、scroll 后台成功、click token 后台 / 前台回退、无元素回退坐标）。
3. 基准重测（临时脚本在 `%TEMP%/aurora-stage4-harness`，不改仓库）：Electron 目标 PowerShell vs Cua 各 5 类 × 20 + 200 次稳定性；WinForms Cua 5 类 × 20；按新口径计算后台尝试成功率、受支持组合回退率、整体 p95。
4. 回归：`pnpm --config.verify-deps-before-run=false typecheck`、相关 vitest（computer-use + agent-core CU）、`format:check`、定向冒烟 `AURORA_SMOKE_ONLY=3.9`；命中全量冒烟触发面时跑全量冒烟；按需定向截图。
5. 结果写入 `plans/artifacts/05-optimization-notes.md`，回写本文件 / `plans/README.md` / `docs/06 §28.1` / `docs/04`；未获用户明确要求不提交 / 不推送 / 不合并。

## 3. 验收（本阶段）

- 按用户新口径：后台尝试成功率 ≥ 90%；受支持组合回退 ≤ 20%；整体聚合 p95 ≤ 1.5× PowerShell（≤71.97 ms；2026-12-18 起按多轮取中位判定）。
- 稳定性：连续 200 次动作通过、无宿主崩溃 / pending 泄漏、内存 / 句柄平稳。
- 回归：typecheck / 相关单测 / format / 定向冒烟 3.9 全绿；无新增基线失败。
- 不破坏安全 / 边界：授权、策略、浮层、坐标协议、失败关闭、默认 `powershell` 不变。

## 4. 首轮执行结果（2026-12-17，改动未提交）

- WinForms：click p95 244.73→5.07 ms（p50 228.86→3.64 ms）；uiInvoke p95 8.18→6.61 ms；typeText p50 94.21 ms；scroll 走 UIA token 后台 20/20（p50 58.33 ms，回退率 40%→20%）；后台尝试 80/80=100%。
- Electron：后台尝试 40/40=100%；Cua 整体 p95 58.98 / 59.39 / 58.68 ms（中位 58.98；阶段 4 为 61.92）；PowerShell 整体 p95 33.3 / 45.85 / 47.24 ms（中位 45.85）；比值 1.77 / 1.30 / 1.24（中位 1.29）。单轮因 PS click 双峰波动（1.77 / 1.30 / 1.24）；**2026-12-18 用户确认口径改为多轮取中位（中位 1.29× ≤ 1.5× 达标）**。
- Chromium/Electron 的 UIA element_token scroll 实测隔次 no-op（连续 10 次仅 5 次生效），已回退坐标路径；WinForms10 类以外未验证类保持坐标路径；Chromium 后台 type/hotkey/scroll 无合规后台路径。
- 回归：typecheck ✅、相关 vitest 142/142 ✅、format:check ✅、定向冒烟 3.9 252/252 ✅。

## 5. 第二轮执行结果（2026-12-18，改动未提交）

- 复核探针（真实 0.76.2 + 临时受控 Electron 目标）：`type_text` / `hotkey` / `press_key` 的 x,y「element px action」形式在 background 下仍返回 `background_unavailable`（text_input / key_combo / keystroke，目标状态未变）→ 0.76.2 内无合规后台路径，Chromium 三类动作维持「不支持后台、仅记录」。坐标后台 click 与 element_token 后台 click 在 Electron 上同速（20+20 次：p50 均 53.7 ms、avg 54.6 / 54.4 ms）→ token 收益只在 WinForms 类目标；`fast_path:'on'` 不降 click 等待（坐标 click 反而追加 since 树重读 182 ms），保持默认 `off`。
- 修复首轮遗留缺口：内部复用的 `element_token` 失效（驱动报 `element_token is stale or unknown…` → `view_stale`）时，原实现把 `E_CU_VIEW_STALE` 抛给并未传过 path 的模型；现 `attemptCoordinateTool` 支持 `allowToken` 上下文，token 失效时清掉该窗口 `snapshotElements` 并在同投递模式下回退原坐标路径重试一次（`click` / `scroll` 共用；`uiAction` 显式 path 语义不变）。单测 +2 例（cua-backend.test.ts），相关 vitest 12 文件 / **144** 用例 ✅。
- 回归：typecheck ✅、format:check ✅、定向冒烟 `AURORA_SMOKE_ONLY=3.9` ✅ `SUMMARY 252/252 passed`；未重跑基准（修复仅影响 token 失效错误路径）。
- 决策（2026-12-18 用户确认）：① 整体聚合 p95 口径改为**多轮取中位**（三轮中位 1.29× ≤ 1.5×，达标；分动作仍仅观察）；② 阶段 5 改动**提交到 `risk/cu-cua-sdk`**（仅本议题文件，不 push）；③ Chromium 后台 `typeText` / `hotkey` / `scroll` **接受「不支持后台、仅记录」**（显式前台回退，不计入硬门槛）。
- 2026-12-18 全量收尾：typecheck ✅、相关 vitest 12 文件 / 144 用例 ✅、format:check ✅、定向冒烟 `AURORA_SMOKE_ONLY=3.9` ✅ `SUMMARY 252/252 passed`。
