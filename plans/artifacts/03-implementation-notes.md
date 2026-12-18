# 阶段 3：Cua 后端实现说明（2026-12-16）

- 分支：`risk/cu-cua-sdk`（本目录，HEAD 之前 `8caa796`）
- 本次新增提交（只含本议题文件，未 push、未打 tag、未发布）：
  - `11bb47c refactor(computer-use): 抽出驱动后端接口，行为不变`
  - `183b98f feat(computer-use): 新增 Cua 驱动后端（默认不启用）`
  - `92199cb feat(computer-use): 按配置选择驱动后端`
  - `4c7b20a chore(packaging): 适配 Cua 驱动原生二进制解包`
  - `2dff9d6 fix(computer-use): 按实测校准 Cua 坐标 / 拖拽与打包加载`（阶段 3 实测后的修正提交）
- 用户已确认：docs/09 已有他人 +7 行未提交改动，在现状上追加、提交时只纳入我方新增段落；
  按步骤提交、只 `git add` 本议题文件、不 push。他人改动始终未暂存、未覆盖。
- 阶段 2 文档先行已落地的文件本次未重写：`docs/06 §28.1`、`docs/02`、`docs/07 §7`、`docs/08`（v49）。

## 1. 每步实际改动文件

### 第 1 步：抽出后端接口（纯重构）

- 新增 `apps/desktop/src/main/computer-use/backend.ts`：`ComputerUseBackend` / `ComputerUseGuardProbe` 类型、回执类型、纯辅助（`toCuaWindowPoint` 等不在此文件，见 cua-tool-map）。
- 新增 `apps/desktop/src/main/computer-use/powershell-backend.ts`：薄包装既有 `ComputerUseInputHost`；把旧 port 内的 host op 1:1 迁入（指针落点校验、`withModifiers` key_down→动作→key_up、`window_active` 列表回落、`windowInfo` 异常吞掉语义）；回执不填 `effect` / `note` → 默认模型文案逐字不变。
- 改 `apps/desktop/src/main/computer-use/port.ts`：`host` → `backend`；不再 import `input-host.ts`；鼠标 / 键盘 / 窗口 / UIA 全部走接口；`clearSession` 通知 backend；Cua 独有回执追加 note/notice/log（PowerShell 无字段 → 原样）。
- 改 `apps/desktop/src/main/index.ts`：装配 `PowerShellBackend` 注入 port。
- 验收：typecheck ✅；`vitest run apps/desktop/src/main/computer-use packages/agent-core/src/tools/computer-use.test.ts` 64/64 ✅；定向冒烟 `SUMMARY 251/251 passed`（当时尚未加 v49 断言）。已提交 `11bb47c`。

### 第 2 步：CuaBackend（默认不启用）

- 新增 `apps/desktop/src/main/computer-use/cua-tool-map.ts` + `.test.ts`：
  - 握手校验（0.76.2 / contract 0.9.0 / embedded / 13 个必要工具 + 关键 schema 字段）；
  - 坐标桥 `toCuaWindowPoint`（物理 → 窗口本地 → 截图比例；兼容快照 `windowBounds`）；
  - 滚轮拆分（先竖后横、每步 amount ≤50）；键名 / 修饰键映射（enter→return、esc→escape、control→ctrl…）；
  - `summarizeCuaResult` / `summarizeCuaThrown`（兼容 `callTool` structuredJson 的 snake_case 与 typed action 数值 enum）；
  - `mapCuaFailure` 全表（background_unavailable / background_occluded / screenshot_context_missing / stale / window_not_found / foreground_unavailable / UIPI / InvalidArguments / Shutdown|Transport|Protocol|Worker|RuntimeAlreadyExists|Configuration / 不支持组合 / 未识别异常）；`describeCuaOutcomeNote`、`combineCuaEffects`。
- 新增 `apps/desktop/src/main/computer-use/cua-backend.ts` + `.test.ts`：
  - 动态 `import('@trycua/cua-driver')` → `CuaDriver.create({ embedded: true })`；握手 → `startSession` → `setAgentCursorEnabled(false)`；元数据 / 工具断言失败或超时 → `E_CU_HOST_START_FAILED` / `E_CU_HOST_TIMEOUT`，`onCrash` 一次；
  - 串行队列 + epoch；超时拒绝 pending、迟到结果丢弃；`dispose` 幂等（endSession → shutdown → uniffiDestroy，不阻塞后台）；
  - `callTool` 动作面：click / drag / scroll / type_text / press_key / hotkey / set_value / click(element_token) / bring_to_front / set_window_frame / launch_app / get_cursor_position；默认 background，仅结构化「未发送」的拒绝（background_unavailable / background_occluded / refused+escalation foreground）对同一动作显式 foreground 重试一次；
  - 内部 `get_window_state`（原生分辨率、图丢弃不落盘）满足 screenshot-context；`screenshot_context_missing` 内部补一次快照后重试一次；
  - `type+submit`：Enter 与文本同投递模式；部分成功不重放文本；失败文案说明文本已输入、不要重复输入；
  - `CuaBackend.uiAction` 返回 `{ node?, outcome? }`（接口可在设计草案上微调：为让 invoke/set_value 也携带投递回执/文案）；`uiTree/uiFind/uiAction` 映射 Cua 的 snake_case structuredJson；
  - 守卫探针（静态缺口）：hitTest / windowList / windowActive / windowInfo / windowShow / windowClose / mouseMove / cursorGet(releaseAll 由 guard 提供) 委派注入的 `ComputerUseGuardProbe`；Cua 运行时拒绝绝不转给 PowerShell 输入；
  - `diagnose` 同时报告探针 PowerShell/UIA 与 Cua 握手。
- 新增 `apps/desktop/src/main/computer-use/powershell-backend.test.ts`：对拍旧 host op/payload/回执（8 例）。
- 改 `backend.ts` / `powershell-backend.ts` / `port.ts`：`uiAction` 结果类型微调（见上）、`BackendScrollRequest.positionPointer`（PowerShell 带坐标滚动才 movePointer，保持旧行为）。
- 验收：typecheck ✅；computer-use + agent-core CU 测试 122/122 ✅（后续增至更多）；已提交 `183b98f`。

### 第 3 步：装配与开关

- 共享配置（v49）：
  - `packages/shared/src/config/schema.ts`：`CONFIG_VERSION = 49`；`ComputerUseSchema.backend = z.enum(['powershell','cua']).default('powershell')`（整组仍在 `SETTINGS_READONLY_PREFIXES`，AI 只读）。
  - `packages/shared/src/config/migrations.ts`：`migrateV48ToV49`（已有 computerUse 补 backend；合法值保留；缺失/非法归一 powershell；整组缺失不造对象；幂等），追加 `MIGRATIONS`（49 条）。
  - `packages/shared/src/config/defaults.ts`：`DEFAULT_COMPUTER_USE.backend='powershell'`。
  - `migrations.test.ts` / `schema.test.ts`：v48→v49 默认/保留/归一/缺失/幂等/parse，schema 默认与枚举/只读；三处精确迁移清单补 v48→v49；v44→v45 用例长度 4→5。
- 装配：新增 `apps/desktop/src/main/computer-use/backend-provider.ts` + `.test.ts`：
  - 默认 powershell 直接使用既有后端；`select('cua')` 才懒创建 `CuaBackend`（因此默认永不 import Cua）；
  - `finishSession()` 在会话结束把 Cua 实例退役为异步 `endSession → dispose`，下一次 `select('cua')` 创建新实例并通过 `beforeReady` 等待上一轮清理链；PowerShell 宿主常驻；
  - `diagnose` 失败的 Cua 实例退役不复用；`dispose` 等待 Cua 清理后 `powershell.dispose()`。
- `apps/desktop/src/main/index.ts`：
  - 用 `ComputerUseBackendProvider(powershell: PowerShellBackend(host), createCua: CuaBackend(guard: 同一 powerShellBackend))`；port 注入 provider；
  - `started` 事件按 `settings().computerUse.backend` `select` 并预热 `ensureReady()`，日志记录 `Computer Use 后端已选择 {"backend":"powershell"}`；Cua `ensureReady` 就绪日志记版本 / 契约 / 工具数；
  - Cua `onCrash` → 记录 warn + `service.notice` 可读提示 + `service.fail(reason)`（失败关闭，不自动回落 PowerShell）；
  - `onStopped` → `port.clearSession` + `backendProvider.finishSession()`；退出 `shutdown()` await provider.dispose()；
  - IPC `diagnose` 形状不变：helperReady 需探针与 Cua 都就绪；Cua 诊断 session 若不在授权会话内用完即 `finishSession` 回收。
- `service.ts`：会话 `start` 记录锁定的 `backend`；`reconfigure` 发现 backend 变化 → `stop('settings')`（与关闭总开关同路径；未授权时只改配置）；`stop` 清空。
- 设置页：`ComputerUsePage.vue` 「总开关与前提」组新增 `<select data-field="computer-use.backend">`「驱动后端」：PowerShell（默认）/ Cua Driver SDK（实验），hint「会话开始时生效；切换会结束当前 Computer Use 会话」；走既有 `settingsStore.update`，不改 IPC。
- 冒烟：`smoke.ts` 3.9 新增轻量断言「Computer Use 默认后端为 powershell（v49）」（不加对话链路、不动 `smoke-llm.ts` 计数寻址）。
- 截图探针：`index.ts` `settings-computer-use` 的 fields 列表加入 `computer-use.backend`。
- `classification.test.ts` 的手写配置 fixture 补 `backend: 'powershell'`。
- 验收：typecheck ✅；相关单测 401/401 ✅；定向冒烟（首次 251/252：无关的插件存储 `EPERM rename storage.json.tmp` 瞬态故障；立即重跑 `SUMMARY 252/252 passed`，新增后端断言 PASS）；定向截图 `settings-computer-use` `report.json` checks ok=true, missing=[]。已提交 `92199cb`。

### 第 4 步：打包配置 / 许可 / 依赖

- `apps/desktop/package.json` + `pnpm-lock.yaml`：`@trycua/cua-driver: 0.76.2`（精确版本；含可选原生包与 `@ubjs/*` 锁定）。
- 新增 `apps/desktop/resources/licenses/`：
  - `cua-driver-MIT.txt`（上游 `LICENSE.md` 原文，Copyright (c) 2025 Cua AI, Inc.）
  - `cua-node-runtime-NOTICE.md`（从 `@trycua/cua-driver-win32-x64-msvc@0.76.2` 原样复制，不改）
  - `ubjs-MPL-2.0.txt`（Mozilla MPL 2.0 原文）
- `apps/desktop/electron-builder.yml`：extraResources 带三份许可到 `resources/licenses/`；`asarUnpack` **最终为** `@trycua/cua-driver/**`、`@trycua/cua-driver-win32-x64-msvc/**`、`@ubjs/**`（V13 修正，见 §2 偏离）。
- `docs/09-packaging-release.md`：只追加本议题段落（先在阶段 3 初稿写"JS 留 asar"，V13 后修正为 JS 也解包 + 打包态从 asar.unpacked 动态 import 的原因与数据）。他人 +7 行发布顺序说明保持未暂存、原文不动；我方段落分别经 blob 暂存，不把他人 hunk 纳入提交。
- 产物目录：`apps/desktop/release/alt-step3-cua/win-unpacked`（`--dir` 未签名目录包，未覆盖既有 `release/win-unpacked`）。
- 验收：`electron-builder --dir --win --publish never --config.directories.output=release/alt-step3-cua` ✅；typecheck/format ✅。已提交 `4c7b20a` + 修正 `2dff9d6`。

## 2. 相对设计的偏离 / 实测修正（以证据为准）

1. **接口微调（设计草案允许）**：
   - `BackendScrollRequest.positionPointer?: boolean`：PowerShell 旧行为「带坐标滚动才先 mouse_move，不带坐标不额外 movePointer」；Cua 不需要。
   - `ComputerUseBackend.uiAction` 返回 `{ node?: BackendUiNode; outcome?: BackendActionOutcome }`：让 invoke/set_value 的 Cua 投递回执（后台/前台回退、unverifiable 提示）也能到 port 文案；PowerShell 返回 `{ node }`，旧文案不变。
   - 新增 `ComputerUseBackend.clearSession?()`（port `clearSession` 调它清 Cua 快照缓存）。
2. **快照几何 / 坐标桥（V4/V7 实测修正）**：
   - Cua `get_window_state` structuredJson 是 **snake_case**（`element_token` / `automation_id` / `frame` / `screenshot_width` / `window_bounds`…），已按实际格式读取；
   - **Cua `window_bounds` 与 PowerShell 探针 `GetWindowRect` 不一致**：受控 Electron 窗口 150% DPI 实测探针 `(330,240,1383×1023)`，Cua `(339,240,1365×1014)`（DWM 透明边框约 9px）。坐标桥改为用快照返回的 Cua `window_bounds` 作原点/基准（快照缺失才回落探针 bounds），并在 `windowMove` 用两套矩形的内缩差（左/上/右/下）换算 `set_window_frame` 的目标矩形；移动后清该窗口快照缓存。实测按钮中心点击、textarea 聚焦、拖拽、窗口移动/还原全部落点正确。
   - 元素 `frame` 是**屏幕物理坐标**（与既有 port 的 `physicalToImage` 口径一致）；`screenshot_frame` 才是窗口本地截图像素（未使用）。实测 CSS 160×48 @150% → frame 240×72。
   - Cua `get_cursor_position` 与 PowerShell 物理指针同值（V4：实测多组完全相等），保留 Cua 光标读取，不回落探针。
3. **`truncated` 透传口径**：0.76.2 在走查预算边界出现 `elements_complete=false` 但 `truncated=false`、节点齐全；后端只认 `truncated === true`（不把 `elements_complete=false` 当截断）。
4. **Chromium/Electron 目标的 drag 特例（V7 实测）**：
   - 实测 `background drag` 在 `Chrome_WidgetWin_1` 上：目标被遮挡时返回 `background_occluded`（effect refused / escalation foreground）→ 映射表已按「未发送后台拒绝」允许显式 foreground 一次（单测覆盖）；
   - 目标未被遮挡（甚至前台）时却返回 `effect: unverifiable`「drag was posted but no drop was confirmed」，而页面**没有**收到 mousedown/mouseup（posted 事件被 Chromium 丢弃）。按设计 `unverifiable` 不重试；若坚持默认 background，Chromium 拖拽能力实际不可用。
   - **改为**：`CuaBackend.drag` 对 `className` 匹配 `Chrome_WidgetWin_1|chromium|electron` 的目标**直接**发一次 `delivery_mode:"foreground"`（仍走 Cua `drag`，不是对 unverifiable 的隐式重试，也不重放；不改为 PowerShell 回退）；其它目标仍默认 background，再按结构化拒绝回退一次。回执 `escalated` 不置位，文案写「前台投递（真实指针会移动）」。实测 foreground drag 页面状态：mousedown/up 与 mousemove 次数增加（25→26 down，21→41 move）。
   - 这是相对「所有输入一律先 background」的唯一 op 特例，阶段 4 可复评其他 Chromium/Electron 手势。
5. **V13 打包（设计 §2.9 预留的待验证分支）**：
   - 初次 `--dir` 打包后用打包资源实测：从 `app.asar/.../cua-driver/dist/index.js` 动态 import 时 JS 读到，但原生 runtime 按 `import.meta.url` 拼出 `...\app.asar\node_modules\@trycua\cua-driver-win32-x64-msvc\cua_driver_sdk.dll` → OS 无法 dlopen（os error 126）。只把 `.dll/.node` 放 asarUnpack 不够。
   - **改为**：`asarUnpack` 同时解包 `@trycua/cua-driver/**` 与 `@ubjs/**`；`CuaBackend.loadDriverModule` 在 `process.resourcesPath` 下存在 `app.asar.unpacked/node_modules/@trycua/cua-driver/dist/index.js` 时用 `pathToFileURL(...).href` 动态 import 真实路径（开发态仍走包名 `import('@trycua/cua-driver')`）。实测从该真实路径加载：Electron 44.11.3 import 52–99ms、create ~10–11ms、metadata 0.76.2 / contract 0.9.0 / embedded true、61 工具、会话 / 关闭 overlay / get_cursor_position 通过。
   - 依据此结果修正 docs/09 段落（原先「JS 留 asar」的初稿描述被替换）。
6. **会话生命周期实现**：`computerUse.backend` 的锁定判定放在 `service.ts`（`sessionBackend`），后端实例选择/回收由 `ComputerUseBackendProvider` 承担（设计只指定语义，未指定类名）。`started` 事件预热当前后端；Cua 会话结束即 `endSession + dispose`，下次新建实例（SDK shutdown 后不可复用），下一次 `ensureReady` 通过 `beforeReady` 等上一轮清理链。

## 3. 阶段 3 验收结果（本机实测，2026-12-16）

环境：Windows 11 build 26300 x64，单显示器 2560×1600 @150%，Electron 44.11.3，Node 24.15.0（Electron 内置 Node 24.22.2）。
注意：本会话环境带有 `ELECTRON_RUN_AS_NODE=1`；跑 Electron / 发起的子 Electron 时用 Node 启动器在子进程环境里 `delete process.env.ELECTRON_RUN_AS_NODE`（不改产品代码、不改系统环境）。

| 检查 | 结果 |
| --- | --- |
| `pnpm typecheck` | ✅ 5 个工作区项目全绿 |
| `pnpm test`（全量单测） | ✅ 252 文件 / 3613 用例全绿（基线 248/3541；新增 Cua 映射 23、CuaBackend 32、PowerShellBackend 8、BackendProvider 3、service +1、shared config 等） |
| `pnpm format:check` | ✅ |
| `pnpm verify`（真实磁盘配置层） | ✅ 26/26（config.version=49，迁移链 count=49/49） |
| 定向冒烟 `AURORA_SMOKE_ONLY=3.9` | ✅ `SUMMARY 252/252 passed`（含新增「Computer Use 默认后端为 powershell（v49）」；之前一次 251/252 为无关插件 storage.json.tmp EPERM 瞬态，立即重跑全绿） |
| 全量冒烟（`AURORA_SMOKE=1`） | ✅ `SUMMARY 314/314 passed`（默认 powershell 路径，含 6 条 Computer Use 断言） |
| 定向截图 `AURORA_CAPTURE_WINDOWS=settings AURORA_CAPTURE_ONLY=settings-computer-use` | ✅ 1 check `ok=true, missing=[], title="Computer Use"`；输出临时目录 `D:\Temp\aurora-capture-step3-003854` |
| 构建 `pnpm --filter @aurora/desktop build` | ✅；产物内两处动态 `import(...)` 保留（字面量与 `pathToFileURL(unpackedEntry).href`） |
| 打包 `electron-builder --dir` | ✅ `apps/desktop/release/alt-step3-cua/win-unpacked`；app.asar.unpacked 含 Cua JS/native 与 @ubjs；licenses 3 份在位 |

### V1–V14 逐项

| 编号 | 结果 | 证据 / 说明 |
| --- | --- | --- |
| V1 | ✅ 通过 | 临时 Electron 主进程探针（`node_modules/electron/dist/electron.exe` 44.11.3，脚本已清理）：`await import('@trycua/cua-driver')` 47.4ms、`create({embedded:true})` 44.4ms、metadata `0.76.2` / contract `0.9.0` / embedded true、61 工具；启动前后 `cua-driver.exe` 进程数 0。 |
| V2 | ✅ 通过（间接 + 单测） | `backend-provider.test.ts` 断言默认 `select('powershell')` 不调 `createCua`；全量冒烟日志 `Computer Use 后端已选择 {"backend":"powershell"}` 且宿主就绪；未额外对运行中进程做 DLL 模块列表采样（不作为独立证据）。 |
| V3 | ✅ 通过 | 受控 Electron 窗口 live：握手即 `setAgentCursorEnabled(false)`；动作前后探针窗口列表无新增标题、无 `cua/overlay/cursor` 标题；`cua-driver.exe` 进程 0；CuaBackend 不调 move_cursor / agent cursor 工具。 |
| V4 | ✅ 通过（单屏高 DPI） | Cua `get_cursor_position` 与 PowerShell 物理光标多组相等；坐标点击 / 拖拽 / 滚轮在 150% DPI 下状态确认（用 Cua `window_bounds` 修正 DWM 边框差后）；截图 1363×1012 vs bounds 1365×1014 的缩放已计入。**多显示器未测（本机单屏）**。 |
| V5 | ✅ 通过（Chromium/Electron 实测） | text / hotkey / scroll / 带修饰键 click 在受控 Electron 窗口 background 被结构化拒绝 → 显式 foreground 重试一次成功；`unverifiable` 不重试；type+submit 文字升级后 Enter 直接 foreground；文字后台成功时 Enter 仅升级 Enter（delivery=mixed）；不重放已成功段；drag 特例见 §2.4（occluded 走结构化回退，未遮挡 Chromium 直接 foreground）。 |
| V6 | ✅ 通过 | 实测 click / invoke / set_value / type_text / hotkey / scroll / drag 回执多为 `effect: unverifiable`；文案为「动作已发送，但驱动无法确认生效…请先 computer_screenshot 验收…不要重复同一动作」，不写已确认成功；`escalated` 仅真实回退时置位。 |
| V7 | ✅ 部分通过 | uiTree（35 节点，chrome 角色 / name / automationId / frame 正确）、uiFind 按 name+role 过滤、invoke（按钮 clicks 增加）、set_value（textarea 值变为 seed-value）、坐标点击、scroll（列表 scrollTop>0）、windowActivate（activated=true 且探针前台为目标）、windowMove（探针回读 = 请求矩形，还原成功）、appLaunch（找到新窗口 id `1051958` 标题 `Aurora CU Live Test`，windowClose 关闭）。**未 live 验证**：expand / collapse / select / focus 仅在有缓存 actions 声明时走 click(action) 等价路径（单测），真实 UIA 上未跑；UI 树 timeout 默认 1000ms 下 `elements_complete=false` 但节点齐全（已按 truncated 透传处理）。 |
| V8 | ✅ 单测 + 部分 live | hit_test / window_list / window_info / window_active / window_show / window_close / mouse_move / release_all 由同一 PowerShellBackend 探针承担，单测对拍 op/payload/回退；live 中探针窗口列表/回读/关闭/启动检测均正常；未对每个字段做逐一两端值对拍（阶段 4 可补）。 |
| V9 | ✅ 单测（fake）/ 部分 live | 超时 → `E_CU_HOST_TIMEOUT`、两个并发调用都被拒且第二个未到 driver、`onCrash` 一次、迟到 90ms 结果不改变状态；未知异常 / InvalidArguments → 失败关闭；`dispose` 幂等；live 连续 3 个测试各自 create/dispose 成功。**原生 panic / 访问违例会终止 Electron 主进程的固有风险仍未构造/无法捕获（阶段 4 记录）**。 |
| V10 | ⬜ 未验证 | 提权（管理员）目标 / UIPI 需启动 elevated Notepad（UAC），未在未获用户明确同意下做；映射表已按 `foreground_unavailable` / UIPI 类文本 → `E_CU_INPUT_BLOCKED`，待阶段 4 经用户同意验证。 |
| V11 | ⬜ 未验证 | 本机单显示器，无第二屏；代码只发送窗口目标，不主动走 `ActionTarget.Desktop`（非主屏 desktop 限制未触发）。 |
| V12 | ✅ 大部分通过 | live：Unicode 中英文 ✓、`type_text literal:true`、`ctrl+a` 全选、Enter 提交后值 `替换 ✓ 文本\n` 且只出现一次、Escape 产生 Escape keydown、click modifier(ctrl) 走 foreground、scroll 走 foreground；scroll + modifiers 本地显式 `E_CU_BACKEND_UNSUPPORTED`（单测，未发 driver）；**drag modifier 未 live 测**；输入 delay_ms 上限 200 已在单测。 |
| V13 | ✅ 打包/加载探针通过；完整打包主进程 UI 流程未驱动 | `--dir` 产物：`app.asar.unpacked` 含 `@trycua/cua-driver`（716,768 B）、`@trycua/cua-driver-win32-x64-msvc`（29,215,196 B）、`@ubjs/core`、`@ubjs/node`、`@ubjs/node-win32-x64-msvc`；Cua 相关解包合计 **30,643,555 B ≈ 29.22 MiB**；`licenses/` 三份在位。从打包的 asar.unpacked 真实 entry 用 Electron 44.11.3 直接 import 成功（见 §2.5）。**未**启动打包版 Aurora 主进程切 `backend=cua` 走完整授权链路；安装包压缩增量 / Defender 扫描留阶段 4。 |
| V14 | ✅ 迁移单测；旧版回读未执行 | v48→v49 默认/保留/归一/缺失/幂等/parse 全绿；service 单测验证会话中改 backend → stop('settings')、下次按新配置；provider 单测验证清理串行；**旧 v48 程序读 v49 配置**需旧版本 executable/代码，未在不动他人改动的前提下切回验证（代码上有既有高版本宽容路径），阶段 4 可按需验证。 |

## 4. 已知限制 / 待阶段 4 验证项

- 受控 Electron 窗口上 Cua 对 click / type / hotkey / scroll / drag 的成功回执基本为 `effect: unverifiable`；按设计需要模型每轮截图验收，阶段 4 的「后台成功率 / 已确认率」要区分「状态实际变化」与「驱动 confirmed」。文案已如实提示，不会误报已确认。
- Chromium/Electron 拖拽采用直接 foreground 特例（§2.4）；其它应用（WinUI / Win32）上的后台拖拽、标题栏拖拽、跨窗口拖拽未实测。
- `uiAction` 的 expand/collapse/select/focus 依赖元素 `actions` 声明并经 `click(action=...)`；真实应用上是否被 0.76.2 接受未验证（invoke/set_value 已实测）；若 upstream 拒绝，按设计应整组 ui_* 回探针或显式 `E_CU_BACKEND_UNSUPPORTED`。
- `windowMove` 的 DWM 内缩换算依赖内部快照返回 `window_bounds`；拿不到时退回直接传坐标（旧路径）；最大化窗口的 `set_window_frame` 行为未单独测。
- `appLaunch` 实际用 Cua `launch_app` 启动 + PowerShell probe `window_list` 做 5s 新窗口检测（与设计一致）；实测参数传递（Electron exe + app 目录）成功；单实例应用 / 已有快速启动器等场景未测。
- 后台 `get_window_state` 的默认 `timeout_ms` 1000ms 对 Electron 无障碍树可能接近边界（实测 walk_elapsed_ms 975ms、elements_complete=false 但节点齐全）；`uiTree/uiFind` 未暴露 timeout 参数，阶段 4 可评估是否调大 / 传给 driver。
- 同进程原生崩溃 / panic 无法在应用内恢复（路径 A 已接受代价，R16 仍在）；V9 只覆盖可捕获的 Promise 拒绝 / 超时。
- V10 提权、V11 多屏、V13 完整打包主 UI 流程、V14 旧版回读：见上表未验证。
- 未 push、未打 tag、未发布；`docs/09` 他人 +7 行仍为未暂存改动；其他他人改动未触碰；`plans/` 的阶段 0/1 未跟踪文件维持原状。

## 5. 关键实测日志摘要（脱敏）

- V1：`electron 44.11.3`, import 47.4ms, create 44.4ms, metadata `{driverVersion:"0.76.2",contractVersion:"0.9.0",embedded:true}`, toolCount 61, cuaProcesses 0/0/0。
- V13（修正后）：import 51.8ms（首次 99.3ms）, create 11.2ms（首次 10.3ms）, metadata 同上, toolCount 61, cursorOk true；首次失败原文：`library open failed: ...\app.asar\node_modules\@trycua\cua-driver-win32-x64-msvc\cua_driver_sdk.dll: ... os error 126` → 解包 + 真实路径 import 后通过。
- live（受控 Electron 测试窗口，标题 `Aurora CU Live Test`，CSS 160×48 button @150% → frame 240×72）：
  - cursor Cua == PS：`{x:1061,y:788}`、`{x:1546,y:385}`、`{x:2045,y:876}` 等多次完全相等；
  - invoke clicks +1；坐标 click clicks +1；set_value → state.value `seed-value`；scroll → scrollTop 878→1181；type `Hi 世界 ✓` → `seed-valueHi 世界 ✓`（inputEvents 7）；ctrl+a 后 type `替换 ✓ 文本` + Enter → value `替换 ✓ 文本\n` 且仅 1 次；Escape keydown `Escape`；drag（foreground 特例）down 25→26、moves 21→41；windowActivate `{activated:true}`；windowMove probe 回读 `(369,276,1401×1032)` = 请求（原 `(345,258)`），还原成功；appLaunch 新窗口 id `1051958` 标题 `Aurora CU Live Test`；动作后新窗口标题 `[]`、cuaDriverProcessLines `[]`。
- 测试脚本与探针均为临时文件，已从 `apps/desktop/out/` 与 `src` 清理；实际产物只有本文件、README 更新与 5 个提交。
