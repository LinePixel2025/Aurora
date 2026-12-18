# 阶段 2：适配层设计与文档先行（定稿）

> 日期：2026-12-16。执行位置：`D:\AICOP\Projects\Aurora`，分支 `risk/cu-cua-sdk`（HEAD `a6bf3bf`）。
> 本阶段**只改 `docs/**` 与 `plans/**`**，未改实现代码，未触碰他人的 14 个未提交改动（`docs/09` 也未改）。
> 阶段 3 以本文件为设计输入；接口签名可按实现微调，但文中「不可变边界」不得回退。

## 0. 结论摘要与用户已确认决策

**结论：有条件 Go（进入阶段 3）。** Cua Driver 不适合整体替换 Computer Use；只把「输入投递 + 可用 Cua 工具等价覆盖的窗口 / UIA / 启动动作」做成可选的第二后端，**默认仍是 PowerShell**，Aurora 的工具契约、三层门控、策略、授权生命周期、浮层、截图与坐标协议全部保持不动。

| 议题 | 用户决定（2026-12-16） | 对本设计的影响 |
| --- | --- | --- |
| 接入路线 | **路径 A：npm SDK 进程内**（`@trycua/cua-driver@0.76.2`） | 不走 CLI / daemon；阶段 3 第一个门是 Electron 主进程加载与打包后加载 |
| 后端开关 | **新增 `computerUse.backend` 配置项**，默认 `powershell` | 走完整迁移链：schema + migrations + `CONFIG_VERSION` 48→49 + docs/08 + `pnpm verify` |
| 许可证 | **接受 MPL-2.0 传递依赖，继续** | `@ubjs/*` 与 win32 原生包为 MPL-2.0；保留许可/源码声明，不引入 AGPL 的 `cua-perception` |
| 覆盖面 | **尽力全量 Cua 化** | Cua 有等价工具的 op 用 Cua；缺工具/缺策略元数据的 op 用 Aurora 的 Win32 守卫探针（静态 gap，不是运行时自动降级） |
| Git | 留在 `risk/cu-cua-sdk`；阶段 2 完成后提交本次改的文件；**不 push** | 只 `git add` 本阶段改的 docs / plans 文件，绝不碰他人改动 |

**不可变边界（任何阶段都不得外移）**

- 8 个工具名 / 参数 / `next` 语义；模型可见坐标协议（最近截图图片像素）与失效语义（`E_CU_NO_VIEW` / `E_CU_VIEW_STALE` / `E_CU_TARGET_MOVED` / `E_CU_TARGET_CHANGED` 等）。
- 三层门控：注册级 / 请求级 / 执行级（`ensureCallAllowed`）；授权生命周期只在 `service.ts`（内存态、按会话唯一、`/computer` 或 `computer_start`、`computer_stop`、闲置 / 锁屏 / 切模型撤销）。
- `policy.ts` 的受保护目标、allowed/denied、仅 `.exe`/`.com` 启动、命中测试（`WindowFromPoint`）、前台校验、截图后窗口移动检测。
- Aurora 自研浮层（每屏透明窗：虚拟光标 + 顶部流光带 + 状态胶囊）与两行内容规范；截图源仍是 Aurora 的 Electron `desktopCapturer`。
- 默认 `computerUse.backend = 'powershell'` 的**路径、性能与文案**与阶段 0 基线一致；Cua 只显式启用。
- 失败关闭：Cua 宿主 / 调用失败不得假装成功，不得静默回退 PowerShell，不得静默点错位置。

## 1. 事实复核（2026-12-16，只读；未改仓库）

复核对象：npm 缓存里的 `@trycua/cua-driver@0.76.2` 及其 win32-x64 原生包、`@ubjs/core` / `@ubjs/node` / `@ubjs/node-win32-x64-msvc` 的 tarball（从 npm cache 解包到临时目录只读检查；未安装进仓库）。

### 1.1 包元数据与许可证

| 包 | 版本 | license 字段 | 说明 |
| --- | --- | --- | --- |
| `@trycua/cua-driver` | 0.76.2 | MIT | ESM；`exports` 只有 `.` / `./embedded` / `./electron` |
| `@trycua/cua-driver-win32-x64-msvc` | 0.76.2 | **MIT AND MPL-2.0** | `cua_driver_sdk.dll` 28,576,080 B + `cua_driver_node_runtime.node` 637,776 B + `node-runtime-NOTICE.md` |
| `@ubjs/core` / `@ubjs/node` / `@ubjs/node-win32-x64-msvc` | 0.31.0-3 | **MPL-2.0** | N-API runtime 依赖；`@ubjs/node-win32-x64-msvc` 带 `uniffi-runtime-napi.win32-x64-msvc.node` 537,088 B |

- `node-runtime-NOTICE.md`：`cua_driver_node_runtime.node` 派生自 `uniffi-bindgen-react-native` 0.31.0-3，MPL-2.0；对应源码为同 tag 的 Cua 仓库构建脚本。**用户已确认接受这些 MPL-2.0 传递依赖**（不是 AGPL；`cua-perception` 仍禁止引入）。
- 解包占用（MiB，实测）：`@trycua/cua-driver` 1.1、win32-x64 原生包 27.9、`@ubjs/core` 0.3、`@ubjs/node-win32-x64-msvc` 0.5，合计约 **30 MiB**（JS + 类型 + 源码全包；安装包压缩增量在阶段 4 实测）。
- 依赖声明：`dependencies` 为 `@ubjs/core` / `@ubjs/node`（均 `0.31.0-3`）；`optionalDependencies` 六个平台包，Windows x64 用 `@trycua/cua-driver-win32-x64-msvc@0.76.2`。

### 1.2 入口与进程形态（纠正阶段 1 报告的一处口径）

- `CuaDriver.create({ embedded: true })` 是**真正的同进程 runtime**：`metadata()` 返回 `embedded: true`、`driverVersion 0.76.2`、`contractVersion 0.9.0`，无 daemon、无子进程（阶段 1 已实测；本次只读复核再次确认）。
- `./embedded` 导出的 `EmbeddedCuaDriverHost` 是 **daemon host**：`new EmbeddedCuaDriverHost(binaryPath, hostBundleId)` 会启动外部 `cua-driver` 二进制并经 socket 连接，需要随包携带可执行文件；**不是**进程内 runtime。本议题不采用 `./embedded` / `./electron` 入口，也不采用独立 CLI/MCP（路径 B）。
- `CuaDriver.create` 的 `DriverOptions` 只有 `claudeCodeCompatibility`；`createConfigured*` 的 `RuntimeAuthorizationOptions` / `DriverAuthorizationHost` 面向受限能力清单与「附加到已登录 Chromium profile」类授权回调，本议题**不使用**（见 §2.5）。

### 1.3 工具清单（`listToolsJson()` 实测 61 个，0.76.2）

- 与输入投递相关：`click`、`double_click`、`right_click`、`drag`、`scroll`、`type_text`、`hotkey`、`press_key`、`run_steps`（带 `delivery_mode` / `foreground_fallback`；`click` / `drag` 带 `modifier` 数组）。
- 窗口 / 启动：`list_windows`、`list_apps`、`get_window_state`、`verify_state`、`bring_to_front`、`set_window_frame`、`launch_app`、`kill_app`、`debug_window_info`、`invoke_menu`。
- 指针 / 屏幕：`get_cursor_position`、`move_cursor`（**只移动 Cua 自己的 agent cursor overlay，不是真实指针**）、`get_screen_size`、`get_desktop_state`、`get_window_state`（截图）。
- UIA：`get_window_state`（`tree_format:"elements"|"both"` 返回带 `element_token` / `frame` / `actions` 的元素）、`set_value`、`click`（`element_token`）。
- 其他：`set_agent_cursor_enabled` / `set_agent_cursor_theme` / `set_agent_cursor_motion` / `set_agent_cursor_badge`、sessions（`start_session` / `end_session` / …）、`health_report`、录制 / 回放 / 浏览器工具、`parse_visual_regions`（**涉及 AGPL 扩展，禁止使用**）。

**对照 Aurora `ComputerUseInputHost` 现有 op，0.76.2 的缺口（实测工具清单）**：

1. 没有 `hit_test`（`WindowFromPoint`）。
2. 没有真实指针移动（`move_cursor` 是 overlay 指针；`mouse_move` 不存在）。
3. 没有窗口 `minimize / maximize / restore`（`set_window_frame` 只改 frame）与 Windows 语义的 `window_close`（`kill_app` 是强制结束进程，`click` 点 X 不是 WM_CLOSE 的等价替代）。
4. `list_windows` 的 `WindowInfo` 没有窗口类名 `className`、没有前台标志、没有 `maximized`；只有 `app_name`、`bounds`、`is_on_screen`、`minimized`、`z_index` 等。Aurora 的受保护目标判定依赖 `className` / `exe` / 前台判断，**不能降级成近似**。
5. `list_windows` 的窗口 id 是 `bigint` / 数字 HWND（Aurora 模型侧是字符串）。`app_name` 不保证与真实 exe basename 相同（UWP / 多进程应用）。
6. 坐标类工具要求同会话先 `get_window_state`（否则 `screenshot_context_missing`）；元素 token 绑定最近一次快照。
7. 跨屏：`ActionTarget.Desktop` 的 `display_id="primary"` 是 0.76.2 唯一可移植的 desktop target；其它显示器的 desktop 级动作可能被显式拒绝（阶段 3 验证；窗口本地坐标的动作不受此限）。

### 1.4 SDK 调用面的取舍

- 输入动作统一经 **`driver.callTool(name, argumentsJson)`**（与 MCP 同一工具契约）：只有它暴露 `delivery_mode`（`background|foreground`）、`foreground_fallback`、`modifier` 等 Aurora 必须显式控制的字段；typed `typeText` / `hotkey` / `pressKey` 输入没有 `delivery_mode`，`click` typed 输入也没有 `modifier`。工具的参数 schema 在握手时用 `listToolsJson()` 校验，**不用 `foreground_fallback:true` / `run_steps` 的隐式回退**（回退必须由 Aurora 显式做一次并记录）。
- 生命周期 / 诊断用 typed API：`CuaDriver.create` / `metadata()` / `listToolsJson()` / `startSession` / `endSession` / `setAgentCursorEnabled` / `shutdown()`（`uniffiDestroy` 若存在）。
- `ToolResult` 的形状：`{ text, images, structuredJson?, rawJson, isError, errorCode?, action?, verification?, degraded }`；`action`（`ActionResult`）带 `effect`（Confirmed / Partial / Unverifiable / SuspectedNoop / Refused）、`delivery`、`error?{code,hint}`、`escalation?{target,reason}`、`hint?`、`nextCall?`。`DriverError.Tool` 用于拒绝；`DriverError.Shutdown/Transport/Protocol/Worker` 等视为致命。
- 实测（只读）：`CuaDriver.create({embedded:true})` 在普通 Node 24 可创建并读取 61 工具、`list_windows`、`get_screen_size`（2560×1600 @1.5）、`get_cursor_position`；`callTool('debug_window_info',{pid})` 可用，但它是诊断工具、不是稳定契约，**不作为守卫探针的依赖**。

## 2. 十项设计结论

### 2.1 后端接口：`main/computer-use/backend.ts`

- 新增 `ComputerUseBackend` 接口（§3 草案），能力面覆盖现有 `ComputerUseInputHost` 的键鼠、窗口、UIA、启动应用、指针 / 命中读取、健康与失败关闭。接口是**纯类型 / 纯函数模块，不 import electron**。
- `port.ts` 的 `ComputerUsePortOptions.host: ComputerUseInputHost` 改为 `backend: ComputerUseBackend`；`port.ts` **不再 import `input-host.ts`**。策略与编排仍在 `port.ts`：它负责 `ensureCallAllowed` → 视图新鲜度 → `assertTargetAt`（`visibility / operable / hit_test / sameTarget`）→ `beginAction` → 调用 backend → 生成模型文案。
- 截图**不进** backend：`ComputerUseInputHost` 本来就不做截图，现有 `screenshots.ts`（Electron `desktopCapturer` + `planScreenCapture`）继续是模型可见截图的唯一来源；模型看到的最后一张图与 `ScreenView` 必须一一对应，Cua 的窗口截图不参与坐标协议（也避开 R11 遮挡灰图）。Cua 内部需要的 `get_window_state` 快照只在 `CuaBackend` 内部用于满足工具的 screenshot-context 前置，**不返回给模型、不写 `ScreenView`、不记日志**。
- 投递结果是 `BackendActionOutcome`（含 `delivery`、`effect`、`escalated`、`note`、`hint`），让 port 能如实告诉模型「已确认 / 已发送但未确认 / 后台不可用已回退前台」。PowerShell 后端不填 `effect` / `note` → 既有文案逐字不变。
- 生命周期：`ensureReady()`（握手 + 健康）、`endSession()`（会话结束，Cua `end_session`；PowerShell 空实现）、`dispose()`（退出：PowerShell 宿主 `stop()`；Cua `endSession` + `shutdown()` + `uniffiDestroy()`）。`onCrash` 回调仍由装配层注入，收到即 `service.fail(reason)`。

### 2.2 两个实现与「守卫探针」

- **`PowerShellBackend`**（新增，薄包装）：所有方法 1:1 转发现有 `ComputerUseInputHost.request(op, payload)`（`backend.ts` 移到同目录，`input-host.ts` 与 `win-host-script.ts` 的协议与行为**零变化**）。`ensureReady/diagnose` 走 `input-host.diagnose/ensureReady`；`dispose` 走 `host.stop()`。`kind='powershell'`、`available = platform === win32`。
- **`CuaBackend`**（新增）：`kind='cua'`。按 §4 的表，Cua 有等价工具的 op 用 SDK 工具；**明确缺失**的 op 使用 Aurora 的 **Win32 守卫探针 `ComputerUseGuardProbe`**（复用现有 PowerShell 宿主的只读 / Win32 窗口能力，不新增原生依赖、不改它的脚本）。这是「用户选尽力全量 Cua 化」与「策略不得弱化」的交集：
  - 守卫探针负责：`hit_test`、`window_list` / `window_active` / `window_info`（策略关键字段：`className`、真实 `exe`、`foreground`、`maximized` 等）、`window_show`（minimize/maximize/restore）、`window_close`（WM_CLOSE）、真实指针 `mouse_move`（Cua 无真实指针 move）、`system_info`（诊断用）。`cursor_get` 先用 Cua `get_cursor_position`，阶段 3 V4 验证单位与物理像素一致后保留；若不一致改用探针。
  - **这是静态 gap，不是运行时降级**：某个 op 由谁实现由本设计固定；Cua 的运行时失败（`background_unavailable`、拒绝、超时）**不会**被偷偷换成 PowerShell 去执行。`CuaBackend` 的构造依赖注入 `guard: ComputerUseGuardProbe`；PowerShell 模式下同一个宿主对象同时充当 `PowerShellBackend` 与探针（不重复启动）。
  - 若阶段 3 验证发现 Cua 的某个「主用」op 不等价（例如 UIA 映射保真度不够、`launch_app` 不返回可判定的新窗口、`set_window_frame` 对最大化窗口无效），**按 op 整组改回探针**并在 `plans/artifacts/03-implementation-notes.md` 记录；不允许两套 path / token 空间混用（UIA 尤其如此：要么整组 `ui_*` 走 Cua 的 element_token，要么整组走探针的 path）。
- `CuaBackend` 不 import Electron；SDK 只在真正需要时动态 `import('@trycua/cua-driver')`（见 §2.8）。

### 2.3 后端选择：`computerUse.backend`（v49）

- **默认 `'powershell'`**；枚举 `'powershell' | 'cua'`，`z.enum(['powershell', 'cua']).default('powershell')`，放在 `ComputerUseSchema` 内（整组仍在 `SETTINGS_READONLY_PREFIXES`，AI `set_setting` 改不动）。
- `CONFIG_VERSION` 48 → **49**；新增 `migrateV48ToV49`：已有 `computerUse` 对象补 `backend: 'powershell'`（已有合法值 `'powershell'|'cua'` 原样保留；缺失 / 非法值归一为 `'powershell'`）；`computerUse` 整组缺失不凭空造对象（交 Schema 默认兜底）；幂等，不覆盖其它字段。迁移条目追加到 `MIGRATIONS` 末尾并同步 `docs/08 §2` 的条数（48→49）。
- 同步 `packages/shared/src/config/defaults.ts` 的 `DEFAULT_COMPUTER_USE`（及 `DEFAULT_TOOLCHAIN_CONFIG` 若派生）为 `backend: 'powershell'`；`docs/08 §1` 的示例配置与说明同步；`docs/06 §28` 写清语义（本节已落地）。
- 设置页：`ComputerUsePage.vue` 的「总开关与前提」组新增原生 `<select>`（`data-field="computer-use.backend"`），标签「驱动后端」；选项「PowerShell（默认）」「Cua Driver SDK（实验）」；hint 一句 ≤40 字：「会话开始时生效；切换会结束当前 Computer Use 会话」。区组说明不改 / 不新增第二段。（`docs/07 §7` 已补一行。）
- **生效时机**：后端在会话开始时按 `settings().computerUse.backend` 选择并**锁定到本会话结束**。会话进行中修改 `backend` → `service.reconfigure` 发现变化，调 `stop('settings')`（与关闭总开关同路径，结束后台宿主不杀；下次 `computer_start` 重新选择）；未授权会话时只改配置，不实例化 Cua。
- **懒加载**：默认 `powershell` 时**不加载** Cua 原生模块（阶段 3 验证：进程里不出现 `cua_driver_sdk.dll` / Cua 线程；通过动态 `import()` 实现而不是顶层静态 import）。
- **回滚**：把 `backend` 改回 `powershell` 即可止血（若当前有会话，先结束该会话；下次 `computer_start` / 重新授权即走 PowerShell 后端）；无需卸载、无需回滚数据。彻底回滚 = `git revert` 阶段 3 提交；v49 配置被 v48 代码读取时走既有「版本高于程序支持」宽容路径并剥掉未知的 `backend` 字段，不丢其它配置（阶段 3 复跑迁移测试确认）。
- 桌面通知 / 诊断：不改 `ComputerUseDiagnostics` 的 IPC 形状；`diagnose` 在 Cua 模式同时报告探针的 PowerShell 版本 / UIA 可用性与 Cua 握手结果（`helperReady` 需两者都就绪）。

### 2.4 坐标与错误码

- 模型协议不变：`ScreenView` 仍是最近一次 Aurora 截图（图片像素）。port 仍做 `physical = origin + image / scale` 换算；所有检查（`E_CU_VIEW_STALE` / `E_CU_TARGET_MOVED` / `E_CU_TARGET_CHANGED` / `E_CU_NO_VIEW` 语义）先用守卫探针完成，再交给 backend。
- `CuaBackend` 坐标桥（纯函数、单测）：
  - 动作目标优先取 port 的命中测试窗口（`assertTargetAt` 的 `hit_test` 结果）；`window-local = round(physical - window.bounds.origin)`。Cua 0.76.2 的窗口本地坐标 = 窗口截图物理像素（阶段 1 实测 150% 缩放下成立；阶段 3 V4 复验）。
  - 调用前若该窗口尚无同会话快照（首次坐标动作），先内部 `get_window_state({ pid, window_id, tree_format:"elements", include_screenshot:true, include_accessibility_tree:false, max_image_dimension:0 })`，**原生分辨率**以满足 Cua 的 screenshot-context，且不同 Aurora 的 `ScreenView` 混用。坐标点击上下文需要快照；快照不改变 Aurora 视图。返回的图像丢弃、不进模型上下文。若快照尺寸与窗口 bounds 不一致，按 `screenshotWidth/Height` 与 `window bounds` 的比例换算后再下传（V4 验证）。
  - 键盘 / UIA 的 target 用当前前台窗口或 tree 的 `windowId`（`pid + window_id`）；`bring_to_front` 用 `pid + window_id`（Aurora 的 `window_activate` 本来就是前台动作）。
  - 滚动：`dx/dy`（正 dy 向上、单位行）→ Cua `scroll` 的 `direction/amount/by:"line"`；`dx` 与 `dy` 同时非零时拆成两次 scroll 调用（先竖后横），任一后段失败不重放已成功的一段。带 `modifiers` 的 scroll：0.76.2 `scroll` 工具 schema 没有 `modifier` → **显式 `E_CU_BACKEND_UNSUPPORTED`**，绝不静默丢修饰键（V12 验证是否可补）。
  - 点击 / 拖拽的 `modifiers` 交给 Cua `click` / `drag` 的 `modifier` 数组（不再用 `key_down/key_up` 包裹）；`double_click/right_click` 可直接用同名工具或 `click` 的 `count/button`（草稿用 `click` 的 `button/count`）。
  - `type`：`type_text`（`delay_ms` = port 的 `typingDelayMs` 预算值，`delivery_mode` 显式）；`submit:true` 时再用 `press_key("return")` / `hotkey(["return"])` 发 Enter（同一投递模式）；失败处理见 §2.7 的「部分成功不重放」。
- **投递模式**：Cua 输入动作默认 `delivery_mode:"background"`。收到**结构化、未发送任何输入**的拒绝（`background_unavailable`，或 `action.effect=Refused` + `escalation.recommended=foreground` / `error.code=background_unavailable`）→ 对同一逻辑动作**显式重试一次 `delivery_mode:"foreground"`**；若已有一部分子步骤成功，仅对剩余子步骤升级且此后本逻辑动作都用 foreground（不重放已成功的输入；尖峰报告已证明「前台 ctrl+a + 后台 type」会丢选区，不能混用）。前台重试再失败 → 返回可读错误与下一步。`effect:unverifiable|suspected_noop` **不重试**，返回「已发送但未确认生效，请先截图验收」；`confirmed` 按成功回执，但仍建议模型截图验收（既有循环不变）。
- **错误码映射表**见 §5。新码只用于 Cua 路径的模型可读文案后缀（不新增 IPC 字段）；PowerShell 路径既有文案不改。

### 2.5 授权与安全边界

- **授权来源只有 Aurora**：`service.start()` / `ensureCallAllowed()` / `policy.ts` 在每次工具调用前执行；`port.ts` 的 `assertOperable` / `isSameTarget` / `assertTargetAt`（`WindowFromPoint`、受保护目标、允许/禁止名单、同一 exe 判定、截图后窗口移动/缩放/最小化检测）在调用 backend **之前**完成；backend 内不再做第二套授权判定，也不能绕开。
- Cua 侧：`CuaDriver.create({ embedded: true })` 保持默认 `standard` 权限模式（进程启动固定）；**不使用** `RuntimeAuthorizationOptions`、不使用 Cua 的 policy/manifest 文件作为防线，也不调用 `createConfiguredWithAuthorizationHost` / `DriverAuthorizationHost`（0.76.2 里它只用于「附加到已登录 Chromium profile」类残留授权回调；本议题不暴露该能力）。Cua 不渲染自己的授权 UI；Aurora 是本机唯一的授权与确认窗口。
- 启动应用：仍由 `port.ts` 的 `isLaunchableCommand`（仅 `.exe` / `.com`）+ `assertAppName` 判定后才调用 backend 的 `appLaunch`（Cua `launch_app` 或探针）；Cua 的 `launch_app` 还支持 aumid / urls / kill 等，**不暴露**给模型。
- `run_steps` / `run_script` / `clipboard_*` / 浏览器工具 / 录制 / `parse_visual_regions` / `get_desktop_state`（除内部快照外）等 Cua 工具**不注册、不调用**；Cua 的 UIA `set_value` 只接收 Aurora 自己 `get_window_state` 生成的 element_token（模型只能通过 `computer_ui` 的 path 间接使用）。
- 守卫探针只做本设计列出的 Win32 守卫 / 缺口 op；它不因 Cua 的运行时拒绝而被调用（见 §2.2）。

### 2.6 浮层

- 继续只用 Aurora 自研每屏透明窗（虚拟光标 + 顶部流光带 + 状态胶囊），窗口创建仍只在 `WindowManager`；`docs/07 §7` 的矩形 / 穿透 / 不可聚焦 / 内容保护口径不变。
- **显式关闭 Cua overlay**：每次 `startSession` 后（任何动作之前）调用 `setAgentCursorEnabled({ session, enabled:false })`；`CuaBackend` 从不调用 `move_cursor` / `set_agent_cursor_theme` / `set_agent_cursor_motion` / `get_agent_cursor_state`。阶段 3 V3 验证：`list_windows` 前后不出现新的 `Cua.AgentCursorOverlay.*` / 其它 Cua overlay 窗口；会话结束后无残留。若 `set_agent_cursor_enabled:false` 在进程内 runtime 不能阻止 overlay 初始化 → **阻塞项**，记录并回到用户决定（不能带 overlay 进默认/可选后端）。
- 前台回退时 Cua 自己的 input 工具可能短暂激活目标窗口并**复原指针 / 前台**（阶段 1 实测 50–150ms 量级，首次 Notepad 1.5s）；Aurora 的虚拟光标在滑行期间仍只动自己的浮层，真实指针的变化发生在 backend 调用内部。阶段 3 V5 验证 Aurora 浮层与 HUD 不受影响；`service.notice('info', …)` 可在顶部胶囊显示一行短提示（overlay 的 `onEvent` 已处理 `notice`），聊天窗对 `notice` 目前未渲染 → 以工具结果文案为准（阶段 3 可补 chat notice 渲染，不改 IPC 契约）。
- 浮层显隐时机不变：授权不建浮层；第一次工具调用才 `ensureOperating()` 显示。

### 2.7 失败关闭与降级

- 每个 backend 方法经串行队列（桌面同一时刻只能有一个动作；与现有 input-host 的串行语义一致）；单次默认超时 20s（与 input-host `DEFAULT_TIMEOUT_MS` 对齐；可注入覆盖便于测试）。
- **失败关闭触发条件**（任一）：握手 / 动态加载失败、`metadata` / `listToolsJson` 版本或必要工具缺失、`DriverError.Shutdown|Transport|Protocol|Worker|RuntimeAlreadyExists|Configuration`、超时、非法 JSON / 协议不符、`InvalidArguments`（视为版本不匹配）、任何未被识别为「结构化业务拒绝」的异常。
  - 处理：标记该 backend 实例失效 → **拒绝所有 pending**（错误 `E_CU_HOST_TIMEOUT` / `E_CU_HOST_FAILED` 等）→ 调用注入的 `onCrash(reason)` → `service.fail(reason)` → `stop('error')`（收起浮层、退出即回前台，与现有 input-host 同口径）→ 清 `ScreenView` / Cua 快照缓存 / session。epoch（代数）递增，任何迟到的 promise 结果被丢弃，不得再改 UI / 状态。失效后再调用一律拒绝，直到下一次会话重新 `ensureReady`（Cua：重新创建 driver 或至少重新 startSession，按阶段 3 V9 验证 SDK 的 `shutdown` 后不可复用 → 新实例）。
  - 结构化业务拒绝（`background_unavailable`、`foreground_unavailable`、`screenshot_context_missing`、窗口不存在、token 过期、目标无效等）：只影响本次调用，映射为可读错误 / 一次性 foreground 重试，**不结束会话**（除非重试后仍属失败关闭类）。`effect:unverifiable` 不是失败，也不是成功（文案如实）。
- **是否自动回落 PowerShell 后端**：**不**。Cua 启动失败 / 崩溃 / 超时 → 会话停止 + 明确提示（工具结果与日志写明原因；`service.notice` 提示「Cua 驱动不可用，会话已停止；可在 Computer Use 设置切回 PowerShell 后重新授权」）；**不自动开始 PowerShell 会话，不在动作中透明切换后端**。用户决定重试或切回 PowerShell（设置页改 `backend` → 下次 `computer_start`）。PowerShell 默认路径的失败语义不变（宿主崩溃 → `service.fail`）。
- Cua 的 `background → foreground` 重试是**同一个 Cua backend 内的投递模式升级**，不是后端切换；它必须显式（`escalated:true` + `note` + HUD notice + 无敏感内容日志计数），每个逻辑动作最多一次，且仅针对「未发送任何输入」的结构化拒绝。其它拒绝不重试。

### 2.8 进程形态（用户选路径 A）

- **采用**：npm `@trycua/cua-driver@0.76.2`（精确版本）作为 `apps/desktop` 的 production dependency；主进程用 **动态 `import('@trycua/cua-driver')`**（主进程产物 CJS，不能顶层 `require()` 一个 ESM 包）在第一次实际需要 Cua（配置 `backend='cua'` 的会话 `ensureReady`）时懒加载；`CuaDriver.create({ embedded: true })` 在本进程内运行 Rust N-API（DLL + `.node`），无 daemon、无子进程。
- **为什么不选 `./embedded` daemon / CLI 子进程（路径 B）**：需要随包二进制 `cua-driver.exe`（不在 npm 包内）、`asarUnpack`/签名、版本与 SDK 对齐（已装 CLI 0.73.7 vs SDK 0.76.2），且 daemon/overlay 有额外生命周期；Spike 已证同进程 runtime 加载 8ms 且不启子进程。若阶段 3 V1 发现 Electron 主进程无法加载同进程 SDK（CJS/ESM/native/asar），**停止实现并回报**，不擅自改走路径 B（需用户重新确认）。
- **失败关闭在进程内的额外边界**：原生 panic / 访问违例可能直接终止整个 Electron 主进程（同进程无法捕获）；内存授权态本来就应用重启不恢复（`service` 只在内存），所以语义上仍 fail-closed，但没有「会话停止后继续用同一主进程」的机会。阶段 3 V9 记录可复现性；若崩溃频率 / 可恢复性不达标，阶段 4 按门槛 No-Go（不切默认）。
- 并发：Aurora 工具串行（`parallel` 缺省），backend 仍加串行队列与 epoch，不能让 Cua 的并行调用重叠。

### 2.9 打包与发布影响（阶段 3 落地，本阶段只出草案，**不动 docs/09 / electron-builder.yml**）

- `apps/desktop/package.json`：`dependencies` 加 `"@trycua/cua-driver": "0.76.2"`（精确）；`pnpm-lock.yaml` 同步（`@ubjs/*`、win32-x64 原生可选包）。它不在 `externalizeDepsPlugin` 的 `exclude` 列表里 → Rollup 保持 external，动态 `import()` 保留到运行时（V1/V2 验证构建产物里不是被错误内联或编译成 `require`）。
- `apps/desktop/electron-builder.yml`：`asarUnpack` 增加
  - `node_modules/@trycua/cua-driver-win32-x64-msvc/**`（DLL + `.node` 必须在真实路径）
  - `node_modules/@ubjs/node-win32-x64-msvc/**`（`uniffi-runtime-napi.win32-x64-msvc.node`）
  - 是否还需 `node_modules/@trycua/cua-driver/**` 由 V13 打包后加载实测决定（JS 留 asar；若 Electron 从 asar 动态 import ESM 失败，再解包）。
- 许可证：`extraResources` / `licenses/` 加 `@trycua/cua-driver` 的 MIT 文本与 `node-runtime-NOTICE.md`、`@ubjs/*` 的 MPL-2.0 声明与源码链接（上游包内没有 LICENSE 文件，需按 SPDX/仓库原文复制到 `licenses/`；不修改 MPL 文件）。`docs/09` 的包体 / 许可段落需在阶段 3 改 **但已被他人修改**（见 §6 协调要求）。
- 体积：解包约 30 MiB（见 §1.1）；安装包压缩增量阶段 4 用同版本基线对比实测（门槛 ≤30 MB 的「安装包增量」按实际 `Aurora-Setup-*.exe` 差值判）。
- 签名 / 更新：Aurora 仍 `win.signExecutable: false`（不签名）；原生 DLL / `.node` 随 Cua 官方包分发（阶段 1 仅查了 CLI 的 Authenticode，npm DLL 未单独查，阶段 4 记录）；NSIS / blockmap 机制不变，三件套版本一致性不受影响。Defender 扫描阶段 4 实测。
- 平台：只有 win32-x64 原生可选包；Aurora 桌面只支持 Windows，`optionalDependencies` 缺失在其它平台不影响 `powershell` 路径（懒加载）。

### 2.10 单测与验收计划

见 §8（分「单测 / 静态 / 冒烟 / 截图 / 打包 / 阶段 4 量化」）。要点：默认 PowerShell 的现有单测与冒烟全绿；新增 Cua 纯逻辑与 fake SDK 的失败关闭 / 映射 / 升级测试；3.9 只加默认后端与 schema 的断言，**不新增任何会发对话请求的后台链路**，不动 `smoke-llm.ts` 的计数寻址。

## 3. 接口草案（`main/computer-use/backend.ts`）

```ts
// 纯类型 + 常量；不 import electron，不 import input-host（由 powershell-backend.ts 包装它）
export type ComputerUseBackendKind = 'powershell' | 'cua'

export interface BackendWindowInfo {
  windowId: string
  title: string
  className: string
  pid: number
  exe: string
  bounds: { x: number; y: number; width: number; height: number }
  visible: boolean
  minimized: boolean
  maximized: boolean
  foreground: boolean
}

export type BackendDelivery = 'foreground' | 'background' | 'mixed'
export type BackendEffect =
  | 'confirmed'
  | 'partial'
  | 'unverifiable'
  | 'suspected_noop'
  | 'refused'

export interface BackendActionOutcome {
  /** 实际使用的投递模式；PowerShell 恒为 'foreground' */
  delivery: BackendDelivery
  /** Cua 独有；PowerShell 不填，保持既有文案 */
  effect?: BackendEffect
  /** 已经发生过一次后台 → 前台显式升级 */
  escalated?: boolean
  /** 给模型 / 用户的一句补充说明（不含坐标、输入内容、截图） */
  note?: string
  hint?: string
}

export interface BackendPoint {
  x: number
  y: number
}

export interface BackendHealth {
  kind: ComputerUseBackendKind
  ready: boolean
  /** PowerShell 版本或 Cua driverVersion */
  version?: string
  uia?: boolean
  details?: Record<string, string | number | boolean>
}

export interface BackendClickRequest {
  /** 物理屏幕像素（Aurora 已按 ScreenView 从图片像素换算） */
  point: BackendPoint
  /** 命中测试后的目标窗口（pid / windowId / bounds 来自 probe） */
  target: BackendWindowInfo
  button: 'left' | 'right' | 'middle'
  count: number
  modifiers?: string[]
}

export interface BackendDragRequest {
  from: BackendPoint
  to: BackendPoint
  target: BackendWindowInfo
  button: 'left' | 'right' | 'middle'
  durationMs: number
  modifiers?: string[]
}

export interface BackendScrollRequest {
  at: BackendPoint
  target: BackendWindowInfo
  dx: number
  dy: number
  modifiers?: string[]
}

export interface BackendTypeRequest {
  text: string
  submit: boolean
  delayMs: number
  target: BackendWindowInfo
}

export interface BackendHotkeyRequest {
  keys: string[]
  target: BackendWindowInfo
}

export interface BackendUiNode {
  /** 对模型展示的 path：Cua 为 element_token；PowerShell 为现有 path */
  path: string
  role?: string
  name?: string
  automationId?: string
  bounds?: { x: number; y: number; width: number; height: number }
  center?: { x: number; y: number }
  [key: string]: unknown
}

export interface ComputerUseBackend {
  readonly kind: ComputerUseBackendKind
  readonly available: boolean

  // 健康 / 生命周期
  ensureReady(): Promise<BackendHealth>
  diagnose(): Promise<BackendHealth>
  /** 会话结束（Cua: endSession；PowerShell: 宿主持久化，空实现） */
  endSession(): Promise<void>
  /** 应用退出：PowerShell host.stop()；Cua endSession + shutdown + uniffiDestroy */
  dispose(): Promise<void>

  // 指针 / 输入（唯一真正「可替换的执行引擎」）
  cursorGet(): Promise<BackendPoint>
  mouseMove(point: BackendPoint, durationMs: number): Promise<BackendPoint>
  click(request: BackendClickRequest): Promise<BackendActionOutcome>
  drag(request: BackendDragRequest): Promise<BackendActionOutcome>
  scroll(request: BackendScrollRequest): Promise<BackendActionOutcome>
  typeText(request: BackendTypeRequest): Promise<BackendActionOutcome & { chars: number }>
  hotkey(request: BackendHotkeyRequest): Promise<BackendActionOutcome>

  // 守卫读 + 窗口 / 启动 / UIA（Cua 有等价工具的由 Cua 做，缺口由守卫探针做；见 §4）
  hitTest(point: BackendPoint): Promise<BackendWindowInfo | undefined>
  windowList(): Promise<BackendWindowInfo[]>
  windowActive(): Promise<BackendWindowInfo | null>
  windowInfo(windowId: string): Promise<BackendWindowInfo | undefined>
  windowActivate(windowId: string): Promise<{ activated: boolean; message?: string }>
  windowMove(request: {
    windowId: string
    x: number
    y: number
    width: number
    height: number
  }): Promise<BackendWindowInfo>
  windowShow(
    windowId: string,
    state: 'minimize' | 'maximize' | 'restore',
  ): Promise<BackendWindowInfo>
  windowClose(windowId: string): Promise<void>
  appLaunch(command: string, args: string[]): Promise<import('./launch.js').LaunchHostResult>

  uiTree(
    windowId: string,
    options: { maxDepth: number; maxNodes: number },
  ): Promise<{ nodes: BackendUiNode[]; truncated: boolean }>
  uiFind(
    windowId: string,
    filter: { nameContains: string; role: string },
  ): Promise<{ candidates: BackendUiNode[] }>
  uiAction(
    windowId: string,
    request: { path: string; action: string; value?: string },
  ): Promise<BackendUiNode | undefined>
}

/** 守卫探针（CuaBackend 组合用；PowerShell 模式下由同一宿主实现） */
export interface ComputerUseGuardProbe {
  systemInfo(): Promise<{ powershell: string; uia: boolean }>
  hitTest(point: BackendPoint): Promise<BackendWindowInfo | undefined>
  windowList(): Promise<BackendWindowInfo[]>
  windowActive(): Promise<BackendWindowInfo | null>
  windowInfo(windowId: string): Promise<BackendWindowInfo | undefined>
  windowShow(windowId: string, state: 'minimize' | 'maximize' | 'restore'): Promise<BackendWindowInfo>
  windowClose(windowId: string): Promise<void>
  mouseMove(point: BackendPoint, durationMs: number): Promise<BackendPoint>
  cursorGet(): Promise<BackendPoint>
  releaseAll(): Promise<void>
}
```

要点：`port.ts` 的 `views / launchAttempts` 状态、虚拟光标动画、`noteNext / beginAction / noteStep` 都在 port 层；backend 不直接产生 UI 事件。`BackendWindowInfo` 与 `port.ts` 现有私有 `WindowInfo` 同形（阶段 3 提升为公共类型，port 改引用）。

## 4. CuaBackend 的 op 映射表

「探针」= `ComputerUseGuardProbe`（复用现有 PowerShell 宿主 op，只读 / Win32 缺口）；「显式拒绝」= 不静默忽略，返回可读错误。所有调用前均已完成 Aurora 的 `ensureCallAllowed` + 策略校验。

| 现有 host op / port 用途 | CuaBackend 实现（0.76.2） | 说明 |
| --- | --- | --- |
| `system_info` / 健康 | `metadata()` + `listToolsJson()`；`health_report` 可作诊断补充 | 握手校验 driverVersion=0.76.2、contractVersion=0.9.0、embedded=true、必要工具存在；版本/工具不符 → `E_CU_HOST_START_FAILED` |
| `cursor_get` | `get_cursor_position` | V4 验证是否为物理像素；不一致则改用探针 |
| `hit_test` | **探针**（`WindowFromPoint`） | Cua 无等价工具；策略必需，不可近似为含点矩形 |
| `mouse_move` | **探针** | Cua 的 `move_cursor` 只是 Agent overlay，**禁止**当真实指针用 |
| `mouse_click` | Cua `click`（`pid` / `window_id` / `x,y` 窗口本地 / `button` / `count` / `modifier` / `delivery_mode`） | 默认 background；未发送的结构化后台拒绝 → 一次 foreground 重试；桌面目标只有 `display_id:"primary"`（非主屏的 desktop 级点击 → 显式拒绝 / 要求窗口目标） |
| `mouse_drag` | Cua `drag`（`from_x/from_y/to_x/to_y` 窗口本地 / `duration_ms` / `button` / `modifier` / `delivery_mode`） | 同后台→前台规则；起点窗口来自命中测试；跨窗口拖拽 V4 验证 |
| `mouse_scroll` | Cua `scroll`（`direction` / `amount` / `by:"line"` / `x,y` / `delivery_mode`） | dx/dy 拆分两次；带 `modifiers` → 显式拒绝（V12 验证可否补） |
| `key_type` | Cua `type_text`（`text` / `delay_ms` / `target` / `delivery_mode`）+ `submit` 时 `press_key("return")` | `background_unavailable` → 一次 foreground 重试；文本已发出后 Enter 失败不重发文本（见 §2.4） |
| `key_chord` | Cua `hotkey`（`keys` / `target` / `delivery_mode`） | 键名映射（Aurora 的 enter/return/esc/escape 等 → Cua 词表）；同后台→前台规则 |
| `key_down` / `key_up` | 不再单独暴露给 port | `modifier` 数组随 `click` / `drag` 下发；无 `modifiers` 之外的使用方（`withModifiers` 被移除 / 由 backend 吸收） |
| `window_list` | **探针**（`EnumWindows` 完整字段） | Cua `list_windows` 缺 `className` / `foreground` / `maximized`；策略字段必须完整。Cua `list_windows` 可作 V7 对照，不用于策略或模型列表 |
| `window_active` | **探针**（`GetForegroundWindow`） | 无 Cua 等价工具 |
| `window_info` | **探针** | 同上；`debug_window_info` 是诊断工具，不采用 |
| `window_activate` | Cua `bring_to_front`（`pid` + `window_id`） | 返回结果 / 实际前台变化 V7 验证；失败 → `E_CU_ACTIVATE_FAILED`；不静默改用探针 |
| `window_move` (`move` / `resize`) | Cua `set_window_frame`（`pid` / `window_id` / `x` / `y` / `width` / `height`，桌面物理坐标） | 回读校验；V7 验证最大化窗口等场景；失败 → 可读错误 / 按验证结果改走探针 |
| `window_show`（minimize/maximize/restore） | **探针**（`ShowWindow`） | Cua 无等价工具 |
| `window_close` | **探针**（`PostMessage WM_CLOSE`） | Cua `kill_app` 是强制终止，不能冒充关闭请求 |
| `app_launch` | Cua `launch_app`（`path` / `additional_arguments`） | 只接收通过 Aurora `.exe/.com` 与名单校验的路径；启动后 5s 新窗口检测仍用探针 `window_list` + 现有 `planLaunch` / 冷却逻辑；V7 验证参数与单实例行为；不等价则按 op 改走探针 |
| `ui_tree` | Cua `get_window_state`（`pid` / `window_id` / `tree_format:"elements"` / `include_accessibility_tree:true` / `max_elements` / `max_depth`） | `elements[].element_token` → path；`role`→role；`label`→name；`automation_id`→automationId；`frame`→bounds/center（坐标系 V7 验证）；`truncated` 透传；不把 `observations` 静态行当成可操作候选 |
| `ui_find` | Cua `get_window_state` → 取 elements 在 Aurora 侧按 `role` / `nameContains` 过滤，最多 10 个候选 | `query` 参数若经 V7 证明过滤语义等价才用它减少体积；path 同 `element_token` |
| `ui_action`（invoke / set_value / focus / expand / collapse / select） | invoke→`click`（`element_token`，background）；set_value→`set_value`（`element_token` / `value`）；其它 action 仅当元素 `actions` 表明可用同名能力时走 `click` / `set_value` 等价路径，否则显式 `E_CU_BACKEND_UNSUPPORTED` | path 只能用于同一 Cua 快照空间；**不**把 Cua token 交给探针的 ui_action。V7 逐 action 验证；若整组映射保真度不够 → **整组** `ui_*` 改走探针并在 notes 记录 |
| `release_all` | no-op（Cua 无 held keys；`modifier` 在单次工具调用内由驱动处理） | 退出时仍 `endSession` + `shutdown` |
| 截图（`port.screenshot`） | **不经过 backend**：`screenshots.ts` Electron `desktopCapturer` 原样 | Cua `get_window_state` 的图像只在后端内部消费（discard）；不进入模型、不写盘、不改 `ScreenView` |

**元素 token 的新鲜度**：带 `element_token` 的 `callTool` 不再额外 `get_window_state`（否则旧 path 会被新快照作废）；若驱动返回 token 过期 / 未知元素 → `E_CU_VIEW_STALE`，要求模型重新 `computer_ui tree/find`。坐标动作触发的内部快照会刷新 token（旧 path 随之失效，和「布局变化后 path 失效」的既有口径一致；模型重 tree 即可）。V7 验证。

## 5. 错误码映射草案

Cua 的拒绝形态：`ToolResult.isError` / `errorCode`，或 `ActionResult.effect=Refused` + `error.code`，外加 `escalation.target/reason`、`hint`、`nextCall`。映射实现为一个纯函数 `mapCuaFailure(...)`（单测覆盖），**保留 Aurora 现有码的名称与语义**；新码只在 Cua 路径文案里出现（模型可见文本，非新 IPC 字段）。

| 场景 | Cua 信号（0.76.2，实测或工具契约） | Aurora 处理 / 错误码 | 给模型的话（下一步） |
| --- | --- | --- | --- |
| 后台投递不可用（Chromium / Electron 的 text / hotkey / press / scroll，或 WinUI 无 accelerator 的 hotkey） | `background_unavailable`（`event_kind`；`escalation.recommended:foreground`） | **自动**同一动作一次 foreground 重试；成功则 `escalated:true`，错误码无 | 成功：「已执行（后台投递不可用，已回退前台：真实指针会短暂移动并复原）……请截图验收。」重试也失败：`E_CU_BG_UNAVAILABLE` →「后台与前台投递都不可用，动作未执行；请重新截图确认目标未被遮挡，或改用 computer_ui / 请用户处理。」 |
| 坐标动作前无窗口快照 | `screenshot_context_missing`（`reason:window_never_read`） | 后端内部补一次原生分辨率 `get_window_state`（丢弃图）后重试；仍失败 → `E_CU_NO_VIEW` | 「请先重新 computer_screenshot 建立坐标空间（E_CU_NO_VIEW）」 |
| 快照 / 元素 token 过期或不在快照 | 过期 token / `stale_snapshot`（名称 V7 复核） | `E_CU_VIEW_STALE` | 「界面已变化，旧控件 path 失效；请重新 computer_ui tree / find 或 computer_screenshot（E_CU_VIEW_STALE）」 |
| 窗口不存在 / 已关闭 | `No window with window_id … exists.`（`DriverError.Tool`） | `E_CU_WINDOW_NOT_FOUND`；动作来自旧截图时 `E_CU_TARGET_CHANGED` 语义 | 「窗口已不存在，请重新 computer_window list / active 并 computer_screenshot（E_CU_WINDOW_NOT_FOUND）」 |
| 前台投递被遮挡 / 前台锁拒绝 | `foreground_unavailable`（拖拽工具描述：另一窗口仍遮挡起点 → 不发送） | `E_CU_INPUT_BLOCKED` | 「未执行；目标被遮挡或系统拒绝切前台，请重新截图确认可见后重试，或让用户把窗口置前（E_CU_INPUT_BLOCKED）」 |
| 提权（UIPI）/ 管理员窗口 | 前台拒绝 / SendInput 失败（名称 V10 复核） | `E_CU_INPUT_BLOCKED` | 「目标可能是管理员窗口或被系统拦截；不要重复同一动作，请用户手动处理（E_CU_INPUT_BLOCKED）」 |
| 已发送但无法确认 | `effect:unverifiable` / `suspected_noop` + `hint` / `nextCall` | **不是错误也不是成功**（无 `E_` 码；`note` 写清） | 「动作已发送，但驱动无法确认生效；请先 computer_screenshot 验收当前界面，不要重复同一动作。」 |
| 截图后窗口移动 / 缩放 / 最小化；目标换应用；显示器变化 | 由 Aurora 守卫探针 / `assertTargetAt` / `assertViewFresh` 先行发现（非 Cua 错误） | 保持 `E_CU_TARGET_MOVED` / `E_CU_TARGET_CHANGED` / `E_CU_VIEW_STALE` | 既有文案不变 |
| 窗口 / 元素 / 参数不匹配 | `DriverError.InvalidArguments` / 非法 JSON | `E_CU_BACKEND_PROTOCOL` → **失败关闭** | 「驱动拒绝了调用（可能版本不匹配）；Computer Use 会话已结束，请在设置切回 PowerShell 或重新 computer_start（E_CU_BACKEND_PROTOCOL）」 |
| shutdown 后再调用 / 传输 / 协议 / worker 错误 | `DriverError.Shutdown` / `Transport` / `Protocol` / `Worker` / `RuntimeAlreadyExists` / `Configuration` | `E_CU_HOST_FAILED` → **失败关闭**（拒绝 pending + `service.fail`） | 「Cua 驱动不可用，Computer Use 会话已结束；可重新 computer_start，或在设置切回 PowerShell（E_CU_HOST_FAILED）」 |
| 超时 | Aurora 20s 定时器（Cua 调用可能仍在转） | `E_CU_HOST_TIMEOUT` → **失败关闭**，丢弃迟到结果 | 「驱动响应超时，会话已结束；请重新 computer_start（E_CU_HOST_TIMEOUT）」 |
| 握手失败 / 原生模块加载失败 / 缺所需工具 / 版本不符 | `CuaDriver.create` 抛错 / `metadata` / `listToolsJson` 断言失败 | `E_CU_HOST_START_FAILED` | 「Cua 驱动后端启动失败（原因摘要）；会话不可用，可在设置切回 PowerShell（E_CU_HOST_START_FAILED）」 |
| 不支持的组合（scroll+modifiers；Cua 无对应语义的 ui_action） | 本地判定或 `DriverError.Tool` 的未知码 | `E_CU_BACKEND_UNSUPPORTED` | 「当前 Cua 后端不支持这个组合；请换一种方式（重新截图 / computer_ui / 去掉修饰键），或切回 PowerShell（E_CU_BACKEND_UNSUPPORTED）」 |
| 驱动建议换途径 | `escalation.target` = Pixel / Page / Session 等、非 foreground | 按 `hint` 映射为可读错误（`E_CU_BACKEND_UNSUPPORTED` / 既有码），不自动重试 | 原文 `hint` 的中文改写 + 「请重新截图确认可用途径」 |

注意：既有实现里部分 `E_CU_*` 码只出现在文档与文案中（并非结构化 IPC 字段）；本设计不改这一事实，Cua 路径新码同样以文本后缀给模型。`E_CU_BG_UNAVAILABLE` / `E_CU_HOST_*` / `E_CU_BACKEND_*` 是本设计新增的分类名。

## 6. 迁移影响清单（阶段 3 要动的文件与检查）

**shared（高风险 — 配置 Schema / 迁移，需在 risk 分支；已在 `risk/cu-cua-sdk`）**

| 文件 | 改动 |
| --- | --- |
| `packages/shared/src/config/schema.ts` | `CONFIG_VERSION = 49`；`ComputerUseSchema` 加 `backend: z.enum(['powershell','cua']).default('powershell')`（注释指向 docs/06 §28 / docs/08 §1） |
| `packages/shared/src/config/migrations.ts` | 新增 `migrateV48ToV49`（见 §2.3）+ 追加到 `MIGRATIONS` |
| `packages/shared/src/config/defaults.ts` | `DEFAULT_COMPUTER_USE` 加 `backend: 'powershell'` |
| `packages/shared/src/config/migrations.test.ts` / `schema.test.ts` | 迁移 49 条、v48→v49 默认/幂等/保留已有合法值/非法归一、Schema 默认与枚举校验 |
| `docs/08-settings-onboarding.md` | §1 示例与字段说明、CONFIG_VERSION 48→49（含 §2 迁移链与条数）；**本阶段已改** |
| `pnpm verify`（`scripts/verify-p1.mjs`） | 版本 49 / 迁移条数 49 / 脱敏等断言（需先 `pnpm build`；注意本机无 TTY 用 `--config.verify-deps-before-run=false`） |

**desktop（主进程 / backend / 装配）**

| 文件 | 改动 |
| --- | --- |
| `apps/desktop/src/main/computer-use/backend.ts` | 新增：接口、类型、纯映射工具（不 import electron） |
| `apps/desktop/src/main/computer-use/powershell-backend.ts` | 新增：包装 `ComputerUseInputHost`，行为零变化 |
| `apps/desktop/src/main/computer-use/cua-backend.ts` | 新增：SDK 动态加载、session、callTool 适配、坐标桥、错误映射、后台→前台升级、失败关闭；构造注入 guard 探针 |
| `apps/desktop/src/main/computer-use/cua-tool-map.ts`（可拆） | 纯函数：坐标 / 键名 / scroll 拆分 / 结果分类 / 错误映射，便于单测 |
| `apps/desktop/src/main/computer-use/input-host.ts` / `win-host-script.ts` | **默认路径不改协议与行为**；探针可直接用 `ComputerUseInputHost.request` 的既有 op（可能只需导出类型） |
| `apps/desktop/src/main/computer-use/port.ts` | `host: ComputerUseInputHost` → `backend: ComputerUseBackend`；把输入动作的「移动真实指针 + 宿主 click」改为按 backend 的 `click/drag/scroll/typeText/hotkey`；`withModifiers` 由 backend 吸收；结果文案按 `BackendActionOutcome` 生成（PowerShell 文案不变）；`clearSession` 同时通知 backend 清快照缓存；不再 import input-host |
| `apps/desktop/src/main/index.ts` | 按 `settings().computerUse.backend` 懒创建 / 选择一个 backend（provider）；`started` 事件预热当前 backend；`onStopped` 调 `endSession`；`dispose`/退出清理；`diagnose` 按 backend 报告；`onCrash → service.fail` 不变；默认 powershell 时绝不 import cua 模块 |
| `apps/desktop/src/renderer/settings/pages/ComputerUsePage.vue` | 「驱动后端」下拉（见 §2.3），走既有 `settingsStore.update`，不改 IPC |
| `docs/06-agent-core.md` §28 | 新增「驱动后端可插拔」小节 + 配置表 `backend` 行；**本阶段已改** |
| `docs/02-architecture.md` §2.1 / §3.1 | 进程形态（同进程 Cua 动态加载 + 默认 PowerShell 子进程）与 `computer-use/*` 模块职责；**本阶段已改** |
| `docs/07-ui-spec.md` §7 | 一行设置页下拉口径；**本阶段已改** |
| `docs/09-packaging-release.md` | ⚠️ **已被他人修改（+7 行未提交）**。阶段 3 要改打包配置前先与用户协调如何在现状上追加（不覆盖、不 stage 他人改动）；本阶段未改 |

**打包 / 依赖（阶段 3，高风险 — 发布流程相关；risk 分支）**

| 文件 | 改动 |
| --- | --- |
| `apps/desktop/package.json` | `dependencies` 加 `"@trycua/cua-driver": "0.76.2"`（精确版本） |
| `pnpm-lock.yaml` | 锁文件更新（`@ubjs/*`、`@trycua/cua-driver-win32-x64-msvc`） |
| `apps/desktop/electron-builder.yml` | `asarUnpack` 加原生包路径；`extraResources` / 许可文本（见 §7） |
| 许可证文件 | `licenses/` 放 MIT / MPL-2.0 / `node-runtime-NOTICE.md`（原文不改） |

**不改**：`packages/agent-core/**`（工具契约 / 提示词 / 门控 / run-profile）、`apps/desktop/src/preload/**`、`packages/shared/src/ipc/**`、`screenshots.ts`、`policy.ts`、`coordinates.ts`、`service.ts` 的授权逻辑、浮层渲染层、`docs/09`（阶段 2 不碰）、其他 14 个他人改动。

## 7. 打包改动草案（阶段 3 用，本阶段未改任何打包文件）

```yaml
# apps/desktop/electron-builder.yml（草案：仅在现有 asarUnpack 末尾追加，不改其他段）
asarUnpack:
  - node_modules/@lydell/node-pty/**
  # Cua Driver 原生运行时（.node / DLL 必须走真实文件路径；asar 外）
  - node_modules/@trycua/cua-driver-win32-x64-msvc/**
  - node_modules/@ubjs/node-win32-x64-msvc/**
  # 若 V13 证明 Electron 从 asar 内动态 import @trycua/cua-driver 的 ESM 失败，再追加：
  # - node_modules/@trycua/cua-driver/**
```

- `extraResources` 追加（草案）：`licenses/cua-driver-MIT.txt`、`licenses/cua-node-runtime-NOTICE.md`（内容取上游 `node-runtime-NOTICE.md`）、`licenses/ubjs-MPL-2.0.txt`（`@ubjs/*` 与 Cua 文档声明的 MPL-2.0 文本 / 源码链接）。不改 `win.signExecutable: false`、NSIS 配置与 `publish`。
- `docs/09` 对应更新：包体说明、解包配置、许可证、安装包增量、签名 / 杀软（阶段 3 先协调 docs/09 的他人改动；阶段 4 补实测数字）。

## 8. 单测与验收计划

### 8.1 单元 / 纯逻辑（新增，阶段 3）

- `cua-tool-map.test.ts`（纯函数）：物理→窗口本地坐标换算（含 150% DPI、负 origin、边界取整）；scroll dx/dy 拆分；键名映射；`background_unavailable` 判定；`mapCuaFailure` 全表（§5 每一行至少一例）；handshake 所需工具清单校验。
- `cua-backend.test.ts`（注入 fake `CuaDriverLike` / fake `callTool` 返回，不加载原生）：`ensureReady` 握手 + 工具断言；session start → `set_agent_cursor_enabled:false` → endSession → shutdown 顺序与幂等；background→foreground **仅一次**（含「已部分成功不重放」「unverifiable 不重试」「foreground 也拒绝 → 错误文案」）；超时 → 拒绝 pending / `onCrash` 一次 / 迟到结果被 epoch 丢弃；未知错误 → 失败关闭；正常业务拒绝 → 会话继续；不自动调用任何 PowerShell 输入 op；`run_steps` / `foreground_fallback` 不被使用。
- `backend-contract.test.ts`：同一套契约用例跑 fake `PowerShellBackend` 与 fake `CuaBackend`，确保接口面完整、PowerShell 全部方法转译到原 `host.request` op（对拍现有 op / payload / 返回）。
- `port` 层 fake backend：用 `vi.mock('electron')` 或把投递编排抽为不依赖 Electron 的小模块后测试——验证 `assertTargetAt` / `ensureCallAllowed` 先于 backend 调用、无截图 / 目标移动 / 换应用 / 受保护窗口都不会到达 backend；后台回退的文案与 notice 只在 Cua 出现；PowerShell 路径文案逐字不变。
- 既有回归：`apps/desktop/src/main/computer-use/*.test.ts`、`packages/agent-core/src/tools/computer-use.test.ts`、`packages/shared/src/config/*.test.ts`（含 49 条迁移）。
- 可选：`service.test.ts` 补「backend 配置切换 → stop('settings') / 下次会话选新后端」的断言（具体注入点以阶段 3 为准）。

### 8.2 静态 / 构建 / 迁移

- `pnpm --config.verify-deps-before-run=false typecheck`
- `pnpm --config.verify-deps-before-run=false vitest run apps/desktop/src/main/computer-use packages/agent-core/src/tools/computer-use.test.ts packages/shared/src/config`
- `pnpm --config.verify-deps-before-run=false format:check`
- `pnpm --config.verify-deps-before-run=false build`（改 `packages/shared` 后先 `build:packages`；对下游 typecheck / dev / smoke 消费 `dist` 生效）
- `pnpm --config.verify-deps-before-run=false verify`（迁移条数 / 版本 / 配置层真实磁盘验收；先 build）

### 8.3 冒烟 / 截图（按 AGENTS.md 档位）

- 改动命中「全量冒烟触发面」（`main/index.ts` 主进程装配、`computer-use` 跨窗口联动）→ 阶段 3 必须跑**全量冒烟**（`$env:AURORA_SMOKE='1'` + `pnpm --filter @aurora/desktop exec electron-vite dev --watch`，不是 `pnpm dev`）；同时跑定向 `AURORA_SMOKE_ONLY='3.9'` 记录 CU 断言（注意阶段 0 实测筛选未收敛到单节，以当轮 `SUMMARY` 为准）。
- 3.9 可新增的**轻量**断言：默认 `computerUse.backend === 'powershell'`；配置默认与 schema 校验；默认路径仍走 PowerShell 宿主预热 / 授权。不新增对话请求、不需要在冒烟里真的发起 Cua 输入动作；因此**不改 `smoke-llm.ts` 的计数寻址 / 定型快照**（没有新后台 LLM 链路）。
- Cua 后端的真实端到端验证：阶段 3 用 Electron dev 实例（手工 / 脚本）在配置 `backend:'cua'` 后跑受控动作矩阵（见 §9 的 V3–V12），不放进常规模拟 LLM 冒烟，避免污染基线。
- 设置页 UI 改动 → `pnpm build` 后跑定向截图 `AURORA_CAPTURE_WINDOWS='settings'`、`AURORA_CAPTURE_ONLY='settings-computer-use'`（每轮独立目录；截图检查以 `report.json` 的 checks 为准）；浮层视觉未改 → 若动了 HUD / 浮层渲染再补 `computer-use-overlay,computer-use-hud` 场景。
- 发布前（不属阶段 3）：全量单测 + 全量冒烟 + 全量截图；不主动打包 / 打 tag / 发布。

### 8.4 阶段 4 量化对比（设计口径，阈值由用户确认）

同机同应用同动作样本 ≥20 次：后台成功率、需回退前台比例、单动作 p50 / p95、宿主崩溃 / pending 泄漏、连续 200 次稳定性、安装包增量、管理员 / 杀软、回归。后台 / 前台计数来自 `BackendActionOutcome` 与无敏感内容日志（action 类、mode、escalated、reason 码），不记坐标 / 输入文字 / 截图。

## 9. 待阶段 3 验证项（可执行）

| 编号 | 假设 / 风险 | 验证方法（阶段 3） | 通过判据 / 失败处理 |
| --- | --- | --- | --- |
| V1 | Electron 44.11.3 主进程（CJS 产物）可动态加载 ESM `@trycua/cua-driver` 并 `create({embedded:true})` | Electron main 最小脚本 / 打包产物：`await import('@trycua/cua-driver')` → metadata + listToolsJson → shutdown；记录耗时、进程数 | metadata `0.76.2` / contract `0.9.0` / embedded true；无 daemon / 子进程。失败 → 停，回来问用户是否改路径 B（不得擅自切） |
| V2 | 默认 powershell 不加载 Cua 原生模块 | 构建后启动，检查进程模块 / 日志标记；对 `backend='powershell'` 会话跑动作 | 动态 import 未触发；默认行为 / 延迟与基线一致 |
| V3 | Cua overlay 可完全关闭、无残留 | `startSession` → `set_agent_cursor_enabled(false)` → background + foreground 动作后、endSession 后用 `list_windows` 对比前后窗口集合 | 无新增 Cua overlay / `AgentCursorOverlay` 窗口；无残留。失败 → 阻塞，不带 overlay 上线 |
| V4 | 坐标换算（150% DPI / 负 origin / 多屏 / 窗口本地）正确；`get_cursor_position` 单位为物理像素 | 受控页面 + 记事本 / 计算器：读目标中心 → 动作 → 读应用状态确认；看 `get_window_state` 的 `screenshotWidth/Height`；多显示器（若可测） | 点击 / 拖拽 / 滚动落在预期元素，无 1px 级偏移系统性问题（允许既有 ±2px 回执语义）；不一致 → 调整换算或该 op 用探针 |
| V5 | 后台→前台升级规则：一次、显式、不重复副作用 | Chromium/Edge、VS Code、Notepad：background 拒绝 → foreground；unverifiable（Notepad bg type）不重试；type+submit 部分失败；多步混合不重放 | 结果文案含提示、HUD notice 出现、日志计数 +1；无重复输入；失败不无限重试 |
| V6 | `effect` 语义：unverifiable ≠ 成功 | Notepad 后台 type_text（实测应用值已变但驱动说不确认） | 工具结果不写「已确认成功」，提示截图验收；模型不会被诱导重复同一动作 |
| V7 | Cua 的窗口 / UIA / 启动等价性 | `bring_to_front`、`set_window_frame`、`launch_app`（含 args、单实例）、`get_window_state`（elements→path/name/frame/center）、`set_value` / click token、各 ui_action 在 Notepad / Calculator / VS Code / Edge 上对照 PowerShell | 与现有 `computer_window` / `computer_ui` 语义一致或更优；不等价的 op / action **整组**改回探针或显式拒绝，并记 notes；不混用两套 path |
| V8 | 守卫探针缺口（hit_test / window_active / window_info / window_show / window_close / mouse_move）与 PowerShell 路径一致 | 对照同一时刻两后端读值；protected window / 重叠窗口 hit_test；最小化 / 最大化 / 还原 / WM_CLOSE | 字段与策略判定完全一致；探针不被任何 Cua 运行时拒绝触发 |
| V9 | 失败关闭 / 超时 / 崩溃：pending 无泄漏、不假装成功 | fake driver 单测 + 真实 SDK：shutdown 后调用、无原生模块、超时（可控慢调用）、重复 start / stop、20 次循环计数 pending / 监听器 | pending 全拒绝、`onCrash` 一次、会话 stop('error')、迟到结果丢弃；原生 panic 风险如实记入 notes / 阶段 4 |
| V10 | 提权目标 / UIPI 显式拒绝 | （若用户同意启动一次管理员记事本做验证）前台投递到 elevated Notepad | 可读拒绝、不重试、不静默错点；未测则明确写「未验证」 |
| V11 | 多显示器 / 非主屏 desktop 目标 | 若有第二屏：窗口目标动作；desktop scope `display_id:"primary"` 限制 | 窗口目标正常；非主屏 desktop → 可读拒绝，不静默点错 |
| V12 | 键名 / Unicode / 修饰键 / 提交 | type 中文 / emoji / 多行；hotkey ctrl+a/c/v；click/drag modifier；scroll + modifiers；type+submit | 受控页面事件日志（标题 / DOM）确认；不支持组合 → 显式 `E_CU_BACKEND_UNSUPPORTED` |
| V13 | 打包后 asarUnpack 原生加载 / 体积 / 许可 | `pnpm build` → `electron-builder --dir`（或本地未签名目录包）→ 启动打包产物，切 `backend='cua'` 完成握手 + 一次无敏感动作；量安装包差分 | 打包产物能加载 DLL / `.node`；解包包含原生文件；许可文件在位；体积增量记录（阶段 4 对照 ≤30 MB） |
| V14 | 回滚 / 迁移 | 关闭应用后改 `backend`、应用重启；`git revert` 分支测试（只在本分支 / 不 push）；v49 配置被旧版读取 | 默认 / 回滚回到 PowerShell；配置不丢其它字段；报告写清实际行为 |

## 10. 回滚与止血

- 配置层：设置页把「驱动后端」改回 PowerShell → 结束当前会话 → 下次授权走默认后端；无数据迁移反向步骤。
- 代码层：`git revert` 阶段 3 的提交（保持其它人改动不受影响，禁止 reset --hard）；撤掉 `@trycua/cua-driver` 依赖与 asarUnpack / 许可资源。
- 文档层：本阶段改的 docs/06、02、07、08 可随对应 revert 回退；`plans/` 保留设计与结论。
- 不静默切回 PowerShell、不删除报告；若 Cua 不可行，按阶段 4 的 No-Go 收尾。

## 11. 开放项 / 记录

- 阶段 4 阈值（plans/README.md §6 建议值）是否采用：待用户确认（不阻塞阶段 2/3 设计；阶段 4 前问）。
- `docs/09` 有他人未提交改动（+7 行）：阶段 3 改打包配置 / 文档前需用户协调追加方式。
- 早期工作树 `Aurora-cu` / 分支 `risk/computer-use-cua-driver` 去留：仍由用户决定，不动。
- 安装包体积增量、Defender、Elevated 目标、多显示器、真实原生崩溃：本阶段未测，已列入 §9 V9–V13 / 阶段 4。
- 上游 0.76.x 行为会变：固定 `0.76.2`，不跟随升级；工具 schema 在握手时断言，升级需重新过 V1/V7/V12。
