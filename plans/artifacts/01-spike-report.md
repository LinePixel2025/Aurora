# 阶段 1 Spike 报告：Cua Driver 独立验证（2026-12-15）

> 执行者：本会话（阶段 1）。工作位置 `D:\AICOP\Projects\Aurora`；**未改仓库任何代码**；14 个他人未提交改动未触碰。
> 产出：本报告 + `01-spike-results.jsonl`（脱敏动作记录）+ `plans/README.md` 回写。

## 1. 结论与 Go / No-Go 建议

**结论：有条件 Go（进入阶段 2 设计），把 Cua Driver 当「可选后端」接入；但「后台操作不抢焦点、不动真实指针」只在 UIA 可表达的应用上成立（WinUI 3 / 工具窗口 / 浏览器外壳元素），Chromium / Electron 的网页内容走后台会被明确拒绝，必须保留 Aurora 的前台回退路径。**

三条理由：

1. **驱动在本机可用、形态健康**：npm 包（`@trycua/cua-driver@0.76.2`）进程内加载 8 ms、无子进程、61 个工具；独立 CLI（0.73.7，用户批准安装）`call` 走命名管道可用。UIA 控件树 / 窗口枚举 / 截图 / 后台 UIA 点击 / 后台坐标点击 / 后台文本输入（WinUI3）全部有实测成功路径。
2. **后台能力边界清楚且「显式拒绝」**：Chromium / Electron 窗口上的 `type_text` / `hotkey` / `press_key` / `scroll` 返回结构化 `background_unavailable`（带 `escalation.recommended=foreground`），不静默失败、不偷偷抢焦点；`click`（坐标）在 Edge 网页上却成功生效。UIA 元素点击在四类应用全部成功。Aurora 现有的前台回退（SendInput）+ 截图验收循环仍然是必需的。
3. **需要纳入阶段 2 设计的风险点**：Chromium 窗口在**被遮挡**时窗口截图是纯灰黑图（前台时正常）；前台回退会真实移动指针到目标再**移回原位置**、短暂切换前台再恢复；Spike 的 PS 宿主对照实验里还发现 Aurora 现有 `window_activate` 在记事本 / Edge 新窗口上出现**窗口被隐藏**（`IsWindowVisible=False`，句柄仍在）的异常（见 §4，复现 ≥2 次，根因未定位）。「后台成功率 ≥90%」这一门槛取决于目标应用分布，**不是四类应用普遍成立**。

## 2. 环境与版本

- Windows 11 家庭版 build 26300 x64，单显示器 **2560×1600 @150%**（DIP 1707×1067，`scale_factor=1.5`）；当前用户非管理员（`LAPTOP-80416RFF\22798`）。
- Node v24.15.0、pnpm 11.15.1、PowerShell 7.6.11。
- **路径 A（零系统安装）**：`%TEMP%\aurora-cu-spike` 下 `npm i @trycua/cua-driver@0.76.2`（`node_modules\@trycua\cua-driver` + `@trycua/cua-driver-win32-x64-msvc` + `@ubjs/*`）。
  - `metadata`: `driverVersion 0.76.2` / `contractVersion 0.9.0` / `mcpProtocolVersion 2025-06-18` / `embedded:true`（无子进程）/ `listToolsJson` 61 个工具。
  - 体积：`@trycua/*` 26 个文件 **28.9 MB**；`cua_driver_sdk.dll` **28,576,080 B**、`cua_driver_node_runtime.node` 637,776 B、`cua_driver_sdk.js` 399 KB、契约 d.ts 等。
  - 加载（`CuaDriver.create`）**8 ms**；`shutdown()` 后调用抛 `DriverError.Shutdown`，二次 `shutdown()` 幂等。
- **路径 B（用户已批准系统级安装）**：下载 `https://cua.ai/driver/install.ps1`（SHA256 `739259A7…6911A`，2183 行）审阅后以 `-NoAutoStart` 执行；GitHub 直连过慢（~24 KB/s），经 `CUA_DRIVER_RS_DOWNLOAD_BASE_URL=https://gh-proxy.com/https://github.com/trycua/cua/releases/download` 镜像下载；脚本自验 **SHA256SUMS + Authenticode 通过**。
  - 安装：`%LOCALAPPDATA%\Programs\Cua\cua-driver\bin`（junction）→ `%USERPROFILE%\.cua-driver\packages\releases\0.73.7-x86_64-pc-windows-msvc\`；免管理员（目录 junction，无需 Developer Mode）。
  - 文件：`cua-driver.exe` 33,989,968 B（sha256 `343D6E76…E185042`，Authenticode Valid，CN=Cua AI, Inc.）；`cua-driver-uia.exe` 22,693,200 B（sha256 `66FE3EF9…AD802E8D`，Valid）；`cua-cursor-theme.exe` 1,824,080 B（Valid）。
  - 副作用：安装器把 bin 目录加进 **User PATH**；**遥测默认开启**（已执行 `cua-driver telemetry disable`）；默认 `-AutoStart` 会注册登录计划任务（本次 `-NoAutoStart` 未注册）；安装后自检（「Cua Driver read your screen / moved its own pointer」）**启动并遗留了一个 `cua-driver.exe serve` 守护进程（pid 22516）**，并创建全屏覆盖窗口 `Cua.AgentCursorOverlay.default`（2560×1600，onScreen）。
  - CLI `status`：`permission mode: standard (built_in_default)`；user/managed policy 均 `configured=false`；`authorization host: unavailable`；`capability manifest: configured=false`。
  - 版本不一致：CLI **0.73.7**（独立安装） vs npm SDK **0.76.2**（同一个仓库发行线不同 tag）。

## 3. 测试矩阵结果表

坐标单位实测：**窗口本地「截图 px」= 物理像素**，与 `listWindows` 的 bounds 同一空间；Chromium 页面 CSS px × 1.5 + 窗口内容偏移 = 窗口本地 px（Edge 用红点质心 (67,589) 验证）。整屏 `getDesktopState` 截图 **2560×1600 物理像素**，88 ms，`scale_factor 1.5`。

标记：✅ 成功且应用状态确认；✗ 拒绝/无效；△ 有响应但效果未确认；— 未测。

### 3.1 记事本（Win11 记事本 = MSIX 打包 WinUI 3，`WindowsApps\Microsoft.WindowsNotepad_11.2609.11.0_x64…\Notepad.exe`；pid 7224，window 9307802，窗口截图 1382×917，UIA 57 元素）

注意：Win11 的「记事本」不是经典 Win32 RichEdit 记事本；测试用的是临时文件 `D:\Temp\aurora-cu-spike\ws\note.txt`（启动时被并入用户会话恢复的窗口，含用户自己的未保存标签——未触碰它们的文本）。

| 动作 | 模式 | 结果 | 指针移动 | 前台变化 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| UIA 元素点击对话框「否」按钮 | background | ✅ 对话框关闭（`Performed UIA Invoke on [5] (screen (878,623))`） | 否 | 否 | 31 ms |
| `type_text` 17 字符（含中文 / Ω≈ç√） | background（PostMessage WM_CHAR） | ✅ `doc.value` 实际变化；驱动自报 `effect: unverifiable / delivery_failed`（读不回焦点字段） | 否 | 否 | 125 ms |
| `press_key end` 后 `type_text "!!"` | background（PostMessage） | ✅ 追加到文档末尾（`…spike notepad file!!`） | 否 | 否 | 7 ms / 约 104 ms* |
| `hotkey ctrl+a` / `ctrl+v` | background | ✗ 结构化拒绝 `background_unavailable`：cause `no UIA AcceleratorKey or (Ctrl+X)-style name hint matches ctrl+a (scanned 59 element(s)); Posted WM_KEYDOWN/UP is ignored by this target`，建议 foreground | 否 | 否 | 41–53 ms |
| `hotkey ctrl+a` | foreground（SendInput） | ✅ 选中全部（后续 ctrl+v 替换成功） | 否 | 短暂切换后恢复：首次 **1564 ms**，之后 50/64 ms，切换持续约 17–78 ms（watcher） | 1564 / 50 / 64 ms |
| 剪贴板写入 + `hotkey ctrl+a` + `ctrl+v` | foreground | ✅ 文档被替换为 `粘贴Paste✓-clip`（13 字符） | 否 | 同上 | 5 / 43 / 40 ms† |
| foreground `ctrl+a` 后接 **background** `type_text` | 混合 | ✗ 未替换（选择状态丢失/后台输入未生效）→ **前后台模式不可混用** | 否 | — | 约 167 ms* |
| 坐标点击（窗口本地 (42,132)，文档区内） | background（posted click） | ✅ 插入点移到点击处：`粘|贴…` → `粘ABC贴…` | 否 | 否 | 121 ms |
| 拖拽 / 滚轮 | — | — 未测 | | | |

\* 该行 `runAction` 内部含 `sleep`（300–500 ms）等待，表中为扣除后的纯动作耗时近似。 † 同一 runAction 记录里含等待。

### 3.2 计算器（WinUI 3 / UWP，`ApplicationFrameHost.exe` 托管；pid 652，window 5900408，截图 482×799，UIA 42 元素）

| 动作 | 模式 | 结果 | 指针移动 | 前台变化 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| UIA 元素点击 `num7Button` → `multiplyButton` → `num8Button` → `equalButton` | background（UIA Invoke） | ✅ 显示 `7` → `8` → **`56`**（7×8=56） | 否（4 次均无） | 否 | 17 / 17 / 9 / 13 ms |
| `press_key 5` | background（PostMessage） | ✗ 无效果（返回 `Sent 5 to pid 652 via PostMessage (not verified)`，显示仍 56） | 否 | 否 | 6 ms |
| 坐标点击 / 拖拽 / 滚轮 / 前台回退 | — | — 未测（元素点击已覆盖动作） | | | |

### 3.3 VS Code（Electron；`E:\Microsoft VS Code\Code.exe`，隔离 `--user-data-dir=D:\Temp\aurora-cu-spike\vscode-profile`；pid 35848，window 5767194，窗口截图 2163×1354，UIA 184 元素）

| 动作 | 模式 | 结果 | 指针移动 | 前台变化 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| UIA 树可读性 | 只读 | 菜单栏 `File/Edit/…`、TabItem、Dialog 可读；**Monaco 编辑器不可读**（Edit 元素 label=`The editor is not accessible at this time`） | — | — | — |
| 元素点击「Continue without Signing In」→「Get Started」 | background（posted click on Chromium element） | ✅ 弹窗推进并关闭（`Posted click on Chromium element [181] at screen (1816,1178) (background, no foreground swap)`） | 否 | 否 | 72 / 71 ms |
| 元素点击菜单 `File` → `New Text File` | background | ✅ 菜单展开（26 项）→ 标题变 `Untitled-1 - ws - Visual Studio Code` | 否 | 否 | 84 / 61 ms |
| `type_text` | background | ✗ `background_unavailable`（`target_class: Chrome_WidgetWin_1`，`event_kind: text_input`，建议 foreground） | 否 | 否 | 8 ms |
| `hotkey ctrl+n` | background | ✗ `background_unavailable`（`key_combo`） | 否 | 否 | 2 ms |
| `type_text`「hello vscode 世界」 | foreground（SendInput） | ✅ 标题变 `● hello vscode 世界 • Untitled-1 - ws - Visual Studio Code` | 否 | 短暂切换后恢复 | 18 ms |
| `hotkey ctrl+n` | foreground | △ 返回已发送（55 ms），标题未变、未新建文件（原因未定位） | 否 | 短暂切换（watcher 2 条） | 55 ms |
| 拖拽 / 滚轮 | — | — 未测 | | | |

### 3.4 Edge（Chromium；`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`，隔离 `--user-data-dir=D:\Temp\aurora-cu-spike\edge-profile`；pid 18304，window 200596，窗口截图 1555×1489；测试页 `file:///D:/Temp/aurora-cu-spike/cu-test.html` 把事件写进 `document.title` 供外部读取）

| 动作 | 模式 | 结果 | 指针移动 | 前台变化 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| UIA 树 | 只读 | 仅浏览器外壳 **26 元素**（最小化/最大化/关闭/地址栏/标签/收藏夹栏），**无网页内容** | — | — | — |
| 窗口截图（窗口被遮挡） | — | ✗ 页面区域整块纯灰（黑图），尽管页面已加载执行 | — | — | — |
| 窗口截图（窗口前台） | — | ✅ 页面内容清晰；尺寸 1555×1489（物理 px） | — | — | — |
| 整屏 `getDesktopState` | — | ✅ 2560×1600 PNG，`scale_factor 1.5` | — | — | 88 ms |
| 坐标点击按钮（本地 (256,408)，由截图+页面矩形换算） | background（posted click） | ✅ title 状态 `clicks` 1→2（`Posted click to Chromium pid 18304 at (281,424) (background, no foreground swap)`）；不抢前台不动指针 | 否 | 否 | 76 / 60 ms |
| 坐标点击输入框 | background | △ 返回 posted（60 ms）；是否聚焦未能确认（后续后台输入被拒） | 否 | 否 | 60 ms |
| `type_text` | background | ✗ `background_unavailable`（`Chrome_WidgetWin_1`，`text_input`） | 否 | 否 | 11 ms |
| `hotkey` / `press_key` | background | ✗ `background_unavailable`（`key_combo` 2 ms / `keystroke` 0 ms） | 否 | 否 | 2 / 0 ms |
| `scroll` | background | ✗ `background_unavailable`（`mouse_scroll`，1 ms） | 否 | 否 | 1 ms |
| 前台点击输入框 + `type_text "hi 世界"` | foreground（SendInput） | ✅ title `input` 字段 = `hi 世界` | **是**（watcher：805,6 → 133,241 → 805,6，动作后**移回原处**） | 目标已在前台（无变化） | 131 ms / 72 ms |
| 前台点击按钮 / textarea + 输入 `ta-text` | foreground | ✅ `clicks`+1；`ta=ta-text` | 是（移回） | 同上 | 127 / 124 / 40 ms |
| 前台拖拽（红点 (67,589) → (300,650)，400 ms/20 步） | foreground | ✅ title `drag=20`、`down=2` | 是（沿路径移动后移回） | 同上 | 465 ms |
| 前台滚轮（列表区 (271,949) down×5 行） | foreground | ✅ title `scroll=660` | 是（移回） | 同上 | 22 ms |
| 坐标点击无同会话快照 | — | ✗ `screenshot_context_missing`（reason `window_never_read`，isError） | — | — | 19 ms |

### 3.5 横切发现

- 坐标类动作（click/scroll/drag）**必须在同一会话先 `get_window_state`** 拿到该窗口的快照，否则 `screenshot_context_missing`（「No screenshot of window … in this session…」）。元素 token 绑定 snapshot（如 `s00000001:5`），新快照后需重取。
- 驱动几乎总是返回 `effect: unverifiable` /「Sent, effect not verified」——**需要 Aurora 自己读应用状态确认**（与现有「截图验收」循环一致）；不能把返回 ok 当成功。
- 后台 `type_text` 在 WinUI 3 上虽「unverifiable」但实际落入文档（Notepad 文档值实测变化）；在 Chromium/Electron 上则直接拒绝。
- 驱动进程模型：SDK 进程内（`embedded:true`，无子进程）；独立 `cua-driver.exe serve` 守护进程只在走 CLI/MCP 时存在（安装器自检留下一个，见 §2）。
- SDK 调用没有产生额外的 overlay 窗口（`listWindows` 里只有 daemon pid 22516 的 `Cua.AgentCursorOverlay.default`）。

## 4. 与现有 PowerShell 宿主的对照表

**PS 宿主**：从 `apps/desktop/src/main/computer-use/win-host-script.ts` 提取 `windowsComputerUseHostScript()` 生成 `win-host.ps1`（37,425 字符，与主进程同一份源码），用 `pwsh -NoProfile -NonInteractive -ExecutionPolicy Bypass -Sta -File` 启动，经 NDJSON（`{id, op, …}` → `AURORA_CU|{…}`）驱动。
测量口径：同一 watcher（20 ms 轮询 `GetCursorPos` + `GetForegroundWindow`）；耗时为 op 往返（`runAction` 含 180–220 ms 结束等待的 settle 不计入 durMs）。PS 的 click 本身不移动指针，Aurora 真实流程是 `mouse_move` 再 `mouse_click`，故把两者分开计。

| 维度 | Cua Driver（SDK 0.76.2） | Aurora PS 宿主（现有实现） |
| --- | --- | --- |
| 投递模型 | `background`（UIA Invoke / PostMessage / posted click）与 `foreground`（SendInput + 临时切前台后恢复）两种，均为默认 background、驱动自己判断何时拒绝并建议 foreground | 只有前台：`SetCursorPos` + `SendInput`；需先 `window_activate` |
| 真实指针 | 后台动作：**不动**（watcher 实测 0 变化）；前台回退：**移到目标再移回原位**（实测 805,6 → 133,241 → 805,6） | **会移动并停留**（`mouse_move` → `SetCursorPos`，实测 805,6 → 71,126 DIP；计算器 4 次 move 逐点到按钮中心） |
| 前台窗口 | 后台：不变；前台回退：短暂切换后**恢复原前台**（Notepad 首次 1564 ms、之后 50–150 ms 量级；VS Code 输入时 watcher 只捕到 1 次标题变化） | `window_activate` 后**切到目标并停留**（计算器 17 ms、VS Code 52 ms、Edge 79 ms）；`SetForegroundWindow + AttachThreadInput + SetFocus`，失败回退 `AppActivate`/`SwitchToThisWindow` |
| 元素级点击 | UIA Invoke：记事本对话框 31 ms、计算器 9–17 ms；Chromium 元素 posted click：VS Code 61–84 ms | 无通用元素点击动作（另有 `ui_find` / `ui_action` 的 UIA 路径，但动作序列以坐标为主） |
| 后台文本输入 | 记事本 PostMessage ✅ 125 ms（17 字符含 Unicode）；Chromium/Electron ✗ 拒绝 | 无后台模式；`key_type` SendInput Unicode：VS Code ✅ 13 ms；Edge 页面上未验证成功（见下） |
| 组合键 | 后台：UIA Accelerator 匹配（记事本无匹配→拒绝）；前台 SendInput 正常（记事本 ctrl+a+v 实测替换成功） | `key_chord`（SendInput）：Edge 的 `ctrl+l` 地址栏导航序列**未成功**（标题未变） |
| 滚轮 | 后台：Chromium 拒绝；前台 SendInput wheel ✅ 22 ms（scrollTop 660） | `mouse_scroll`（Wheel，dy×120）7 ms |
| 拖拽 | 前台 SendInput：460–465 ms（内含 400 ms 时长参数） | `mouse_drag`：448–450 ms（内含 300 ms 时长 + 12 ms/步） |
| 点击延迟（含移动到点） | 后台元素点击 9–84 ms（n=14，p50 60，p95 84）；后台坐标点击 60–76 ms（Edge，n=4）/121 ms（记事本）；前台点击 124–131 ms（n=3，p50 127） | `mouse_move` 2–32 ms（n=14，p50 3）+ `mouse_click` 31–50 ms（n=12，p50 46）≈ 35–80 ms |
| 文本输入延迟 | 后台 125 ms（17 字符）；前台 18–72 ms（n=3，p50 40） | `key_type` 13–48 ms（n=7，p50 15；短文本、delayMs 0） |
| 激活窗口 | Cua 按 pid/window 直接操作、不切前台；另提供 `bring_to_front`（本 Spike 未单测） | `window_activate` 17–79 ms（n=6，p50 52） |
| **记事本结果** | 后台点击/输入/坐标点击/End+输入 全 ✅（见 §3.1） | ✗ `window_activate` 后窗口被**隐藏**（`IsWindowVisible=False`，句柄 9307802 仍在、标题内容不变；复现 ≥2 次；`ShowWindow(SW_SHOW)` 可恢复）；后续 click/key_type 打空；用户随后关闭了该窗口（TabState 21:27:03 更新、进程退出） |
| **计算器结果** | 7×8=**56**（后台元素点击 4 次：17/17/9/13 ms，指针、前台不动） | 7×8=**56** ✅（activate 17 ms + 每步 move 2–4 ms + click 31–48 ms；指针逐点到 (1100,561)→(1336,561)→(1178,561)→(1336,719) DIP）；`window_activate` 后 fg 一直停在计算器 |
| **VS Code 结果** | 后台菜单/弹窗元素点击 ✅；文字输入须前台 ✅（见 §3.3） | ✅ activate 52 ms → move 2 ms → click 46 ms → `key_type` 13 ms → 标题变 `● hello vscode 世界 ps-text • Untitled-1 - ws - Visual Studio Code`（文本确实插入）；fg 停留在 VS Code |
| **Edge 结果** | 后台按钮点击 ✅；后台输入/热键/按键/滚轮拒绝→前台回退全 ✅（见 §3.4） | 未取得成功对照：全新隔离 profile 的 Edge 窗口（pid 43548，wid 1118122）`window_activate`（74 ms，activated=true，fg 变到该窗口）→ move（23 ms，指针 198,363）→ click 后 fg 变到别处且窗口变 `IsWindowVisible=False`（句柄仍在，标题仍 `CU|0|…`）；另一轮用 pwsh 直接把该窗口恢复到前台后再走宿主动作：activate（提前返回）/move/click/type 都「ok」，但 click 后 watcher 显示前台变成 **Edge 自己的弹窗子窗口 986864（`Chrome_WidgetWin_1`，空标题）**，`title` 未变，输字未落到页面 |

**PS 宿主跑同一套动作时发现的异常（两次复现，记入风险）**

- 对 Win11 记事本窗口 `9307802`（第一次）与全新 Edge 窗口 `1118122`（第二次），Aurora 宿主脚本的 `window_activate` / 随后的 `mouse_click` 之后，目标窗口变成 `IsWindowVisible=False`（`WS_VISIBLE` 被清除，style `0x0ECF0000`），进程/句柄仍在、标题内容不变；`ShowWindow(SW_SHOW)` 可恢复可见（记事本恢复后内容完好：`粘ABC贴Paste✓-clip`）。
- 直接用 pwsh 执行等价 API 序列（`ShowWindow(SW_SHOW)` + `BringWindowToTop` + `SetForegroundWindow` + `SetFocus` + `AttachThreadInput` 挂/解）**没有**复现隐藏（窗口保持可见且变为前台）。
- 根因未定位（怀疑与宿主的进程环境或目标窗口自身状态有关，未证实）。对应记录：`01-spike-results.jsonl` 的 `ps:notepad:window_activate*` 与 `ps:edge2:*`。这条是 Aurora **现有**实现的发现，不改变 Cua 的评估结论，但阶段 2/3 写适配层时应避开这条路径（或先修它）。

## 5. 边界与拒绝场景清单（可直接映射 Aurora 错误码的候选）

| 场景 | Cua 行为 | 原始码 / 字段（实测原文） | Aurora 候选映射 |
| --- | --- | --- | --- |
| Chromium / Electron 窗口的后台 `type_text` / `hotkey` / `press_key` / `scroll` | 结构化拒绝，无副作用；`isError: true`（抛出 `DriverError.Tool`） | `code: background_unavailable`；`event_kind: text_input / key_combo / keystroke / mouse_scroll`；`target_class: Chrome_WidgetWin_1`；`escalation.recommended: foreground`；summary「Background delivery is not available for target window class … on this event kind (…)」 | `E_CU_BG_UNAVAILABLE` → 改走 foreground 回退（Aurora 现有确认链路） |
| WinUI / XAML 上后台组合键无 UIA 加速键匹配 | 结构化拒绝 | `code: background_unavailable`；cause：``no UIA AcceleratorKey or `(Ctrl+X)`-style name hint matches ctrl+a (scanned 59 element(s))`` | 同上 |
| 坐标动作前没有同会话的 `get_window_state` | 结构化拒绝（未发送） | `code: screenshot_context_missing`；`reason: window_never_read`；原文「No screenshot of window … in this session: it has not been read yet…」 | `E_CU_NO_VIEW` 同类（需在本会话先截图/读窗口） |
| 驱动「sent but not verified」 | `effect: 2 / "unverifiable"`，`hint: The … was sent but nothing confirmed it. Read what changed…`；`next_call: get_window_state{since:"latest"}` | 无 errorCode | 不算成功；保持 Aurora「截图验收」流程 |
| Chromium 窗口被遮挡时窗口截图 | 返回纯色（灰黑）图，无错误 | （未见错误码；与前台截图对比 1555×1489 正常） | 候选 `E_CU_VIEW_STALE` / 改用桌面截图或先前台（阶段 2 定） |
| 会话已结束后再用 session 标签 | CLI 返回 JSON refusal | `refusal.code: session_ended`；`hint: That session has ended. Start it again with start_session…` | 会话层重建后可重试 |
| `shutdown()` 之后调用 | 抛错 | `DriverError.Shutdown`；二次 `shutdown()` 幂等成功 | 宿主生命周期：关闭即拒绝新调用，可重建 |
| 元素 token 过期 / 快照不符 | 未实测（阶段 2 补） | — | 待定 |
| 窗口 `pid/window_id` 不存在 | 抛错 | `DriverError.Tool`：`No window with window_id 9307802 exists. Call list_windows({"pid": 7224}) for candidates.` | 窗口失效类错误 |

## 6. 打包与分发影响

- **npm 内嵌（路径 A，进程内）**：`@trycua/cua-driver@0.76.2` 的 win32-x64 可选依赖带 `cua_driver_sdk.dll`（28.6 MB）+ `cua_driver_node_runtime.node`（0.6 MB）；`@trycua/*` 合计 26 文件 **28.9 MB**（另有 `@ubjs/core`、`@ubjs/node` JS 依赖，体积未单独统计）。README 说明：Windows 原生包**静态链接 MSVC CRT**，干净 x64 Windows 无需另装 VC++ 运行库；原生包带 Cua 的 copy-mode `@ubjs/node` N-API 运行时以适配 Electron 20+ 内存 cage（README 原文）。
- **独立 CLI（路径 B，子进程 / MCP）**：`cua-driver.exe` 34.0 MB + `cua-driver-uia.exe` 22.7 MB + `cua-cursor-theme.exe` 1.8 MB ≈ **58.5 MB 未压缩**；npm 包**不包含** `cua-driver` 可执行文件（README：需放在 ASAR 之外、保留执行位、在签名外层应用之前先签名）。若 Aurora 把 CLI 作为子进程后端：`asarUnpack`（参考现有 `@lydell/node-pty` 先例）或 `extraResources`，版本需与 SDK/契约对齐（当前 CLI 0.73.7 vs SDK 0.76.2）。
- **签名**：独立 exe Authenticode 有效（Cua AI, Inc.）；DLL 的签名本次未单独查（未验证）。Aurora 自身签名策略（`win.signExecutable: false`）不受影响。
- **杀软 / Defender**：`MpCmdRun.exe -Scan -ScanType 3 -FilePath` 本机返回用法错误（退出码 2，输出即帮助文本）→ **Defender 扫描未完成**（未验证）。没有管理员权限安装成功；未触发 UAC。
- **权限 / 系统改动**：无需管理员 / UIAccess 账号（Windows 另有 `cua-driver-uia.exe` 的 uiAccess worker，但本次未用到）；安装器会写 User PATH（`-NoPathUpdate` 可关）；默认 `-AutoStart` 注册登录计划任务（本次未注册）；遥测默认开启（已关）；安装器自检会启动 `serve` 守护进程 + 全屏 overlay 窗口（已 `cua-driver stop`）。

## 7. 未验证项与原因（不要把「没测」写成「不支持」）

- **高完整性（管理员运行）目标窗口**：当前用户非管理员，启动 elevated 目标会触发 UAC，未测。
- **多显示器**：本机只有单显示器（2560×1600@150%），未验证跨屏坐标。单屏高 DPI 下的坐标映射已验证（窗口本地 px = 物理 px；CSS×1.5 + 偏移；桌面截图 2560×1600 物理）。
- **宿主崩溃 / 超时 / pending 泄漏**：未构造崩溃与超时场景；只测了 `shutdown()` 后调用抛 `DriverError.Shutdown`（二次 shutdown 幂等）。残留进程案例仅安装器自检遗留的 daemon（已 stop）。
- **权限模式 standard / bounded / unrestricted 的差异、`DriverAuthorizationHost` 是否必须**：未实测（`status` 显示 standard、authorization host unavailable）。SDK 有 `ConfiguredDriverOptions` / `RuntimeAuthorizationOptions`（allowedModes / compatibilityMode / unrestrictedAcknowledged / maxSessionTtlSeconds…）与 `CuaDriver.createConfigured*`，未展开。
- **Cua 自带 overlay 关闭**：CLI 对 `spike-demo` 会话 `set_agent_cursor_enabled {enabled:false}` 返回 `{enabled:false, session:…}`，但 daemon 的 `Cua.AgentCursorOverlay.default` 窗口仍在 onScreen 列表（default 会话已结束仍残留窗口）；SDK 进程内调用没有看到新建 overlay 窗口。`EmbeddedCuaDriverHost.withOptions({noOverlay:true})` 只作用于 daemon host（子进程 `serve` 模式），未测。
- **Cua 的后台 drag**（PostMessage 版本）未单独验证（前台 drag ✅）；记事本 / VS Code 的后台滚轮未测；记事本的滚轮/拖拽未测。
- **VS Code 前台 `hotkey ctrl+n`** 返回已发送但未新建文件（55 ms），原因未定位。
- **Edge 前台点击后焦点落到弹窗子窗口（986864，`Chrome_WidgetWin_1`）**：只观察到一次，未查根因。
- **独立 CLI 的 `cua-driver mcp`（stdio MCP）** 未做端到端调用（只验证 `status` / `call` / `describe` / `list-tools` / `doctor`）。
- **Windows Defender 扫描**未完成（见 §6）。
- 任务书里的「WPF」应用未单独测（本机四类是 WinUI3 / WinUI3 / Electron / Chromium；Win32 经典 RichEdit 记事本在 Win11 上已被 WinUI3 记事本取代，未另找经典 Win32 应用）。

## 8. 原始日志路径（临时目录内，未提交进仓库）

- 临时目录：`%TEMP%\aurora-cu-spike` = `D:\Temp\aurora-cu-spike`（**Spike 结束后已删除**；以下为删除前内容，脱敏摘要保留在 `plans/artifacts/01-spike-results.jsonl`）。
  - `logs\watcher.jsonl` — 20 ms 轮询的指针 / 前台变化时间线（含系统里其它窗口标题 → 不复制进仓库）
  - `logs\results.jsonl` — Cua 51 条动作记录；`logs\results-ps.jsonl` — PS 宿主 44 条动作记录
  - 脱敏副本：`plans/artifacts/01-spike-results.jsonl`（耗时 / 指针是否移动 / 前台是否变化 / watcher 变化计数 / 响应摘要；不含窗口标题与用户内容）
  - 脚本：`lib.mjs`、`actlib.mjs`、`calllib.mjs`、`pshost.mjs`、`watcher.ps1`、`probe-read.mjs`、`wstate.mjs`、`listwin.mjs`、`cu-test.html`、`ps-host\win-host.ps1`、`ps-host\win-host-script.mts` 等
  - 截图：`logs\edge-foreground.png`、`logs\desktop.png`、`logs\calc.png`、`logs\vscode.png`、`logs\notepad.png`
  - 安装脚本：`install-cua-driver.ps1`（sha256 `739259A76CA6E597CE7569451FC7B76FD6BB1323440B0EA685202C69D1D6911A`）
- **清理状态**：我启动的 Edge 隔离 profile ×2、VS Code 隔离 profile、计算器（`CalculatorApp`）进程已结束；`cua-driver stop` 已停止安装器遗留的 daemon（pid 22516）；watcher 已停；前台已回到 MiniMax Code。记事本在 spike 期间被用户关闭（进程已退出，TabState 21:27:03 已更新）；临时目录（含两个 Edge profile）已删除。

## 9. 对阶段 2/3 的输入（建议）

- 适配层接口建议按「投递模式」建模：`tryBackground()` 返回成功 / 结构化拒绝（`background_unavailable`）→（在 Aurora 授权与确认允许时）回退 foreground；保留 Aurora 自己的 `policy.ts` / `service.ts` / `ensureCallAllowed` 前置。
- 前台回退要显式记录「真实指针被移动并复原 / 前台短暂切换」并在 UI 提示；后台动作的「unverifiable」一律按「未确认」处理，走既有的截图验收。
- 阶段 2 先做设计决定：内嵌 SDK（路径 A，28.9 MB，无需子进程）还是子进程 CLI/MCP（路径 B，~58.5 MB，需 asarUnpack + 版本对齐）；Spike 数据支持先做 A 的原型并保留 PS 宿主为默认/降级。
- 需在阶段 2 补测：bounded 模式与 DriverAuthorizationHost、后台 drag、崩溃/超时、Defender、跨屏。
