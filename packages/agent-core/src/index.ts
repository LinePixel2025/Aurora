/** @aurora/agent-core —— Agent 内核（纯 Node，不依赖 Electron / DOM）。 */

// LLM 提供者层
export * from './llm/types.js'
export * from './llm/sse.js'
// 后台 LLM 请求的统一标记：标题 / 摘要 / 起草等请求必须与主对话计数隔离。
export * from './llm/backgroundPrompt.js'
// 模型请求预算（阶段 02 T02.4）：发请求前集中预留次数 / Token / 金额，流结束按原始 usage 结算。
export * from './llm/requestBudget.js'
export * from './llm/modelProfile.js'
// 出站工具名编解码（docs/06 §21.5）：插件 / MCP 的点号名不能原样发给严格网关。
export * from './llm/toolNames.js'
export * from './llm/openai-compat.js'
// Responses API（docs/06 §3.2，v22）：第二个 provider 实现。
// 共享传输层（`llm/transport.ts`）**不在这里二次导出**：`openai-compat.js` 已经把它们
// 逐个再导出（`normalizeBaseUrl` / `statusToCode` / `toLlmError` / `describeError`），
// 两个 `export *` 撞同名会让该名字在根导出里**静默消失**（ESM 的歧义导出语义），
// 反而弄丢主进程的既有导入。
export * from './llm/responses.js'

// 会话层（docs/06 §4）
export * from './session/types.js'
export * from './session/history.js'
export * from './session/store.js'

// 执行层（docs/06 §5）
export * from './loop/agentLoop.js'
export * from './loop/contextBudget.js'
export * from './trace/types.js'
export * from './trace/collector.js'

// 编排层（docs/06 §5）
export * from './context/systemPrompt.js'

// 项目机制（docs/06 §5.1，v13）：当前项目解析 + 项目级 AGENTS.md 逐层收集
export * from './config/project.js'
export * from './config/effectiveWorkspace.js'
// Agent 空间的固定工作目录（docs/06 §4 会话三分，2026-09-30）
export * from './config/agentWorkspace.js'
export * from './project/agentsFile.js'
export * from './project/instructions.js'
export * from './project/nodeFs.js'
export * from './project/repoMap.js'
export { createFileCompletionStore, type CompletionPorts } from './jobs/completion.js'
export * from './jobs/childTasks.js'
export * from './jobs/childTaskQueue.js'
export type { TaskObjective } from './jobs/objectives.js'
export type { VerificationEvidence, VerificationObservation } from './jobs/verification.js'

// 写前快照（docs/06 §11.8，v14）：端口与 DTO；真实落盘实现由主进程注入（磁盘布局在 agent-core，见 §11.8）
export * from './snapshots/types.js'
export * from './snapshots/snapshot-port.js'

// Job（任务）持久化（docs/06 §4.1，v15）：类型 + 纯映射 + 文件存储
export * from './jobs/types.js'
export * from './jobs/store.js'
// 副作用账本与追加日志（docs/06 §4.1.1，阶段 03）：纯状态机 + 单写者日志端口
export * from './jobs/effects.js'
export * from './jobs/effect-log.js'
export * from './jobs/recorder.js'

// 能力层（docs/06 §6 / §7）
export * from './skills/parse.js'
export * from './skills/registry.js'
export * from './skills/bridge.js'
export * from './tools/registry.js'
// 工具语义分类（docs/06 §4.1.1，阶段 03）：独立于 sensitivity 的可重试性判定
export * from './tools/semantics.js'
// 工具组登记表（docs/06 §5.4，阶段 3）：模式 / 运行档按组裁剪工具面的唯一口径。
export * from './tools/toolGroups.js'
// 电脑操控工具（docs/06 §11）：内核侧纯逻辑，真实系统调用在主进程注入。
export * from './tools/terminal.js'
export * from './tools/process.js'
export * from './tools/process-output.js'
export * from './tools/process-tools.js'
export * from './tools/files.js'
// glob 模式编译器（docs/06 §11.5）：`grep` / `glob` / `run_command` 免确认列表共用同一份纯函数。
export * from './tools/globPattern.js'
// run_command 免确认模式列表（docs/06 §11.7）：匹配器与校验，复用上面那个 glob 编译器。
export * from './tools/command-allow.js'
// 搜索工具（docs/06 §11.5）：grep / glob，同样只做参数校验与结果格式化，遍历在主进程。
export * from './tools/search.js'
// 精确替换工具（docs/06 §11.6）：edit_file + 会话级「改前先读」守卫契约。
export * from './tools/edit.js'
// Office 专用工具（docs/06 §11）：结构化创建 / 读取 / 常用编辑，端口由主进程 worker 注入。
export * from './tools/office.js'
// 扩展工具（Design/betav2-spec.md §6）：同上，端口由主进程注入。
export * from './tools/web-fetch.js'
export * from './tools/clipboard.js'
export * from './tools/notify.js'
// 流光提醒（2026-10-24，docs/06 §14）：`notify_banner` —— 与系统通知并列的第二条提醒通道。
export * from './tools/banner-notify.js'
// 右栏成果展示（2026-10-03，docs/06 §14）：`show_preview` —— 同一条端口注入套路。
export * from './tools/preview.js'
// 内置浏览器工具组（v35，docs/06 §27）：网页测试；Electron webview 驱动由主进程端口注入。
export * from './tools/browser.js'
// Computer Use（v39，docs/06 §28）：真实桌面操控；PowerShell 宿主与坐标换算在主进程。
export * from './tools/computer-use.js'
export * from './tools/image-display.js'
export * from './tools/center.js'
export * from './tools/imagegen.js'
// 图像工具（docs/06 §25）：看图 / 截屏（剪贴板图片工具与上面 clipboard 同文件）。
// 只在当前生效模型开启图片输入（`modelParams.<模型>.vision`）时被注册，门控在主进程装配层。
export * from './tools/image.js'
export * from './tools/screenshot.js'
// Agent 核心能力工具（docs/06 §18/§19/§21）：任务清单、子代理派生、向用户提问。
export * from './tools/todo.js'
export * from './tools/task.js'
export * from './tools/ask-user.js'
// 计划模式（docs/06 §29）：submit_plan 只负责校验与端口调用，文件 / 状态落盘在主进程。
export * from './tools/submit-plan.js'
// AI 修改自身配置（docs/06 §12）：同上，真实配置读写由主进程端口注入。
export * from './tools/settings.js'
// 外观三件套的语义化入口（v32，docs/06 §12.1）：复用同一个 SettingsToolPort。
export * from './tools/appearance.js'
export * from './mcp/errors.js'
export * from './mcp/jsonrpc.js'
export * from './mcp/transports.js'
export * from './mcp/client.js'
export * from './mcp/hub.js'

// 装配层（主进程用）
export * from './host/agentHost.js'

export * from './tools/executionPolicy.js'
