# 阶段 5：Cua 延迟与 Chromium 后台覆盖优化 — 实施记录与实测（2026-12-17）

> 分支 `risk/cu-cua-sdk`，基线 HEAD `9790735`。本阶段改动**未提交、未 push、未合并**。
> 用户 2026-12-17 决定：继续优化 Cua；阈值只改口径数值不变（90% / 20% / 1.5×）；延迟与 Chromium 后台覆盖两者并行。
> 新口径与验收定义见 `plans/05-optimization.md` §0。

## 1. 改了什么（仅 Cua 后端；默认 PowerShell 路径不变）

- `cua-tool-map.ts`：新增 `CuaSnapshotElement`、`parseCuaSnapshotElements()`（优先 `screenshot_frame`，缺失时按 `window_bounds → 截图尺寸` 换算物理 `frame`）、`findCuaElementToken()`（按窗口局部点取包含该点且带指定动作的最小面积元素 token）。
- `cua-backend.ts`：
  - 快照缓存新增 `snapshotElements`；`ensureWindowSnapshot` 改为一次 `get_window_state` 同时取原生截图 + accessibility tree（`tree_format:'elements'`、`include_accessibility_tree:true`、`max_image_dimension:0`、`full_output:true`）；几何解析抽成 `geometryFromStructured`（支持回退旧几何）。
  - `readWindowElements`（uiTree / uiFind）也改为带截图取树（图像丢弃、不返回模型）：一次调用同时得到准确 `screenshot_width/height` 与 `screenshot_frame`，并保持最新 snapshot 有截图上下文（避免紧接着坐标点击触发补快照让 token 失效）；同步替换 `snapshots` / `snapshotElements` / `uiNodes`。`clearSession` / 失效 / endSession / dispose 全部清理 `snapshotElements`。
  - `click`：仅「普通左键单击、count=1、无修饰键」在后台投递时，若快照元素表里按点命中带 `invoke` 动作的元素，则用 `element_token` 调 click（不传 x/y）；其它组合与前台重试仍走坐标参数（不改变修饰键 / 右键 / 双击语义）。失败时沿用既有处理：结构化后台拒绝 → 前台重试（坐标）；`screenshot_context_missing` → 补快照重试一次。
  - `scroll`：**非 Chromium/Electron** 目标在后台命中带 `scroll` 动作的快照元素时用 `element_token` 后台滚动；Chromium/Electron 目标**保留坐标路径**（后台拒绝 → 显式前台重试一次）。
- 单测：`cua-tool-map.test.ts` +3 例、`cua-backend.test.ts` +8 例（token 命中 / scroll token / click token 失败回退 / uiTree 刷新 token / clearSession / Chromium scroll 不走 token）；相关单测合计 12 文件 / 142 用例通过。

## 2. 探针结论（2026-12-17，Electron 受控目标）

| 发现 | 实测 | 处置 |
|---|---|---|
| Chromium 后台 `scroll`（坐标） | 被 `background_unavailable` 拒绝（~1 ms）；前台滚轮 22–24 ms | 保留现有「后台拒绝 → 显式前台重试一次」 |
| Chromium `scroll` 用 UIA `element_token` 后台 | 返回成功 `Scrolled down 3 ticks via UIA (delivery_mode:background)`（~60–78 ms），但**隔次 no-op**：连续 10 次仅 5 次改变 `scrollTop`（+403 / 0 交替；失败后等 1.5 s 仍不变），最终 2013 | **不可靠，Chromium/Electron 目标回退坐标路径**（不采用） |
| WinForms `scroll` 用 UIA `element_token` 后台 | 加长列表到 5000 项后 20/20 逐次验收通过（p50 58.33 / p95 59.83 ms；首次冷启动约 403 ms）；此前 500 项列表在第 10 次触底属于列表到底（非失败） | 保留给非 Chromium 目标，WinForms 回退率 40% → 20% |
| Chromium 后台 `type_text` / `hotkey` / `press_key`+modifiers` | 结构化 `background_unavailable`（1–190 ms）；无其它合规 Cua 后台路径（`type_text` 带 `element_token` 是 ValuePattern 整值替换，语义不同，不采用） | 保留前台回退（在用户口径中属「不支持后台、仅记录」组合） |
| WinForms 后台 click 坐标路径 vs token invoke | 坐标路径 p50 228.86 / p95 244.73 ms；`element_token` invoke 路径 p50 3.64 / p95 5.07 ms（阶段 5 实测） | 已用 token 优化，WinForms click 延迟降约 50–60× |
| Electron 后台 click（坐标 / token） | `callTool` 54–60 ms；typed `driver.click` 55–81 ms；均为驱动内部约 50 ms 等待（`get_config` 无对应开关；`fast_path` 仅控制变更检查信息） | 保持现状，不做绕过 |
| `get_config` | 仅有 `agent_cursor` / `capture_mode` / `cursor` / `fast_path` / `get_window_state` / `max_image_dimension`；无点击等待 / 滚动模式开关 | 不修改用户持久配置 |
| uiTree → 坐标 click → uiAction | 只取树（`include_screenshot:false`）后坐标 click 返回 `screenshot_context_missing`（促使补快照并会让旧 token 失效）；token click 可用 | `readWindowElements` 改为带截图取树，保持 snapshot / token 一致 |

## 3. 基准结果（新口径：后台尝试成功率 ≥90% / 受支持组合回退 ≤20% / 整体聚合 p95 ≤1.5× PowerShell）

### 3.1 Electron 受控目标（5 类 × 20 次，逐次状态验收）

- **Cua（阶段 5，3 轮实测）**：100/100 验收通过；分类 p95（典型值）：typeText 12.5–16.6 ms、click 58.9–59.5 ms、hotkey 14.3–16.0 ms、uiInvoke 60.2–62.0 ms、scroll 23.1–23.7 ms；**整体 p95 = 58.68 / 58.98 / 59.39 ms（中位 58.98 ms；阶段 4 为 61.92 ms）**；稳定性 200/200（9.51 s）；后台尝试（click / uiInvoke）40/40 = **100%**；typeText / hotkey / scroll 仍全部前台回退（属不支持后台组合，仅记录）。
- **PowerShell（同脚本 3 轮）**：100/100 验收通过；分类 p95 典型：typeText 2.9–7.8 ms、click 47.4–49.1 ms、hotkey 5.3–8.9 ms、uiInvoke 14.1–15.0 ms、scroll 1.8–3.7 ms；稳定性 200/200（11.30 s）。
- **整体 p95 对比与测量警告**：第 1 轮 PS 整体 p95 = 33.3 ms、Cua = 58.98 → **1.77×**；第 2 轮 PS 45.85 / Cua 59.39 → **1.30×**；第 3 轮 PS 47.24 / Cua 58.68 → **1.24×**（三轮中位比约 **1.29×**）。原因：PowerShell `mouse_click` 宿主在 down/up 间固定 `Start-Sleep -Milliseconds 25`，叠加 Windows 定时器抖动使 click 呈双峰（约 32 ms / 47 ms 两簇）；整体 100 动作的 95 分位恰好落在两簇边界（20 个 click 里约 4–6 个落在高簇），所以 PS 整体 p95 在 33–49 ms 间跳动。**该整体 p95 口径对 PS click 双峰不稳定**，建议后续改为多轮中位 / 增大 click 样本权重 / 分位插值或回到分动作 p95（分动作中 Cua 目前仅 click 1.24× ≤1.5×，typeText/uiInvoke/scroll 仍超；hotkey 1.66×）。本阶段不擅自改用户已确认口径，仅如实记录。
- 后台完成占比（观测值）：Electron 40%（click / uiInvoke），未变（Chromium scroll token 不可靠已放弃）。

### 3.2 WinForms 受控目标（Cua，5 类 × 20 次，逐次验收）

| 动作 | 投递 | 验收 | p50 | p95 | 阶段 4 对比 |
|---|---|---|---:|---:|---|
| typeText | background 20/20 | 20/20 | 94.21 ms | 103.70 ms | 96.97 / 108.71 |
| hotkey | foreground 20/20（escalated） | 20/20 | 11.59 ms | 12.46 ms | 12.46 / 14.55 |
| click | background 20/20（token invoke） | 20/20 | **3.64 ms** | **5.07 ms** | 228.86 / 244.73（↓约 50×） |
| uiInvoke | background 20/20 | 20/20 | 4.79 ms | 6.61 ms | 6.62 / 8.18 |
| scroll | background 20/20（token UIA） | 20/20 | 58.33 ms | 59.83 ms | foreground 22.42 / 23.60 |

- WinForms 后台尝试成功率 80/80 = **100%**；回退前台仅 hotkey（20/100 = **20%**，满足 ≤20%；stage 4 为 40%）；整体 p95 95.8 ms（非 PS 对拍目标，仅参考）。
- 修复：初始 500 项列表在第 10 次滚动触底 → 基准目标扩至 5000 项后 20/20 全部生效（非驱动失败）。

## 4. 回归与验证

- `pnpm --config.verify-deps-before-run=false typecheck` ✅（5 个工作区项目）。
- `pnpm --config.verify-deps-before-run=false vitest run apps/desktop/src/main/computer-use packages/agent-core/src/tools/computer-use.test.ts` ✅ 12 文件 / **142** 用例（新增 11 例）。
- `pnpm --config.verify-deps-before-run=false format:check` ✅（全仓）。
- 定向冒烟 `AURORA_SMOKE=1 AURORA_SMOKE_ONLY=3.9` ✅ `SUMMARY 252/252 passed`。
- 本阶段只改 Cua 专用模块（默认 PowerShell 路径不加载 Cua），未重跑全量冒烟 / 截图；如需要可补。

## 5. 未提交改动与后续

- 代码：`apps/desktop/src/main/computer-use/cua-tool-map.ts`、`cua-backend.ts`、`cua-tool-map.test.ts`、`cua-backend.test.ts`。
- 文档 / 计划：`plans/05-optimization.md`、`plans/artifacts/05-optimization-notes.md`、`plans/README.md`、`docs/06-agent-core.md` §28.1、`docs/04-roadmap.md`。
- 均未提交（README §5 需用户明确要求）；阶段 4 文档已提交 `9790735`，未 push。
- 待决策：① 整体 p95 口径受 PS click 双峰影响是否调整（改为多轮中位 / 分动作 / 插值）；② 是否提交阶段 5 改动；③ Chromium 后台 type / hotkey / scroll 在 Cua 0.76.2 内无合规后台路径，是否接受「不支持后台、只记录」或后续引入别的方案（需重新评估边界）。

## 6. 第二轮（2026-12-18）：token 失效回退与 Chromium 后台路径复核

> 分支 `risk/cu-cua-sdk`，基线 HEAD `9790735` + 未提交首轮改动；本轮改动同样**未提交、未 push**。

### 6.1 复核探针（真实 `@trycua/cua-driver@0.76.2` + 临时受控 Electron 目标）

| 探针 | 结果 | 结论 |
|---|---|---|
| `type_text` / `hotkey` / `press_key` 的 x,y「element px action」形式 + `delivery_mode:'background'`（Chrome_WidgetWin_1） | 结构化 `background_unavailable`（event_kind: text_input / key_combo / keystroke），目标状态未变 | x,y 形式不是后台通道；Chromium/Electron 后台 type / hotkey / press 在 0.76.2 内仍无合规路径（与首轮结论一致，「不支持后台、仅记录」） |
| 坐标后台 click vs `element_token` 后台 click（Electron，20 + 20 次交替） | p50 均 53.7 ms、avg 54.6 vs 54.4 ms、max 59.6 vs 60.4 ms | 在 Chromium/Electron 上 token 点击与坐标点击同速（驱动内部 ~50 ms 等待）；token 收益只在 WinForms 类目标（首轮 click 244.7→5.1 ms） |
| 过期 token（再读一次 `get_window_state` 使旧 snapshot 过期 → 用旧 token click） | `isError=true`，文本 `element_token is stale or unknown; call get_window_state again to refresh ...`（无 structured code），耗时 0.5 ms | `mapCuaFailure` 归为 `view_stale` / `E_CU_VIEW_STALE`；**内部复用的 token 失效不能把 VIEW_STALE 抛给没有给过 path 的模型** |
| 越界 token（`s…:999`） | `element_token … is out of range …`，1.1 ms | 同上归 `view_stale` |
| `fast_path`（`set_config fast_path:'on'`） | token click 53.5 ms 不变；坐标 click 182 ms（驱动追加 since 树重读） | 不能用 `fast_path` 降 click 等待，保持默认 `off` |
| Electron 窗口 `agent_cursor` | 关闭后 `get_config` 显示 `enabled:false` | 与首轮一致，overlay 不参与延迟 |

### 6.2 修复：内部 token 失效（`view_stale`）→ 回退坐标路径

- 问题（首轮遗留）：`attemptCoordinateTool` 只对 `needsSnapshot`（补快照）与 `retryForeground`（后台拒绝 → 前台）重试；`click` / `scroll` 命中快照元素后改用内部 `element_token` 时，若界面已变化令 token 失效，驱动的 `element_token is stale or unknown…` 被映射为 `view_stale`，直接抛 `E_CU_VIEW_STALE` 给模型（模型并没有传过 path；`plans/05-optimization.md` O2 要求「失败 / 需刷新快照则回退原坐标路径」）。
- 修复：`attemptCoordinateTool` 的 `buildArgs` 新增第三参 `{ allowToken }`；循环中若本次调用带了 `element_token` 且映射为 `view_stale`，置 `allowToken=false`、通知调用方清掉该窗口的 `snapshotElements`，并在**同投递模式**下按原坐标路径重试一次（不升级前台、不抛 VIEW_STALE）。后续点击直接走坐标，不再提交过期 token（快照几何仍缓存，不额外拉 `get_window_state`）。
- 范围：`cua-backend.ts`（`attemptCoordinateTool` 与 click / scroll 两处 `buildArgs`）；`uiAction` / 模型显式传入的 path 仍按原语义返回 `E_CU_VIEW_STALE`（不变）。
- 测试：`cua-backend.test.ts` +2 例（click / scroll 的 token 失效回退坐标、不抛错、清元素表）；相关 vitest 12 文件 / **144** 用例通过。

### 6.3 回归（2026-12-18）

- `pnpm --config.verify-deps-before-run=false typecheck` ✅（5 个工作区项目）。
- `pnpm --config.verify-deps-before-run=false vitest run apps/desktop/src/main/computer-use packages/agent-core/src/tools/computer-use.test.ts` ✅ 12 文件 / **144** 用例。
- `pnpm --config.verify-deps-before-run=false format:check` ✅。
- 定向冒烟 `AURORA_SMOKE=1 AURORA_SMOKE_ONLY=3.9` ✅ `SUMMARY 252/252 passed`。
- 本轮未重跑基准（修复只影响 token 失效的错误路径，正常路径与首轮一致）；首轮基准数据见 §3。

### 6.4 决策已确认（2026-12-18 用户）

① 整体聚合 p95 口径改为**多轮取中位**（同脚本多轮整体 p95 的 Cua / PowerShell 比值取中位；三轮中位 1.29× ≤ 1.5× 达标；分动作 p95 仅观察）；
② 阶段 5 改动**提交到 `risk/cu-cua-sdk`**（仅本议题文件，不 push）；
③ Chromium 后台 typeText / hotkey / scroll 在 0.76.2 内无合规后台路径（本轮复核 x,y 形式也被拒）→ **接受「不支持后台、仅记录」**（显式前台回退，不计入硬门槛）。
