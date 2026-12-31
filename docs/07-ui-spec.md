# 07 · 窗口与交互设计规格

状态：`已定稿`（v1 基线；**BetaV2** 起设计语言与窗口口径更新，见 §2.3 / §2.5 / §5）

## 1. 设计原则

- **轻**：默认占用最小（提示条），完整窗口按需展开。
- **顺**：所有展开 / 收起带过渡动画，不突兀。
- **聚**：视觉统一（深色主题为主、跟随系统）、状态指示一致（AI 状态灯全局同色语义）。
- **隐**：提示条与引导窗口无任务栏图标；**主界面与设置窗口显示任务栏图标**（可最小化，
  2026-09 前端重构起对齐主流 Agent Desktop），托盘仍是统一管理入口；所有窗口可一键隐藏
  （「关闭」= 隐藏，仅托盘「退出」真正退出）。
- **拖**：能拖的窗口由**显式清单**决定（`DRAGGABLE_WINDOWS = ['chat', 'settings', 'memory', 'onboarding']`，
  `useWindowDrag` composable），模板统一用 `:class="dragClass"` 挂 `drag-region`，
  不靠各窗自己记得加 class；拖动条**可见高度 ≥ 32px**（够用户抓住）。
  右侧提示条**刻意不可拖**——它 `focusable: false`，几何完全由主进程推导（见 §2.2）。
- **缩放**：所有自家窗口支持 `Ctrl + -` 缩小、`Ctrl + +` 放大、`Ctrl + 0` 复位；
  Windows 上 `Ctrl + +` 等价于 `Ctrl + Shift + =`，数字小键盘的 `+ / -` 同样生效。
  快捷键由主进程 `before-input-event` 显式处理，不依赖隐藏的 Electron 菜单。
  **全局统一**（2026-11-14）：倍率是单一全局值（0.5–3、步长 0.1），任一业务窗口触发后
  七个业务窗口（`WINDOW_NAMES`）同步 `setZoomFactor`，并随 `window:stateChanged` 广播
  （`WindowState.zoomFactor`）；≠100% 时各窗右上角显示缩放徽标（`ZoomBadge`，
  `data-field="window.zoom-badge"`，变化时短暂高亮）。倍率落盘 `<userData>/ui-zoom.json`
  （**不进配置 Schema、不升 `CONFIG_VERSION`**，先例同 `plugin-widget-layout.json`）。
  提示条几何随倍率联动（见 §2.2）；内部浮层（自感知流光 / 流光提醒 / Computer Use）、
  插件小组件 / 对话框 / webview guest **不跟随**全局缩放（坐标算术与第三方布局独立）。

## 2. 窗口规格

> 小节编号**只增不重排**：§2.1（AI 服务窗）与 §2.4（小 AI 交互窗 / Mini Chat）两节已随窗口删除移除，
> 其余编号保持稳定，避免打断既有交叉引用。

### 2.2 右侧提示条（Edge Bar）

- **形态**：贴屏幕右缘竖条（**收起态 8×200px**），悬停展开为感知工作台（**展开态窗口 328px 宽 × 工作区高 - 48px**），置顶。
  置顶使用 `screen-saver` 等级，并在显示、展开、收起、系统显示配置变化与
  `always-on-top-changed` 事件后重新断言；另有 10 秒 watchdog 只在原生置顶状态丢失时恢复。
  不抢焦点、不改变可穿透性；独占全屏应用与 UAC 安全桌面仍由系统优先。
  **贴附显示器与屏幕侧可配置**（v21，`general.edgeBar.display` / `general.edgeBar.position`，
  docs/08 §1）：`display` = `primary`（主显示器，默认）/ `cursor`（跟随鼠标所在显示器）；
  `position` = `right`（屏幕右缘，默认）/ `left`（屏幕左缘）。设置页「常规 → 提示条」两个下拉；
  几何推导（`computeBounds` / `setEdgeBarExpanded` / `collapseEdgeBar`）全部按该显示器的工作区
  与该侧边缘计算，窗口创建 / 显示 / 两态切换时现读配置（改完即生效，无需重启）。
- **全局缩放联动（2026-11-14）**：提示条跟随全局缩放倍率 z（§1）：宿主请求宽
  `round(328×z)`；原生 shape 的竖条 `round(8×z)`×`round(200×z)`、面板左圆角 `round(28×z)`、
  竖条圆角 `round(6×z)`（`edgeBarShape(host, expanded, scale)`，纯函数 + 单测）。
  渲染层 CSS px 经 `zoomFactor` 自动 ×z，与 shape 同口径（≤1px 舍入差不可见）。
  高度仍跟工作区（`expandedEdgeBarHeight`），不随 z 缩放。系统显示缩放变化
  （`display-metrics-changed`）后主进程重新贴边 + 重算 shape（见 02 §2.2）。
- **内容（2026-10-04 自感知工作台重构；2026-10 最近理解/提醒精简）**：自感知状态总览
  （运行态 / 今日分析 / 队列 / 记忆数 / 当前文件分析进度）→ 可行动建议 → 最近理解（笔记或记录）→
  下一节课与系统摘要。
  旧版的“当前模式大卡 + 长列表系统状态”收成顶部状态摘要和底部 chips。
  「下一节」是 ClassRoom 专属摘要：`modes.current !== 'classroom'` 时整条不渲染；
  Work 模式只保留通用系统摘要与模式提示，不能复用课堂课表（Code Mode 已于 v45 删除）。
- **行为**：
  - **鼠标**悬停 → 120ms 后展开面板，移开 → 面板退出后收起；标题栏右上角是「隐藏」图标，底部主操作区固定为
    「打开主界面 / 记忆库 / 设置」**三个**入口（**BetaV2**：「打开对话窗口」更名「打开主界面」）；
  - **鼠标**点击竖条 → 打开 / 聚焦主界面（**BetaV2**：chat 已是居中主界面，不再「贴右缘滑出」，见 §2.3）；
    这是鼠标下的主操作，**展开态下竖条仍是有效点击目标**；竖条的 `title` 只在收起态出现
    （展开态面板已有同名主按钮，避免原生提示浮在面板内容上），`aria-label` 始终保留；
  - **触摸 / 触控笔**没有可靠的 hover：点按竖条直接展开 / 收起面板，不打开主界面；
    展开后由用户再次点按竖条、点「隐藏」或执行面板操作显式收起，不因触摸合成的
    hover / mouseleave 自动关闭。鼠标行为不受触摸分支影响。
  - 实现状态（前端刷新轮）：
    - 两态由 IPC **`window:setEdgeBarExpanded`** 驱动（渲染层 → preload → `WindowManager.setEdgeBarExpanded`）。
      主进程把 BrowserWindow **稳定保持在展开态宿主尺寸**（请求 328px × 工作区高 - 48px），
      两态只切换原生 `setShape`：收起态裁成贴边的 **8×200px 居中区域**，展开态裁成
      **面板列（客户区宽 − 8px，左圆角 28px 阶梯）+ 竖条 8×200px** 两块。这样展开 / 收起只做合成动画，
      不再瞬切原生窗口尺寸，也不会留下不可见的鼠标遮挡区；几何与 shape 算术在
      `main/edge-bar-geometry.ts`（纯函数 + 单测）。
    - **展开态必须跟着长高**：面板内容（自感知总览 / 提醒 / 最近理解 / 上下文 + 3 个操作按钮）
      在 200px 里装不下，只加宽会得到「看得到面板却点不到按钮」——实测按钮落在 y=278~410、窗口仅 202px 高，
      `elementFromPoint` 全部落空。稳定宿主让展开态天然使用完整高度，
      `AURORA_CAPTURE` 的 DOM 探针继续把这条钉住（见 §5.3）。
    - 渲染层鼠标悬停延迟 120ms 展开、移开延迟 220ms 收起；面板在稳定宿主内做
      **250ms 轻滑淡入 / 淡出**（右侧 20px + opacity），退出动画结束后才收回 shape。
      触摸 / 触控笔在按下时直接切换并按同一次手势去重，合成的 click 不再走鼠标的
      「打开主界面」分支。窗口隐藏时主进程会把 shape 复位为收起态。
    - **面板左圆角、`right: 8px`（2026-10-11 修订）**：面板盖住「除竖条列以外」的整个客户区
      （`left: 0; right: 8px`），左缘圆角用 `--radius-xl`；主进程的 `edgeBarShape` 用 1px 阶梯
      把窗口区域近似成同一条弧，材质因此不会从圆角外露出来（两者必须同步改）。
      8px 竖条仍叠在面板右缘之上（仍可点、仍有悬停反馈，展开态竖条 `title` 不出现）；
      实测客户区约 334px（Electron 给透明窗口补的不可见 inset 也算在窗口矩形里）。
      本面板内以“自感知总览 + 最近理解”为主要信息层级；所有分组只用轻透明 surface，
      不逐项叠加 backdrop-filter。
    - **提示条不承载对话输入（2026-10）**：快速会话仍存在且可从主界面左栏固定项进入，
      但提示条面板不再挂 `useChat`、输入框或消息流。窗口始终保持 `focusable: false`，
      悬停展开不进入键盘焦点状态。
    - **感知数据按需读取**：面板展开时才 `perception.refresh()` 并按 30s 轮询；
      收起态不拉系统感知，也不读取记忆历史。
    - **分析进度条**：有文件排队或正在分析时显示当前文件的等待 / 提取 / 分析 / 写入阶段；
      空闲、未启用或知识库不可用时整条隐藏。今日分析配额仍只由上方指标表达。
    - **顶部流光（2026-10-16：只保留顶边，删除三边与光帘）**：实际进入提取 / 分析 / 写入
      阶段时，在提示条所在显示器**顶部**显示流光：浮层是一个**覆盖整块显示器**的内部透明窗口
      （贴住屏幕上边缘的第 0 像素，不受工作区 / 任务栏影响），只在**顶边**画一条
      Apple Intelligence 光谱极光带（72px 高的光幕 + 内部流光带；配色为多色光谱：
      品红 → 紫罗兰 → 蓝（`--aurora-blue`）→ 青 → 琥珀，每层经
      `color-mix(..., transparent)` 压到 ≤36% 不透明度 + 大半径高斯模糊叠加，呈「液态弥散光」），
      其余区域完全透明且鼠标穿透；只动画合成层属性，
      不做逐帧 IPC。
      排队阶段不显示；提示条关闭、手动隐藏、勿扰、首次引导、游戏模式或
      **`appearance.awarenessGlow = false`** 期间一律隐藏，连续文件之间保持显示，
      只有整个分析批次结束后才退场。入场从低位、低透明度、强模糊展开；
      持续态以光谱光幕为底，内部两条宽而软的流光带沿着顶边流动，色相与明暗同步流转；
      退场模糊淡出约 680ms。
      叠加层通过分段遮罩、模糊、光谱流转与轻微位移模拟屏幕折射，不读取或扭曲桌面的真实像素。
      边带的遮罩在**靠屏边侧不透明、向屏内渐隐**，保证屏幕第 0 像素被填满、不出现空隙。
    - 提示条**只持久化 y**：宽高由折叠态决定、水平位置恒定贴右缘，跨启动不复用持久化宽高
      （否则收起态会继承展开态的 328px 宽）。
    - **最近理解（2026-10）**：笔记与记录按时间倒序混排，只展示最近 **5** 条；列表独立滚动，
      总数超过 5 时底部显示「更多记录」并打开记忆库。有 noteId 的行点击后经
      `awareness:presentNote` 打开记忆库、选中对应笔记并展开其日期组；无 noteId 的记录只打开
      记忆库。提示条不再调用系统默认程序打开笔记。
    - **文件自感知建议气泡（v28；2026-10 聚合）**：主进程推送可行动建议时，提示条无焦点抢占地
      展开到正常宽度。单条建议保持完整卡片；两条及以上显示「N 个文件有新提醒」折叠组，点击后
      展开可滚动的提醒列表。提醒在本次应用运行内保留，直到用户忽略；重启后不重放历史提醒。
      标题与正文允许按卡片宽度完整换行并撑高卡片，不再单行省略或两行截断；多条列表用自身滚动兜底。
      `advanced.quietHours`、提示条自身勿扰、禁用或手动隐藏时不打扰。
  - 未实现：`可穿透性可配`（尚未接入 `setIgnoreMouseEvents`）——提示条仍然整块接收鼠标事件。
  - **刻意不可拖动（本轮明确）**：提示条的 `BrowserWindow` 是 `focusable: false`
    （`window-manager.ts`），宽高与位置完全由「工作区右缘 + 垂直居中 + 折叠态」推导
    （`window-manager.ts` 里也写明了「不参与用户拖动」）。允许拖动会让**两套几何来源打架**：
    用户拖出来的位置会被下一次展开 / 收起复位，观感是「拖了没用还乱跳」。
    因此它不挂 `drag-region`，也不在 `DRAGGABLE_WINDOWS` 清单里（见 §1）。
- **可配置**：显示 / 隐藏、透明度、静默时段。提示条**启用原生 Acrylic**（2026-10-11 修订；
  此前 2026-10-04 曾退出）：面板用半透明 `--edge-bar-tint` 让 DWM 模糊后的桌面透出来，
  圆角则**用原生窗口区域按 1px 阶梯近似**（`edgeBarShape` 的 `roundLeftCorners`）。
  关键事实（2026-10-11 实测，推翻了当天早些时候的一个错误结论）：**DWM 的系统材质按窗口区域裁剪**
  —— 收起态 shape 只有 8×200 时，材质也只画在那 8×200 里（逐像素比对与「不挂材质」完全一致）。
  因此「圆角 + 真毛玻璃」可以兼得：把窗口区域也切成圆弧，圆角外就不会露出矩形材质。
  材质**只在展开态挂**，收起态是纯透明确保桌面右缘没有材质带。
  材质不可用（非 win32 / 旧 Windows / `appearance.glass = false`）时窗口底色回退不透明
  `--bg-base`，面板 tint 同时退实色（`:root[data-glass='off']`），不出现「透明窗口裸漏桌面」。
  `general.edgeBar.opacity` 仍是整窗额外透明度（`setOpacity`），不再是“有没有玻璃感”的来源。
  - 实现状态（P6+；2026-10-11 恢复 acrylic；2026-10-04 曾退出）：`general.edgeBar.opacity` 保存后即时应用（`setOpacity`，范围 0.2–1.0）；
    `general.edgeBar.quietHours` 由 `main/edge-bar-scheduler.ts` 每 30s 判定，**仅控制提示条自身显隐**，
    与 `advanced.quietHours`（控制主动打扰：课前提醒 / 敏感工具确认）职责分离、互不影响。
    可见性只在状态翻转时切换，避免反复 show 把用户刚手动隐藏的提示条拉回来。
    设置页里这两项跟着 `general.edgeBar.enabled` 显示（见 docs/08 §6.1）。
    **游戏模式联动（v30）**：检测到 Windows 游戏时，提示条若当时可见会自动隐藏；
    退出游戏后按当前开关与勿扰设置恢复。进入前已由用户手动隐藏的提示条不会在退出时被拉起。

### 2.2.1 自动化详情窗口（Automation Window）

- **定位**：自动化列表仍留在主界面；运行历史与新建 / 编辑改为**单例真实 BrowserWindow**
  （窗口名 `automation`），主界面不再承载这两个 Modal。
- **规格**：默认 `780×720`、最小 `560×480`、resizable、非置顶、无 parent、
  `skipTaskbar: false`、可最小化 / 最大化；关闭 / 取消 / Esc 均为隐藏，不退出应用。
- **内容**：窗口只承载一个视图：
  - `history`：运行历史 + Agent 对话回放；窗口内可切 Agent / Normal；
  - `editor`：按 catalog 驱动的新建 / 编辑表单。
- **打开链**：主界面的「历史 / 新建 / 编辑」经 `automation:openWindow` 发请求；
  主进程校验后复用同一个窗口，等待页面加载完成再经 `automation:windowRequest` 推送视图参数。
- **锚点**：保留 `automation.editor` / `automation.history-panel` / `automation.history-list`
  及 `.run-item` / `.run-time` / `.clickable` / `.day-head` / `.run-meta` / `.step-item` /
  `automation.replay` / `automation.run-detail`（2026-10-16：`.detail-message` 随纯文本回放一起退役），
  截图场景改为直接截 `automation` 窗口。

### 2.2.2 插件配置窗口（Plugin Config Window）

- **定位**：设置 → 插件列表只负责总览与启停；单个插件的配置、桌面小组件开关 / 层级、
  权限与扩展点、重启 / 回滚 / 卸载等管理动作收进**单例独立窗口**（窗口名 `plugin-config`）。
- **规格**：默认 `880×760`、最小 `620×520`、resizable、非置顶、无 parent、
  `skipTaskbar: false`、可最小化 / 最大化；关闭 / Esc 均为隐藏，不退出应用。
  与 memory / automation 一致启用原生 Acrylic（受 `appearance.glass` 门控）。
- **打开链**：设置页每行的「配置」按钮（`data-field="plugins.config.<id>"`）经
  `plugins:openWindow` 发请求；主进程校验插件存在后复用同一个窗口，等页面加载完成再经
  `plugins:windowRequest` 推送 `{ requestId, pluginId }`。
- **内容**：插件身份与状态头、配置表单（`plugin-config.config`，字段来自清单 `config.fields`）、
  桌面小组件显隐 / 层级（沿用 `plugins.widget-visible.<id>` / `plugins.widget-level.<id>` 锚点）、
  权限与扩展点清单、管理动作（启用 / 信任 / 重启 / 回滚 / 目录 / 日志 / 卸载）。
  扩展点区显示工具注册状态：顶部一行「本插件已注册 / 声明 · 全局已用 / 64」
  （`plugin-config.tool-face`），未注册的工具带标记；因全局上限被截断时显示
  `plugin-config.tool-face-warn` 并给出恢复办法。
  保存走 `plugins:setConfig`；重启后所有已打开的面板 / 页面 / 小组件经 `plugins:changed` 重载。
- **锚点**：`plugin-config.page` / `plugin-config.config` / `plugin-config.save` /
  `plugin-config.restart` / `plugin-config.permissions` / `plugin-config.tool-face` /
  `plugin-config.tool-face-warn`，截图场景 `plugin-config.png`。

### 2.2.3 流光提醒（Banner Notification）

> 2026-10-24 新增。**独立于**系统通知（`NotificationService` / Electron `Notification`）与
> ClassIsland 提醒的第三条提醒通道：屏幕顶端出现流光，提醒内容以置顶卡片从流光中浮现。

- **形态（两扇内部窗口）**：都不在 `WINDOW_NAMES` 里、无窗口状态机、不写几何持久化
  （位置由「提示条所在显示器 + 内容高度」唯一决定）：
  - **`banner-glow`**（光带窗）：覆盖**整块显示器** `bounds`（不用 `workArea`，避免任务栏缝隙）
    的透明浮层，只在屏幕顶边画一条 **64px** 光谱流光带（贴在屏幕第 0 像素，其余区域全透明）；
    `setIgnoreMouseEvents(true, { forward: true })` 完全鼠标穿透，因此「覆盖整屏」不等于「挡住整屏」。
  - **`banner-card`**（卡片窗）：置顶卡片，宽度按**所在显示器 DIP 宽度的比例**取（`notifications.size`
    三档：紧凑 0.20 / 标准 0.36 / 宽大 0.52，再夹取 400–560 / 640–1000 / 800–1400，且不超过
    `显示器宽 - 40`；v40 起紧凑收窄成细窄条、宽大放宽到半屏量级，标准档不变），
    水平居中、顶边下浮 **16px**；高度由内容决定 —— 首帧先按固定
    **240px** 显示，渲染层量完（`banner:measure`）立刻收缩到「卡片 + 24px」（多出来的透明区
    只存在约 1–2 帧，不再做字符数估算）；**不做鼠标穿透**（卡片上的关闭按钮要能点），
    `focusable: false` + `showInactive()` 不抢焦点，`autoplayPolicy` 显式钉成
    `no-user-gesture-required`（与 Electron 默认一致，防将来默认变化让提示音变成"要用户先点一下"）。
  - **窗口矩形 = 卡片 + 上下左右各 12px**（阴影外边距）。这条几何是硬的：透明窗口多出来的
    那块区域会挡住下面窗口的点击（透明 ≠ 可穿透），卡片缩水会在屏幕顶上留一个看不见的死区；
    截图探针按「卡片四边各留 8–16px」把这条钉住。
  - 两者都 `setAlwaysOnTop(true, 'screen-saver')` + 监听 `always-on-top-changed` 恢复；
    显示顺序**先光带、后卡片**（卡片要在流光之上）。
- **视觉（R1，Apple HIG 的克制分层）**：卡片用 `--bg-overlay` 实色填充 + 1px hairline
  （`--border-subtle` 混透明）+ `--radius-lg` 大圆角 + `--shadow-2` 柔和阴影；左侧一条
  **语义色条**（info = `--aurora-blue`、success = `--status-ok`、warning = `--status-unread`、
  error = `--status-error`，粗 `clamp(3px, 0.5cqw, 5px)`）。**禁用品牌双色渐变**
  （`--aurora-gradient` 已是纯强调色），卡片背景必须是实色（探针断言 `background-image === none`），
  不出现霓虹彩带 / 拟物。
  **2026-12「极光玻璃」重构**：实色底不变，层次全部落在伪元素 / 子元素上 ——
  卡内 `::before` 画语义色柔光与顶部高光、`::after` 画细渐变描边；标题左侧新增
  **语义徽章**（`Info` / `CircleCheck` / `TriangleAlert` / `CircleX`，取自已登记图标，不新增图标）。
  卡片自身不挂渐变，`solidBackground` 探针口径保持。
  光带是 Apple Intelligence 风格的多色光谱（品红 → 紫罗兰 → 强调色 → 青 → 琥珀），
  每层经 `color-mix(..., transparent)` 压到 ≤36% 不透明度 + 大半径高斯模糊；
  **类名与关键帧名是 `banner-glow-*`，刻意不复用自感知流光的 `glow-*` / `awareness-glow-*`**
  （共用名字会让截图探针按 `animationName` 互相误命中）。
- **内容（R2）**：标题（semibold、单行省略）+ 正文（`--text-primary`、最多 3 行
  `-webkit-line-clamp`）。正文允许为空 —— 此时卡片只显示标题，不留空的第二行；
  标题为空时服务回落成「Aurora 提醒」。
  **字号随卡片宽度流体放大**（卡片窗根节点是容器查询锚点，`cqw` = 窗口宽的 1%），
  **并按 `data-size` 档位给专属上下限与内边距**（v40 起三档差异拉开，标准档保持原值）：

  | 档位 | 卡宽（1920 屏） | 标题 | 正文 | 内边距 | 正文行数 |
  |---|---|---|---|---|---|
  | 紧凑 | 400px（细窄条） | `clamp(14px, 3.2cqw, 19px)` | `clamp(12.5px, 2.7cqw, 16px)`、至多 2 行 | `clamp(10px, 1.8cqw, 16px)` | 2 |
  | 标准 | 691px | `clamp(19px, 3.3cqw, 34px)` | `clamp(16px, 2.8cqw, 28px)`、至多 3 行 | `clamp(14px, 2cqw, 22px)` | 3 |
  | 宽大 | 998px | `clamp(24px, 3.4cqw, 44px)` | `clamp(20px, 2.9cqw, 36px)`、至多 4 行 | `clamp(18px, 2.4cqw, 30px)` | 4 |

  行高不变（标题 1.3、正文 1.45）、文字间距 `clamp(10px, 1.4cqw, 16px)`；
  关闭按钮 `clamp(30px, 3.6cqw, 40px)` 方钮，锚定**卡片**右上角
  （`.banner-card` 因此必须 `position: relative`），右侧内边距为它预留位置。
  **文字浮现与自动翻页（2026-12）**：标题按 token 拆分（CJK 逐字、拉丁逐词，> 48 token
  回退整段淡入）；正文按页显示 —— 卡内隐藏量测元素按句子累积切页，单页行数仍按档位
  （2/3/4 行），最多 **8 页**，溢出时末页以「…」收尾；多页卡在正文下方显示**页码点**
  （`data-field="banner.pageDot"`，可点击回退 / 前进）。正文上限仍为 800 字。
- **可配置（v38，设置 → 提醒页；2026-11-01 把 `size` 改成显示相对口径；v42 加自定义音效）**：
  `notifications.sound`（提示音）/ `customSoundPath`（v42：自定义音效文件路径，空 = 默认
  Win11 风格合成音）/ `volume`（0–100，提示音与语音共用）/ `speak`（语音朗读）/
  `size`（`compact` / `standard` / `large`：同时决定**卡片窗宽度**（按显示器宽比例）与**字号**，
  高度仍按内容量）/ `durationMs`（停留时长 2–30s，缺省 6s）。除 `customSoundPath` 外取值与
  默认值不变。前几项在**非流光通道**下置灰（仍可见，免得用户找不到）。`sound` / `speak` 是**总闸**：
  关掉后连请求级 `sound: true` / `speak: true` 也不越过；开着时请求级仍可让某一条静音 / 不读。
- **行为**：
  - 主进程 `BannerService`（`main/banner.ts`，**不 import electron**）负责**队列、去重、时长、
    超时兜底**：同时只显示一条，其余排队（上限 8 条，超出拒绝并回原因）；去重按
    `dedupeKey`（缺省 `title\0body`）在 3 秒窗口内合并；`durationMs` 缺省 **6000ms**、钳制 2–30s。
  - **进度卡（2026-12）**：与普通提醒共用屏幕顶端流光和卡片载体，标题下三层结构 ——
    **头行**（状态文字左、百分比数字右，等宽数字 + 小号单位）、**轨道**、**脚注**（传输细节，单行省略）；
    可选进度（未知时显示活动指示）和状态文字随任务更新。**进度卡视觉（2026-12 重做）**：
    轨道加粗并带内描边；填充是语义色渐变，内部一条斜向**流光**反复扫过、前沿有一枚**呼吸光晕**
    （与填充同宽同过渡，右端始终贴着进度前沿）；百分比在进度上涨时重挂一次短促高光（限频 800ms）；
    不确定进度改走**极光光谱条**往返扫动。动效在预览 / 截图模式与 `prefers-reduced-motion` 下全部停在终态。
    **光带层同步带上进度语义**：整条流光退成微光，按进度把前半段点亮（`clip-path` 裁切），
    前沿一枚光斑跟着走；到 100% 时整条向中间收束一次；进度未知时保持整条流转。
    任务卡没有普通提醒的时长与超时兜底，
    直到调用方结束或用户关闭。一次显示一张进度卡；普通提醒到达时暂时收起进度卡，普通提醒队列结束后恢复。
    用户关闭进度卡后该任务卡结束，调用方后续更新不会重新弹出。进度卡每次创建和更新都经过智慧提醒闸，
    被抑制时保持隐藏，后续更新在闸门放行后可重新显示。
    插件在既有 `notifications` 权限下通过 `ctx.progress.start/update/finish` 管理进度卡，插件停用时自动结束其进度卡。
    文件接收进度显示文件名、百分比、实时速度和传输方式（局域网直传 / Center 中转）。
  - **动效（2026-10-24 修过一次「弹出来没有动画」）**：
    - **入场**：卡片走 Vue `<Transition>` 的 enter —— 从流光里落下（`translate3d(0, -26px, 0)`
      + `scale(0.93)` + 淡入，540ms `--ease-spring` 收尾）；标题 token 依次上浮 +
      轻微模糊淡入（`delay = index × 18ms`），正文每页逐词 opacity + translate（不加 blur）；
      光带同时淡入并横向铺开（320ms 淡入 / 560ms `scaleX 0.94 → 1`），另有一次性极光扫开。
    - **翻页（2026-12）**：`<Transition mode="out-in">` + 方向感滑移（下一页自下而上、
      页码点回退反向）+ 一次性光泽扫过；末页不自动翻，翻页不重播提示音 / 朗读。
    - **退场**：到 `durationMs - 320ms` 把载荷置空（卡片播 leave：向上缩回 + 淡出，320ms）+ 光带淡出，
      `durationMs` 回执关窗。用户点关闭时同样先等这 320ms 再回执，动画才不会被"关窗"截断。
    - **两个硬约束**：① 动画只能靠 `<Transition>`（先插初始态、强制一帧、再切终态）——
      直接把最终 class 和元素一起挂载，浏览器不会播 transition，观感就是啪一下出现；
      ② 主进程必须**先 `showInactive()` 再推 `banner:show`**，页面在隐藏窗口里拿不到绘制帧，
      等窗口显示出来时动画已经走完。
    - `prefers-reduced-motion: reduce` 时卡片退化为 120ms 线性淡入淡出、无位移，光带的无限动画关闭。
  - 渲染层按 `effective - 320ms` 开始淡出、到点回执 `banner:dismiss(id)`；主进程另有
    `effective + 1500ms` 的**兜底定时器**（渲染进程崩掉 / 脚本异常时照样收尾，卡片不会永远挂着）。
    `effective` 由分页决定：`min(30s, max(durationMs, pages × 2800ms))`（`durationMs` 语义为下限），
    每页停留 `max(2800, ceil(effective / pages))`；渲染层在量完页数后经 `banner:measure`
    附带 `pages` 上报，主进程 `BannerService.reportPages(id, pages)` 用**同一公式**重设兜底，
    两端不漂移（公式在 `shared/src/utils/banner-content.ts`，主进程与渲染层共用）。
  - 点击卡片任意位置或右上角关闭按钮都会播完退场再回执关闭；主进程收到回执后隐藏两扇窗并推进队列。
    **2026-11-07 起带 `sessionId` 的提醒（目前只有「任务完成」）卡片可点开会话**：整张卡片是
    `role="button"`（Enter / Space 同效）、悬停给 pointer，点击先播退场，再经 `banner:activate`
    让主进程校验「当前 id + 该条的 sessionId」后打开主界面并切到该会话；右上角关闭按钮仍是
    **只关卡片**（`@click.stop`）。无 sessionId 的旧提醒保持「点卡片 = 关闭」不变。
  - **提示音（R4，2026-11-14 对齐 Windows 11 风格 + 自定义音效）**：默认提示音仍是
    Web Audio 现场合成，不新增音频资产（打包体积 / CSP / 资源缺失三件事一起省掉）。
    音色对齐 Windows 11 通知音（对本机 `Windows Notify.wav` 做包络 / 频谱实测后按特征
    重新合成，**不复制微软音频资产**）：**两音下行纯四度**（D#6 ≈ 1244.5Hz →
    A#5 ≈ 932.3Hz，正弦波），第一音 0s 起、第二音 0.2s 进入；软起音（0.14s / 0.10s
    线性爬到峰值），先快衰到约 30% 再长尾收干净（总时长约 1.3s），第二音峰值是第一音
    的 0.78 倍 —— 整体柔和、圆润、不刺耳，与 Win11「平静提示」的声音设计一致。
    每音峰值 `0.26 × volume^0.7`（默认 60% 下 ≈ 0.18，沿用 2026-11-01 的响度校准），
    末尾接压缩器（threshold -12dB / ratio 8）防叠加削波。
    **模块级复用同一个 `AudioContext`**，播放前若 `state !== 'running'`
    先 `await resume()`，再从 `currentTime + 40ms` 开始调度 —— 这是修「有时不响」的关键：
    旧实现每次 `new AudioContext()` 并把音符排在 `currentTime`（挂起时是 0），
    上下文稍后恢复时音符已经过去，于是静默。失败一律静默降级（卡片与朗读不受影响）。
    **自定义音效（v42）**：`notifications.customSoundPath` 非空时改播用户自己的音频文件 ——
    主进程经 `notifications:readSound` 读取**设置里那条路径**（不接受渲染层传路径）：
    扩展名白名单（wav / mp3 / ogg / m4a / aac / flac / webm）、大小上限 **2MB**，
    回 `{ dataBase64, mime }`；渲染层用 blob URL + `HTMLAudioElement` 播放
    （CSP `media-src 'self' blob:` 已放行，与 TTS 播放同款），音量按 0–1 线性作用。
    文件缺失 / 超限时**卡片侧静默回落默认提示音**（提醒必须有声），设置页「试听」则如实报错。
    文件选择走 `notifications:pickSound`（主进程弹选择框，渲染层无文件系统能力）；
    卡片关闭 / 换条时停止自定义音效（`stopBannerSound`，与 `tts.stop` 同一时机）。
    设置页音量行的「试听」按钮与卡片走**同一条播放链**（`banner-sound.ts`：
    有自定义播自定义、否则播合成音），用来区分「Aurora 没响」与「系统没声」。
  - **语音（R3）**：`speak` 为真且 **TTS 已配置**（`tts.enabled` + `tts.active` 指向完整 provider，
    判据与对话窗朗读共用 `renderer/shared/tts-config.ts`）时经 `tts:synthesize` 合成
    `title + '。' + body` 后播放；**未配置时静默跳过、不报错不重试**（口径同 06 §13.5）。
    `speak` 缺省跟随 TTS 配置（主进程 `voiceReadiness(settings).tts` 解算后随载荷下发）。
- **三个来源（R5）**：① Agent 工具 `notify_banner`（`safe`、不受 `agent.tools.enabled` 门控，
  06 §14）；② 插件 `ctx.banner`（`notifications` 权限，15 §3）；③ `ask_user` 提问卡片弹出时
  —— **仅当交互窗未在前台**（不可见或没有键盘焦点）才补一条，`speak: false`、`sound: true`。
  三者都走同一个 `BannerService.show()`，排队与去重因此只有一份实现。
- **截图与探针**：`banner-card.png` / `banner-card-pages.png` / `banner-card-progress.png` /
  `banner-glow.png` / `banner-glow-progress.png` 五个场景
  （内部窗口由 `captureWindows` 现取，`?preview=1` / `?preview=pages` / `?preview=progress`
  渲染固定示例内容）。
  判据只量矩形 + 计算样式：
  卡片必须与窗口同大（四边各留 8–16px）、卡宽 ≥440px、标题单行（高度按 computed
  line-height 推）、正文字号 ≥17px、标题字号 ≥20px、关闭按钮 ≥28px、正文在卡片内；
  光带贴住顶边、横向 ≥95% 视口、厚度 ≤120px，且 600ms 前后 `background-position` 真有变化。
  另各有一条**动效声明**判据：卡片要能在样式表里找到 `banner-card-enter-active` /
  `leave-active`，光带根的 `transition-duration` 含 `0.32s`（防「动画被删/改名」）。
  「提醒」设置页细节区另钉一枚「试听」按钮存在且可点。
  **2026-12 增补**：卡片需有语义徽章与 `.banner-token`（标题/正文 token 各 ≥1）；
  新场景 `banner-card-pages.png`（`?preview=pages` 长文）断言页码点 ≥2、点击末页后正文变化
  且卡高差 ≤1px；光带新增 shimmer 层（`banner-glow-drift`）。
  **进度卡**：`banner-card-progress.png`（`?preview=progress`，固定 62%）断言进度条
  填充比例 58%–66%、百分比文案、状态行存在、前沿光晕与填充右端对齐（≤2px），
  且正文与页码点不出现。
  **光带进度语义**：`banner-glow-progress.png`（光带层 `?preview=progress`，同一份 62% 载荷）
  断言已点亮段被裁到 62%（computed `clip-path` 带 `38%`）、前沿光斑中心落在 58%–66%、
  未点亮段退成微光（bloom 不透明度 ≤0.3）。

### 2.2.4 更新说明窗口（update-notice）

> 2026-12 新增。发现新版本时自动弹出的**独立内部窗口**（渲染入口 `src/renderer/update/`，
> 构建入口名 `update`），展示本次更新内容。

- **形态**：单例、居中（光标所在显示器 workArea，760×640、min 520×420、可调尺寸）、
  `frame: false` + 自绘标题栏（拖动区 + ×，Esc 关闭）、`focusable: true`、可最小化；
  **关闭即销毁**（重开重建并重新 `update:getState`，避免版本变化后展示旧说明）；
  不进 `WINDOW_NAMES`、不写几何、不参与全局缩放与窗口状态广播。
- **内容**：版本对比头（当前 → 新版本）+ 共享 Markdown 渲染器（`renderMarkdown`，
  html: false 安全管线）渲染 `releaseNotes`（权威来源为 Aurora Center
  当前发布记录 `/api/updates/current`：发现新版本后按版本号匹配取说明与发布时间，
  20k 字符截断）；无说明时显示说明缺失 + 「在 Aurora Center 查看」链接。链接地址取
  `UpdateState.releaseUrl`（由 Center 更新源推导，不再硬编码 GitHub Releases；没有地址时隐藏入口），
  经窗口外链 handler 交给系统浏览器，仅放行 http(s)。
- **操作**：`下载更新`（带进度）/ `安装并重启` / `稍后` / `忽略此版本`；
  `稍后` 与直接关窗记 `seenVersion`，`忽略此版本` 记 `ignoredVersion`（新版本到达自动失效），
  均经 `update:noticeAck` 回主进程，版本以主进程 `availableVersion` 为准（渲染层传值只做等值比较）。
- **弹窗策略**：自动检查转 `available` 且该版本未 seen / ignored 时自动弹一次
  （`<userData>/update-notice.json`，不进配置 Schema、不升 `CONFIG_VERSION`）；
  托盘「发现新版本 vX：查看更新内容」可随时重开。
- **数据口径**：`releaseNotes` / `releaseDate` 只随 `update:getState` 全量返回；
  `update:stateChanged` 广播剥离这两个字段（下载进度 tick 不重复携带大文本），
  窗口在状态 / 版本变化时重新 `getState`。
- **截图**：`update-notice.png` 场景（`?preview=1` 固定示例 + 长说明）。

### 2.3 主界面（Chat Window）

#### 2026-12 主界面简化

桌面主界面保留三栏和拖拽折叠，左栏新对话改用与导航一致的图标文字行，选中会话仅保留一层底色。对话隐藏双方字母头像，助手正文铺满阅读列，用户消息靠右用中性色气泡。

输入卡采用两行布局。上方为自增高输入区，下方左侧保留权限与计划状态，右侧排列模型、思考等级、上下文仪表及发送操作。仪表保留占用告警色，悬停或点击查看用量、缓存和累计值。窄栏优先保留操作入口，必要时换行。

主界面纵向列表及横向附件、计划选择和路径导航在还有内容的一侧逐渐模糊淡出，触顶或到底时对应边缘恢复清晰。遮罩不接收点击，不改变滚动跟随逻辑。输入文字、代码及文件正文不加模糊。

> **BetaV2**：交互窗（chat）升级为常驻**主界面**，本节规格按新口径改写；下文沿用「chat / 交互窗」
> 指同一窗口（窗口名不变，`WindowState.primary` 语义不变）。

- **主界面规格（BetaV2）**：默认 **1280×800**（min **1060×660**；2026-10-03 二次修订，
  用户口径「调大默认窗口大小」——此前 1120×720 / min 940×600）、resizable、
  **alwaysOnTop 关闭**（false）、place **center**；`frame: false`、几何持久化、
  关闭 = 隐藏 均不变（见 docs/02 §2.2）。
  **最小宽 1060 的来由**：左栏默认 240 + 主区下限 420 + 右栏默认 384 + 16 余量 ——
  低于它右栏就会被挤到 280（那时标签条只剩 132px 可用），「三栏各按默认宽并存」不再成立。
  **上限刻意不取更大**（如 1360×860）：`chat-stream-burst` 探针实测「主区越宽 → 消息里的
  图表画布每帧越大 → 软件光栅开销越大」，本机（ToDesk 虚拟显示 + 软件光栅）在 1360×860 下
  高密度流式的帧距掉到 300ms 级（比 2026-09-26 修掉的回归 137ms 还差），1280×800 是
  「明显变大、流式仍然跟手」的档位 —— 想更大就自己拖窗口（那是用户的取舍，不是默认值）。
  存量窗口有**两级抬底**：① 窗口管理器按 `minWidth/minHeight` 夹取恢复出来的几何；
  ② `v25 → v26` 迁移把仍小于新默认的 chat 几何放大一次（**只放大、不缩小**，见 docs/08 §1）。
  旧口径（约 420×640、alwaysOnTop 开启）自 BetaV2 废弃。
- **原生毛玻璃（2026-10-04，Windows 11 22H2+）**：主界面 BrowserWindow 使用
  `backgroundMaterial: 'acrylic'`，渲染层 body 透明，系统材质提供长驻窗口的桌面层次；
  页面侧栏、标题栏、输入区再叠加 CSS 玻璃作为可读性层。系统材质不可用或非 win32 时
  自动回退原有不透明 `--bg-base`，不得用透明窗口裸漏桌面。
  **2026-11-18：按 build 22621 门控**（`main/glass-support.ts`；Electron 在 Win10 上
  `setBackgroundMaterial` 静默 no-op、不抛错，不能拿 try/catch 当降级判据）。Win10（含最后的
  19045）与 Win11 21H2 不挂材质：窗口建窗即用不透明主题底色，preload 同步暴露
  `app.nativeGlassSupported = false`，渲染层强制 `data-glass="off"`（与手动关毛玻璃同一套实色令牌）。
  提示条同样生效 —— 收起态是 8px 竖条、展开态为实色面板，不存在「透明窗口 + 半透明 tint」裸漏桌面。设置窗 / 记忆库 / 自动化详情窗 /
  插件配置窗口同样启用原生 Acrylic（侧栏使用标准玻璃、内容区叠 `--glass-content` 可读性 tint）；
  提示条（§2.1）自 2026-10-11 起并入同一份材质名单；引导窗继续保持
  不透明基座，避免所有窗口同时采样桌面造成 GPU 重绘与可读性问题。
  **v32 起受 `appearance.glass` 门控**：该开关为 `false` 时窗口管理器不挂系统材质、
  底色改回不透明 `--bg-base`，已存在的窗口由 `applyGlass(false)` 即时摘除材质（关闭=实色，
  与页面令牌降级同一时刻生效）。**覆盖六个窗口**：chat / settings / memory / automation /
  plugin-config / edge-bar。
  **Electron 44 起恢复系统原生最大化**：Electron 33 的 `backgroundMaterial` 会在
  `WS_MAXIMIZE` 后把 Acrylic 锁成灰底，旧版曾用工作区缩放规避；Electron 44 已修复材质
  更新链路，chat / settings / memory 恢复调用 `BrowserWindow.maximize()` / `unmaximize()`，
  最大化期间 DWM 材质与还原后的 Acrylic 都保持正常。最大化期间几何不落盘。
  提示条仍不参与系统最大化：宿主窗口固定使用展开态尺寸，两态只由 `setShape` 切换
  可见 / 可交互区域（收起 8×200px、展开 328px），多余透明区不绘制、不接收鼠标，
  原生窗口尺寸不再参与弹出动画。
- **三栏布局（2026-09 重构起）**：`sidebar(240px, 可折叠) | main(1fr) | context(384px, 可折叠、
可拖拽调宽 280–560px，2026-10-03 起 —— 此前为固定 264px)`，
  栏间用分隔而非悬浮卡片；左右栏使用 `--bg-raised` 实体面与 `--border-strong` 分界，
  和主对话区拉开层级，避免侧栏在浅色/深色主题下都只剩一层几乎不可见的 `--fill-1`。
  主区消息与 composer 居中排布（内容列最大宽 860px），
  对齐主流 Agent Desktop 的阅读动线：
  - **左栏（2026-09-30 会话三分起）**：品牌行（单色 mark + Aurora）→「新对话」按钮
    （`data-action="chat.new-session"`，**固定创建 Agent 会话**）→
    会话滚动区**分三区**（判定与工作目录见 06 §4「会话空间」，三分区工作目录互不相同）→
    **「已归档 · N」分组**（`data-field="chat.archive-group"`，默认收起；展开后的列表是
    `data-field="chat.archive-list"`，**三个分区的会话共用这一个归档分组**）→
    底部：模式徽章 + 右栏开关（`data-field="chat.right-panel-toggle"`）+ 设置齿轮。
    三个分区自上而下（分区标题 `.group-caption` 的可读性经两轮调整，2026-09-30 定稿：
    ① 撤掉 `text-transform: uppercase` + 大字距的 eyebrow 样式 —— 中文没有大小写，
    那样只会把「AGENT对话」拉得又稀又淡；
    ② 用户反馈「不够醒目」后加强为**左侧 3px 强调色竖条（`::before`）+ `--weight-semibold` +
    `--text-base` + 主文字色** —— 与 `.nav-item.active` 的指示条同一套视觉语言。
    这两条都由 `chat-session-groups` 探针钉住：`text-transform === 'none'`、
    `font-size ≥ 13`、`font-weight ≥ 600`、`::before` 宽度 ≥ 2px 且背景色非透明）：
    1. **项目对话**（`data-field="chat.project-group"`，**常显**）：按 `projects.list` 顺序的
       **项目子分组**（子分组标题 = 项目名，标题旁 `+` 钮
       `data-action="chat.new-project-session"`，新建即绑定该项目）；
       **点项目标题行折叠 / 展开该项目的全部会话**（`data-action="chat.toggle-project"`，
       标题行是可点按钮、hover 有底色；`aria-expanded` 跟折叠态；会话数徽标；
       默认**全部展开**，折叠态只存组件内（视图偏好不落配置，重启回展开态）。
       ⚠️ 旧「当前」徽标（`data-field="chat.project-current"`）已于 v25 随全局
       `projects.current` 退役整体删除 —— 探针现为「零出现」哨兵。
       折叠动效：容器 `grid-template-rows: 0fr ↔ 1fr` 过渡（无需测量内容高度）+ 内层
       `overflow: hidden`；折叠时容器加 `inert` —— 视觉裁掉了但键盘还能 Tab 进去，
       否则会 focus 到看不见的会话项上。`+` 与折叠按钮是**同行兄弟**且 `+` 带 `@click.stop`，
       否则点「新建」会顺带把分组收起来（刚新建的会话就看不见了）。
       项目增删走 `TransitionGroup`（淡入 + 轻微位移，不「啪」地插一整块）。
       会话项 = 绑定了 `projectId` 的会话（`ChatSessionSummary.projectId`）。
       **分区标题行右侧是「添加项目」钮**（`data-action="chat.add-project"`：
       弹系统目录选择框 → 加入 `projects.list`，与设置页「会话管理 → 添加项目」
       **同一条链路、同一份口径**（`shared/projects.ts` 的 `appendProject`，
       id / 默认名都只在那里有一份）；
       整区常显正是因为它是主界面唯一的项目登记入口 —— 没有项目时也不能没有它。
       ⚠️ **v25 起项目只登记不「生效」**：全局 `projects.current` 已退役，加完项目要用于
       对话，在该项目的分组头 `+` 新建会话（`chat:setSessionProject`）即绑定。
       选择框出错 / 配置被拒不再静默：IPC 仍是 `Result<string | null>`，渲染层的
       `pickProjectEntry` 把它收敛成三态（选中 / 用户取消 / 出错，`ProjectPickOutcome`），
       出错经主区顶部居中的 `chat.project-notice` 通知报出来（**不挂在 composer 里** ——
       composer 只在对话视图挂载，而左栏这个钮在子代理 / 自动化页照样能点），
       成功给一句「已添加项目「X」」。
       **通知位置与外观（v0.8.1）**：不再固定在窗口左下角 —— 那里会压住左栏底部的
       模式徽章 / 设置齿轮，且旧实现的 `--glass-surface` 近乎透明，左栏文字透上来像
       「字体重叠」。现在渲染在 `<main>` 内、标题栏下方**顶部居中**（`position: absolute;
       top: calc(var(--head-h) + var(--space-2)); left: 50%`），实底 `--bg-raised` + 1px
       描边 + `--shadow-2`、max-width 520 可换行；`role="status"` + `aria-live="polite"`；
       左侧语义图标 + 右侧关闭按钮 + 底部 2px 自动消失进度条（成功 2.6s / 失败 6s，
       `prefers-reduced-motion` 降级为无动画）。容器 `pointer-events: none`、只有关闭按钮
       可点，不挡正文选中与点击。同一条通道也承载进入 / 退出计划模式、计划批准、标签上限、
       Computer Use 授权等 `flashProjectNotice` 回执。
       绑定项目已被删除的孤儿会话**归入 Agent对话区**显示（解析链上它们已按未绑定回落；
       展示层按 `knownProjectIds` 判定，2026-09-30 修 —— 此前它们既进不了项目分组、
       又被 Agent 分组按 `projectId === undefined` 挡掉，会从**左栏整条消失**）。
    2. **工作目录对话**（`data-field="chat.work-group"`）：**仅 Work 模式渲染**
       （`modes.current === 'work'`，ClassRoom / Code 无此区）；`space: 'work'` 的会话；
       标题行 `+` 钮 `data-action="chat.new-work-session"`。切走 Work 模式后该区隐藏
       （会话仍在，切回来照常显示）。
    3. **Agent对话**（`data-field="chat.agent-group"`）：`space: 'agent'` 或未标记的会话
       （含历史会话与 `main`）；**首行固定是 quick 会话**（沿用 `data-field="chat.quick-item"`
       锚点；提示条面板与其共用同一会话文件，见 §2.2）；标题行 `+` 钮
       （`data-action="chat.new-agent-session"`）与顶部「新对话」同效（都显式标 agent 空间）。
       旧「会话列表」锚点 `data-field="chat.session-list"` 挂在本区的列表容器上
       （Agent 空间是未标记会话的缺省分区，「主会话列表」的语义由它承接）。
       **Center 子分组（2026-10-03）**：`center-` 前缀会话在本区内拆成独立可折叠子分组
       （`data-field="chat.center-group"`，与项目子分组同一套视觉，默认展开，点标题行折叠；
       无 center 会话不渲染，行内 Center 药丸保留）。
       **旧会话自动折叠（2026-10-03）**：本地会话与 Center 子分组各自只默认展示最近 8 条
       （`RECENT_LIMIT`），溢出收进「更早 · N」折叠行（本地 `chat.older-toggle` /
       Center `chat.center-older-toggle`，默认收起，`aria-expanded` 跟展开态）；
       当前激活会话落在溢出里时强制可见（提到可见列表末尾）。折叠态均为组件内视图偏好，
       不落配置。
       **会话运行态（2026-11-07，见 06 §4.3）**：每个会话行可在标题与相对时间之间显示一枚
       8px 状态点（`data-field="chat.session-state"`，`data-state` = `running` / `unread` /
       `error`，复用 `StatusDot` 的既有三档色；空闲 **不渲染**）——`running` = 该会话仍在跑
       （前台或后台），`unread` = 切走期间已收尾，`error` = 上次请求失败。状态点也用于
       **把有状态的会话提到可见区**：与当前激活会话同一条规则，即使落在「更早」溢出里也不折叠。
       切到该会话即清掉它的未读 / 失败态；状态只存在内存（活动态），重启后由 `chat:sessions`
       的 `running` 与事件流重建。四类会话行（项目 / 工作 / Agent / 归档）共用 `SessionRow`，
       因此状态点在那里都显示。
      固定顶置项为子代理（`chat.subagent-item`）/ 自动化（`chat.auto-item`）/
      文件传输（`chat.transfers-item`）/ 计划（`chat.plans-entry`）
      —— 前三者切**主区**，计划开关右栏面板；「快速对话」不再是固定顶置项
      （它的入口随 Agent对话区下沉）。
      空态文案按分区显示：项目对话区空时不渲染
       空态（没有项目就没有分组），Agent对话区空时显示「还没有会话」（与归档分组都空的联合判定
       同旧口径，分区隐藏的 Work 区不参与该判定）。
  - **右栏「任务」标签页（Codex 式活动 + 归档）**：`data-field="chat.tasks"`，
    是右栏的默认单例标签之一，不占用标签条外的高度。面板上方 `chat.tasks-active` 显示
    需要处理的暂停项与所有 `running` 工具调用；工具结算后自动移出运行区，归档到下方
    `chat.tasks-archived`（成功 / 失败，新的在前）。归档从当前会话消息里的工具调用重建，
    刷新后仍可回看，不新增任务存储。
    - 行 `chat.task-item` 使用共享工具图标与既有语义标题（如「运行 pnpm test」「读取 src/App.vue」）；
      `task` 用子代理任务简述，MCP / 未知工具回落真实工具名；运行中转圈，归档后显示对勾 / 叉号。
    - 点击任一任务行**原位展开详情**（`chat.task-detail`）：终端任务展示命令、工作目录、Shell 与
      输出摘要；其它任务展示参数与结果。再次点击收起，不跳转会话，也不另开窗口。
    - `paused` Job 显示为 `chat.task-paused`，保留「继续」`chat.task-resume` / 「取消」
      `chat.task-cancel`，仍调用既有 Job IPC；不展示轮次、token、待办快照和步骤时间线。
    - 无任何任务时在标签页正文显示说明性空态；不恢复旧 JobPanel。
    - 展示内容受设置 `general.chat.taskSidebar` 过滤（入口：设置 → 通用 → 任务标签页）：
      八个工具类型同时过滤运行与归档，`archived` 单独控制归档区；偏好变化即时生效。
      暂停项是恢复入口，始终显示；若存在任务但全部被筛选隐藏，空态提示用户去设置中调整。
  - **会话归档（2026-09 新增）**：会话项 hover 时右侧浮出一枚「归档」图标钮
    （`data-action="chat.archive-session"`，单击即归档、**可逆、不弹确认**）；
    归档后该会话从主列表移入底部「已归档 · N」分组，**仍可点开继续对话**，此时主区头部给一条
    「已归档 · 取消归档」提示（`data-field="chat.archived-banner"`）。
    归档状态写在**会话文件自身**（`sessions/<id>.json` 的 `meta.archived`，见 06 §4），
    **不进 config.json**、归档本身不改 `CONFIG_VERSION`（当前版本见 08 §2）。
    已知边界：`chat:sessions` 目前**没有推送通道**，归档只在发出请求的那个窗口即时生效，
    其它窗口（主界面快速会话）要等下次拉列表才看得到；quick / settings 两个伪会话
    不出现在列表里，因此也不参与归档。（**唯一的例外**是会话删除：它有专属的
    `chat:sessionDeleted` 推送，见下条。）
  - **会话删除的跨窗口同步（2026-10-01，P2-22）**：真删除走 `chat:deleteSession`
    （删 `sessions/<id>.json` + 清内存态，**不可逆**，renderer 负责两步确认，主进程守卫
    在跑的 job，见 08 §7）。主进程**删除成功后**向所有窗口广播 `chat:sessionDeleted`，
    载荷 `{ sessionId }`（被删会话的 id）。chat 窗口订阅后重拉 `chat:sessions`；若被删的
    **正是当前打开的那个会话**，按「左栏最近一条会话（列表新的在前）回落，列表里再没有
    别的会话时 `chat:newSession` 新建并切过去」处理。`quick`（独立快速会话）**不作为回落
    目标**（它有左栏固定入口，落在它上面会让主界面标题变成「快速对话」）；`quick` 本身**会**出现在
    `chat:sessions` 与设置页的会话管理列表里（有消息时才落盘），因此也可以在设置页被删除
    ——语义是「清掉快速对话的历史」，与普通会话同一条 `chat:deleteSession` 链路。
  - **左栏批量管理（2026-12 新增）**：品牌行右端「批量」钮（`data-field="chat.batch-toggle"`）
    进入 / 退出批量模式。进入后全部分区**强制展开**（项目分组 / Center / 「更早」/
    「已归档」全部可见，退出后恢复原折叠态），每行左侧出现复选框
    （`data-field="chat.session-checkbox"`）——点复选框或点会话行都只切换选中、不切会话；
    行内单条归档钮暂时隐藏。固定「快速对话」行不参与左栏批量选择。
    顶部批量操作条（`data-field="chat.batch-panel"`）显示已选数量与「全选 / 取消全选」
    （`chat.batch-select-all`），提供：
    **批量归档**（`chat.batch-archive`，只处理选中的未归档会话，可逆）、
    **批量取消归档**（`chat.batch-unarchive`，只处理选中的已归档会话）、
    **批量删除**（`chat.batch-delete`，两步确认 —— 第一次点翻成「确认删除」+「取消」
    `chat.batch-cancel-delete`，第二次点才执行，不可恢复）。
    批量归档 / 删除沿用逐会话的 `chat:archiveSession` / `chat:deleteSession`
    **逐个执行**（删除成功仍逐个广播 `chat:sessionDeleted`），不新增 IPC 通道与配置字段；
    处理中禁用操作按钮。全部成功即退出批量模式并给主区顶部通知；部分失败时保留失败项选中，
    通知里报出成功数与第一条失败原因，可重试。
  - **会话自动标题（2026-10-05）**：用户可见会话发出首条需求后，主进程异步生成
    6–14 字任务名并写入 `meta.title`；成功后经 `chat:sessionTitleChanged` 推送当前会话列表，
    左栏与主区标题原位更新。生成失败时仍显示首条消息的 24 字回退标题，后续发送会自动重试；
    不新增消息、不切换会话。`awareness-` / `auto-` / `-sub` 等隐藏后台会话不参与。
  - **主区**：头部拖拽区（侧栏开关 + 状态灯 + 会话标题 + 未配置徽章 + 清空（图标钮）+
    **Windows 式窗口按钮**：`最小化`（`data-caption-btn="minimize"`，真最小化进任务栏）与
    `关闭`（`data-caption-btn="close"`，= 隐藏窗口）；双击头部拖动区切换最大化）→
    MessageList → composer。左栏、消息区和上下文栏仅在对应方向还有内容时逐渐柔化滚动边缘，
    文字与图标淡入原有底色，不铺白色或深色遮罩。液态玻璃输入卡上方保持清晰。
    **「模型 / 思考等级」两个下拉移入 composer 工具行**
    （对齐 ChatGPT / Claude Desktop；`data-field="chat.model"` /
    `chat.reasoningEffort`，旧 `chat.model` 锚点保留），「收起」文字按钮由 caption
    「关闭」按钮取代（隐藏语义不变）。
    **后台会话汇总（2026-11-07）**：左栏可收起，后台仍在跑的会话不能因此消失。主区头部在
    存在**非当前会话**的 running / unread 时显示一枚药丸按钮
    `data-field="chat.background-sessions"`（「N 个会话进行中」/「N 个会话有新结果」，
    `title` 列出会话标题），点击展开左栏；没有后台活动时不渲染。它只是入口，不替代左栏
    逐行状态点。
  - **输入卡**（见下方「输入框规格」）默认两行，顶部输入、下方选择权限和模型并发送。
    液态玻璃默认关闭。开启后，主聊天输入卡的圆角边缘折射下方消息并呈现随指针移动的高光，中央柔化，模型和思考等级按钮提高文字对比度。
    流式输出期间暂停折射，使用实色底以减少逐帧重绘；此时消息滚动区也**不再**伸到卡片下方（透镜已隐藏，重叠只会放大逐帧重绘面积），末尾按输入区实高留白只保留非流式态。滚到底时两种布局下最后一条消息位置一致，切换不跳内容。非流式时卡片上方不叠加渐变模糊。
    液态玻璃开启时，「回到最新」独立浮于输入区上方，脱离消息滚动区的边缘遮罩与透明度进场动画，使透镜能采样其下方的消息；流式期间仍保留小透镜。关闭液态玻璃时沿用原滚动区内的胶囊布局。
    权限、模型（含来源）、思考等级、上下文详解和斜杠命令五个浮层与输入卡共用液态玻璃令牌（§5.1.1）。
    滚动时透镜固定在面板边缘，斜杠菜单底部的键位提示保持可见。四个按钮悬停或展开时显示轻高光，完全权限保留警示底色和二次确认。
    「通用 → 个性化」的「液态玻璃（实验性）」同时控制输入卡和这五个浮层，切换即时生效，不依赖窗口毛玻璃或原生 Acrylic。
    流式输出时这些浮层也暂停折射。关闭液态玻璃、减少透明度或提高对比度时沿用原输入卡、浮层与分区布局。
    拖入文件或粘贴图片后，附件缩略图显示在卡内输入区上方。点工具行的仪表图标可查看上下文详解。
    **切回正在流式的会话（2026-11-07，见 06 §4.3）**：流式态属于会话运行态而不是当前视图，
    输入区恢复「正在回复中」语义（占位文案 / 停止 / 打断并发送都在），不需要等下一次事件；
    切换会话本身造成的 `streaming` 下降沿**不触发** TTS 自动朗读（自动朗读只认真正收尾的那次）。
  - **旧任务账本已移除**：右栏「上下文」不再承载 JobPanel，主界面也没有
    `chat.jobs-entry` / `chat.jobs` / `chat.job-panel`。Job 持久化、暂停续跑与取消 IPC
    仍由内核保留；桌面通过右栏「任务」标签页展示当前工具活动、归档与暂停项。
    轮次、token、待办快照和步骤时间线不再作为常驻用户界面展示。
  - **右栏功能标签 = 浏览器式多标签（2026-10-03 新增，同日升级为「可多开」）**：
    右栏顶部是一条**可多开的标签条**（`chat.ctx-tabs`，标签锚点 `chat.ctx-tab-<id>`），
    一个标签 = 一个面板实例：**文件 / 终端 / 浏览器可各开多个**（追加实例的 id 为
    `files-2` / `browser-2`…，首个实例沿用种类名），**「上下文」「任务」「计划」是单例**
    （上下文标签承载模式感知上下文栏；任务标签承载活动、归档与任务详情；计划标签是当前会话
    计划 md 文件的只读列表，见下方「计划面板」；**子代理查看器**（v46）也是单例：同一时刻跟一次运行，切换焦点
    不刷标签，见下方「子代理对话面板」）。
    初始标签集 = **「上下文 / 任务 / 文件 / 终端 / 浏览器」**（每种一个，**缺省激活「上下文」**
    —— 旧探针读的四个锚点逐字保留，任务使用新增 `chat.ctx-tab-tasks`）。
    - **开新标签**：「＋」（`chat.ctx-new-tab`）弹出 `chat.ctx-new-menu`（上下文 / 任务 / 计划 /
      文件 / 终端 / 浏览器；单例已在就切过去、不在则重建），标签总数上限 **12**。
      子代理查看器**不在这个菜单里** —— 它需要"某次运行"作为目标，入口只有对话里的
      子代理标识徽章与「子代理」页面运行卡。
    - **标签形制**：图标 + 标题 + 关闭 ✕（`chat.ctx-tab-close-<id>`，悬停 / 激活才显形，
      命中区 ≥ 24×24）。标题由**面板上报**：文件 = 当前目录名或文件名、终端 = cwd 末段、
      浏览器 = 页面标题（`page-title-updated`，回落主机名；Agent 专属标签另前置
      `Agent · `，见下方「Agent 模式」）、上下文 = 固定「上下文」、任务 = 固定「任务」。
      关闭终端标签 = `terminal:kill`（浏览器式语义：关标签就是关那个 shell）。
    - **溢出折叠 = 固定数量 + 「＋N」菜单**（2026-10-03 用户口径）：标签**不缩窄**
      （固定 88px），可见数量由标签条**实测宽度**算出
      （`capacity = max(1, ⌊(可用宽 − ＋/＋N 两枚按钮) / 88⌋)`）；放不下的收进
      `chat.ctx-tab-more`（＋N 按钮，弹出 `chat.ctx-more-menu` 列出被折叠标签，可切换 /
      可关闭）。**滑动窗口**：激活标签永远落在可见区（浏览器同款）—— 从 ＋N 菜单激活一个
      被折叠的标签时，窗口滑过去把它带回来。384px 默认宽下可见 2 个、拖到 720px 可见 5 个。
      **⚠️ 两枚按钮的宽度先留、标签后让**（2026-10-03 二次修订，用户实测「右栏缩到最小后
      加号按钮不可用」）：88px 是**舒适宽不是下限** —— 可用宽不够时标签一路让到
      `CTX_TAB_WIDTH_MIN = 48`，先把「＋N」「＋」的位置腾出来。右栏被挤到最小 280px 时
      标签条只剩 132px：标签 74px + 两枚按钮 56px + 间距 2px **正好放得下**；
      按钮是「被裁掉就没法点」的（标签条 `overflow: hidden` 兜底裁切），标签窄一点仍可点。
      护栏：`chat-ctx-tabs` 场景把右栏拖到 280，断言两枚按钮**完整落在可视区内**且
      `elementFromPoint` 真的命中「＋」并能点开新建菜单；核心公式另由
      `ctxTabsCore.test.ts` 的不变式覆盖（宽度 × 可见数 + 按钮 + 间距 ≤ 可用宽）。
    - **⚠️ 三键让位（2026-10-03 用户点名，逐字保留）**：标签条右端仍按 `--caption-w`
      （132px）留位；标签条**不横向滚动**（折叠替代滚动），`.ctx-tab-list` 带
      `overflow: hidden` —— 宽度过渡的瞬时溢出被**裁掉**，绝不会画到三键底下；
      两个下拉菜单一律**向下**弹出（在 48px 顶带之下），永不进 caption 矩形。
      护栏：`chat-right-tabs` 的 `captionPinned` / `captionTabOverlap` 保持绿；
      新场景 `chat-ctx-tabs` 另断言**菜单打开时**的矩形与三键无交集。
    - **面板生命周期**：文件 / 终端 / 浏览器面板**首次激活挂载、之后常驻**
      （切走只是 `display:none`）—— 切标签不再重载网页（v1 的「重挂载即重载」取舍已消）、
      不再重建 xterm；**「上下文」面板维持原 `v-if` 口径**（激活才挂载）：它没有本地状态。
      **内存回收（2026-10-04 性能轮）**：隐藏的**浏览器**标签在连续 10 分钟未被激活后，
      自动把 webview 导航到 `about:blank` 释放页面进程（地址、标题、标签都保留；再次激活时
      按原地址重载，可接受一次重载）。**Agent 会话占用中的标签不参与这条回收**（见下方
      「Agent 模式」），否则网页测到一半会被抽走。终端保留 shell（xterm scrollback 有 5000 行硬上限），
      文件面板无本地状态；这样常驻成本由「开过多少网页」变成「最近活跃的网页」。
      **标签是窗口级的**（不是每会话一套）：面板内容仍随当前会话变化（文件面板切会话即
      重新 bootstrap、终端标签保留自己的 shell、浏览器标签与会话无关 —— **Agent 专属标签除外**，
      每个会话一个，见下方「Agent 模式」）。
      **刻意不做跨重启记忆**：恢复浏览器 / 终端标签会在启动时偷偷加载页面、拉起 shell，
      收益不抵惊扰；宽度记忆（localStorage）不受影响。
    - **计划面板（v45，2026-11-21 重做）**：当前会话的 `<userData>/plans/<sessionId>/` 计划文件。
      **不再渲染垂直列表**（旧版「列表 + 预览」双区在窄栏 / 紧凑高度下半行裁切、标题重复）：
      - 顶部 header：`chat.plan-panel` 内的标题 / 数量 / 「只读」；
      - **只有计划 >1 时**才出现横向选择条（`chat.plan-selector`，每条 `chat.plan-chip`，带
        `data-plan-id` / `data-plan-status` / `aria-selected`）；一个计划时不渲染选择条，
        因此面板里只有一份标题；
      - 其余空间全部给单阅读区：`chat.plan-preview`（标题 / 时间 / 状态 / `当前 / 总数`）+
        `chat.plan-preview-body`（唯一纵向滚动的只读 Markdown，`renderMarkdown`；
        正文开头的一级标题会被去掉，因为标题已在 preview header 展示，避免同一句话出现两遍）；
      - 状态：待批准 / 已批准 / 已退出 / 已被取代 / 历史；**没有编辑控件**——修改走「继续完善」。
      面板必须**占满 `.ctx-pane` 整格**（`grid-row: 1 / -1`）；根容器与内容区都用
      `minmax(0, 1fr)` 明确由正文承担滚动。窄宽时选择条横向滚动、标题 / meta 自然换行，
      面板与 preview-header **不得横向溢出**（用户实测窄窗下标题列被挤成 0 的回归）。
      chip 选中项自动滚入选择条可视区；新计划置顶时自动选中，仅状态刷新不打断当前阅读。
      左栏固定入口「计划」（`chat.plans-entry`，待批准时带圆点）与计划卡头部
      「在侧边栏查看」（`data-action="chat.plan-open"`）都打开它；**不自动抢焦点切栏**。
    - **无标签页时的工具快捷入口（2026-10-03 新增，2026-10-04 移至右栏）**：右栏标签**全部关掉**之后
      （`ctxTabs.length === 0`），右栏正文区出现「工具」分组（`chat.tool-shortcuts`），
      六张卡片依次是常用右栏标签（上下文 / 任务 / 计划 / 文件 / 终端 / 浏览器，`chat.tool-open-<kind>`，
      图标与标签条 / 新建菜单同一套）。点卡片 = 打开该种类标签**并确保右栏展开** ——
      标签全关后不必再翻右上角的「＋」菜单，在右栏空态就能重开。
      本区**只在标签为空时存在**（它就是空态本身；有标签时留着只是占地方），
      位于右栏正文区、两列网格、卡片高 32px（与左栏固定项同一条命中线）。
      右栏宽度 264 → **384px 缺省**，左缘把手（`chat.ctx-resizer`）可拖拽调宽
      （**280–720px** 夹取，localStorage 记忆、双击复位；视图偏好**不进 config schema**），
      ContextPanel 的固定宽跟随 `--ctx-w`（折叠时收 0 的语义不变）。
      **左栏同样可拖拽**（2026-10-03）：右缘把手 `chat.nav-resizer`，240px 缺省、
      **200–520px** 夹取，`SessionNav` 的 `.nav-inner` 跟随 `--nav-w`（折叠时收 0 的语义不变），
      与右栏共用同一段拖拽实现（`startColumnResize`）。
      **两侧栏的实际渲染宽度 = `min(期望宽度, 窗口宽 − 另一侧宽度 − 主区下限)`**
      （2026-10-03 二次修订）：`App.vue` 的 `navEffWidth` / `ctxEffWidth` 算好后**内联**进
      `--nav-w` / `--ctx-w`（所以栏内子组件读到的就是实际宽度），窗口 resize 时重算；
      **主区下限 `MAIN_MIN_WIDTH = 420`** —— 起因是右栏上限提到 720 后，在 1120px 的窗口里
      拖到上限会把对话区挤成一条（量出来 ~175px，消息一列一个字），窗口看着像坏了。
      存储的永远是用户的**期望宽度**，窗口缩小时只是暂时显示得更窄，窗口变大即恢复。
      窗口最大化时右栏能真正拖到 720px。
      **⚠️ 横向锁死（同日修，用户实测「按钮整排消失」）**：`.app-shell` / `.nav` / `.context` /
      `.ctx-panes` / `.ctx-pane` 的列轨一律 `minmax(0, 1fr)`，面板内部处处 `min-width: 0`，
      文件预览的 markdown 容器另有 `overflow-wrap: anywhere`。此前用隐含的 `auto` 列轨，
      其下限是内容的 **min-content** —— 预览一份带长 URL / 长代码行的文件时整栏内容被撑宽，
      超出 aside 的部分被 `overflow: hidden` 裁掉：**正文被窗口右缘切断、目录条上的按钮
      整排推出可视区**（DOM 里还在，所以只查 DOM 存在性的探针全绿）。护栏是
      `chat-right-tabs` / `chat-file-project` 两条探针里的 `asideOverflowX` 与
      `fileToolbarInView` / `toolbarInView`（量矩形，不量存在）。
      **⚠️ 窗口按钮固定挂在窗口右上角**（2026-10-03 二次修订）：`WindowCaption` 从主区标题栏
      末尾移出，作为 app-shell 直属子节点 `position: fixed` 贴窗口右上角（与设置窗同款）。
      此前它排在主区标题栏的流式末尾 —— 主区一窄（右栏拖宽）整组按钮就被推出主区、
      **压在右栏 tab 条上**。配套两条：`.app-shell` 的 `--head-h`（48px）让主区标题栏与
      右栏 tab 条**同高**（顶带连续），tab 条按 `--caption-w`（132px）右侧让位，
      右栏收起时主区标题栏挂 `.head--corner` 同样让位（否则「清空」按钮落在三键底下）。
      护栏：`chat-right-tabs` 探针断言三键贴右缘、贴顶且**与 tab 矩形无交集**（`captionPinned`
      / `captionTabOverlap`）。
    - **「文件」tab（`FilePreviewPanel`，`chat.file-preview`）**：**小文件管理器 + 预览**
      （2026-10-03 起；**2026-11-12 重做视觉、补 Office 正文 / 版式双视图与系统打开**）。
      组件拆成 `renderer/chat/components/file-panel/` 下的 `FilePanelToolbar` /
      `FilePanelList` / `FilePreviewBody` 三个子组件 + `fileTypeMeta.ts`（扩展名 → 图标 /
      色相 / 类型名）+ `FileKindIcon`；`FilePreviewPanel.vue` **原路径原名保留**，只留历史栈、
      请求序号护栏与数据编排。顶部路径输入与「最近预览」（localStorage，最多 8 条）保留；
      工具条（`chat.file-bar`）＝ **面包屑 + 导航**：
      - 面包屑（`chat.file-crumbs`）以根段（`chat.file-root`）起头 —— 会话绑定了项目时根就是
        **项目文件夹**（标签「项目：<名>」），未绑定时是会话空间目录（标签「工作目录」）——
        标签与 `boundaryRoot` 的回落链同源（孤儿绑定按未绑定展示）；其后逐级可点跳转，
        末段即当前目录；深路径时面包屑自己横向滚动，不挤压右侧导航按钮；
      - 导航四钮（`chat.file-back` / `chat.file-forward` / `chat.file-up` / `chat.file-refresh`）
        是 **lucide 图标按钮**（`ArrowLeft` / `ArrowRight` / `ArrowUp` / `RotateCw`），26×26；
        此前用 `⟳ ⤴` 字形，又细又淡，且被上面那条撑破问题推出可视区 —— 两处都已修。
        **导航模型＝与浏览器同构的历史栈**：一个位置是 `{ dir, file? }`（`file` 为空即列表态），
        进目录 / 预览文件 / 点面包屑 / 上级 / 路径输入都是 push 一步（前进链在 push 时截断），
        后退 / 前进在栈里移动；预览态的「返回列表」（`chat.file-exit`）＝后退一步
        （历史里前一条正是同目录的列表态），没有可退的一步时退回当前目录的列表态。
        **搜索词 / 排序 / 选中行 / 正文·版式档位都是纯视图态，一律不进历史栈**：
        换目录清空搜索词（同层刷新保留），排序作为用户偏好跨会话保留。
      - **筛选行（`chat.file-filter`）**：即时搜索框（`.fp-search`，子串匹配、不区分大小写）
        + 清除钮 + 排序切换（名称 / 大小，再点同一键翻升降）。
        **缺省仍是「目录在前 + 名称数字感知升序」**（主进程 `file-list.ts` 的排序），
        渲染层只在用户显式切到「大小」时重排，且目录恒在前。
      - **列表视觉（`chat.file-list`）**：行（`.fp-row`，目录带 `dir` 类）**高 32px**、
        字号 `--text-sm`、圆角 `--radius-xs`、行间距 2px；每行一枚 **16px 类型图标**
        裹在 20px 的 `.fp-row-icon` 底托里，底托色 = `color-mix(… 14%, transparent)`。
        hover `--fill-2`；**选中态** `--fill-3` + `box-shadow: inset 2px 0 0 var(--accent-text)`
        左侧强调条（不用 outline，避免撑破右栏）。大小列 `--text-xs` / `--text-muted` /
        `tabular-nums`。首读用 8 行 shimmer 骨架（`prefers-reduced-motion` 关动画）；
        空态分三档（空目录 / 搜索无结果带「清除搜索」/ 无边界根）。
        **类型色**在 `.fp` 作用域集中定义 8 个色相变量（`--fp-word` 蓝 / `--fp-excel` 绿 /
        `--fp-ppt` 橙 / `--fp-pdf` 红 / `--fp-image` 紫 / `--fp-code` 青 / `--fp-archive` 琥珀 /
        `--fp-media` 品红）各写一次并配一套浅色覆盖，行内只用 `var(--fp-*)`，**不散落 hex**；
        文件夹用 `--accent-text`、未知类型用 `--text-muted`，其余一律 theme 令牌。
        **窄栏降级**：`.fp` 挂 `container-type: inline-size`，`@container (max-width: 320px)`
        隐藏大小列、预览头的修改时间、根面包屑文字（只留 House 图标）；
        **四导航钮与搜索框恒在**，所有轨道 `minmax(0,1fr)`、处处 `min-width: 0`。
        列表缺省列出根目录（上限 500 条，超出标 `truncated`）；「上级」止于边界根。
      - **预览四形态 + 双视图**：`image` 走 data URL `<img>`；`markdown` 走 shared 渲染器
        （与消息正文同一安全基线）；`text` 走 `<pre class="fp-text">`；
        **`document`（2026-11-12 新增）＝ Office / PDF 等结构化文档的干净正文**，
        复用 `.fp-markdown` 容器与同一个渲染器。预览头三行：① 返回列表 + 文件名 +
        「用默认程序打开」（`chat.file-open`，`ExternalLink`）；② 类型 pill · 大小 ·
        修改时间 · 截断标记；③ 仅 `document` 且 `layoutAvailable` 时给
        **「正文 | 版式」分段控件**（`chat.file-viewswitch`）。
        **正文**由主进程 officeparser 提取（xlsx / ods 的 CSV 转 Markdown 表格），
        **秒开、无「文件名：/ 类型：」证据头部**（那是给模型的 evidence 格式，不进面板）。
        **版式**按需触发（`preview:render`），OfficeCLI 逐页渲 PNG，
        **只能走 `<img src="data:image/png;base64,…">`** —— 生产 CSP 的 `object-src 'none'`
        与 `default-src 'self'` 会挡掉 `<embed>` / `<object>` / `<iframe src="blob:">`；
        OfficeCLI 的 html 产物**一律不 v-html**。分页**分步取**：manifest 只带首页，
        其余页按 index 单取（`preview:renderPage`），绝不一次推 N 张 base64；
        底部 `.fp-pager` 给上 / 下页与「第 n / N 页」（xlsx 按工作表、pptx 按幻灯片）。
        版式失败**自动回落正文**并给一行原因，不阻塞、不弹错。
      - **不支持预览的类型（`unsupported`）**：不再只显示一行灰字。**单击文件行即调用
        系统默认程序打开**（`preview:open`，`mode:'default'`），同时面板内给
        **信息卡**（`.fp-infocard`）：32px 类型大图标 + 文件名 + 类型 / 大小 / 修改时间
        三行元信息 + 「再次打开」与「在资源管理器中显示」（`mode:'reveal'`）。
        打开失败（系统无默认关联）把系统原文红字显示在卡内，「在资源管理器中显示」兜底。
        这是**用户直接点击的手动操作面**，不走工具确认闸门、不暴露给 Agent。
      - **边界与上限**：读盘 `preview:read`、列目录 `preview:list`、版式 `preview:render` /
        `preview:renderPage`、系统打开 `preview:open` —— **五条通道共用同一个
        `assertPreviewPath()`**（`main/preview-path.ts` 导出）：路径必须在**发起会话边界根之内**
        （复用 file-port `resolveWithin` 的 realpath 前缀校验；与文件工具不同，
        **根不可用时直接拒绝** —— `resolveWithin` 自身在缺根时是放行的，渲染层主动发起的
        通道绝不能沿用那个回落）。文本 2 MB 超限截断、图片 10 MB 上限、
        **文档 32 MiB 上限**、前 8 KB NUL 字节判二进制（`main/file-preview.ts`）；
        **二进制嗅探只读头部 8 KB，任何大小的文件都不整份进内存**（2026-11-14 修复：
        旧实现在这里整份 `readFile`，且 > 2 MB 的文件先走「截断当文本」分支，
        点 `.mov` / `.mp3` 会把 2 MB 二进制垃圾塞进渲染层 `<pre>` 并拖死主进程）；
        `.doc` / `.xls` / `.ppt` 老式二进制只给原因 + 系统打开；
        `preview:open` 的 `shell.openPath` 带 10s 超时（无关联程序会弹系统「选取应用」
        模态、这个 Promise 可能一直不回来），超时按失败报出，面板不会永远停在禁用态；
        列目录上限与排序在 `main/file-list.ts`（条目回填 `mtimeMs`，不额外 stat）。
        **两条子进程池与后台管线分离**：正文提取另实例化一个 `ExtractPool`
        （12s 超时，不与分类 / 自感知共用那个串行池，否则预览会排在几十秒队尾）；
        版式另实例化一个 office-port（产物落 `userData/office-previews/panel`，
        **不进 Agent 工具表**，Agent 侧口径零变化），引擎忙时立即回错**不排队**。
    - **「终端」标签（`TerminalPanel`，`chat.terminal`）**：PTY 交互终端
      （@lydell/node-pty + xterm 6）。**每个标签一个 shell**（2026-10-03 二次修订：
      主进程按 `terminalId` 记账，每次 `terminal:create` 出**新的** PTY、不再按窗口复用；
      每窗口上限 6 个、超限如实报错；窗口销毁时该窗口全部 shell 一起 kill、
      应用退出统一 dispose）。渲染层 xterm 是**面板实例自己的**（组件卸载即
      `dispose` + `terminal:kill`）；面板常驻（见上条）因此天然保住 scrollback ——
      模块级单例 + 容器 detach/attach 的老做法已删除。
      标签标题取 **cwd 末段**（`TerminalCreateResult.cwd`，回落「终端」），多开时彼此可辨。
      **底色固定纯黑**（2026-10-03 用户口径：终端就该是黑的；此前跟随 `prefers-color-scheme`，
      浅色系统下拿到白底黑字，与「终端」的视觉预期不符）—— 容器 `.tp-host` 与
      xterm `theme.background` 两处都是 `#000`，viewport 由 xterm 按主题着色。
      尺寸跟随用**挂在容器上的 ResizeObserver**（rAF 合并）：左 / 右栏拖拽调宽、
      窗口缩放、标签激活（常驻面板从 `display:none` 回来）都会让容器尺寸变化，
      只挂 window resize 会让 PTY 停在旧列数。
      cwd 按会话工作目录回落链解析（**创建那一刻**解析一次）；输出按 `terminalId` 过滤后
      只推给创建它的窗口；Windows 的新标签按 `general.terminal.shell` 选择 PowerShell（默认）
      或 CMD（**创建那一刻**读取，已有标签不切换）；shell 退出显示 exit code 并可重开。
      终端是**用户的手动操作面**：不进 AI 工具面、不接确认闸门。IPC：`terminal:create /
input / resize / kill` + `terminal:data / exit` 推送（on/off 成对）。
      打包：`@lydell/node-pty` 经 electron-builder `asarUnpack` 解出（.node 不能进 asar）。
      Agent 后台进程（阶段 06 T06.6，仅内部受限开关开启且隔离驱动就绪时存在）放在右栏「任务」页
      独立「后台进程」区（`data-field="chat.bg-processes"`）：每行 `data-field="chat.bg-process"`
      带 `data-state`（starting/running/stopping/stopped/exited/failed/lost）与
      `data-readiness`（pending/ready/timeout/exited-before-ready/unprobed），文案把「运行中」与「已就绪」分开显示
      （未通过独立探针时明确写「运行中 · 未就绪」），下方一行截断的最后输出摘要（已脱敏与控制序列），
      活动态行尾提供「停止」按钮（`data-field="chat.bg-process-stop"`，点击调 `process:stop` 后刷新）。
      终态记录保留在本次应用内用于区分「已停止 / 已退出 / 已丢失」，重启后清空；不显示原始 PID 输入框，
      不接入用户手动 PTY。订阅 `process:changed`（on/off 成对）即时刷新。定向截图场景
      `chat-bg-process`（仅 `AURORA_CAPTURE_ONLY` 命中时挂载）断言运行与已就绪可区分、终态可辨识。
    - **「浏览器」tab（`BrowserPanel`，`chat.browser`）**：webview 内置浏览器
      （工具条 `chat.browser-bar`：后退 `chat.browser-back` / 前进 `chat.browser-forward` /
      刷新·加载中变停止 `chat.browser-reload` / 地址栏 / 主页 `chat.browser-home`；
      缺省主页 bing.com）。四枚导航钮是 **lucide 图标按钮**（`ArrowLeft` / `ArrowRight` /
      `RotateCw` ⇄ `X` / `House`，26×26 命中区）：2026-10-03 之前用的是 `‹ › ⟳ ⌂` 字形，
      在应用字体栈里又细又淡、置灰后几乎不可见（用户口径「没有刷新、上一步等按钮」），
      故整体换成语义图标并把禁用态从 `opacity 0.35` 提到「置灰但看得见」（0.55 + `--text-muted`）。
      工具条右端另有**「新建标签页」（`chat.browser-new-tab`，2026-10-03）**：
      就地再开一个浏览器标签（新标签加载主页）—— 入口不再只藏在右栏标签条的「＋」菜单里。
      地址栏只接受
      http / https（入口即拒绝其它协议），无协议输入按主机名分流：本机地址
      （`localhost` / `127.0.0.1` / `[::1]` / `0.0.0.0`）补 `http://`，其余补 `https://`；
      **webview 设了 `allowpopups`**（不带它时 guest 的弹窗请求在图层就被丢掉、到不了主进程的
      `setWindowOpenHandler` —— 「页内点链接毫无反应」的根因，2026-10-03 实测），
      但主进程对**一切**请求返回 `deny`（不会出现真弹窗），于是 `window.open` / `target="_blank"`：
      主进程在 `did-attach-webview` 上装了 `setWindowOpenHandler`（2026-10-03 二次修订）：
      http(s) 目标**另开一个浏览器标签**（推 `browser:openTab` → 渲染层 `openCtxTab('browser')`
      → 新标签加载该地址），**当前页原地不动**；其余协议（file: / 自定义 / `about:blank`）拒绝。
      旧口径是「同窗导航」（点一下就把当前页顶掉）—— 站点本来要的是新窗口，那个语义现在被如实满足。
      `webviewTag` 只对 chat 窗口开启（window-manager.ts，guest 是独立进程不破坏沙箱）。
      加载失败（离线 / 域名不存在 / 代理不可用）在面板上给出可见提示
      （`chat.browser-failure`），不静默白屏。
      **⚠️ 应用 CSP 只注入自家窗口的页面**（2026-10-03 修复，`main/index.ts`）：
      `onHeadersReceived` 此前无条件注入 `default-src 'self'` 等指令，**连 webview 里的
      外部页面一起打瘸**（内联脚本、CDN 脚本、外域样式/图片全被拒 → 白屏或半残，
      实测复现：同一段页面在注入前 `{inline:0,ext:0}`、注入后脚本被 Chromium 明确拒绝）。
      判据改为按 `webContentsId` 归属（`BrowserWindow.getAllWindows()` 里没有的就是 guest），
      与协议 / 端口 / 开发态 URL 形态无关；`file://` 预览页同样跳过（外域页面本该由
      它自己的 CSP 约束）。
      **切标签不再重载**（2026-10-03 二次修订）：浏览器面板随标签常驻，切走只是隐藏，
      webview 只在**标签关闭**时 `remove()`；标签标题跟随页面标题
      （`page-title-updated`，回落主机名）。隐藏期间页面照常运行（与真浏览器一致）。
      **Agent 模式（v35，内置浏览器工具组，见 06 §27）**：`browser_open` 打开的标签是
      **Agent 专属标签** —— 标题前缀固定 `Agent · `（其后才是页面标题），标签条上另有徽章
      `chat.browser-agent-badge`（文案「Agent 操作中 · <detail>」，随动作更新）与停止按钮
      `chat.browser-agent-stop`（点击 = `browser:agentStop`，**只结束控制、标签页保留**）。
      主进程先 `windows.showChat()` 再推 `browser:agentOpen`，所以渲染层收到即**展开右栏、
      新建（同会话复用）并激活**该标签，用户当场看到 Agent 在页面上操作；**Agent 从不导航
      用户自己的标签**（用户正在看的页面不被顶掉）。Agent 会话占用期间该标签**不参与 10 分钟
      空闲回收**（见上方「内存回收」）；控制结束 / 空闲超时 / 用户关标签 / guest 崩溃后恢复常规
      回收。**UA 按标签隔离**：用户与 Agent 标签都可在工具条选择 Chromium 兼容默认、常见桌面 / 移动端预设或自定义 UA；Agent 标签初始值仍受 `agent.browser.compatUserAgent` 控制。选择仅在本次运行中保留；切换会重建标签并重载当前 http(s) 页面，可能丢失未提交状态。Agent 控制期间禁用切换，停止控制后可调整。Agent 忙时浏览器内容区域四边显示鼠标穿透的流光边框，空闲或停止后隐藏，并尊重减少动态效果偏好。标签关闭、崩溃、应用退出都会结束对应的 Agent 会话并把槽位还回来。
    - **Agent 展示（`show_preview` 工具 → `preview:show` 推送）**：Agent 产出的
      HTML 报告 / 网页 / 图片可以直接在右栏看，不必把内容贴进对话。工具目标两类：
      `http(s)` 网址，或**会话边界根之内**的本地文件（相对路径按会话工作目录解析，
      `file://` 转换在主进程完成；越界即拒绝 —— 校验在 `main/tools/preview-port.ts`，
      与文件工具同一个 `resolveWithin`）。推送到达时主界面**自动展开右栏并把目标投给
      「浏览器」标签**（2026-10-03 二次修订：已有浏览器标签就**复用** —— 激活中的是浏览器
      标签就用它，否则用最近激活过的那个；都没有才新建并激活），加载目标
      （本地文件的地址栏显示原始路径而不是 file:// URL）；只接受
      `sessionId === 当前会话` 的展示请求（后台会话不该顶掉用户正在看的右栏）。
  - **右栏（模式感知上下文栏）**：栏内第一张是任务清单卡
    （当前会话最后一次 `todo_write` 的结构化清单，
    无清单不渲染）；classroom = 课堂状态卡（`data-field="context.classisland-card"`，
    非 classisland provider 时整卡不渲染；内含 `context.classisland-onclass` 徽章、
    `context.classisland-current` / `context.classisland-next` 两行、无数据时
    `context.classisland-empty`）+ 今日课程卡（`data-field="context.lesson-card"`）+
    分类流水（紧凑）+ 感知文件夹打开；work = 工作目录卡（打开 + 前往设置）+ 办公提示卡；
    通用 = 系统状态卡（时间 / 电量 / 网络 / 前台应用）。**非当前模式的功能一律不渲染**。
    课堂状态卡的数据来自桥接的快照（`05 §3.4 v3`）：上课中才显示当前科目与时段，
    下节课显示「科目 · 起–止」；字段缺失按「暂无课堂状态」降级，不编造。
    （**两张项目卡已于 2026-09-30 下线**：「会话项目」绑定下拉（`context.session-project-card`）
    与「当前项目」卡（`context.project-card`，含 `context.project-unavailable` 警示徽标）
    经用户判定为无用 —— 项目信息在左栏「项目对话」分区按项目名分组已完整可见，
    绑定入口收敛为各项目分组头的 `+`（新建即绑定），项目登记与根可用性警示迁到
    设置页「会话管理」（`projects.*` 锚点 + 警示文案，见 08 §7）；
    两卡的缺席由 `chat-agent-prod-overview` 探针回归护栏钉住。
    **「文件备份」卡已于 v0.2.4 移除**：回滚 / 清理 UI 整体迁入「设置 → Agent → 电脑操控 → 文件备份」，
    主界面右栏不再展示快照列表 —— 见下文「文件备份」与 06 §11.8。）
- **麦克风（STT，BetaV2）**：composer 的麦克风按钮（`data-field="chat.mic"`）门控口径同 TTS：
  `stt.enabled && stt.active` 指向 baseUrl / model 齐全的 provider 才渲染按钮，
  **否则连按钮都不渲染**（不是 disabled）；门槛**不含 API Key**（与 `ttsReady` 同款，
  本地 whisper 类无需密钥的部署同样出现按钮，转写失败由状态提示兜底）；
  录音走 MediaRecorder → `stt:transcribe`，
  录音态用 theme.css 的 `pulse-ring` 扩散环动画。
- **完整对话**：Markdown、代码高亮、流式渲染、执行轨迹（可展开查看细节）、附件与文件拖拽发送。
  - 实现状态（P6+）：**附件拖拽已落地** —— 路径解析在 preload（`webUtils.getPathForFile`，Electron 32+ 已移除 `File.path`），
    文本提取复用分类管线的 utilityProcess 提取器（单文件上限 8000 字、单条消息最多 5 个）；提取失败的附件会在上下文里**如实标注「未读取」**，不假装已读。
  - **图片附件与缩略图预览（v22 多模态输入，见 06 §3.1）**：附件 chip 上，图片类附件
    （`png / jpg / jpeg / webp / gif / bmp`）渲染一张 **24×24 的缩略图**（`object-fit: cover`、
    圆角与 chip 一致，与 `chip tiny` 同高），chip 的 `title` 同时给出文件名（没生成缩略图时给出原因）；
    缩略图取数据 URL 走 `chat:readAttachment`（主进程读盘 → 上限 `PREVIEW_MAX_BYTES`，超出 / 读取失败时
    退回原来的纯文字 chip，**不显示占位裂图**）。
    图片本身**不走文本提取**：路径经 `chat:send` 透传到内核，按提供方
    `llm.providers.<id>.modelParams.<模型 id>.vision`（v23 起按模型绑定） 开关决定「作为图片分片下发」还是「降级为一行未读取说明」；
    未开启时 chip 上仍显示缩略图（那是本地预览，与是否送给模型无关）。
    该开关**同时决定图像工具（`view_image` / `screenshot` / `clipboard_read_image`）是否注册给模型**
    （见 06 §25）—— 开启后模型除收到图片附件外，还能主动读图 / 截屏 / 读剪贴板里的图片。
- **尺寸**：见本节开头的主界面规格（1280×800 / min 1060×660 / 居中）；位置记忆与多会话能力不变。
  - 实现状态（P6+）：**多会话列表已落地**（`chat:sessions` 列表 + `chat:newSession` 新建 + 切换）。
    标题优先取主进程异步生成的 `meta.title`（6–14 字任务名），生成前 / 失败时回落首条用户
    消息前 24 字；按最后消息时间倒序；
    空会话显示为「新会话」且不落空文件（首条消息才创建）。窗口默认会话仍为 `main`，老数据继续可读。
    （BetaV2：会话列表渲染于左栏。）
- **联动**：由提示条（面板按钮或点击竖条）与托盘菜单「显示主界面」打开；失焦默认不自动隐藏（可配置）。
- **视觉（前端刷新轮；BetaV2 起头部按上方三栏布局的主区头部为准）**：容器 `.glass` + `--radius-lg`；
  用户消息右对齐胶囊气泡、助手消息左对齐纯文本块；代码块独立卡片 + hover 显隐「复制」
  （按钮壳由渲染器直接产出，点击走容器上的事件委托）。
- **Markdown 渲染（P1，2026-10-02）**：正文与 Center Web 共用**同一个渲染器** ——
  `packages/shared/src/browser/markdown/`（markdown-it + `html:false` + highlight.js 子集，
  两端各自的 `markdown.ts` 已删除）。支持的语法与输出契约：
  标题（`#`→`h3`…`####`→`h6`，均带 `.md-h`）、段落 `.md-p`、无序 / 有序列表
  `.md-list(.md-ol)`、GFM 表格 `.md-table-wrap > .md-table`（含对齐、表头加粗、斑马纹、
  横向滚动）、引用块 `.md-quote`、提示块 `.md-admonition-{note,tip,warning,caution,important}`
  （GitHub Alerts 语法 `> [!NOTE]`）、任务列表 `.md-task(.md-task-done)`（只读 checkbox）、
  删除线 `<s>`、水平线 `.md-hr`、行内代码 `.md-inline`、代码块 `.code-block > .md-code[data-lang]`
  （含语言标注与 hljs 高亮，未知语言回落纯转义）、链接 `a.md-link`
  （外链 `target=_blank` + `rel="noopener noreferrer nofollow"`）、图片降级为 `.md-image-link`
  （生产 CSP `img-src 'self' data:` 会拦远程图，点击可看原图）。
- **公式与图表（P2，2026-10-02）**：数学公式 `$...$` / `$$...$$` 走 **KaTeX**
  （`trust:false` + `throwOnError:false`：非法公式以 `katex-error` 红字显示源码，不空白；
  字体与样式随包本地化，CSP 显式放行 `font-src 'self' data:`）。
  ` ```mermaid ` / ` ```echarts ` 围栏渲染为**可水合占位**（源码转义保留在
  `.md-chart-src`，天然构成失败保底），由宿主容器上的水合器
  （`createChartHydrator`，见 `browser/markdown/hydrate.ts`）按需异步渲染：
  懒加载分包（初始 bundle 不含两库）、按源码缓存（流式逐帧重建时命中缓存不重跑渲染器）、
  进入视口 200px 才渲染、单图源码上限（mermaid 100k / echarts 256k 字符，超出只展示源码）；
  mermaid 用 `securityLevel:'strict'`，ECharts 只吃 `JSON.parse` 出来的配置对象
  （模型给不了函数，无「执行任意 JS」路径），且强制 `animation:false`（流式期间不持续触发合成帧）。
  渲染失败 → `data-state="failed"` + 工具栏状态文案 + 源码块保持可见（**永不空白**）。
  每张图工具栏三枚按钮：复制源码 / 下载（mermaid→SVG，echarts→PNG）/ 大图（遮罩层，Esc 关闭）。
- **安全基线不变**：模型原文先转义、再套白名单标记，链接 scheme 走 markdown-it `validateLink`
  （`javascript:` 一律拒绝），绝不允许裸 `v-html` 模型原文。
  样式单源在 `packages/shared/src/browser/markdown/md.css`（经 `--md-*` 变量映射两端令牌），
  桌面与 Center Web 视觉一致；渲染结果按消息缓存（WeakMap + 内容比对），
  流式期间只有正在生长的消息逐帧重解析。
  工具栏位与样式（折叠态摘要行 / 展开态竖脊 + 节点）见下文「执行轨迹」；
  耗时是**渲染层观察到的本次调用耗时**，历史水合出来的行不伪造耗时。
  流式追加只在末尾加光标（父级 `::after`），不对每条 `delta` 重放进场动画。
- **朗读 / 停止（TTS，P6+ 语音轮）**：每条**助手**消息正文下方有一枚「朗读 / 停止」按钮，
  点它把该条回复的纯文本交给「设置 → 语音」里选中的 TTS provider 合成并播放，再点一次即停止
  （合成中与朗读中共用同一枚按钮，按下即取消在途合成 / 播放）。
  朗读状态（`合成中` / `朗读中` / `失败`）与消息正文**同行展示**（贴着正文末尾的状态文本，
  不新起浮层、不遮挡「复制」按钮）；失败只就地提示一句原因，**不影响对话与流式回复**（见 06 §13.5）。
  `tts.autoRead = true` 时**回复结束后自动朗读**最后一条助手消息，与手动点按钮走完全相同的合成 / 取消路径。
  **没有可用 TTS provider（`tts.enabled = false`，或 `tts.active` 为空 / 指向不存在的条目）时整个按钮不出现**
  —— 不占位、不留 `disabled` 态（与「思考 / 模型」下拉的「不隐藏只禁用」策略不同：朗读是增强功能，
  未配置时连修复路径都不必指）。协议与失败降级见 06 §13，联网范围见 11 §4。
- **执行轨迹（2026-10-06 请求级折叠；沿用 2026-10-01 的软胶囊 + 时间线视觉）**：
  正常完成的**一次 Agent 请求**收进一个**轨迹容器**（`AgentTrace.vue`，
  `MessageList` 在气泡内、正文 `.md` **之前**渲染；思考块与工具行都在它的展开体里）。三段式：
  - **折叠态 = 软胶囊**：`--fill-1` 底 + `--radius-sm` 圆角 + min-height 30px 的**有底色胶囊**，
    **没有描边**（悬停浮 `--fill-2`）。为什么放弃 2026-09-30 的「无盒子一行」：那一版
    affordance 近零（一条灰字 + 上下发丝线，不像可点控件）、满屏 muted 灰字没有层次
    —— 用户实测嫌丑。胶囊内从左到右：**状态图标**（运行 = 公转点 / 完成 = `CircleCheck` 绿 /
    有失败 = `CircleX` 红）→ **摘要文案**（`--text-secondary`，「<思考状态> · N 步」，
    有失败步骤补「N 个失败」）→ 右侧**总用时**（用户发送 / 首个工作事件到 done，
    包含思考、工具与图片生成；历史有可靠时间戳时照常回放，否则省略）→ chevron。
    `role="button"` 的 `.trace-head` 整行可点，`aria-expanded` 跟开合态，chevron 旋转 90°。
  - **展开态 = 左缘连续竖脊 + 节点圆点 + 限高内滚**：竖脊画在展开体上（`.trace-body::before`，
    `left: 7px; width: 1px`）；思考块与每个工具行各有一枚 7px 节点圆点骑在这条线上
    （`left: 4px`，中心 7.5px），因此"思考 → 第 1 步 → 第 2 步 → …"读起来是一条时间线。
    阅读顺序固定为 **思考 → 工具行 → 正文**（`chat-trace` 探针按 `thinkingBeforeRow > 0` 钉住）。
    **展开体限高**：`max-height: min(45vh, 480px)` + `overflow-y: auto` —— 几十步的工作历史
    不再把整页撑爆（展开瞬间的视口位移也有界），超出部分在块内滚动，可滚动时**底部渐隐**提示；
    思考块 220px 内滚是同一条思路（它先落地的）。
  - **请求级内容边界**：流式期间仍按当前逐消息轨迹实时展示；正常 `done` 后，同 `requestId`
    的助手消息合成一组。最终结论 = 最后一条正文非空的助手消息，固定显示在胶囊**之后**；
    该请求产生的所有 `displayImages` 去重后固定显示在最终结论**之后**。展开胶囊时，按时间顺序
    查看各轮思考、工具行和中间正文；最终正文不会在展开体里重复。失败 / 取消 / 轮次或预算暂停
    不套用该规则，保留原过程现场。
  - **自动折叠状态机**：`props.streaming` 的**两个边沿**各管一头 ——
    false → true（新一轮开始）把**此刻在屏的消息**登记为历史（默认折叠）；
    true → false（这一轮结束）把**本轮追加的消息**（= 到此刻还没登记过的）一并收成一行摘要。
    **收尾还有第二个触发入口（P2-20，2026-10-01）**：`props.settledRequestId`
    （`useChat` 的 `lastSettledRequestId`，done / error 分支置位、切换会话或清空时复位）。
    它负责 `streaming` 边沿**覆盖不到**的场景 —— 跨窗口观看、或中途切走再切回：
    此时本窗口全程 `streaming === false`、边沿从不触发，靠收尾信号才能把本轮轨迹与思考块收拢。
    两个入口调用**同一个** `settleRound()`（清 `thinkingOpen` + 停表 + 登记为历史），互不重复生效。
    落到渲染上就是
    `traceOpen(message) = traceOpenedIds.has(id) || thinkingTargetId === id || !historyFoldedIds.has(id)`；
    请求级胶囊默认收起，用户显式展开后保持展开；
    **历史水合出来的消息默认折叠**（整表替换时按"当时是否流式"决定是否登记为历史）；
    **用户点开就保持点开**（进 `traceOpenedIds`，跨轮不清；点收起时同时登记为"已折叠"）；
    流式期间 `thinkingTargetId` 指向的那条自动展开（否则推理藏在折叠的轨迹里看不见）。
    ⚠️ 收尾**只能按「本轮追加了哪些消息」收，不能按「哪些被打开过」收**：后者会漏掉
    **没有思考增量**的那一轮（它从没被打开过），轨迹永远停在展开态 —— 2026-10-01 用户实测的
    「模型答完了，工作过程还铺着不折叠」就是这个（回归防线：`chat-trace-fold` 探针，
    桩服务的 `SKILL_ONLY_MARKER` 分流专门造这个现场）。
  - **工具行（`AgentToolRow.vue`）**：见下条「工具行」。
    探针锚点（`chat-trace.png` / `chat-thinking-block.png` / `chat-tool-card-open.png` 依赖）：
    `.message.r-assistant .thinking`、`.thinking-head`、`.thinking-body`、`.thinking-text`、
    `.thinking.streaming .thinking-text`、`.tool-card`、`.tool-head`、`.tool-icon`（每行恰好一枚）、
    `.tool-body`（带内联 `--collapse-h`）、`.tool-args`；`.thinking` 必须仍在同气泡 `.md` **之前**。
    折叠态下展开体**仍在 DOM 里**（grid `0fr` 收成零高度、内层 `overflow: hidden`，见 §5.2）：
    `capture` 的两条探针要先读到折叠态的 `.thinking-head` 文案（含「已深度思考」）与
    `.thinking.streaming .thinking-text` 锚点，整块 `v-if` 掉会让它们在折叠的那一帧失效。
- **本次改动文件卡片（2026-11-07，对齐 DeepSeek Harness；同日按用户要求加重视觉）**：
  正常完成的请求在**最终结论之后**追加一张「本轮改动文件」**独立卡片**
  （`ChangedFilesCard.vue`，`data-field="chat.changed-files"`；`MessageList` 在最终助手消息的
  正文 / 图片之后、朗读按钮之前渲染）。数据来自主进程的 `chat:turnChanges`（口径见 06 §4.2），
  **只有内存、重启即失**（与 DSH 一致）。
  - 视觉：抬升表面（`--bg-raised`）+ 1px `--border-strong` + **左侧 3px 强调色描边** +
    `--radius-md`；头部是图标底块（30px 圆角方块、强调色 16% 填充）+「本次改动」小字 +
    主文本色 semibold 标题 + 绿/红统计**药丸**（`+A` / `-R`，等宽）。逐行 27px、文件图标按
    状态着色（新建绿 / 删除红 / 过大橙），hover 整行 `--fill-2`。底部左侧展开按钮（胶囊）、
    右侧灰色小字「点击文件在右侧预览」。
  - 文案：多文件标题「已编辑 N 个文件」、单文件标题「已编辑 <文件名>」；无改动 / 收集失败时
    **整张卡片不出现**。
  - 行 = 展示路径（工作目录内为 `/` 相对路径，家目录内 `~/…`，其余绝对路径）+ 等宽
    `+n` / `-n`；二进制显示「二进制」，超限显示「过大」，没有可对比内容显示「未统计」。
  - 折叠态先显示 **4 行**，底部「全部 N 个文件」展开、「收起」收回；行是 button，
    键盘可达，`title` 给完整路径。
  - 点行 / 标题在右栏打开该文件的「文件」标签预览（越界路径由 `preview:read` 的会话边界根
    校验如实报错）；不移植 DSH 的 review tab / hunk 视图。
  - 子代理内部写入、`run_command` 间接改的文件不列（限制见 06 §4.2）。
- **工具行（2026-09-30 轨迹重构）**：`todo_write` 渲染为**结构化清单行**
  （`data-field="chat.todo-card"`：状态圈（待办 ○ / 进行中 ◐ / 完成 ✓）+ 条目 + 进度摘要），
  `task` 渲染为**子代理行**（`data-field="chat.task-card"`：任务简述 + 「可读写」徽章 + 步骤数 +
  展开后的**独立对话视图** `SubagentConversation`）；其余工具为通用行（工具名）。
  **v46 起行尾多一枚「子代理标识徽章」**（`data-action="chat.subagent-open-panel"`：`Bot` 图标 +
  `agentName`（未到快照时回落「子代理」），运行中强调色 + 边框呼吸）：点是**在右栏打开 / 聚焦**
  这次运行的对话面板，与头部展开开关是两个动作（`<button>` 里不嵌按钮）。
  **v0.8.1 起 `task` 行的展开体只渲染对话视图**（见下「独立对话视图」），不再在后面重复
  「参数 / 结果」两块 —— 对话已包含任务指令、每次工具调用的参数与结果、最终报告，是严格超集。
  行首一行固定是：状态点 → 工具图标 → 标题 → **结果摘要**（单行省略，悬停 `AppTooltip` 看全文），
  行尾是耗时与 chevron。三条硬口径：
  ① **不再有「执行中 / 完成 / 失败」文字**：状态语义交给**状态点色**（`--status-running` /
  `--status-ok` / `--status-error`）+ `aria-label`（`.sr-state` 只给读屏器），
  逐行重复的状态文案会把轨迹刷成噪声；
  ② **结果摘要上提到行首**：`outputSummary` 挨着工具名显示（没有摘要时 running 给「进行中…」、
  终态给破折号），展开体里仍有完整结果正文；
  ③ **终态一次性确认 + 底色淡出**：状态翻到终态时状态点弹一下（`aurora-confirm`，靠
  `settledIds` 只加一次类），行底色走 `aurora-tint-out`（`--dur-tint` 800ms，纯强调色；
  错误行换 `--status-error`）淡回透明 —— "刚做完"有个交代，又不留常驻高亮底色。
  运行中的行**只保留一处** `aurora-shimmer` 扫光（行首横向亮带；卡片打底扫光与
  `aurora-edge-breathe` 边框呼吸在本轮删除，keyframes 仍留在 `theme.css` 给子代理页 / 自动化页用）。
  ④ **行首标题语义化（2026-10-01 重塑）**：通用行的标题不再是裸 mono 工具名，而是
  「动词 + 关键参数」的可读短语（`toolLabelOf` 映射：`run_command` → 「运行 <命令>」、
  `read_file` → 「读取 <路径>」、`edit_file` → 「编辑 <路径>」…，未登记的工具退回工具名；
  mono 工具名保留在 `aria-label` 里，语义不丢）。行高 24 → 28px、语义图标 13 → 14px
  （密度与 WCAG 命中区的新平衡点）。
- **任务清单与子代理（右栏）**：右栏顶部有「任务清单」卡（数据 = 当前会话消息流里最后一次
  `todo_write` 的入参，随流式实时更新；无清单时不渲染）。
- **子代理独立页面（2026-09 新增，见 `06 §19`）**：左栏固定项「子代理」
  （`data-field="chat.subagent-item"`，角标 `data-field="chat.subagent-count"` 显示本会话运行数，
  有在跑的用强调色）把**主区**切到子代理页面（`data-field="chat.subagent-page"`）。
  - 页面内容：概览条（运行数 / 进行中数 / 工具调用总数，`data-field="chat.subagent-summary"`）+
    每次运行一张卡（`data-field="chat.subagent-run"`：状态点 + 任务简述 +
    **权限徽章**（`data-field="chat.subagent-perm"`：`write` = 「可读写」强调色 / 缺省「只读」中性色，
    见 `06 §19.2`）+ 状态 + 工具调用数 + 相对时间与耗时 + 「查看对话」折叠
    （点 `›`，锚点 `data-action="chat.subagent-conversation-toggle"`）+
    **两个缩放级别**（不同时出现，避免同一段内容说两遍）：折叠 = 紧凑轨迹（`SubagentTrace`：
    进度条 + 步骤时间线 + 报告 `data-field="chat.subagent-report"`），
    展开 = 独立对话视图（见下条））；无运行时给空状态说明。
  - **独立对话视图**（2026-09，`SubagentConversation.vue`，根锚点 `data-field="chat.subagent-conversation"`，
    见 `06 §19.3`）：展开后渲染 `SubagentSnapshot.messages`。**v0.8.1 起与普通对话同一套排版语言**
    （此前是独立的气泡 + 边框工具卡，与主对话明显两种观感）：
    - 每轮 = `.conv-turn`（24px 头像列 + 内容列）；**主代理的任务指令右对齐**、强调色浅填充胶囊
      （`.conv-bubble.user`），与主对话的「用户气泡」同款；
    - **子代理正文左对齐、不套气泡**，走共享 Markdown 渲染器（`renderMarkdown` → `.md`，
      与 `MessageList` 同一份安全基线：先转义再白名单标记，绝无裸 `v-html`）；最后一条有正文的
      助手消息标 `最终报告`（`.conv-report-tag`，正文仍是 `.conv-bubble.report`）；
    - **工具调用是轨迹行**：左侧竖脊 + 节点圆点、状态点色 + 每行一枚语义图标 +
      `toolLabelOf()` 可读标题（「读取 <路径>」「运行 <命令>」…，未登记回落 mono 工具名）+
      结果摘要，点开看参数与结果全文（`.conv-tool` 保留为锚点；
      v0.8.1 前是带描边的独立小卡片）；
    - 顶部元信息行（名字 / 三档权限 / 模型 / 可用工具数）在 `showMeta !== false` 时渲染，
      工具清单挂 `AppTooltip`（窄栏不再铺满整行）；侧栏面板头部已有同样信息，那里传 `false`；
    - 超限时底部如实标出「中间已省略」；最底部保留一句只读说明。
    与 `task` 工具卡的展开体、「子代理」页面、右栏查看器**共用同一个组件**，四处观感一致。
  - **v0.8.1 探针锚点不变**：`.conv-turn` / `.conv-tool` / `.conv-bubble.user` /
    `.conv-bubble.report` / `.conv-report-tag` 仍由 capture 断言；新增断言对话里存在
    `.conv-turn.assistant .md`（正文真的走了 Markdown 渲染）与头像列。
  - **只读口径**：对话视图里**没有输入框 / 发送键 / 任何干预入口**（子代理的生死跟着父请求，
    要中止就中止父请求，这句提示写在视图底部）。capture 探针按「容器内不存在 `textarea` /
    `input` / `contenteditable`」来钉这条口径 —— 注释不算证据。
  - **它不是会话**：`view` 是 `chat/App.vue` 的独立状态
    （`'chat' | 'subagents' | 'automations' | 'transfers'`；后两项分别见下文
    「自动化页规格」「文件传输页规格」），
    切过去**不动** `sessionId`、不触发水合、不清空消息；输入区与右栏照旧，随时可切回
    （页头「回到对话」按钮 `data-action="chat.subagent-back"`，左栏点任意会话也会切回）。
  - 数据来源：`useChat().subagentRuns` —— 实时 `subagent` 事件（本会话内存）与
    消息流里 `task` 工具卡的持久化快照（重启后仍可回看）按 `callId` 合并，实时那份优先。
  - **结构化证据**：快照带 `evidence` 时，独立对话视图在正文报告下追加可折叠的
    「子代理证据」区，展示触及文件、关键工具结果、失败 / 未完成项与实际档位 / 模型；
    老快照没有该字段时完全不渲染。证据只保留摘要，不复制完整工具输出。
  - **多运行（2026-10-18）**：同轮多个 `task` 并行时，页面按运行逐张渲染、概览条显示
    「共 N 次运行 / M 个进行中」（`M` 来自 `status === 'running'`），侧栏角标同样是运行数；
    每条运行各有权限徽章与对话折叠，互不干扰。并发上限与写子代理串行见 `06 §19.5`。
  - **v46 具名子代理**：运行卡头多一枚**名称徽章**（`data-field="chat.subagent-agent"`，
    取快照的 `agentName`；通用子代理 / 老快照没有该字段时不渲染），权限徽章扩成三档
    （只读 / 可读写 / 可执行，`access ?? permission`），`run-meta` 追加 `providerId/model`，
    行尾多一枚「在侧栏查看对话」（`data-action="chat.subagent-open-panel"`）。
- **子代理对话面板（v46，右栏）**：右栏标签种类 `subagent`（**单例**，`CtxTabKind` 多一项；
  不在「＋」新建菜单里）。容器锚点 `data-field="chat.subagent-panel"`，头部依次是
  名称（`chat.subagent-panel-title`）/ 状态（`chat.subagent-panel-status`）/
  权限徽章（`chat.subagent-panel-access`）/ 模型（`chat.subagent-panel-model`）/ 耗时，
  正文复用 `SubagentConversation`（只读口径与页面一致）。
  **v0.8.1 起不再单列「任务指令」两行**：对话视图的首条消息就是主代理的任务指令气泡，
  同一段文字出现两遍只会挤占窄面板的高度。
  空态锚点 `chat.subagent-panel-empty`（切到没派过子代理的会话时）。
  - **打开 / 聚焦**：`App.vue` 的 `openSubagentPanel({ callId, taskId })` 统一入口 ——
    `contextOpen = true` → `ensureKind('subagent')` → 写焦点 → `nextTick` 后标题设成子代理名
    （空名回落种类默认名「子代理」；**不加「子代理 · 」前缀**：88px 标签宽只放得下 4–6 个字）。
    再点另一枚标识只换焦点（不新建标签），关掉后从同一入口重开。
  - **实时**：数据源与工具卡 / 子代理页面同一份 `subagentRuns`（实时事件优先、历史快照补齐），
    运行中打开即随事件刷新；焦点运行消失时回落最近一次运行，没有则空态。
  - 探针：`chat-subagent-panel` 场景点对话里的标识徽章 → 断言右栏标签与面板出现、
    对话轮数 > 0、容器内无输入元素；收尾关掉该标签并切回对话。
- **轨迹 / 工具行的生命周期动效（2026-10-01 重塑后）**：
  轨迹容器折叠 ⇄ 展开走 **grid `0fr ↔ 1fr` 高度过渡**（`--dur-base`，`prefers-reduced-motion`
  降级为瞬时）：终点是 `1fr` —— **每一帧都按当下内容现解**，动画期间内容再长也不会被裁掉
  （这正是实测高度动画的病根，grid 方案不量高度、从根上避开；见 §5.2 硬约定②）。
  思考块自己的开合仍走 `name="fade"`（`v-if` 挂载式，正文 220px 内滚，高度动画对它本就不适用）；
  轨迹**运行中只有一处扫光** —— 折叠胶囊下缘一条 `aurora-shimmer` 亮带（1px 高）；
  工具行运行中另有一条行首横向亮带（每行至多一条，与上面那条不同元素）；
  工具行终态一次性确认（状态点 `aurora-confirm`）+ 行底色淡出（`aurora-tint-out` / `--dur-tint`）；
  工具行进场上浮淡入并按序错开（`TransitionGroup name="tool"`，第 2/3/4 行依次 +40/80/120ms）。
- **思考块的流式动效（2026-09；2026-09-30 轨迹重构后收敛）**：流式期间只有**一处**活性表达
  —— 轨迹摘要行下缘的扫光（`AgentTrace` 的 `.trace-head.shimmer::after`），
  思考块自己的边框呼吸与卡头扫光**已删除**（同一屏多处动效会打架）；
  块头保留**公转指示点**（`.think-orbit.spin`，复用全局 `aurora-spin`）与尾部光标，
  块头显示已思考秒数；
  **块内自动翻滚**：新的思考增量到达时把 `.thinking-text` 跟到最新一行，用 `requestAnimationFrame`
  合并同一帧内的多次请求（增量密集时不再每条 delta 同步读写布局），块首次展开也补滚一次；
  用户在块内**手动上滚**到离底超过 24px 即暂停跟随（与消息区的跟随同一阈值口径
  但状态独立，绝不拽动消息区），自己滚回底部即恢复。
  块头文案恒为「已深度思考」（**不随**流式漂移：`chat-thinking-block` 探针先读折叠态文案），
  「思考中…」只出现在轨迹摘要行；请求结束的 `streaming` 边沿把思考块与整条轨迹一起收起。
- **思考块的位置与外观（2026-10-01 统一）**：它是**轨迹展开体里的第一个节点**（节点圆点骑在
  轨迹竖脊上，`padding-left: 20px` 与工具行同档）。折叠态的块头与轨迹胶囊**同一套语言**
  （状态图标 + 「已深度思考」+ 流式秒数），展开体保留 `max-height: 220px` 块内滚动。
  轨迹折叠态下整块随展开体收成零高度（grid `0fr`），**仍在 DOM 里**供探针读文案与锚点。
- **Agent 正文的流式动效（2026-09）**：正文**逐字出现**（增量直达，见 06 §16.2）+
  末尾光标 + **尾部湿润边缘**（`.thread.streaming` 下对最后一条助手消息的 `.md` 加底部渐隐遮罩，
  流式结束即摘掉）。由消息数据标出末条消息（`.stream-tail`），避免列表动画临时插入节点时
  `:last-of-type` 触发整段历史的样式重算。多步工具调用可能同时有多条 `pending`，光标只显示一处。
  **刻意不做逐字打字机**：正文是 `v-html` 渲染的 markdown，Vue 对 `v-html` 不做 DOM diff，
  按节点挂进场动画会在每个 chunk 上重放（快速流式时整块停在半透明），按帧做真打字机则要
  每帧重解析 markdown —— 遮罩方案既有「还在写」的观感，又零额外开销。
- **展开 / 收起的高度动画（2026-09 修复「动画乱跳」）**：`.collapse-*` 不再拿写死的
  `max-height: 70vh` 当动画终点 —— 它的内容实测只有约 140px（工具行展开体）与 220px
  （思考块正文），终点远大于内容时 `min(内容高, max-height)` 会让**全部可见位移挤在时间轴的
  一小段里**（展开表现为「飞快长满再空转」，收起表现为「先空转、末尾猛缩」），观感就是乱跳。
  改为**实测高度**动画：终点不再是 `70vh`，而是 `var(--collapse-h, 70vh)` —— 由
  `renderer/shared/composables/useCollapseTransition.ts` 的 `enter` / `before-leave`
  钩子把 `el.scrollHeight` 写进该变量。
  ⚠️ **进入方向必须挂 `@enter`，绝不能挂 `@before-enter`**（这条踩过）：Vue 的 `beforeEnter`
  在元素**插入文档之前**调用（`runtime-core` 的 `mountElement` 里
  `transition.beforeEnter(el)` 先于 `hostInsert(el, …)`），游离元素的 `scrollHeight` 恒为 0，
  写进去就是 `--collapse-h: 0px` —— 起点与终点同为 0，整个 250ms 高度都不动
  （只剩 opacity 在变、`overflow: hidden` 把内容挡住），过渡类一摘再瞬跳到内容高度，
  比原来的曲线**更糟**。`enter` 由 post-render effect 在插入**之后**调用、且 `-enter-to`
  还没挂上（类交换在 `nextFrame` 的双 rAF 里），所以在这里写下的终点会被完整地过渡到；
  `before-leave` 时元素仍在文档里，本来就准。
  另有一道防护：元素尚未布局（父级 `display:none`、窗口隐藏）时 `scrollHeight` 为 0，
  此时**不写**变量、让缺省的 `70vh` 兜底 —— 把终点钉成 0 是比不写更坏的结果。
  ⚠️ **量之前必须把钳制临时摘掉**（这条最容易写错）：过渡类自己带着 `max-height: 0`，
  而展开体常常是 `display: flex; flex-direction: column` 的列容器 —— 容器高度被钳住时，
  flex 会压缩**可收缩的子项**：工具行展开体里唯一的滚动容器子项 `.tool-args`（`overflow: auto`）
  的自动最小尺寸解析为 **0**，于是它从 79px 被压到 13px，量出来比真实内容矮 66px
  （2026-09-26 实测 401 vs 467）。这个偏差在整个过渡期间**恒定不变**，所以
  「逐帧轮询直到连续两帧相等」也追不到它 —— 松钳（Vue 摘掉过渡类）那一刻真实高度才出现。
  因此 `useCollapseTransition` 在量之前把元素的内联 `max-height` 临时设成 `none`、量完立刻还原
  （同一个 task 内完成、中间不落帧，视觉不闪）。与之配套的根修是 `.tool-args { flex: 0 0 auto }`：
  折叠动画要的是**裁剪**，不是让内容在动画途中重新排版（顺带消掉「内容被压成一细条、
  过渡结束再弹回」的次级跳动）。`before-leave` 时布局已稳定，量一次就够。
  之所以用 CSS 变量而不是直接动画 `height`：不必在结束后把内联高度复位成 `auto`
  （`after-enter` 一旦早于过渡结束触发，元素会当场跳到全高，比原来的曲线更跳），
  而**没挂钩子的使用点自动回落 `70vh`**（与改前行为逐字一致），因此可以一处一处接线，
  不存在「CSS 改了、模板还没接」的破损中间态。时长仍是 `--dur-base`(250ms)。
  ⚠️ **它不适用于「动画期间内容还在长」的折叠体**（这条是 2026-09-26 复核指出、我先前写反了的）：
  终点是**动画开始那一刻**量到的高度，而 `.collapse-*-active` 带 `overflow: hidden`，
  后长出来的部分会被裁掉、过渡类一摘再补跳一次。所以两类折叠体**只淡入（`name="fade"`）、
  不做高度动画**：
  ① **内容正在持续生长** —— 流式期间思考块与**整条轨迹容器**都在长（轨迹的自动展开
  恰好命中这个场景）。轨迹容器（2026-10-01 起）改走 **grid `0fr ↔ 1fr`**：过渡终点是
  `1fr`，**每一帧都按当下内容现解**，动画期间内容再长也不会被裁掉 —— 实测高度动画的
  病根是「终点在动画开始那一刻量定」，grid 方案不量高度，从根上避开；同时保住高度
  动效（纯 fade 的展开观感是「下面整段瞬移」）。思考块仍是 `name="fade"`
  （`v-if` 挂载式 + 正文 220px 内滚，实测高度对它本就不适用）；
  ② **折叠体自己带 `max-height` / 本身就是滚动容器** —— 子代理页的「任务指令」
  （`.run-prompt` 自己有 `max-height: 160px; overflow-y: auto`，可见高度由它自身决定；
  真要给它做高度动画，就得先摘掉它自己的 `max-height` 才能量到真实内容高，
  动画会冲到 600px 级再弹回 160），已改为 `fade`。
  当前真正走实测高度动画的只剩 **工具行展开体**（`.tool-body`，内容在展开时已稳定）；
  ⚠️ 它是**唯一例外**：`chat-tool-card-open` 探针直接断言展开体的内联 `--collapse-h`
  存在、可解析为 px 且与 `scrollHeight` 相差 ≤ 2px（docs/07 §5.2 硬约定①的回归防线），
  换成 `fade` 会让那条断言 FAIL —— 所以「轨迹容器与思考块一律 fade」这条**不覆盖它**；
  工具的已知残余：行 `running` 时若正好有子代理步骤到达，动画期间会长出一行（约 19px）
  并在末尾补跳 —— 不为此改成淡入，因为绝大多数展开发生在内容已稳定的行上，
  而 19px 的一行位移不可见（改成淡入反而丢掉这个场景的高度动效）；
  **不要改回固定 `max-height`**（见 §5.2 硬约定）。
  （2026-09-30 轨迹重构前，**思考块的手动点开**也走这条动画；现在思考块与轨迹容器
  一律 `fade`，见上文 §2.3 的「执行轨迹」。）
  另外工具行的进场错位延迟（第 2/3/4 行 +40/80/120ms）此前挂在
  `.tools > .tool-card:nth-child(n)` 上、**常驻生效**，会误伤行上任何别的过渡 ——
  已收窄到只挂在 `.tool-enter-active` / `.tool-leave-active` 下。
- **图标体系（2026-09）**：渲染层图标统一走 [lucide](https://lucide.dev)（`lucide-vue-next`），
  经 `renderer/shared/icons.ts` **具名再导出**（只登记用到的，Vite 摇树）；
  工具卡按工具名给语义图标（`renderer/shared/toolIcons.ts`，未知工具退到扳手、MCP 退到拼图）；
  新图标不再手写内联 SVG（唯一例外：代码块「复制」按钮的图标 —— 它由字符串注入
  `v-html` 输出里，用不了组件，路径与 lucide 保持一致）。
- **消息区跟随最新（P6+ 修复「对话不会自动拉到底」；2026-09-30 修复「经常跟丢」）**：
  滚动容器是窗口自己的 `.thread`，逻辑分两层：
  `composables/stickToBottomCore.ts`（**纯逻辑、零 DOM**：状态机与帧循环，能被 vitest 的 node
  环境直接收单测，见 `stickToBottomCore.test.ts`）+ `composables/useStickToBottom.ts`（Vue 薄壳：
  向上找滚动容器、接事件源、生命周期）；`MessageList.vue` 只负责"什么算新内容、什么时候强制回底"。
  - **① 跟丢的根因（本轮修复）：跟随状态只由「真实用户输入」关闭，绝不由 `scroll` 事件关闭。**
    旧实现把「距底 > 24px」直接写在 `scroll` 事件里，而 `scroll` 事件**无法区分**是用户滚的
    还是程序自己滚的：一次流式增量让内容长高 70px，程序在上一帧写下的 `scrollTop` 此刻读数
    就超过 24px，于是被误判成"用户接管"，此后所有输出都**停在半路**，且没有任何自愈路径。
    现在只有 `wheel` / 滚条 `pointerdown`（`clientX > clientWidth` 那条缝）/ `PageUp … Space`
    这类**真实输入**才进入判定，而且还要「实际离底超过阈值」这道正向确认才算接管
    —— 用户已经贴在底部继续滚滚轮不会误关。判定是**位置**（读数）而不是"上滚/下滚"，
    所以在底部附近继续滚 → 保持/恢复跟随；停在阈值之外 → 保持接管。
  - **①′ 「输入」与「读数」之间的时间差（2026-10-01 修复「答完翻不动历史」）**：合成器线程
    先滚、主线程后收到输入事件（`passive: true` 的 wheel 尤其如此），所以输入到达那一刻读到的
    **仍是旧位置**。视口本来贴在底部时，「用户上滚」会被判成「用户还在底部继续滚」，紧接着浏览器
    派发的 `scroll` 排出一帧对齐，把这一滚**原样抹回底部** —— 每一次滚轮都被吞，界面永远钉在
    底部（用户实测：模型回答完之后翻不动对话历史）。修法是**真实输入开一个短窗口**
    （`intentWindow`，缺省 250ms）：窗口期内的读数变化按**当前位置**重新判定跟随；窗口一过，
    读数变化退回①的纯通知语义。判定永远只由真实输入**发起**，程序自己滚出来的读数变化
    开不了这个窗口 —— 旧的「跟丢」语义因此一条都没放松。回归防线在
    `stickToBottomCore.test.ts`（「视口在底部时上滚」）与 `CHAT_FOLLOW_WHEEL_UP_SCRIPT`。
  - **①″ 换容器必须连原生监听一起换**：`rebind()`（内容根 / 滚动容器被 Vue 换掉、观察者挂在
    已脱离文档的旧节点上时的自愈入口）原先只重挂两个观察者，而 `wheel` / 滚条 / 翻页键 / `scroll`
    四条**原生监听**只在 `core.start()` 那一次被消费 —— 注释写了「每次 `rebind()` 都重新挂一遍」、
    实现里漏了。漏掉的症状与①′同款（滚不动），但成因完全不同：**没有任何人收得到用户意图**。
    2026-10-01 补齐（`rebind()` 拿存下的 `intentCallback` 重挂）。
  - **①‴ 意图窗口期内对齐帧静默 + 贴底补齐只认「朝底」的输入（2026-10-01 修复「无法用滚轮滚动」）**：
    ①′ 的窗口只解决了「判定被旧读数骗」这一层，还有**两层竞速**会吞掉用户刚滚出去的视口：
    其一，`stick()`（展开折叠体触发 `restick()`）留下的结算帧插在「意图已到、`scroll` 未到」
    之间跑 —— 此刻 `following` 还没被窗口重判翻掉，一帧对齐就把视口按回底部，随后到来的
    `scroll` 读到的又是"贴底"，重判翻不了案；其二，意图瞬间执行的「贴底修正」
    （`snapIfNearBottom`）—— 那一刻读数还是贴底，等于把用户即将发生的上滚**预先吸回去**，
    小步长滚轮（触控板 / 高分辨率滚轮，单步 < 24px 阈值）连重判都判不出去，逐次被吞。
    修法：**窗口期内（`now() < intentDeadline`）`runFrame` 不写 `scrollTop`**（真实输入优先，
    窗口由重判与过期收口；核心文件头 ①″）；**补齐收窄为 `pointer-release` 与向下滚轮**
    （`shouldSnapOnIntent`：向上滚轮 / 按键 / 滚条按下不补，拿不到方向保守不补）。
    回归防线：`stickToBottomCore.test.ts` 的两条竞速用例 + `chat-trace-wheel` 探针
    （CDP 真实滚轮，见 §5.3）—— **JS 合成事件测不到原生滚轮管线**，这是它们必须并存的理由。
  - **② 每帧自愈到"真的到底"**：`scrollTop = scrollHeight - clientHeight` 用的是**写那一刻**的
    读数，而 DOM 变更发生在布局之前 —— 同一帧里内容可能又长了一截（markdown 块 / 工具行
    70–500px）。因此每帧对齐后**再读一次**，仍有偏差就补帧（一帧最多 3 次，防死循环）；
    只要高度还在变就继续排帧，**不再**用旧实现的「连续两帧 `scrollHeight` 不变就停」
    （那恰好会在内容持续增长时提前收工，是"跟到一半就停"的第二个来源）。
    自终止靠「连续两帧既没动作也没长高」，另有 `maxSettleMs = 1500ms` 兜底（每次 mutation 续期），
    不留常驻 rAF。
  - **信号与兜底**：信号有 `MutationObserver`（消息 DOM 的增删与文本变更 —— 流式是原地改
    `content`、工具行是插节点，**这才是可靠信号**）、`ResizeObserver`（内容根与容器尺寸）、
    `transitionend`（高度过渡结束）、`visibilitychange` / `focus`（隐藏恢复），四条合并到
    "每帧最多滚一次"；此外还有一条**心跳兜底**（`startStructureGuard`，2026-09-30 实测后补）：
    只做两次属性读（`scrollHeight` / `scrollTop`），发现内容变高或被挪动就补一次对齐。
    **节拍按活跃度分档（2026-10-04 性能轮）**：最近 1.2s 内有 DOM 变更 / 尺寸变化 / 用户滚动 /
    程序贴底时走逐帧 rAF；空闲时降到 **250ms 一次**，避免聊天窗口开着就永久 60fps 空转。
    结构校对也不再每帧 `findScroller`（那会每帧调 `getComputedStyle`）：只要缓存的容器
    仍连接且 `contains(contentEl)` 就直接复用，只有错位时才重新解析。
    为什么必须有它：实测出现过一个形态 —— `MutationObserver` 的回调**会停**（同一节点上另挂
    一个独立观察者能收到全部变更，而应用自己那个既没断开、也没判成脱离文档、更没抛错），
    纯事件驱动在它面前没有出路；心跳让"无论事件层怎么失灵，下一帧都自我纠正"。
    同一条巡检还负责结构校对：引擎读到的容器必须是内容根**当下**的真实祖先，错位就重新绑定
    （`rebind()`）；引擎的读数与写入本身也是**现查**（`resolveScroller()`），不缓存元素引用 ——
    缓存引用在 DOM 被重建后会变成死节点（读数为常数、写入无效），症状与"跟随被关掉"一模一样。
  - **浏览器滚动锚定已关闭**：`.thread { overflow-anchor: none }` —— 锚定会在内容长高时
    自行调整 `scrollTop`，与我们的逐帧对齐是两套互不知情的补偿，叠加就是"偶尔停在半路"。
  - **用户接管**：上滚（真实输入）后离底超过 24px 即暂停跟随，此时右下角浮出「↓ 回到最新」胶囊；
    真实输入把它滚回底部、点胶囊、或**自己发一条消息**（发完必然想看到回复）都会恢复跟随。
    内容缩到**不足一屏**时跟随自动恢复（没有可滚动距离，"暂停"不再有意义，
    免得胶囊永久挂在右下角）。接管期间引擎**不写** `scrollTop`（不会把正在读历史的人拽走）。
  - 判定与滚动都只读 `scrollHeight / scrollTop / clientHeight`，不引入新依赖，也不改 props / 插槽契约。
  - **为什么不只用 `ResizeObserver`**：交互窗的 `.thread` 是定高 flex 列，`MessageList` 根节点带
    `min-height: 100%`，内容超过一屏后根节点的盒子被钉在一屏高、多出来的部分按**溢出**渲染 ——
    元素尺寸不再变化，只监听尺寸会漏掉每一次流式增量（若 `.thread` 是普通块级容器，其根节点会跟着内容长高，
    尺寸变化本身就能被观察到，因此不会复现这个问题）。`AURORA_CAPTURE` 的自动滚底探针正是靠"内容确实比窗口高"这条守卫把这个坑钉住的。
- **关闭 / 最小化 / 最大化（2026-09 重构起；2026-10 补齐最大化）**：标题栏右侧是 Windows 式窗口按钮
  （`WindowCaption.vue`，顺序对齐 Windows 通用布局：最小化、最大化、关闭）——
  「最小化」真最小化（进任务栏，可从任务栏恢复），「最大化」走 `window:toggleMaximize`
  （图标按 `WindowState.maximized` 在「最大化 / 向下还原」间切换；主进程在 maximize / unmaximize
  事件时广播，覆盖拖动区双击这条不经 `toggleMaximize` 的原生路径），
  「关闭」= **直接隐藏窗口**；
  正在进行的流式回复**不会**因此中止（`hide()` 不触碰 `chat:abort`，见 02 §2.2「关闭 = 隐藏」）。
  双击头部拖动区 = 切换最大化（最大化时几何不落盘，还原后按原尺寸恢复）。
- **侧栏（2026-09 重构起）**：三栏布局的左栏（240px，可折叠）常驻承载品牌行 / 新对话 /
  「快速对话」固定顶置项（点击切 quick 会话）/ 会话列表 / 底部操作；
  快速会话（`sessionId = 'quick'`）只由主界面左栏固定项进入，不再与提示条面板共用 ——
  旧的「标题栏『历史』按钮展开双栏侧栏」口径废弃。
- **思考等级（本轮）**：输入区（`.composer-bar`）含「思考等级」下拉
  （`data-field="chat.reasoningEffort"`，`ThinkingLevelSelect.vue`），读写**当前生效模型**的
  `llm.providers.<active>.modelParams.<modelId>.reasoningEffort`（v23 起随模型绑定，
  `modelId` = 该 provider 的 `model`；**换模型即换等级**，同一 provider 的不同模型各有一套值）：
  `auto` = **不下发**该参数（映射成 `undefined`），
  `low` / `medium` / `high` 原样透传。**设置页与对话窗输入区两处入口写的是同一个字段，没有第二份来源**，
  **不按会话覆盖**（等级是模型级参数，会话级模型只决定用哪个模型）；改完对**下一次**请求生效，无需重启。
  无可用 provider 时控件**不隐藏**，而是 `disabled` + 提示「先在「设置 → AI 模型」里配置并选中一个模型」
  ——用户抱怨的正是「找不到按钮」，在没有模型时彻底藏起来会让同一个抱怨复现；
  禁用态至少是「找得到但用不了」，并且指向了修复路径。
- **模型选择**：输入区（`.composer-bar`）在权限之后、思考之前渲染
  一个 `chat.model` 下拉，来源切换只放在菜单内（`ModelPickerSelect.vue`）。
  来源只保留 `Center 官方` / `用户模型`，不再提供「跟随全局」清除项：
  Center 来源仅在 `center.officialModels.llm.enabled` 且保留 Provider `center-llm`
  有候选模型时出现；用户模型聚合全部非 `center-*` Provider 的 `model` 与 `modelList`，
  同名模型按 `Provider · 模型` 区分。切换来源立即选择该来源的默认模型并写入
  `chat:setSessionModel({ providerId, model })`；切换模型同样立即写会话覆盖。
  没有 `meta.llm` 的旧会话显示当前实际生效的全局选择但不补写，首次主动选择后才固化。
  Center 模型不可用时来源整项隐藏，已有覆盖按现有运行态提示回落；Center 模型的思考等级
  由管理员目录参数决定，本地下拉只读展示。
  设置页「AI 模型」页签仍写**全局默认**（`llm.providers.<active>.model`）——全局是「默认」，
  会话覆盖是「这个会话用它」。**模型页与对话窗读取同一份候选列表**，没有第二份来源。
  当前 `model` 不在候选或来源已不可用时，下拉如实显示当前值并允许切到可用来源，不悄悄替换。
  **打开编辑卡时，当前生效模型总会占一行**（渲染层重建草稿时把 `model` 补进候选列表），
  所以引导页建出来的 provider（落盘的是 `modelList: []`）也能就地配置它的模型级参数；
  落盘时 `modelList` 仍会被归一为「候选列表 ∪ {`model`}」。
  会话左栏行在**覆盖态**显示模型小徽标（跟随全局时不显示 —— 靠它看出「这个会话绑了模型」）。
   **窄栏让位顺序（2026-10-18，2026-10-31 补 Center 药丸）**：会话行内优先级
   = **标题 > 相对时间 > Center 药丸 > 模型徽标**。左栏夹取下限 200px（`NAV_WIDTH_MIN`）时
   行内容宽只剩 ~118px：`.item-title` 保 `3em` 下限（标题**永远不归零** —— 此前
   `flex: 1 1 0%` 会把它直接算成 0 宽，整条标题消失）、相对时间 `flex: 0 0 auto`
   不收缩也不换行、`.nav-item` 带 `overflow: hidden` 兜底 —— 行内容**任何情况下都不许画到
   右侧归档钮底下**（修前相对时间溢出 18px，正好压在归档图标上，看起来就是「文字重叠」）。
   **Center 药丸（`center-*` 会话）与模型徽标（2026-10-31）**：两枚药丸都是不换行的
   `flex` 子项，统一 `line-height: 18px` 对齐；Center 药丸 `flex: 0 0 auto`（不收缩，
   收缩会先被挤成「C…」），模型徽标 `flex: 0 1 auto` 允许收缩 + 省略号。
   容器查询按「行内容宽」两级让位：`≤190px` 时若已有 Center 药丸则整枚隐藏模型徽标
   （优先级低于来源标识）；`≤160px` 整枚隐藏 Center 药丸；`≤150px` 隐藏模型徽标。
   完整模型名在行 `title` 与输入区下拉里都能看全，不靠这枚徽标；护栏是
   `chat-nav-narrow.png` 场景（左栏 200 现场 + 200 / 240 两点压测，压测同时挂
   Center + 模型两枚药丸，量「不出 item / 不压相对时间 / item 无横向溢出」）。
  无可用 provider 时**与思考等级一样**「不隐藏、只 `disabled`」，并给出同一句去设置页的提示。
- **权限下拉的换行口径（本轮）**：菜单项的说明文字**允许换行** —— 长文案的实际容器
  `.perm-item-body` 必须有 `white-space: normal`（祖先 `.composer-bar` 的 `white-space: nowrap`
  是**继承**属性，不覆盖它文字就会横向画出卡片）。完全权限档的非确认态文案是**两短句**
  （不再弹卡 / 可访问项目根外），例如「所有敏感操作不再询问」「可访问项目根外路径」；
  `pendingDanger` 那支「再点一次确认：项目根内的敏感操作不再询问」保持原样。
  **探针按 `textContent` 子串断言『完全权限』『再点一次确认』，改文案时必须保留这两个子串。**
  `.composer-bar` 的控件顺序：**权限模式** → **模型** → **思考**
  → 弹性空隙 → 麦克风 → 停止 / 打断并发送（两者只在流式中）/ 发送；
  空间不足（右栏展开 / 窗口缩窄）时先让下拉控件按各自下限让位（`overflow: hidden` + `min-width: 0`），
  **发送按钮绝不能被挤出行外**
  （标题栏拖动区的改动不要碰输入区，见 §1 与 §5.3 的拖动探针）。
- **窗口拖动（本轮）**：标题栏 `.head` 走统一的 `useWindowDrag('chat')`（`:class="dragClass"`），
  按钮区挂 `noDragClass`；详见 §1 与 §5.3 的拖动探针。
- **Center Web 的对齐口径（v0.3.3，docs/12 §10）**：网页控制台是这套主界面的**同语言远端版**，
  共用面与分叉面都定死在这里，避免两边各自漂移：
  - **共用（唯一实现，两端引用）**：设计令牌 / 暗浅主题 / `aurora-*` keyframes / 过渡预设 /
    原子类（`@aurora/shared/browser/theme.css`）；Markdown 渲染器与 `md.css`；
    语义图标查表（`toolIcons` / `toolLabels`）与 `icons`；吸底状态机
    （`stickToBottomCore` / `useStickToBottom`）；实测高度动画钩子（`useCollapseTransition`）。
    改这些**必须同时核对两端**（与改 `md.css` 同规矩）。
  - **分叉（有意，别再合并）**：`.vue` 标记结构（shared 走 tsc 构建、不处理 SFC）；
    桌面端三栏是 `会话导航 | 主区 | 上下文面板`，网页端是 `客户端列表 | 会话流 | 控制面板`；
    桌面端标题栏是 Windows caption 按钮，网页端是浏览器页签。
  - **必须逐条对齐的行为**（探针同判据）：用户消息右对齐胶囊 / 助手左对齐纯文本；
    流式只在末尾加光标；轨迹容器三段式（软胶囊摘要 + 竖脊时间线 + 思考 → 工具行 → 正文
    阅读顺序）；思考块块头恒为「已深度思考」+ 流式秒数、220px 内滚、rAF 跟随；
    工具行状态三态 + 语义图标 + 结果摘要上提 + 展开体走实测高度动画；
    轨迹容器与思考块的折叠一律 `fade` / grid `0fr↔1fr`（只有 `.tool-body` 用 `--collapse-h`）；
    确认卡与提问卡同一条待办栏（先到先得、幂等）；固定位 / 门控口径
    （未配置 STT 连麦克风按钮都不渲染）。`data-field` / `data-action` 命名两端同名
    （`chat.mic` / `chat.ask-user-card` / `chat.trace-live` / `chat.task-card` / `chat.todo-card` …）。
- **Center 工作台的插件分区（docs/12 §6.5）**：登录后侧栏主导航下方动态出现「插件」分区 ——
  每个插件侧栏面板一条入口（按 `pluginId/panelId` 去重，多设备时页内切设备），只列当前账号
  自有且在线的设备，最多 24 条，无条目时整块不渲染；`data-action="nav.plugin.<key>"`，
  激活态同时比对路由与 query。面板页标题 = 面板 `title`（同名加插件名前缀）：
  声明式面板复用与桌面同构的渲染器（按钮确认条 / 输入 values / `refresh` / `event` 语义一致），
  页面型面板是 `sandbox="allow-scripts"` 的 iframe（opaque origin，不能访问父页）；
  设备离线时页内明确显示离线态，不静默空白。移动端仍只走抽屉，不塞底部导航。

### 输入框规格（2026-12）

输入卡（`.composer-box`）与消息列共用 860px 最大宽度，圆角 20px。默认从上到下为输入区、工具行。
有附件时在顶部插入缩略图，窄栏允许工具行换行。

- **输入区**：`textarea` 从一行开始，`autoGrow()` 根据内容自动增高，最高 200px，超出后内部滚动。禁用手动拖动调整高度。
  `Enter` 发送、`Shift + Enter` 换行（`Ctrl + Enter` 与 `Enter` 等价，兼容老习惯）。
- **附件缩略图（2026-10-18）**：附件条从卡**外**移入输入卡**内部顶端**（textarea 之前）——
  浮层一律锚在卡上方，放在卡外就会被浮层盖住。图片显示 56×56 缩略图、非图片显示文件名 chip；
  单行横向滚动（不换行、不把卡片撑高），移除按钮命中区 ≥24px。锚点：
  `chat.attachments` / `chat.attachment` / `chat.attachment-thumb` / `chat.attachment-remove`。
- **粘贴图片（2026-10-18）**：textarea 监听 `paste`，只处理剪贴板里的图片文件；普通文本粘贴
  不拦截。有本地路径（从资源管理器复制）直接加入附件；没有路径（网页复制 / 截图）经
  `chat:stageImage` 写入 `<userData>/pasted/` 并把 96px 预览图一并带回（保证 >2 MiB 的图也有
  缩略图）。上限 5 张 / 单张 8 MiB / png·jpeg·webp·gif·bmp；超限或失败写一行可行动提示，不静默丢。
- **占位文案**：默认「描述任务，或输入 / 查看命令」，计划模式「描述要规划的任务…」，流式中优先显示「正在回复中，可继续输入…」。键位和拖入文件的说明放在悬浮提示中。
- **流式期的发送 = 排队插入（2026-10-17，语义见 06 §5.3）**：发送键在流式中**不再 disabled**，
  Enter / 点它都把这句话说给内核排队，气泡挂一行「排队中 · 下一个轮次插入当前任务」
  （`data-field="chat.queued-chip"`），注入成功时由回声对账自动摘掉这行。
  早先的口径是「流式中按 Enter 只给一句 2 秒自灭的提示、发送键 disabled」，
  用户于是只剩「干等」或「点停止把已跑几轮的工作一起丢掉」两个选择 —— 改一句口不该有这种代价。
  队列满（8 句）时这句**没有出路**：气泡被摘掉并就地落一条失败提示，文本退回输入框，
  不留下"看起来已经发出去了"的消息。
  「停止」同时收回排队的那几句（文本 + 附件退回输入框、气泡从消息区摘掉）；
  新按钮 **「打断并发送」**（`data-field="chat.interrupt"`）= 先停止、再把排队内容与当前输入
  合并成**新一轮**立刻发出（不给这次任务继续跑的机会）。
- **工具行**：左侧为计划模式芯片（仅计划模式出现，`chat.plan-mode`，点击退出）和权限模式。
  弹性空隙右侧依次为模型、思考等级、上下文仪表、麦克风（STT 可用时）、停止与打断并发送（流式中）以及发送按钮。
  **三枚选择器（2026-10-18 起）都是自绘芯片 + 浮层**：不再用原生 `<select>`（系统弹出层
  无法定位，也没法与权限弹窗对齐）。点击芯片打开 `.composer-flyout` 菜单，菜单与权限弹窗
  同宽、同外观，**左缘贴住各自触发按钮**；触发器保留 `chat.permission` / `chat.model` /
  `chat.reasoningEffort` 锚点。
  「打断并发送」是文字钮（28px，与「停止」同规格），只在输入框有内容时可点 ——
  空框时按它等于"只停止"，那个动作已经有专门的钮了。
  **压缩顺序与下限（2026-10-11 修订，修「拉伸左栏后权限钮与来源下拉重合」）**：让位顺序
  「模型 → 思考 → 权限」，**权限芯片不参与收缩**（`flex: 0 0 auto`，档位闸门文案保持完整）；
  **2026-10-18 窄宽口径**：`.composer-bar` 成为 container，容器 ≤430px 时模型/思考
  只保留图标 + 箭头（完整文案在 `title` 里），权限档位文案仍完整保留；发送键永不收缩。
  这样既不会文字被邻座盖住，也不会把任何控件挤出卡外。
- **三枚「芯片」的视觉口径**（减负轮）：权限 / 模型 / 思考都是 `--control-h-xs`（28px）高、
  `--radius-pill` 圆角、默认无描边，完全权限保留警示底色，悬停 / 聚焦浮一层
  `--fill-2`。三者必须逐字对齐才像同一条工具带上的控件；此前的 40px + 逐枚边框
  （三枚各带 1px 边框的 40px 控件）把输入卡顶成了一条设置工具栏，是「太丑 / 元素冗杂」的主因。
  28px 仍高于 WCAG 2.2 SC 2.5.8 的 24×24 命中下限（`chat-hit-targets` 探针按 24 判），
  发送 / 麦克风保持 32px。
- **权限模式**（`ComposerPermissionSelect.vue`，`data-field="chat.permission"`）：
  **三档**（v13，语义见 06 §11.2）—— **只读**（`readonly`，`data-field="chat.permission-mode-readonly"`）＝
  写文件 / 执行命令类工具**根本不注册**给模型（设置页摘要写「只读模式：仅注册只读工具（不含写入与命令）」）；
  **变更前确认**（`confirm`，`data-field="chat.permission-confirm"`）＝ 敏感工具
  （写文件 / 执行命令 / MCP 工具 / 改设置）在项目根内直接执行、越界才弹确认卡；**完全权限**
  （`auto`，**出厂默认档**，`data-field="chat.permission-full"`）＝ 所有敏感工具直接执行、
  不再弹确认卡；项目根只保留为缺省工作目录。
  写盘时**同时写两个字段**（`agent.permissionMode` = 选中档，`advanced.confirmSensitiveTools` =
  `档位 !== 'auto'`）：后者是老开关，两者由 `resolvePermissionMode()` 合成生效档位，
  分开写会出现「界面选 confirm、实际生效 auto」的错位。与「设置 → 系统 → 安全」里读写的
  **是同一份配置**，没有第二份来源。
  三个细节是有意的：
  - 放宽权限的档位（完全权限）用**警示色常驻**（不是一闪而过的 toast）——闸门开着这件事必须一直看得见；
  - **放宽是两段式**：点「完全权限」只把该项翻成「再点一次确认」，第二下才提交 ——
    一个误点不该把闸门摘掉；**收紧（只读 / 变更前确认）单击即生效**（收紧不需要摩擦）；
    **已经是完全权限时点它只收起下拉**（那一档这时没有可放宽的东西，弹「再点一次确认」
    只会让人以为要再放一次权）。
    AI 的 `set_setting` 对 `agent.permissionMode` 与 `advanced.confirmSensitiveTools`
    两条路径**一律拒绝**（见 06 §11.2）。
  - 设置页那一处入口（`AdvancedPage.vue`，`data-field="agent.permissionMode"`）是**三档单选**、
    同样走"同时写两个字段"的镜像规则；两处交互强度目前略有差异（对话窗对**放宽**更严），
    因为对话窗是随手可点的位置。
  - 安全区顶部说明段（`data-field="command.isolation"`）读取 `app:getInfo.commandIsolation`，
    根元素带 `data-isolation-state`（`ready-idle` / `ready-active` / `unavailable-active` /
    `unavailable-idle`）。文案只陈述当前实际状态：驱动就绪但受限未开 = 命令隔离驱动可用、默认仍为现有权限档；
    受限开启且就绪 = 命令在私有隔离副本运行、写盘与外部工具仍禁用；受限开启但不可用 = 命令隔离驱动不可用、
    受限命令保持拒绝；其余 = 当前为原权限档、隔离驱动未就绪。每句 ≤45 汉字、不引用文档编号。
- **确认卡片**（`SensitiveToolCard.vue`）：三颗按钮 —— 「允许一次」、
  **「本会话都允许」**（`data-action="chat.confirm-always"`，v13：本次放行 + 本会话内同名工具
  不再询问）、「拒绝」。倒计时（≤15s 转错误色）与拒绝路径不变；
  会话级授权表在**内核**（`KernelAgentHost`，不落盘），`'always'` 只由用户点按钮产生，
  拒绝永远不会被升级成会话级授权（见 06 §11.2）。
  **并发会话的确认卡是数组（2026-11-07）**：主进程允许多条 pending，渲染层按 `confirmId`
  并存并按会话显示来源（`data-session-id` 在卡根），逐张结算；一张卡被批准 / 拒绝 / 超时
  只收起它自己。单槽位会让后到的卡覆盖先到的，先到的那张只能等 60s 超时按拒绝 —— 并发会话
  下这是必然发生的（见 06 §4.3）。
- **斜杠命令**（`SlashCommandMenu.vue` + `slashCommands.ts`，`data-field="chat.slash-menu"`）：
  输入框内容整串匹配 `/xxx`（无空格换行）时，在输入卡**上方**弹出候选浮层，分
  **命令** / **技能** 两组：
  - 命令（选中**即执行**）：`/new` 新对话、`/clear` 清空消息区、`/stop` 停止回复
    （仅流式中出现）、`/subagents` 子代理页、`/settings` 打开设置；
    2026-10-03 新增两条内置命令：`/init` 初始化 AGENTS.md（探查当前项目并生成 / 补全
    指南，走正常发送链，指令正文由主进程拼进本轮 extraContext，06 §6）、
    `/compact` 压缩上下文（选中即调 `chat:compact`，把历史压成摘要写进 `meta.compact`，
    06 §4；**不走发送链**——压缩没有流式回复，走了输入区会永远停在「流式中」）；
    v45 新增 `/plan` 计划模式（`/plan` 进入、`/plan <任务>` 进入并发送、`/plan off` 退出；
    选中即调 `chat:setSessionPlanMode`，见 06 §29）；
  - 技能（选中**只补全**成 `/技能名 `，焦点留在输入框）：来自 `skills:list` 里 `enabled`
    的技能，与内核 `parseExplicitInvocation` 认的 `/` 前缀调用是同一套（06 §6）。
    键盘：`↑` / `↓` 移动高亮、`Enter` / `Tab` 确认、`Esc` 关闭（输入内容一变即重新打开）。
    浮层打开时 `Enter` **属于浮层**，不会把半截命令发出去。过滤是**前缀匹配**而非模糊匹配：
    命令名都很短，模糊匹配会让 `/s` 命中一堆不相干的技能，反而要多按几次方向键。
    `@` 提及、MCP 工具补全**仍未实现**（技能与命令之外没有第二类候选）。
- **上下文仪表**（`ComposerContextBar.vue`，`data-field="chat.context"`）：工具行内 28px 高的仪表按钮。
  已知窗口和有效用量时显示百分比，工具行宽度 ≤490px 时只留图标，告警颜色保留。
  悬停查看用量、占比、平均缓存命中率及累计 token。无障碍说明中的 `chat.context-usage` 包含用量和可选的 `chat.context-cache`。
  明细卡标题旁显示会话累计 token。
  点开在上方弹出明细（`data-field="chat.context-detail"`）——本轮输入 / 上下文窗口 / 模型 /
  **平均缓存命中**（绝对数与占比）四行。**一行一条单列布局**（`grid-template-columns: 96px minmax(0,1fr)`）：
  320px 卡里两列会把长模型 id / 「1,000,000 tokens」/「模型未回传缓存字段」挤到互相重叠
  （2026-10-18 用户截图），label 与 value 都必须允许换行。
  - **分子**：最近一轮的 `promptTokens`（`usage` 事件，06 §16.2）——就是这一轮真实送进模型的上下文长度；
  - **平均缓存命中**：`totals.cachedTokens / totals.promptTokens`（累计口径，含种子恢复的部分，
    06 §21.4）——按**会话**算，跨切换、跨重启连续。provider 是否回传缓存字段以
    `latest.cachedTokens` 是否缺省判定，**未回传时整项不显示** ——
    既不写「平均缓存命中 0%」也不占位：那会把「provider 没回传」显示成「一条都没命中」，两者必须可区分；
  - **分母**：当前生效模型在 `llm.providers.<active>.modelParams.<modelId>.contextWindow`
    （v11 新增，**v23 起按模型绑定**，08 §1；`modelId` = 该 provider 的 `model`）。**0 = 未知**，此时
    不显示百分比，明细里给出去设置页填的路径——不编造分母；
  - provider 没回传用量时悬停显示「暂无用量数据」，明细里说明原因，**绝不拿字符数换算冒充 token**；
  - 占用 ≥60% 转警示色、≥85% 转错误色（在输入框上就能看出该开新会话了）。
- **长任务暂停提示（v15）**：`useChat` 收到带 `pendingReason` 的 `done` 事件时，把它译成一句话
  （`max-rounds`「已达到轮次上限，已暂停」、`aborted`「已取消」、`needs-reconcile`「需先核对上次操作是否生效」、`verification`「验收未通过，已暂停」，旧客户端按「已暂停」降级），以 `tone="warn"` 的 `AppToast` 挂在 composer 下方。
  **挂在 composer 里而不是消息滚动区**：滚动区的浮层会被自动滚底推走，而这条恰恰是"要你点继续"。
  下一次发送 / 清空 / 切会话时由 `useChat` 复位（`pendingNotice`）；动作入口是右栏「任务」标签页
  暂停项里的「继续」，这条提示只负责把"为什么停了"说清楚。
  暂停原因统一由 `PENDING_REASON_TEXT` 翻译，不在组件里另拼措辞。
- **输入卡浮层的锚点与层级（2026-09 修复「浮层互相遮挡」，2026-10-18 扩为五个并改为贴按钮）**：
  斜杠命令、权限、模型、思考等级、上下文详解**五者的底边一律锚在输入卡 `.composer-box` 上方**
  （组件根节点都是 `position: static`），统一使用共享原子类 `.composer-flyout`：
  `bottom: calc(100% + var(--composer-flyout-gap))`、
  `width: var(--composer-flyout-width)`（320px，`max-width: 100%`）、`z-index: var(--z-flyout)`、
  同一套圆角/描边/玻璃底/阴影。于是它们永远浮在**整张输入卡上方**、**绝不覆盖工具行**，
  也绝不覆盖卡内顶部的附件缩略图。
  **横向（2026-10-18 用户二次口径）**：不再固定 `left: 0`，而是贴住**触发它的那枚按钮**——
  `useComposerFlyoutLeft()`（`packages/shared/src/browser/composables/`）用触发按钮与卡片的
  矩形算出 `left`，再经 `clampComposerFlyoutLeft()` 夹在卡内（靠右的思考/模型菜单会按
  「卡右缘 − 浮层宽」回退）；窗口 resize 时重算。斜杠浮层没有按钮，保持卡片左缘。
  权限 → 权限芯片、模型 → 当前点开的来源/模型芯片、思考 → 思考芯片、上下文 → 仪表按钮。
  **高度上限与内部滚动**：外层 `max-height: min(320px, 42dvh)`，桌面端只在 `.composer-popup-scroll` 上设 `overflow-y: auto`。窗口压到
  最小高度、textarea 顶到 200px、卡内还有缩略图条时，浮层仍停在窗口内（自己滚），不会被
  `.app-shell` 的 `overflow: hidden` 从顶部裁掉。
  这条是有具体事故的：此前 `.ctx-card` 锚在工具行**下方**的 `.ctx` 上向上弹，
  底边落在工具行内部，把权限 / 模型 / 思考 / 麦克风 / 停止 / 发送**整条盖住且不可点**
  （`z-index: 20` 在同一个层叠上下文里压住了全是 `z-index: auto` 的工具行内容）。
  五者**互斥**：打开任一个自动关闭其余（`chat/App.vue` 持有唯一的 `openFlyout`，五个浮层受控）；
  五者都支持**点击外部**与 `Esc` 关闭（此前斜杠浮层只能靠「输入内容变化」或 `Esc` 关闭，
  于是输入 `/` 之后再点权限钮，权限下拉会被 z-index 更高的斜杠浮层压住）。
  新增浮层时必须复用这套锚点、原子类与令牌，**不要新写 z-index 魔数**（层级令牌见 §5.1）。
- **`data-field` 锚点清单（capture 探针依赖）**：`chat.permission` / `chat.permission-menu` /
  `chat.permission-confirm` / `chat.permission-full` / `chat.permission-mode-readonly`（v13 三档；
  `-full` 仍是 auto 档的唯一锚点，不要给它换名）/ `chat.slash-menu` / `chat.slash-<name>` /
  `chat.context` / `chat.context-usage` / `chat.context-cache` / `chat.context-detail`；
  2026-10-18 新增：`chat.model-menu` / `chat.model-source-center` / `chat.model-source-local` /
  `chat.model-option`（带 `data-model-key` / `data-provider-id` / `data-model`）/
  `chat.effort-menu` / `chat.effort-<level>` / `chat.attachments` / `chat.attachment` /
  `chat.attachment-thumb` / `chat.attachment-remove`；
  旧的 `chat.model` / `chat.reasoningEffort` / `chat.mic` 位置变了但锚点不变。
  计划模式（v45）：`chat.plan-mode` / `chat.plan-card` / `chat.plan-approve` / `chat.plan-revise` /
  `chat.plan-exit` / `chat.plan-open` / `chat.plans-entry` / `chat.ctx-tab-plans` /
  `chat.plan-panel` / `chat.plan-selector` / `chat.plan-chip` / `chat.plan-preview` /
  `chat.plan-preview-title` / `chat.plan-preview-status` / `chat.plan-preview-body` /
  `chat.plan-panel-empty` / `chat.plan-panel-error` / `chat.plan-panel-loading`。
  （旧 `chat.plan-file-*` 锚点已随垂直列表一起删除，不要再在探针里使用。）
  左栏归档（2026-09-26 新增）：`chat.archive-group` / `chat.archive-toggle` / `chat.archive-list` /
  `chat.archived-banner`，动作锚点 `data-action="chat.archive-session"` / `"chat.unarchive-session"`
  / `"chat.unarchive-current"`（最后一个在已归档提示条上）。
  会话项与 hover 归档钮是**同一行里的两个兄弟 `<button>`**（`.nav-row` 包 `.nav-item` + `.row-action`）：
  按钮不能嵌套（无效 HTML，浏览器会把内层甩出去），`.nav-item` 与 `data-field="chat.session-list"`
  的契约因此原样保留。
  **行身份锚点 `data-session-id`（2026-10-10 新增）**：挂在 `.nav-row` 上，值就是会话 id，
  四个分区（项目 / 工作 / Agent / 已归档）共用同一行组件所以都带。它是**唯一不会漂移**的
  身份键 —— 行内 `.item-title` 是标题展示（空标题回落「新会话」，可重复），`.item-time` 是相对时间
  （`刚刚` / `N 分钟前`，跨分钟就变）。`chat-archive` 探针原先拿整行文本当身份键，因此在
  **计数已经正确迁移**的情况下仍然两边查找都失配（实测 payload
  `afterArchive:{mainRows:2,archiveRows:2,inArchive:false,inMain:false}`）—— 探针现在改用本锚点。
  空态「还没有会话」只在**两份列表都空**时出现（全部归档时主列表为空、
  归档分组仍在，此时提示「还没有会话」自相矛盾）。
  项目（v13 新增）：右栏卡锚点 `context.project-card`（警示徽标 `context.project-unavailable`）；
  设置页「会话管理 → 项目」区组的字段锚点沿用**配置路径原文** —— `projects.name` / `projects.root` /
  `projects.repick`（「重新选择目录」）/ `projects.remove`（删除）/ `projects.add`（添加项目，
  走 `project:pickDirectory` 弹系统目录选择框），列表为空时是 `data-empty="projects.list"`；
  根不可用的项目行另有 `data-field="projects.unavailable"` 的「目录不可用」徽标 + 警示条。
  ⚠️ 旧 `projects.current`（「设为当前」按钮，当前项显示「已启用」）已于 v25 退役。
  ⚠️ `openPath` 的 `kind: 'project'`（「打开当前项目目录」按钮）同轮退役：
  全局 current 不复存在，该入口删除（`kind: 'workspace'` 保留，按 06 §5.1 回落链取目录）。
  钉住它们的探针场景见 §5.3：`chat-project-card.png`（先建出真实项目根 → `settings:update` 把
  `projects.current` 指过去 → 断言右栏卡**恰好一张**、文本含项目名与根目录、**不是**警示态 →
  收尾还原成无项目再断言卡消失）；设置页 general 页探针则数 `[data-field^="projects."]`
  并要求「空态或至少一行」，`data-empty` 白名单为 `general.edgeBar` 与 `projects.list`。
  文件备份（v14 新增；**v0.2.4 起从主界面右栏迁入设置页，现为「设置 → Agent → 电脑操控 → 文件备份」**，
  共享组件
  `shared/components/SnapshotList.vue`）：列表锚点 `agent.snapshot-list`，每条记录一个
  `data-field="agent.snapshot-restore"` 的「回滚」按钮（**两段式**：第一下变「确认回滚？」，
  第二下才执行），另有 `data-field="agent.snapshot-prune"` 的「立即清理」与
  `data-action="agent.snapshot-refresh"` 的手动刷新（清理无 sessionId 时按「全部会话」执行）。
  capture 探针场景相应改为：主界面断言快照卡**不存在**（`chat-snapshot-card-removed`）、
  设置页断言列表在（`settings-snapshot-list`）。
  「设置 → Agent → 电脑操控 → 文件备份」区组的字段锚点沿用配置路径原文：`agent.snapshots.enabled` /
  `agent.snapshots.keepPerFile` / `agent.snapshots.maxSnapshotBytes` / `agent.snapshots.totalBudgetBytes`
  （关掉开关时三个数字字段换成 `data-empty="agent.snapshots"`）。
  钉住它们的探针场景见 §5.3：`chat-snapshot-card-removed.png` / `settings-snapshot-list.png`（query 随拆页改为
  `?page=agent-tools`；prepare 走**真实快照端口**种一份快照并
  `flush()` 落索引 → reload 让卡片重新水合 → act 点一次「回滚」→ 断言卡恰好一张、
  至少一条记录、来源译成「写文件」、按钮停在待确认文案）。
  ⚠️ **2026-09-30 现状：这一条在同一批改动里 FAIL**（`rows: 0` + 空态文案
  「还没有文件备份…」，而 `list` / `prune` / `refresh` 都在）—— 夹具种下的快照没有被列表读到，
  属**快照夹具 / 设置页**范围（与本轮渲染层与自动跟随无关：设置窗口的 DOM 与探针都没被本轮改过）。
  同批还有 `settings-general.png` 的 check 抛异常（`ok:false`，拿不到结果）。两处都留给后续排查。
  （2026-11 拆页后复跑：`settings-snapshot-list.png`（`?page=agent-tools`）与 `settings-general.png` 均已 PASS。）
  右栏「任务」标签页：标签 `chat.ctx-tab-tasks`、面板 `chat.tasks`、
  进行中区 `chat.tasks-active` / 归档区 `chat.tasks-archived` /
  任务行 `chat.task-item`（`data-state` = `running` / `success` / `error`）/
  原位详情 `chat.task-detail`、暂停项 `chat.task-paused`、「继续」`chat.task-resume`、
  「取消」`chat.task-cancel`。钉住它们的探针场景见 §5.3：`chat-task-sidebar.png`。
  钉住它们的探针场景见 §5.3：`chat-composer-slash.png`（浮层 + 权限钮文案 + 上下文仪表 +
  **textarea 自动增高** 36px→178px→36px，含 200px 上限与「上限后改为内部滚动」；
  1 行高度 = 行高 20.25px + 上下 padding 8px×2）、
  `chat-composer-permission.png`（权限下拉三档：只读 / 变更前确认 / 完全权限三项都在；
  act 先把档位显式切到 `confirm`（出厂默认是 `auto`，「放宽」只在还能放宽时存在）→
  点「完全权限」一次只翻成「再点一次确认」、**配置一动不动**（`settings:get` 回报
  `agent.permissionMode` 仍是 `confirm`、`confirmSensitiveTools` 仍是 `true`）→
  点第二次才真正放宽，配置落成 `auto` + 老开关 `false`，下拉自行收起）、
  `chat-permission-readonly.png`（v13 只读档：切到 `readonly` 后触发器与菜单项都显示「只读」、
  `settings:get` 回报 `permissionMode === 'readonly'`，收尾还原成**出厂默认档 `auto`**
  并断言触发器回到「完全权限」）、
  `chat-composer-flyouts.png`（2026-10-18 扩为五个浮层：斜杠 / 权限 / 模型 / 思考 / 上下文；
  act 依次打开并记录每个时刻，check 断言任一时刻最多一个可见、五者 `bottom/width` 一致、
  **每个浮层左缘贴住自己的触发按钮**（`triggerAligned`；靠右时按卡右缘回退）、
  都在 `.composer-box` 上方、与 `.composer-bar` 不相交、发送键 `elementFromPoint` 命中自己；
  无 provider 时模型/思考触发器 disabled，该项如实跳过但其余几何仍量）、
  `chat-composer-paste.png`（2026-10-18：页面内合成 `ClipboardEvent('paste')` + `DataTransfer`
  粘贴 1×1 PNG → 断言 `chat.attachment` 恰好 1 个、56×56 缩略图在 textarea **上方**且卡内、
  `src` 是 `data:image/…`、右上移除钮命中自己且点击后附件归零）、
  `chat-composer-narrow.png`（2026-10-11，2026-10-18 更新：`act` 把左栏拖到夹取上限 →
  主区恰好 420px 的下限现场；check 量权限 / 模型 / 思考 / 发送四枚控件的矩形 ——
  两两不相交、均在 `.composer-box` 内、各控件不小于下限（51 / 40 / 40 / 30，
  窄宽下模型/思考只留图标+箭头）、权限文案完整、三枚触发器都无 `scrollWidth` 截断；
  收尾双击把手复位。修的是「拉伸左栏后权限钮与来源下拉重合」）、
  `chat-nav-narrow.png`（2026-10-18：`act` 把左栏拖到夹取下限 200 → 会话行内容宽 ~118px
  的现场；check ① **真实行扫描**：标题不归零 / 相对时间不出 `.nav-item` 右缘、不压归档钮；
  ② **压测行**：临时把标题换成长标题 + 挂一枚模型徽标（克隆同组件的 `data-v-*` scoped
  属性拿真实 scoped CSS / `@container` 规则），断言 200px 时徽标整枚让位、标题保住 `3em`
  下限、时间不溢出；再双击复位到 240 做同款压测 —— 徽标必须回来且仍不压时间
  （修复不许把「覆盖态显示模型徽标」删掉）。修的是「左栏拖窄后标题被模型徽标挤没、
  相对时间压在归档钮上」；收尾复位 240）、
  `chat-archive.png`（归档分组）；
  以及 `chat-stream.png`（**唯一一条 DOM 级端到端**：capture 在跑这一段前竖起本地桩 LLM 并把
  `llm.active` 指向它 → 探针把提示词写进 textarea、点发送 → 断言助手气泡里出现了桩服务的回复文本、
  且上下文仪表的无障碍说明含**真实 token**（`512 / 128k`）与**平均缓存命中率**（`平均缓存命中 100%`，
  `data-field="chat.context-cache"`；桩数据 cached == prompt，无论累计几轮占比恒为 100%）
  而不是「暂无用量数据」。
  为什么这条必须有：`AURORA_SMOKE` 的脚本跑在引导窗里，只能从**事件层**断言流式
  （06 §16.2 的 text / usage 事件），读不到对话窗 DOM；而两个模式互斥 ——
  「事件对了、界面没画出来」这类问题只有这里能抓到），
  以及 `chat-stream-burst.png`（高密度流式回归，见 §5.3 该条）。

> **踩坑记（写 capture 探针必看）**：`capture.ts` 里的探针是**模板字面量字符串**，
> 字符串里写 `'\n'` 会给注入脚本留一个**真换行**（→ 被注入的 JS 在字符串里断行 →
> `SyntaxError` → Electron 只回一句「Script failed to execute」，报告里看不出是哪里错了）。
> 要表达换行用 `String.fromCharCode(10)`，别用转义。另外探针**先取 DOM 计数、再做会改 DOM 的操作**：
> 自动增高那段会把输入框清空，一清空斜杠浮层就自行关闭，在那之后再查 `chat.slash-*` 恒为 0
> （这两条都真踩过）。

> **未实现**：`@` 提及浮层；附件按钮（选文件）—— 附件仍只走拖拽与 `Ctrl+V` 粘贴
> （粘贴经 `chat:stageImage` 落盘，渲染进程仍拿不到文件系统能力；加选择器要新开一条 IPC +
> 主进程 `dialog.showOpenDialog`）。

> **新增（v0.4.0 / v0.5.0）**：
>
> - **分类流水**（`ClassificationLedger.vue`）：可折叠区块，默认收起，展示
>   时间 / 文件 / 状态 / 科目 · 来源 · 置信 · 依据，支持「改到其他科目」「打开所在文件夹」「清空流水」；
>   交互窗与设置页共用同一组件（分别给 20 / 50 条）。
> - **敏感工具确认卡片**（`SensitiveToolCard.vue`）：挂在交互窗顶部，展示工具名与参数摘要、
>   到 `expiresAt` 的倒计时与进度条（≤15s 变红），「拒绝 / 允许一次」回执。
>   主进程在推送确认请求时会**主动显示并聚焦交互窗**，避免交互窗未打开时确认不可见而静默超时。

### 自动化页规格（v19 新增，docs/13 §11）

- **入口**：左栏顶部固定项「自动化」（`data-field="chat.auto-item"`，紧接「子代理」之下），
  点击把**主区**切到自动化页（`view = 'automations'`）。它与子代理页**同构** ——
  **不是会话**：切过去不动 `sessionId`、不触发水合、不清空消息，输入区与右栏照旧，
  靠页头「返回对话」按钮（`data-action="automation-back"`）或左栏点任意会话切回。
  `auto-` 前缀的自动化会话**不进左栏会话列表**（渲染层过滤，与 `center-` 会话同款口径，
  见 docs/13 §7），回看那次对话的唯一入口是自动化详情窗口的历史视图。
- **骨架**：根锚点 `data-field="automation.page"`，列表容器 `data-field="automation.list"`；
  顶部工具行 = 双 tab「Agent Mode」（`data-field="automation.tab-agent"`）/
  「Normal Mode」（`automation.tab-normal`）+ 右侧「历史」（`data-action="automation.history"`）
  与「新建」（`data-action="automation.new"`）+ 「返回对话」图标钮（`data-action="automation-back"`）。
  **列表按当前 tab 过滤**（Agent tab 只列 Agent 定义）；
  **页头与两个 tab 同行**（`flex-wrap: wrap`，窄窗口下动作组整体折行而不是重叠），
  页头不再有整句副标题 —— 说明改挂在标题右侧的说明标记上（悬停出 `AppTooltip`，§5.4）。
- **卡片**（`automation.item-<id>`）：启停开关（`data-field="automation.toggle"`，写定义的 `enabled`）+
  名称 + 模式徽章（**带语义图标**：Agent = 机器人、Normal = 闪电；内置项用中性「内置」徽章）+
  **次数徽章**（v0.2.8，`data-field="automation.runs"`：上限 > 0 时显示 `3/10` 形态，
  **用尽（已调用 ≥ 上限）转警示色**（加 `.exhausted` 类）并换一条悬浮说明
  「调用次数已用尽，已自动停用；提高上限或重置计数后可再次启用」；上限 0 / 缺省 = 不限，
  不渲染这枚徽章 —— 与「不渲染而不是 disabled」同款门控口径，见 docs/13 §3.1）+
  触发描述（「每天 08:30」「距上课 ≤ 5 分钟」，由触发器参数生成，各 kind 的语义见 docs/13 §4，
  **行首带该条件的图标**）+ 摘要（Agent Mode 显示任务指令单行截断、Normal Mode 显示**图标胶囊**：
  每个操作一枚「图标 + 短名」胶囊，如「系统通知」「打开「数学」」—— 不再把多个操作拼成一整句）+
  右侧三枚图标钮：立即运行 / 编辑 / 删除（`data-action="automation.delete"`），三枚都有悬浮提示。
  **删除是两段式**：首次点击只翻成「再点一次确认删除」（按钮转红底红边、提示文案同步切换），
  **3 秒内**再点才真删（超时自动复位）—— 删掉的是用户攒下的定义，一个误点不该抹掉它。
  卡片挂 `.interactive`（悬停上浮 + 抬阴影 + 边界提亮），禁用态只降透明度、不隐藏。
- **内置区（仅 Normal tab）**：容器 `data-field="automation.builtin"`，区组头 = 图标 + 「内置」+ 说明标记；
  两条 ClassRoom 内置自动化（课前提醒 / 课前打开科目文件夹）带「内置」徽章，开关锚点
  `data-field="automation.builtin-toggle"`，**直接写既有配置**
  （`modes.classroom.preClassReminder` / `preClassOpenFolder`，走既有 `settings:update`），
  **没有编辑 / 删除**；「沿用 ClassRoom 的设置（提前分钟数 / 勿扰时段），在「设置 → 模式」里调整」
  这句**不再占版面**，改挂在区组头的说明标记上（悬停即见）。语义与迁移口径见 docs/13 §6。

### 文件传输页规格（2026-12 新增，docs/12 §5）

- **入口**：左栏固定项「文件传输」（`data-field="chat.transfers-item"`，位于自动化与计划之间），
  点击把主区切到文件传输页（`view = 'transfers'`）。与子代理 / 自动化页同构，**不是会话**：
  不切换 `sessionId`、不触发水合；页头「返回对话」锚点为 `data-action="transfers-back"`。
- **页根与账本**：根锚点 `data-field="chat.transfers-page"`，文件流锚点
  `data-field="chat.transfers-list"`。页面采用「左侧传输账本 + 右侧文件详情」双栏：
  左侧依次是标题、全部 / 接收 / 发送分段筛选、搜索框、总数与文件行；右侧固定详情卡。
  窄主区下详情卡落到列表下方，不压缩到不可读。
- **文件行**：锚点 `data-field="chat.transfer-item"`，带 `data-direction` =
  `upload` / `download`、`data-transport` = `relay` / `lan`。行内只放一眼够用的信息：
  方向图标、文件名、大小、相对时间、来源/去向与状态徽标；不铺完整路径。
  当前选中行使用 `aria-selected="true"`，方向筛选按钮使用 `aria-pressed`。
- **详情卡**（`data-field="chat.transfer-detail"`）：显示文件名、接收/发送方向、传输通道、
  完成时间、大小、Center file ID（有则显示）与本地路径。动作是「打开文件」和
  「在资源管理器中显示」；两者都只按传输记录 id 调主进程，渲染层不直接读文件系统。
  文件已被移动或删除时，详情卡显示明确失败原因，不伪装成功。
- **实时更新**：主进程成功记录一次上传或接收后推送 `center:transfersChanged`；
  页面在挂载时拉全量快照，收到推送后重拉。记录持久化在
  `<userData>/center-file-transfers.json`，不进配置 Schema、不改 `CONFIG_VERSION`。
- **空态**：没有记录时说「还没有文件传输记录」，并说明经 `center_send_file` 发送到 Center、
  或从 Center 网页发送到本机后，会在这里出现；不渲染假数据。

- **编辑器视图**（独立 `automation` BrowserWindow，`data-field="automation.editor"`）：
  由主界面的「新建 / 编辑」经 `automation:openWindow` 打开，单例复用。
  字段自上而下（**全部走「左标签 / 右控件」两列网格**：
  标签列 92px、控件列 `minmax(0, 1fr)`，两侧各在自己的格子里，长标签换行也不会挤压控件 —— §5.4）：
  名称 → 模式单选（两个 `.mode-option`，各带图标与一行小字）→
  **触发条件 = 图标磁贴网格**（容器 `data-field="automation.trigger-kind"` 持 `role="radiogroup"`；
  每个磁贴带 `[data-kind]` + `role="radio"`，图标在上、名称在下，`repeat(auto-fill, minmax(140px, 1fr))`；
  选项来自后端 catalog，当前 **7 类**：每天定时 / 固定间隔 / 距上课不足 N 分钟 / 上课时 /
  距下课不足 N 分钟 / 下课时 / 下节课是指定科目；**每类的 description 挂在磁贴的悬浮提示上**，
  选中项的说明另以一行小字出现在磁贴下方）+
  该触发器的**动态字段**（由 `AutomationFieldInput.vue` 按描述符渲染：`text` / `time` 原生输入、
  `number` 定宽数字框、`weekdays` **星期胶囊多选**（全不选 = 每天）、`select` **分段胶囊**；
  **编辑器内不再出现原生 `<select>`**。描述符形状见 docs/13 §4.3）→
  **「调用次数」一行**（v0.2.8：上限数字输入 `data-field="automation.max-runs"`，**0 = 不限**；
  编辑既有定义时在旁显示「已调用 N 次」+「重置计数」按钮
  `data-action="automation.reset-runs"`（计数为 0 时 disabled）—— 点击只改草稿，
  保存后生效；保存回传 `maxRuns` 与 `runCount` 两个字段，**编辑既有定义不再无条件
  `enabled: true`**（沿用原启停状态），口径见 docs/13 §3.1 / §11）→
  Agent Mode 的「任务指令」textarea，或 Normal Mode 的**操作组件列表**
  （每项 `data-field="automation.action-<索引>"`：行首序号圆点 + **组件胶囊组**（图标 + 组件名，
  点一下换组件；`available: false` 的组件**不出现**而不是 disabled）+ 移除钮 + 参数网格；
  「添加操作」`data-action="automation.add-action"`，**上限 10 个**，到顶即 disabled，
  区组头右侧显示 `n/10`）。
  底部「取消」（`data-action="automation.editor-cancel"`）/「保存」；关闭路径 = 窗口关闭钮 /
  「取消」/ **Esc**，均为隐藏窗口。历史视图里正展开某条运行回放时，第一下 Esc 只收回放。
- **历史视图**（`data-field="automation.history-panel"`，关闭钮
  `data-action="automation.history-close"`）：列表容器 `data-field="automation.history-list"`，
  **按本地日期分组**（`.day-head` 标题 = 今天 / 昨天 / `10 月 12 日`，跨年补年份，`position: sticky`
  吸在滚动区上沿），同样**按当前 tab 过滤**（Agent tab 只列 Agent 运行）。
  详略三层（两种模式同构，docs/13 §11）：
  ① 一行 = **状态图标**（进行中旋转 / 成功对勾 / 失败叉 / 已中断停止，与状态文案同色）
  + **时刻 `HH:mm`**（日期由分组给出，不重复）+ 归属自动化名 + 触发上下文 chip + 状态 + 用时；
  ② 第二行小字 `.run-meta` = 派生摘要（Agent「N 步 · 结论首行」/ Normal「N 步全部完成 /
  N 步 · M 步失败」），失败原因再给一行 `.run-error`（截断 + 悬浮全文）；
  ③ **可点的行加 `.clickable`**（Agent 需有 `sessionId`；Normal 需有 `steps` 或 `error`），
  点行**就地展开**明细 `data-field="automation.run-detail"`（再点收起）：
  Agent = 复用主界面 `MessageList` 的**完整对话回放**（`.replay` 容器带
  `data-field="automation.replay"`，Markdown / 执行轨迹折叠 / 工具卡 / 子代理卡 / 图片都在，
  数据经既有 `chat:history` 按 `sessionId` 读取，见 docs/13 §7；会话被删则显示
  「会话已被删除或还没有消息」），Normal = `.step-item` 逐项「序号 + 组件名 + 结果摘要 / 原因」。
  **Normal 原先「不可点、无详情层」的口径本轮作废**（连失败原因都看不到，见 docs/13 §11）。
  每页 40 条，到底判据是「这次没取满一页」，「加载更多」`data-action="automation.history-more"`
  追加一页；`automation:historyChanged` 推送做**静默重拉**，不清列表、不收起正在看的明细。
  `.run-item` / `.run-time` / `.clickable` / `.day-head` / `.run-meta` / `.step-item` 与
  `automation.replay` / `automation.run-detail` 是 capture 探针契约，别改名。
- **门控口径**：catalog 里 `available: false` 的操作组件（如未配置桥接时的 ClassIsland 提醒）
  **在选项里不出现**，不是 `disabled` —— 与麦克风 / 朗读按钮同款口径。
- **推送订阅**：`automation:changed` → 重拉列表；`automation:historyChanged` → 历史视图开着时重拉
  （通道清单见 docs/13 §9）。

### 2.5 设置窗口

设置页以单行标题和分组列表为主，省略目录式副标题及重复默认值，保留权限、风险与修复提示。通用页将游戏模式和勿扰时段归入「减少打扰」，提示条隐藏时段独立。通用和提醒共用勿扰时间行，起止并排，首次选择任一端用另一端占位时间补齐，清除任一端即停用。关于页将自动检查并入版本更新。

设置页新增「文件自感知」（`?page=awareness`，归入「智能」组）：显式联网同意、最多 3 个监控目录、
知识库目录、后台模型、记忆默认有效期、最近使用开关、每日分析上限与单文件上限、运行状态 / 队列进度、
图片识别状态、记录列表、笔记数量 / 冲突 / 过期摘要、立即扫描、打开记忆库 / 打开知识库文件夹与清空历史。
另提供危险操作「重置自感知系统」：第一次点击只展开说明与确认按钮，明确提示会删除全部记忆、
分析历史与后台分析会话但保留设置和源文件；第二次确认后执行，重置期间按钮保持禁用。
完整笔记列表与 Markdown
预览迁到独立记忆库窗口，不再塞回设置页。未同意正文出网时开关保持不可启用。
“最近记录”页内只显示最近 **5** 条；超过 5 条时标题右侧出现「查看更多」，点击后在设置窗内的
滚动弹窗展示完整记录，逐条「分析」操作与页内列表共用同一记录组件。
后台模型显式选择 provider + model；旧的空配置首次打开设置页时固化当前主模型，
显式模型不可用时状态区显示原因。
“运行状态”另显示“累计 Token”：provider 真实回传的输入 / 输出 / 缓存 / 轮次聚合；
未回传时显示“暂无用量”，不按字符估算。
设置窗内的按钮只保留颜色与按下缩放，不在悬停时位移；鼠标点击结束后释放按钮焦点，避免指针已离开
或后续键盘 Enter 再次触发上一次按钮操作。
共享 `SettingField` 内只有按钮时必须用 `as="div"`：`label` 不仅会把点击代理给按钮，还会让整行 hover
命中 button 的 `:hover`。按钮操作必须命中真实按钮才响应，避免 Center 等页面出现「鼠标未到按钮先响应」。

- **Aurora Center 页的「局域网放行」区组**（2026-12 新增，docs/12 `5.3）：
  展示防火墙入站放行现状（已放行 / 未放行 / 已撤销 / 当前系统不支持）与规则名，
  提供「重新申请」「撤销放行」两个按钮（两者都会弹一次管理员授权）。
  说明一句：**局域网直传走随机端口，需要一条防火墙入站放行规则，否则网页端可能连不上。**
  该区组不是配置项：撤销标记落在 `<userData>/lan-network-access.json`，不进 settings。
  截图锚点：`settings-center-network`（独立场景：先把区组滚进视口，再断言矩形与两个按钮）。
- 单窗口分栏（**2026-12 新增「关于 Aurora」后 17 页**；2026-11 Agent 栏目拆分后为 16 页；
  此前为 BetaV2 合并的 6 页、2026-10-31 起的 11 页；2026-09 重构起条目为图标 + 单行文字）：
  侧栏按**四组**排列 —— **本机**（通用 `general` / 会话管理 `sessions` / 模式 `modes` /
  提醒 `notifications`）／**智能**（AI 模型 `llm` / 语音 `voice` / Computer Use `computer-use` /
  文件自感知 `awareness`）／**Agent**（电脑操控 `agent-tools` / 内置浏览器 `agent-browser` /
  子代理 `agent-subagents` / 技能 `agent-skills` / MCP 服务器 `agent-mcp`）／**系统**
  （Aurora Center `center` / 插件 `plugins` / 系统 `advanced` / 关于 Aurora `about`）。
  原「Agent 设置」单页的五个区组各拆成一页，条目顺序与标签即截图探针读取的 DOM 顺序。
  `SETTINGS_PAGE_IDS = ['general','sessions','modes','notifications','llm','voice','agent-tools','agent-browser','agent-subagents','agent-skills','agent-mcp','awareness','center','plugins','advanced','about']`
  （数组顺序即截图出图顺序，共 16 项；Computer Use 页不入循环，由 `settings-computer-use.png` 单列场景拍）。
  侧栏 17 项在默认窗高下放不下：导航区是独立滚动区，切换页面时内容区回到顶部，
  深链打开时当前项自动滚入视口。当前项用分层填充 + 左侧**强调色**指示条（不再用品牌渐变）。
- **「关于 Aurora」页（`about`，2026-12）**：从「通用」页迁出版本信息、字体许可与版本更新入口。
  页内依次为版本信息（Aurora 当前版本、Electron 版本、更新来源 Aurora Center）、版本更新
  （状态、进度条、检查 / 下载 / 安装、与弹窗共用的更新说明、前往 Center 的链接）、
  「自动更新」开关（只控制启动后自动检查新版本，下载与安装仍需确认；关闭只取消待触发的启动检查，
  不影响手动检查与已发现的更新）与许可信息。开关与更新操作即时生效，与「通用」页独立；
  偏好单独存 `<userData>/update-preferences.json`，不进配置 Schema。
  合并口径：STT 并入 `voice` 页、生图模型并入 `llm` 页、勿扰时段并入 `general` 页（全局 + 提示条两组同区）；
  技能 / MCP 区组不再是默认收起的折叠卡，改为页面内常显的静态区组（组头摘要仍在）。
  旧深链兼容映射（渲染层 `LEGACY_PAGE_ALIASES`）：`?page=tts→voice`、`?page=agent→agent-tools`、
  `?page=skills→agent-skills`、`?page=mcp→agent-mcp`。
- **设置窗口布局（2026-12）**：双栏，左侧固定搜索框和四组彩色图标导航，右侧单独滚动。
  标题栏左侧为 Aurora 标识与设置，右侧固定当前页标题和 Windows 窗口按钮，保留全宽拖动区。
  两栏滚离起点后顶部逐渐模糊并淡出，回到起点取消遮罩。搜索按页面名和常用设置关键词筛选，
  Ctrl+F 聚焦，Enter 打开首项，Esc 优先退出搜索。AI 未配置时在模型入口标记，避免逐页重复提醒。
  字段与分组的补充说明通过标题旁的问号展示，悬停、点击或键盘聚焦可读，移出、失焦、滚动或 Esc 收起。
  浮层在窗口内自动换边，不触发关联控件。权限、出网、不可撤销后果、错误与实时状态保持可见。
  页面与弹窗共用间距，组间 16px、组内水平 16px、字段最小高度 48px，连续字段以细线分隔。
  设置窗使用独立的偏好行、滑动开关、操作按钮和主题选择器。标题与说明合为一列，开关与短值靠右，长表单在窄空间上下排列。
  状态标签、选择框、文本框、范围与数值输入共用颜色、圆角和焦点样式，弹窗与页面一致。批量选择保留复选框。
  通用页外观优先，开关与选择即时保存，快捷键在回车或失焦时保存，失败回显。系统感知详情默认折叠。
  空态与 `data-empty` 提示退成无框的弱色文案（不再虚线框 / 描边 —— 描边 + 填充会被读成输入框），
  顶部常驻警示条退成「浅底 + 左侧 2px 语义色」。
  会话管理页补回页头并改用 `.page` 骨架（此前是无页头的独立容器）——所有页从此共用同一骨架。
  `data-field` / `data-empty` 锚点、`nav .nav-item` 的结构与标签都是截图契约，重构时不得改名。
- **「通用」页「外观」区组（v21 起强调色、v32 起三件套、v33 起四件套）**：主题（`data-field="appearance.theme"`，
  三段式按钮「跟随系统 / 亮色 / 暗色」）→ 强调色（`data-field="appearance.accent"`，圆点色板）→
  毛玻璃（`data-field="appearance.glass"`，复选框）→ 流光特效（`data-field="appearance.awarenessGlow"`，
  复选框：文件分析时屏幕四周的流光总开关）。四项都是**改动即落盘**，主进程与四个窗口即时跟随，
  不需要「保存」按钮；Agent 侧同一份字段由 `set_setting` / `set_appearance` 改（见 06 §12）。
- **「提醒（`notifications`）」页（v37，见 08 §1 / §6.1）**：默认提醒字段 `notifications.channel`
  —— 四选一的「默认提醒方式」（`data-field="notifications.channel.<system|banner|both|off>"`，
  选中态 `active`）：`system` 系统通知（点击可打开对应文件 / 文件夹）、`banner` 流光提醒
  （见 §2.2.3）、`both` 两者都发、`off` 不打扰（只记日志）。四项在同一分段控件中选择，下方显示当前项的说明，其他选项可悬停查看。标题旁提供「发送测试提醒」（`data-field="notifications.test"`）：
  走主进程**同一条**提醒路由（`notifications:test`），因此验证的是真实生效路径，而不是另开一条演示通道。
  边界写进页面文案：它只管**默认**方式 —— `notify_banner` 与插件 `ctx.banner` 是显式请求流光，不受影响；
  流光提醒不支持点击打开文件夹，需要那个入口要选系统通知或两者都发。
- **时刻输入统一用时间轮盘 `TimeDial`（2026-11-07）**：`renderer/shared/components/TimeDial.vue`，
  桌面设置页与自动化编辑器共用。字段行是 36px 触发器按钮（Clock 图标 + `HH:mm` 等宽数字，
  未设置时显示 muted 占位），点击经 `Teleport` 弹出锚定其下方的钟面弹层（SVG 直径 224：小时模式
  外圈 24 刻度、分钟模式 12 个 5 分钟刻度 + 拖动按 1 分钟步进；顶部 `HH:mm` 两段可点切换，
  选完小时自动切分钟；底部「清除」（仅 `clearable` 时）／「取消」／「确定」，确定才 emit 落盘；
  Esc / 点外部 / 滚动即取消不落盘）。使用处：智慧提醒免打扰时段、勿扰时段（提醒 + 通用两页入口）、
  提示条静默时段、课程表节次起止、自动化 `daily.at`；时长类（分钟 / 毫秒 / 秒）仍是数字框或滑杆。
  `data-field` 锚点留在 `SettingField` 上不变，探针断言对象从 `input` 换成触发器按钮。
- **「内置浏览器（`agent-browser`）」页（v35；2026-11 起由 Agent 设置页区组拆为独立页，
  见 06 §27 / 08 §6）**：六项锚点
  `agent.browser.enabled`（总开关）、`agent.browser.maxSessions`（并发上限，数字）、
  `agent.browser.idleMinutes`（空闲释放分钟数，数字）、`agent.browser.allowPrivateNetwork`
  （内网访问，复选框）、`agent.browser.compatUserAgent`（兼容 UA，复选框）、
  `agent.browser.allowMedia`（网页媒体权限，复选框）。关掉总开关时六项**仍渲染**
  （可先配置后开启，门控见 08 §6.1），本页**不新增 `data-empty`**；整组在
  `SETTINGS_READONLY_PREFIXES` 里，AI 改不动。

### 2.6 记忆库窗口

文件自感知知识库的专用浏览器（`memory`，1040×720，min 760×520，普通居中窗口，
关闭 = 隐藏）。左侧是笔记列表（先按源格式 Word / PPT / Excel / PDF / 图片 / 文本等分组，再按首次感知日期分组；
组内按更新时间倒序，日期组可折叠，默认只展开当前选中笔记所在日期；左栏可搜索并按
格式 / 时间筛选，时间按首次感知日期计算；搜索覆盖标题、来源、摘要与标签。右侧是安全渲染的
Markdown 全文预览；顶部提供「打开文件夹」「用系统打开当前笔记」「打开源文件」、单条过期策略和
「立即过期」按钮。手动过期只停止提供给 Agent，不删除 Markdown，也不隐藏于记忆库；状态显示为
已手动过期，可改为永不过期或重新选择到期时间恢复。
搜索输入必须使用可见的实心底与边框，不能直接铺透明 `--glass-surface`；
整个 sticky 筛选区必须使用全宽不透明的 `--bg-raised` 层，不能只在滚动容器上叠透明渐变，
否则向下滚动时笔记文字会从筛选区后面透出来，看起来像“搜索框没有背景”。
设置页的「打开记忆库」入口只负责 `window:show('memory')`，不把完整列表继续复制在设置页。

- **窗口按钮（2026-09 重构起；2026-10 移位 + 补齐最大化）**：本窗无系统标题栏（`frame: false`），
  Windows 式「最小化 / 最大化 / 关闭」按钮（`WindowCaption.vue`，
  `data-caption-btn="minimize" | "maximize" | "close"`）**贴窗口右上缘**（根元素上
  `position: fixed; top: 0; right: 0`，不随内容滚动；2026-10 起从侧栏品牌行右移出，
  对齐 Windows 通用布局——三键在窗口右上角，不在侧栏里）；
  「关闭」= **隐藏窗口**（Esc 等效；
  不退出应用，退出只走托盘菜单），「最小化」真最小化进任务栏。
  侧栏导航条目改为**图标 + 单行文字**（不再带两行说明文案）。
- **可拖动区域**：设置窗顶部完整 32px 标题带（`.titlebar-drag`）与品牌行 `.brand` **都可以拖**；
  关闭按钮与其它交互元素挂 `no-drag`（`theme.css` 另有一条按标签兜底的规则）。
  `WindowCaption` 位于标题带右端，标题带其余区域始终可拖；内容滚动不再影响拖动入口。
- **Aurora Center 页（v0.2.0；v47 起固定官方地址 + 仅网页登录）**：`CenterPage.vue` 三张卡：
  - **连接设置**（`CenterConnectionSection.vue`）：`center.enabled`（总开关）/
    `center.serverUrl`（**只读固定地址** `CENTER_SERVER_URL` = `https://120.24.223.65/center`，
    设置页不再提供地址输入、不可改向）/ `center.displayName` / **「登录账户」按钮**
    （设备授权登录：`center:deviceLogin`，主进程打开浏览器进 Center 网页确认并后台轮询拿令牌）+
    「已登录 / 未登录」badge + `center.clientId` 只读展示（首次登录时由主进程生成，空 = 尚未生成）。
    **没有** Center 账号输入、登录密码输入与「密码登录」按钮，`center.account` 只作为登录后的
    账号名展示；卡片底部「保存」把开关 / 展示名与固定地址一并走 `settings:update` 落盘。
  - **远程控制许可**（`CenterPermissionsSection.vue`）：`center.allowRemoteSession` /
    `center.allowRemoteConfig` / `center.allowFileTransfer` 三个开关 + `center.maxFileMb`
    （1–1024，保存时夹取；中转实际额度由 Center 按账号角色判定：普通 500 MB / 管理员 1 GB）
    ——这些是 Center 远程操作本机的**最终闸门**（docs/12 §7）；
  - **连接状态**（`CenterStatusSection.vue`，`data-field="center.status"`）：轮询
    `center:status`（5s），状态点 connected 绿 / connecting 黄 / error 红（附 `lastError`）/
    disabled 灰。
  - **保存链路分工**：卡片字段整卡走 `settings:update`（`{ center: {...} }` 顶层浅合并，
    不含 `tokenEnc` / `clientId`；主进程合并时运行期剥 `tokenEnc` 防构造 patch 洗密文）；
    令牌由 `center:deviceLogin` 在主进程内直写凭据链路，页面不经手。
    **「官方模型」区组已移除（v47）**：四类官方模型的选择并入对应模型管理页，见 §7 与 docs/08 §8；
- 常规页（**BetaV2**：「启动」/「项目」/「提示条」/「勿扰时段」/「关于与更新」）：
  「启动」区组内、开机自启（`general.launchAtLogin`）之下是 **「以管理员身份运行」**
  （v20 新增，`data-field="general.requireAdmin"`，常显 checkbox）—— 启动时未提权会用 UAC
  重新拉起（**改动重启后生效**，理由与四条边界见 docs/08 §1、docs/09 §9）；
  另有**手动终端 Shell**（v53 新增，`data-field="general.terminal.shell"`，PowerShell / CMD）：
  只决定之后新建的右侧终端标签，已有标签与 AI 命令终端均不跟随；
  本页的死字段口径不变：`general.language` 任何页面都不渲染（见下条）。
- 模式页（**BetaV2**）：两模式卡片选择 + 引导状态；**只渲染当前模式的配置内容** ——
  ClassRoom 区组不变；Work 已实装，提供工作目录 `workspaceDir`（`data-field="modes.work.workspaceDir"`）
  等配置。v45 起 Code Mode 已删除，页面只渲染 classroom / work 两种卡片；未知模式值保留
  「暂无可配置项」兜底（不写成「占位实现」）。
  **v19 起页首另有「自动化」区组**（不跟模式门控，classroom / work 都显示）：只有自动化总开关
  （`data-field="automations.enabled"`，常显），说明文案指向主界面左栏的「自动化」入口 ——
  自动化的定义与历史都在那边管理，设置页只放这一道闸门（见 docs/13 §2.2 / docs/08 §1）。
- **ClassIsland 提醒通道与课前提前分钟数（2026-09 新增，见 `05 §3.4 v3`）**：
  ClassRoom →「课程表与课前提醒」分组内新增两项，门控口径：
  - `modes.classroom.preClassLeadMinutes`（数字输入 1–30，默认 5）——门控与
    `preClassReminder` / `preClassOpenFolder` 同款（`schedule.lessons.length > 0`，
    否则整组替换为 `data-empty="modes.classroom.preClassReminder"`）；
  - 提醒通道区（`data-field="settings.classisland-notify-test"`）——门控
    `schedule.provider === 'classisland'`，内含状态回显 `settings.classisland-notify-state`
    与「发送测试提醒」按钮 `settings.classisland-notify-test-button`，结果 Toast 为
    `settings.classisland-notify-result`。按钮调用 `classisland:notify`（固定 `channel: 'custom'`），
    成功显示耗时并刷新回显，失败就地给出原因（插件不是 v3 / 命令通道关闭 / 超时）。
    **渲染层发送时只传字面量对象**：Vue 的 `reactive` / `ref` 代理过不了结构化克隆（`AGENTS.md`）。
- **AI 模型页（本轮重写；BetaV2 增补；v47 添加弹窗）**：**默认模型卡 + 目录行列表 +
  一次只开一张编辑卡**（`editingId` 单值），不再平铺所有卡片——
  默认模型（`llm.defaultModel`）下拉在**有本机 provider 或官方目录可用**时渲染
  （切换即保存；目录只有官方模型时也渲染，否则官方模型没有选模入口）；
  工具行只有 `+ 添加 Provider`（`data-action="add-llm-provider"`），**不再有「保存全部」**；
  添加走**模态弹窗**（`settings.add-provider`，字段锚点
  `settings.add-provider.{id,type,baseUrl,apiKey,model}`，取消 `cancel-add-provider`），
  提交成功关闭弹窗并**自动打开该 provider 的编辑卡**。
  行上只有名称 + 凭据状态 badge（`凭据已保存` / `缺少凭据`）+ 行操作
  （`编辑` / `删除`）；当前默认行带 `.accent` 描边，行 hover 用 `--fill-2`；
  `删除` 是危险操作，先就地弹确认条（`data-action="confirm-remove-provider"`）再生效；
  **本机列表与官方分组都为空**时才是 `data-empty="llm.providers"` 的空状态卡。BetaV2 新增：
  「显示思考过程」开关（`data-field="general.chat.showThinking"`）与**生图模型区组**
  （enabled / active / provider 编辑，锚点 `imagegen.*`；添加同样走 `settings.add-provider`
  弹窗，入口 `add-imagegen-provider`）。详情见 docs/08 §5。
  模型行内参数里的「支持图片输入」（`data-field` 锚点 `…modelParams.<模型 id>.vision`）勾选后，
  除图片附件按分片下发外，还会给模型**注册图像工具**（`view_image` / `screenshot` /
  `clipboard_read_image`，见 06 §25）。
- **语音页（P6+ 语音轮 新增；BetaV2 扩为 TTS + STT 双区组；v47 添加弹窗）**：页面提供 TTS 区组 ——
  总开关（`tts.enabled`）、默认 TTS 模型（`tts.active`）、自动朗读（`tts.autoRead`）、
  截断上限（`tts.maxChars`），以及 TTS provider 列表的**增 / 改 / 删 + 「试听」**；
  **添加走模态弹窗**：`添加 TTS 模型` / `+ 添加 TTS 模型`（`add-tts-provider`）→
  `settings.add-provider`，字段锚点 `settings.add-provider.{id,type,baseUrl,apiKey,model,voice,
  instructions,language,speed,format}`（后四项为 TTS 专属），取消 `cancel-add-provider`；
  提交成功关闭弹窗并**自动打开编辑卡**（继续拉模型列表 / 试听）。
  BetaV2 新增 **STT 区组**（`stt.enabled` / `stt.active` / provider 的 type / baseUrl / model /
  apiKey / language，锚点 `stt.*`；添加同样走 `settings.add-provider` 弹窗，
  入口 `add-stt-provider`，字段锚点 `settings.add-provider.{id,type,baseUrl,apiKey,model,language}`，
  成功后自动打开编辑卡）。v24 起 STT「接口协议」（`type`，`openai-compat` / `dashscope-native`）
  是编辑卡的**第一项**，切换后 baseURL / 模型名的提示词随之改写 —— 两套接口的字段语义不同，
  见 docs/06 §15.1。TTS / STT 列表顶部各有只读 `center-*` 官方行（行内下拉选官方模型，见 §7）。
  凭据行的展示规则与 AI 模型页一致（只显示「凭据已保存 / 缺少凭据」，密文不进渲染层）。
  字段与门控矩阵见 docs/08 §1 / §6.1。
- **Agent 五页（2026-11 拆分；原「Agent 设置」单页，2026-10 前该页称「智能与工具」）**：左栏新增
  **Agent** 组，五个页面都是「页头 + 常显静态区组」，页内不再有可折叠 section-card：
  `agent-tools` **电脑操控**（`agent.tools.*` + `agent.snapshots.*` + `agent.loop.*`）、
  `agent-browser` **内置浏览器**（`agent.browser.*`）、`agent-subagents` **子代理**（`agent.subagents.*`）、
  `agent-skills` **技能**（`skills.*`）、`agent-mcp` **MCP 服务器**（`mcp.*`）；
  各页字段锚点 / `data-empty` / 保存语义与拆分前一致。
  - **电脑操控页（`agent-tools`）**：单张 section-card（标题「工具与循环」）内部用 `.sub` 小节，
    外层不再折叠；依次为总开关 / 工作目录 / 终端（开关、Shell、超时、输出上限）/ **免确认命令模式** /
    文件（开关、单次读取上限）/ **文件备份**（`agent.snapshots.*` 三档上限 + `SnapshotList.vue`
    的快照列表，主界面右栏不再展示）/ **文件检索**（`agent.tools.search.*`）/ 打开 /
    「当前生效工具」/ **Agent 循环**（`agent.loop.maxParallelCalls` 唯一旋钮）。
  - **组头摘要承载状态**：工具组「x / y 个工具生效」（`y` 取 `COMPUTER_TOOL_NAMES.length`、
    **不写死数字**，总开关关闭时显示「已停用」）、子代理「x / y 个启用」、技能「已启用 x / 共 y」
    （未发现显示「未发现」）、MCP「n 台服务器 / m 台启用」（未配置显示「未配置」）。
  - **子代理页（`agent-subagents`，`SubagentsSection.vue` + `SubagentCreateDialog.vue`，见 06 §19.6）**：
    列表行 = 启用 checkbox + 名称 + id（mono）+「内置」徽章 + 摘要（档位 · 模型）+ 展开指令的箭头；
    行内字段名称 / 用途说明 / 工具权限（三档下拉）/ 模型来源（空 = 跟随当前会话模型）+ 模型，
    展开区是子代理指令（textarea，mono）。行尾「恢复预设」（仅内置）/「删除」（二次确认）、
    区组底部一枚显眼的**「新建子代理」主按钮**（锚点 `agent.subagents.create`）。
    **v0.8.1 起新增走弹窗**（`<Teleport to="body">` + 遮罩 + 卡片，`role="dialog"` /
    `aria-modal`，Esc / 遮罩 / 取消关闭，打开即聚焦），不再用页内那条四行小表单：
    - 上半「让 Aurora 起草」：一句话需求 textarea（锚点 `agent.subagents.create.brief`）+
      示例 chip + 「生成草稿」按钮（`agent.subagents.create.draft`）。调用新通道
      `subagents:draft`，把 `name` / `description` / `instructions` / `access` 预填下半表单；
      生成中禁用按钮并显示内联错误（无模型 / 网络失败 / 输出畸形各有可读文案）。
      **草稿不自动保存**，用户改完再点添加；
    - 下半字段：名称（≤40）/ 用途说明（≤200，说明「主代理据此选型」）/ 工具权限三档
      （`execute` 显示敏感提示）/ 指令（≤4000，mono），锚点
      `agent.subagents.create.{name,description,access,instructions}`；
    - 底部「取消」/「添加子代理」（`agent.subagents.create.submit`）：校验非空、长度、
      重名提示与上限 `MAX_SUBAGENTS`；id 仍由页面生成 `custom-N`。
    锚点 `agent.subagents`（容器）/ `agent.subagents.<id>.*` / `agent.subagents.create*`；
    **刻意不用 `data-empty`**（本页探针把未登记的空态当回归，见 §5.3）。保存走
    `settings:update({ agent: { subagents } })`（整数组权威），回执经 `notify` 上抛页级 Toast。
  - **技能页（`agent-skills`）与 MCP 页（`agent-mcp`）**：区组常显（不再默认收起），
    组头摘要仍在（组锚点 `data-group="skills"` / `data-group="mcp"` 保留，探针选择器不改名）。**技能表 4 列**：名称（来源「内置 / 用户」徽章并入名称列）、适用场景、脚本、
    启用 checkbox；原「状态」列与表头旁双徽章删除（组头摘要 + 启用 checkbox 已覆盖状态信息）。
    **启停控件统一 checkbox**：MCP 服务器行卡的「停用 / 启用」按钮改为 checkbox（绑 `enabled`，
    配置写入路径不变；StatusDot / 状态徽章 / 删除按钮保留），与工具、技能一致。
    **Toast 页级归一**：技能与 MCP 区组不再自带 AppToast，操作回执经 `notify` 事件上抛，
    由页级唯一的 AppToast 渲染。数字输入（命令超时 / 输出上限 / 单次读取上限）定宽（`.input-num`）。
  - **安全文案收敛为一处**：电脑操控页的操作直接影响真实系统、工作目录不是沙箱（缺省目录与检索缺省根都按
    06 §5.1 回落链取：Work 模式配了模式工作目录时为模式目录，否则 `agent.tools.workspaceDir` > 主目录；
    全局 `projects.current` 一级已于 v25 退役）、敏感工具需逐次确认（确认开关在「系统 → 安全」，
    关闭后不经确认直接执行）只在工具组说明里完整表述一次；工作目录长说明、页尾安全提示与
    原常驻警示 Toast 里与之重复的表述删除，页副标题只保留导航信息。
- **MCP 服务器页（`agent-mcp`）区组（本轮增补）**：**添加服务器走模态弹窗（v47）**——
  入口 `添加服务器`（`data-action="add-mcp-server"`）→ `settings.add-mcp`；字段锚点
  `settings.add-mcp.{name,transport,command,args,url,env,headers}`（URL / headers 仅 HTTP 传输），
  取消 `cancel-add-mcp`。名称沿用资源名规则（禁 `.`）且不许重名；Esc / 点遮罩 / 取消不写配置；
  提交成功关闭弹窗、列表出现新行（MCP 没有独立编辑卡），页级 Toast 回执。
  弹窗内「自定义请求头」输入为多行 `Key: Value`、每行一个（HTTP 传输的鉴权头等场景，
  `mcp.servers.<id>.headersEnc`，v9 新增）；已配置的头在服务器条目上
  按名字列出并注明「值已加密存储」（读主进程补的只读标记 `headersSet`，与 env 的 `envSet` 同款），
  留空 = 不改动已有值，删除某一行 = 删除该头。编辑交互与「环境变量」完全同款，
  字段与凭据链路见 docs/08 §1 / §1.1。
- **视觉（前端刷新轮）**：页面骨架统一用 theme.css 的 `.page` / `.page-title` / `.page-sub`，
  分组卡片用 `settings/settings.css` 的 `.section-card` / `.section-title` / `.section-desc`
  （该样式表只被设置窗 import，不影响其它窗口）；空状态用 `.empty-state`。
- **条件显示（P6+）**：每个控件带 `data-field="<配置路径>"`，条件不成立时**控件不在 DOM 里**
  （不是 `disabled`、也不是 CSS 隐藏），原位置改为 `data-empty="<路径>"` 说明块。
  完整门控矩阵见 docs/08 §6.1；`general.language` 是死字段，**任何页面都不显示**。
- **实现说明（v0.4.0 / v0.5.0 / 前端刷新轮）**：ClassRoom 的完整配置由
  `settings/components/ClassroomSection.vue` 渲染。该文件现在只作**容器**（读配置 / 唯一浅合并
  `patch()` / 折叠分组），四块拆到 `settings/components/classroom/`：
  `PerceptionFolderField`（感知文件夹 + 打开文件夹）/ `SubjectsEditor`（科目增删改 + 关键词）/
  `ScheduleEditor`（课表 provider / 节次 / ClassIsland 连接测试 / 课前提醒）/
  `ClassificationBehavior`（自动移动 / 置信阈值 / 兜底文件夹 + 分类流水）。
  「感知文件夹」「科目」默认展开，「课表」「分类行为」默认折叠并在折叠头显示状态摘要。
  （2026-11）Agent 五页 = `agent-tools` / `agent-browser` / `agent-subagents` / `agent-skills` /
  `agent-mcp`（各自独立页，字段锚点 / 组头摘要 / 安全文案 / Toast / 启停控件的现行口径见上面
  「Agent 五页」条目；MCP 状态灯仍用 `StatusDot`，`lazyConnect` 收进服务器编辑卡）；
  系统页（`advanced`，侧栏标签「系统」）为「网络 / 日志 / 安全 / 危险操作」四卡
  （勿扰时段已并入常规页），「重置为默认配置」需就地二次确认（不再用原生 `confirm`）。

### 2.6 首次安装引导窗口

- 向导式五段：欢迎 → AI 模型（baseURL / API key / 模型名 + 测试连接）→ 模式选择 → 模式设置 → 完成；模式设置可选择“稍后设置”，完成后进入托盘常驻并显示提示条（流程详见 08 §3）。
- **视觉（前端刷新轮）**：三段式布局 —— 顶部「圆点进度 + 可拖动标题栏」、中部单步内容、
  底部「上一步 / 下一步·完成」。步骤切换用**方向正确**的两套动画（`sheet-next` 下一页从右滑入、
  `sheet-prev` 反向），表单统一走 `SettingField`，错误统一 `AppToast tone="error"`，
  模型连接测试 / 目录选择等异步动作有进行中态，完成页「一切就绪」渐进入场。
- 第一步不再有「界面语言」选择器（`general.language` 是死字段，选它不生效）。

## 3. 窗口间状态机

```
托盘 ──▶ 提示条 / 主界面 / 设置 / 引导
提示条 ──点击──▶ 主界面（BetaV2：居中显示 / 聚焦）
提示条 ──面板──▶ 打开主界面（聚焦 / 显示唯一主对话窗口）
```

- **规则**：chat 主界面是**唯一**主对话窗口 —— `WindowState.primary` 只可能是 `'chat'` 或 `null`，
  面板的「打开主界面」只是显示 / 聚焦它，不再存在可跳转的第二对话窗口；
  「收起」= 隐藏窗口（配置里仍只记几何，重启按记录恢复位置）。
- **全局快捷键**：唤出 / 隐藏交互窗 `Alt+Space`（可在设置中改）。
  - 实现状态（P6+）：**已落地**（`main/hotkey.ts`）—— 启动时注册、退出前注销、
    设置改绑即时生效（幂等：值未变不重复注册，避免闪断窗口）、注册失败会把真实原因回传设置页。
  - **冲突是预期路径**：`Alt+Space` 是 Windows 的系统窗口菜单键，常被系统占用。
    此时设置页显示「被占用」并给出可操作建议，用户改绑即可 —— 不静默失败，也不报成 bug。
  - 格式校验拒绝**不含修饰键的裸按键**（如 `F5`）：那会吞掉全局按键，属于用户误操作。

## 4. 通知与反馈

- **默认提醒方式（v37，设置 → 提醒）**：Aurora 自己发起的提醒（分类完成 / 课前提醒 / 引导 /
  `notify_user`）按 `notifications.channel` 投递 —— `system` 系统通知（点击打开对应文件夹）/
  `banner` 流光提醒 / `both` 两者都发 / `off` 不打扰（只记日志）。去重（3s，`dedupeKey`）在
  通道判定**之前**：`both` 下同一条提醒也只算一次，不会出现「系统通知被合并、流光却弹了两次」。
  `notify_banner` 与插件 `ctx.banner` 是**显式**请求流光，不受这个默认值影响。
- **任务完成提醒（2026-11-07，v41 可配置）**：一条 job **正常收敛**（`status: 'done'`）后投递一条
  `标题 = 任务完成` 的提醒（正文 = `《会话标题》已完成，改动 N 个文件`，无标题 / 无改动时省略
  对应半句），走上面同一条默认提醒方式与同一套去重 / 免打扰口径（`dedupeKey = task-done:<requestId>`；
  免打扰期内按 §4 智慧提醒机制入队汇总）。`error` / 用户取消 / 轮次上限 `paused` **不发**。
  **两项设置**（设置 → 提醒 → 任务完成提醒）：`taskDoneEnabled` 总开关（关掉后完全不发、
  也不入免打扰队列）与 `taskDoneBackgroundOnly`「仅主界面不在前台时提醒」（开着时主界面持有
  键盘焦点就跳过 —— 用户正看着这次回复，不再打断；关掉则每次完成都提醒）。用户偏好判定
  （`shouldSendTaskDoneNotice`）在**主进程**、组提醒正文之前；焦点用 `windows.isFocused('chat')`，
  不另发 IPC。系统通知与流光提醒**点击都跳会话**：打开主界面到前台（最小化时恢复）并切到该会话；
  提醒本身不抢焦点，只有点击才跳。
- **智慧提醒（v40，同一页）**：免打扰期 + 延迟汇总。`smartEnabled` 总开关下有两个免打扰来源：
  手动时段（`smartWindow`，每天重复或当天一次性，一次性在结束后自动清空）与
  「上课期间不提醒」（`smartDuringClass`，仅 ClassRoom 模式生效，「上课中」从课程表
  `IScheduleProvider.getToday()` 推导，不用 ClassIsland status 快照触发）。
  免打扰期内，默认通知与所有显式流光入口（`notify_banner` / 插件 `ctx.banner` /
  `ask_user` 旁路播报）统一经智慧提醒抑制闸：去重之后、投递之前先入
  `<userData>/smart-reminder-queue.json`（上限 50 条），不弹卡、不播提示音或语音。
  已排队但尚未展示的流光提醒在出队时重查免打扰，命中则转入同一汇总队列。
  免打扰期结束（时段出窗 / 上课结束 / 总开关或时段被清空）且队列非空时结算：
  `smartSummarize` 开 → 由模型把所有来源的提醒总结成一段摘要投递
  （模型失败 / 未配置时回落为逐条纯文本，**不丢提醒**）；投递走默认提醒方式，
  且在默认通知与流光载体两层均**跳过抑制闸**（不然摘要自己也会被抑制），
  流光通道下停留时长拉长（约 12s）。`ask_user` 只静默旁路播报，不改变提问卡与作答流程。
  **期结束后延迟投递（v44）**：`smartDelayMinutes`（0–120 分钟，默认 0 = 立即，与 v43 行为一致）。
  大于 0 时期结束先记下结束时刻（队列文件 `pendingSince`），延迟 N 分钟后再结算投递
  （30s 评估节拍，误差 ±30s）；延迟期间再次进入免打扰 → 取消待投、继续攒，
  出窗后按**新的结束时刻**重新计时（新旧队列合并结算）；中途改延迟按新值重算
  （改 0 立即投递）；延迟期间关总开关仍到期投递（不丢提醒）。延迟期间新到的提醒照常逐条投递。
  跨重启：已到期 → 补结算；未到期 → 到点投；仍在窗内 → 取消待投继续攒。
  设置页在智慧提醒区组提供滑杆（0 显示「立即」）。
- **流光提醒的细节（v38，同一页下半部分；v42 加自定义音效）**：提示音开关 / 自定义音效
  （选择文件 / 恢复默认，空 = Win11 风格默认音）/ 音量（0–100，提示音与语音共用，
  带「试听」按钮）/ 语音朗读开关 / 弹窗大小（紧凑 / 标准 / 宽大）/ 停留时长（2–30s）。
  全部即时生效：主进程每次 `show()` 现读设置，`size` 决定卡片窗宽度（按显示器宽度比例取）与字号
  （高度仍按内容量）。2026-11-01 起三档整体放大：1920 屏上标准档卡宽 ≈691px、标题 ≈23.6px、
  正文 ≈20px（旧值 420 / 13.5 / 12.5），教室投影建议选「宽大」。
  **v40 起三档差异拉开**（宽度比例 + 档位专属字号 / 内边距 / 行数）：紧凑 0.20（细窄条，
  标题下限 14px、正文下限 12.5px、正文至多 2 行）、标准 0.36（不变）、
  宽大 0.52（标题上限 44px、正文上限 36px、内边距加大、正文至多 4 行）；字号仍随卡宽流体联动。
- **轻声提醒（2026-12 前端重构，设置 → 提醒页「轻声提醒」区组）**：集中管理右上角轻声建议
  （独立于「默认提醒方式」四选一，不受 `notifications.channel` 置灰影响）：
  - **开启轻声提醒**：读写 `awareness.activity()` / `awareness.setActivity(enabled)`，与
    「智慧感知」页的总开关是同一份 `personal.json.agentSuggestions`，不另建第二份开关；
    开启前/后均展示当前后台模型，数据边界提示「近期应用与文件名会发给后台模型」。模型未配置
    导致开启失败时如实报错并提示前往「智慧感知」页配置后台模型。
  - **停留时长**（`notifications.quietHintDurationMs`，Schema v55）：默认 `120000`（2 分钟），
    允许 `15000–600000`（15 秒–10 分钟）；预设段 30 秒 / 1 分钟 / 2 分钟 / 5 分钟 + 连续滑杆。
    悬停卡片暂停计时，移开重新计满；改动立即作用于当前已展示的卡片（`QuietHintSession.setDurationMs`）。
  - **粒子光尘**（`notifications.quietHintParticles`，Schema v55）：默认开；关闭后不再渲染粒子层，
    极光与卡片照常显示。
  - **预览效果**（`data-field="notifications.quietHint.preview"`）：经新 IPC
    `awareness:previewHint`（`awareness.previewHint()`）调用 `QuietHintSession.preview()` 走真实
    投递链路展示示例建议；不要求总开关已开启、不改动用户开关状态、不抢焦点。
  - DOM 锚点：`notifications.hint`（区组）、`notifications.quietHint.enabled` / `.durationMs` /
    `.particles` / `.preview`；截图场景 `settings-notifications-hint.png`。
- **系统通知**：分类完成（点击打开对应文件夹）、课前提醒、引导提醒。
- **流光提醒（2026-10-24，§2.2.3）**：屏幕顶端流光 + 置顶卡片的第三条提醒通道，
  由 Agent 工具 `notify_banner`、插件 `ctx.banner`、`ask_user` 提问三处触发；
  卡片分「标题 + 正文」，可选语音朗读与提示音。与系统通知**互不替代**：系统通知可能被系统设置关掉，
  流光提醒始终显示在最上层。智慧提醒的汇总摘要也走这条链（来源标记 `system`）。
- **窗口内 Toast**：错误提示（LLM 失败、MCP 断开、分类失败）与可恢复操作入口。

## 5. 视觉方向与设计令牌（SSOT）

方向（**BetaV2 / Aurora Glass 2.0**：Apple HIG / Pinguo tokens）：**克制的 Apple 风桌面界面** —— 系统色锚点
（蓝 `#007AFF`/`#0A84FF`、绿 `#34C759`/`#30D158`、红 `#FF3B30`/`#FF453A`、橙 `#FF9500`/`#FF9F0A`）

- iOS 灰阶中性面 + 分层填充 + 大圆角 + 更淡更扩散的柔和阴影；静止卡片靠 1px 边界与留白区分层次，
  阴影留给悬停和浮层；留白充足，右栏与主区之间用分隔而非悬浮卡片。
  **品牌不再使用双色渐变**：强调色 = Apple 系统蓝纯色，`--aurora-gradient` 即纯强调色值，
  全仓禁用 aurora 绿×蓝的 135° 斜向品牌渐变（功能性渐变如遮罩渐隐允许，须注释说明）；
  不用霓虹 / 渐变彩带 / 拟物。**明暗三档（v32 起可手动选）**：默认「跟随系统」（Windows 外观切到
  浅色时四窗同步切换），用户也可在「通用 → 个性化」显式锁定亮色 / 暗色；两档令牌与窗口底色口径见
  §5.1「系统明暗双档」，截图验收见 §5.3。
  Aurora Glass 2.0 把毛玻璃从“少量浮层专属”推进到所有固定工作台：窗口画布、侧栏、顶部栏、
  输入区、设置与引导壳体、提示条、记忆库和 Center 工作台共享同一套 frosted 材质；
  **v32 起可用 `appearance.glass` 整体关闭**（原生 Acrylic 与页面内 `.glass-*` 一起退为实色，
  口径见 §5.1）。
  正文卡片与重复列表只使用轻透明表面，不逐项叠加 `backdrop-filter`，避免滚动时产生嵌套模糊重绘。
  左栏 / 右栏 / 设置侧栏 / 记忆库笔记列 / Center 导轨统一挂 `.rail-surface`：顶部极淡纵向高光、
  直线内缘与渐隐 hairline 组成一块连续工作台，不再用通长实线边框成「矩形套圆矩形」；
  内缘不再做大圆角，避免三栏接缝出现突兀的弧形缺口。

### 5.1 设计令牌

以下基础令牌定义在 `packages/shared/src/browser/theme.css`，桌面窗口与 Center Web 共用。桌面液态玻璃的派生令牌见 §5.1.1。

| 类别                                        | 令牌                                                                                                                                                    | 值 / 说明                                                                                                                                                                                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 品牌（强调 / 成功）                         | `--aurora-blue` / `--aurora-green` / `--aurora-gradient`                                                                                                | Apple 系统色：亮 `#007AFF` / `#34C759`，暗 `#0A84FF` / `#30D158`；`--aurora-gradient` = **纯强调色值**（**BetaV2 起废弃双色渐变**）                                                                                                                                     |
| 原始中性阶                                  | `--neutral-900/850/800/700/600/500/400/300/200/100/50`                                                                                                  | iOS 灰阶 `#000000` 到 `#f5f5f7`；850 为 Aurora 自有 `#0b0c0f`（保留兼容）；仅语义层消费原始阶                                                                                                                                                                           |
| 底色                                        | `--bg-base` / `--bg-raised` / `--bg-overlay` / `--bg-glass`                                                                                             | 暗 `#000000` / `#1c1c1e` / `#2c2c2e` / `rgba(28,28,30,.72)`；亮 `#f5f5f7` / `#ffffff` / 白 `rgba(255,255,255,.96)` / `rgba(255,255,255,.72)`                                                                                                                            |
| 分层填充                                    | `--fill-1` / `--fill-2` / `--fill-3`                                                                                                                    | 悬浮层 → 卡片 → 悬停/选中，逐层变亮：亮 `rgba(0,0,0,.045/.07/.10)`，暗 `rgba(255,255,255,.07/.10/.14)`                                                                                                                                                                  |
| 分隔线                                      | `--border-subtle` / `--border-strong`                                                                                                                   | iOS 语义：亮 `#d1d1d6` / `#c7c7cc`，暗 `#38383a` / `#48484a`                                                                                                                                                                                                            |
| 文本                                        | `--text-primary` / `--text-secondary` / `--text-muted`                                                                                                  | 亮 `#1d1d1f` / `#6e6e73` / `#aeaeb2`，暗 `#f5f5f7` / `#aeaeb2` / `#7c7c80`；正文用 `--leading-normal(1.5)`、说明用 `--leading-relaxed(1.55)`                                                                                                                            |
| 状态                                        | `--status-idle` / `-running` / `-unread` / `-error` / `-ok`                                                                                             | idle `#8e8e93`、running = 强调蓝、unread = 警告橙（`#FF9500`/`#FF9F0A`）、error `#FF3B30`/`#FF453A`、ok `#34C759`/`#30D158`，**四个窗口语义一致**                                                                                                                       |
| 字体                                        | `--font-ui` / `--font-display` / `--font-mono`                                                                                                          | 随包 **HarmonyOS Sans + HarmonyOS Sans SC**（Regular / Medium / Bold，`font-display: swap`）；代码与终端保留 Cascadia / Consolas 等宽栈。标题 `--tracking-display(-0.02em)`，分区标签 `--tracking-eyebrow(0.08em)`，数字 `--num-tabular`                                |
| 字号                                        | `--text-xs(11)` / `sm(12.5)` / `base(13.5)` / `lg(15)` / `xl(20)` / `2xl(26)`                                                                           | 正文基准 `--text-base`；`--leading-tight(1.25)` / `normal(1.5)`                                                                                                                                                                                                         |
| 字重                                        | `--weight-regular(400)` / `medium(500)` / `semibold(600)`                                                                                               |                                                                                                                                                                                                                                                                         |
| 圆角                                        | `--radius-xs(6)` / `sm(10)` / `md(14)` / `lg(20)` / `xl(28)` / `pill(999)`                                                                              | 档位不变，靠大半径营造连续圆角观感                                                                                                                                                                                                                                      |
| 间距                                        | `--space-1..10`（4/8/12/16/24/32/48/64/96/128）                                                                                                         | 4px 栅格；大阶用于空状态与引导留白                                                                                                                                                                                                                                      |
| 材质                                        | `--blur-thin(12)` / `--blur(24)` / `--blur-thick(40)`；`--glass-*` / `--canvas-*`                                                                       | Aurora Glass 2.0：固定工作台用 `.glass-shell` / `.glass-bar` / `.glass-panel`，重复卡片用 `.glass-surface`；玻璃只上固定和低频重绘层，正文滚动区不逐项模糊；不支持 `backdrop-filter`、`prefers-reduced-transparency` 或 `prefers-contrast: more` 时回落实色             |
| 阴影                                        | `--shadow-hairline` / `--shadow-1/2/3`                                                                                                                  | **BetaV2：更淡更扩散**；静止卡片只用细描边与 hairline；浮层/悬停用带负 spread 的 2，模态用 3                                                                                                                                                                            |
| 控件                                        | `--control-h-sm/md/lg` / `--hit-target`                                                                                                                 | 32/40/48px 按钮高度、40px 图标命中目标；动作圆角统一 `--radius-pill`，输入框使用 `--radius-sm/md`，卡片使用 `--radius-md/lg`                                                                                                                                            |
| 语义色                                      | `--on-accent` / `--accent-text` / `--accent-ring` / `--status-running-ring` / `--danger-*` / `--error-*` / `--warning-*` / `--ok-*` / `--overlay-scrim` | 强调色上的前景为白色；点 / 面用系统原色，文字态（`--*-text`）用可读的加深 / 提亮变体；状态色只用于状态，不用来装饰卡片                                                                                                                                                  |
| 缓动                                        | `--ease-standard` / `--ease-spring` / `--ease-smooth`                                                                                                   | 颜色/透明度用 standard，大面积位移用 smooth，出现/展开用 spring                                                                                                                                                                                                         |
| 时长                                        | `--dur-fast(150)` / `base(250)` / `slow(350)` / `press(120)` / `pulse(1600)`；`--transition-fast\|base`                                                 | `--dur-press` / `--dur-pulse` 为 BetaV2 新增（按下微缩 / 脉冲环），`--transition-*` 是前两者的组合别名                                                                                                                                                                  |
| 时长（循环与终态，2026-09 动画轮 / 轨迹轮） | `--dur-spin(1200)` / `--dur-caret(1100)` / `--dur-bounce(1000)` / `--dur-breathe(2400)` / `--dur-tint(800)`                                             | 循环动画（加载旋转 / 流式光标 / 三点等待 / 边框呼吸）节奏与「出现」动画不同，单列令牌；`--dur-tint` 是 2026-09-30 轨迹重构新增（工具行**终态底色淡出** `aurora-tint-out` 用），**新名 append-only**                                                                     |
| 层级                                        | `--z-sticky` / `--z-flyout` / `--z-popover` / `--z-toast`                                                                                               | **2026-09 新增**（1 / 20 / 30 / 200）：浮出物的唯一来源。此前是散落在三个组件里的 `z-index: 20/20/30` 魔数，直接后果是输入区浮层互相遮挡（见 §2.3「输入卡浮层的锚点与层级」）。**新代码不许再写 z-index 字面量**（`edge-bar` 内部那处 `z-index: 1` 是窗内分层，保持原样） |

**硬约束**：既有令牌名（`--bg-*`、`--border-*`、`--text-*`、`--status-*`、`--radius-sm|md|lg`、
`--space-1..6`、`--transition-fast|base`、`--font-ui|mono`、`--aurora-gradient`）**只增不删**——
它们散落在各窗口的 scoped 样式里，删名字不会报错，只会静默掉样式。
**品牌不再使用双色渐变（BetaV2 决策）**：`--aurora-gradient` 是纯强调色值；
凡 `linear-gradient` 叠加 `--aurora-green` × `--aurora-blue` 的品牌渐变（含 135° 斜向那类）一律替换为
强调色纯色或极淡强调色填充；功能性渐变（如遮罩渐隐）允许，但必须注释说明用途。
组件只引用语义令牌，不直接引用原始中性阶或另写颜色字面量。分层卡片用 `--fill-1`，悬停用 `--fill-2`，选中用 `--fill-3`；输入框用 1px 紧聚焦环。每屏一个主动作，其余使用次要或弱动作。玻璃材质用于悬浮面板，不铺满页面；静止卡片保持边界清楚、正文不降低透明度。

**组件作用域语义色的唯一例外（2026-11-12）**：文件面板的 8 个类型色相（`--fp-word` /
`--fp-excel` / `--fp-ppt` / `--fp-pdf` / `--fp-image` / `--fp-code` / `--fp-archive` /
`--fp-media`，见 §2.3）是**文件类型辨识**专用，theme.css 里没有对应语义令牌。口径：
在组件根作用域（`.fp`）**集中定义一次**并配一套浅色覆盖，行内只写 `var(--fp-*)`，
底托用 `color-mix(in srgb, var(--fp-*) 14%, transparent)` —— **不许把 hex 散落到各行 /
各子组件**。这类色相不进 `theme.css`（Center Web 用不到，放进去等于让两端共背一份无用导出）。

**原生表单控件的主题跟随（2026-10-11）**：`<select>` 的**弹出列表由平台主题绘制**，`:root` 上的
`color-scheme` 管不到它 —— 暗档下会得到「白底 + 从控件继承来的弱字色」（用户实测「弹出选项框没有反色」）。
因此 `theme.css` 里显式声明 `select option { background-color: var(--bg-raised) }`（选中项
`--selection-fill`），**刻意不声明 `color`**：收起态显示的正是选中项文字，给 `option` 设颜色会把
工具行四枚芯片的静息灰字顶成正文色。新增原生下拉时不要再各写一套底色 —— 桌面与 Center Web 共用这条。

**Aurora Glass 2.0 性能与可读性约束**：

- 玻璃分三层：`glass-shell`（左右栏 / 设置侧栏 / Center 导轨，标准模糊）、`glass-bar`（顶部栏 / 输入带 / 页脚，薄模糊）、`glass-panel`（提示条面板 / 模态 / 浮层，厚模糊）。
- 只有上述固定层允许 `backdrop-filter`；`section-card`、消息气泡、工具卡、列表行等重复元素使用 `glass-surface` 的轻透明背景与内高光，不叠加模糊。
- 输入卡使用 `--glass-input`：它由内容 tint 与轻抬升表面混合，避免输入区再嵌套一层 `glass-bar` 后合成成不协调的白色实底。
- 画布新增低对比度 `--canvas-*` 纹理，只作为玻璃背景采样层，不承担品牌装饰；不得新增离散光斑、渐变球或彩色 bokeh。
- 系统要求减少透明度或提高对比度时，全部玻璃退回不透明材质；`prefers-reduced-motion` 继续沿用全局 1ms 降级。
  **v32 起另有一条应用内开关**：`appearance.glass = false` 时渲染层在文档根挂 `data-glass="off"`，
  `theme.css` 用**与上面这条系统降级同一份令牌口径**（三档 `--glass-filter*: none` + 玻璃面换实色令牌 +
  画布采样层透明）把页面玻璃退成实色，并额外把 `--glass-fallback` / `--edge-bar-tint` 压成实色
  （`--glass-fallback` 被多处 `color-mix` 消费；提示条面板与竖条读专用的 `--edge-bar-tint` ——
  玻璃开时它是半透明 tint，让 DWM Acrylic 的模糊桌面透出来，关闭/系统降级时必须压成不透明，
  否则「窗口透明 + 面板半透明」会裸漏桌面）；
  原生材质那半由主进程 `WindowManager.applyGlass()` 摘掉（`setBackgroundMaterial('none')` + 不透明底色）。
  **已知限制**：原生 Acrylic 是否跟随应用档位由 DWM 决定，系统级限制（`prefers-reduced-transparency`）
  只降级页面令牌、不摘原生材质。

**系统明暗双档（BetaV2 值已更新）**：默认深色保留上表暗档值；`@media (prefers-color-scheme: light)` 覆盖
语义层及 `color-scheme: light`，基座 `#f5f5f7`、抬升面 `#ffffff`、玻璃白 `rgba(255,255,255,.72)`、
主字 `#1d1d1f`、次字 `#6e6e73`、弱字 `#aeaeb2`、描边 `#d1d1d6` / `#c7c7cc`；
强调与状态随档位切到 Apple 亮档系统色（蓝 `#007AFF` / 绿 `#34C759` / 红 `#FF3B30` / 橙 `#FF9500`），
文字态再用可读的加深变体；焦点、危险按钮、选区、玻璃回退及阴影成对覆盖。
Electron `nativeTheme.themeSource` 常态由 `appearance.theme` 决定（v32 起；默认 `system`，
用户显式选了 `light` / `dark` 就锁定该档，主进程在启动与每次配置变更时同步一次）；创建和系统外观 `updated` 后非透明的
主界面/设置/引导窗口底色与 CSS 基座一致（**BetaV2**：深 `#000000`、浅 `#f5f5f7`），提示条始终透明，
所有窗口几何与用户配置不随主题改变。

#### 5.1.1 液态玻璃（桌面端，实验性）

桌面各窗口通过 `applyAppearance` 在文档根同步 `data-liquid-glass="on|off"`，包括挂到 body 的弹窗。令牌定义在
`apps/desktop/src/renderer/shared/liquid-glass.css`，颜色随当前主题解析。窗口毛玻璃开关与此材质相互独立。

| 令牌 | 取值与用途 |
| --- | --- |
| `--liquid-glass-background` / `--liquid-glass-tint` | 透镜边缘保留 18% 浮层底色，四周向内沿圆角渐变，中心叠加 50% 主题底色以保证可读性 |
| `--liquid-glass-border` / `--liquid-glass-shadow` | 细描边、近处接触阴影和远处柔和投影 |
| `--liquid-glass-rim` | 上亮下暗的内缘，加一圈明暗交替的弧面反射 |
| `--liquid-glass-blur` / `--liquid-glass-saturation` / `--liquid-glass-fallback-blur` | 单次模糊 1.5px，边缘折射后饱和度调至 130%。位移图就绪前只模糊 4px |
| `--liquid-glass-secondary` / `--liquid-glass-accent` | 次要文字用 70% 主文字混合浮层底色，强调文字用 70% 强调蓝混合主文字。警示色仍用 `--warning-*` |
| `--liquid-glass-trigger-sheen` / `--liquid-glass-trigger-rim` | 按钮悬停或展开时叠加 155° 白色 13% 渐隐和 34% 顶部内高光，保留原有状态底色 |
| `--liquid-glass-wash` / `--liquid-glass-edge` | 大面积面板与卡片用斜向反光和极淡的主题色，内缘用一明一暗两道细线，不增加边框宽度 |
| `--liquid-glass-control` / `--liquid-glass-bevel` / `--liquid-glass-pressed` | 按钮、分段、开关、徽章用弧面反光与浅投影，按下或输入区域改用内凹阴影 |
| `--liquid-glass-selection` | 列表、菜单与标签的当前项叠加主题色高光，保留原勾选标记、警示色和焦点环 |
| `--liquid-glass-light` / `--liquid-glass-reflection` / `--liquid-glass-shade` | 亮边、反光和暗边的基础色，暗色主题透明通道分别为 20%、8%、19%，浅色为 78%、35%、10% |

**材质分层**。输入卡、五个输入浮层与「回到最新」使用实时折射，流式期间只保留小型「回到最新」透镜。聊天透镜在显示、尺寸或主题变化及消息滚动时，根据下层元素底色估算背景明暗，复用小组件的文字对比度分档。复杂图像采用高对比档，不截图、不逐帧读屏。
设置窗口内的卡片、表单、列表和弹窗使用普通底色，不使用液态玻璃和背景模糊，窗口原生材质单独控制。其他窗口的导航栏、工具栏、对话框、任务和文件卡片、用户气泡、通知使用静态反光。桌面小组件使用透明窗口和对齐到桌面坐标的壁纸折射层。按钮、列表、菜单、
开关和表单控件按悬停、选中、按下和禁用状态反馈。长列表静止时保持平整，每行都不创建滤镜。
保留正文、代码、图表、媒体、第三方页面和系统光标的原始呈现。减少透明度、强制颜色或提高对比度时
取消整套效果。桌面以外的 Center Web 继续使用基础主题。

桌面小组件的壁纸采样同样受此门控（不可见、锁定 / 休眠、减少透明度、高对比 / 强制颜色或关闭液态玻璃时
立即停止采样进程）。壁纸观察器对静态壁纸只在注册表或壁纸文件 `mtime` 变化时重编码缩略图；对动态壁纸
捕获区域限制在可见小组件包围盒内，降采样目标约 80 万像素 / 最长边 1280px，优先单次编码把 JPEG 控制在
192 KiB 内，避免逐像素全量重扫和多档反复编码。

**后续接入**

1. 输入卡浮层复用 `shared/components/ComposerFlyout.vue`。有按钮时传入 `useComposerFlyoutLeft()` 的结果，省略 `left` 时靠左。默认插槽是唯一滚动区，固定提示放入 `#footer`，内边距用 `--popup-padding`（默认 `--space-1`）。
2. 需要透过浮层看到滚动内容时，放一个 `LiquidGlassLens.vue` 与内容平级。透镜沿圆角矩形法线做单次折射，在最外侧快速弯折，向内平滑过渡到无位移的中心。弧面宽度随圆角和短边变化，最大 20px。位移图按半分辨率生成，最长边 512 像素，每个窗口缓存最近 8 种尺寸。指针移动时，四边高光跟随指针投影，近侧更亮，远侧变弱，每帧最多更新一次。静止时不循环刷新，减少动态效果时只显示静态反光。容器隔离层叠、底色透明，内容和交互元素不参与滤镜。密集控件在共享样式里复用相应的静态材质规则。
3. 流式输出时隐藏透镜并使用 `--bg-overlay`。关闭开关、系统要求减少透明度、对比度偏好非默认或强制颜色时沿用普通面板。验收覆盖深浅主题、长列表滚动、键盘定位、开关切换和流式暂停。

### 5.2 动效规范

- 工具类（`theme.css` 全局）：`.interactive`（悬停上浮 **1px** + `--shadow-2`，按下 `scale(.98)`）、
  `.anim-rise`（`translateY(6px)` 淡入）、`.anim-pop`（`scale(.96)` 弹入）；
  **BetaV2 新增**：`.press`（按下微缩 `scale(.97)`，`--dur-press` 120ms 回弹，按钮类用）、
  `.hover-fill`（侧栏类列表项 hover：150ms 背景过渡 + `--fill-2` 填充，可覆盖 `:hover` 自定底色）、
  `.anim-slide-left` / `.anim-slide-right`（横向滑入 12px，方向性内容切换），
  以及 keyframes `pulse-ring`（录音麦克风的扩散环，配套 `.pulse-ring` 类按 `--dur-pulse` 无限循环）。
- Vue `<Transition>` 预设：`.sheet-*`（右侧滑入，提示条面板 / 抽屉）、`.rise-*`（气泡与列表项）、
  `.fade-*`（内容切换；**轨迹容器与思考块的展开 / 收起也走它**，见下面硬约定）、
  `.collapse-*`（`max-height` 展开，**终点取实测高度** `--collapse-h`，
  见 §2.3 与下面的硬约定；工具行展开体 / 设置页折叠区块）、
  **`.page-*`（BetaV2 新增：设置页 / Center 页面横向切换，fade + `translateX(10px)` + `scale(.998)`，
  250ms `--ease-smooth`，
  新页从右进、旧页往左退）**。
- **硬约定**：快 / 标准 / 慢动作分别为 150 / 250 / 350ms；颜色和透明度走 standard、大面积位移走 smooth、进场展开走 spring。所有过渡/动画必须走 `--transition-*` 或 `--dur-*` + `--ease-*`，不写死时长；
  `prefers-reduced-motion: reduce` 下把三个时长压到 1ms 并让位移动画立刻落位（theme.css 里已全局兜底）。
- **硬约定（2026-09 性能轮新增两条，都是踩过坑的）**：
  1. **展开 / 收起优先用实测高度动画**：`.collapse-*` 的终点走 `var(--collapse-h, 70vh)`，
     由 `useCollapseTransition` 的 `enter` / `before-leave` 钩子写入实测内容高度
     —— **进入方向不能挂 `@before-enter`**（那时元素还没插入文档、`scrollHeight` 为 0），
     且**量之前要临时摘掉内联 `max-height`**（否则被钳制的 flex 列容器会把可收缩子项压扁、量偏小）；
     两条都见 §2.3「展开 / 收起的高度动画」。
     **禁止**用与内容无关的固定 `max-height`（如写死 `70vh`）当**新增**折叠区的终点：内容比终点小得多时，
     `min(内容高, max-height)` 会把全部可见位移挤进时间轴的一小段，看起来就是「先卡住、再猛跳」。
     **两种情形不要用高度动画**（终点只量一次，早于内容长高；过渡期的 `overflow: hidden` 会把
     后长出来的内容裁掉、末尾补跳）：① 内容在该 250ms 内会持续生长（流式思考块与**整条轨迹容器**
     —— 它们的自动展开正好命中）；② 过渡根自己带 `max-height` / 本身就是滚动容器。这两类一律
     `name="fade"`（见 §2.3）。
     现状：**工具行展开体**（`.tool-body`）走实测高度 —— 它是**唯一**还挂着钩子的对话区折叠体，
     且被 `chat-tool-card-open` 探针的内联 `--collapse-h` 断言钉住（**不要**把它改成 `fade`）；
     **轨迹容器、思考块、子代理页「任务指令」折叠**走 `fade`；
     **设置页仍有十几处 `.collapse` 只回落 `70vh`**（未接钩子，行为与改前一致），
     属于逐个接线的存量，别把「优先用」读成「已全部用上」；
  2. **输入区浮层必须锚在 `.composer-box` 上并走 `--z-flyout`**，不许自己写 z-index 魔数、
     更不许锚到工具行**内部**的元素上 —— 锚点错位会让浮层盖住触发它的那排控件
     （`.ctx-card` 把整条工具行连同发送键盖死过一次，属实测事故）。
- **2026-09 动画轮新增**（对话区与子代理页面为主）：
  - **循环类时长令牌**：`--dur-spin`（1200ms，加载指示器）、`--dur-caret`（1100ms，流式光标）、
    `--dur-bounce`（1000ms，三点等待）——循环动画与「出现」动画的节奏要求不同，因此单列令牌，
    取代此前散落在组件里的 `1s` / `1.1s` / `1.4s` 写死值。
  - **新 keyframes / 工具类**：`aurora-caret`（流式光标）、`aurora-typing-bounce`（三点等待）、
    `aurora-shimmer`（运行中扫光，配 `.shimmer` 或组件内 `::before` / `::after`）、
    `aurora-confirm`（完成确认的一次性弹跳，配 `.confirm`）、`aurora-track`（子代理进度条滑动块）、
    `aurora-think-line`（步骤逐条浮现）、`aurora-spin` + `.spin`（无限旋转，**放全局**——
    scoped 样式里的 `@keyframes` 会被 Vue 改名，跨组件复用必须走全局）；
    **2026-09-30 轨迹轮新增**：`aurora-tint-out`（工具行终态**底色淡出**，
    配 `AgentToolRow` 的 `.settled`，时长 `--dur-tint` 800ms，只动 `background`；
    错误行用组件级 `--trace-tint: var(--status-error)` 换色）。
  - **`.tool-*` 过渡**：工具行进场上浮淡入（`TransitionGroup`），第 2/3/4 行按 40/80/120ms 错开。
  - **轨迹轮的"一处扫光"口径**：运行态全轨迹**只保留一处** `aurora-shimmer`
    （工具行的行首亮带；折叠态的轨迹摘要行是下缘那条 1px 亮带）——
    卡片打底扫光与 `aurora-edge-breathe` 边框呼吸已从对话区删除，
    **但 keyframes 保留**（子代理页 / 自动化页仍在用），别顺手删。
- 系统实时切换主题时只更新语义色与非透明原生底色，不改变窗体几何、配置或转场路径；`prefers-reduced-motion: reduce` 在明暗两档均将动画/过渡压到 1ms，状态灯停止呼吸。
- **2026-10-04 工作台入场动效**：新增 `.anim-window` / `.anim-shell-left` / `.anim-shell-right` /
  `.anim-pane` 四个一次性类，分别用于整窗、左右工作台和主内容入场；只动 `opacity + transform`
  （≤8px / ≤0.5% 缩放），250ms `--ease-smooth` 收束，不做常驻 `will-change`、不做无限循环、
  不逐条动画长列表。`prefers-reduced-motion` 仍由文末全局兜底压成瞬时落位。
- **页面切换留白护栏**：`.page-*` 的透明度下限为 0.94–0.96，不从 0 开始；设置页
  **不再用 `mode="out-in"`**，新页直接挂载并只走一次性 `.anim-pane` 入场，避免透明原生窗口
  漏掉 `transitionend` 时 Aurora Center 等新页不挂载。`settings-overflow` 巡检同时记录每页
  `.page` 的可见高度 / 透明度与正文长度，空白页一律 FAIL。
- 页面骨架统一用 `.page` / `.page-title` / `.page-sub`；页面需要不同内边距时在自己的 scoped 样式里覆盖
  （scoped 选择器优先级更高，覆盖安全）。

### 5.3 截图核对工具（AURORA_CAPTURE）

- **双主题截图（step-06）**：只在**同时**指定 `AURORA_CAPTURE_THEME=dark|light` 与 `AURORA_CAPTURE=<目录>` 的
  开发截图运行里，`bootstrap()` 会在**创建任何窗口之前**把 `nativeTheme.themeSource` 设为该档；
  **该环境变量档位高于 `appearance.theme`（v32 起）**——截图运行期间设置里的档位不参与，
  否则两档基线会被用户配置顶掉；普通启动（含只设 `AURORA_CAPTURE`、不指定档位）一律由
  `appearance.theme` 决定（默认 `system`，即跟随 Windows 外观）。
  每窗各有一张主题场景：`theme-edge-bar.png` / `theme-chat.png` / `theme-settings.png` / `theme-onboarding.png`
  （引导那张排在五段序列**之前**：只等第 0 段就位、不点页脚按钮，因此阶段推进与原有五条断言不受影响；
  交互窗那张排在最前，仍在 `chat-collapse.png` 之前）。主题探针 `themeProbeScript` 断言四件事：
  ① `matchMedia('(prefers-color-scheme: light|dark)')` 命中目标档；② 文档根的计算值 `color-scheme` 等于目标档；
  ③ `--bg-base` 等于该档基座（**BetaV2**：深 `#000000` / 浅 `#f5f5f7`）：提示条，
  以及 Windows 主界面 / 设置窗 / 记忆库原生 Acrylic 档的 `body` 背景 alpha 0，
  其它窗口背景不透明、与基座同色；
  ④ 正文与基座的对比度 ≥ 4.5:1，且明暗极性正确
  （浅色不许白字、深色不许黑字）。**原生窗口底色渲染层读不到**，由同一条 `checks` 记录里的 `native` 字段断言
  （原生玻璃窗由 `nativeGlassCheck` 读 `usesNativeGlass()`，实色窗由 `themeNativeCheck`
  读 `BrowserWindow.getBackgroundColor()`），`pass` 取渲染层与主进程结果相与 ——
  原有交互探针各自独立执行、不被替换。两份 `report.json` 均要求每条 `ok:true`、存在的 `result.pass:true`，
  且**配了探针的条目必须有 `result`**（`checked === true` 时 `result` 不得为空，见下面「产物」一段），
  并逐张比对文字、卡片、按钮和引导完成页。
- `AURORA_CAPTURE=<目录> pnpm dev`：把四个窗口、提示条两态、设置页各页、每窗一张双主题场景
  与各条 DOM 探针场景截成一批 PNG 后退出。
  **张数与具体构成以 `report.json` 的实际条目为准，文档里不写死**——BetaV2 又是**净增**，
  后续还会继续加，**不要按固定张数做校验**（这里列出的名字只是当前已知条目，不是清单全集）。
  场景按 `main/capture.ts` 的 `defaultCapturePlan` **实际顺序**执行，当前为五组：
  1. **提示条**：`edge-bar.png`（纯截图）→ `theme-edge-bar.png`（双主题，整窗透明）→
     `edge-bar-expanded.png`（act 派发真实鼠标 hover，面板三按钮命中测试）→
     `edge-bar-animation.png`（记录 20px 轻滑淡入的进行中与终态）→
     `edge-bar-touch.png`（派发触摸按下，断言面板展开、主界面不打开且不会自动收起）。
  2. **主界面（chat，BetaV2 三栏）**——顺序有约束（见下面「全局顺序」一条）：
     `theme-chat.png`（双主题）→ `chat-sidebar.png`（左栏结构 + **出厂门控现场**）→
     `chat-hit-targets.png`（命中区与可访问性盘点，不改状态）→
     `chat-right-panel-toggle.png` → `chat-right-panel-work.png` → `chat-project-card.png`
     （右栏模式感知两条 + 项目卡一条，均自恢复、不动会话）→ `chat-snapshot-card.png`
     （v14 文件备份卡：prepare 种真实快照并 flush 落索引 + reload，act 点一次「回滚」停在待确认态）→
     `chat-task-sidebar.png`（右栏任务标签页：夹具在跑计划前种下 `paused` 的
     `<userData>/jobs/main.json`（**必须早于任务区首读**），场景 reload 后点开「任务」标签，
     再点一条已归档终端任务看详情）→
     `chat-right-tabs.png`（2026-10-03 右栏功能 tab：act 在「文件」tab 输入一个必然越界的
     绝对路径点预览，等错误文案出现后截图 —— 越界判定在 stat **之前**，离线可跑、不碰用户目录；
     check 再依次切默认 tab 断言互斥、终端 xterm 跨 tab 往返存活、宽度变量生效；
     2026-10-03 二次修订后「目标标签被折叠」时经「＋N」菜单进入）→
     `chat-ctx-tabs.png`（2026-10-03 二次修订 右栏多标签：act 用「＋」菜单开第二个浏览器标签、
     展开「＋N」菜单截图、从菜单激活一个被折叠的标签、关掉一个标签、再开第二个终端标签，
     收尾恢复初始五标签；check 断言折叠计数与 `＋N` 按钮、滑动窗口把激活标签带回可见区、
     菜单矩形与三键无交集、两个终端是**不同** PTY，并把右栏拖到最小 280px 断言
     **「＋N」「＋」完整落在标签条可视区内且「＋」能被 elementFromPoint 命中、点得开菜单**
     ——用户实测「右栏缩到最小后加号按钮不可用」的回归护栏；另把左栏拖到 200px 断言
     左栏自己的「＋」入口（加项目 / 新建会话）同样可点）→
     `chat-subagent-page.png`（点左栏「子代理」固定项进页面，check 收尾切回对话流）→
     `chat-subagent-panel.png`（v46：点对话里的子代理标识 → 右栏单例查看器，check 收尾关标签）→
     `chat-automation.png` / `chat-automation-normal.png` / `automation-editor.png` /
     `automation-history.png`（自动化页 + 独立窗口，v19；见下面「自动化页与详情窗口」一条）→
     `chat-transfers.png`（文件传输账本，2026-12；见下面「文件传输页」一条）→
     `chat-thinking-block.png`（reload 水合 seed 思考块后点开）→ `chat-quick-session.png`（展开侧栏快速对话面板）→
     `chat-thinking-level.png` → `chat-model-picker.png` → `chat-tts.png`（reload，朗读按钮）→
     `chat-drag.png` → `chat-collapse.png`（点击写在 check 里，见下）→ `chat.png`（自动滚底）→
     `chat-follow-burst.png`（高密度持续跟进）→ `chat-follow-wheel-up.png`（底部上滚，2026-10-01）。
     2026-09-26 新增四条（**顺序以 `report.json` 为准**；三条 `chat-stream*` / `chat-trace-fold`
     排在本组最后）：
     `chat-composer-flyouts.png`（两个浮层 + 几何断言）、`chat-tool-card-open.png`（点开工具行展开体）、
     `chat-archive.png`（左栏归档分组）、`chat-stream-burst.png`（高密度流式，见下面各条说明）。
     2026-09-30 轨迹重构新增一条：`chat-trace.png`（点开 `AgentTrace` 的一行摘要，
     断言折叠态"无盒子"与展开态"竖脊 + 节点"的几何，见下面「执行轨迹」一条）。
     2026-10-01 新增两条：`chat-trace-fold.png`（**有工具调用、没有思考增量**的一轮流式结束后，
     轨迹必须自己收成一行摘要；见下面「执行轨迹自动折叠」一条）与
     `chat-trace-wheel.png`（**CDP 真实滚轮**：展开轨迹后连发小幅上滚，视口必须单调上移；
     见下面「真实滚轮跟随」一条 —— JS 合成事件测不到原生滚轮管线，这条与
     `chat-follow-wheel-up` 必须并存）。
     2026-11-07 新增一条：`chat-parallel-sessions.png`（双会话并行 + 后台状态点 / 药丸；
     见下面「多会话并行」一条）。
      v45 新增三条：`chat-plan-mode.png`（进入计划模式：输入区芯片 + placeholder）、
      `chat-plan-card.png`（桩模型经 `submit_plan` 返回夹具计划：计划卡 + 待批准徽章 +
      开始执行 / 继续完善 / 退出计划 / 在侧边栏查看）、`chat-plan-panel.png`（先提交两份计划夹具，
      左栏「计划」入口 → 右栏计划标签：**把右栏拖到最小 280px** 后截图，断言多计划 chips、
      默认选中最新计划、chips 双向切换、单阅读区无重复标题、面板占满窗格、面板 / 预览头无横向溢出、
      选中 chip 在可视区内、正文是唯一纵向滚动区；旧垂直列表锚点必须不存在）。
      **v0.8.1 起 `chat-plan-mode` 的 act 还量一次进入计划模式那条通知**（`chat.project-notice`：
      存在 / 落在 `.main` 内 / 与左栏 `.nav` 矩形不相交 / 背景 alpha ≥ 0.9），写入
      `window.__auroraPlanNoticeProbe` 交给 check —— 这条钉住「提示不再压在左栏文字上」。
      同时 `chat-composer-slash` 增加 `chat.slash-plan === 1` 断言。
     历史现场由 `runCapture` 在跑计划前经 `seedChatTtsHistory` 种进 `sessions/main.json`：
     一条助手消息，内容含裸 URL 与行内代码（核对链接样式），并带 `reasoning` 字段
     （**探针标记 `capture-reasoning-probe`**，思考块探针靠它确认「展开后看到的就是 seed 的思考全文」）；
     必须赶在窗口第一次 `chat:history` 之前落盘。
  3. **引导**：`theme-onboarding.png`（双主题，只等第 0 段就位、不点页脚按钮）→
     `onboarding-welcome / llm / modes / guide / done.png` 五段（口径见下面「引导页」一条）。
  4. **设置（2026-11 四组 16 页）**：`theme-settings.png`（先落「通用」页）→ `SETTINGS_PAGE_IDS`
     的 15 页深链循环（每页一张 `settings-<page>.png`，含五张 `settings-agent-tools.png` /
     `settings-agent-browser.png` / `settings-agent-subagents.png` / `settings-agent-skills.png` /
     `settings-agent-mcp.png`；各页按下面「设置页门控」挂对应探针；Computer Use 不入循环，
     由 `settings-computer-use.png` 单列场景拍；modes 页 act 先展开默认收起的「课程表与课前提醒」分组）→
     **v0.8.1 新增 `settings-subagent-create.png`**：在子代理页点「新建子代理」打开弹窗，
     断言弹窗在、四个字段 / Aurora 起草入口 / 提交按钮齐全，check 内点「取消」收尾
     （见下面「子代理创建弹窗」一条）→
     **v47 新增 `settings-llm-add.png` / `settings-mcp-add.png`**：分别打开 AI 模型页
     「+ 添加 Provider」与 MCP 页「添加服务器」的模态弹窗，断言字段齐全后点「取消」收尾
     （不提交，避免遮罩污染后续设置页截图）→
     `settings-legacy-tts-alias.png` / `settings-legacy-agent-alias.png`（旧深链 `?page=tts` 与
     `?page=agent` 经 `LEGACY_PAGE_ALIASES` 分别落到「语音」页 / 「电脑操控」页；`skills` / `mcp`
     走同一张映射表）→ `settings-drag.png` →
     `settings-llm-models.png` → `settings-llm-default.png`（v37 默认模型下拉）→
     `settings-llm-params.png` → `settings-llm-structure.png` →
     `settings-tts-card.png`（深链用旧 id `tts`，顺带覆盖旧链接兼容；**v47 起拍的是
     「添加 TTS 模型」弹窗**：断言八个字段与三档接口类型都在，点取消收尾）→
     `settings-stt-card.png`（v24 新增；深链用新页 id `voice`；**v47 起拍 STT 添加弹窗**，
     断言五个字段且「接口协议」切到阿里云原生时 baseURL 提示词被改写，点取消收尾）→
     `settings-classroom-patch.png` → `settings-modes-work-gating.png` →
     `settings-appearance-glass-off.png`（v32：act 关掉 `appearance.glass`，`mainAct` 断言**原生材质真的摘掉**
     —— 必须在 check 的还原动作之前读，放到 `nativeCheck` 只会读到"已还原"的假结果；
     2026-10-11 起 `mainAct` 同时断言 chat 与 **edge-bar** 两窗的材质都摘掉；
     check 断言文档根 `data-glass="off"` 与 `--glass-filter: none` / `--glass-content` 换成基座色，
     收尾还原成开，后续场景与两档主题图仍看到默认档）。
     「思考等级 / 结构 / 模型列表」三条的配置改写与恢复口径见下面各条探针说明。
     **v47 Center 页探针**：`settings-center.png` 断言固定地址以只读文本出现、**没有** Center
     账号 / 密码输入与「密码登录」按钮、**没有** `center.officialModels*` 锚点，且**不点击登录**
     （会真的打开浏览器）；页面循环本身仍按 `SETTINGS_PAGE_IDS` 出图。
  5. **提示条收尾**：`edge-bar-collapsed-final.png`（收起，不留展开态）→
     `edge-bar-after-click.png`（先 `hide('chat')` 复位再点竖条，回归「点击呼出交互窗」）。
     `AURORA_CAPTURE_WINDOWS=edge-bar,settings` 只截指定窗口（逗号分隔）；
    再细一级用 `AURORA_CAPTURE_ONLY='session-groups'`（按 PNG 文件名**子串**匹配，逗号分隔），
     特殊值 `failed` = 只重跑上次 `report.json` 里未通过的场景（`ok:false` 或探针 `pass:false`）——
     修完一轮只重验红掉的那几张，不必全量重跑；上次全绿时它是**空清单**，一张不跑且退出码为 0
     （"没有要重验的"不等于"没匹配上"，后者退出码是 1）。
     手动观察流光时可加 `AURORA_GLOW_PREVIEW_MS=5000`：预览窗口先保持 5 秒再截图，
     用于确认入场完成后仍持续流动，不改变生产窗口寿命。
      `awareness-glow.png` 的探针（v33 起）**只量矩形不量存在**：四条 `[data-edge]` 边带各自
      贴住自己的屏幕边、沿边那一轴覆盖 ≥95% 视口、垂直方向厚度远小于视口，并在 650ms 前后
      读到真实的 `background-position` / 透明度变化；主进程侧另外断言流光窗口的**原生矩形
      等于显示器 bounds 全矩形**（四边宿主的前提，渲染层读不到）。
  - **截图时机的等待策略**（2026-10-01）：每个场景在 `act` 结束后等**两帧 rAF**（保证 DOM 变更
    已经画出来），再补一个 settle —— 缺省 260ms，按场景里最长的 CSS transition（220ms 级）留余量。
    `executeJavaScript(act, true)` 本身是 await 的，所以 act 内部的异步（写配置、reload、IPC 往返）
    在它返回时都已结束，不需要再用固定长等待去"兜"。**只有动到窗口本身的场景**才覆盖
    `CaptureTarget.settleMs`：提示条展开走主进程原生 shape + IPC，属**跨进程**异步，rAF 等不到它
    （`edge-bar-expanded` 因此保持 700ms）。
    ⚠️ 别把 rAF 当成万能的：把等待一刀切短之后，`edge-bar-expanded.png` 从 79KB 掉到 7.6KB ——
    画面还停在竖条、DOM 却已是展开态，而**探针照样 PASS**（它只读 DOM，不看画面）。
    这类回归只有压缩 PNG 的字节数或人眼看图才发现得了。
    仅开发态生效；与 `AURORA_SMOKE` 同时设置时**截图优先**（自测不会执行）。
    进程退出码：0 = 全部成功，1 = 一张图都没写出，2 = **存在失败项**——
    截图/探针抛错（`ok:false`）、探针 `pass === false`，或 `checked` 为真却拿不到 `result`
    （配了探针但脚本静默返回 `undefined`，见下面「产物」一段）。
- **userData 会自动隔离（必须，不是可选）**：**多条**探针会**临时改写真实配置**——
  至少包括：门控场景（切到 Work 模式、翻 `classification.autoMove`）、
  `chat-right-panel-work`（经 `mode.set` 切 `modes.current` 到 work，check 收尾切回 classroom）、
  `chat-thinking-level`（改 `reasoningEffort`，check 结尾写回原值）、
  `chat-model-picker`（切 `model`，check 结尾写回原值）、
  `settings-llm-params`（造一个 provider 用于断言）、
  `settings-llm-default`（切默认模型并临时补一个候选模型，check 结尾写回默认与候选列表）。
  它们中的大多数会在结束时把改动还原（如 `chat-thinking-level` / `chat-model-picker` 写回原值、
  `settings-llm-models` 删回新增行），但这属于**各场景自己的自律、不是框架保证**：
  场景中途失败就会把脏配置留给后面的场景。所以 `AURORA_CAPTURE` 存在时应用一律把 userData
  指向临时目录并在退出时删除 —— 与 `AURORA_SMOKE` 走同一条隔离路径（`index.ts` 的 `isolatedRun`）。
  也就是说截图跑在**全新默认配置**上，不会碰用户自己的 `%APPDATA%/Aurora`。
  （`SETTINGS_LLM_STRUCTURE_*` 与 `CHAT_AUTO_SCROLL_SCRIPT` 等**只读**探针不在此列。）
- **`settings-llm-models` 基本不改配置**：它的 `+ 手动添加` 只改**本地 draft**（加一行空行，点「应用」才落盘），
  唯一会写盘的情况是隔离环境里**一个 provider 都没有**时先造一个（否则列表区根本不在 DOM 里）；
  check 结尾把刚加的那一行删掉恢复行数。上面的隔离仍然必须——其余几条探针确实会改配置。
- 引导页是欢迎 → AI 模型 → 选择模式 → 模式设置 → 完成五段（§2.6 的简写不省略实际中间阶段）。捕获依次输出 `onboarding-welcome.png`、`onboarding-llm.png`、`onboarding-modes.png`、`onboarding-guide.png`、`onboarding-done.png`，每张图的探针核对当前步骤标识、标题和页脚主动作在窗口可视范围内。自动化在隔离 userData 中通过现有按钮前进；模型页仅填入测试用本地凭据后保存，不伪造离线连接测试成功；模式设置页选择“稍后设置”进入完成页。五段不改变正式引导的数据或分支行为。
- 产物：`<目录>/<窗口或场景>.png` 与 `report.json`（每张图的渲染层探针结果）。
  `report.json` 的字段：`dir` / `requestedTheme`（本次请求的档位，未指定为 `system`）/ `theme`（实际生效档位）
  / `files` / `checks`；每条 `check` 带 `name` / `file` / `result?` / `checked` / `ok` / `error?`。
  `checked` 区分「纯截图场景（没配探针）」与「配了探针」：**配了探针却拿不到返回值会判失败**
  （退出码 2），避免脚本提前 `return` 让断言静默失效 —— 只看 `result.pass === false` 会漏掉这一类。
- 三类动作（`main/capture.ts` 的 `CaptureTarget`）：`prepare`（主进程侧准备）、
  `act`（在渲染层派发真实 `mouseenter` / `click`）、`check`（截图后取一份可判定结果）。
  面板是渲染层 hover 驱动的，**只从主进程改窗口尺寸会拍到空面板**，所以提示条展开态走 `act`。
- 探针返回 `pass: boolean` 时按 `PASS` / `FAIL` 写日志（前缀与 `AURORA_SMOKE_RESULT` 一致）：
  - 提示条面板（`EDGE_BAR_PANEL_SCRIPT`，2026-10-11 起）：`elementFromPoint` 命中测试 3 个按钮
    + 是否落在窗口宽度内 + **面板铺满整个客户区**（`coversWindow`）+ **tint 真的半透明**
    （`translucentTint`，退回不透明就把原生材质盖死了）；材质本身由主进程
    `nativeGlassCheck('edge-bar')` 单独断言（渲染层看不到 DWM）；
  - 点击竖条后的窗口状态（`chat` 可见、`primary === 'chat'`）；
  - **交互窗收起即隐藏**（`CHAT_COLLAPSE_CHECK`，产物 `chat-collapse.png`）：
    在交互窗里真实点击标题栏 caption「关闭」按钮（按 `data-caption-btn="close"` 定位），等 600ms 后
    `await window.aurora.window.getState()`（4s 超时兜底），要求 `visible['chat'] !== true && primary === null`
    （收起 = 直接隐藏窗口，不再拉起小窗；整个 state 一并回报便于排查）。
    ⚠️ 点击写在 **check** 里、该场景**不设 `act`**：`act` 在截图之前执行，窗口若先被 `hide()`，
    紧接着的 `capturePage()` 在 Windows 上**永不返回**（实测整轮截图卡死、`report.json` 写不出来）。
    所以 `chat-collapse.png` 拍到的是**点之前的交互窗**（含那颗「收起」按钮），
    「收起后窗口消失」由本探针的 `pass` 负责；
  - **对话自动滚底 + 回到最新胶囊**（`CHAT_AUTO_SCROLL_SCRIPT`，交互窗一条）：向 `.messages`
    追加一个 1600px、`flex-shrink: 0` 的探针节点（等价于「内容变高」），断言 `.thread` 的
    `scrollHeight - scrollTop - clientHeight ≤ 4`；同时要求「内容确实比窗口高」（`maxScroll ≥ 200`）——
    否则探针没撑开内容时 `distance === 0` 会假 PASS（空 div 会被 flex 压扁，必须禁掉收缩）。
    **2026-10-10：插入后的等待由固定 `wait(150)` 改成有界轮询**（每 50ms 一轮、最多 1000ms，
    等 `followed <= 4` 这个真实结果），`pass` 判据一字未改（仍以**最终**读数判 `followed <= 4`），
    payload 增 `awaitedMs` / `attempts` / `timedOut`。依据：吸底靠观察者 + 一帧对齐落位，
    机器一忙就晚于 150ms（历史失败态 `followed` 恰好等于填充高度 = 一次都没跟上，而下一轮又是 1）；
    有界是硬要求 —— 1000ms 到期就如实把最终读数与 `timedOut` 写进 payload 并 FAIL，
    且本探针不派发任何输入事件，等待期间没有东西会替它把视口拨到底，所以真坏掉时等多久都不会自愈。
    ⚠️ **窗口被隐藏时不要用裸 `requestAnimationFrame` 等两帧**：Chromium 在隐藏页面上不派发 rAF，
    那个 promise 永不 settle，症状是**整轮 capture 挂死且 `report.json` 一张不写**
    （2026-10-10 实测挂死 20 分钟）。三条滚动类探针统一步骤：`Promise.race(帧, 120ms)`
    + `document.hidden === true` 时直接走定时器。
    ⚠️ **吸底在"窗口隐藏→恢复可见"之后需要一次巡检重启**：`useStickToBottom` 的
    `onVisibility` 端口恢复可见时只回调一次 `refresh()`（只在 `following` 为真时排一帧对齐，
    不重排心跳巡检），而隐藏期间 rAF 被暂停、定时器被节流 —— 于是"MutationObserver 回调会停"
    那条已知失效路径失去兜底，表现为窗口期内容变高却完全不跟随、调用方 `stick()` 才恢复。
    现在恢复可见 / 重新获得焦点时会额外 `restartGuard()`（重排巡检 + `core.onMutated()`）。
    2026-09-30 起这条钉**语义**（"跟丢"修复轮）的三个阶段：
    ① 追加内容 → 必须自动到底；
    ② 位置在离底处 + 派发**真实 `WheelEvent`** → 跟随暂停、「↓ 回到最新」胶囊出现且**落在容器可视区内**
    （`position: sticky` 在"内容按溢出渲染"的交互窗里是否真吸得住，只有真实 DOM 能回答）；
    ③ 滚回底部再派发一次真实滚轮 → 跟随恢复、胶囊消失（滞回的两端都被覆盖）。
    ⚠️ **已知覆盖缺口**（如实记下，别当成实现承诺）：**「只有程序改 `scrollTop`、不派发任何输入事件时
    跟随不被关掉」这条没有断言** —— 2026-09-30 实测该场景下 `following` 确实被关掉了，但
    `onUserIntent` 从未被调用（排查中连捕获阶段都确认 wheel 事件到达了 `.thread`），说明还有一条
    未知的关闭路径；查清前写成断言只会得到一条长期 FAIL 的探针。
    2026-10-01 复核：本轮查清的是**另一条**路径（①′ 的输入/读数时间差 + `rebind()` 漏挂原生监听），
    上面这条旧读数仍未复现，缺口照旧保留。
    探针放在 `check`（截图**之后**执行），不污染 PNG，执行完移除节点、归位滚动；注：探针节点是
    **合成内容**，只验证滚动机制本身，不需要配置模型；
  - **底部上滚**（`CHAT_FOLLOW_WHEEL_UP_SCRIPT`，产物 `chat-follow-wheel-up.png`，2026-10-01）：
    上一条的两阶段都是"先把 `scrollTop` 拨到 0 **再**发滚轮"，因此天然能判出「用户接管」；
    而真实用户是**从底部**开始滚的 —— 输入事件到达主线程时合成器还没把视口挪上去，那一刻读数
    仍在底部。本探针如实复刻这两拍（贴底 → 派发真实 `WheelEvent` → 把 `scrollTop` 挪上去 +
    派发 `scroll`），判据是**这一滚必须留在用户滚到的位置**（没被随后那帧对齐拽回底部）
    且「↓ 回到最新」胶囊出现；收尾摘掉探针节点并点应用自己的胶囊恢复跟随。
    它钉住的就是用户报的「答完翻不动历史」；`pass` 另带 `maxScroll ≥ 200` 守卫（内容没撑高时
    "没被拽回"没有意义）。
  - **高密度自动跟随**（`CHAT_FOLLOW_BURST_SCRIPT`，产物 `chat-follow-burst.png`，2026-09-30）：
    与上一条的分工是「语义」对「持续跟进」—— 按 6 帧每帧长高约 120px 持续追加内容
    （真实流式中 markdown 块 / 工具行密集插入的形态），**每帧**都要求「帧末已经到底」
    （`maxDistance ≤ 4`），且**不必等任何 `transitionend`**：旧实现只在过渡结束时补一次，
    高度增长期间一直落后。返回值带 `samples`（每帧的距底读数）与 `grown` 供人工核对
    "是不是真的撑高了内容"。同样排在 `chat-collapse` 之前（窗口一被 hide，DOM 操作就没了）；
  - **输入区浮层不遮挡**（`CHAT_FLYOUTS_ACT` / `CHAT_FLYOUTS_CHECK`，产物 `chat-composer-flyouts.png`，
    2026-09-26）：act 里**依次**打开斜杠浮层（输入 `/`）与权限下拉（点权限钮），
    check 再在**四个时刻**（斜杠开 / 权限开（act 快照）/ 权限开（实时复测）/ 上下文详解开（check 里现开））
    各取一次可见集合与矩形，做的是**几何断言**而不是只数个数 ——
    ①**任一时刻最多一个浮层可见**（五个浮层的矩形都取自真实 `getBoundingClientRect`，
    可见判据是宽高都 > 0）、
    ②可见浮层与 `.composer-bar` 的矩形**不相交**（浮层只许盖在输入卡上方，不许压工具行）、
    ③在**发送键中心**做 `elementFromPoint`，命中的必须是发送键自己或其后代。
    第 ③ 条直接钉住本轮的事故：`.ctx-card` 锚在工具行下方时把整条工具行盖住，那时命中的是浮层。
    断言前必须等过渡结束（`--dur-fast` 150ms，照本文件既有的轮询范式），否则会拍到中间态假 FAIL。
  - **工具行展开**（`CHAT_TOOL_CARD_OPEN_ACT` / `CHAT_TOOL_CARD_OPEN_CHECK`，
    产物 `chat-tool-card-open.png`，2026-09-26）：点 seed 的 `task` / `todo_write` 行首展开，
    断言展开体可见、`--collapse-h` 与该元素的 `scrollHeight` 相差 ≤ 2px（**机制的**回归断言：
    有人改回写死 `70vh` 或改错钩子，这条立刻 FAIL），
    并断言**点击后 60ms 的那一帧高度严格小于稳定高度** —— 终值在「正常过渡」与
    「退化成瞬跳」两种实现下相同，只有中间样本能把后者钉住。
    返回值里另有 `diagnostic`（中途 / 稳定两次布局快照）与 `detachedMeasureProbe`
    （游离元素 `scrollHeight` 恒为 0 的旁证），只作信息、不参与 `pass`，
    用于复现「f77a842 之前 enter 侧少写 66px」那个坑。
  - **执行轨迹**（`CHAT_TRACE_ACT` / `CHAT_TRACE_CHECK`，产物 `chat-trace.png`，2026-09-30）：
    act **只点 DOM、不写配置** —— 找 `.message.r-assistant .trace`，记录折叠态（无 `.open` 类、
    无 `.trace-body`）与摘要文字，点 `.trace-head` 展开，450ms 后把几何挂 `window.__auroraTraceProbe`。
    check 断言：① 折叠 → 展开的边沿真实发生（`openBefore === false && bodyBefore === false`，
    点完 `.open` 且 `.trace-body` 可见高度 > 0）；② 折叠态确实是"**一行软胶囊**"——
    `.trace-head` 的背景色**不是**透明（软胶囊有底色；改回无底色灰字行在这里 FAIL）、
    上下描边宽度为 0（别拿颜色判：无边框时 `border-top-color` 解析成 `currentColor`），
    且展开体折叠高度为 0（grid `0fr`：`.trace-body` 的 `clientHeight === 0`）；
    ③ 展开态确实是"**竖脊 + 节点**"—— `.trace-body::before` 是宽 ≥ 1px、高 > 0 的竖脊
    （伪元素只能走 `getComputedStyle(el, '::before')` 量），行的左内边距 ≥ 8px；
    ④ 工具行结构没退化——每行恰好一枚 `.tool-head .tool-icon`，
    `.tool-body` 不存在或带可解析的 `--collapse-h`；
    ⑤ 轨迹内顺序为「思考 → 工具行」（`thinkingBeforeRow > 0`）。
    这条同时保证「折叠态仍能读到 `.thinking-head` 文案」这条前提没被改掉；
    场景顺序按 `report.json` 的实际条目排在 `chat-tool-card-open` 之后、`chat-collapse` 之前。
  - **执行轨迹自动折叠**（`CHAT_TRACE_FOLD_CHECK`，产物 `chat-trace-fold.png`，2026-10-01）：
    与上一条的分工是「状态机」对「几何」—— 上一条自己会**先把轨迹收起来**再量（去测折叠态的形状），
    本条**完全不碰 DOM 状态**，只读「流式结束后应用自己留下的那个状态」，因此能抓到状态机的错。
    现场由桩服务的 `SKILL_ONLY_MARKER` 分流造出：第 1 轮只要一次 `use_skill`、第 2 轮**只回正文**
    （一条 `reasoning_content` 都不发）—— 即**有工具调用、没有思考增量**的那一轮。
    `pass` 的三段：① 现场成立（有工具卡、**没有** `.thinking`）；② 轨迹是折叠态（无 `.open` 类 +
    展开体不可见 = grid `0fr` 下 `.trace-body` 的 `clientHeight === 0`）；③ 摘要行有文字。
    前两段缺一不可 —— 只有它们合起来才能区分"收到位了"与"压根没有可收的东西"。
    ⚠️ **为什么必须单列**：原先的收尾逻辑只收「这一轮被打开过的」消息，而消息只有思考增量到达
    时才会被打开；桩服务默认分流每轮都发 `reasoning_content`，于是这个分支在既有 34 条探针里
    **一次都没被覆盖**（2026-10-01 实测：全绿的报告下用户仍看到"工作过程不折叠"）。
  - **真实滚轮跟随**（`CHAT_TRACE_WHEEL_ACT` / `CHAT_TRACE_WHEEL_CHECK`，产物 `chat-trace-wheel.png`，
    2026-10-01）：既有 `chat-follow-wheel-up` 用 JS `dispatchEvent` 合成 wheel —— 它驱动得了
    **意图链路**（监听器照收、判定照跑），却**绕过了原生滚轮管线**：合成事件不触发合成器滚动，
    「贴底时程序把用户刚滚出去的视口吸回去」这一类失效在它面前必然 PASS（意图与对齐帧的竞速、
    吸底补齐的时机，全都发生在合成器与主线程之间，合成事件根本不进那条路）。
    本条经 `webContents.debugger` 发 CDP `Input.dispatchMouseEvent`（type `mouseWheel`）
    —— 这是**真实输入**，走完整的合成器管线：act 先点开一条折叠轨迹（复现 `restick()` 结算帧
    在途的现场），随后连发数次**小幅**上滚（单步 `deltaY` 对应位移 < 24px 阈值，贴近触控板），
    逐次记录 `scrollTop`；check 断言视口**单调上移**且最终离底超过阈值（接管态成立）。
    这条是「意图窗口内对齐帧静默 + 补齐方向收窄」（§5.2 ①‴）的端到端防线，
    与 `stickToBottomCore.test.ts` 的两条竞速单测分工：单测钉时序语义，本条钉真实管线。
  - **左栏归档分组**（`CHAT_ARCHIVE_ACT` / `CHAT_ARCHIVE_CHECK`，产物 `chat-archive.png`，
    2026-09-26）：act 点 `chat.archive-toggle` 展开分组；check 断言 seed 的已归档会话
    （`sessions/chat-seed-archived.json`）只在 `chat.archive-list` 里、分组标题计数与实际行数一致，
    然后**点主列表「当前会话」那一行**上的 `[data-action="chat.archive-session"]`（走真实 UI，
    不是直接调 IPC）并断言它离开 `chat.session-list`、进入 `chat.archive-list`，
    同时断言主区头部的**已归档提示条**（`chat.archived-banner`，含 `chat.unarchive-current` 按钮）
    出现；再点该行的 `[data-action="chat.unarchive-session"]` 撤销，断言计数/归属还原、
    **提示条消失**，收尾收起分组、清掉浮层与输入残留（后续场景看到的左栏与跑之前一致）。
    **为什么必须归档当前会话那一行**：提示条只在这时才显示，取主列表第一行的话它永远测不到。
    **归属判定的身份键 = `data-session-id`**（2026-10-10 改）：此前取整行文本（`.nav-item` 的
    `textContent`），而那一行含相对时间 `.item-time`；跨分钟时同一行的文本从「刚刚」变成
    「N 分钟前」，**计数已经正确迁移、两边文本查找却都失配**（实测 payload
    `afterArchive:{mainRows:2,archiveRows:2,inArchive:false,inMain:false}`，`movedTitle:"新会话刚刚"`）。
    现在归档前后都用 `[data-session-id="<id>"]` 定位那一行，`movedTitle` 只作为**排障信息**
    回传（值取 `.item-title` 的稳定标题文本），不参与判定；**计数 ±1 那条硬断言保持不变**。
    反查探针若报"归属不符"，先看 `problems` 里是哪一条，再看 `movedTitle` / `movedNavText`
    判断是不是文本漂移而不是挪错了行。
  - **高密度流式（本轮性能修复的回归防线）**（`CHAT_STREAM_BURST_ACT` / `CHAT_STREAM_BURST_CHECK`，
    产物 `chat-stream-burst.png`，2026-09-26）：桩服务按提示词里的 `burst-probe` 标记
    各发 150 条 `reasoning_content` / `content` 分片（间隔 5ms，贴近推理模型 100+ token/s 的密度），
    **外加两轮各 2 万字的前文堆量**（代价与「整份 transcript」成正比，不堆量时连修复前都只测出空闲水平）；
    act 在**流式进行中**截图（思考块此时应在增长），check 断言收尾后正文与思考块的**首尾标记都在**
    （证明三层合并没有丢内容），并把长任务、**20ms 心跳漂移**与 **rAF 帧间隔**三组数
    与阈值比对 —— 真正的判据是后两组（longtask 对「每片几毫秒的持续饱和」没有分辨力，
    详见 06 §16.3 的实测表与「证什么、不证什么」一段）。阈值按修复后实测值 × 约 3 倍标定，
    实测为 0 的项给绝对下限；**改桩密度或 transcript 规模必须重新标定**。
    **2026-10-10 判据换成「离群容忍 + 灾难闸门」双闸门**（`maxFrameGapMs` / `maxHeartbeatMs`
    的绝对最大值判据会让单个 GC 型停顿持续收税：11 轮里 5 轮越 110，而第二大帧距只有 33–75）：
    - 离群容忍：`secondMaxFrameGapMs <= 110`、`secondMaxUnhiddenHeartbeatMs <= 160`
      （去掉最大一个之后的第二大值仍须在稳态线内 —— 整体劣化时一大批值同时抬高，第二大同样越界）；
    - 灾难闸门：`maxFrameGapMs <= 200`、`maxUnhiddenHeartbeatMs <= 260`
      （单点烂到这个量级以上照样 FAIL；两者分别是"今天的正常尾巴 54.2 / 182.1"的 3.7× / 1.43×，
      同时是修复前量纲 661.4 的 39% —— 判别力主要交给它们与两个累计量）。
      ⚠️ **心跳侧必须与帧侧同口径**：旧的主判据 `maxUnhiddenHeartbeatMs <= 160` 已删除 ——
      留着它会让闸门永远不可达（`secondMax <= max` 恒成立），"离群容忍"在心跳侧等于没做
      （2026-10-10 独立审查发现的死条件；当时的 198.5 / 234.1 / 182.1 三轮单点尖峰都是被它判红的）。
    - 累计量 `heartbeatOverrunMs`（3600）与 `droppedFrames`（140）**一分没动** ——
      抓"渲染跟不上输出"那种回归主要靠它们（修复前 4749.4 / 238 两条今天就会红）。
    payload 同步新增 `secondMaxFrameGapMs` / `secondMaxUnhiddenHeartbeatMs` / `gapsOverFrameLimit` /
    `frameGapsTop5` / `overLimitHeartbeats` 与 `limits.guards`，便于判"单点 vs 整体"。
    为什么必须有这一条：原有 `chat-stream.png` 的桩只发 2 条分片，密度低到
    「每条增量都重解析整份对话」也来得及 —— 这类 BUG 在它面前**必然 PASS**（见 06 §16.3）。
  - **多会话并行**（`chatParallelAct` / `chatParallelCheck`，产物 `chat-parallel-sessions.png`，
    2026-11-07）：会话 A 发一条约 2s 的离线桩长流 → 新建会话 B 再发一条 → 立刻切回 A
    （此时 A 仍在流式、B 在后台跑）。check 断言：A 的正文含**首片标记**（切走期间的前半段
    没丢，这是本次修的核心症状）、左栏 B 行 `chat.session-state` 为 `running`、头部
    `chat.background-sessions` 显示「进行中」；两条流收尾后 B 行变 `unread`、药丸变
    「有新结果」；打开 B 后状态点与药丸消失；A / B 正文各自只含自己的 token（事件没有串会话）。
    收尾切到 quick 并删除两个临时会话，不给后续场景留多余行。
    桩分流用**内容寻址**的 `PARALLEL_SESSION_MARKER`（与 `burst-probe` 同理，不参与
    `chatRequests().length === 1` 的计数寻址 —— 并行场景会多发对话请求，计数分派会被顶掉）。
    **act 的两个时序坑**：reload 后「消息区为空」会假成立（历史还没水合），发送会落进旧会话
    → 必须等标题变成「新会话」；「点了发送按钮」不等于发出去了（v-model 未更新时 `send()`
    直接 return）→ 以用户气泡真的出现为发送成功判据。
  - **主界面左栏结构 + 门控现场**（`CHAT_SIDEBAR_SCRIPT`，产物 `chat-sidebar.png`，BetaV2）：
    断言三栏重构后左栏的固定锚点全在 —— `chat.quick-item`（固定顶置「快速对话」）、
    `chat.session-list`（**有会话行**：隔离 userData 由 `seedChatTtsHistory` 种了 main 会话）、
    `data-action="chat.new-session"`；右栏开关 `chat.right-panel-toggle` 在、右栏 `.context` 默认展开
    （1120px 宽三栏并存）且 classroom「今日课程」与通用「系统状态」两卡都渲染（ContextPanel 无
    data-field 锚点，按卡头文案定位）。**含麦克风门控反向断言**：`stt` 未配置时
    `[data-field="chat.mic"]` 必须**不存在**（数到即坏 —— 钉「未配置连按钮都不渲染，不是 disabled」口径）。
    另外断言 2026-09 新增的两条：`chat.subagent-item` 恰好 1 个、角标元素 `chat.subagent-count`
    恰好 1 个（seed 两条 `task` 工具卡各带子代理快照，2026-10-18 起为一 write 一 read，角标值应为 2），以及
    **每张工具卡头恰好一枚语义图标**（`.tool-card .tool-head .tool-icon` 数 == `.tool-card` 数）。
    **模式一致性哨兵（2026-10-10 新增，探针由同步改 async）**：本探针额外读
    `window.aurora.mode.list()` 得到主进程当前模式，并与面板卡片推出的模式比对，断言
    ① `panelMatchesMain === true`、② `window.__auroraSidebarProbe.forcedToggle === false`
    （本来就不该需要自愈）。为什么需要它：`chat-sidebar` 曾以"面板停在 work"失败过一次，
    真根因是**渲染层启动期永久丢 `mode:changed`** —— `bootstrap.ts` 旧接线先 `load()` 再
    `bind()`，落在两者之间的广播没有任何补偿，而 `mode.set` 在"主进程已是目标值"时是 no-op
    → 面板自己永远回不来。产品侧已改成 **先订阅、再加载**（各 store 的 `loadGate` 保证"晚到的
    加载应答不许盖掉更晚的广播"）；探针侧**只记录事实、不做任何自愈**（不一致即判 FAIL），并回传 `mainMode` / `panelMode` 便于定位。
    ⚠️ **刻意不自愈**（2026-10-10 独立审查）：`mode.set('work') → ('classroom')` 是真实产品状态变化（会走 `requestGuideIfNeeded`、可能建窗 / 抬引导），`location.reload()` 又会掐掉这段 check 脚本 —— 两者都比「如实 FAIL」更糟。

    `chat-sidebar.png` 的 act（`CHAT_SIDEBAR_ENSURE_CLASSROOM_ACT`）**有界轮询**等到
    「今日课程」真的渲染出来再截图（最多 3s），不做固定毫秒猜测。
    本场景**只读**（act 的 `mode.set('classroom')` 在主进程已是 classroom 时是 no-op），必须排在一切改配置 / 改会话的场景之前，保证读到出厂门控现场；
  - **主界面命中区与可访问性盘点**（`CHAT_HIT_TARGETS_CHECK`，产物 `chat-hit-targets.png`，2026-09-29）：
    量左栏 / 标题栏 / 输入区 / 消息区里**所有可见可交互控件**的矩形，断言
    ① 无一低于 WCAG 2.2 SC 2.5.8 的 **24×24** 下限（`belowAbsolute` 必须为空）、
    ② 高频动作（新建会话 / 左栏固定项 / 右栏开关 / 设置 / 发送 / 麦克风 / caption）
    无一低于 **32×32**（`belowPrimary` 必须为空）、
    ③ 消息区 `aria-live="polite"` + `aria-atomic="false"`，且非流式时 `aria-busy="false"`。
    全量尺寸与两类违例都写进报告（`sizes` / `belowAbsolute` / `belowPrimary`）——
    "到底哪个钮太小"直接看数，不用猜。**只量渲染出来的目标**（按钮 / 下拉），不量里面的图标；
    `opacity: 0` 但占位保持可命中的控件（会话行归档钮）同样要达标。
  - **设置页安全区巡检**（`SETTINGS_OVERFLOW_ACT` / `SETTINGS_OVERFLOW_CHECK`，
    产物 `settings-overflow.png`，2026-09-29）：act 依次点开左侧**全部 16 个导航项**
    （本机 / 智能 / Agent / 系统四组），逐页量 `main.content` 内
    **每个元素**的矩形，只查**横向**溢出（纵向滚动是正常行为、不算），
    探出内容区左右边界超过 1px 的节点记账；check 断言**页数 ≥ 15**（防"导航没点全还判 PASS"）
    且违规页数为 0。**巡检点的是侧栏全部 16 个 `nav` 条目**（不等于 `SETTINGS_PAGE_IDS` 的
    15 项 —— Computer Use 由单列场景拍，但侧栏有这一项）；
    2026-11 定向实跑：16 页 `bad=[]`、`blank=[]`。这条把「安全区」从自动化页扩到了最可能出现"长标签 + 窄控件"的设置页。
    同一轮把这条护栏补齐到另外两个窗口：**引导窗**（`onboardingCheckScript`，五段共用，
    每段都查 `.pane` 内横向溢出，结果进 `overflow` 字段）与**提示条面板**
    （`EDGE_BAR_PANEL_SCRIPT`，查面板内元素是否探出 328px 窗口边界，进 `overflow` 字段）。
    至此「安全区」的运行时证据覆盖：自动化页（卡片 / 磁贴）、设置页 16 页、引导窗 5 段、
    提示条展开面板、输入区三个下拉 —— 都是几何判据，不是"看着没问题"。
  - **子代理页面**（`CHAT_SUBAGENT_OPEN_ACT` / `CHAT_SUBAGENT_OPEN_CHECK`，
    产物 `chat-subagent-page.png`，2026-09；2026-10-18 扩到两条运行）：「子代理」固定项点击后主区切到页面，断言
    `chat.subagent-page` 在、`chat.subagent-run` 恰好 **2** 张（来自 seed 的两条 `task` 工具卡快照：
    一条 `write`、一条 `read`）、轨迹步骤 ≥ 3、进度条 1 条、报告文本非空、
    权限徽章分别含「可读写」与「只读」、导航项为激活态；随后点
    `chat.subagent-conversation-toggle` 展开**第一条运行**的独立对话视图，断言
    容器在、`.conv-turn` ≥ 3（任务 + 两轮正文）、`.conv-tool` ≥ 2（工具调用行）、
    「最终报告」标签恰好 1 个、且**容器内没有 `textarea` / `input` / `contenteditable`**
    （只读 —— 用户无法干预的口径判据）；check 收尾点「回到对话」并断言页面已消失
    —— 后续场景（composer / 自动滚底）依赖对话流在前台。
    这条同时验证「子代理快照随工具卡持久化 → 页面读回」这条链路（`06 §19`）；
    seed 的第二条只读运行也钉住多运行列表与双权限徽章（`06 §19.5`）；
  - **子代理侧栏查看器**（`CHAT_SUBAGENT_PANEL_ACT` / `CHAT_SUBAGENT_PANEL_CHECK`，
    产物 `chat-subagent-panel.png`，v46）：act 先展开折叠的轨迹让行首徽章进 DOM，
    再点「Coder」那枚 `data-action="chat.subagent-open-panel"` → 断言右栏出现 `subagent`
    单例标签与 `chat.subagent-panel`、标题取 `agentName`（`Coder`）、模型行含 provider/model、
    `.conv-turn` ≥ 3 / `.conv-tool` ≥ 2、`.conv` 内无输入控件（只读）；随后点「Searcher」
    那一枚断言**标签数仍是 1**（按唯一 `data-tab-id` 计，`data-tab-kind` 在折叠菜单里会重复）
    且标题切到 `Searcher`；check 收尾关掉该标签并断言面板消失（后续场景按初始五标签集断言）。
    这条把「点标识 → 侧栏看对话」与「单例只换焦点」两条口径都变成了可执行判据；
  - **自动化页与详情窗口**（`CHAT_AUTOMATION_*`，产物 `chat-automation.png` /
    `chat-automation-normal.png` / `automation-editor.png` / `automation-history.png`，
    v19，docs/13 §11）：
    现场由 `seedAutomationFixture` 种下 —— 1 份 Normal 定义（`am-capture1`「早读提醒」，
    `daily 07:30`）+ 2 条历史（normal / agent 各一条，agent 那条指向种子会话 `auto-capture1`）
    - 该会话文件（任务与回复各一条，均带探针标记 `capture-automation-run`）。
      ⚠️ **与其它夹具不同：种完必须 reload 一次自动化引擎**（`AutomationEngine.reload()`）——
      引擎在 `bootstrap()` 里就已启动、`AutomationStore` 首读即缓存空表（in-flight 的 `ensureLoaded`），
      不重读就是「夹具写了、界面照样是空的」（首跑实测 0 条），机制同 `seedJobFixture` 那条注释；
      主界面两张 + `automation` 窗口两张；独立窗口内由 `act` 调
      `automation:openWindow`，验证编辑器 / 历史不再受主区层级影响。
      ① 点左栏 `chat.auto-item` 进页面 → 断言 `automation.page` / 双 tab /「历史」/「新建自动化」/
      「返回对话」锚点都在、左栏项为 **`.active`**；
      ② 点 `automation.tab-normal` → 断言 `automation.builtin` 在、`automation.builtin-toggle`
      **恰好 2**（两条内置）、自建项 `automation.item-am-capture1` 恰好 1、`automation.toggle`
      恰好 1（切到 Normal tab 后 Agent 定义不在列表里 —— 顺带钉住「按 tab 过滤」）；
      另断言**次数徽章**（v0.2.8，docs/13 §3.1）：`automation.runs` **恰好 2 枚**、
      文本含 `3/10` 与 `5/5`、**`.exhausted` 恰好 1 枚**（seed 的第二份定义已用尽 ——
      用尽转警示色是 DOM 事实，不靠截图猜）；
      ③ `automation` 窗口内打开 editor 请求，断言**条件磁贴**
      （`automation.trigger-kind` 容器下 `[data-kind]`）**≥ 7**
      （catalog 七类）且**每枚磁贴都有图标**、磁贴内元素不探出磁贴矩形（安全区几何护栏）、
      至少 1 行操作组件（`[data-field^="automation.action-"]`）且每行胶囊都有图标、
      编辑器内**原生 `<select>` 数为 0**、名称输入框与数字字段都在、
      **`automation.max-runs`（调用次数上限）输入可用**（v0.2.8：写入 `42` 后读回同一值
      = 双向绑定真的接上了，不只是"元素在 DOM 里"），
      再派发一次 `pointerenter` 断言悬浮提示真的出现（`body > .app-tip` 文案非空、不探出视口）
      且 `pointerleave` 后自行收回，然后 Esc 并断言编辑器**已隐藏**；
      ④ `automation` 窗口内打开 history 请求，断言**日期分组标题**（`.day-head`）与
      **摘要行**（`.run-meta`）都在，点开一条 Agent 记录（`.run-item.clickable`）断言
      `[data-field="automation.replay"]` 内 `.message` **≥ 2** 且 `.tool-card` **≥ 1**
      （回放走的是主界面同款消息流、且是**真实会话**而不是占位文本）；
      随后切 Normal tab，断言记录**同样可点**、展开后 `.step-item` **恰好 2**
      且失败原因文案在场（2026-10-16 口径：Normal 不再「无详情层」，见 §2.2.1 与 docs/13 §11）；
      主界面自动化页仍保留，后续 `chat-classisland-status` 等场景可直接切回对话流。
      这一组同时钉住四条产品语义：**按 tab 分别过滤**、**两种模式都是三层详略**
      （一行事实 / 一行摘要 / 就地展开明细）、回放复用对话渲染器、
      自动化页与子代理页一样是**主区替换内容**（不属任何会话）；
  - **文件传输页**（`CHAT_TRANSFERS_OPEN_ACT` / `CHAT_TRANSFERS_OPEN_CHECK`，
    产物 `chat-transfers.png`，2026-12，docs/12 §5）：现场由 `seedTransferFixture`
    预写一份 version 1 账本，含「周报.pdf」Center 接收与「课堂资料包.zip」发送到 Center
    两条记录（并创建真实小文件供打开 / 定位动作使用）。act 点左栏
    `chat.transfers-item` 进入页面；check 断言 `chat.transfers-page` / 列表 / 详情卡在、
    文件行恰好 2、方向筛选恰好 3、当前选中行恰好 1、上传与接收文件名同时可见、
    左栏入口为 `.active`，且页面内元素横向溢出为 0；check 收尾点击返回并断言对话流恢复，后续场景不受影响。该场景不点击「打开 / 定位」，
    避免验收流程真的拉起系统应用；记录读回与损坏恢复由 `transfer-history.test.ts` 覆盖。
  - **右栏开关**（`CHAT_RIGHT_PANEL_TOGGLE_ACT` / `CHAT_RIGHT_PANEL_TOGGLE_CHECK`，
    产物 `chat-right-panel-toggle.png`，BetaV2）：act 内点两次 `chat.right-panel-toggle`
    走「展开 → 收起 → 展开」，三态记录暂存渲染层；check 断言三态全部成立、且截图时刻右栏
    **仍是展开的**（收起态只允许活在两次点击之间的瞬时，截图本身就是三栏默认布局的证据）；
    另在**收起态**量一次顶部横带（2026-10-03 补）：窗口三键仍贴窗口右缘贴顶，
    标题栏的「清空」按钮已让位、两者矩形不相交（`collapsedCaptionPinned` / `collapsedOverlap`）；
  - **右栏模式感知**（`CHAT_RIGHT_PANEL_WORK_ACT` / `CHAT_RIGHT_PANEL_WORK_CHECK`，
    产物 `chat-right-panel-work.png`，BetaV2）：经 `window.aurora.mode.set('work')` 切模式后，
    右栏必须**整体**换成「工作目录」卡、classroom 的「今日课程」卡消失
    （「非当前模式的功能一律不渲染」）；check 收尾切回 classroom 并等课堂卡恢复，
    后续场景的 classroom 现场不受影响；
  - **右栏「当前项目」卡**（`chatProjectAct` / `chatProjectCardCheck`，
    产物 `chat-project-card.png`，v13）：`prepare` 先在 `<userData>/capture-project` 建出**真实**项目根
    （不建的话卡片会渲染成「项目目录不可用」警示态，那条断言就会把警示态当健康态通过 = 假 PASS），
    act 走 `settings:update` 把 `projects.current` 指过去（`SettingsStore` 启动即缓存配置，
    写文件对运行中的进程无效），check 断言卡**恰好一张** + 文本含项目名与根目录片段 +
    `context.project-unavailable` 计数为 0；收尾还原成 `{ current: '', list: [] }` 并把
    `restored`（卡片消失）并入 `pass`，后续场景读到的仍是「无项目」；
  - **右栏「任务」标签页**（`seedJobFixture` / `CHAT_TASK_SIDEBAR_ACT` + `CHAT_TASK_SIDEBAR_CHECK`，
    产物 `chat-task-sidebar.png`）：
    `runCapture` 在跑计划**之前**直接写文件种一份 `paused` 的 `<userData>/jobs/main.json`（不走进程内的
    `JobStore.create` —— 要造的正是"上次启动留下的那条 paused job"，它必须先于进程内的 job 存储存在）；
    场景的 `prepare` 只 `reload('chat')` 让主界面重新水合；act 点开 `chat.ctx-tab-tasks`，
    再点一条已归档终端任务（不点「继续」，那会真的发起续跑）。check 断言：
    任务标签处于激活态、`chat.tasks` 属于 `aside.context` 且不属左栏；
    `chat.tasks-active` 在 `chat.tasks-archived` 之上，暂停项与继续 / 取消按钮存在；
    已归档终端行存在，点击后的 `chat.task-detail` 显示 `pnpm typecheck`、`powershell.exe`
    与「类型检查已通过」；旧 `chat.jobs-entry` / `chat.jobs` / `chat.job-panel` 全部缺席，
    面板不含 `token`（旧账本信息不再进入任务标签页）；
  - **右栏功能 tab**（`CHAT_RIGHT_TABS_ACT` / `CHAT_RIGHT_TABS_CHECK`，产物 `chat-right-tabs.png`，
    2026-10-03）：act 切到「文件」tab、在路径框输入 `C:\Windows\win.ini`（必然在会话边界根之外）
    并点预览，等 `chat.file-preview-error` 出现后**停在该 tab 截图**——越界判定发生在 stat
    **之前**，因此离线可跑、且不写任何用户目录（Agent 空间会话的边界根是真实桌面）；
    act 末尾顺带初始化终端 tab 让 xterm 挂上（2026-10-03 二次修订后目标标签可能被折叠：
    act/check 一律直接点 `chat.ctx-tab-<id>` 锚点 —— 折叠时它在 ＋N 菜单里，但**仍是可点的
    元素**（`.click()` 与可见性无关）；标签条自身的折叠 / 菜单交互由 `chat-ctx-tabs`
    场景用真实 UI 覆盖，两者分工见那条的场景注释）。check 断言：
    五个默认 tab 锚点（含任务）与拖拽把手都在、
    右栏宽度落在 280–720px（`--ctx-w` 变量真的驱动布局）、越界文案含「边界」、
    **旧账本缺席**（切到 files 或 context 都不会出现 `chat.jobs`，上下文只恢复 `.ctx-inner`）、
    终端 `.xterm` 跨 tab 往返仍在且行文本长度不减少（面板常驻：切走只是 `display:none`）、
    浏览器面板出现（webview 不等待网络加载）、文件 tab 的面包屑根段恒在且预览态点
    「返回列表」（`chat.file-exit`）后列表容器回来、**左栏把手在且宽度由 `--nav-w` 内联变量真正驱动**、
    **两侧把手各拖一次真的改宽度**（合成 down → move → up，buttons 恒为 1：左栏拖到 320、
    右栏拖到 420，双击各回缺省 240 / 384 —— 「把手在」推不出「拖得动」；再往左拖 900px
    断言宽度取到 `min(720, 窗口 − 左栏 − 420)`、**主区不被压到 380 以下**且工具条按钮仍在
    可视区内）、**窗口按钮固定右上角**（三键贴窗口右缘、`top ≤ 4`，且与右栏 tab 矩形
    **无交集** —— 用户实测的正是按钮压在 tab 上的现场）、**终端黑底**
    （容器与 `.xterm-viewport` 的底色都是纯黑 —— xterm 的 `.xterm` 元素本身是透明的，
    它把主题背景画进 canvas，因此判据取容器 + viewport）、
    **右栏不横向撑破**（`asideOverflowX` ≤ 0，且四枚文件工具条按钮的矩形都落在 aside 矩形内 ——
    2026-10-03 的撑破 bug 会让它们被推出可视区，而只查 DOM 存在性的探针全绿）。成功路径
    （真实读盘 / 截断 / 二进制 / 目录与缺失文件）由 `apps/desktop/src/main/file-preview.test.ts`
    与 `file-list.test.ts` 用真实临时目录覆盖；
  - **右栏多标签（开 / ＋N 折叠 / 滑动窗口 / 多终端）**（`CHAT_CTX_TABS_ACT` /
    `CHAT_CTX_TABS_CHECK`，产物 `chat-ctx-tabs.png`，2026-10-03 二次修订）：
    act 全程走**真实 UI**（不点隐藏锚点）：① 点 `chat.ctx-new-tab` 开「＋」菜单 → 点「浏览器」
    项（等第二个浏览器面板挂载）；② 点 `chat.ctx-tab-more` 展开「＋N」菜单**停在这里截图**；
    ③ 点菜单里第一条被折叠的标签（记下它的 `data-tab-id`）→ 等它激活；④ 点它的 ✕ 关掉；
    ⑤ 再经「＋」开一个终端标签（等第二个 `.xterm` 挂上）；⑥ 收尾：关掉新增的标签、激活回
    「上下文」（**自带收尾**，不依赖别的场景自律）。check 断言：**折叠计数**（`＋N` 按钮的
    数字 = 标签总数 − 可见数）、**滑动窗口**（从菜单激活的那个标签，矩形落在标签条可视区内
    —— 激活标签永远看得见）、**菜单矩形与三键矩形无交集**（菜单只许向下弹）、
    **两个终端是不同 PTY**（两个 `chat.terminal-host` 的 `data-terminal-id` 互异且非空 ——
    主进程多实例真在工作，只数 DOM 个数是数不出共享同一个 shell 的）、
    **容量随宽度变化**（把右栏拖宽 → 同时可见的标签变多：「固定数量」是按标签条实测宽度算的，
    不是写死的 2；拖完双击复位回 384）、**最窄局面**（右栏拖到最小 280px：标签让位到 74px，
    `＋N` / `＋` 两枚按钮**完整落在标签条可视区内**，且「＋」被 `elementFromPoint` 命中
    并真的点开新建菜单 —— 只量「DOM 里在不在」是查不出「被 overflow 裁掉、点不到」的）、
    **左栏最窄**（左栏拖到 200px：`chat.add-project` / `chat.new-agent-session` 等
    「＋」入口逐个量矩形 + 命中测试，全都要可点），关闭后 `＋N` 数字回落、
    收尾后标签总数回到初始 5；
  - **终端 tab 截图**（`CHAT_TERMINAL_ACT` / `CHAT_TERMINAL_CHECK`，产物 `chat-terminal.png`，
    2026-10-03）：不 reload（复用上一场景初始化好的常驻 shell，截图里自带 PowerShell 提示符），
    check 断言 `.xterm` 在 + 容器与 viewport 底色纯黑；行文本只作诊断字段（单独跑本场景时
    新 shell 可能还没有输出，不该判 FAIL）；
  - **文件 tab ＝ 会话项目文件夹**（`chatFileProjectAct(root)` / `CHAT_FILE_PROJECT_CHECK`，
    产物 `chat-file-project.png`，2026-10-03）：prepare 在项目根种出 `assets/`、`报告.md`
    与 `宽内容.md`（长 URL + 长标识符 + 长代码行 —— 撑破现场的夹具）；
    act 经 `settings:update` 登记项目「截图项目」→ 点左栏那条绑项目的种子会话
    （`sessions/chat-seed-project.json`，`meta.projectId = 'capture'`）→ 切到「文件」tab；
    act 的返回值不进 report，读数挂在 `window.__auroraFileProjectAct` 上由 check 读取
    （act 自己的失败必须能被看见，否则会静默假 PASS）。check 断言：面包屑根段「项目：截图项目」
    （且此时只有一段）、根目录里 `assets` / `报告.md` / `宽内容.md` 都在且**目录排在前**、
    **导航历史**（点目录进下层 → 面包屑多一段 → 点「后退」回根只剩一段 → 点「前进」再进下层
    → 点「上级」回根）、点文件在面板内预览（markdown 正文可见 + 「返回列表」按钮在）、
    点它回列表、**宽内容布局护栏**（预览 `宽内容.md` 时 `aside.scrollWidth` 与
    `.fp` 的 `scrollWidth` 都不超 `clientWidth`，且工具条五枚按钮的矩形全落在 aside 可视矩形内）、
    宽内容预览也能退出回列表；**视觉重做后的行规格**（2026-11-12）：每行 32px 定高、
    每行带类型色图标、搜索框矩形落在 aside 内、「项目：截图项目」整段可读（不被 ellipsis
    截成「项目：截…」）；**收尾**点回原会话行（按 `.nav-row` 的 `data-session-id` 定位 ——
    整行文本含相对时间，跨分钟会失配）+ 撤销项目登记，两条都并入 `restored`；
  - **Office 正文 + 搜索排序 + 信息卡**（`chatFileOfficeAct(root)` / `CHAT_FILE_OFFICE_CHECK`，
    产物 `chat-file-office.png`，2026-11-12）：prepare 在项目根种出 `assets/`、`报告.docx`
    （**动手拼的真 OOXML 包**，`capture-office-fixture.ts`；改扩展名的假文件只会验到降级分支）、
    `表格.csv`、`二进制.bin`；act 在项目 act 之后点开 docx 停在正文（**截图在 check 之前拍**，
    现场不摆好拍的只是目录列表）。check 断言：正文干净（有段落文字、**没有**「文件名：」证据
    header）、`Word 文档` 类型徽章、正文 / 版式两枚切换钮（版式不可用时 title 必须写着原因）、
    「打开」钮可点；返回列表后搜索「表格」只剩一行、清除后条目数复原；按大小排序时目录恒在
    最前且升 / 降序的文件序列互为逆序；点 `.bin` 出信息卡（类型 / 大小 / 修改时间 + 两枚动作钮）
    **并且这一下点击真的触发了系统打开**。`nativeCheck` 核对 `shell.*` 的调用序列
    （`default:二进制.bin` → `reveal:二进制.bin`，docx 一次都不该有）—— prepare 里只换掉链路
    **最后一步**的 `shell.openPath` / `showItemInFolder`，渲染层 → IPC → `assertPreviewPath` →
    lstat → 软链拒绝 → isFile 全部照常跑；不拦的话 `.bin` 会弹出 Windows「选取应用」模态抢焦点；
  - **Office 版式视图**（`chatFileLayoutAct(root)` / `CHAT_FILE_LAYOUT_CHECK`，产物
    `chat-file-layout.png`，2026-11-12）：act 点开 docx → 切「版式」→ **等首页图真的解码出来**
    再截图。check 断言页图是 `data:image/png;base64,` 的 `<img>` 且 `naturalWidth > 0`
    （生产 CSP 的 `object-src 'none'` 会挡掉 embed / object / iframe-blob）、页码文案与页数一致、
    多页时翻页换图（「第 2 / 3 页」且 `src` 变了 —— 这一条当场抓住过 `office-worker` 用
    `--start/--end` 截图、被 CLI 静默忽略导致每页都拍第 1 页的 bug）、切回正文 markdown 回来、
    右栏不横向溢出。夹具 65 段 = 3 页；本机没有 OfficeCLI / Edge 时**显式跳过**：
    报告里留 `skipped: true` + `skipReason`（版式钮 title 里的原因），并断言「不可用时确实给了原因」——
  - **`show_preview` 推送链路的渲染层半边**（`chatFileProjectAct` + `mainAct` /
    `CHAT_PREVIEW_TOOL_CHECK`，产物 `chat-preview-tool.png`，2026-10-03）：act 同上（切到
    绑项目的会话，会话 id 必须与推送的 `sessionId` 一致才被采纳）；`mainAct` 合成一条
    `preview:show`（通道与 payload 形状与工具实际推送一致，由主进程 `webContents.send` 发出）；
    check 断言右栏**自动切到「浏览器」tab**、webview 真的加载了 `file://` 夹具
    （读 `webview.getURL()`，轮询到就绪为止 —— 「面板在但没导航过去」是最可能的失效）、
    地址栏显示原始路径、**导航工具条五枚按钮都在且量得出尺寸**
    （`chat.browser-back` / `-forward` / `-reload` / `-home` / `-new-tab`，宽高 > 8px ——
    2026-10-03 之前是 `‹ › ⟳ ⌂` 字形按钮，用户口径「没有刷新、上一步等按钮」，
    这条把「有真正可见的按钮」钉住）、**切标签不重载**（页面里打标记 → 切走再切回 → 标记仍在
    且 guest `innerWidth` 没塌成 0），以及**标签页自己开标签的两条链路**（用户口径
    「点击超链接后，网站需要单独跳出一个标签页的话可以单开」）：① 点工具条 ＋ → 新开一个
    浏览器标签并激活；② 在页内点 `target="_blank"` 链接 → 同样**新开**标签加载该地址，
    而**当前页原地不动**（夹具的 `getURL()` 仍是 fixture.html —— 「链接把当前页顶掉」正是
    旧口径的失效形态）；两条都收尾关掉新标签。主进程侧的目标校验（http(s) / 越界 / 不存在 /
    `file:` 之外的协议 / 子代理会话 id 剥回父会话）由
    `apps/desktop/src/main/tools/preview-port.test.ts` 覆盖，
    工具层契约由 `packages/agent-core/src/tools/preview.test.ts` 覆盖；
  - **Agent 内置浏览器（v35，docs/06 §27）**（`mainAct` + `CHAT_BROWSER_AGENT_CHECK`，
    产物 `chat-browser-agent.png`）：`mainAct` 通过 index.ts 注册的 runner 走**真实管理器链路**
    （open → snapshot → 输入 → 点击 → 读结果 → 截图，夹具页 `capture-browser-agent.html`），
    check 断言右栏激活的是 Agent 浏览器标签、标题以 `Agent · ` 开头、
    `chat.browser-agent-badge` 可见且文案含 `Agent`、`chat.browser-agent-stop` 矩形 ≥ 20×20、
    webview `getURL()` 落在夹具页；截图与探针完成后**关掉该标签**，避免污染后续场景。
    运行结果（`ok:aurora`、控制台命中、截图字节）由 `mainAct` 回执合并进同一条 check；
    `nativeCheck` 断言清理器已注册并结束会话；
  - **思考过程折叠块**（`CHAT_THINKING_BLOCK_ACT` / `CHAT_THINKING_BLOCK_CHECK`，
    产物 `chat-thinking-block.png`，BetaV2）：前提是 `seedChatTtsHistory` 种下的带 `reasoning`
    （标记 `capture-reasoning-probe`）的助手消息 —— 本场景先 reload 让渲染层重新水合 main 会话，
    历史水合出的思考块**默认收起**（「已深度思考」摘要行）；act 先记录收起态再点开，
    check 断言「曾收起 + 现已展开 + 正文可见且含 seed 标记 + 块位于正文上方」
    （受 `general.chat.showThinking` 门控，块缺失时探针如实报 FAIL 而不是静默通过）；
  - **快速会话**（`CHAT_QUICK_SESSION_ACT` / `CHAT_QUICK_SESSION_CHECK`，
    产物 `chat-quick-session.png`，BetaV2）：点左栏固定项「快速对话」必须切到 `sessionId = 'quick'`，
    激活判据有二 —— `chat.quick-item` 拿到 `.active` 态 + 主区标题 `.head-name` 变固定名「快速对话」
    （act 内轮询等水合往返，check 再读一次兜住时序）。场景停在 quick 会话无需还原：
    后面 `chat-tts` 自带 reload 回 main，其余 chat 场景只依赖 provider 配置；
  - **ClassIsland 课堂状态卡**（`chatClassislandAct` / `CHAT_CLASSISLAND_CHECK`，
    产物 `chat-classisland-status.png`，2026-09）：状态卡只在「模式 = classroom **且**
    课表来源 = classisland」时渲染，出厂配置下整卡不存在。因此主进程侧先按桥接契约写一份
    假产出（`seedClassIslandFixture` → `<userData>/classisland-fixture/schedule.json`，
    含内嵌 `status.version = 3`），act 再把课表来源切到 classisland + 文件模式指向它；
    check 断言卡在、`上课中` 徽章在、`当前 / 下节` 两行分别带上科目与**时段**
    （`数学 08:00–08:45` / `语文 · 09:20–10:05`，v3 新增字段的落点）、空状态替身不在，
    收尾把来源还原成 `manual` 并断言卡片消失。
    **这条依赖 `classisland:status` 的按需重读**：状态快照原本只在感知摘要组装时才刷新，
    刚切过来会拍到一张空卡（本轮实测就是这么发现的），现在该接口在缓存过期（15 秒）时
    自己重读一次（`ClassIslandProvider.refreshIfStale`）。
  - **ClassIsland 联动设置项**（`SETTINGS_CLASSISLAND_SEED_ACT` / `SETTINGS_CLASSISLAND_FIELDS_SCRIPT`，
    产物 `settings-classisland-notify.png`，2026-09）：新增的两项（提前分钟数、提醒通道）门控要求
    `provider = classisland` + 至少一节课程，出厂配置下**不渲染**，因此本场景先经 `settings:update`
    造现场、展开「课表与课前提醒」分组、把提醒通道区滚进视野再拍图；check 断言
    `modes.classroom.preClassLeadMinutes` / `settings.classisland-notify-test` /
    `settings.classisland-notify-state` / `settings.classisland-notify-test-button` 各恰好 1 个，
    收尾把 provider 还原为 `manual`、清空课表并断言提醒通道区已消失（后续场景读到的仍是出厂门控）。
  - 设置页门控（2026-11 四组 16 页 IA：每页一条 `settings-<page>.png`；有门控探针的页见下，
    sessions / plugins / advanced 纯截图，插件另有专场景）：`data-field` / `data-empty` 计数，各页口径 ——
    **general 页**（`SETTINGS_FIELDS_SCRIPT`）：死字段 `general.language` 必须为 0、提示条详情跟随
    `general.edgeBar.enabled` 开关、BetaV2 迁入的全局勿扰时段 `advanced.quietHours.start/.end`
    两字段必须常在（AdvancedPage 不再渲染它们，数到 >0 才是回归）、
    **`general.requireAdmin` 恰好 1 个**（v20 新增断言：常显字段，数到 0 就说明提权开关
    被删掉 / 改名了 —— 与 `general.launchAtLogin` 同款「必须能改回来」）、
    **v13 的项目区组要么给出 `data-empty="projects.list"` 要么至少一行 `projects.name`**
    （只断言「空态或 ≥ 1 行」，不写死条数），且本页 `data-empty` 白名单只有
    `general.edgeBar` 与 `projects.list` 两个 —— 其余空态一律回归；
    **modes 页**（act `SETTINGS_MODES_EXPAND_ACT` 先展开默认收起的「课程表与课前提醒」分组 +
    `SETTINGS_MODES_CLASSROOM_SCRIPT`）：ClassRoom 生效时 classroom 区组在（`watchDir` 恰好一行）、
    work 区组**整块不在**（互斥渲染，BetaV2 起 WorkSection 有真字段，数到 `modes.work.*` 即回归）、
    课前提醒组按课表节次二选一 —— `modes.classroom.preClassOpenFolder` 或
    `data-empty="modes.classroom.preClassReminder"` 必须出现其一、
    自动化总开关 `automations.enabled` **恰好 1 个**（v19 新增断言：它是**常显**字段，
    数到 0 就说明「自动化」区组整块没渲染 —— 与 `agent.tools.enabled` 同款「总开关必须能改回来」）；
    **llm 页**（`SETTINGS_LLM_FIELDS_SCRIPT`）：`general.chat.showThinking`（v8 新字段，思考块唯一门控）
    与 `imagegen.enabled` / `imagegen.active`（v8 新 provider 体系）常在，
    生图 provider 列表与 TTS / STT 同一套二选一（空 → `data-empty="imagegen.providers"`，非空 → 行容器）；
    **voice 页**（`SETTINGS_VOICE_FIELDS_SCRIPT`，原 TtsPage 探针扩展）：TTS 与 STT 两区组各自的
    **常显**开关 / 字段都在（`tts.enabled` / `tts.autoRead` / `tts.maxChars` 与 `stt.enabled` / `stt.active`
    —— 常显字段与列表空态是两件事，别混），列表空态（`data-empty="tts.providers"` / `stt.providers`）
    与非空行容器二选一；
    **Agent 五页**见下条；**旧深链别名**（`SETTINGS_LEGACY_ALIAS_SCRIPT`，产物 `settings-legacy-tts-alias.png`）：
    `?page=tts` 必须经 `LEGACY_PAGE_ALIASES` 落到合并后的「语音」页（`tts.enabled` 与 `stt.enabled` 都在）；
  - **「Agent」五页门控**（2026-11 拆分后各页一条探针）：
    **`agent-tools` 页**（`SETTINGS_AGENT_TOOLS_FIELDS_SCRIPT`，原 `SETTINGS_AGENT_FIELDS_SCRIPT`
    的电脑操控部分）：读 `agent.tools.enabled` 复选框的**实际状态**，
    开着时要求终端 / 文件 / **文件检索** / 打开**四栏**的详情字段都在
    （`terminalFields/filesFields > 0`、`searchFields >= 2`、`openFields > 0`，
    外加终端栏下「免确认命令模式」容器 `allowPatternsFields === 1`）、文件备份四字段
    （或空态 `data-empty="agent.snapshots"`）与 Agent 循环字段都在，且不得出现预期之外的任何
    `data-empty`；另断言**拆页隔离**：`agent.browser.*` / `agent.subagents.*` 在本页计数必须为 0；
    关着时只要求总开关本身仍在 —— 否则用户再也开不回来；
    **`agent-browser` 页**（`SETTINGS_AGENT_BROWSER_FIELDS_SCRIPT`）页标题为「内置浏览器」、
    六个 `agent.browser.*` 锚点全在（总开关关闭时同样常显）、本页不出现 `data-empty`；
    **`agent-subagents` 页**（`SETTINGS_AGENT_SUBAGENTS_FIELDS_SCRIPT`）
    区组在、`agent.subagents.<id>.enabled` 至少 2 行（出厂预设）、字段数 ≥ 行数×5、
    区组矩形真的落在视口里、本页不出现 `data-empty`；
    **子代理创建弹窗（v0.8.1，`SETTINGS_SUBAGENT_CREATE_ACT/CHECK`，产物
    `settings-subagent-create.png`）**：act 点 `agent.subagents.create` → 等
    `agent.subagents.createDialog` 出现；check 断言弹窗可见且完整落在窗口内、
    名称 / 用途说明 / 工具权限 / 指令四字段齐全、Aurora 起草的 brief 与 draft 入口在、
    提交按钮在、无 `data-empty`；收尾点 `agent.subagents.create.cancel` 关闭弹窗并断言对话框消失
    （否则会污染后续设置页截图）。**不在这里触发模型调用**：无模型的失败路径由单测覆盖，
    真实链路在冒烟里打桩验证；
    **`agent-skills` 页**（`SETTINGS_AGENT_SKILLS_FIELDS_SCRIPT`）`skills.userDir` 常显，
    技能清单「空态 `skills.disabled` 或至少一行」二选一，且除 `skills.disabled` 外不出现空态；
    **`agent-mcp` 页**（`SETTINGS_AGENT_MCP_FIELDS_SCRIPT`）必须给出
    「空状态（`data-empty="mcp.servers"`）或服务器行」之一；
    （2026-11 定向实跑五页全 PASS：`agent-browser` 六锚点齐全且无空态；`agent-subagents`
    rows=2 / fields=19 且在视口内；`agent-skills` `skills.userDir=1` / rows=7；`agent-mcp`
    rows=0 + `data-empty="mcp.servers"`；`agent-tools` 的计数见下文探针条目。）
  - **旧深链别名（Agent 拆分）**（`SETTINGS_LEGACY_AGENT_ALIAS_SCRIPT`，产物
    `settings-legacy-agent-alias.png`）：`?page=agent` 必须经 `LEGACY_PAGE_ALIASES` 落到「电脑操控」页
    （`agent.tools.enabled` 在）；`?page=skills` / `?page=mcp` 走同一张映射表；
  - **本轮（工具面扩展 + prompt caching）的探针条目与实测值**（2026-09-26 `AURORA_CAPTURE` 实跑：
    **48 张 PNG / 48 条 `checks`（45 条配了探针、3 条纯截图）/ 0 FAIL / 退出码 0**，
    45 条探针**全部 PASS**。计数口径与上文「不按固定张数校验」同款：这里的数字是**那一次实跑**
    的实测值，不是校验目标 —— 加场景就重跑，别照着它数）：
    - 原 `settings-subagents.png`（`SETTINGS_SUBAGENTS_CHECK`）场景已取消（v46 起临时存在）：
      子代理页由 `SETTINGS_PAGE_IDS` 循环直接拍顶部，区组 / 行数断言并入门控探针；
    - `settings-agent-tools.png`（`SETTINGS_AGENT_TOOLS_FIELDS_SCRIPT`，原 `settings-agent.png`）：
      开总开关时实测（2026-11 定向截图）：`page=电脑操控`、`total=12`、`terminalFields=4`、
      `allowPatternsFields=1`、`filesFields=2`、`searchFields=2`、`openFields=2`、`snapshotFields=4`、
      `snapshotEmpty=false`、`loopFields=1`、`browserFields=0`、`subagentFields=0`，
      只读三断言（`readonlySummary` / `readonlyTools` / `readonlyRestored`）均为 true；
      其余计数以当轮 `report.json` 为准。`pass` 条件要求 `allowPatternsFields === 1` 且 `searchFields >= 2`；
      `terminalFields` 只要求 `> 0`
      ——它不写死数值，免得下一次扩栏时无谓变红。**v13 起这个探针还会临时切到只读档**，
      断言区组摘要原文「只读模式：仅注册只读工具（不含写入与命令）」出现、
      「当前生效工具」块里列出的名字只含只读项（`read_file` / `list_dir` 在，
      `run_command` / `write_file` / `edit_file` / `open_path` / `todo_write` 一个都不在），
      然后还原成出厂默认档（`auto` + 关闭老开关）并断言摘要消失 —— 这一条是"设置页摘要不骗人"的运行时证据
      （摘要与实际注册表是两套代码，只断言主进程注册表时摘要写错也没人发现）。
      终端卡片下「免确认命令模式」列表
      （`agent.tools.terminal.allowPatterns`，06 §11.7）**只数容器**：列表行与输入框都在容器内部、
      不带同前缀的 `data-field`，所以这个数在空列表与非空列表下**恒为 1**；
      列表的空状态用的是普通文案元素（**不是** `data-empty`），否则本页会多出一块 `unexpected` 直接 FAIL。
      总开关关着时仍只要求总开关自己还在；
    - `chat-stream.png` 的**缓存命中片段**（`data-field="chat.context-cache"`，折叠态嵌在
      `chat.context-usage` 里面；06 §21.4）：桩 LLM 在本轮固定回
      `prompt_tokens = 512` + `prompt_tokens_details.cached_tokens = 512`，2026-10-03 起实测文案是
      `512 / 128k  · 平均缓存命中 100%`（`chat.context-usage`；分子分母都是 **totals 累计**，
      桩数据 cached == prompt，无论累计几轮占比恒为 100%）、`累计 528`（`.ctx-total`）。
      探针要求 `chat.context-cache` 的文案同时含「平均缓存命中」「100%」两个子串 ——
      只断言「含缓存命中」时，命中量丢了（只剩标题）或百分比算错都照样能过。
      **分母与分子必须自洽**（桩数据 `cached <= prompt`）：写反会算出大于 100% 的占比，
      展示侧的 `Math.min(100, …)` 虽然夹住了，桩数据也不该自相矛盾。
      未回传 `cachedTokens` 时整段不渲染（不写「平均缓存命中 0%」，那会把「没回传」显示成「一条都没命中」）；
  - **缓存前缀稳定性的端到端断言在 `AURORA_SMOKE` 侧**（`index.ts` 的 `runSmokeTest`，06 §21.1）：
    capture **只**覆盖「命中量落到 DOM」这一半，另两条 —— 连续两轮的系统提示词静态前缀逐字节
    相同、`tools` 数组逐个相同且已排序 —— 读的是**桩服务收到的请求体**，只有 smoke 能拿到，
    capture 侧不重复造（2026-09-26 实跑：`SUMMARY 146/146 passed`，三条新记录全 PASS）。
  - **「模式」页切 Work 门控**（`SETTINGS_SWITCH_TO_WORK_SCRIPT` + `SETTINGS_WORK_GATING_SCRIPT`，
    产物 `settings-modes-work-gating.png`，BetaV2 重写）：点「工作模式」卡「启用」后，
    `modes.work.workspaceDir` 必须**恰好一行**（Work 已实装，不再是「暂无可配置项」空状态卡）、
    classroom 区组字段数为 0、且不得存在任何 `data-empty^="modes."`；
    必须排在 `settings-classroom-patch` **之后**（切走后 classroom 控件就不在 DOM 里了）；
  - **真实写盘回归**（`SETTINGS_CLASSROOM_PATCH_ACT` / `SETTINGS_CLASSROOM_PATCH_CHECK`，
    产物 `settings-classroom-patch.png`）：走完整用户路径（展开「分类行为」分组 → 翻
    `classification.autoMove` 复选框 → `patch()` → IPC → 落盘），前后快照在渲染层暂存由 check 比对 ——
    其它 classroom 字段（含 schedule / subjects）不得因 `settings:update` 的**顶层浅合并**而静默丢失。
  - **思考等级**（`SETTINGS_LLM_EFFORT_CHECK`，产物 `settings-llm-params.png`）：造一个 provider →
    点 `data-action="edit-provider"` 开卡 → 点**当前使用模型那一行**（`.model-row.current`）的
    `data-action="toggle-model-params"` 展开模型参数 → 断言 `[data-field$=".reasoningEffort"]`
    与 `[data-field$=".contextWindow"]` / `[data-field$=".vision"]` 都在**模型行内**、且下拉的
    `select.value` 等于配置里写的 `'high'`（覆盖「写盘 → 回读 → 渲染」整条链路）。
    `temperature` 字段已随 v23 从 Schema 与页面上删除，**不再**断言它存在。
    ⚠️ 这条探针找的是 `document.querySelector('.more')`（设置页里第一颗折叠按钮），而**列表态的行上没有折叠箭头**
    ——所以 act 先按真实用户路径点 `data-action="edit-provider"` 开卡，再点**卡内**那颗 `.more`
    （`高级参数与连接测试`）。行上刻意只有「编辑 / 删除」两个动作（删除另带就地二次确认条），
    就是为了让「展开高级参数」只有一个入口、且仍是一次只开一张卡。
  - **AI 模型页结构**（`SETTINGS_LLM_STRUCTURE_ACT` / `SETTINGS_LLM_STRUCTURE_CHECK`，
    产物 `settings-llm-structure.png`）：act 点开第一行的 `data-action="edit-provider"`
    （找不到就按文案「编辑」兜底，并把行内实际按钮文案回传）；check 按 **provider id 白名单**选行：
    行容器是 `data-field` **恰好等于** `llm.providers.<id>`（`<id>` 取自配置里的 provider 键）的元素，
    要求这样的行数 === 配置里的 provider 数量，且**可见**编辑卡（可见的 `[data-field$=".baseUrl"]`）恰好 1 张
    ——卡内字段多一层（`llm.providers.<id>.baseUrl`）、模型列表容器也多一层（`<id>.modelList`），
    因此不会被误算成行（这是白名单比对，**不是**「`data-field` 后半段不含更深的点」这种猜测）；
    `providers` 为空时改为要求存在 `[data-empty="llm.providers"]`。act 全程**不写配置**。
  - **对话窗思考等级**（`CHAT_THINKING_LEVEL_ACT` / `CHAT_THINKING_LEVEL_CHECK`，
    产物 `chat-thinking-level.png`，交互窗一条）：act 先把
    `[data-field="chat.reasoningEffort"]` 下拉切到 `high` 并派发 `change`，等 600ms 让
    `settings:update` + `settings:changed` 往返完成；check 再取
    `llm.providers[llm.active].modelParams[provider.model].reasoningEffort`，
    与 DOM 里该下拉的 `select.value` 比对，
    并断言 option 数量为 4。`pass` = 配置值 === `'high'` **且** DOM 值 === `'high'` **且** option 数 === 4
    ——它同时钉住「读写的是同一个字段」与「探针不改坏用户配置」：act 前先记下原值，
    check 结尾把原值写回，恢复结果一并放进返回值。
  - **模型页「模型列表」区**（`SETTINGS_LLM_MODELS_ACT` / `SETTINGS_LLM_MODELS_CHECK`，
    产物 `settings-llm-models.png`，设置页 `?page=llm`）：act 点开第一行的「编辑」
    （`data-action="edit-provider"`，找不到就按文案「编辑」兜底）；check 断言
    「模型设置区」存在（`[data-field$=".modelList"]`）且**行数 ≥ 1**（行容器是
    `data-field="llm.providers.<id>.modelList.<index>"` 且类名 `model-row`；**按 `.model-row`
    计数** —— 行内的参数子字段锚点也以 `.modelList.` 开头，用 `[data-field*=".modelList."]`
    数会虚高）→ 点一次 `data-action="add-model"` 后**行数 +1** → 结束时**把刚加的那一项删掉**，
    让后面的场景仍看到干净配置。
    `pass` = 列表区存在 && 行数 ≥ 1 && 添加后行数增加 && 恢复后行数还原。
    ⚠️ 这条 act **只改本地 draft**（`+ 手动添加` 加一行空行，点「应用」才落盘），
    唯一写盘的情况是**一个 provider 都没有**时先造一个（否则列表区不在 DOM 里，无从点开）；
    恢复（删掉刚加的那一行）在 check 里做。之所以仍排在 `settings-llm-params` **之前**，
    是为了少一次配置往返，也避免它把参数场景造出的 provider 状态搅乱。
  - **模型页「默认模型」下拉**（`SETTINGS_LLM_DEFAULT_ACT` / `SETTINGS_LLM_DEFAULT_CHECK`，
    产物 `settings-llm-default.png`，设置页 `?page=llm`，v37）：act 先确保有 provider
    （隔离环境没有时现造一个），必要时把同一 provider 的第二个模型加进候选列表，
    然后**通过 `[data-field="llm.defaultModel"]` 这个 `<select>` 本身**派发 `change` 切到
    `(providerId, model)` 对；check 同时读 DOM 的 `select.value` 与
    `settings.get()` 的 `llm.active` / `providers.<id>.model`，要求两边都等于新值，
    最后把 `llm.active`、模型名、候选列表与临时参数写回原状。
    `pass` = 下拉存在 && DOM 值 === 配置值 === 目标对 && 恢复成功；
    这条同时覆盖「按 provider 分组的选项渲染」与「切换即保存」两条产品口径。
    目录可用时下拉还应有「Aurora Center 官方模型」分组（本场景在隔离 userData 无目录，
    该分组缺席是预期；官方分组的写入由单测覆盖）。
  - **对话窗模型菜单**（`CHAT_MODEL_PICKER_ACT` / `CHAT_MODEL_PICKER_CHECK`，
    产物 `chat-model-picker.png`）：act 用 `capture-source` + `center-llm` 造出两个来源，
    先把全局 `llm.active` 设为本机 `capture-source` 并开启官方（2026-10-24：此时初始来源
    必须是 `local`，官方开启不再抢占全局默认），记录旧会话没有 `meta.llm`，
    再在模型菜单中选择 `local` 验证本机默认模型，
    随后切回 `center` 验证 `center-a` 默认写入，再选 `center-b`，最后切 `local` 并选
    `deepseek-reasoner`。check 断言来源选项只有
    `center` / `local`、Center 与本机覆盖都写进正确的 `(providerId, model)`、最终会话覆盖和
    DOM 一致、全局 `llm.providers[capture-source].model` 未被改写；最后清覆盖并完整还原
    两个 Provider、`llm.active` 与 Center 官方语言模型选择。
    ⚠️ **它是当前的既存红项（2026-10-10 记录）**：把本轮改动 `git stash` 掉、按原码重建后跑同一轮
    全量，唯一失败项就是它，payload 与改动后逐字相同（`sessionProvider:null`、
    `domValue:["capture-source","deepseek-chat"]`、`optionCount:3`、`overriddenAfterSeed:false`）——
    即"ACT 用 DOM `change` 事件驱动模型选择器 → 最后一次选模型没有落成会话覆盖"这条
    **在改动前就存在**。它已被用户明确划出本轮范围，**另开任务**处理：不要顺手"修"它，
    也不要为了让截图全绿把它改成永远 PASS。全量跑的验收口径因此是"**失败项只剩它一条**"。
  - **窗口拖动**（`WINDOW_DRAG_SCRIPT`，产物 `chat-drag.png` 与 `settings-drag.png`，两个窗口各一条场景）：
    量出所有**可见** `.drag-region`（`getBoundingClientRect()` 的宽或高为 0 视为不可见）并取**最大高度那条**，
    要求「至少有一个可见拖动区」且 **`maxHeight >= 32`**（够抓）；再读**那条**生效的 `app-region` 值为 `drag`
    （只断言高度最大的那一条，不是逐块都验 —— 比如设置窗的 `.content-drag` 即使不算数也不影响判定；
    `getComputedStyle` 同时兼容 `-webkit-app-region` 与 `app-region` 两种属性名 —— Chromium 上可能只认其一）；
    最后在拖动区内部找第一个 `button`，量其中心点做 `elementFromPoint`，断言命中的是它自己或其后代
    （即交互元素没有被拖动区吃掉）。返回值带 `regions` 数组（`tag` / `cls` / `w` / `h` / `top`），
    失败时能直接看出是「没挂类」还是「挂了但太小」。
    ⚠️ **待确认口径**：属性名两种都试，若实测在 Electron 上**两个都读到空串**（属性不可读），
    该条会判 FAIL。此时**不要**把探针改成永远 PASS，而是把判定退化为「按 `regions` 的存在性与尺寸」，
    并在 `report.json` 里保留 `region` / `regionValue` 原始值，同时在本文档注明该属性不可读
    （真实拖动仍可手测）——处置结论必须写进该步的执行记录。
  - **交互窗场景的全局顺序（BetaV2 更新）**：`theme-chat`（双主题）→ `chat-sidebar` →
    `chat-right-panel-toggle` → `chat-right-panel-work` → `chat-subagent-page` →
    `chat-automation`（含 `-normal` / `-editor` / `-history` 三张）→
    `chat-thinking-block` → `chat-quick-session` → `chat-thinking-level` → `chat-model-picker` →
    `chat-tts` → `chat-drag` → `chat-collapse` → `chat.png`
    （上面这条链只是**已知条目**，不是清单全集：`chat-composer-slash` / `chat-composer-permission` /
    `chat-classisland-status` 也属于本组，2026-09-26 又新增了 `chat-composer-flyouts` /
    `chat-tool-card-open` / `chat-archive` / `chat-stream-burst`，v19 再加 `chat-automation*` 四连。
    2026-11-07 又在交互窗组**末尾**加 `chat-changed-files`（本次改动文件卡片）：现场用已归档会话
    `chat-seed-archived`（不占主列表行），由主进程推 `chat:remoteActivate` + `chat:turnChanges`
    走真实链路出卡片；探针在截图后展开列表、点一行断言会打开「文件」标签。
    **真实顺序与条数以 `report.json` 为准**，
    改顺序时不要照这份清单核对。）
    （`theme-chat` 排在全部交互窗场景之前，因为主题图要拍"未配置模型"的基线态；
    `chat-sidebar` 排在一切改配置 / 改会话的场景之前，它断言的是隔离 userData 的**出厂门控现场**；
    `chat-tts` / `chat-thinking-block` 的现场由 `seedChatTtsHistory` 在跑计划前种好、各自 reload 重新水合；
    `chat-right-panel-toggle` / `chat-right-panel-work` / `chat-subagent-page` 自恢复
    （子代理页面在 check 里点「回到对话」切回主区），`chat-quick-session` 停在 quick 会话
    —— 后面 `chat-tts` 自带 reload 回 main，无需专门还原）。
    真正的约束有两条：**凡要在窗口里操作 DOM 的场景都必须排在 `chat-collapse.png` 之前**
    ——收起会隐藏窗口，之后再 `capturePage()` 只会卡死（BetaV2 起顺序整体前移就是为这条服务）；
    以及**不要在同一条场景的 `act` 里隐藏窗口**——`act` 在截图之前跑，
    窗口若先被 `hide()`，紧接着的 `capturePage()` 在已隐藏窗口上**不返回**（实测整轮卡死）。
    跨场景之间没有这个限制：每换一条场景 `captureWindows` 会重新 `manager.show()`，
    所以 `chat-collapse`（点「收起」隐藏窗口）**之后**仍有 `chat.png` 场景，并且能正常出图 ——
    「之后既做不了 DOM 操作也截不到图」是**过强的说法**，不要照抄。
    设置窗场景按上面第 4 组的顺序执行：`settings-llm-models` → `settings-llm-default` 排在
    `settings-llm-params` 之前（少一次配置往返；default 场景造出的 provider 正好供后面用）；
    `settings-classroom-patch` 必须排在 `settings-modes-work-gating` 之前
    （切到 Work 后 classroom 控件不在 DOM）；其余设置场景各自 reload，互相无顺序约束。
- 截图前会等 `WindowManager.whenLoaded()`（`ensure()` 的加载是 fire-and-forget，
  不等会截到 0 字节空图），并对空图重试；连续空图直接判失败，不产出空文件。
- 设置页深链：`main/window-manager.ts` 的 `ensure(name, query)` / `reload(name, query)` 给 URL / `loadFile` 传 query，仅截图场景使用，正常启动不带 query。

- **统一缩放场景（2026-11-14，净增 2 条）**：`settings-zoom.png` / `settings-zoom-reset.png`。
  prepare 在主进程侧经 `ensure('settings').webContents.sendInputEvent` 发真实 `Ctrl+=` / `Ctrl+0`，
  读 settings / chat / edge-bar 三窗 `getZoomFactor()` 与提示条宿主宽，经 reload query `zoomProbe`
  带给 check；check 断言：徽标（`data-field="window.zoom-badge"`）显隐与百分比文本跟
  `WindowState.zoomFactor` 自洽、标题栏品牌结构（`.titlebar-brand` 含 `.aurora-mark` 与徽标、
  侧栏旧 `.brand` 已移除）、顶缘全宽拖动区 ≥32px。mainAct 在主进程侧断言：三窗倍率一致
  （1.1 / 1）、提示条宿主宽相对 zoom=1 基线增加 `round(328×z)−328`（透明窗口 bounds 含
  Electron 不可见 inset，绝对宽随环境漂、差值不漂）、chat / settings 几何落在所在显示器
  工作区内。收尾倍率归 1，不污染后续场景。全量基线 123 → **125**。

#### 5.3.1 排查一条 FAIL 探针的正确顺序（2026-09-30 「跟丢」排查的教训）

那一轮把「自动跟随跟丢」从"看着像滚动逻辑错了"一路查到"观察者的回调根本没再触发"，
绕了很远。沉淀下来的是**方法论**，下次照这个顺序走能省掉大部分时间：

1. **先分清「读数错」还是「状态错」**。界面症状（滚动条停在半路）对这两者是一样的，
   但修法完全不同：状态错要看"谁改了跟随状态"，读数错要看"引擎读的是哪个节点"。
   做法是各插一个探针：把**引擎自己的读数**（它的 `getMetrics` 结果）与
   **探针自己 querySelector 到的读数**并排回报。两者一致 → 查状态；不一致 → 查节点身份。
2. **不要相信"代码里 assert 的时序"**。本轮实测到的形态是：`MutationObserver` 的回调**会停**
   —— 同一个节点上另挂一个独立观察者能收到 6/6 条变更，而应用自己那个既没被 `disconnect`、
   也没被判成 `isConnected === false`、更没有抛异常。纯事件驱动在这类失灵面前没有出路，
   所以现在有一条**心跳兜底**（每帧两次属性读）。
3. **判断"是不是探针自己把状态改坏了"**。本轮 `chat-follow-burst` 长时间 FAIL，
   根因是**它前面那条 `CHAT_AUTO_SCROLL_SCRIPT` 把跟随关掉后没恢复** —— 探针之间会互相污染。
   每条探针都应自带前置与收尾（点应用的入口按钮恢复状态），不依赖别人的自律。
4. **探针的判据只能有一份**。本轮踩过：`conditions` 表已改用"折叠态量到的描边宽度"，
   而 `pass` 表达式里还留着旧写法 —— 报告里每条都是 `true`、探针却恒定 FAIL，
   排查成本极高。现在 `CHAT_TRACE_CHECK` 的 `pass` 直接取 `conditions` 的乘积。
5. **测量时机要写进注释**。同样踩过两次：描边宽度必须在**折叠态、点击之前**量
   （展开态两次写入之间会读到 `0.666667px` 的过渡中间值）；"折叠态证据"必须在 `check` 里
   重新量（`act` 返回的是点击**之前**的快照，拿它当证据永远为假）。
6. **量事实，别量它的解析值**。`border-left-color` 在"没有左边框"时解析成 `currentColor`，
   于是"左右透明"这条判据恒定不成立 —— 量 `border-left-width === 0` 才是"有没有这条边"。

### 5.4 文案密度与提示（2026-09 前端减负轮）

用户反馈的原始问题是「文字、组件堆砌，视觉压力大」与「文字冲出组件」。两条口径落在这里，
新写 / 重做的界面一律照此执行：

1. **能压缩的说明不占版面，改挂悬浮提示**（`AppTooltip.vue`）：
   - 触发方式：`pointerenter` 与 `focusin` 都开（键盘可达），`pointerleave` / `focusout` 收回；
     滚动与窗口尺寸变化一律收回 —— `fixed` 定位的气泡不会跟着锚点走，留着就是错位浮层。
   - 定位：`Teleport to body` + `position: fixed`，按锚点矩形算中线、**量到真实宽度后再做视口夹取**
     （长文案在窄窗口下不会冲出屏幕）；`--z-tooltip`（120）高于弹层 `--z-popover`（30）、
     低于 `--z-toast`（200）。**不要**用纯 CSS 伪元素：提示常挂在 `overflow: auto` 的弹窗正文里，
     绝对定位的伪元素会被裁掉；也**不要**再写 `title`（样式不可控、禁用态控件不弹）。
   - **坑**：气泡定位靠 `transform: translate(-50%, ...)`，所以进场动画**只能碰 opacity**
     （`.tip-*` 只过渡透明度）—— 套 `aurora-pop-in` / `aurora-rise-in` 会写 `transform: none`，
     气泡会被拍回锚点左上角。
   - 用在：图标钮（只有图标的按钮必须有提示，因为它没有可见文案）、条件磁贴的 description、
     字段的 `hint`、区组头的说明标记、页头说明。**有可见文案的按钮不需要再套一层提示**。
   - **窄控件的标签用短文案，完整信息挂提示**（2026-09 补）：输入区的思考等级下拉只有约 90px，
     早先的 option 文案 `auto（不指定，兼容性最好）` 被省略号切成「auto（不指定，兼…」——
     用户看不懂，还以为控件坏了。现在 `REASONING_EFFORT_LABELS`（`@aurora/shared`，**唯一来源**）
     给两档文案：`short`（`auto` / `low` / `medium` / `high`）给窄控件、`full` 给设置页的宽下拉，
     完整解释挂 `title`。模型下拉同理（模型 id 常很长，截断后认不出是哪个模型 →
     `title` 给完整 id）。**判据**：控件里显示的文字要么完整可读，要么它的完整版在悬停提示里。
2. **安全区**：标签与控件分列两项布局（`grid-template-columns: 92px minmax(0, 1fr)`）而不是
   「标签在上、控件在下」——竖排时长标签会把控件挤变形；容器与子项一律带 `min-width: 0`
   并允许换行（`overflow-wrap: anywhere`），页面级工具行用 `flex-wrap: wrap` 保证**任何窗口宽度都不重叠**。
   capture 里有两条几何护栏钉住它：`.card` 内的元素不得探出卡片矩形、编辑器磁贴内的元素不得探出磁贴矩形
   （`CHAT_AUTOMATION_NORMAL_CHECK` / `CHAT_AUTOMATION_EDITOR_CHECK`，超出 1px 即 FAIL）。
3. **选择器不再用原生 `<select>`**（`AutomationFieldInput.vue` 的口径，其他页面逐步跟上）：
   选项 ≤ 3～4 个时用**分段胶囊**（点一下即选），
   选项更多时用**图标磁贴网格**（一眼看到全部选项与各自图标）；参数类型用输入框本身表达
   （`type="time"` / `type="number"` + 定宽）。

4. **命中面积（点击成本的可量部分，2026-09-29 新增）**：用户反馈「主界面按钮位置不太合理、
   点击成本大」—— 位置属偏好，**命中面积是客观可量的**。两条标准：
   - **硬性下限**：任何指针目标 ≥ **24×24 CSS px**（WCAG 2.2 SC 2.5.8 AA）；
   - **高频动作**：新建会话 / 左栏固定项 / 右栏开关 / 设置 / 发送 / 麦克风 /
     标题栏 caption ≥ **32×32**（本仓 `--hit-target: 40px` 的降级版：40 是理想，32 是下限）。
     量的是**渲染出来的目标**（按钮 / 下拉），不是里面的图标 —— 图标小不是问题，它所在的按钮才是命中区。
     `opacity: 0` 但占位保持可命中的控件（会话行的归档钮）同样要达标。
     探针：`chat-hit-targets` 场景（`CHAT_HIT_TARGETS_CHECK`）量四个区（左栏 / 标题栏 / 输入区 /
     消息区）里所有可见控件的矩形，把 `belowAbsolute` / `belowPrimary` 与全量尺寸写进 `report.json`。
     **首次盘点的真实违例**（当场修掉，别再压回去）：会话行归档钮 22×22 → 24、
     输入区上下文仪表 28 高、思考块块头 21 高 → 24、左栏固定项 30 高 → 32、
     左栏底部图标钮 28 → 32、caption 按钮 31 高 → 32。
5. **流式内容的可访问性（2026-09-29 调研后补）**：消息区根容器带
   `aria-live="polite"` + `aria-atomic="false"`，并在流式期间 `aria-busy="true"`、
   结束后翻回 `false`。**为什么用 `aria-busy` 而不是逐 token 播报**：逐 token 的 live region
   会把读屏器刷爆，而 `aria-busy` 让 AT **等这一轮写完之后再读一次完整内容**；
   同理禁止 `assertive`（会打断用户正在听的一切）。live 区必须先存在于 DOM、内容后注入，
   因此属性挂在**常驻的消息区根容器**上，而不是随消息创建的气泡上。

## 6. 外部参考（2026-09-29 调研）

本轮两处交互（思考 / 工具调用展示、子代理对话视图）在动手前后各做了一次网络调研，
结论与落地对照如下（**只借结论，不抄实现**，与本仓按需自研的口径一致）：

- **渐进披露是绝对主流**：过程默认折叠、只留**一行摘要**（如「已深度思考」），点开才看全文；
  结果一出现就把过程收起，焦点回到产出。→ 本仓的思考块 / 工具行 / 子代理轨迹本来就是这个口径
  （§2.3），2026-09-30 轨迹重构把它做**更干净**（一条轨迹一行摘要、展开后一条竖脊串起节点；
  原来的竖轨旁注样式已并入轨迹）。
- **工具行的标准解剖**：行首 = 状态点 + 语义图标 + 工具名 + 结果摘要，行尾 = 耗时；
  展开体 = 可折叠的入参与结果。→ 本仓已有这套（2026-09-30 起状态文字由状态点色 + `aria-label`
  承担）；**失败重试**尚未做（列入待办，不假装已有）。
- **状态机要给即时反馈**：`思考中 / 工具执行中 / 正在回答 / 出错` 四态都要有可见信号，
  避免空白等待。→ 本仓有公转指示点 + 扫光 + 三点等待 + 流式光标，已覆盖。
- **流式渲染与滚动**：按帧合并 DOM 写入、只在贴底时自动跟随。→ 本仓的 `useStickToBottom`
  与思考块内的 rAF 合帧跟随就是这条（§2.3）。
- **子代理面板的共识形态**（调研了若干 subagent 查看器：独立面板 / 子会话树 / 只读检查）：
  ① 独立视图、② **只读**（不向子代理注入消息）、③ 归属到**派生它的那次调用**（不能按"最新会话"猜）、
  ④ 给**完整转写**（对话 + 工具调用 + 结果），而不是只给父代理的摘要、⑤ 运行中可实时跟看。
  → 本仓 `SubagentConversation` + 子代理页面逐条对齐（只读、按 `callId` 配对、
  对话含工具结果、实时事件与持久化快照合并）；**「一个写者」原则**（任何回复只能经父代理转达）
  正好解释了为什么视图里没有输入框 —— 这是设计决定，不是没做完。

## 7. Aurora Center 官方模型与自托管更新（v31；v47 起默认开启）

`center.officialModels` 四类能力（语言模型 / 生图 / TTS / STT）默认 `enabled: true`（v47；
迁移 `v46 → v47` 把存量配置的四项置真并保留已选 `model`）。
**桌面端 Center 设置页不再有「官方模型」区组**：Center 页只保留连接设置 / 远程控制许可 /
连接状态，四类官方模型的选模入口并入对应模型管理页 ——

- **语言模型**：AI 模型页「默认模型」下拉的「Aurora Center 官方」分组（`<optgroup>`）；
  选中会同时写 `llm.active = 'center-llm'`、`center.officialModels.llm = { enabled: true, model }`。
  Provider 列表里**没有**官方语言模型卡片。
- **TTS / STT / 生图**：各自 provider 列表顶部一条**只读官方行**（`center-tts` /
  `center-stt` / `center-imagegen`），行内模型下拉写 `center.officialModels.<cap>.model`；
  在下拉里选中任意模型即 `enabled: true`。官方行不能编辑凭据 / Base URL / 模型项或删除，
  只能在其中选模型。
- **官方行的出现条件**：`officialModels.<cap>.enabled` 为 true，**或**该能力的目录 / 镜像
  Provider 可用（v47）—— 没有 Center 页总开关后，这条保证配置被外部置 `false` 时仍有入口选回来。
- **语言模型不再「全局覆盖」**（2026-10-24）：`llm.active` 是全局默认唯一事实来源，
  只有它指向 `center-llm` 时才使用官方模型；本文档的模型选择器（会话级）仍可覆盖到官方。
  用户在 AI 模型页选本机模型即切回本机默认，官方选择保留、不阻塞后续再选官方。
- Center 不可用或模型被停用时回落本地 Provider，并在当前会话首次提示，不阻塞回复；
  目录不可用时官方行保留并标注「Center 暂不可用」。

模型目录来自 Center，普通用户看不到上游地址与 API Key。Center Web 新增 `#/usage`：用户看本人，管理员可按用户、
设备、模型筛选全站；两页均显示总量卡、输入/输出/缓存折线图与最近记录。管理页新增
官方模型配置与 Release 管理卡。

## 8. 插件界面（v36）

- **设置 → 插件**（侧栏「系统」组）三 tab：已安装 / 市场 / 开发。
  - 已安装：总开关、插件主题选择、安装确认（权限 / 工具 / SHA-256）与插件列表；每行只有
    状态 / 名称 / 版本 / 描述 / 一行统计、启停快捷开关与「配置」按钮
    （`data-field="plugins.config.<id>"`）。**不再内联展开详情或配置表单**；
    列表标题下另有一行工具面用量（`plugins.tool-face`）：「插件工具已用 / 64」，
    发生截断时提示「N 个超出上限未注册」，对应插件行带未注册徽标。
    安装确认弹窗的「提醒」区会预演装完的工具面：本插件几个工具不会注册 / 会挤掉哪些已有工具
    （装得下时不显示）。
  - **插件配置窗口**（`plugin-config`，见 §2.2.2）：配置、桌面小组件显隐 / 层级、权限与扩展点、
    启用 / 信任 / 重启 / 回滚 / 目录 / 日志 / 卸载全部收在这里，详情信息不再挤在设置列表里；
  - 市场：Center 公开列表，显示更新标记与「安装 / 更新」；未配置 Center 时明确空态；
  - 开发：`plugins.devDirs` 增删（≤ 8），目录内插件原地加载、改文件自动重启。
- **右栏插件标签**：`CtxTabKind` 新增 `plugin`，同一 `(pluginId, panelId)` 只开一个标签；
  「＋」菜单新增「插件面板」分组（图标走白名单，未知回落 `Puzzle`）；
  插件停用 / 卸载 / 崩溃后对应标签自动关闭。
- **声明式面板**（`PluginPanel.vue` + `PluginSchemaRenderer.vue`）：只渲染受控组件，
  没有 `v-html`；按钮 `confirm` 用面板底部确认条（不用 `window.confirm`）。
- **页面型面板**（`PluginPageFrame.vue`）：沙箱 webview，专用 preload 只暴露
  `window.auroraPlugin.request/onEvent`；页面 RPC 由宿主带 guest id 中继，主进程校验归属。
- **插件主题**：令牌内联到 `document.documentElement`，在 `applyAppearance()` 之后应用；
  切换 / 卸载时清理上一组令牌。只允许表面 / 文字 / 边框 / 圆角，强调色与毛玻璃仍由外观设置决定。
- **重启 / 配置变更的重载**：`plugins:changed` 广播投递到 chat / settings / edge-bar /
  plugin-config 与全部桌面小组件窗口；页面型面板 / 小组件重载 webview，声明式面板重拉 schema，
  设置列表与配置窗口重拉摘要。插件重启按钮旁边不再出现「点了没反应」。
- **桌面小组件**：每个可见 widget 一张无边框 / 透明 / 不占任务栏的浮动卡片，默认置顶；
  窗口不可激活（`focusable: false`）：点击卡片 / 卡片内按钮不抢前台焦点，代价是卡内文本输入
  拿不到键盘焦点。页头右上角依次是「固定」与「×」：固定锁拖动 / 缩放（默认未固定），
  状态写布局文件的 `locked`；层级（跟随插件 / 置顶 / 普通 / 桌面层）可在插件配置窗口逐 widget
  覆盖。桌面层不置顶、尽力贴合桌面 shell（Win32 owner + 最小化恢复守护），失败回落普通窗口。
  液态玻璃开启后，卡片透出桌面，单层壁纸直接作为输入框同款透镜的背景，由同一组件处理折射、高光、内缘与指针跟随。外侧预留投影空间。关闭后恢复实色。
  壁纸按真实窗口尺寸铺设，不再二次降采样。标题和正文分别根据所在区域的明暗与主题调整文字和细阴影，混合明暗时优先照顾对比度较低的一侧。只调前景，不额外铺底。亮度最多每 400ms 采样一次，临界值附近保持原档，静止时不轮询。
  动态帧先在后台解码，解码成功后连同裁切位置一起切换，加载中或坏帧保留上一帧。页面文字换档先装入新样式再移除旧样式，避免短暂露出原色。
  旧清单的 `acrylic` 声明不生效，原生毛玻璃始终关闭。详见 14 §5.3。
  页头为 `-webkit-app-region: drag` 拖动区；大小最小 120×80，位置夹到显示器 workArea。
  窗口内容复用 `PluginSchemaRenderer`（声明式）或 `PluginPageFrame`（页面型）。
- **提示条小组件**：展开面板底部「小组件」区（`edge-bar.plugin-widgets`），只渲染声明式条目，
  单条最高 220px 内部滚动；无 widget 时整块不渲染，不改变提示条窗口 shape。
- **临时对话框**（`dialog` 入口，docs/14 §5.8）：插件 `ctx.ui.openDialog` 唤起的小窗，
  **可激活、可键入文字**（桌面小组件 `focusable:false` 的替代路径）。无边框、居中、
  不可缩放 / 最大化；标题栏（可拖动）+ 关闭键由宿主绘制。声明式模式在底部绘制「取消 / 确定」，
  页面型模式只留标题栏（页面自绘内容与按钮）。确定 / 取消 / × / Esc / 10 分钟超时 / 插件退出
  都会销毁窗口，不写几何、不常驻；每个插件同一时刻 1 扇、全局 ≤ 4 扇。
- 截图锚点：`chat-plugin-panel` / `chat-plugin-page` / `settings-plugins-installed` /
  `settings-plugins-detail`（设置页列表 + 配置入口）/ `plugin-config` /
  `settings-plugins-marketplace` / `widget-desktop-plugin` / `edge-bar-plugin-widget` /
  `chat-plugin-panel-push` / `plugin-dialog` / `plugin-dialog-page`（另含设置页深链 `settings-plugins.png`）。

## 7. Computer Use 浮层与操作过程（v39，06 §28）

- **授权入口 = 斜杠命令**：输入框工具行**不再有**「操作电脑」开关；用户输入 `/computer`
  （`chat.slash-computer`）唤起授权，也可直接写 `/computer <任务>` 让授权与任务在同一次发送里完成。
  **命令会显式要求 Agent 使用 Computer Use**：输入框预填
  「请使用 Computer Use 工具操作电脑，完成：」，带任务时把该前缀拼进消息。
  命令只在 `computerUse.enabled && 当前模型 vision && 权限档非 readonly` 时出现在斜杠候选里；
  授权失败（未开启 / 非视觉模型 / 只读档 / 另一会话占用）用左上提示条说明原因。
  命令**不写配置**，只建立内存中的会话授权；重复执行是幂等的。
- **Agent 入口（v39 优化）**：Agent 也可调用 `computer_start` 建立授权（走同一条
  `computerUse:start` 服务状态机）。界面不新增任何锚点：渲染层收到 `started` 事件后
  刷新状态，表现与用户手敲 `/computer` 完全一致；授权本身同样**不建浮层**，第一次动作
  工具调用才显示。`computer_start` 是 `confirm` 敏感级，confirm 档会先弹确认卡。
- **设置页（v49）**：Computer Use 页「总开关与前提」组新增「驱动后端」下拉
  （`data-field="computer-use.backend"`）：`PowerShell（默认）` / `Cua Driver SDK（实验）`；
  hint「会话开始时生效；切换会结束当前 Computer Use 会话」。走既有 `settingsStore.update`（不改 IPC）；
  会话中切换结束当前会话，下次授权使用新后端。
- **对话状态条**：composer 上方一条紧凑条（`chat.computer-use-status`），显示最近动作
  （左侧按 `lastActionKind` 显示语义图标）、**「下一步」计划**、第 N / 上限步与停止按钮
  （`chat.computer-use-stop`）；另一会话持有时显示「另一会话正在操作」。**不显示运行时长**
  （2026-10-31 删除计时）。不改变 composer 既有探针锚点与三栏布局。
- **浮层窗口**：每块显示器一扇内部窗口（不在 `WINDOW_NAMES`、不写几何、不占任务栏）：
  - 透明、`alwaysOnTop('screen-saver')`、`focusable: false`、`showInactive()`；
  - `setIgnoreMouseEvents(true, { forward: true })`（透明 ≠ 穿透）；
  - **不做 `setContentProtection`**：WDA 会让 RustDesk / 远程桌面 / 屏幕共享完全看不到浮层；
  - **进入操作模式后持续在场、实时更新**：不再在截屏时隐藏，模型截图会带上浮层；
  - `backgroundThrottling: false`（虚拟光标按 60fps 插值滑动，不被后台节流）。
  - **出现时机**：授权（`/computer`）本身不建浮层；第一次工具调用（截图 / 读窗口 / 动作）
    才创建并显示；此后一直保持，直到用户停止 / Agent 调 `computer_stop` / 会话结束。
- **视觉**：虚拟光标（`computer-use.cursor`）是 **Agent 自己的光标**——只按动作层的
  `moveCursor()` 轨迹移动（显示器内 DIP、约 60fps、缓出），**不跟随用户的鼠标**；
  进入操作态时用真实指针位置播一次种子，收到第一个位置事件之前不画（避免左上角闪一下）。
  光环 `computer-use-cursor-pulse` + 拖尾；点击 / 拖拽 / 滚轮涟漪
  `computer-use-click-ripple`（按显示器内 DIP 定位；**光环先滑到落点、停一拍，系统指针才瞬移
  过去并点击** —— 滑行阶段系统指针原地不动，不会把用户的鼠标拽着走）；
  **顶部光谱流光带**（与「流光提醒」同款：
  `.cu-glow-bloom` 呼吸 `computer-use-glow-breathe` + `.cu-glow-halo` / `.cu-glow-line`
  流转 `computer-use-glow-spectrum`）在操作期间持续播放，每个动作再短暂增亮一档；
  `prefers-reduced-motion` 下降级为静态。原生系统指针保留（虚拟光标是光环 + 拖尾，
  不替换系统光标）。
- **操作过程面板 → 顶部状态胶囊（v39.2）**：屏幕顶部居中一扇穿透窗（`computer-use.hud`，
  窗口 520×88、`y = display.y + 6`），卡片按内容自适应（宽 ≤520、高 36–54）：
  一行 `● 图标 + 这一步在干什么 + ×N + 第 N / 上限`，下面一行「下一步」计划
  （`computer-use.hud-next`，「下一步」标签 + 模型写在动作参数 `next` 里的一句话；
  `next` 必填，模型漏填时内核用同一轮下一条动作的 `nextStepLabel` 补上，
  连下一条也没有才隐藏 —— 不显示旧计划）。
  **不再列最近两步历史**（v39.2 精简）：屏幕上多一行就多挡模型截图的十几像素，
  「刚做过什么」在对话状态条与聊天记录里都有。每一步都带语义图标
  （`.hud-current-icon`：截图 = Scan、点击 = MousePointerClick、移动 = MousePointer2、
  键盘 = Keyboard、窗口 = AppWindow、UI = 对应控件图标、等待 = Timer）。
  连续同一 `action + summary` 合并为一条并在右侧显示 `×N`（`.hud-repeat`）。
  心跳 `computer-use-hud-heartbeat`；空闲显示「正在准备…」。
  **不显示运行时长、坐标 / 矩形 / 输入文字 / 截图内容**。
  视觉走「一行状态」：无分隔线与色块，唯一装饰是贴顶 1px 光谱细线（`::before`）。
  底色 94% 不透明（`--bg-overlay` 跟随明暗档）+ 描边 + 柔和阴影，保证白底 / 深底桌面上都看得清；
  不能用写死深色的 `--bg-elevated` fallback（浅色主题下会成为「黑板看不清」）。
  贴显示器顶边 6px（不是 20px）：只压住窗口标题栏最上面一条，不盖标签栏 / 地址栏。
- **截图锚点**：`computer-use-overlay.png`（`?layer=overlay&preview=1`，
  `computer-use.root` / `.glow` / `.glow-band` / `.cursor` / `.cursor-ring`、
  `computer-use-glow-breathe` 与 `computer-use-glow-spectrum` 动画名）、
  `computer-use-hud.png`（`?layer=hud&preview=1`，`computer-use.hud` / `.hud-text` /
  `.hud-next` / `.hud-count` / `.hud-repeat` / `.hud-current-icon` / `.hud-dot` 与心跳动画名；
  并断言卡片矩形 ≤ 520×64、窗口 ≤ 540×96、没有 `.hud-history` / `.hud-step` / `.hud-time`）、
  `settings-computer-use.png`（`?page=computer-use`，各 `computer-use.*` 字段锚点）。
  原生断言覆盖：可见、置顶、不可聚焦、鼠标穿透、**内容保护必须为 false**、
  过程面板贴在显示器顶部（偏移 ≤ 24px）且足够小（不是旧 560×140 大卡）。
- **停止入口**：Agent 的 `computer_stop` / 状态条按钮 / 托盘「停止 Computer Use」/
  `Ctrl+Alt+Shift+Esc`（仅会话期间注册）。用户移动鼠标 / 键盘**不是**停止入口。
  **结束即回前台**：任务完成 / 用户停止 / 闲置 / 预算 / 失败都会把主界面带到前台
  （显示 + 从最小化恢复 + 激活，并切回刚完成任务的那条会话）；设置页改配置 / 切模型 /
  锁屏 / 退出不抢焦点（判据唯一一份在 `main/computer-use/foreground.ts`）。

## 智慧感知与手动记忆

设置 → 智慧感知提供本地活动、后台工作与按需展开的文件分析。设置 → 记忆支持 Markdown 编辑、预览、保存与停用。文件分析的提醒仍走右侧提示条（`edge-bar`）。

### 轻声建议：右上角专属弥散极光 · 毛玻璃隐现浮层（独立于侧边提示条）

- **独立内部窗口 `quiet-hint`**：不进 `WINDOW_NAMES`、不写几何、不参与全局缩放；单例复用。位置固定在光标所在显示器 `workArea` 右上角（窗口 432×220，贴工作区右缘与顶缘），与侧边提示条开关 / 可见性完全解耦，但仍受全局与提示条勿扰时段、前台 Agent 空闲、锁屏 / 休眠 / 游戏模式暂停约束。
- **三段式视觉节奏**（纯 CSS transform / opacity / filter / background-position，不上 Canvas 常驻循环）：
  1. **专属弥散极光**：`renderer/quiet-hint/QuietHintAurora.vue`（**不复用**流光提醒的 `GlowBand`，避免 432×220 小窗把整屏光带生硬裁断）：三层低饱和光场 —— 柔雾 `qh-aurora-wash`（宽幅径向光谱，中心从卡片四周漫出，四周在窗口边缘前衰减为全透明，14s 轻呼吸 `qh-aurora-breathe`）、流带 `qh-aurora-ribbon`（沿卡片上沿斜向漂移、两端透明的光谱帘幕，大半径高斯模糊，19s 往返 `qh-aurora-flow`）、微光丝 `qh-aurora-crest`（极淡高光褶皱，11s `qh-aurora-crest`）。类名与关键帧统一 `qh-aurora-*`，不与 `banner-glow-*` / `awareness-glow-*` 重名；入场 780ms 淡入 + 1000ms 柔顺上浮，退场 600ms 渐隐并轻微放大。
  2. **细小白色光点不断浮现又渐隐**：`quietHintParticles` 开启时渲染 12 颗**纯白小光点**（直径 1.8–3.4px、`box-shadow: none` 无亮边 / 无光晕，`z-index` 在卡片之上），从右上角（x 386–424、y 3–17）用互质相位错开起点、以负延迟各自循环（`qh-particle-drift`，`iteration-count: infinite`，每轮 3.8–5.8s，前 58% 沿微弯短路径向左下飘散并淡出、其余时间完全隐身），任意时刻只看到稀疏几颗，不挤成一团也不停留过久。`prefers-reduced-motion: reduce` 下粒子隐藏。
  3. **建议从极光中若隐若现**：`.quiet-hint-card` 从右上角模糊上浮浮现（`qh-emerge`，760ms 微回弹后收住，`backwards` 填充不残留 transform / filter），正文逐字错峰显影（170ms 起、每字 11ms、480ms 弹簧）。卡片**不写死深紫黑背景**，使用 `theme.css` 主题令牌自动跟随明暗主题与强调色；材质层 `.qh-surface` 用够实的玻璃底（`color-mix(--glass-fallback 78%)` + 顶部极淡高光）+ `backdrop-filter: blur(36px) saturate(185%)` 毛玻璃，文字层 `.qh-content` 始终清晰可读；关闭毛玻璃 / 系统要求不透明时退到 `--bg-raised` 实色。轻声提醒不启用液态玻璃。
- **悬停操作**：平时只展示标签「轻声建议」与建议内容。指针进入建议卡片矩形时，原生鼠标穿透切为可交互（`setHintInteractive(true)`）并暂停 120s 保留计时；卡片底部平滑展开按钮行，浮现**「执行」**与**「关闭」**。移出卡片立即恢复 `setIgnoreMouseEvents(true, { forward: true })`（透明区与极光区绝不挡点击）并重新计满 120s。
  - **按钮弹出特效**：按钮行展开时，「执行」与「关闭」按 20ms / 70ms 错峰以柔顺弹簧曲线
    `cubic-bezier(0.22, 1.18, 0.36, 1)` 从 `scale(0.88)` + 下移 8px + 模糊态弹入；「执行」按钮
    附带一次斜向光谱流光扫过与柔和强调色光晕，悬停按钮本身有上浮与亮度反馈。移出时快速收回，
    减少动效模式下退化为纯淡入。
  - **执行**：调用既有 `awareness:prepareDraft` 把建议带入主对话草稿（文案 `请帮我落实这条建议…`，**不自动发送**，仍由用户在主对话确认后执行；安全边界与旧版一致，不执行模型自由生成的工具指令），成功后收起浮层；按钮 title 明示「带入主对话确认后执行」。
  - **关闭**：调用 `awareness:dismissHint`，立即进入离场态（卡片退回极光并模糊淡出，`qh-card-leave` 560ms；极光与粒子同步渐隐），680ms 后主进程隐藏原生窗口；关闭前立即恢复鼠标穿透。
  - 保留上限仍为 **2 分钟**，到期走同一离场链路；新建议到达时取消待执行的隐藏定时器并重新播放入场。无提示音、不朗读、`showInactive()` 不抢焦点、不自动展开侧边栏。
- **原生与 IPC 契约**：`focusable:false`、`alwaysOnTop('screen-saver')`、`transparent:true`、`skipTaskbar:true`、`hasShadow:false`、**不做内容保护**（远程桌面 / 屏幕共享可见）。IPC：`awareness:hintInteractive`（`setHintInteractive(boolean)`）、`awareness:dismissHint`（`dismissHint()`）与 `awareness:previewHint`（`previewHint()`，设置页预览示例）；既有主→渲染 `awareness:hint` 推 `quiet-hint` 窗（不推 `edge-bar`）。侧边提示条不承载轻声建议卡片与变色通知态。
- **截图与探针锚点**：`quiet-hint.png`（静置态：专属 `QuietHintAurora` 三层光场与关键帧、细小白色循环光点无亮边、毛玻璃卡片无硬黑底、按钮隐藏、原生鼠标穿透）与 `quiet-hint-hover.png`（悬停态：「执行」「关闭」可见且在卡片内、原生穿透关闭），目标名 `quiet-hint`、query `{ preview: '1' }`，`prepare` 经 `QuietHintSession.show()` 真实投递示例、悬停场景派发合成 `pointermove` 驱动穿透切换（`preview=1` 忽略 `isTrusted` 物理鼠标事件防桌面光标干扰）。字段锚点 `quiet-hint.root` / `aurora` / `card` / `surface` / `text` / `particles` / `actions` / `execute` / `close`；主进程断言窗口可见、置顶、未聚焦、几何右上对齐 `workArea`，不做内容保护。

开启轻声建议前展示后台模型及将发送的数据。智慧感知页显示切换进度和后台记忆入口。后台对话在独立的液态玻璃窗口中按活动判断和文件分析分栏查阅，支持选择记录、查看依据、请求、查询和回复，跟随系统材质降级。设置 → 记忆可查看并删除全局或项目 Agent 记忆。

设置 → 智慧感知可调整后台记忆整理间隔，说明使用后台模型。设置 → 记忆可调整前台整理周期，说明主模型分范围合并及费用，点击「管理记忆」打开独立液态玻璃窗口，按全局和项目筛选、搜索、编辑、确认删除或立即整理，展示上次整理时间。

「设置 → 智慧感知 → 后台记忆」和后台记忆库窗口均提供「一键整理」，说明后台模型用量，运行中禁用重复点击，完成后显示记忆数与摘要数。

## 中断任务核对补充

任务侧栏的需核对项可展开步骤，逐项标记已生效或未执行。无法判断可保留暂停或取消。核对完成后由用户手动继续。

## 项目地图结果（阶段 07）

项目地图复用会话工具结果，列出候选相对路径、行号、命中依据和文件版本。索引不可用时标明文本检索，
查询范围受限或扫描提前结束时显示对应原因。候选用于定位，后续读取与编辑沿用现有流程。

已绑定项目的桌面会话可以在输入框使用 `/worktree` 查看独立工作区状态。创建时提示源目录的未提交内容是否会被省略，
释放后显示保留的位置。状态通过原有命令回执展示。

`/worktree review` 生成本地交付草稿，列出 Git 基点、变更来源、未跟踪文件和当前验证结果。
任务结束时，会话继续通过「本次改动文件」卡展示本轮路径，包含由命令或手动操作产生的未跟踪文件。

## 可恢复子任务（阶段 08）

子任务查看器接入队列时显示等待原因和父级核验状态。子报告进入「待核对」后，父级确认结果才显示「已完成」。现有同步子代理记录继续从原工具卡查看。

「子代理」页面显示当前独立工作区的队列及运行、停止、追加约束和核验入口。右侧查看器显示同一队列的只读状态，保留同步子代理详情。

## 本地任务诊断（阶段 09）

「设置 → 系统 → 任务诊断」可开关采集。按时间和任务状态筛选，列表显示模型、终态、耗时与失败分类，展开查看计数。导出本页时通过系统对话框选择保存位置。关闭采集后仍可查看已有记录，损坏行单列提示。
