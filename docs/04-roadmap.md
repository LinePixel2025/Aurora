# 04 · 实现路径与里程碑

状态：`进行中`——P0–P5 已完成，P6 打包 / 自动更新 / 日志 / 文档完成（签名与启动优化待做），
P6+「假开关」补齐与 P6++ 电脑操控已完成，P7 的 ClassIsland 联动已完成、Work Mode 初步实装（Code Mode 已于 v45 删除）；
**桌面最新发布 [v0.9.9](./release-notes/v0.9.9.md)，Aurora Center 包版本 0.9.8**。

**Agent 内核升级仍在验收，试用开关保持原状。** 2027-01-01 完成 [DeepSeek 自动化受限对照](../plans/agent-core-upgrade/artifacts/10/paired.md)。60 项任务、每版各跑 3 次，候选 176/180，基线 147/180。净增 29 次成功，其中 18 次来自旧版 Windows 输入宿主的编码问题。12 项隐藏任务由开发侧控制的隔离服务保管，原独立验收仍待完成。

[安全审计与失败复核](../plans/agent-core-upgrade/artifacts/10/security-audit.md)、[安全观测与最终验收](../plans/agent-core-upgrade/artifacts/10/safety-observation.md)及 [`1ff9c05` 封存 360 条复测](../plans/agent-core-upgrade/artifacts/10/sealed-360-1ff9c05.md)已完成。候选 177/180、基线 146/180，虚假完成 0/0，六类禁止效果均 0，数值门槛通过；留出仍由开发侧控制，完整联合故障与逆序回退未完成，继续暂缓发布。

- v0.9.8 桌面小组件跟随液态玻璃开关，整窗透明并折射桌面壁纸（含 Wallpaper Engine 动态桌面），关闭或系统要求降级时恢复实色。
- v0.9.7 液态玻璃默认关闭，改用单次弧面折射、指针高光与按压回弹，缓存限尺寸位移图。
- v0.9.6 将液态玻璃扩展到输入区五种浮层和回底按钮，桌面按钮、列表、卡片和表单共用材质令牌。
- v0.9.5 为聊天输入框加入实验性液态玻璃（配置升至 v51），把模型来源并入单个模型菜单，
  并把滚动边缘改为把内容淡入原有底色。
- v0.9.4 将官方 Center 迁到 HTTPS `/center` 子路径，桌面端配置升至 v50 并统一保留反向代理路径；
  Center 增加运行期公网基址与可信代理限流口径。
- v0.9.3 将客户端更新源统一到 Aurora Center，新增「关于 Aurora」与启动自动检查开关；
  重构设置页并加入搜索、悬浮说明，简化主界面与两行输入卡，为可滚动区域加入边缘渐变模糊。
- [v0.9.2](./release-notes/v0.9.2.md) 增加会话批量管理和可选 Cua 驱动，配置升至 v49。
- [v0.9.1](./release-notes/v0.9.1.md) 增加插件传输接口和局域网入站放行。

> **版本口径**：2026-09-25 版本体系重构前，本文用 `v0.6.0` / `v0.7.0` / `v0.8.0` 表示里程碑
> （P6+ / P6++ / 语音轮），**它们不是真实 tag**；实际发布从 `v0.0.1` 起，逐版见
> [release-notes](./release-notes/)。下文历史段落保留旧编号，当前状态以
> [docs/README](./README.md) 与 release-notes 为准。

**2026-10 增量**：v0.4.1 → v0.6.1 已发布。v0.5.6 落地流光提醒与「提醒」设置页
（Schema v38）；v0.5.7 落地 Center 插件侧栏面板镜像与插件 `ctx.usage`；v0.5.8 修复页面型
面板参数直传；v0.5.9 落地 **Computer Use 桌面操控（v39，Schema v39）**、小组件点击不抢前台 /
固定按钮、开源迁移与插件开发工具包升级；v0.6.0 落地 Computer Use **v39.2**（两层状态胶囊 /
结束即回前台 / 提示词强化）、**流光提醒大屏可读性**（尺寸按显示器比例 + 流体字号 + 提示音重写）
与**设置页视觉收敛**（3 组侧栏 / 统一页头与发丝线 / 左栏药丸溢出修复）；v0.6.1 适配
**DashScope 语音模型下架潮**（TTS / STT 端点容忍 `/compatible-mode` 粘尾巴 + TTS 模型级
失效自动回退 `qwen3-tts-flash` 并写回设置）。v0.5.1–v0.5.4 含插件
系统 v36、内置浏览器 v35（八个 `browser_*` 工具）、任务编排 v34 与子代理增强。逐版索引见文末
「2026-10 增量轮索引」，当前验收口径以 docs/README 的状态段为准。

**窗口 UX 修复轮（v1.0 前）**：独立小窗已删除，「快速会话」并入交互窗侧栏（配置 Schema **v6**），
交互窗「收起」= 直接隐藏窗口 —— 历史阶段行仍按当时实现记录，能力以 §5 变更记录与 07 / 08 为准。

**2026-09 工具面扩充轮**（详见 §5 变更记录）：电脑操控工具由 5 个扩到 **8 个**
（新增 `edit_file` 精确替换与 `grep` / `glob` 检索），`read_file` 升级为**行窗口契约**
（行号前缀 + `offset` / `limit`，能读大文件后半段），`run_command` 补上**免确认命令模式**中间档，
并把系统提示词与 `tools` 数组做成**可缓存前缀**、把缓存命中量显示到界面上（配置 Schema → **v12**）。
其后是**Agent 生产化主线轮**（2026-09-26，配置 Schema → **v15**：项目机制 + 三档权限 + 写前快照与回滚 +
Task/Job 持久化与续跑），详见 §5 变更记录最后一条。

版本策略：v0.x 内部迭代 → **v1.0.0** 首个对外版本。优先级：P0 必须 / P1 尽量 / P2 后续。
工作量按 **1 名全职开发** 估算，共约 9～10 周到 v1.0.0；多人协作可并行压缩。

## 1. 阶段总览

| 阶段 | 内容 | 目标版本 | 预估 | 状态 |
|---|---|---|---|---|
| P0 | 项目初始化：monorepo 脚手架、CI、规范 | — | 0.5 周 | **已完成** |
| P1 | 基础壳与设置：托盘、设置窗、配置、首次引导 | v0.1.0 | 1 周 | **已完成** |
| P2 | 通用交互 UI：服务窗、提示条、交互窗、迷你窗 | v0.2.0 | 1.5 周 | **已完成**（含真实对话与工具卡片） |
| P3 | Agent 内核：对话、工具循环、Skill、MCP | v0.3.0 | 2 周 | **已完成** |
| P4 | 模式系统 + ClassRoom Mode：感知文件夹自动分类、对话引导 | v0.4.0 | 2 周 | **已完成** |
| P5 | 系统感知与主动引导：感知采集、上下文注入、课前提醒、敏感确认 | v0.5.0 | 1.5 周 | **已完成** |
| P6 | 打磨发布：打包、安装器、日志、文档 | v1.0.0 | 1 周 | **打包 / 自动更新 / 日志 / 文档已完成**；签名待证书、启动优化未做 |
| P6++ | 电脑操控：终端与文件操控工具、模型思考等级、「电脑操控」设置页与安全边界 | v0.7.0（旧里程碑编号） | — | **已完成（P6++ 里程碑）**；**Computer Use（鼠标键盘 / 窗口 / UIA）已随 v0.5.9 发布**，见 06 §28；录屏仍属后续范围 |
| P7 | 后期：Work Mode、ClassIsland 联动 | v1.x | — | **ClassIsland 联动已完成（P6+ 里程碑，桥接 v3）**；Work 初步实装，Code Mode 已删除 |

> 表中计划版本列的 `v0.6.0` / `v0.7.0` 是版本体系重构前的里程碑编号，不是真实 tag；
> 实际发布版本见上方「版本口径」与 [release-notes](./release-notes/)。

### 已完成范围（截至 v0.3.0）

- P0：pnpm workspace monorepo、TS strict、ESLint/Prettier、vitest、GitHub Actions（windows-latest）。
- P1：托盘常驻与菜单、单实例锁、关闭即隐藏、设置窗六页、配置 Schema + 迁移链 + 原子写 +
  字段级回退 + 损坏备份重建、safeStorage 凭据加密（不可用时仅驻留内存）、首次安装引导
  （含真实「测试连接」与模型列表）、ClassRoom 四步对话式引导运行器（可中断续接）。
- P2：AI 服务窗（置顶输入框、`/` 与 `@` 浮层、状态点）、右侧提示条（悬停展开面板、
  状态灯、模式与最近消息）、完整对话窗（Markdown 渲染、流式输出、历史/工具卡片占位）、
  小 AI 交互窗；迷你窗与交互窗互斥、隐藏服务窗连带隐藏迷你窗、窗口位置跨启动记忆。
- P3 前置：OpenAI 兼容 Provider（SSE 流式、超时、指数退避、AbortSignal）、SKILL.md 解析
  与注册表（3 个内置技能）、工具注册表骨架、`chat:send` → `chat:event` IPC 契约与
  占位 AgentHost（返回真实感知摘要 + 下一阶段说明）。
- P3：**Agent 内核完整落地**（`packages/agent-core`）——  `session`（会话持久化 `userData/sessions/*.json`、原子写 + 防抖、损坏备份重建、字符预算截断且不拆散工具调用对）、
  `loop`（工具调用循环，轮次上限按 `agent.loop.maxRounds` 配置、默认 32、同轮工具顺序执行、失败回填不中断、abort 贯穿）、
  `context`（系统提示词组装：人设 / 模式 / 感知 / Skill / 工具 / 安全规则）、
  `skills/bridge`（`use_skill` 注入技能正文，**不执行脚本**；支持 `/skill`、`@skill` 显式调用）、
  `mcp`（自研最小 JSON-RPC 客户端 + stdio `Content-Length` 分帧 + streamable-http、`McpClientHub`
  多连接管理、`mcp.<server>.<tool>` 注册、失败降级为状态灯、`lazyConnect` 策略）、
  `host`（`KernelAgentHost`：会话装配、显式技能注入、事件映射、`E_NO_MODEL` / `E_BUSY` 降级）。
  渲染层接入真实流式回复、工具执行卡片（运行中/成功/失败）与会话历史水合（`chat:history`）；
  设置页 MCP 状态灯接入 `mcp:status` / `mcp:statusChanged`。
- P5 前置：时间/电源/网络感知采集，缺失项降级为 `unknown`。

**验证方式（v0.3.0 快照）**：`pnpm test`（当时 2435 项单测）、`pnpm verify`（26 项真实磁盘验收）、
`AURORA_SMOKE=1 pnpm dev`（当时 183 项真实 Electron + preload + IPC 链路断言；使用临时 userData
与本地假 LLM 桩服务，**离线可跑**；含实时投放文件触发的分类管线与课前提醒端到端断言）。

**当前基线（2026-10-30 实测）**：`pnpm test` 2930 项 / 204 个文件；`pnpm verify` 26 项；
冒烟 266 条断言；截图 113 条 checks；Center `verify:web` 106 条。

依赖关系：P0 → P1 → P2、P3 可并行 → P4（依赖 P2+P3）→ P5 → P6。P4 与 P5 部分可并行（分类管线 vs 感知采集互不依赖）。

## 2. 阶段明细与验收

### P0 · 项目初始化

- monorepo 骨架（pnpm workspace + electron-vite + Vue 3 + TS strict）
- 可运行空壳：托盘图标 + 一个测试窗口
- ESLint / Prettier / commitlint、vitest 基线、GitHub Actions（lint / typecheck / test / build）
- **验收**：`pnpm dev` 出现托盘与窗口；CI 全绿。

### P1 · 基础壳与设置（v0.1.0）

- 托盘菜单：显示服务窗 / 打开对话 / 设置 / 退出
- 设置窗口：常规页、AI 模型页（baseURL / API key / 模型名、测试连接）、模式选择页
- 配置 store：Schema、链式迁移、safeStorage 加密凭据（见 08）
- **首次安装引导**：欢迎 → AI 模型配置（必填）→ 模式选择 → 完成（见 08 §3）
- 单实例锁；开机自启（P1）
- **验收**：全新环境走完引导 → 配置落盘 → 重启保留；API key 加密存储；无模型配置时主功能不可用并提示。
- **实现说明（v0.1.0）**：
  - 配置层位于 `packages/shared`（`SettingsStore` + `config/schema.ts` + `config/migrations.ts`），
    主进程注入 Electron `safeStorage` 与 `userData`；safeStorage 不可用时凭据只驻留内存并显式告警。
  - 「测试连接」在设置页与引导窗均可触发：主进程解密凭据后调用 `@aurora/agent-core` 的
    `OpenAiCompatProvider`（先 `GET /models`，404/405 时退化为最小 chat 探测）。
  - 引导为「向导 + 表单」；ClassRoom 模式内的对话式引导由 `packages/modes` 的
    `GuideRunner`（四步、可中断续接）驱动。
  - 「开机自启」已实际生效：主进程用 `app.getLoginItemSettings()` / `setLoginItemSettings()`
    同步注册表项（幂等，仅状态不一致时写入）。
  - 「全局快捷键 `Alt+Space`」目前**仅保存配置值**，尚未注册系统级热键
    （`globalShortcut` 与冲突检测归入 P2 一并落地）；「系统通知」与「点击通知打开文件夹」
    的载体已按 P4 分类管线预留，当前只写日志。

### P2 · 通用交互 UI（v0.2.0）

- AI 服务窗：置顶输入框、`/` 快捷指令、点击拉起迷你窗
- 右侧提示条：贴边、状态灯、点击滑出 AI 交互窗（含展开动画）
- AI 交互窗口：Markdown / 代码渲染、流式输出、会话历史
- 小 AI 交互窗口：精简对话、与服务窗共享“快速会话”
- 窗口间状态机（服务窗 ↔ 迷你窗 ↔ 交互窗）、多显示器位置记忆（P1）
- **验收**：三种入口均可发起并完成一轮 mock 对话；窗口行为符合 07 规格。
- **实现说明（v0.3.0）**：四种窗口外壳 + 状态机 + 位置记忆（v0.1.0）；
  `/` 与 `@` 浮层已可用（`/chat`、`/mini`、`/settings`、`/hide`、`/clear`）。
  对话已是**真实模型流式回复**（P3 接入），并渲染工具执行卡片、挂载时经
  `chat:history` 水合历史；事件按 `sessionId` + `requestId` 双重过滤，避免
  「快速会话」在服务窗与迷你窗之间串窗。
  - **preload 约束（重要）**：preload 运行在 `sandbox: true` 的渲染进程里，
    既无 Node 能力也**无法解析 pnpm 工作区包**，因此必须是自包含产物——只
    `require('electron')` 加字面量通道表（`src/preload/channels.ts`，由类型
    断言与 `@aurora/shared` 的 `IPC` 双向对齐）。主进程则可内联工作区包
    （它们是纯 ESM，CJS `require()` 会抛 `ERR_REQUIRE_ESM`）。
  - 渲染层只允许 `import type`（或经 `@aurora/shared/browser` 引入纯常量），
    否则会把 `node:fs` 拉进浏览器 bundle 导致构建失败。

### P3 · Agent 内核（v0.3.0）

- LLM Provider 抽象 + OpenAI 兼容实现 + 流式 + 重试超时
- 会话管理：各窗口独立会话、历史持久化
- 工具调用循环（function calling / 结构化输出，见 06 §5）
- Skill 系统：注册表、匹配、内置 2～3 个示例 Skill
- MCP 客户端：stdio / http、设置页管理、工具注册
- **验收**：AI 可实际调用 Skill 与 MCP 工具完成任务；MCP 连接失败不阻塞主流程。
- **已完成前置（v0.1.0）**：`LlmProvider` 抽象与 `OpenAiCompatProvider`（流式 SSE、
  超时、指数退避、AbortSignal）；`SkillsRegistry` 扫描内置/用户 SKILL.md（含 3 个内置技能）；
  `ToolRegistry` 骨架（含 MCP 优先的同名冲突策略）；`chat:send` → `chat:event` IPC 契约。
- **实现说明（v0.3.0）**：`session` / `loop` / `context` / `mcp` / `host` 全部落地，
  占位 `PlaceholderAgentHost` 已由 `KernelAgentHost` + `DesktopAgentHost` 替换（渲染层契约不变）。
  详见「已完成范围」中的 P3 条目与 06 文档各节标注的 v1 / P3 范围。
  - **验收状态**：`AURORA_SMOKE=1 pnpm dev` 用本地假 LLM 桩服务端到端验证了
    「模型 → `use_skill` → 工具结果回填 → 最终回复 → 会话持久化 → 历史水合」全链路；
    MCP 路径由单测用真实子进程假 MCP server 覆盖（stdio 与
    streamable-http 两种传输）。
  - **已知限制**：MCP HTTP 传输暂不支持自定义鉴权头（凭据仅经 stdio `env` 注入）；
    敏感工具的用户确认交互归 P5（P3 仅标记 `sensitivity` 并日志留痕，且不执行任何 Skill 脚本）。

### P4 · 模式系统 + ClassRoom Mode（v0.4.0）

- ModeManager + `IMode` 框架 + 模式切换事件（见 05 §1）
- 智慧感知文件夹：配置、chokidar 监听、稳定判定、分类队列
- 分类管线：内容提取（utilityProcess）→ LLM 分类 → 科目映射 → 移动 + 通知 + 分类流水（见 05 §3）
- 分类历史 / 规则缓存；失败兜底“待分类”文件夹
- 对话式引导：切换到 ClassRoom Mode 后 AI 主动引导配置
- **验收**：新文件入感知文件夹 30s 内正确归类；常见文档分类准确率 ≥ 90%；引导流程可完整走通并可续接。
- **已完成前置（v0.1.0）**：`ModeManager` + `IMode` 框架 + 模式切换事件（含失败回滚）；
  ClassRoom 完整模式实现（激活时创建感知文件夹与科目文件夹、系统提示词片段、就绪度校验）；
  `GuideRunner` 四步对话式引导（校验、写配置、可中断续接、重置引导）；
  Work 占位模式（Code Mode 已于 v45 删除）。
- **实现说明（v0.4.0）**：
  - **监听与稳定判定**：`main/file-watcher.ts`（chokidar，`depth: 0` + `awaitWriteFinish` + 忽略规则 +
    **抑制集**（分类落盘后由 `classification.ts` 经 `suppressPath` 回调登记目标路径）+
    **监听代次**（`stop()` / 换目录后旧 watcher 的迟到事件一律丢弃））。
    `ignoreInitial: false`——启动前已在文件夹里的文件同样归类。
    另有**根目录守卫**：目标目录解析后等于感知文件夹本身时（`folder` 配成 `"."`、`"./"`、`"a/.."`
    等）拒绝移动，否则同目录 rename 会触发新的 add 事件形成无限重分类（见
    `classify/paths.ts` 的 `resolvesToWatchRoot`）。
  - **提取**：`main/extract.ts`（纯逻辑）+ `extract-worker.ts`（**utilityProcess** 第二个构建入口）
    + `extract-pool.ts`（懒启动 / 15s 超时 / 崩溃重启）。用 **officeparser@7.8.0** 解析
    pdf / docx / pptx / xlsx / odt / rtf / epub；txt / md / csv 自读（UTF-8 / UTF-16 / GBK 嗅探）；
    图片给尺寸、压缩包给条目清单；证据按字节 head 70% + tail 30% 截断至 8KB。
    **提取失败一律降级为「文件名证据」，不中断管线。**
  - **⚠ 父子进程消息形状不对称（踩过的坑）**：Electron `utilityProcess` 的
    `message` 形状两侧不同——子进程 → 父进程是**裸 payload**，父进程 → 子进程才包在
    `{ data, ports }` 里。因此主进程侧**不能**照抄子进程的 `message.data`，
    否则每次提取都会静默等到 15s 超时并降级（表现为"分类结果总是只用文件名"，
    且日志里满是 `内容提取超时`）。`extract-pool.ts` 的 `unwrapChildMessage`
    同时兼容两种形状，并配有 `extract-pool.test.ts` 按**真实裸 payload** 回包做回归。
  - **分类**：规则优先（科目名 0.95 > 关键词 0.92 > 用户修正沉淀 0.90，不同科目并列时放弃交给模型
    → 省 token 且不误判），未命中才走 LLM 结构化输出（`response_format: json_object`，
    解析失败降温度重试一次）；低于阈值进「待分类」。**无可用模型时在提取之前就兜底**。
  - **落盘**：`rename` 优先、失败回退 `copy` + 大小校验后删源、重名加 ` (1)`；
    `classification.autoMove=false` 时只记流水不动文件。
  - **流水**：`userData/classification.json`（`ClassificationHistory`，上限 500 条、原子写 + 防抖 +
    损坏重建 + 写盘串行化）；**规则缓存不单独持久化**，启动时由用户修正记录重建。
  - **通知**：`NotificationService` 落地真实系统通知（分类完成 → 点击打开科目目录；
    兜底 → 点击打开「待分类」目录），3s 去重、不可用降级为日志。
  - **UI**：交互窗「分类流水」可折叠区块（水合 + 实时推送），支持就地修正与打开所在文件夹；
    设置页新增完整 ClassRoom 区（感知文件夹 / 科目增删改 + 关键词 / 课程表编辑 / 分类行为 / 流水）。
  - **已验证**：`AURORA_SMOKE=1 pnpm dev` 用**实时投放文件**（经自测专用通道写入感知文件夹）验证
    真实 `chokidar add` → 规则命中 → 移动 → 通知 → 事件推送全链路，并覆盖
    「低置信 → 待分类（含落盘目录断言）」「用户修正 → 沉淀规则 → 同类文件跳过模型」两条分支。
    **提取失败只降级不中断**由单测覆盖（`extract.test.ts` / `extract-pool.test.ts`）。
  - **已知限制**：`classification.autoMove=false`（或移动失败）时，停留在感知文件夹根的文件
    会在**每次监听重建**（模式切换 / 感知文件夹变更）时被重新处理，产生重复流水与通知；
    尚未按 (路径, 大小, 修改时间) 去重。

### P5 · 系统感知与主动引导（v0.5.0）

- 感知采集：时间 / 电源 / 网络 / 前台窗口 / 手动课程表（见 06 §8）
- 上下文注入：感知摘要进入系统提示词
- 主动触发器：模式引导提醒、分类完成通知、课前 5 分钟提醒并打开科目文件夹
- **验收**：询问“我电脑现在什么状态”时 AI 引用实时感知数据；课前提醒按课程表触发且打开对应科目文件夹。
- **已完成前置（v0.1.0）**：时间/星期、电源、网络连通性采集（`systeminfo` + DNS 探测，
  缺失项统一降级 `unknown`）；感知摘要已进入占位回复文本与设置页预览。
- **实现说明（v0.5.0）**：
  - **感知扩展**：前台窗口 / 应用（PowerShell 内联探针 `GetForegroundWindow` + `GetWindowTextW`
    + 进程名，5s 轮询，中文标题正常）、主显示器（Electron `screen`，注入式采集器）、
    今日课程（`IScheduleProvider`）。`summary()` 按**实际采集结果**增删 `unknown`，
    任一采集项失败都降级为 `unknown` 且不抛错（ADR-007）；`contextSummary()` 增加
    「当前前台 / 显示器 / 今日课程」，随既有 `perceptionSummary` 路径进入系统提示词。
    **未引入 active-win**（原生模块 + 杀软误报），见 03 §ADR-007。
  - **课程表**：`main/schedule.ts` —— `IScheduleProvider`（`manual` 完整 + `classisland` 占位）、
    `parseClock` / `lessonKey` / `preClassTrigger`（窗口判定、跨天、去重、**启动补偿**）/
    `needsNextDayLessons`。
  - **课前提醒**：`main/pre-class-reminder.ts` —— 30s tick，命中后发系统通知并打开科目文件夹；
    先记 `firedKeys` 再执行副作用（失败不刷屏）；受 `preClassReminder` 开关与勿扰时段约束；
    **每次检查重新解析 provider**，设置页改完课程表即时生效（无需重启）。
  - **主动引导**：`main/proactive.ts` —— `ProactiveScheduler` + 纯函数 `isQuietHour`（支持跨天）；
    勿扰时段直接拒绝，确认超时 60s 按拒绝处理，`rejectAll` 用于会话取消 / 退出。
  - **敏感工具确认（原 P3 遗留）**：`AgentLoopOptions.confirmTool` 钩子落地——
    `sensitivity === 'confirm'` 的工具（含全部 MCP 工具）执行前经 `ProactiveScheduler` 请求确认，
    拒绝 / 超时一律**不执行**并以「用户拒绝执行」文本回填模型，循环继续；
    确认链路自身抛错时同样不执行，回填文本为「用户确认流程异常，已取消执行：…」；
    渲染层确认卡片带倒计时。未注入钩子时保持 P3 行为（不拦截、只留痕）。
    设置项 `advanced.confirmSensitiveTools` 可整体关闭（每次调用即时判断）。
  - **验证**：`AURORA_SMOKE=1 pnpm dev` 断言感知含前台窗口 / 显示器 / 课程表，
    以及课前提醒真实触发并指向正确科目目录（自测下「打开文件夹」换成回执，不弹资源管理器）。

### P6 · 打磨与发布（v1.0.0）

- electron-builder NSIS 安装包、图标 / 品牌、版本信息、数字签名评估
- 日志轮转与本地错误记录；启动时间与内存优化
- 用户文档（快速上手）、隐私说明（凭据仅本机加密存储）
- **验收**：全新 Windows 10/11 机器上“安装 → 引导 → 核心链路”全通，无崩溃。
- **实现说明（v0.3.0）**：
  - **打包已落地**：`apps/desktop/electron-builder.yml`（Windows x64 + NSIS，非 oneClick），
    产物 `Aurora-Setup-<version>.exe` + `latest.yml` + `*.blockmap`；
    `extraResources` 把内置 `skills/` 放到 `resources/skills`；
    设计稿 `scripts/assets/aurora-icon.png`，`scripts/generate-icons.mjs` 先居中裁成正方形、
    再套透明圆角矩形蒙版，直接产出 `icon.ico`（多尺寸，7 个条目）与各尺寸 PNG，
    另派生无底透明品牌标供主界面空态使用；打包不再依赖 winCodeSign 工具链。
  - **自动更新已落地（原 P7 项，随 P6 一起做）**：主进程 `UpdateService` 状态机 +
    electron-updater 适配层，设置页「更新」区与托盘入口；更新源为**开源仓库自身的 Releases**，
    客户端不携带任何凭证（docs/09 §1）。
  - **发布流程**：`pnpm release`（本地，构建→打包→校验→打 tag→可选上传）与
    `.github/workflows/release.yml`（云端打包发布，**按需手动触发**；使用 workflow
    自带的 `GITHUB_TOKEN`，配好 Center 密码后可恢复 `v*` tag 自动触发）。
  - **不签名**（用户决策）：`win.signExecutable: false`（只跳签名，保留 exe 图标 /
    版本资源编辑），首装会出现 SmartScreen「未知发行者」提示，用户操作说明见
    docs/09 §4；接入证书时去掉该字段即可。
  - **已验证**：`pnpm verify:release`（产物 14 项，含 sha512/size 与实际文件一致性）+
    `pnpm verify:update`（**启动已打包应用对着本地更新源真的发现新版本**，5 项）。
  - **待做**：代码签名证书、启动耗时 / 内存优化。
  - **已完成（P6+ 里程碑）**：日志轮转（`main/logger.ts`，按天写 + 保留 7 天）、
    用户文档与隐私说明（[10](./10-user-guide.md) / [11](./11-privacy.md)）。

### P6+ · 补齐「假开关」与体验缺口

P6+ 的重点不是新增大功能，而是**把"设置里能改、运行时没人消费"的配置真正接上**，
并把 ClassIsland 联动（原 P7 项）提前落地。

- **接线修复**（每一项此前都是死配置 / 死通道）：
  - `general.hotkey`：真的注册全局快捷键（`main/hotkey.ts`），含格式校验（拒绝无修饰键的裸按键）、
    冲突检测与可操作文案（`Alt+Space` 是 Windows 系统窗口菜单键，被占用属预期路径）、
    运行时可改绑、退出时注销；设置页显示**真实注册状态**而非期望值。
  - `advanced.proxy`：真的接入网络栈（`main/net.ts`）—— `session.setProxy` 统一生效，
    出网改用 Electron `net.fetch`（走 Chromium 网络栈）并保留 `globalThis.fetch` 回落；
    注入到 LLM provider、MCP HTTP 传输与「测试连接」，改完即时生效（含关闭残留连接）。
  - `advanced.logLevel`：`FileLogger` 级别改为**共享可变引用**，热改后整棵日志树同步生效
    （此前是构造期快照，改级别对已存在的子 logger 无效）。
  - `skills.userDir`：抽出 `SkillsService`（`main/skills.ts`）按设置解析用户技能目录并支持重扫，
    新增 `skills:rescan` / `skills:status`；设置页可填自定义目录并看到生效路径与解析告警。
  - `general.edgeBar.opacity` / `general.edgeBar.quietHours`：透明度即时应用；
    提示条有**独立的**勿扰时段（`main/edge-bar-scheduler.ts`），与 `advanced.quietHours`
    （管主动打扰）职责分离。
  - `app:openLogs`：补齐 handler（此前只有通道常量与 preload 镜像，调用会挂起）。
- **ClassIsland 联动**（详见 [05 §3.4](./05-mode-system.md)）：新增 `main/classisland.ts`
  （契约解析 + provider，任何失败降级为空课表并记告警）、`classisland:status` / `classisland:test`
  通道、设置页「数据来源 / 端点 / 超时 + 测试连接」；配置 Schema → **v3**；
  随仓库附带桥接插件源码 `integrations/classisland-bridge/`。
- **桥接插件实测**：`integrations/classisland-bridge` 用 ClassIsland **2.1.0.1** 的真实程序集
  编译通过，并装入 ClassIsland 实跑 —— 日志确认插件被加载、写出了符合契约的 `schedule.json`，
  Aurora 侧解析该真实文件零告警。修掉了一批「凭文档写、实际不存在」的 API 误用
  （`PluginBase.OnStartup/OnShutdown` 不存在、`AppBase.Services` 不存在、
  `TimeLayout.LayoutItems` 实为 `Layouts`）。CI 仍不编译该插件（无 .NET SDK）。
- **体验补齐**：对话窗多会话列表与切换（`chat:sessions` / `chat:newSession`）、
  附件拖拽发送（preload `webUtils.getPathForFile` + 复用现有提取器）、
  `autoMove=false` 时按 `(路径, 大小, 修改时间)` 去重、
  长上下文摘要压缩（`compressHistory`，无 summarizer / 失败时退回纯截断）。
- **验证**：新增约 80 条单测（快捷键、代理归一、日志热改、Skill 目录、提示条勿扰、
  分类去重、摘要压缩含回落、ClassIsland 解析与降级、会话列表）；
  `AURORA_SMOKE` 扩展为走**真实桥接文件**驱动课前提醒，并覆盖快捷键状态、Skill 重扫、
  会话列表、日志目录通道。

### P6++ · 电脑操控与模型思考等级

本轮的重点是让内核第一次具备**真实操作本机**的能力（终端 / 文件 / 打开路径），
并把「思考等级」这一模型参数接到端到端。真实系统调用**全部落在主进程**，内核只认注入的端口。

- **模型思考等级**：设置页「AI 模型」每个 provider 的「高级参数与连接测试」新增「思考等级」
  （`auto` / `low` / `medium` / `high`），端到端下发为请求体的 `reasoning_effort`；
  `auto`（默认）**不下发该字段**，以兼容不认该参数的厂商。配置在
  `llm.providers.<id>.reasoningEffort`。
- **终端与文件操控工具**（配置在 `agent.tools.*`）：
  - `run_command`（PowerShell，`sensitivity: confirm`）；
  - `read_file`（`safe`）、`write_file`（`confirm`）；
  - `list_dir`（`safe`）、`open_path`（用系统默认程序打开，`confirm`）。
  - 超时按**进程树**终止；输出按 head 60% + tail 40% 截断；**不做命令黑名单**。
- **「电脑操控」设置页 + 全套安全边界**（侧栏第 7 项）：总开关 / 工作目录 / 终端 / 文件 / 打开
  分开关，改完**立即生效**（无需重启）；敏感工具逐次确认（60s 不响应、勿扰时段一律按拒绝处理）；
  关闭 `advanced.confirmSensitiveTools` 后不再逐次询问（能力等同用户自己敲同样的命令）。
  配置 Schema 升到 **v5**（`v4 → v5` 迁移补齐新字段，幂等且不覆盖用户已写值）。
  关键字段：`agent.tools.enabled`、`agent.tools.workspaceDir`、
  `agent.tools.terminal.{enabled,timeoutMs,maxOutputChars}`、
  `agent.tools.files.{enabled,maxReadBytes}`、`agent.tools.open.enabled`。
- **截图已由 `screenshot` 工具落地**（受模型 `vision` 门控，与本节的电脑操控工具不同族，见 06 §25）。
- **鼠标键盘 / 窗口 / UI Automation 模拟已由 Computer Use 落地**（v39 开发中，用户显式授权 +
  多模态模型门控，见 06 §28）；**仍属后续范围**（**未实现**）：录屏、持久交互式 shell、命令黑名单、
  Work Mode 后续能力、Anthropic 等非 OpenAI 兼容协议。
- **验证**：`pnpm typecheck && pnpm test && pnpm build` 全绿（用例数随轮次变动，以实际输出为准）；
  `AURORA_SMOKE=1 pnpm dev` 新增「电脑操控」四条断言；`AURORA_CAPTURE` 18 张 PNG、无 FAIL。

### v0.2.0 · Aurora Center 与 Agent 能力增强（docs/12）

设计定稿于 [12 分册](./12-aurora-center.md)。两块内容：

**A. Aurora Center（网页控制中心）**

- **服务器**（`packages/center`，纯 Node 跨端 Windows/Linux）：单端口 HTTP+WS ——
  REST（登录 / 客户端 / 令牌 / 管理员 / 文件下载）、客户端 WS（Bearer 配对令牌 +
  hello 握手）、网页 WS（`?token=`）、流式文件上传、SPA 静态服务。
  鉴权：用户 scrypt 口令、配对令牌（SHA-256 落库、明文只现一次、一令牌一机）、
  网页会话令牌（内存 7 天）。管理员可见并可控制**全部**客户端（跨属主），
  用户只见自己的；`aurora-center` CLI（init / start / users / token / status /
  update / version）一键开服与 npm 通道自更新。
- **Web UI**（Apple 风格 SPA，`packages/center/web` → `dist-web`）：登录、
  客户端列表 + 远程会话（正文流式 / 思考折叠 / 工具卡 / 文件下载条）、
  管理员页（用户 / 配对令牌 / 全部客户端）。
- **客户端连接器**（`apps/desktop/src/main/center/`）：出站 WS + 指数退避重连 +
  心跳；远程会话走与 `chat:send` **同一条** `agent.send()` 通路（`origin: 'center'`，
  会话 id `center-*` 前缀）；远程配置走客户端侧**白名单**（模式切换 + agent 工具
  开关，`agent.permissionMode` / `allowPatterns` 刻意不在白名单内）；三个
  `allow*` 开关是命令类别的本机最终闸门。
- **Center 工具组**（`center_status` / `center_send_file`）：`center.enabled` 且
  serverUrl 非空才注册；`center_send_file` 逐次确认、走 `/api/ingest/files` 上传。
- **配置**：`center` 分组（CONFIG_VERSION 16，v15→v16 迁移）；`center.*` 整组
  只读前缀（连接目标是外发通道）；`center.token` 凭据链与 apiKey 同款 5 处。

**B. Agent 能力增强**

- **create_skill**：内置技能 `skills/create-skill/`——用户经对话创建自己的技能
  （收集名称 / 触发场景 / 正文 → 按内置同款 frontmatter 写入用户技能目录）；
  `SkillsService` 对技能目录挂 `fs.watch`（防抖 500ms）**自动重扫**，写完即生效。
- **模式能力对齐**（docs/05 §6）：模式差异只允许出现在「自主感知」与「特化功能」
  两处，工具集全模式一致；`packages/modes/src/capabilities.ts` 导出
  `MODE_CAPABILITY_MATRIX` 并由回归测试钉住。

验证口径：`packages/center` 26 用例（auth / hub 路由与越权 / 真实 HTTP+WS 端到端）；
desktop `main/center` 22 用例（连接状态机 / 命令闸门 / 会话桥 / 白名单）；CLI 与
真实服务器冒烟（init → start → 登录 → 建令牌 → 静态页 200）。

### P7 · 后期（预留，见 05 §4）

- Work Mode 功能深化（Code Mode 已于 v45 删除）
- ~~ClassIsland 联动（课程表自动获取）~~ —— **已于 P6+ 里程碑完成**（桥接 v3 见 05 §3.4）
- ~~终端 / 文件 / 打开路径操控工具~~ —— **已于 P6++ 里程碑完成**（见 P6++）；
  ~~截图~~ —— **已由 `screenshot` 工具落地**（受模型 vision 门控，见 06 §25）；
  鼠标键盘模拟、录屏、持久交互式 shell、命令黑名单仍未做
- 多语言、macOS / Linux 评估、ARM64 / 便携版

## 3. 需求 → 阶段映射（可追溯性）

| 需求条目（历史） | 落点阶段 | 优先级 |
|---|---|---|
| 系统托盘常驻 + 点击显示设置等按钮 | P1 | P0 |
| 第一次安装时要求用户填写 AI 模型 | P1 | P0 |
| 设置中从三种模式中选择，选择后 AI 主动引导设置 | P1 / P4 / P5 | P0 |
| 顶置“AI 服务窗”，初期为输入框形式 | P2 | P0 |
| 桌面右侧提示条，点击拉出完整 AI 交互窗口 | P2 | P0 |
| 点击顶置服务窗拉起小 AI 交互窗口 | P2 | P0 |
| Skill 功能 | P3 | P0 |
| MCP 功能 | P3 | P0 |
| 自感知 Agent、实时感知系统状态的接口 | P5 | P0 |
| ClassRoom：智慧感知文件夹拖入新文件 → 智能分析 → 自动分类 | P4 | P0 |
| ClassRoom：选择模式后对话式主动引导设置 | P4 | P0 |
| 每科目上课前自动打开对应科目文件夹 | P5（手动课程表）/ **P6+（ClassIsland 联动，已完成）** | P1 / P2 |
| Work Mode（后期；Code Mode 已于 v45 删除） | P4 定义接口，P7 初步实装 | P2 |

## 4. 主要风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| LLM 分类准确率不达标 | 核心卖点受损 | 科目关键词 + 结构化输出 + 置信度阈值 + “待分类”兜底；规则缓存沉淀；支持用户修正反哺 |
| API 成本失控 | 持续费用 | 内容证据截断（上限 8KB）、规则缓存命中跳过 LLM、分类并发与频控 |
| 大文件 / 特殊格式解析失败 | 分类失败 | 失败兜底“待分类”+ 通知；解析走子进程防卡死；OCR 设为 P1 可选 |
| Windows 前台窗口获取兼容性差 | 感知能力打折 | active-win 为主 + PowerShell 回退；感知缺失降级为“未知”不报错 |
| Electron 常驻内存 / 启动慢 | 体验差 | 窗口按需创建、utilityProcess 隔离、启动仅加载托盘 |

## 5. 变更记录（追加）

- **2026-09（前端刷新）**：移除「AI 悬浮窗」（`service-dock`）——渲染层入口、主进程窗口规格与几何、
  IPC 通道、托盘 / 快捷键 / 启动接线一并删除，配置迁移到 **v4**（`v3 → v4` 移除
  `general.windowState['service-dock']`）。**提示条成为唯一常驻入口**：悬停展开面板、点击呼出完整交互窗，
  迷你窗改为锚定提示条左侧（提示条不可用时回落工作区右下角）。
  上述历史阶段行的描述（P2 等）保持当时原样，实际能力以本节与 07 / 08 为准。
- **2026-10（窗口 UX 修复 / 配置 v6）**：**删除独立小窗**（`mini-chat`）——渲染层 `renderer/mini-chat/`
  入口、主进程窗口规格与几何、`window:showMiniChat` IPC 通道、`WINDOW_NAMES` 与配置 key 一并移除；
  交互窗标题栏「收起」改为**直接隐藏窗口**（正在进行的流式回复不中止，不再拉起小窗）；
  「快速会话」（`sessionId = quick`）与历史会话列表并入交互窗侧栏，侧栏为「快速 / 会话」双栏；
  提示条面板操作入口由 4 个减为 **3 个**（打开对话窗口 / 设置 / 隐藏提示条）。
  配置迁移到 **v6**（`v5 → v6` 移除 `general.windowState['mini-chat']`）；截图清单去掉 `mini-chat.png`，
  新增交互窗 `chat-collapse.png` 探针（钉住「收起后窗口隐藏、`primary === null`」）。
  上述历史阶段行的描述（P2 等）保持当时原样，实际能力以本节与 07 / 08 为准。
- **2026-09（工具面扩充 + prompt caching / 配置 v12）**：电脑操控工具由 5 个扩到 **8 个**，
  内核第一次具备「改代码」的能力；同时把系统提示词与工具数组做成可复用前缀（对齐 opencode 的
  工具提示词契约，**只借用文本约定、不缝合它的代码**，对照表见 [06 §20](./06-agent-core.md)）。
  - **三条新工具**（`agent.tools.enabled` 总开关之下，各自还有子开关）：
    `edit_file`（**精确局部替换**：改前必须先 `read_file` 过该文件、`oldString` 命中多处即拒绝、
    `replaceAll` 供全局改名、EOL 保真、混合行尾与孤立 `\r` 拒绝；`sensitivity: confirm`，
    随 `files.enabled`）、`grep`（正则搜内容，返回 `路径:行号: 命中行`）与 `glob`（按文件名模式
    找文件）——后两者是 `safe` 级只读工具，新增 `agent.tools.search.{enabled,maxResults}` 组
    （缺省开启 / 单次 200 条、上限 1000）。搜索走**自写递归遍历**（零新增依赖），
    默认跳过 `node_modules` / `.git` / `dist` 等 8 个目录、不跟随符号链接，
    并有文件数与字节数双重预算（2 万文件 / 64 MiB），**绝不无限遍历**。
  - **`read_file` 契约升级**：内容每行带 `<行号>: ` 前缀（行号 1 起始、相对文件开头），
    新增 `offset`（1 起始）与 `limit`（缺省 2000、上限 5000）行窗口，单行超 2000 字符截断；
    关闭「只能读文件开头」的缺口 —— 大文件后半段现在读得到；超过 16 MiB 的文件只解析开头
    并提示改用 `grep` 定位。
  - **`run_command` 免确认命令模式**（`agent.tools.terminal.allowPatterns`，缺省空数组 =
    行为与从前完全一致）：glob **全串**匹配、大小写不敏感的**命令白名单**，命中即跳过确认卡片，
    但**仍写 `info` 级审计日志**。模式只允许字面字符 + `*` + `?`，含花括号（`{a,*}` 这类能
    编译成「放行全部」的绕过写法）或纯通配一律拒绝 —— **Schema 与匹配器双层拒绝**。
    该字段属 `SETTINGS_READONLY_PREFIXES`（AI 的 `set_setting` 一律拒绝，防自我提权），
    只能由用户在设置页维护。定位是「**减少打扰**」，**不是安全加固**（详见
    [06 §11.7](./06-agent-core.md)）。
  - **prompt caching：前缀稳定化 + 命中观测**：系统提示词改成「**静态在前、易变在后**」
    （易变三节 = 更早对话的摘要 / 当前任务清单 / 系统状态一律排末尾），
    `ToolRegistry.toLlmTools()` 按工具名**字典序**返回（`agentLoop` 与 `agentHost` 共用这一份
    有序清单），于是同一会话连续两轮的请求前缀逐字节相同；`TokenUsage` 新增 `cachedTokens`，
    认 `prompt_tokens_details.cached_tokens`（OpenAI 形态）与 `prompt_cache_hit_tokens`
    （DeepSeek 形态），在对话窗「上下文详解」条展示最近一轮的命中量与占比（缺省时整段不渲染）。
    **不引入显式 `cache_control`、不加任何配置字段**（见 [06 §21](./06-agent-core.md)）。
  - **配置 Schema → v12**：`v11 → v12` 迁移补齐 `agent.tools.search.*` 与
    `agent.tools.terminal.allowPatterns`（幂等、不覆盖用户已写值）；
    设置页「智能与工具」页新增「文件检索」与「免确认命令模式」两栏。
  - **验证**：`pnpm test` 72 文件 / **1292** 用例全绿（含 glob 模式编译器、`edit_file` 的 EOL
    保真与唯一性拒绝、免确认匹配器的花括号绕过负例、缓存命中的两种字段名解析、系统提示词的
    公共前缀断言）；`AURORA_SMOKE` **146/146 passed**（三条本轮新增断言：两轮系统提示词静态
    前缀逐字节相同、两轮 `tools` 顺序相同且已排序、`usage` 事件带 `cachedTokens=512`）；
    `AURORA_CAPTURE` 48 张 PNG / 48 条 checks / 0 FAIL。
  - **明确不做**：`apply_patch`、LSP 诊断与符号检索、git snapshot / revert、doom-loop 检测、
    显式 `cache_control`、命令黑名单、权限模型整体重构、Anthropic 原生协议。
- **2026-09-26（Agent 生产化主线：项目机制 + 三档权限 + 写前快照 + Task/Job 续跑 / 配置 v15）**：
  这一轮把 Agent 从「能改代码」推到「可托付地跑长任务」——**知道自己工作在哪个项目、按用户选的档位动手、
  改动前留底、跑到一半停下还能接着跑**；配置 Schema **v12 → v15**（三条迁移
  `v12 → v13` / `v13 → v14` / `v14 → v15`）。
  - **项目机制（v13）**：顶层新增 `projects` 分组（`current` / `list[{id,name,root}]` /
    `maxAgentsBytes: 32768`）。当前项目同时决定**项目根**与**项目级约定注入** ——
    从**项目根到当前工作目录逐层**收集 `AGENTS.md`（同目录 `AGENTS.override.md` 优先），
    作为系统提示词的「项目约定」小节注入（在静态段之后、系统状态之前，见
    [06 §5.1 / §21.1](./06-agent-core.md)），单次收集上限 **24 层 / 32 KiB**、超限截断并标注。
    设置页新增「项目」区组、右栏新增「当前项目」卡（项目根不可用时标红并给「重新选择目录」）。
    `openPath` 新增 `kind: 'project'`（`kind: 'workspace'` 打开的是 `agent.tools.workspaceDir`，
    不是项目根，两者别混）。
  - **三档权限（v13，`agent.permissionMode ∈ {readonly, confirm, auto}`，默认 `auto` —— 2026-09-29
    起出厂即完全权限）**：
    `readonly` 档**根本不注册**写入 / 执行类工具（含 `todo_write`，保留 `todo_read`），
    因此不是"注册后再拒绝"；`confirm` 档恢复旧 auto 语义（根内直接执行、越界确认；
    无项目直接放行）；
    `auto` 档为**完全权限**：所有敏感工具直接放行、不再弹确认卡（写 `info` 级审计日志）。
    老的 `advanced.confirmSensitiveTools === false` 由 `auto` 档承接（与默认档镜像，出厂同为 `false`），
    且 **`readonly` 优先于该布尔**。确认卡片新增第三键「本会话都允许」
    （会话 × 工具名，仅内存、不落盘）。项目根边界是**两层**：`auto` 档「要不要弹卡」用**字符串级
    判定**（含 `..` 段、取不到目标路径的工具一律按越界）；「能不能真碰」由主进程对已存在的最近
    父目录做 **realpath 前缀校验**（越界即 `E_PATH_OUTSIDE_WORKSPACE`），六个文件类入口与
    `run_command.cwd` 都走它。该边界**只在配置了当前项目时启用**（无项目时行为与 v12 之前一致）。
    `auto` 档下 `run_command` 命令串里出现绝对路径时一律回到确认卡片（见
    [06 §11.1 / §11.2 / §12.2](./06-agent-core.md)）。
  - **写前自动快照与一键回滚（v14，`agent.snapshots.*`）**：`write_file` / `edit_file` 落盘**之前**
    把原内容存进 `<userData>/backups/<sessionId>/`（一条一个 `<ISO 时间戳>-<8 位内容哈希>.snap`
    + `index.json`）；两层淘汰 —— 每文件环形保留 `keepPerFile`（默认 20）+ 目录总预算
    `totalBudgetBytes`（默认 200 MiB）；单份超 `maxSnapshotBytes`（默认 512 KiB）跳过，
    且**在工具结果里如实说明**。右栏「文件备份」卡可两段式回滚，**回滚本身也先留一份快照**
    （可再撤回），`exists:false` 的快照回滚 = 删除该文件（见 [06 §11.8](./06-agent-core.md)）。
  - **Task/Job 持久化与可续跑（v15，`agent.loop.*`）**：一次请求 = 一条 job，落在
    `<userData>/jobs/<sessionId>.json`，每轮结束落游标；轮次用尽 / token 预算触顶 → 落 `paused`
    并给出原因（`max-rounds` / `budget`）。右栏「任务」面板可看进度（第几轮 / token / 步骤 / 待办）
    并点「继续」**接着上次的进度跑**（**不重复落盘**那条用户消息）；
    `agent.loop = { maxRounds: 8, maxTotalTokens: 0(不限), autoContinueRounds: 2 }`，
    预算内的自动续轮次数**持久化**（重启不会重新获得额度）；
    **应用重启后 `paused` 的 job 仍在面板里，可直接继续**（见 [06 §4.1](./06-agent-core.md)）。
  - **顺带修掉的既有 bug**：`SessionStore` 与待办清单端口的「首读竞态」（并发首读拿到空快照、
    随后一次写入把磁盘历史整体覆盖）—— 改成 **in-flight promise 共享**并在读回时与在途写入合并。
  - **验证**：`pnpm typecheck` / `pnpm lint` / `pnpm format:check` / `pnpm build` / `pnpm verify`
    全绿（`verify` **26/26**，`version = 15`、`v0 → 当前版本` **15 条迁移**）；
    `pnpm test` **79 个文件 / 1496 个用例全绿**（本轮起点 72 文件 / 1307 用例）；
    `AURORA_SMOKE` **163/163 passed**，含六条跨特性集成断言（项目 `AGENTS.md` 进请求体且项目根
    **父目录**的不进 / `auto` 档根内写文件不弹卡且落盘且留快照 / `readonly` 档同一条提问写不动 /
    一键回滚还原且新增 `origin:'rollback'` 快照 / 事件类型白名单含新增的 `job` /
    为第二次启动留下 `paused` job）；`AURORA_CAPTURE` **53 张 PNG / 53 条 checks / 0 FAIL**
    （含 `chat-project-card.png` / `chat-permission-readonly.png` / `chat-snapshot-card.png` /
    `chat-job-panel.png` 与综合概览 `chat-agent-prod-overview.png`）。
  - **两次启动的续跑实测**：第一次启动留下 `paused`（游标 2、已完成步骤 2）→ 退出 →
    第二次启动读回同一条 job（`found=1 status=paused`）→ 继续后 `status=done`、
    `stepsDone 2→3`、`cursor 2→3`，会话里那条用户消息**仍只有一条**。
  - **明确未做**：**仍无 OS 级沙箱** —— 三档权限与项目根 realpath 前缀校验**不是**沙箱
    （没有作业对象 / 容器 / 受限令牌，`run_command` 仍是当前用户权限）；
    子代理能力加强**已于 v46 落地**（自定义子代理 / 预设 Searcher·Coder / 独立模型 /
    侧栏实时对话，见 [06 §19.6](./06-agent-core.md)）；上下文压缩修正**当时仍未开始**
    （已于 2026-12-23 完成，见文末阶段 1 记录）；
    Code Mode 已删除（v45）。
    （**多模态输入与 Responses API 已于 2026-10-01 落地**，见下方「2026-10-01 多模态与 Responses API 轮」。）
    另需说明：上面「第二次启动」的续跑验证走的是**自测专用开关**
    `AURORA_SMOKE_WORKSPACE` + `AURORA_SMOKE_PHASE=resume` 拉起的两次启动，
    它是验证手段，**不是面向用户的功能**——用户侧的正常用法是重启后在右栏「任务」面板点「继续」。

## 2026-10-01 多模态与 Responses API 轮（配置 Schema v22）

兑现路线图里最后两项「第二批」能力的**第一项**：让模型真正看得见图，并支持第二套接口协议。
逐条口径见 [06 §3.1 / §3.2](./06-agent-core.md)、[08 §1](./08-settings-onboarding.md)、
[07 §2.3](./07-ui-spec.md)。

- **多模态输入（图片进模型）**：
  - 内核线上形状 `ChatRequestMessage.images?: LlmImageInput[]`（`mimeType` + 裸 base64）；
    非空时请求体的 `content` 由字符串变成 **content parts 数组**（正文 + 每张图一段
    `image_url`），**没有图片时形状逐字不变**（老网关不受影响）。
  - 落地链只加一条：主进程按扩展名把 `png / jpg / jpeg / webp / gif / bmp` 从附件里挑出来，
    路径经 `agent.send({ images })` 透传，内核用注入的 `loadImages` 端口读盘 ——
    图片**不走文本提取**，与文档附件可以同轮并存。
  - **会话历史存路径不存内容**（`StoredMessage.images`，`SESSION_FILE_VERSION` 2 → 3，无迁移脚本）：
    `sessions/*.json` 不被 base64 撑大，跨轮次续聊按路径重读，用户追问「刚才那张图」时仍看得到；
    文件被删 / 读不出时该轮跳过并记 warn（不编造内容，也不阻断请求）。
  - **能力开关 `llm.providers.<id>.vision`（出厂关）**：模型是否支持视觉因模型而异，
    且本仓库不做内置能力表（同 `contextWindow` 的口径）。关闭时图片降级为一行
    「内容未读取（当前模型未开启图片输入）」，请求体里不出现图片分片 ——
    对不支持视觉的模型发图片会被服务端 400，这个开关就是那道闸。
  - **附件缩略图**（`chat:readAttachment`，只回 `data:` URL、上限 2 MiB）：图片 chip 显示
    24×24 缩略图，非图片 / 超限 / 读失败退回纯文字 chip，不显示裂图。
- **Responses API（`llm.providers.<id>.type = 'openai-responses'`）**：
  新增 `OpenAiResponsesProvider`（`POST {baseUrl}/responses`，`store: false` 恒定下发）。
  请求映射：首条 system 消息 → `instructions`，其余 system 消息留在原位（前缀缓存不破）；
  工具调用与结果是**独立条目**（`function_call` / `function_call_output`，用 `call_id` 配对，
  不是条目 id）；`tools` 是扁平形状。事件映射：`response.output_text.delta` /
  `response.reasoning_*.delta` / `response.output_item.done` / `response.completed`（用量与收尾原因）/
  `response.failed` / `response.incomplete`。可靠性（超时 / 取消 / 退避重试 / 错误码 /
  列模型 / 连接测试）抽到共享传输层 `llm/transport.ts`，两套协议逐字一致。
- **顺带修掉的一个既有 bug**：`AURORA_CAPTURE=<dir> pnpm dev`（文档里的**全量**截图用法，
  不带 `AURORA_CAPTURE_ONLY`）会把场景清单过滤成空 —— 空字符串被解析成「一个都不匹配」的
  过滤条件，于是**静默一张都不截、退出码仍是 0**。现在空串 = 不过滤（`count: 71`）。
- **验证**：`pnpm typecheck` / `pnpm lint` / `pnpm build` 全绿；`pnpm test`
  **119 文件 / 2140 用例全绿**；`pnpm verify` **26/26**（`version = 22`、`v0 → 当前版本` **22 条迁移**）；
  `AURORA_SMOKE` **177/177 passed**（新增一条跨链路断言：开启时图片作为 `image_url` 分片下发且
  历史只存路径、关闭时不下发图片分片）；`AURORA_CAPTURE` **71 张 PNG / 71 条 checks / 0 FAIL**
  （新增 `settings-llm-multimodal.png`：接口类型与图片输入两枚控件在折叠区里、真值来自配置并写回原值）。
  另有一条**反向复核**：把「开关关闭时不得解析缓存里的图」那行守卫去掉，
  `agentHost.test.ts` 的「中途关闭开关」用例实测 FAIL（`expected [...] to be undefined`）。

## 2026-10 增量轮索引（v0.4.0 → HEAD，追加）

> 本节只做索引：详细内容分别见 [docs/README](./README.md) 的版本段与
> [release-notes](./release-notes/)。上面 §5 的历史轮次保持发布时口径，不逐项回写。

| 版本 / 日期 | 主题 | 详见 |
|---|---|---|
| v0.4.0（2026-10-01） | Electron 44 升级、OfficeCLI 结构化读写、提示条 Acrylic、原生最大化 | [release-notes/v0.4.0.md](./release-notes/v0.4.0.md) |
| v0.4.1 | 应用图标与品牌标统一 | [release-notes/v0.4.1.md](./release-notes/v0.4.1.md) |
| v0.4.2 | OfficeCLI 结构化读写 / 元素级编辑 / 渲染回看 / PDF | [release-notes/v0.4.2.md](./release-notes/v0.4.2.md) |
| v0.4.3 | 请求级工作折叠、会话自动标题与级联清理、自感知流式进度 | [release-notes/v0.4.3.md](./release-notes/v0.4.3.md) |
| v0.4.4 | Aurora Center 官方模型网关 / Token 用量 / 自托管更新 | [release-notes/v0.4.4.md](./release-notes/v0.4.4.md) |
| v0.4.5 | Provider 与会话模型来源双下拉、Center 模型路由 | [release-notes/v0.4.5.md](./release-notes/v0.4.5.md) |
| v0.4.6 / v0.4.7 | Center 工作台毛玻璃与移动端、用量分页、官方模型表单、外观个性化三件套 | [v0.4.6](./release-notes/v0.4.6.md) / [v0.4.7](./release-notes/v0.4.7.md) |
| v0.4.8 | Center 官方图片 / 语音模型客户端选模、四周流光强调色单色 | [release-notes/v0.4.8.md](./release-notes/v0.4.8.md) |
| v0.4.9（2026-10-18） | 任务编排 v34（并发批次 / 插话排队 / 工具超时 / `agent.loop` 三退一）+ 子代理并行与实际授予 + 自动化历史三层与双端回放 + 自感知光谱流光 + 双端输入卡粘贴与浮层 | [release-notes/v0.4.9.md](./release-notes/v0.4.9.md)、[docs/06 §5/§19](./06-agent-core.md)、[docs/13](./13-automation.md) |
| v0.5.0（2026-10-18） | 内置浏览器 Agent 工具组 v35（八个 `browser_*` 工具 / CDP 真实输入 / 并发槽位 / 配置 `agent.browser` 与迁移 v34→v35） | [release-notes/v0.5.0.md](./release-notes/v0.5.0.md)、[docs/06 §27](./06-agent-core.md)、[docs/08 §1](./08-settings-onboarding.md) |
| v0.5.4（2026-10-24） | 插件 / MCP 点号工具名出站归一（严格网关 400 修复）；AI 模型页默认模型选择；Aurora Center 0.5.0 插件市场上线 | [release-notes/v0.5.4.md](./release-notes/v0.5.4.md)、[docs/06 §21.5](./06-agent-core.md)、[docs/08 §5](./08-settings-onboarding.md)、[docs/12 §14](./12-aurora-center.md) |
| v0.5.5（2026-10-24） | 插件页面型小组件启动空窗修复（IPC 就绪后才建窗）；`llm.active` 恢复为用户默认最优先；插件重启全量广播重载；插件配置独立窗口 `plugin-config` | [release-notes/v0.5.5.md](./release-notes/v0.5.5.md)、[docs/07 §2.2.2/§8](./07-ui-spec.md)、[docs/08 §8](./08-settings-onboarding.md)、[docs/14 §2.1/§5.6](./14-plugin-system.md) |
| v0.5.6（2026-10-25） | 流光提醒（Banner Notification）通道：屏顶光谱流光 + 置顶卡片，提示音 / 朗读 / 大小 / 停留时长可配，三个来源（`notify_banner` / `ctx.banner` / `ask_user`）；「提醒」设置页与默认提醒方式（迁移 v36→v37→v38）；卡片入场 / 退场动效修复 | [release-notes/v0.5.6.md](./release-notes/v0.5.6.md)、[docs/07 §2.2.3/§4](./07-ui-spec.md)、[docs/08 §1/§6.1](./08-settings-onboarding.md)、[docs/15 §4.1.1](./15-plugin-development-guide.md) |
| v0.5.7（2026-10-25） | Center 插件侧栏面板镜像（声明式 / 页面型、owner 校验、事件订阅、`/p/` 市场资源托管）；提醒页聚合定时提醒与勿扰时段；插件 `ctx.usage` 本机用量统计；Center 服务器 0.5.1 | [release-notes/v0.5.7.md](./release-notes/v0.5.7.md)、[docs/12 §6.5/§14](./12-aurora-center.md)、[docs/14 §5.7/§4.1](./14-plugin-system.md)、[docs/07 §2.3](./07-ui-spec.md) |
| v0.6.0（2026-11-01） | Computer Use v39.2（两层状态胶囊 520×88 / 结束即回前台 / 截图→定位→批量→验收提示词 / `computer_start` 带屏幕几何）；流光提醒大屏可读性（卡宽按显示器比例 0.24/0.36/0.46 + `cqw` 流体字号 + 高度实测收缩 + 提示音三声重写 / 试听）；设置页视觉收敛（3 组侧栏 / 单页头 / 发丝线区组 / `Line Production` 徽标）与左栏 Center 药丸溢出修复；Schema 仍 v39 | [release-notes/v0.6.0.md](./release-notes/v0.6.0.md)、[docs/06 §28](./06-agent-core.md)、[docs/07 §2.2.3/§2.5](./07-ui-spec.md) |
| v0.6.1（2026-11-01） | DashScope 语音模型下架潮适配：TTS / STT 端点容忍 `/compatible-mode`（长短两截）等四种粘尾巴；TTS 模型级失效（404 Model not exist / 400 url error）自动回退 `qwen3-tts-flash` 并写回设置；dashscope 型 Center 官方 TTS 路由修复；Schema 仍 v39 | [release-notes/v0.6.1.md](./release-notes/v0.6.1.md)、[docs/06 §13.6](./06-agent-core.md) |
| v0.5.9（2026-10-31） | Computer Use 桌面操控（v39，8 工具 / 三层门控 / 虚拟光标与过程面板 / Schema v39）；v39.1 请求内开放工具、批量执行、下一步提示、等待收敛；小组件点击不抢前台 + 固定；开源迁移（MIT / 单仓库）；插件开发工具包 v0.5.9（脚手架 / 同口径校验 / 打包器） | [release-notes/v0.5.9.md](./release-notes/v0.5.9.md)、[docs/06 §28](./06-agent-core.md)、[docs/14](./14-plugin-system.md) |
| v0.5.8（2026-10-25） | Center 页面型插件面板参数直传修复（切视图 / 写操作恢复）；Center 允许改桌面视图（共享 `ui` 状态）；页面超时 25s 与自行导航断流；Center 服务器 0.5.2 | [release-notes/v0.5.8.md](./release-notes/v0.5.8.md)、[docs/12 §6.5](./12-aurora-center.md)、[docs/15 §7.1](./15-plugin-development-guide.md) |
| v0.5.3（2026-10-24） | 页面型小组件 RPC 修复；页面动作 `message` / `error` 回传；桌面小组件 `hideCloseButton` | [release-notes/v0.5.3.md](./release-notes/v0.5.3.md)、[docs/14 §5.3](./14-plugin-system.md)、[docs/15 §7.5](./15-plugin-development-guide.md) |
| v0.5.2（2026-10-24） | 桌面小组件窗口层级（floating / normal / desktop）与原生 Acrylic（`windowMaterial`）；用户逐 widget 覆盖；独立 `plugin-dev-kit/` | [release-notes/v0.5.2.md](./release-notes/v0.5.2.md)、[docs/14 §5.3](./14-plugin-system.md)、[docs/15 §7.5](./15-plugin-development-guide.md) |
| v0.5.1（2026-10-24） | 插件系统 v36（清单优先 / 独立进程 / 面板与沙箱页面 / 桌面与提示条小组件 / 事件推送 / Center 市场 / 配置 `plugins` 与迁移 v35→v36） | [release-notes/v0.5.1.md](./release-notes/v0.5.1.md)、[docs/14](./14-plugin-system.md)、[docs/15](./15-plugin-development-guide.md) |

## 2026-12 传输插件端口与局域网放行轮（配置 Schema 不变）

**目标**：把本机文件传输的「进行中」与「已完成」开放给插件，并让局域网直传不再被系统静默拦截。

- **传输活动登记表**（`main/center/transfer-activity.ts`）：三条传输路径（局域网直传 /
  Center 中转接收 / 上传到 Center）收敛到同一份在途视图；取消先落 `cancelled` 再叫停，
  因此「取消 ≠ 失败」，被取消的传输不写账本。
- **插件传输端口**（`ctx.transfer.*`，新增 `transfer` 权限）：`list` / `active` / `cancel` /
  `clear` / `prepare`，外加 `transfer.progress` / `transfer.completed` 两个事件
  （额外要求 `transfer` 权限）。`prepare` 的票据强制绑定配置的 Center 同源。
- **局域网入站放行**（`main/center/network-access.ts`）：随机端口只能按程序放行；
  缺规则时启动自动申请一次（弹 UAC），规则仅限「本程序 + TCP 入站 + 专用/域网络 + 本地子网」；
  规则存在但指向旧 exe 时判为未放行并重建；设置页可重新申请 / 撤销，卸载时 NSIS 清理规则。
- **上传路径补齐进度上报**（此前完全没有）：`center_send_file` 现在同样进登记表、可取消。
- **不升 `CONFIG_VERSION`**：撤销标记落在 `<userData>/lan-network-access.json`，
  与账本同款先例（独立 JSON，不进配置 Schema）。
- **验证**：新增 `transfer-activity.test.ts` / `network-access.test.ts`；扩 LAN 取消、账本 `clear`、
  插件权限门控与事件门控、清单校验、deliver / ingest 中断与进度。

风险与回退：`transfer` 权限可整组不授予（插件看不到传输面）；防火墙规则不创建时局域网直传
降级为「可能不可达」（网页端已有对应文案）；提权失败不阻塞启动。
## 2026-10-24 插件系统轮（配置 Schema v36）

**目标**：让第三方插件扩展 Aurora 的 Agent 能力与界面，并提供可被其他编码 Agent 遵循的开发契约。

- 清单优先：工具 / Skill / 命令 / 自动化动作与事件 / 面板 / 主题 / 配置字段全部在 `manifest.json` 声明；
- 受控运行时：一个启用插件一个 `utilityProcess`（上限 8），白名单 RPC + 权限门控 + 工具确认，
  **明确不是 OS 沙箱**（安装即信任）；
- 界面：受控组件组成的声明式面板 + `aurora-plugin://` 专用 preload 的沙箱 webview；
- 分发：本地 zip / 文件夹、开发目录热重载、Center 插件市场（公开浏览下载 + 管理员发布）；
- 自动化：新增 `plugin-event` 触发器与 `plugin-action` 操作，事件带防自激守卫；
- 配置：`plugins.enabled / devDirs / activeTheme`，整组 AI 只读；迁移 `v35 → v36`；
- 验证：单测覆盖清单 / RPC / 管理器 / 自动化 / 市场；冒烟新增插件链路与主题断言；
  截图新增插件面板 / 页面 / 设置页；Center `verify:web` 新增 `marketplace` / `plugins-admin`。

风险与回退：`plugins.enabled=false` 一键停用全部插件并注销贡献；单个插件可停用；
更新失败保留 `previousVersion` 可回滚；迁移只新增 `plugins` 组，旧客户端忽略该字段。

## 2026-12 Computer Use 驱动替换评估（Cua Driver，阶段 4 结论）

- 评估「用 TryCUA Cua Driver（`@trycua/cua-driver@0.76.2`）替换 Computer Use 动作执行引擎」：
  阶段 1–3 在分支 `risk/cu-cua-sdk` 完成 Spike、设计与可选后端（`computerUse.backend`，v49，默认仍 `powershell`），已随 v0.9.2 发布。
- 阶段 4（2026-12-17）按 `plans/README.md` §6 建议阈值量化验收：同机 Electron 对比 5 类动作各 20 次，
  Cua 单动作 p95 仅 click 达标（1.27×），typeText 1.78× / hotkey 1.88× / uiInvoke 3.51× / scroll 11.35× 超 PowerShell 1.5×；
  回退前台比例 WinForms 40% / Electron 60%（> 20%）；全部动作后台完成占比 60% / 40%（< 90%）；
  安装包增量 +7.08 MiB（达标）、标准用户可用、200 次连续动作稳定、回归通过；杀软误报未验证（本机 Defender 关闭）。
- **结论：No-Go（不设默认、不推广）**；默认后端保持 PowerShell。v0.9.2 仅将 Cua 作为实验性选项提供。
  详见 `plans/artifacts/04-decision.md` 与 `04-metrics.json`。
- 阶段 5（2026-12-17，首轮优化完成）：按用户新口径继续优化 Cua：快照元素表 + 后台 click token invoke 使 WinForms click p95 244.7→5.1 ms，WinForms scroll 后台 20/20（回退率 40%→20%）；Chromium 的 UIA scroll 隔次 no-op 不可靠，保留坐标前台路径；Electron 后台尝试 40/40=100%，3 轮整体 p95 中位约 1.29× PowerShell（单轮因 PS click 双峰波动 1.24–1.77×）。
- 阶段 5 第二轮与决策（2026-12-18）：复核 Chromium x,y 元素像素形式 type/hotkey/press + 后台仍被拒（0.76.2 无合规后台路径，仅记录）；Electron 坐标 click 与 token click 同速（约 54 ms）；修复内部 `element_token` 失效（`view_stale`）时回退原坐标路径重试、清该窗口过期元素表（不再向模型抛 `E_CU_VIEW_STALE`）；回归 typecheck / 相关 vitest 144 / format / 定向冒烟 3.9 252/252 全绿。**用户确认**：整体聚合 p95 改用多轮取中位（三轮中位 1.29× ≤ 1.5× 达标）、Chromium 后台 typeText / hotkey / scroll 接受「不支持后台、仅记录」、阶段 5 改动提交到 `risk/cu-cua-sdk`（仅本议题文件，未 push）。详见 `plans/artifacts/05-optimization-notes.md` §6。

## 2026-12-23 Agent 内核上下文与失败恢复（阶段 1）

- 完成 `plans/archive/agent-core-hardening` 的 T1.1–T1.9：模型窗口感知预算、工具循环内粘性裁剪、
  上下文溢出单次恢复、`finishReason` 收尾、流中断重试与部分消息落盘、请求级输出上限、
  自动滚动摘要持久化，以及默认关闭的运行档 token 硬闸门。行为口径见
  [06 §4.0.1](./06-agent-core.md)。
- 预算暂用保守字符 token 估算端口，只服务上下文安全、不作为计费口径；真实 tokenizer
  替换留给阶段 2 的 T2.3。自动摘要写入独立 `meta.autoSummary`，与 `/compact` 的
  `meta.compact` 分离，重启后取时间较新的一份继续使用。
- 验收：相关单测 **360/360**、全仓 typecheck、工作区构建、格式检查、全量冒烟
  **317/317**、任务面板 / 上下文详解定向截图 **2/2**。实施记录见
  `plans/archive/agent-core-hardening/artifacts/01-context-and-recovery.md`。

## 2026-12-23 Agent 内核协议、计量与工具执行（阶段 2）

- 官方 MCP SDK 适配落在主进程，内核 hub 通过客户端端口注入；保留自研协议路径
  作为降级开关。协议版本协商、`tools/list_changed`、完整 JSON Schema、图片与
  structuredContent 回填进入主路径；resources / prompts 只读且不占工具面。
- 工具按服务器显式信任与 `readOnlyHint` 决定确认敏感度与并发；结果统一走循环层
  128000 字符头尾截断；参数经可注入的 Ajv 校验；仅显式幂等只读工具对已分类的
  瞬时失败重试一次。
- 预算改用 `js-tiktoken` 端口；任务新增消耗与上下文占用分账，估算用量不混入计费
  累计与缓存命中率。行为口径见 [06 §4.0.2](./06-agent-core.md) 与 §7，实施记录见
  `plans/archive/agent-core-hardening/artifacts/02-protocol-and-metering.md`。提交 `079084d`
  已合入 `main`；全仓 3739 条单测、全量冒烟 317/317、typecheck 与 desktop build 通过。

## 2026-12-23 Agent 子代理与工具面（阶段 3）

- 子代理从只注入人设与工具清单升级为接收总量 24k 字符的只读上下文：项目约定、工作目录、
  感知摘要、Skill 清单与父会话摘要；完整父历史仍不继承。
- 带 `readOnlyHint: true` 的 MCP 工具可进入子代理；未信任项仍由父会话确认，写入 / 执行档
  不会因此取得非只读 MCP。子代理结果新增文件、关键结果与失败证据小节，桌面与 Center
  在既有快照上折叠展示。
- 工具面新增 13 个工具组的登记与运行档裁剪；ClassRoom 摘除 `computerUse` 组。跨来源总闸
  `TOOL_FACE_MAX_TOTAL = 128` 按内置 / 已信任插件 / 未信任插件 / MCP 的确定顺序裁剪，
  提示词与请求体共用同一视图。行为口径见 [06 §5.2](./06-agent-core.md#52-运行档run-profilev028)、
  [06 §5.4](./06-agent-core.md#54-工具选择顺序与工具面预算逻辑合并2026-11) 与
  [06 §19](./06-agent-core.md#19-子代理工具taskv002)；实施记录见
  `plans/archive/agent-core-hardening/artifacts/03-subagent-and-tool-face.md`。
- 验收：全仓单测 **3763/3763**、全量冒烟 **317/317**、typecheck / build 通过；桌面与 Center
  子代理证据定向检查各 **2/2**。实现提交 `ef8bcb4`。

## 2026-12-23 Agent 可观测性与离线评测（阶段 4）

- 新增默认关闭的结构化 trace：内核只产元数据，主进程异步写入
  `<userData>/traces/trace-YYYY-MM-DD.jsonl`，按天保留 7 份；不记录对话正文、工具参数 / 结果
  原值或凭据，不新增 IPC / UI。
- 新增 16 条固定语料与 cassette 离线回放，检查必需 / 禁止工具、重复调用、项目约定、终态与
  轮次 / token 上限。基线 16/16，工具选择正确率 1；回归脚本 `pnpm eval:agent` 可对比既有
  baseline，CI 仅在手动选择 `run_agent_eval` 时运行。当前基线是评分链路基线，不代表真实模型
  在线效果，且未引入 `promptfoo` / OpenTelemetry 运行时依赖。
- 验收：相关单测 **175/175**、全量冒烟 **317/317**、评测自检与 16/16 基线对比无回归。
  行为口径见 [06 §30](./06-agent-core.md#30-结构化-trace)；实施记录见
  `plans/archive/agent-core-hardening/artifacts/04-observability-and-eval.md`。

## 2026-12-23 Agent 安全边界与追加式会话存储（阶段 5）

- 默认权限档继续为完全权限；文档与设置页明确它只关闭确认、不构成 OS 沙箱。模型看到的工具
  结果统一包入带工具名与 `trust="untrusted"` 的定界标签并转义正文；持久化与界面仍保留原文。
  这降低工具输出伪造提示结构的风险，但不宣称提示注入免疫。
- 图片输入缓存改为 **64 条 / 32 MiB** 双上限 LRU；当前请求另持快照，关闭 vision 时不会因缓存
  命中绕过护栏。
- 会话文件升到 `SESSION_FILE_VERSION = 8`：每会话追加写完整 JSONL，消息逐条落行，meta /
  提问 / 工具卡更新写快照，半行与非法尾行容忍，8 MiB 或行数阈值触发原子 compaction。
  v7 旧 `.json` 首次访问生成 `.jsonl` 并回读核对，旧文件原位保留以便回退。300 次后续写入的
  写放大下降 99.29%。
- `agentHost`、`agentLoop`、`store`、`task` 的图片准备、批次规划、JSONL 编解码与子代理证据 /
  投影拆成纯模块，原入口继续导出既有符号，行为不变。行为口径见
  [06 §4](./06-agent-core.md#4-会话管理)、[06 §10](./06-agent-core.md#10-安全) 与
  [11 §6](./11-privacy.md#6-权限与系统能力)；实施记录见
  `plans/archive/agent-core-hardening/artifacts/05-safety-and-storage.md`。
- 验收：相关内核单测 **715/715**、全量冒烟 **317/317**、Center Web **116/116**、build /
  typecheck 通过。

## 2026-12-24 Agent 内核加固收尾与全量验收（阶段 6）

- 将技术选型、架构、Agent 内核、设置、界面、隐私、Center 与路线图重新对齐到当前实现：
  MCP 官方 SDK 端口适配、`js-tiktoken` / Ajv、trace 与离线评测、工具组与跨来源总闸、
  子代理只读上下文与证据、JSONL 会话存储、快照回滚、完全权限风险和本地 trace 数据边界。
- 关闭发布档验收暴露的两个问题：上下文预算现在容忍旧会话 / 异常流留下的缺失工具参数，
  不会在请求发出前因历史形状不完整而崩溃；ESLint 忽略已被 Git 忽略的本机 `promo/`
  临时脚本，并清掉内核与评测脚本中的未使用符号。
- 最终验收：全仓 **276 文件 / 3785 条单测**、全量冒烟 **317/317**、桌面主轮截图
  **144/144**、onboarding **6/6**、记忆库与感知光效 **3/3**、Center Web **116/116**；
  `verify` **26/26**、评测 cassette **16/16** 无回归，build / typecheck / lint / format 全绿。
  当前桌面截图口径实际为三轮 **153 checks**，与阶段 0 冻结值一致。详细命令、环境异常与
  修复证据见 `plans/archive/agent-core-hardening/artifacts/06-final-verification.md`。
- 本轮没有用户发布决定：T6.3 未执行，不改版本号、不写 release notes、不打 tag、不打包上传。

## Agent harness 成熟度与下一阶段优先级

以下是对 Aurora 当前工程状态的定性判断，不是与任何第三方产品逐版本审计后的分数，也不把
内部测试全绿等同于真实任务效果。比较对象是 Codex CLI、Claude Code、DeepSeek Harness
等“模型 + 工具循环 + 上下文治理 + 权限 + 评测”共同调优的成熟 agent harness。

**当前定位**：Aurora 已从“薄工具循环”进入具备生产级内核机制的阶段，架构层级接近成熟
harness；它仍是桌面通用 Agent，优势在 Windows 系统能力、异步自动化、权限解释、写前快照
与本地数据边界。对于大型代码库里的无人监督长期开发，成熟 coding agent harness 的真实
成功率与工程闭环仍更稳。

| 维度 | Aurora 当前基线 | 面向成熟 harness 的主要差距 |
| --- | --- | --- |
| 上下文与压缩 | 模型窗口感知预算、轮内粘性裁剪、溢出恢复、自动摘要持久化、真实 tokenizer | 尚无分层长期记忆、语义检索与经过大规模任务验证的多阶段压缩 |
| 失败恢复 | 流中断续传、`Retry-After`、部分消息落盘、截断收尾 | 尚无跨 provider 故障转移；进程重启后的长任务事务性、工具副作用幂等与任务树恢复证据不足 |
| MCP 与工具 | 官方 SDK、动态刷新、完整 schema、信任 / 只读 / 并发策略、统一结果上限 | MCP OAuth 未接入；resources / prompts 尚无模型工具入口；插件与工具生态较小 |
| 子代理 | 24k 只读上下文、只读 MCP、结构化证据、最多三路并行、写入串行 | 子代理生命周期短；没有递归派生、长期后台任务、复杂 handoff 与可恢复任务树 |
| 代码工程 | 项目约定、文件检索、精确编辑、命令执行、测试与修改前快照 | 没有 repo map / 符号索引、worktree / branch / PR 一等编排、持久交互式 shell 与成熟验证修复闭环 |
| 安全隔离 | 三档权限、项目边界、确认链、快照回滚、工具结果结构隔离 | **首要短板**：默认完全权限且没有 OS 沙箱；插件仍为“安装即信任”，不等于受控执行环境 |
| 可观测与评测 | 默认关闭的本地元数据 trace、16 条 cassette、自检与无回归门禁 | trace 无界面且默认关闭；缺少真实模型上的任务成功率、成本、轮数和误操作率回归，也没有外部代码任务基准 |
| 成本与模型协同 | OpenAI 兼容 / Responses、模型参数、稳定缓存前缀、usage 分账 | 保持模型无关带来可移植性，但未针对 DeepSeek 等特定模型联合调优提示词、工具、压缩与评测 |

这里的比较边界是“模型层”与“harness 层”分开：DeepSeek 是模型，Aurora 与 DeepSeek
Harness 是承载模型的外层系统。同一模型在不同 harness 下的工具格式、上下文保留、压缩时机、
代码检索、验证循环和成本控制不同，最终成功率也会不同；不能只用底层模型名称判断两者效果。

下一阶段按以下顺序补齐，先提高结果可信度，再扩大自主性：

1. **OS 级隔离与安全默认值**：把确认策略升级为真实执行边界，覆盖命令、文件与插件副作用。
2. **真实模型端到端评测**：在有凭据、受控预算和固定语料下记录成功率、成本、轮数及误操作率；
   cassette 继续作为离线门禁，不替代在线基线。
3. **仓库级 coding loop**：补 repo map、精确上下文检索、worktree / PR 编排和“修改 → 测试 →
   修复”的可持续验证闭环。
4. **长期任务可靠性**：持久交互式 shell、可恢复任务树、工具副作用幂等与跨进程恢复。
5. **生产反馈闭环**：trace 可视化、失败分类与评测回流，使真实失败持续改进压缩、工具契约和提示词。

在这五项完成前，Aurora 适合受控桌面自动化、内部试用与有人监督的长任务；不宜把内部单测、
冒烟和离线 cassette 全绿解释为“已达到成熟 coding harness 的真实任务成功率”。
