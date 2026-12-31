/**
 * Aurora 主进程入口（docs/02 §1、§7）。
 *
 * 启动顺序：
 *  单实例锁 → 日志 → 配置（加密/迁移）→ 感知 → 窗口 → 模式装配 → IPC → 托盘
 *  → 首次引导判断（无可用模型配置则进入引导向导，否则显示服务窗与提示条）。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  promises as fs,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { hostname as osHostname, tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  BrowserWindow,
  Notification,
  app,
  dialog,
  globalShortcut,
  nativeTheme,
  powerMonitor,
  screen,
  session,
  shell,
  utilityProcess,
} from 'electron'
import {
  KernelAgentHost,
  parentSessionIdOf,
  SAFETY_RULES,
  SessionStore,
  SkillsBridge,
  ToolRegistry,
  VOLATILE_SECTION_TITLES,
  agentDesktopDir,
  createFileEffectLog,
  createTaskTool,
  EffectLedgerRecorder,
  needsReconcile,
  modelProfileTarget,
  createFileCompletionStore,
  createJob,
  createFileJobStore,
  createFileSnapshotPort,
  createProjectInstructionsSource,
  nodeProjectFs,
  RUNAWAY_MAX_ROUNDS,
  type JobStore,
  type SnapshotPort,
  AgentTraceCollector,
  type AgentTraceDiagnostics,
  renderTodoList,
  PROCESS_TOOL_NAMES,
} from '@aurora/agent-core'
import type {
  AgentProviderFactory,
  EffectLogPort,
  SettingsToolPort,
  ToolDefinition,
} from '@aurora/agent-core'
import {
  COMPUTER_TOOL_NAMES,
  CENTER_INPUT_IMAGE_MAX_BYTES,
  CENTER_OFFICIAL_PROVIDER_IDS,
  CENTER_SERVER_URL,
  CENTER_SESSION_PREFIX,
  CENTER_TRANSFER_RELAY_ADMIN_MAX_BYTES,
  IPC,
  SettingsSchema,
  SettingsStore,
  nodeFileSystem,
  // 三档权限的生效档位（docs/06 §11.2）：确认判定与工具注册必须读同一个来源
  resolvePermissionMode,
  resolveModelParams,
  isCenterOfficialProviderId,
  createNoopLogger,
  err,
  ok,
  type CenterConnectionStatus,
  type CenterDeviceLoginRequest,
  type CenterDeviceLoginResult,
  type CenterDeviceLoginStarted,
  type CenterOfficialModelCatalog,
  type CenterRuntimeNotice,
  type CenterLoginRequest,
  type CenterLoginResult,
  type CenterSessionHistoryMessage,
  type Result,
  type AutomationRun,
  type BannerDiagnostics,
  type ClassIslandStatus,
  type ClassIslandTestResult,
  type Logger,
  type McpServerStatus,
  type ModeContext,
  type Settings,
  type SettingsPatch,
  type TokenUsage,
  type AgentToolCall,
  type ChatTurnChangesPayload,
  type ChangedFileInfo,
  type PluginTransferCompleted,
  type PluginTransferPrepared,
  type PluginTransferProgress,
  type PluginTransferRecord,
} from '@aurora/shared'
import { GuideRunner, ModeManager, createClassroomMode, createWorkMode } from '@aurora/modes'
import { FileLogger } from './logger.js'
import { TraceWriter } from './trace.js'
import { readTracePage } from './trace-query.js'
import { createSafeStorageCrypto } from './crypto.js'
import { WindowManager } from './window-manager.js'
import { PerceptionHub } from './perception.js'
import {
  DesktopAgentHost,
  createConfirmTool,
  createProviderFactory,
  type ConfirmToolDecision,
} from './agent-host.js'
import { McpController } from './mcp.js'
import { countTokensWithTiktoken } from './token-count.js'
import { createToolInputValidator } from './tool-schema-validator.js'
import { LlmTester } from './llm-tester.js'
import { llmSwitchRejection, withModelParams } from './llm-params.js'
// 轮终改动汇总（2026-11-07，docs/06 §4.2）：快照 before + 盘上 after，推给 chat 渲染层
import { TURN_CHANGE_TOOL_NAMES, collectTurnChanges } from './turn-changes.js'
import { TtsSynthesizer } from './tts.js'
import { createSttService } from './stt.js'
import { createImageGenService } from './imagegen.js'
import { SETTINGS_HINT } from './settings-hint.js'
// 图片附件读盘（多模态输入，docs/06 §3.1）：与渲染层预览同一套读法，上限不同
import { readImages } from './attachments.js'
import {
  registerIpc,
  createSettingsWriter,
  deleteSessionState,
  restoreSnapshot,
  type DesktopDeps,
} from './ipc.js'
import { TerminalService } from './terminal-service.js'
import { SessionTitleService } from './session-title.js'
import { SubagentDraftService } from './subagent-draft.js'
import type { ProactiveLike } from './contracts.js'
import { isQuietHour, ProactiveScheduler } from './proactive.js'
import { EdgeBarScheduler } from './edge-bar-scheduler.js'
import { shouldShowAwarenessGlow } from './awareness-glow.js'
import { GameModeController, WindowsGameModeWatcher } from './game-mode.js'
import { HotkeyManager } from './hotkey.js'
import { SessionBridge, toConfirmRequest } from './center/session-bridge.js'
import { createAskRelay, createAskSettleRelay } from './center/ask-relay.js'
import { CenterConnector } from './center/connector.js'
import { DeviceLoginController, type DeviceLoginOutcome } from './center/device-login.js'
import { httpBaseUrlOf, requestClientLogin } from './center/client-login.js'
import { CenterModelServices } from './center/model-services.js'
import { createCenterAwareSettingsStore } from './center/aware-settings.js'
import { resolveCapabilityRoute } from './center/service-routing.js'
import { httpOriginOf, uploadFileToCenter } from './center/ingest.js'
import { downloadFileFromCenter } from './center/deliver.js'
import { LanTransfer } from './center/lan-transfer.js'
import { CenterFileTransferStore } from './center/transfer-history.js'
import {
  TransferActivityRegistry,
  TransferPortError,
  type TransferActivitySnapshot,
} from './center/transfer-activity.js'
import { LanNetworkAccess } from './center/network-access.js'
import {
  applyWhitelistedPaths,
  buildClientStatus,
  voiceReadiness,
} from './center/remote-control.js'
import { buildPluginCatalog } from './center/plugin-panels.js'
import { browseClientDirectory, mkdirClientDirectory } from './center/project-commands.js'
import { SkillsService } from './skills.js'
import { ClassIslandNotifier, ClassIslandProvider } from './classisland.js'
import { applyProxy, createNetFetch } from './net.js'
import { resolveScheduleProvider, type IScheduleProvider } from './schedule.js'
import { resolveSubjectFolder } from './paths.js'
import { AuroraFileWatcher } from './file-watcher.js'
import { ExtractPool, type ExtractWorkerChild } from './extract-pool.js'
import { createPreviewExtractor, type PreviewExtractor } from './preview-extract.js'
import { LAYOUT_MAX_BYTES, createFileLayoutService, type FileLayoutService } from './file-layout.js'
import { OfficePool, type OfficeChildLike } from './office-pool.js'
import { SELF_AWARENESS_EVIDENCE_LIMIT_BYTES } from './extract.js'
import { ClassificationHistory } from './classification-history.js'
import { ClassificationService, type ClassifyProviderFactory } from './classification.js'
import {
  DEFAULT_TASK_DONE_PREFERENCES,
  NotificationService,
  shouldSendTaskDoneNotice,
  type NotificationRequest,
} from './notifications.js'
import {
  buildDigestPrompt,
  SmartReminderService,
  type SmartReminderEntry,
  stripDigestMarker,
} from './smart-reminder.js'
import { createNodeOfficePort } from './tools/office-port.js'
import { UpdateService } from './updater.js'
import { createUpdaterPort } from './updater-port.js'
import { UpdatePreferencesStore } from './update-preferences.js'
import { UpdateNoticeStore } from './update-notice.js'
import { createTray, type TrayController } from './tray.js'
import { SMOKE_FLAG, SMOKE_RESULT_PREFIX, smokeScript } from './smoke.js'
import {
  BURST_REASONING_END_MARKER,
  BURST_REASONING_START_MARKER,
  BURST_TEXT_END_MARKER,
  BURST_TEXT_START_MARKER,
  PARALLEL_END_MARKER,
  PARALLEL_SESSION_MARKER,
  PARALLEL_START_MARKER,
  REASONING_MARKER,
  SKILL_ONLY_MARKER,
  JOB_LOOP_MARKER,
  WRITE_FILE_CONTENT,
  WRITE_FILE_MARKER,
  STUB_API_KEY,
  PLAN_STUB_DONE_MARKER,
  PLAN_EXECUTED_MARKER,
  PLAN_STUB_MARKER,
  PLAN_STUB_MARKER_2,
  PLAN_STUB_TITLE,
  PLAN_STUB_TITLE_2,
  STUB_MARKER,
  STUB_MODEL,
  startStubLlmServer,
  type StubChatRequestRecord,
  type StubLlmServer,
} from './smoke-llm.js'
import { EDGE_BAR_WIDTHS } from './edge-bar-geometry.js'
import {
  ASK_USER_CAPTURE_QUESTION,
  AWARENESS_GLOW_CAPTURE_CHECK,
  QUIET_HINT_IDLE_CHECK,
  QUIET_HINT_HOVER_ACT,
  QUIET_HINT_HOVER_CHECK,
  AWARENESS_GLOW_SETTLE_ACT,
  BANNER_CARD_CAPTURE_CHECK,
  BANNER_CARD_PAGES_ACT,
  BANNER_CARD_PAGES_CAPTURE_CHECK,
  BANNER_CARD_PROGRESS_CAPTURE_CHECK,
  BANNER_GLOW_CAPTURE_CHECK,
  BANNER_GLOW_PROGRESS_CAPTURE_CHECK,
  UPDATE_NOTICE_CAPTURE_CHECK,
  SETTINGS_NOTIFICATIONS_SCHEDULE_ACT,
  SETTINGS_NOTIFICATIONS_SCHEDULE_CHECK,
  SETTINGS_NOTIFICATIONS_SMART_ACT,
  SETTINGS_NOTIFICATIONS_SMART_CHECK,
  SETTINGS_NOTIFICATIONS_STYLE_ACT,
  SETTINGS_NOTIFICATIONS_STYLE_CHECK,
  SETTINGS_NOTIFICATIONS_TASK_ACT,
  SETTINGS_NOTIFICATIONS_TASK_CHECK,
  SETTINGS_NOTIFICATIONS_HINT_ACT,
  SETTINGS_NOTIFICATIONS_HINT_CHECK,
  captureWindows,
  CHAT_AUTO_TITLE_CHECK,
  CHAT_TRACE_FOLD_CHECK,
  MEMORY_EXPIRE_ACT,
  MEMORY_EXPIRE_CHECK,
  MEMORY_WINDOW_CHECK,
  SETTINGS_AWARENESS_RECORDS_ACT,
  SETTINGS_AWARENESS_RECORDS_CHECK,
  chatStreamAct,
  chatAutoTitleAct,
  chatParallelAct,
  chatParallelCheck,
  chatStreamBurstAct,
  chatStreamBurstCheck,
  chatStreamCheck,
  CHAT_PLAN_MODE_ACT,
  CHAT_PLAN_MODE_CHECK,
  chatPlanCardAct,
  chatPlanCardCheck,
  chatPlanPanelAct,
  chatPlanPanelCheck,
  defaultCapturePlan,
  failedCaptureFiles,
  filterCapturePlan,
  nativeGlassCheck,
  parseCaptureTokens,
  registerAskUserSpawner,
  registerBrowserAgentCaptureRunner,
  seedChatTtsHistory,
  seedMemoryFixture,
  seedJobFixture,
  seedSnapshotFixture,
  seedClassIslandFixture,
  seedAutomationFixture,
  seedTransferFixture,
  captureProcessFixtures,
  type CaptureTarget,
} from './capture.js'
import {
  registerAgentCoreTools,
  toSubagentProfiles,
  registerAutomationTools,
  registerPlanTool,
  registerAwarenessTools,
  registerCenterTools,
  registerClassIslandTools,
  registerComputerTools,
  registerExtensionTools,
  registerImageTools,
  registerSettingsTool,
  IMAGE_TOOL_NAMES,
  type AgentCoreToolsRegistry,
  type ClassIslandToolsRegistry,
  type ComputerTools,
  type ExtensionToolsRegistry,
  type ImageToolsRegistry,
  type SettingsToolRegistry,
} from './tools/index.js'
import { registerBrowserTools } from './tools/index.js'
import { registerComputerUseTools } from './tools/index.js'
import { measureBuiltinToolFace, TOOL_FACE_BUDGET } from './tools/budget.js'
import { modeToolGroupProfile } from './tools/mode-tool-groups.js'
import { createCommandPolicyRuntime } from './tools/command-execution-policy.js'
import { ChildTaskService } from './tools/child-task-service.js'
import { PersistentProcessService } from './tools/persistent-process-service.js'
import { createProcessToolPort } from './tools/process-port.js'
import { createRepoMapPort } from './tools/repo-map-port.js'
import { WorktreeService, createWorkspaceGit } from './tools/worktree-service.js'
import {
  WORKTREE_RECIPES,
  WORKTREE_TASK_PREFIX,
  WorktreeVerification,
  formatWorktreeCheck,
} from './tools/worktree-verification.js'
import { readWorkspaceContent, type WorkspaceContent } from './tools/worktree-content.js'
import { collectWorktreeReview, writeWorktreeDraft } from './tools/worktree-review.js'
import { runWorktreeSmoke } from './worktree-smoke.js'
import { childTaskSmokeProvider, runChildTaskSmoke } from './child-task-smoke.js'
import { ComputerUseService } from './computer-use/service.js'
import { ComputerUseInputHost } from './computer-use/input-host.js'
import { PowerShellBackend } from './computer-use/powershell-backend.js'
import { CuaBackend } from './computer-use/cua-backend.js'
import { ComputerUseBackendProvider } from './computer-use/backend-provider.js'
import { DesktopComputerUsePort } from './computer-use/port.js'
import { composeRunProfiles, computerUseRunProfile } from './computer-use/run-profile.js'
// 计划模式（/plan，docs/06 §29）：会话状态 + Markdown 文件 + 请求级只读运行档
import { createPlanFileStore } from './plan/files.js'
import { createPlanService, type PlanService } from './plan/service.js'
import { planModeRunProfile } from './plan/run-profile.js'
import { PLAN_DENIED_TOOL_NAMES } from './plan/policy.js'
import { canHoldComputerUseSession } from './computer-use/session-policy.js'
import { shouldBringAuroraToFront } from './computer-use/foreground.js'
// 插件系统（docs/14）：贡献在清单里声明，运行在独立 utilityProcess（非 OS 沙箱）
import { PluginManager } from './plugins/manager.js'
import { readPluginPanelData } from './plugins/panel-data.js'
import { UsageStatsStore } from './usage-stats.js'
import { PluginMarketplaceClient } from './plugins/marketplace.js'
import { createUtilityPluginProcessFactory } from './plugins/process.js'
import { WidgetManager } from './plugins/widgets.js'
import { PluginDialogManager } from './plugins/dialogs.js'
import { registerPluginTools, type PluginToolsRegistry } from './plugins/contributions/tools.js'
import { emptyPluginToolFaceSnapshot, type PluginToolFaceSnapshot } from './plugins/tool-face.js'
import { registerPluginPageProtocol, registerPluginPageScheme } from './page-protocol.js'
import { BrowserAgentManager } from './browser-agent.js'
import {
  createBrowserAgentPort,
  hostnameOf,
  isPrivateHostname,
  normalizeBrowserUrl,
} from './tools/browser-port.js'
import { AutomationEngine } from './automation/engine.js'
import { AutomationStore } from './automation/store.js'
import {
  unfinishedWork,
  activityPrompt,
  evaluateActivity,
  parseDecision,
} from './activity-agent.js'
import { historyTool, localTask, searchHistory } from './agent-memory.js'
import { PersonalContext } from './personal.js'
import { QUIET_HINT_DURATION_MS, QuietHintSession } from './quiet-hint-session.js'
import { automationRunProfile } from './automation/run-profile.js'
import { ensureElevation, inspectElevatedUserData, disableRequireAdmin } from './elevation.js'
import type { AutomationActionPorts } from './automation/actions.js'
import { adaptForSubagent, createSessionProjectResolver } from './tools/session-project.js'
import { createFileTodoPort, type FileTodoPort } from './tools/todo-port.js'
// `ask_user` 的装配层实现（docs/06 §21）：卡片推送 + 等回执（3 分钟超时按"未回答"继续）
import { ASK_USER_TIMEOUT_MS, createAskUserService, type AskUserService } from './ask-user.js'
import { createNetWebFetchPort } from './tools/web-fetch.js'
import { createElectronClipboardImagePort, createElectronClipboardPort } from './tools/clipboard.js'
import { createNodeImageIo, createViewImagePort } from './tools/image-read-port.js'
import { OWNED_IMAGE_SUBDIRS } from './tools/image-read.js'
import { activityScreenshot, createScreenshotPort } from './tools/screenshot-port.js'
// 图片输入开关的**唯一判据**（docs/06 §3.1 / §25）：图像工具门控与附件降级共用同一份实现
import { visionEnabled, visionEnabledForSession } from './vision.js'
// 附件准备（docs/07 §2.3）：`chat:send` 与 Center 远程会话共用同一条链路
import { prepareAttachments, type AttachmentDigest } from './attachment-prepare.js'
import { selectExpiredFiles } from './tools/image-store.js'
import { createNotificationPort } from './tools/notify.js'
// 流光提醒（docs/07 §2.2.3）：Agent 工具 `notify_banner` 的端口 + 主进程服务
import { createBannerNotifyPort } from './tools/banner-notify.js'
import { BannerService } from './banner.js'
import { createImageGenPort } from './tools/imagegen-port.js'
import { createImageDisplayPort } from './tools/image-display-port.js'
// 右栏成果展示（`show_preview`，docs/06 §14）：目标校验 + 推送到 chat 窗口
import { createPreviewPort } from './tools/preview-port.js'
import { createSettingsPort } from './tools/settings-port.js'
import { createCommandRunner } from './tools/command-runner.js'
import { createWindowsSandboxDriver, type WindowsSandboxDriver } from './sandbox/windows-sandbox.js'
import { createNodeFilePort, resolveWithin } from './tools/file-port.js'
import { createShellOpenPort } from './tools/open-port.js'
import { FileAwarenessService } from './file-awareness.js'
import { FileAwarenessAnalyzer } from './file-awareness-agent.js'
import {
  FILE_AWARENESS_SESSION_PREFIX,
  fileAwarenessRunProfile,
  isFileAwarenessSession,
} from './file-awareness-run-profile.js'
import {
  fileAwarenessModelError,
  fileAwarenessModelOverride,
  hasExplicitFileAwarenessModel,
  resolveFileAwarenessModel,
} from './file-awareness-model.js'

const isDev = !app.isPackaged

/**
 * 自测模式（`AURORA_SMOKE=1`，仅开发态）。
 * 用来关闭有副作用的行为（如真的弹出资源管理器）并开放诊断回执。
 */
const smokeMode = isDev && process.env['AURORA_SMOKE'] === '1'

/** 自测诊断：课前提醒触发记录（最新在前） */
const preClassFired: Array<{
  subject: string
  minutesUntil: number
  targetDir: string
  opened: boolean
}> = []

/** 自测诊断：自动化运行记录（最新在前，v0.2.5 / docs/13 §13） */
const automationRunLog: AutomationRun[] = []

/**
 * 用户数据目录固定为 `%APPDATA%/Aurora`（docs/08 §2）。
 * 若不做这一步，Electron 会用 package.json 的 name（`@aurora/desktop`）作为目录名。
 */
app.setName('Aurora')

/**
 * 自测（AURORA_SMOKE=1）必须与开发者本机配置隔离：
 * 断言依赖"全新环境"（科目模板 9 科、classroom 未就绪、无历史会话），
 * 复用真实 userData 会被上一次运行的数据污染。这里改用临时目录，
 * 退出时由 `runSmokeTest` 删除；被强杀留下的目录由 `pruneSmokeWorkspaces` 兜底清理。
 */
/**
 * 自测（`AURORA_SMOKE=1`）与截图核对（`AURORA_CAPTURE=<目录>`）都必须与开发者本机配置隔离：
 * - 自测断言依赖"全新环境"（科目模板 9 科、classroom 未就绪、无历史会话）；
 * - 截图探针会**写真实配置**（切模式、翻 classroom 开关），不隔离就会改掉用户自己的设置。
 *
 * 两者都改用临时目录，退出时删除；被强杀留下的目录由 `pruneSmokeWorkspaces` 兜底清理。
 * 注意：`AURORA_CAPTURE` 单独使用（不带 `AURORA_SMOKE`）也要隔离 —— 这是默认行为，不是可选项。
 */
let smokeWorkspace: string | undefined
/**
 * 两次启动验证（v15，docs/06 §4.1）：把自测工作区**固定**到调用方给的目录，且退出时不删。
 *
 * 为什么需要它：`job` 的核心承诺是"**重启后**还能续跑"，而自测默认每次都用全新临时目录
 * （见上），跨进程的持久化根本无处验证。设了 `AURORA_SMOKE_WORKSPACE` 就复用它，
 * 于是「第一次启动跑到 paused → 退出 → 第二次启动接着跑完」成为可脚本化的两步。
 *
 * 只在 `AURORA_SMOKE=1` 下生效（`isolatedRun` 的判断已经把捕获模式算进来），
 * 且**只在开发态**（`app.isPackaged` 为假）—— 打包后的应用不会因为环境变量改 userData 位置。
 */
const pinnedSmokeWorkspace = ((): string | undefined => {
  if (app.isPackaged || process.env['AURORA_SMOKE'] !== '1') return undefined
  const value = (process.env['AURORA_SMOKE_WORKSPACE'] ?? '').trim()
  return value === '' ? undefined : value
})()
/**
 * 第二次启动的阶段标记：`resume` = 只跑"重启续跑"那一段断言（其余断言依赖全新环境，
 * 在同一个工作区上重跑必然失败 —— 那些断言的对象是"首次启动"的现场）。
 */
const smokePhase = (process.env['AURORA_SMOKE_PHASE'] ?? '').trim()
const isolatedRun =
  !app.isPackaged &&
  (process.env['AURORA_SMOKE'] === '1' || (process.env['AURORA_CAPTURE'] ?? '').trim() !== '')
if (isolatedRun) {
  smokeWorkspace =
    pinnedSmokeWorkspace ?? join(tmpdir(), `aurora-smoke-${process.pid}-${Date.now()}`)
  if (pinnedSmokeWorkspace === undefined) pruneSmokeWorkspaces()
  mkdirSync(smokeWorkspace, { recursive: true })
  app.setPath('userData', smokeWorkspace)
}

/** 清理 1 小时前的自测临时目录（正常退出会自行删除，这里只兜底强杀/崩溃）。 */
function pruneSmokeWorkspaces(): void {
  const root = tmpdir()
  const cutoff = Date.now() - 60 * 60 * 1000
  try {
    for (const entry of readdirSync(root)) {
      if (!entry.startsWith('aurora-smoke-') || entry === 'aurora-smoke-logs') continue
      const target = join(root, entry)
      try {
        if (statSync(target).mtimeMs > cutoff) continue
        rmSync(target, { recursive: true, force: true })
      } catch {
        /* 单个目录清理失败不影响启动 */
      }
    }
  } catch {
    /* 临时目录不可读：忽略 */
  }
}

/**
 * 段级分片：`AURORA_SMOKE_ONLY=2.3,4` 只跑段号匹配的段（逗号分隔的子串，留空 = 全量）。
 *
 * 为什么按「段」切而不是按「条」：断言之间有状态依赖（2.2 设过项目、2.3 接着用），
 * 段内自带前置与收尾，段间互不残留 —— 逐条跳过会让后面的断言读到错的前置，那正是
 * 「夹具过期」那一族假 FAIL 的成因。未命中的段**整段不执行**（副作用一起跳过），
 * 所以单独跑一段时也不会白等 2.3 段里那两个确认卡的 60s 超时。
 *
 * 它只用来把「改一行 → 等三分钟」压成「改一行 → 等十几秒」；
 * 提交前的验收仍然跑全量（留空即全量，行为与引入本开关前逐字一致）。
 */
const smokeOnlyTokens = (process.env['AURORA_SMOKE_ONLY'] ?? '')
  .split(',')
  .map((token) => token.trim())
  .filter((token) => token !== '')

/** 该段是否在本轮分片范围内（留空 = 全选）。 */
function smokeSection(section: string): boolean {
  return smokeOnlyTokens.length === 0 || smokeOnlyTokens.some((token) => section.includes(token))
}

/**
 * 截图运行强制的主题档位（`AURORA_CAPTURE_THEME=dark|light`，docs/07 §5.3）。
 *
 * 只在「开发态 + 设了 `AURORA_CAPTURE`」时非空。它的优先级**高于** `appearance.theme`：
 * 两档主题截图基线不能被用户设置顶掉（设置里若是 `deep` 档，探针会全红而不是"跟着设置走"）。
 * 因此这里存的是**运行期独占标记**，`syncAppearance()` 见到它就整个跳过。
 */
let captureThemeOverride: 'dark' | 'light' | undefined
let logger: FileLogger | undefined
let traceWriter: TraceWriter | undefined
let settings: SettingsStore | undefined
let windows: WindowManager | undefined
let perception: PerceptionHub | undefined
let tray: TrayController | undefined
let agent: DesktopAgentHost | undefined
let sessions: SessionStore | undefined
let mcp: McpController | undefined
let updater: UpdateService | undefined
/** 更新说明弹窗策略（07 §2.2.4）：`<userData>/update-notice.json` 记录 seen / ignored */
let updateNoticeStore: UpdateNoticeStore | undefined
/** 自动更新开关（`<userData>/update-preferences.json`，不进配置 Schema） */
let updatePreferences: UpdatePreferencesStore | undefined
/** 分类管线（docs/05 §3）：监听 → 队列 → 提取 → 判定 → 落盘 → 通知 */
let classification: ClassificationService | undefined
let fileWatcher: AuroraFileWatcher | undefined
let extractPool: ExtractPool | undefined
/** 文件自感知独立提取池，避免与 ClassRoom 分类互相排队饿死（docs/06 §26）。 */
let awarenessExtractPool: ExtractPool | undefined
/** 文件面板预览专用提取池 + 正文 LRU（2026-11-12，docs/07 §2.3）：点开即看，不排后台队尾。 */
let previewExtractPool: ExtractPool | undefined
let previewExtractor: PreviewExtractor | undefined
/** 文件面板版式预览（2026-11-12）：独立 office-port + 自管产物缓存，不进 Agent 工具表。 */
let fileLayout: FileLayoutService | undefined
let fileAwareness: FileAwarenessService | undefined
let fileAwarenessAnalyzer: FileAwarenessAnalyzer | undefined
let agentActivityDetach: (() => void) | undefined
const activeAgentRequests = new Set<string>()
/**
 * 轮终改动汇总（2026-11-07，docs/06 §4.2）：按 requestId 收集已结算的写文件工具调用，
 * job 落 `done` 后汇总并推给 chat 渲染层。只在本进程内存里、**按请求有界**（失败 / 取消的
 * 请求在终态事件里清掉，绝不无限长）。
 */
const turnWriteToolCalls = new Map<string, AgentToolCall[]>()
const TURN_WRITE_REQUESTS_MAX = 32
const TURN_WRITE_CALLS_MAX = 200
/** 仅自测：推送过的轮终汇总 / 组装过的「任务完成」提醒（生产不读，见 SmokeDiagnostics） */
const smokeTurnChanges: ChatTurnChangesPayload[] = []
const smokeTaskNotices: Array<{ title: string; body: string; sessionId: string }> = []
let notifications: NotificationService | undefined
/**
 * 智慧提醒（v40，docs/07 §4）：免打扰期收集被抑制的提醒，期结束后总结输出。
 * 抑制闸挂进 `NotificationService`（去重之后、通道判定之前）。
 */
let smartReminderService: SmartReminderService | undefined
/**
 * 流光提醒（docs/07 §2.2.3）：屏幕顶端流光 + 置顶卡片。
 * 三个来源（Agent `notify_banner` / 插件 `ctx.banner` / `ask_user`）共用一个实例，
 * 排队与去重因此只有一份实现。
 */
let bannerService: BannerService | undefined
/**
 * Computer Use（v39，docs/06 §28）：PowerShell 宿主 + 会话服务 + 端口 + 工具装配器。
 * 只在用户显式开启且当前模型有视觉能力时才注册工具；会话授权见 ComputerUseService。
 */
let computerUseService: ComputerUseService | undefined
let computerUseHost: ComputerUseInputHost | undefined
let computerUseBackends: ComputerUseBackendProvider | undefined
let computerUsePort: DesktopComputerUsePort | undefined
let computerUseTools: { sync(): string[] } | undefined
/** 会话期间的全局停止快捷键是否已注册（失败时界面提示改用对话窗 / 托盘停止）。 */
let computerUseStopRegistered = false
let proactiveScheduler: ProactiveScheduler | undefined
// 自动化引擎（docs/13）：定义与历史存 `<userData>/automations/`，内置课前提醒由引擎承接
let automationStore: AutomationStore | undefined
let automationEngine: AutomationEngine | undefined
let automationTools: { sync(): string[] } | undefined
let awarenessTools: { sync(): string[] } | undefined
const automationDefinitionListeners = new Set<() => void>()
const automationHistoryListeners = new Set<() => void>()
let edgeBarScheduler: EdgeBarScheduler | undefined
let awarenessGlowHideTimer: ReturnType<typeof setTimeout> | undefined
/** Windows 游戏模式联动（docs/06 §8.3） */
let personalContext: PersonalContext | undefined
let quietHintSession: QuietHintSession | undefined
let offQuietHintSettings: (() => void) | undefined
let gameMode: GameModeController | undefined
let hotkeys: HotkeyManager | undefined
let skillsService: SkillsService | undefined
/** 插件管理器（docs/14）：安装态 / 进程 / 宿主 API；工具表由 `pluginTools` 同步 */
let pluginManager: PluginManager | undefined
/** 本机用量账本（插件 `ctx.usage`，docs/14 §4.1）：按日计数，独立于 settings */
let usageStats: UsageStatsStore | undefined
/** Center 文件传输账本（主界面「文件传输」页；docs/12 §5） */
let centerTransferStore: CenterFileTransferStore | undefined
/** 传输活动登记表（docs/12 §5）：三条传输路径共用的「在途传输」视图 */
let transferActivity: TransferActivityRegistry | undefined
/** 局域网入站放行（Windows 防火墙，docs/12 §7） */
let lanNetworkAccess: LanNetworkAccess | undefined
/** 局域网直传服务（Center 连接器与插件 `transfer.prepare` 共用同一实例） */
let lanTransferService: LanTransfer | undefined
/** 上一次看到的「允许文件传输」状态：用来识别由关→开的沿（自动申请放行） */
let lastFileTransferAllowed = false
let pluginTools: PluginToolsRegistry | undefined
/**
 * 插件工具面的最近一次注册快照（P0 / P1，docs/14 §3.1.1）。
 *
 * 由 `syncToolRegistries()` 在 `pluginTools.sync()` 后更新；`plugins:list` 经
 * `deps.pluginToolFace` 取它来装饰「已注册 / 未注册 / 全局已用」。
 * 初值取空快照：`plugins:list` 可能早于首次 sync 被窗口调用，不能是 `undefined` 语义。
 */
let pluginToolFaceSnapshot: PluginToolFaceSnapshot = emptyPluginToolFaceSnapshot()
/** 桌面小组件窗口（docs/14 §5.3）；插件系统未装配时为空 */
let widgetManager: WidgetManager | undefined
/** 插件临时对话框窗口（docs/14 §5.8）；插件系统未装配时为空 */
let dialogManager: PluginDialogManager | undefined
/** 当前生效的出网 fetch（按代理设置重建） */
let netFetch: typeof fetch | undefined
/** ClassIsland 桥接 provider（配置里选 classisland 且已填端点时才有值） */
let classIslandProvider: ClassIslandProvider | undefined
/** ClassIsland 提醒通道（v3，docs/05 §3.4）：进程内单例，状态经 `classisland:status` 回显 */
let classIslandNotifier: ClassIslandNotifier | undefined
/** 构造当前 provider 用的配置签名（变化时重建） */
let classIslandSignature = ''
let disposeIpc: (() => void) | undefined
/** PTY 终端服务（terminal:*，docs/07 §2.3）：每窗口一个常驻 shell，退出前统一 kill */
let terminalService: TerminalService | undefined
/** 工具表与电脑操控装配器提到模块级：`runSmokeTest` 要在真实进程里断言它们（docs/06 §11） */
let tools: ToolRegistry | undefined
/** 计划模式服务（/plan，docs/06 §29）：IPC 与运行档都读它，单测 / 冒烟直接拿生产实例 */
let planService: PlanService | undefined
/**
 * 三档权限的确认判定（v13，docs/06 §11.2）：同样提到模块级 ——
 * `runSmokeTest` 要拿**注入内核的那个实例**断言「auto 档完全权限 / confirm 档仍走确认」，
 * 另建一个 `createConfirmTool` 只会自证一个与生产无关的副本。
 */
let confirmTool: ConfirmToolDecision | undefined
/**
 * 命令执行策略运行时（T01.3）：策略代次 / 执行句柄 / 受限执行开关。
 * 生产默认关闭受限开关（探针未通过隔离支持矩阵，只停在拒绝态，不开放新执行端）。
 */
let commandPolicyRuntime: ReturnType<typeof createCommandPolicyRuntime> | undefined
/** AppContainer 隔离执行端（阶段 01 T01.6）：bootstrap 时装配并异步预热探针。 */
let sandboxDriver: WindowsSandboxDriver | undefined
/** 阶段 06 T06.6：持久后台进程服务（只在隔离驱动存在时装配；默认开关关闭时不暴露工具）。 */
let persistentProcessService: PersistentProcessService | undefined
let processReconcileTimer: ReturnType<typeof setInterval> | undefined
/** 每个会话最近一次策略代次（同步供句柄表 readAuthority 比对；动作前与定时器刷新）。 */
const processPolicyGenerations = new Map<string, number>()
async function refreshProcessPolicyGeneration(sessionId: string): Promise<number> {
  const generation = await commandPolicyRuntime!.generation(sessionId)
  processPolicyGenerations.set(sessionId, generation)
  return generation
}
async function reconcileProcessesNow(): Promise<void> {
  const service = persistentProcessService
  if (service === undefined) return
  for (const sessionId of service.activeSessions()) {
    try {
      await refreshProcessPolicyGeneration(sessionId)
    } catch {
      // 策略读取失败时保留拒绝态，由 reconcile 在下一轮核对
    }
  }
  await service.reconcile()
}
/** 受限执行环境的内部测试开关（仅测试装配 / 环境变量显式开启；默认关闭）。 */
function restrictedExecutionEnabled(): boolean {
  return process.env['AURORA_RESTRICTED_EXECUTION'] === '1'
}
/** 受限模式下隔离驱动是否实际可用（模拟降级开关 AURORA_SANDBOX_DISABLE 供失活演练）。 */
function restrictedSandboxReady(): boolean {
  return process.env['AURORA_SANDBOX_DISABLE'] !== '1' && sandboxDriver?.status().available === true
}
function sandboxDriverStatus() {
  if (process.env['AURORA_SANDBOX_DISABLE'] === '1') {
    return { state: 'unavailable' as const, available: false, detail: '隔离驱动已被测试开关停用' }
  }
  return (
    sandboxDriver?.status() ?? {
      state: 'probing' as const,
      available: false,
      detail: '隔离驱动尚未装配',
    }
  )
}
/** 受限任务允许保留的工具（只读、不改变宿主状态）；命令 / 写盘 / 外部执行默认排除。 */
const RESTRICTED_ALLOWED_TOOLS = new Set([
  'read_file',
  'list_dir',
  'grep',
  'glob',
  'view_image',
  'todo_read',
  'use_skill',
  'ask_user',
])
function restrictedAllowedToolNames(): string[] {
  const names = [...RESTRICTED_ALLOWED_TOOLS]
  // 只有驱动实时探针可用时才把 run_command 加回白名单；写盘 / 外部程序工具始终排除。
  if (restrictedSandboxReady()) names.push('run_command', ...PROCESS_TOOL_NAMES)
  return names
}
function restrictedToolAllowed(name: string): boolean {
  return restrictedAllowedToolNames().includes(name)
}

// ───────── 写前快照（docs/06 §11.8，v14）─────────

/** 快照根目录（bootstrap 时设为 `<userData>/backups`） */
let snapshotDir = ''
let snapshotPort: SnapshotPort | undefined
/** 上次构造端口时的配置指纹：变了就换实例（让设置页改保留份数立刻生效） */
let snapshotConfigKey = ''
/**
 * 交给 `createNodeFilePort` 的**稳定代理**：file-port 在 `syncToolRegistries()` 里会被重建，
 * 但它手里的这个对象始终有效 —— 内部按需把调用转给当前的 `snapshotPort`。
 *
 * ⚠️ 必须**在模块作用域就初始化**（不能等 bootstrap 里赋值）：`registerComputerTools` 的调用点
 * 早于快照端口那段装配，晚赋值会让 file-port 拿到 `undefined` —— 症状是"写文件从不留底、
 * 却一条报错都没有"，是最难排查的一类静默失效。
 */
const filePortSnapshots: Pick<SnapshotPort, 'capture'> = {
  capture: (input) => ensureSnapshotPort().capture(input),
}
/**
 * IPC 依赖面（bootstrap 里装配）：自测要调**与界面同一条**回滚链路
 * （`restoreSnapshot` 是 ipc.ts 导出的那个函数），另写一份就只是自证副本。
 */
let desktopDeps: DesktopDeps | undefined
let childTaskService: ChildTaskService | undefined
/** Job 存储（docs/06 §4.1，v15）：bootstrap 里装配到 <userData>/jobs */
let jobStore: JobStore | undefined
let effectLogStore: EffectLogPort | undefined
/**
 * `ask_user` 的提问服务（docs/06 §21）：bootstrap 里装配，同时作为
 * 内核端口（`ask`）与 ipc 依赖（`resolve` / `onRequest`）—— 两处**必须同一个实例**，
 * 否则回执会送到一个没有 pending 提问的服务上（表现是"点了提交没反应"，静默超时）。
 */
let askUserService: AskUserService | undefined

/**
 * 在途提问的原文（本轮，docs/12 §5）：`ask.settled` 只带 requestId / 作答 / 结算原因，
 * 而 Center 的提问留痕需要问题本身 —— 提问推出去时先在这记一份、结算时取用并删除。
 * 只记 `center-` 会话的（本地会话的提问卡是瞬时卡片，不落 sidecar）。
 */
const askQuestionText = new Map<
  string,
  {
    question: string
    header?: string
    options?: { label: string; description?: string }[]
    multiSelect: boolean
    createdAt: string
  }
>()

function createSnapshotPortFor(config: Settings['agent']['snapshots']): SnapshotPort {
  return createFileSnapshotPort({
    dir: snapshotDir,
    fs: nodeFileSystem,
    ...(logger === undefined ? {} : { logger: logger.child('snapshots') }),
    keepPerFile: config.keepPerFile,
    maxSnapshotBytes: config.maxSnapshotBytes,
    totalBudgetBytes: config.totalBudgetBytes,
    enabled: config.enabled,
    /**
     * 必须用 **lstat**（不跟随符号链接）：指向文件的软链若被当成普通文件，
     * 快照存的就变成链接目标的**内容**，而回滚会把内容写回链接路径（把链接变成普通文件）——
     * 那是静默的类型篡改。lstat 下软链不是普通文件，快照端口会按 `unreadable` 跳过。
     */
    stat: async (path: string) => {
      const info = await fs.lstat(path)
      return { isFile: info.isFile(), isDirectory: info.isDirectory(), size: info.size }
    },
  })
}

/**
 * 取当前配置对应的快照端口：配置指纹没变就复用，变了就换一个新实例。
 *
 * 旧实例在换掉之前先 `flush()`（best-effort）：索引是 300ms 防抖写的，
 * 直接丢弃实例会把刚写的几条快照留在磁盘上、却不在索引里（变成孤儿文件）。
 */
function ensureSnapshotPort(): SnapshotPort {
  const config = settings!.get().agent.snapshots
  const key = [
    config.enabled,
    config.keepPerFile,
    config.maxSnapshotBytes,
    config.totalBudgetBytes,
  ].join('|')
  if (snapshotPort === undefined) {
    snapshotConfigKey = key
    snapshotPort = createSnapshotPortFor(config)
    return snapshotPort
  }
  if (key === snapshotConfigKey) return snapshotPort
  const previous = snapshotPort
  void previous.flush().catch(() => undefined)
  snapshotConfigKey = key
  snapshotPort = createSnapshotPortFor(config)
  return snapshotPort
}

function ensureOfficePool(): OfficePool {
  officePool ??= new OfficePool({
    fork: () =>
      utilityProcess.fork(join(__dirname, 'office-worker.js'), [], {
        serviceName: 'aurora-office',
        env: {
          ...process.env,
          AURORA_OFFICECLI_PATH: resolveOfficeCliPath(),
          OFFICECLI_SKIP_UPDATE: '1',
          OFFICECLI_NO_AUTO_INSTALL: '1',
          OFFICECLI_NO_AUTO_RESIDENT: '1',
        },
      }) as unknown as OfficeChildLike,
    ...(logger === undefined ? {} : { logger: logger.child('office-worker') }),
  })
  return officePool
}

function resolveOfficeCliPath(): string {
  const override = process.env['AURORA_OFFICECLI_PATH']
  if (override !== undefined && override.trim() !== '') return override
  return app.isPackaged
    ? join(process.resourcesPath, 'officecli', 'officecli.exe')
    : join(app.getAppPath(), 'resources', 'officecli', 'officecli.exe')
}

function officeCliAvailable(): boolean {
  const binary = resolveOfficeCliPath()
  if (!existsSync(binary)) return false
  try {
    const version = readFileSync(join(binary, '..', 'VERSION.txt'), 'utf8')
    return version.includes('version=1.0.153')
  } catch {
    return false
  }
}

let computerTools: ComputerTools | undefined
let repoMapPort: ReturnType<typeof createRepoMapPort> | undefined
/** Office worker 池：懒启动；超时 / 崩溃后下一次请求重建。 */
let officePool: OfficePool | undefined
/** `set_setting` 装配器（docs/06 §12）：与电脑操控工具分开注册，互不摘除 */
let settingsTool: SettingsToolRegistry | undefined
/** 内置浏览器会话驱动（v35，docs/06 §27）：并发上限 / 空闲释放 / webview 操作 */
let browserAgent: BrowserAgentManager | undefined
/** 内置浏览器工具装配器（v35）：按 agent.browser.enabled 与权限档注册 / 摘除 */
let browserTools: { sync(): string[] } | undefined
/** `classisland_remind` 装配器（docs/05 §3.4 v3）：按桥接可用性注册 / 摘除 */
let classIslandTools: ClassIslandToolsRegistry | undefined
// Aurora Center（docs/12）：连接器 / 会话桥 / 工具表
let centerConnector: CenterConnector | undefined
let centerModelServices: CenterModelServices | undefined
/** 在线时定期重拉官方目录（管理员改协议 / 模型后无需重启客户端） */
let centerCatalogTimer: ReturnType<typeof setInterval> | undefined
let sessionBridge: SessionBridge | undefined
let centerTools: { sync(): string[] } | undefined
/**
 * center- 会话确认卡 → Center 网页端的下发通道（docs/12 §5.1）。
 * 连接器 open 后由 bindSessionEmit 绑定（与 SessionBridge 共用同一个发送函数），断开时置 undefined。
 */
let centerConfirmEmit: ((message: unknown) => void) | undefined
/** 设备授权登录控制器（docs/12 §4.3）：懒创建，整个生命周期复用（start 自带取消旧轮询） */
let deviceLoginController: DeviceLoginController | undefined
/** 本次设备授权使用的服务器地址（approved 后按它落库 center.serverUrl） */
let deviceLoginServerUrl = ''
/** 设备授权登录最终结果的渲染层订阅（center:deviceLoginResult 推送） */
const deviceLoginListeners = new Set<(result: CenterDeviceLoginResult) => void>()
const centerModelServicesListeners = new Set<(catalog: CenterOfficialModelCatalog | null) => void>()
const centerRuntimeNoticeListeners = new Set<(notice: CenterRuntimeNotice) => void>()
const centerFallbackNoticeKeys = new Set<string>()

function emitCenterRuntimeNotice(notice: CenterRuntimeNotice): void {
  for (const listener of centerRuntimeNoticeListeners) listener(notice)
}

function emitOfficialFallback(capability: 'llm' | 'imagegen' | 'tts' | 'stt', label: string): void {
  const key = `global:${capability}`
  if (centerFallbackNoticeKeys.has(key)) return
  centerFallbackNoticeKeys.add(key)
  emitCenterRuntimeNotice({
    capability,
    message: `Aurora Center 官方${label}模型不可用，已回落到本机模型`,
    at: new Date().toISOString(),
  })
}

/** 能力 → 回落提示里的中文名（与旧提示文案逐字一致）。 */
const OFFICIAL_FALLBACK_LABELS = {
  llm: '语言',
  tts: '语音合成',
  stt: '语音识别',
  imagegen: '图像生成',
} as const

/** 扩展工具七件套装配器（docs/06 §14）：与 set_setting 同级，不受 agent.tools.enabled 门控 */
let extensionTools: ExtensionToolsRegistry | undefined
let imageDisplayPort: ReturnType<typeof createImageDisplayPort> | undefined
/**
 * 图像工具装配器（看图 / 截屏 / 读剪贴板图片，docs/06 §25）：**按模型能力注册** ——
 * 当前生效模型没开图片输入时一个都不注册（判据与附件管线同源，见 `vision.ts`）。
 */
let imageTools: ImageToolsRegistry | undefined
/** Agent 内核自带工具装配器（todo / task，docs/06 §18/§19）：同样不受门控 */
let agentCoreTools: AgentCoreToolsRegistry | undefined
/** 任务清单端口（docs/06 §18）：`<userData>/todos/<sessionId>.json`，退出前 flush */
let todoPort: FileTodoPort | undefined
/** MCP 状态订阅（IPC 层与主进程内部共用，避免为状态再引入一次事件总线） */
const mcpStatusListeners = new Set<(statuses: McpServerStatus[]) => void>()

/**
 * 退出收尾是否已经跑起来（P1-12）。
 *
 * `before-quit` 会在一次退出里被**触发多次**（我们自己在 `finally` 里补发的 `app.quit()`、
 * 以及收尾期间用户再点一次「退出」）。收尾只能跑一遍，而**收尾进行中的那次退出必须继续挡住**
 * —— 否则重复的退出请求会让进程在 flush 落盘之前就退掉，正是 P1-12 要防的截断。
 */
let shuttingDown = false
/**
 * 收尾已完成、由我们主动补发 `app.quit()`（P1-12）。
 *
 * 这是 `before-quit` 里**唯一**放行退出的分支：没有它，补发的 `app.quit()` 会被自己的
 * `preventDefault()` 再次挡下 —— 收尾跑完进程也退不出去（半关停僵尸的另一种形态）。
 */
let quitAllowed = false

/** 单实例：二次启动聚焦并唤起交互窗（docs/02 §2.1） */
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    windows?.showChat()
    windows?.focus('chat')
  })

  app.setAppUserModelId('com.aurora.desktop')
  // 插件页面的自定义协议必须在 ready 之前登记特权（docs/14 §2.4）
  registerPluginPageScheme()

  app.whenReady().then(() => {
    void bootstrap().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      logger?.error('启动失败', { error: message })
      dialog.showErrorBox('Aurora 启动失败', message)
      app.quit()
    })
  })

  app.on('window-all-closed', () => {
    // 常驻托盘：窗口全部关闭不退出（docs/02 §7）
  })

  /**
   * 退出协议：**先挡住退出、收完再退**（P1-12，docs/02 §2.2）。
   *
   * 为什么不能是 `void shutdown()` 就走：Electron 的退出序列是
   * `before-quit → 逐窗 close → will-quit → quit`，任一窗口在 `close` 里 `preventDefault()`
   * 会**取消整次退出**；而 `shutdown()` 的第一个 `await` 就挂起了，各窗口的 `close` 会在
   * `quitting` 仍为 false 时到达 → 退出被取消、且**没有任何代码再调 `app.quit()`**：
   * 进程活着、托盘没了、窗口全隐藏、IPC 全失效、单实例锁仍被占（只能任务管理器杀）。
   * 即便时序侥幸，收尾（分类 drain 可等数秒 → 各 store flush）也会与退出序列并行竞速，
   * 最近几百毫秒的写入可能不落盘 —— 正是"退出前 flush"要防的事。
   *
   * 因此这里：
   * ① 同步 `prepareQuit()` 置位 `quitting`（各窗口 close 守卫据此放行，不再 preventDefault）；
   * ② `preventDefault()` 挡下本次退出（**同步**，不给窗口 close 任何插队机会）；
   * ③ 收尾跑完（`.finally`）再补发一次 `app.quit()`。
   *
   * ⚠️ 自动更新 `quitAndInstall` 与托盘退出**走同一个 before-quit**（electron-updater 的
   * `BaseUpdater.quitAndInstall` 只是 `setImmediate(() => app.quit())`，安装器已在此之前
   * spawn，且它只要求"应用最终退出"、不要求单次 quit 立即生效），所以本条对更新流程同样成立：
   * preventDefault 不会卡死安装，`finally` 一定会补上那一次 quit。
   */
  app.on('before-quit', (event) => {
    // 收尾完成后的那次 app.quit()：放行（这条分支之外一律不放行）
    if (quitAllowed) return
    // 收尾进行中：重复的退出请求继续挡住，绝不打断落盘
    if (shuttingDown) {
      event.preventDefault()
      return
    }
    shuttingDown = true
    // ① 先同步放行各窗口的 close 守卫（顺序不能与 ② 互换：中间任何一次 await 都会让
    //    窗口 close 在 quitting 仍为 false 时到达）
    windows?.prepareQuit()
    // ② 挡下本次退出
    event.preventDefault()
    // ③ 收完再退：`shutdown()` 内部逐段 catch，外面再兜一层，**保证 finally 无条件到达**
    //    （否则一次抛错就把进程永远留在"半关停"状态）
    void shutdown()
      .catch((error: unknown) => {
        logger?.error('退出收尾失败', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        quitAllowed = true
        app.quit()
      })
  })
}

/**
 * Center 图片附件的落盘根目录与保留个数（2026-10-18，docs/12 §5）。
 *
 * 网页端随 `session.input` 下发的图片先落到 `<userData>/center-attachments/`，
 * 再走与本地附件同一条准备链。一条消息一个目录：目录名以 13 位毫秒时间戳打头
 * （`<ts>-<rand>`），字典序即时间序，清理不必 stat 每个目录。
 */
const CENTER_ATTACHMENT_KEEP = 50

/** 一条远程消息的附件目录：`<userData>/center-attachments/<13 位时间戳>-<随机段>/`。 */
function centerAttachmentDir(root: string, now: number, random: string): string {
  return join(root, `${now}-${random}`)
}

/** 只保留最近 `keep` 个附件目录（清理失败只 warn：维护动作不能挡住消息发送）。 */
async function pruneCenterAttachmentDirs(
  root: string,
  keep: number,
  logger: Logger,
): Promise<void> {
  try {
    const names = (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
    const expired = selectExpiredFiles(names, keep)
    for (const name of expired) await fs.rm(join(root, name), { recursive: true, force: true })
    if (expired.length > 0) logger.debug('已清理旧的 Center 附件目录', { removed: expired.length })
  } catch (error) {
    logger.warn('清理 Center 附件目录失败', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function bootstrap(): Promise<void> {
  // 仅开发截图运行可强制主题；其余启动始终回到系统外观，且在建窗前生效。
  // 值两侧留空格也照收（`.trim()`）：否则 `AURORA_CAPTURE_THEME='dark '` 会静默回落 system，
  // 而 report.json 的 requestedTheme 又记着 `dark`，两边口径对不上（审查提出过）。
  const captureTheme =
    isDev && (process.env['AURORA_CAPTURE'] ?? '').trim() !== ''
      ? (process.env['AURORA_CAPTURE_THEME'] ?? '').trim()
      : undefined
  // 三档外观（v32）：截图运行由环境变量独占；其余启动由 `appearance.theme` 决定，
  // 这里先把「运行期独占标记」定下来，`syncAppearance()` 之后每次都要看它一眼（见该函数注释）。
  captureThemeOverride =
    captureTheme === 'dark' || captureTheme === 'light' ? captureTheme : undefined
  nativeTheme.themeSource = captureThemeOverride ?? 'system'

  // 1. 日志。自测的 userData 是临时目录且退出即删，因此自测日志写到固定位置，
  //    方便 `Get-Content "$env:TEMP\aurora-smoke-logs\aurora-*.log"` 查看断言结果。
  const userData = app.getPath('userData')
  const logsDir =
    smokeWorkspace === undefined ? join(userData, 'logs') : join(tmpdir(), 'aurora-smoke-logs')
  // 日志级别取自设置（docs/08 §6）：启动时读一次，之后由设置变更热更新。
  // 设置还没加载完，因此先用兜底值；第 2 步读完配置后立即同步（见 syncAdvanced）。
  logger = new FileLogger({ dir: logsDir, level: 'info', console: isDev })
  logger.info('Aurora 启动', {
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
    isDev,
    userData,
  })

  // 1.1 渲染层 CSP（docs/06 §10）。开发环境需放宽以允许 Vite dev server 的
  //     inline 预置脚本与 HMR websocket；生产环境只加载本地打包资源。
  //     放行 `blob:` 是 TTS 朗读的硬前提（docs/06 §13）：合成音频走 Blob 对象 URL，
  //     生产 CSP 的 `default-src 'self'` 会把它拦掉 —— 表现为「开发能播、打包不能播」。
  //     `font-src` 显式声明（P2 公式）：KaTeX 的字体随 bundle 本地化，file:// 下
  //     `'self'` 的匹配行为各浏览器有差异，写死 `'self' data:` 消除打包态隐患。
  //     两态各一条指令，缺任何一条都会让对应环境静音。
  const csp = isDev
    ? [
        "default-src 'self' data: blob: http://localhost:5173 ws://localhost:5173",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' http://localhost:5173",
        "style-src 'self' 'unsafe-inline'",
        "connect-src 'self' http://localhost:5173 ws://localhost:5173",
        "img-src 'self' data:",
        "media-src 'self' blob: data:",
        "font-src 'self' data: http://localhost:5173",
      ].join('; ')
    : [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "media-src 'self' blob:",
        "connect-src 'self'",
        "font-src 'self' data:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
      ].join('; ')

  /**
   * 只给 **Aurora 自己的窗口页面**注入 CSP（2026-10-03 修复）。
   *
   * 此前无条件注入每条响应 —— 包括右栏内置浏览器（`webview`）里加载的外部页面：
   * 那些页面被强加了 `default-src 'self'; script-src 'self'`（相对于**它自己的**源），
   * 于是内联脚本、CDN 脚本、外域样式/图片全被 Chromium 拒绝，页面白屏或半残
   * （最小复现：`webview` 加载带内联脚本 + 外域脚本的本地页，实测两条都被拒）。
   *
   * 判据用 `webContentsId` 归属而不是 URL 前缀：guest 是独立 webContents，
   * 不在 `BrowserWindow.getAllWindows()` 里 —— 与协议 / 端口 / 开发态 URL 形态无关，
   * `file://` 预览页同样按"不是自家窗口"跳过。webview 里**没有** CSP 是正确语义：
   * 外域页面本该由它自己的 CSP 约束，不是由 Aurora 的。
   */
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const isOwnWindow = BrowserWindow.getAllWindows().some(
      (win) => !win.isDestroyed() && win.webContents.id === details.webContentsId,
    )
    callback({
      responseHeaders: isOwnWindow
        ? { ...details.responseHeaders, 'Content-Security-Policy': [csp] }
        : { ...details.responseHeaders },
    })
  })

  // 1.2 权限请求（Design/betav2-spec.md §8.6）：只显式放行**自身窗口**的 `media`
  //     （麦克风，STT 录音依赖 getUserMedia），其余权限维持 Electron / Chromium 的
  //     默认语义（callback(true) = 与没有 handler 时的现状一致，不额外收窄）。
  //     保守取舍的理由：此前从未注册过权限 handler，所有请求都走默认路径；
  //     这里如果改成「未列出一律拒绝」，会静默改变若干内嵌页面的行为（最难排查的一类回归）。
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    if (permission === 'media') {
      const isOwnWindow = BrowserWindow.getAllWindows().some(
        (win) => !win.isDestroyed() && win.webContents.id === webContents.id,
      )
      callback(isOwnWindow || browserAgent?.allowsMedia(webContents.id) === true)
      return
    }
    callback(true)
  })

  // 1.5 提权换账户守卫（v0.2.8 审查修复）：UAC 若是**凭据**框（当前用户不在管理员组），
  //     提权实例会以另一个账户运行、%APPDATA% 随之切换 —— 界面上看起来像"配置与会话全丢了"
  //     （原数据其实躺在用户自己的 profile 里）。这里在**读配置之前**识别它：把原用户配置里的
  //     requireAdmin 关掉（自愈，下次启动就能正常跑），提示用户重启，然后退出 ——
  //     不进入"空配置 + 引导页"的假象。
  const switchedAccount = inspectElevatedUserData(process.argv, userData)
  if (switchedAccount !== undefined) {
    const fixed = disableRequireAdmin(join(switchedAccount.expected, 'config.json'))
    logger.warn('提权实例运行在另一个账户下，已阻止本次启动', {
      expected: switchedAccount.expected,
      actual: switchedAccount.actual,
      requireAdminDisabled: fixed,
    })
    dialog.showMessageBoxSync({
      type: 'warning',
      title: 'Aurora 未能以你的账户启动',
      message: fixed
        ? '提权把程序切到了另一个 Windows 账户，看不到你原来的数据。已为你关闭「以管理员身份运行」，请重新启动 Aurora。'
        : '提权把程序切到了另一个 Windows 账户，看不到你原来的数据。请手动关闭配置里的 general.requireAdmin（或改用本机管理员组账户）后重启。',
      buttons: ['退出'],
      noLink: true,
    })
    app.quit()
    return
  }

  // 2. 配置（Schema 校验 + 迁移 + safeStorage 凭据）
  const crypto = createSafeStorageCrypto()
  settings = new SettingsStore({
    dir: userData,
    crypto,
    logger: logger.child('settings'),
    onWriteError: (error) => logger?.error('配置写入失败', { error: error.message }),
  })
  const report = await settings.init()
  logger.info('配置就绪', {
    path: report.path,
    created: report.created,
    corrupted: report.corrupted,
    cryptoAvailable: report.cryptoAvailable,
    needsOnboarding: report.needsOnboarding,
    appliedMigrations: report.appliedMigrations,
  })
  if (!report.cryptoAvailable) {
    logger.warn('safeStorage 不可用，API Key 仅驻留内存')
  }
  // 结构化 trace（docs/06 §30）：默认关闭；开关在每次请求开始时现读，写盘异步降级。
  traceWriter = new TraceWriter({
    dir: join(userData, 'traces'),
    enabled: () => settings?.snapshot().advanced.trace.enabled === true,
    logger: logger.child('trace'),
  })

  // 2.1 高级页生效项（docs/08 §6）：日志级别、系统代理。
  //     这两项曾经只是「存进配置但无人消费」的假开关 —— 用户改了没效果、也查不出来。
  //     放在这里是因为必须在任何出网 / 写日志之前生效。
  logger.setLevel(settings.get().advanced.logLevel)
  netFetch = createNetFetch()
  await applyAdvancedNetwork(settings.get().advanced.proxy)

  // 2.2 管理员提权（v0.2.8，docs/08 §1、docs/09 §9）：未提权且配置要求时用 UAC 重新拉起
  //     一个管理员实例并退出自己 —— 必须在建窗 / 装托盘 / 连 Center **之前**，
  //     否则要多做一次"把已经起来的东西全部拆掉"的收尾（还可能有半截 WS 连接）。
  //     提权失败不阻断启动（继续以普通权限跑），失败原因进日志。
  const elevation = await ensureElevation({
    requireAdmin: settings.get().general.requireAdmin,
    packaged: app.isPackaged,
    argv: process.argv,
    execPath: process.execPath,
    userDataPath: userData,
    logger: logger.child('elevation'),
  })
  if (elevation === 'relaunched') {
    // 提权实例会接管单实例锁：**先把锁放开再退出**，否则子进程与"还没退干净的父进程"
    // 抢同一把锁，子进程会以"已有实例"为由立刻退出（用户看到的现象是双击后什么都没发生）。
    app.releaseSingleInstanceLock()
    app.quit()
    return
  }

  // 3. 系统感知（docs/06 §8.1）：时间 / 电源 / 网络 / 前台窗口 / 显示器 / 课程表
  //    显示器与课程表的数据源在主进程侧（Electron screen / 模式配置），以注入方式提供，
  //    使 `perception.ts` 保持不依赖 Electron、可单测。
  perception = new PerceptionHub({
    logger: logger.child('perception'),
    displayProvider: () => {
      try {
        const displays = screen.getAllDisplays()
        const primary = screen.getPrimaryDisplay()
        return {
          width: primary.size.width,
          height: primary.size.height,
          scaleFactor: primary.scaleFactor,
          count: displays.length,
        }
      } catch (error) {
        logger?.debug('显示器信息不可用，已降级为未知', { error: String(error) })
        return undefined
      }
    },
    scheduleProvider: async () => {
      try {
        return await currentScheduleProvider().getToday(new Date())
      } catch (error) {
        logger?.debug('课程表不可用，已降级为未知', { error: String(error) })
        return undefined
      }
    },
    // 课堂状态快照（docs/05 §3.4 v3）：取桥接 provider 缓存的最近一次快照。
    // 上面的 scheduleProvider 刚读过一次（内容变化时顺带刷新了缓存），
    // 因此这里拿到的是同一批数据；未启用桥接 / 桥接未提供 status 时为 undefined。
    classStatusProvider: () => {
      try {
        return classIslandProviderFor()?.getStatus().status
      } catch (error) {
        logger?.debug('课堂状态快照不可用，已降级为未知', { error: String(error) })
        return undefined
      }
    },
  })
  perception.start()

  // 4. 窗口
  const rendererDir = join(__dirname, '../renderer')
  windows = new WindowManager({
    settings,
    logger: logger.child('window'),
    preloadPath: join(__dirname, '../preload/index.js'),
    pluginPagePreloadPath: join(__dirname, '../preload/plugin-page.js'),
    rendererUrl: process.env['ELECTRON_RENDERER_URL'],
    rendererDir,
    isDev,
    iconPath: resolveWindowIcon(),
    backgroundThrottling: !smokeMode,
  })

  // 4.1 流光提醒（docs/07 §2.2.3）：Agent 工具 / 插件 / `ask_user` 三条来源共用的通道。
  //     在这里（`ask_user` 与插件装配**之前**）建：两者的旁路播报都按调用时点取它，
  //     顺序反了会拿到 undefined，表现为「提问时永远不弹提醒」。
  //     提醒细节全部来自设置（`notifications.*`，v38），每次 `show()` 现读：
  //     朗读 = 用户开关 && TTS 真的配置好（判据复用 `voiceReadiness`，与 Center 语音能力位同一份）。
  bannerService = new BannerService({
    logger: logger.child('banner'),
    present: (payload) => windows?.showBanner(payload) ?? false,
    hide: () => windows?.hideBanner(),
    smartGate: (request) => smartReminderService?.gate(request) ?? 'deliver',
    preferences: () => {
      const current = settings!.get()
      const notifications = current.notifications
      return {
        sound: notifications.sound,
        speak: notifications.speak && voiceReadiness(current).tts,
        volume: notifications.volume / 100,
        durationMs: notifications.durationMs,
        // v40：档位随载荷下发，渲染层据此挂 data-size（与窗口宽度的读取同源）
        size: notifications.size,
      }
    },
  })

  // 5. Skill 注册表（内置 skills/ + 用户技能目录）
  //    用户目录来自 `skills.userDir`（空串回落 `userData/skills`）——在此之前该配置项
  //    只是个死字段，运行时永远读 `userData/skills`（docs/08 §6）。
  skillsService = new SkillsService(
    {
      builtinDir: resolveBuiltinSkillsDir(),
      userData,
      logger: logger.child('skills'),
    },
    settings.get(),
  )
  await skillsService.init(settings.get())
  // 用户技能目录监听（docs/06 §22.3）：create-skill / 手动放入的技能自动重扫
  skillsService.startWatching()
  const skills = skillsService.kernel
  if (skillsService.status().failed > 0) {
    logger.warn('部分技能解析失败，已跳过', { count: skillsService.status().failed })
  }

  // 6. 模式装配
  const modes = new ModeManager(logger.child('mode'))
  const modeContext: ModeContext = {
    settings: {
      get: () => settings!.get(),
      mutate: (mutator) => settings!.mutate(mutator),
    },
    windows: {
      showChat: () => windows?.showChat(),
      notify: (title, body, openPath) => notify(title, body, openPath),
    },
    proactive: {
      requestGuide: (mode, reason) => {
        logger?.info('请求主动引导', { mode, reason })
        windows?.showChat()
      },
      cancelGuide: (mode) => logger?.debug('取消主动引导', { mode }),
    },
    fs: {
      exists: async (path) => {
        try {
          await fs.access(path)
          return true
        } catch {
          return false
        }
      },
      isDirectory: async (path) => {
        try {
          return (await fs.stat(path)).isDirectory()
        } catch {
          return false
        }
      },
      ensureDir: async (path) => {
        await fs.mkdir(path, { recursive: true })
      },
      resolveUserPath: (path) => {
        const trimmed = path.trim()
        if (trimmed.startsWith('~'))
          return join(app.getPath('home'), trimmed.slice(1).replace(/^[\\/]/, ''))
        if (
          /^[a-zA-Z]:[\\/]/.test(trimmed) ||
          trimmed.startsWith('/') ||
          trimmed.startsWith('\\\\')
        )
          return trimmed
        return join(app.getPath('home'), trimmed)
      },
    },
    logger: logger.child('mode-ctx'),
    state: new Map<string, unknown>(),
  }
  modes.register(createClassroomMode())
  modes.register(createWorkMode())

  await modes.init(modeContext)
  const guides = new GuideRunner({
    manager: modes,
    ctx: modeContext,
    logger: logger.child('guide'),
  })

  // 7. 依赖装配 + IPC
  const paths = {
    userData,
    logs: logsDir,
    config: settings.path,
    builtinSkills: resolveBuiltinSkillsDir(),
  }

  // 7.0 本机用量账本（docs/14 §4.1）：插件 `ctx.usage` 的唯一数据源。
  //     只按本地日期记计数（Token / 生图 / 语音），不进 settings、不升 CONFIG_VERSION。
  usageStats = new UsageStatsStore({
    file: join(userData, 'usage-stats.json'),
    logger: logger.child('usage-stats'),
  })
  await usageStats.init()
  centerTransferStore = new CenterFileTransferStore({
    file: join(userData, 'center-file-transfers.json'),
    logger: logger.child('center-transfers'),
    onChanged: (record) => windows?.sendTo('chat', IPC.center.transfersChanged, record),
    // 账本被清空（插件 `ctx.transfer.clear()`）→ 渲染层重拉快照
    onCleared: () => windows?.sendTo('chat', IPC.center.transfersChanged, null),
  })
  // 7.0.1 传输活动登记表（docs/12 §5）：三条传输路径共用同一份在途视图。
  //       插件端口（`ctx.transfer.*`）与「取消在途传输」都从这里走。
  transferActivity = new TransferActivityRegistry()
  transferActivity.onChange((snapshot) => {
    const event = snapshot.state === 'active' ? 'transfer.progress' : 'transfer.completed'
    // 传输事件额外要求 `transfer` 权限：清单里写明订阅 ≠ 授权看这些内容
    void pluginManager?.deliverEvent(event, toPluginTransferEvent(snapshot), 'transfer')
  })
  // 7.0.2 局域网入站放行（docs/12 §7）：直传监听的是随机端口，
  //       防火墙只能按程序放行 —— 缺规则时启动自动申请一次（会弹 UAC）。
  lanNetworkAccess = new LanNetworkAccess({
    logger: logger.child('lan-network'),
    stateFile: join(userData, 'lan-network-access.json'),
    appPath: process.execPath,
  })

  // 7.1 Agent 内核装配（docs/06）：会话 → 工具表 → Skill → MCP → 内核 host
  sessions = new SessionStore({
    dir: join(userData, 'sessions'),
    logger: logger.child('session'),
    onWriteError: (error) => logger?.error('会话写入失败', { error: error.message }),
  })
  // 计划模式（/plan，docs/06 §29）：状态存会话 meta，正文落 <userData>/plans/。
  // `isBusy` 用闭包读 `agent`（agent 在下方才构造）：工具执行 / 批准时早已就位。
  planService = createPlanService({
    sessions,
    files: createPlanFileStore({
      dir: join(userData, 'plans'),
      logger: logger.child('plan-files'),
    }),
    isBusy: (sessionId) => agent?.isBusy(sessionId) === true,
    logger: logger.child('plan'),
  })
  tools = new ToolRegistry()
  // 7.0 插件系统（docs/14）：清单优先 —— 先把已安装 / 开发目录插件的贡献读进内存并注册，
  // 进程启动推迟到首次 `syncToolRegistries()` 之后（fire-and-forget），不拖慢启动。
  pluginManager = new PluginManager({
    userData,
    hostVersion: app.getVersion(),
    logger: logger.child('plugin'),
    processFactory: createUtilityPluginProcessFactory(join(__dirname, 'plugin-host.js')),
    getSettings: () => settings!.get(),
    // 贡献变化（启停 / 信任 / 安装 / 开发目录热重载）→ 工具表 + Skill 目录 + 渲染层
    onChanged: () => syncPluginContributions(),
    onOpenPanel: (pluginId, panelId) => {
      windows?.sendTo('chat', IPC.plugins.openPanel, { pluginId, panelId })
    },
    // `emitEvent` → 自动化引擎的 `plugin-event` 触发器（引擎在本函数末尾才装配，
    // 这里用闭包现取，不能捕获构造瞬间的 undefined）
    onAutomationEvent: (payload) => {
      void automationEngine
        ?.emitPluginEvent({ pluginId: payload.pluginId, event: payload.event })
        .catch((error: unknown) => {
          logger?.warn('插件事件自动化触发失败', {
            pluginId: payload.pluginId,
            event: payload.event,
            error: String(error),
          })
        })
    },
    notify: (input) => notifications?.notify(input) ?? false,
    // 插件 `ctx.banner`（docs/07 §2.2.3）：与 Agent 工具走**同一个** BannerService，
    // 排队 / 去重 / 降级因此不会出现两套行为。返回 false = 没显示（不是异常）。
    banner: (input) => bannerService?.show(input, { source: 'plugin' }).ok ?? false,
    progress: {
      start: (pluginId, input) => {
        const id = bannerService?.startProgress(input, { source: 'plugin', ownerId: pluginId })
        return id === undefined ? undefined : `plugin:${pluginId}:${id}`
      },
      update: (pluginId, id, input) =>
        bannerService?.updateProgress(id.replace(`plugin:${pluginId}:`, ''), input, pluginId) ??
        false,
      finish: (pluginId, id) =>
        bannerService?.finishProgress(id.replace(`plugin:${pluginId}:`, ''), pluginId) ?? false,
      finishOwner: (pluginId) => bannerService?.finishProgressOwner(pluginId),
    },
    // 临时对话框（docs/14 §5.8）：窗口由 `PluginDialogManager` 创建；插件进程退出时
    // 这里把它留下的对话框按取消结算（绝不常驻）。
    openDialog: (input) => {
      if (dialogManager === undefined) {
        return Promise.reject(new Error('临时窗口宿主未装配'))
      }
      return dialogManager.open(input.pluginId, input.dialogId, input.params)
    },
    closeDialogs: (pluginId) => dialogManager?.closePlugin(pluginId),
    // 插件 `ctx.usage.summary`（docs/14 §4.1）：只读汇总本机账本，不含任何内容 / 凭据。
    usageSummary: (query) => usageStats!.summary(query),
    // 插件 `ctx.transfer.*`（docs/14 §4.2）：三条传输路径共用的登记表。
    // 记录里的 `path` 是本机绝对路径（与渲染层一致；插件进程本就有同等权限）。
    transfers: {
      list: async (limit): Promise<PluginTransferRecord[]> => {
        const items = (await centerTransferStore?.list()) ?? []
        return items.slice(0, limit ?? items.length).map((record) => ({
          id: record.id,
          direction: record.direction,
          transport: record.transport,
          name: record.name,
          size: record.size,
          completedAt: record.completedAt,
          ...(record.path === undefined ? {} : { path: record.path }),
          ...(record.fileId === undefined ? {} : { fileId: record.fileId }),
        }))
      },
      active: async (): Promise<PluginTransferProgress[]> =>
        (transferActivity?.active() ?? []).map(toPluginTransferProgress),
      cancel: async (id) => transferActivity?.cancel(id) ?? false,
      clear: async () => ({ cleared: (await centerTransferStore?.clear()) ?? 0 }),
      prepare: async (input): Promise<PluginTransferPrepared> => {
        // 票据强制绑定「配置里的 Center 服务器 origin」：插件拿不到向任意站点
        // 开接收口的能力（与网页端流程同源）。
        const origin = httpOriginOf(settings!.get().center.serverUrl)
        if (origin === undefined) {
          throw new TransferPortError('Aurora Center 尚未配置', 'E_NOT_CONFIGURED')
        }
        if (input.origin !== undefined && input.origin !== origin) {
          throw new TransferPortError('origin 与配置的 Center 服务器不同源', 'E_INVALID_ARGUMENT')
        }
        if (lanTransferService === undefined) {
          throw new TransferPortError('局域网直传服务尚未就绪', 'E_NOT_READY')
        }
        const offer = await lanTransferService.prepare({
          name: input.name,
          size: input.size,
          origin,
        })
        return { urls: offer.urls, token: offer.token, expiresAt: offer.expiresAt }
      },
    },
    resolveFetch: () => netFetch,
    // 插件主动推送（`ctx.ui.panelEvent`）：桌面小组件走自己的窗口，其余走对应渲染窗口。
    // 同一事件只投给发起插件自己的目标（manager 已校验归属）。
    onPanelEvent: (event) => {
      if (event.widgetId !== undefined) {
        const info = pluginManager
          ?.widgetContributions()
          .find((item) => item.pluginId === event.pluginId && item.id === event.widgetId)
        if (info?.slot === 'desktop') {
          widgetManager?.sendTo(event.pluginId, event.widgetId, IPC.plugins.widgetEvent, event)
        } else {
          windows?.sendTo('edge-bar', IPC.plugins.widgetEvent, event)
        }
        return
      }
      windows?.sendTo('chat', IPC.plugins.panelEvent, event)
      // Center 侧栏面板（docs/12 §6.5）：网页端订阅了该面板时才上行（connector 内判定）
      centerConnector?.notifyPanelEvent(event)
    },
  })
  await pluginManager.init()
  // 桌面小组件（docs/14 §5.3）：按布局文件创建 / 销毁浮动卡片；布局独立于 settings。
  widgetManager = new WidgetManager({
    liquidGlass: () => settings?.get().appearance.liquidGlass === true,
    userData,
    logger: logger.child('plugin-widget'),
    isDev,
    preloadPath: join(__dirname, '../preload/index.js'),
    pluginPagePreloadPath: join(__dirname, '../preload/plugin-page.js'),
    rendererUrl: process.env['ELECTRON_RENDERER_URL'] ?? '',
    rendererDir,
    contributions: () => pluginManager?.widgetContributions() ?? [],
  })
  await widgetManager.init()
  settings.onChange(() => widgetManager?.syncWallpaper())
  // 插件临时对话框（docs/14 §5.8）：按需创建、结算即销毁；`focusable: true` 让用户可以键入文字。
  dialogManager = new PluginDialogManager({
    logger: logger.child('plugin-dialog'),
    isDev,
    preloadPath: join(__dirname, '../preload/index.js'),
    pluginPagePreloadPath: join(__dirname, '../preload/plugin-page.js'),
    rendererUrl: process.env['ELECTRON_RENDERER_URL'] ?? '',
    rendererDir,
    // 只允许启用 + 声明 ui.dialogs 的对话框；停用 / 卸载后立即查不到
    dialogOf: (pluginId, dialogId) =>
      pluginManager?.dialogs().find((item) => item.pluginId === pluginId && item.id === dialogId),
  })
  // 窗口创建同样推迟到 `registerIpc()` 之后（见 `dialogManager.markReady()`）：
  // 对话框渲染层挂载即调用 `plugins:dialogInfo`，提前建窗会拿到 "No handler registered"。
  // 窗口创建推迟到 `registerIpc()` 之后（见 `widgetManager.markReady()`）：
  // 渲染层挂载即调用 plugins:list / settings:get，提前建窗会拿到 "No handler registered"。
  // 插件页面协议（`aurora-plugin://`）：路径 realpath 前缀 + MIME 白名单 + CSP（docs/14 §2.4）
  registerPluginPageProtocol(pluginManager, logger.child('plugin-page'))
  // 插件市场客户端（P4）：公开列表 / 下载校验 / 更新检查；Center 未配置时如实返回空态
  const pluginMarketplace = new PluginMarketplaceClient({
    manager: pluginManager,
    getCenter: () => {
      const current = settings!.get()
      return {
        enabled: current.center.enabled,
        serverUrl: current.center.serverUrl,
        token: settings!.getSecret('center.token'),
      }
    },
    fetchImpl: () => netFetch,
    logger: logger.child('plugin-market'),
  })
  // 插件 Skill 目录参与 `builtin → plugin → user` 扫描（内置同名优先、用户同名覆盖插件）
  await skillsService.setPluginDirs(pluginManager.skillDirs())
  pluginTools = registerPluginTools({
    tools,
    manager: pluginManager,
    getSettings: () => settings!.get(),
    logger: logger.child('tools'),
  })
  const skillBridge = new SkillsBridge(skills)
  skillBridge.registerInto(tools)

  // 7.1 电脑操控工具（docs/06 §11）：按 `agent.tools.*` 注册全部工具。
  //     必须在内核（KernelAgentHost）构造前装配，否则第一次请求的工具表是空的。
  //     `sync()` 是唯一的开关落地点：这里一次、`onSettingsChanged` 一次 → 改完立即生效。
  //     缺省工作目录 / 搜索根由装配层按 §5.1 三级回落现算（项目根 > workspaceDir > 主目录，
  //     `effectiveWorkspaceDir` 与下面 `projectRoot` 同源）；runner 的 `defaultCwd` 只是
  //     「缺省目录本身不存在」时的最后兜底，真正的边界校验在 command-runner / file-port
  //     的 `resolveWithin`（于是 `agent.tools.workspaceDir` 改完不用重建 runner）。
  //
  // 7.1.1 `set_setting`（docs/06 §12）：AI 修改自身配置的唯一入口。
  //     写入复用 IPC 层同一个 `applyPatch`（局部合并 + 凭据抽取 + 广播）；
  //     绑定它所需的 `DesktopDeps`（下面的 `deps`）在后半段才装配，因此这里传 getter，
  //     真正的取值发生在第一次写入时。
  const settingsPort: SettingsToolPort = createSettingsPort({
    settings,
    applyPatch: () => createSettingsWriter(deps),
    logger: logger.child('settings-tool'),
    // 回滚分支走 `mutate`（不广播）：补一次工具注册表重建，别让工具闭包停在坏值实例上
    notifyChanged: () => syncToolRegistries(),
  })
  // ⚠️ 声明顺序承重：`projectLogger` 必须在下方 `sessionProjects` / `registerComputerTools`
  // 装配**之前**声明 —— 这些装配的 `sync()` 在启动序就会取日志闭包，若留在装配之后才声明，
  // getter 执行时即 TDZ `Cannot access 'projectLogger' before initialization`，表现为
  // **启动直接失败**（单测全用假装配器，覆盖不到真实装配时序，只有 AURORA_SMOKE 抓得到）。
  const projectLogger = logger?.child('project')
  // 会话级项目解析（v17，docs/06 §5.1）：每个会话可绑定 projects.list 里的一项
  // （`sessions/<id>.json` 的 meta.projectId，经 `chat:setSessionProject` 写入）。
  // 2026-09-30 会话三分（docs/06 §4）起再插入会话空间一级（meta.space）：
  // Agent 空间（未标记 / 'agent'，含 quick 与历史会话）→ 固定 `桌面\Aurora`，
  // Work 空间（'work'）→ modes.work.workspaceDir（v25 起全局 current 已退役，无该回落级）。
  // 缺省 cwd / 搜索根、项目根边界（file-port / command-runner 的 workspaceRoot）、
  // 项目根边界与 AGENTS.md 注入**全部**走这一个解析器（session-project.ts）。
  // 同步取值走 `projectOf` / `spaceOf`（内存缓存；装配层不变量：会话的工具执行之前
  // agentLoop 必然已读过该会话）；确认钩子 / 指令注入允许 await，先 `projectIdOf` 预热再取。
  // Agent 空间目录懒创建：首次有 Agent 会话解析到它时建一次（失败只 warn —— 目录不存在时
  // file-port 的 realpath 校验退到最近存在的父目录，链路仍能工作）。
  const agentWorkspaceDir = agentDesktopDir(app.getPath('home'))
  let agentWorkspaceEnsured = false
  const ensureAgentWorkspaceDir = (): string => {
    if (!agentWorkspaceEnsured) {
      agentWorkspaceEnsured = true
      fs.mkdir(agentWorkspaceDir, { recursive: true })
        .then(() => logger?.debug('Agent 工作区目录就绪', { dir: agentWorkspaceDir }))
        .catch((error: unknown) => {
          logger?.warn('Agent 工作区目录创建失败（链路继续，落盘时按最近存在父目录校验）', {
            dir: agentWorkspaceDir,
            error: error instanceof Error ? error.message : String(error),
          })
        })
    }
    return agentWorkspaceDir
  }
  const sessionProjects = createSessionProjectResolver({
    getSettings: () => settings!.get(),
    getProjectId: (sessionId) =>
      sessionId === undefined || sessionId === '' ? undefined : sessions!.projectOf(sessionId),
    worktreeRoot: (id, projectId, root): string | undefined =>
      worktrees.rootFor(id, projectId, root),
    sessionSpaceOf: (sessionId) =>
      sessionId === undefined || sessionId === '' ? 'agent' : sessions!.spaceOf(sessionId),
    agentDir: ensureAgentWorkspaceDir,
    homeDir: () => app.getPath('home'),
    cwd: process.cwd(),
  })
  const worktreeEnabled = () => process.env['AURORA_MANAGED_WORKTREES'] === '1'
  const worktreeDirectory = join(userData, 'agent-worktrees')
  const worktreeGit = createWorkspaceGit(join(worktreeDirectory, 'no-hooks'))
  const worktrees: WorktreeService = new WorktreeService({
    directory: worktreeDirectory,
    git: worktreeGit,
    enabled: worktreeEnabled,
    projectOf: (id) => {
      const projectId = sessions!.projectOf(id)
      const root = sessionProjects.sourceProjectRootOf(id)
      return projectId && root ? { id: projectId, root } : undefined
    },
    isBusy: async (id) =>
      agent?.isBusy(id) === true ||
      childTaskService?.busy(id) === true ||
      ((await jobStore?.list({ sessionId: id, limit: 0 })) ?? []).some(
        (job) => job.status === 'paused' || job.status === 'running' || job.status === 'queued',
      ),
  })
  await worktrees.load()
  const managedRoot = (sessionId: string | undefined): string | null | undefined => {
    if (sessionId === undefined) return undefined
    const parent = parentSessionIdOf(sessionId)
    if (!worktrees.record(parent)) return undefined
    if (worktrees.isBusy(parent)) return null
    const projectId = sessions!.projectOf(parent)
    const sourceRoot = sessionProjects.sourceProjectRootOf(parent)
    return projectId && sourceRoot
      ? (worktrees.rootFor(parent, projectId, sourceRoot) ?? null)
      : null
  }
  const managedTools = [
    'read_file',
    'list_dir',
    'grep',
    'glob',
    'repo_map',
    'write_file',
    'edit_file',
    'todo_read',
    'todo_write',
    'ask_user',
  ]
  const managedAllowedTools = () =>
    restrictedSandboxReady() ? [...managedTools, 'run_command'] : managedTools
  const worktreeVerification = new WorktreeVerification({
    directory: join(worktreeDirectory, 'checks'),
    git: worktreeGit,
    workspaceForSession: (id) => (managedRoot(id) ? worktrees.record(id) : undefined),
    workspaceForId: async (workspaceId) => {
      const id = worktrees.sessionFor(workspaceId)
      if (id === undefined || worktrees.isBusy(id)) return undefined
      await sessions!.projectIdOf(id)
      return worktrees.check(id)
    },
    run: async (workspace, source, command, signal, execution) => {
      if (
        !sandboxDriver ||
        !restrictedSandboxReady() ||
        managedRoot(workspace.sessionId) !== workspace.root
      ) {
        return {
          command,
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          aborted: false,
          durationMs: 0,
          cwd: source,
        }
      }
      return sandboxDriver.runCommand({
        command,
        shell: 'cmd',
        ...(execution?.testFiles === undefined ? {} : { nodeTestFiles: execution.testFiles }),
        ...(execution?.typecheck === undefined ? {} : { typecheck: execution.typecheck }),
        cwd: source,
        projectRoot: source,
        timeoutMs: 30_000,
        maxOutputBytes: 512 * 1024,
        ...(signal === undefined ? {} : { signal }),
      })
    },
  })
  await worktreeVerification.load()
  const worktreeStarts = new Map<string, { workspaceId: string; content: WorkspaceContent }>()
  const lastWorktreeReview = new Map<
    string,
    { start: WorkspaceContent; snapshotPaths: ReadonlySet<string> }
  >()
  // 工具执行链的取值视图：子代理（task）的 `-sub` 会话 id 先剥回父会话再解析 ——
  // 缺省 cwd / 搜索根 / 边界根跟随**父会话**的工作目录（docs/06 §19，确认链同款钉回）；
  // todo 清单等状态隔离仍按 `-sub`（不经此视图）。确认 / AGENTS.md / workspaceHint
  // 不会收到 `-sub` id，继续直用 sessionProjects。
  const toolchainProjects = adaptForSubagent(sessionProjects)
  if (process.platform === 'win32' && sandboxDriver === undefined) {
    sandboxDriver = createWindowsSandboxDriver({
      baseDir: join(userData, 'sandbox-host'),
      logger: logger.child('sandbox'),
      enabled: () => process.env['AURORA_SANDBOX_DISABLE'] !== '1',
      onStatusChange: () => {
        // 驱动就绪或失活（含 broker 意外退出）时立即重算工具注册与出站白名单。
        syncToolRegistries()
        void reconcileProcessesNow().catch(() => undefined)
      },
    })
    // 启动即异步预热驱动探针；探针完成（成功或失败）后同步工具表，使受限开关与驱动状态一致。
    void sandboxDriver.probe(true).then(() => {
      syncToolRegistries()
    })
  }
  commandPolicyRuntime = createCommandPolicyRuntime({
    getSettings: () => settings!.get(),
    sessionPermission: (id) => sessions!.permissionModeOf(parentSessionIdOf(id)),
    sessionProjectId: (id) => sessions!.projectOf(parentSessionIdOf(id)),
    sessionProjectRoot: (id) => toolchainProjects.boundaryRoot(id),
    restricted: restrictedExecutionEnabled,
    endpointAvailable: restrictedSandboxReady,
    logger: logger.child('command-policy'),
  })
  // 阶段 06 T06.6：持久后台进程服务。只在 Windows 隔离驱动存在时装配；
  // 默认受限开关关闭 → 工具不注册、IPC 列表为空、零宿主回落。
  if (sandboxDriver !== undefined) {
    persistentProcessService = new PersistentProcessService({
      driver: sandboxDriver,
      readAuthority: (scope) => {
        const generation = processPolicyGenerations.get(scope.sessionId)
        if (generation === undefined) return undefined
        return { policyGeneration: generation, executionHandle: commandPolicyRuntime!.handle() }
      },
      authorizeStart: async (scope) => {
        await refreshProcessPolicyGeneration(scope.sessionId)
        return restrictedSandboxReady()
      },
      // 隔离 PTY 矩阵实测未通过（artifacts/06/pty-support-matrix.json）→ 明确拒绝 PTY，零宿主回落。
      ptySupported: () => false,
      onChange: (sessionId) => {
        windows?.sendTo('chat', IPC.process.changed, { sessionId })
      },
      // 逐次输入策略复核：除工具层 confirm 外，服务层再核对一次策略代次 / 撤权 / 撤销。
      authorizeInput: async (scope) => {
        await refreshProcessPolicyGeneration(scope.sessionId)
        return restrictedSandboxReady()
      },
    })
    processReconcileTimer = setInterval(() => {
      void reconcileProcessesNow().catch(() => undefined)
    }, 2000)
    processReconcileTimer.unref?.()
  }
  const processToolPort = createProcessToolPort({
    service: () => persistentProcessService,
    available: () => restrictedExecutionEnabled() && restrictedSandboxReady(),
    getSettings: () => settings!.get(),
    sessionPermission: (id) => sessions!.permissionModeOf(parentSessionIdOf(id)),
    isPlanActive: (id) => planService?.isActiveSync(id) === true,
    projectRootOf: (id) => toolchainProjects.boundaryRoot(id),
    evaluate: (request) => commandPolicyRuntime!.evaluate(request),
    refreshGeneration: (id) => refreshProcessPolicyGeneration(id),
    logger: logger.child('process'),
  })
  const repoMapEnabled = () =>
    process.env.AURORA_REPO_MAP === '1' &&
    !restrictedExecutionEnabled() &&
    settings!.get().agent.tools.enabled &&
    settings!.get().agent.tools.search.enabled
  repoMapPort = createRepoMapPort({
    enabled: repoMapEnabled,
    projectRootOf: (id) =>
      managedRoot(id) === null ? undefined : sessionProjects.projectRootOf(id),
    fork: () =>
      utilityProcess.fork(join(__dirname, 'repo-map-worker.js'), [], {
        serviceName: 'Aurora Repo Map',
        execArgv: ['--max-old-space-size=256'],
      }),
  })
  computerTools = registerComputerTools({
    sessionPermission: (id) => sessions!.permissionModeOf(parentSessionIdOf(id)),
    evaluateCommand: (request) => commandPolicyRuntime!.evaluate(request),
    restricted: restrictedExecutionEnabled,
    endpointAvailable: restrictedSandboxReady,
    restrictedToolNames: () =>
      restrictedExecutionEnabled() ? restrictedAllowedToolNames() : undefined,
    processTools: {
      enabled: () => restrictedExecutionEnabled() && restrictedSandboxReady(),
      port: processToolPort,
    },
    repoMap: { enabled: repoMapEnabled, port: repoMapPort },
    tools,
    getSettings: () => settings!.get(),
    logger: logger.child('tools'),
    homeDir: () => app.getPath('home'),
    // 缺省工作目录 / 搜索根：**按会话**即时解析（会话绑定项目 > 全局链），工具执行期现调
    sessionWorkspaceDir: (sessionId) => toolchainProjects.workspaceDir(sessionId),
    run: createCommandRunner({
      defaultCwd: process.cwd(),
      maxOutputBytes: 1024 * 1024,
      // cwd 边界按会话解析（会话绑定项目 > 全局当前项目）；子代理剥回父会话
      workspaceRoot: (sessionId) => toolchainProjects.boundaryRoot(sessionId),
      executionHandle: () => commandPolicyRuntime?.handle(),
      useSandbox: (id) => restrictedExecutionEnabled() || managedRoot(id) !== undefined,
      // 受限模式只认会话显式绑定的项目根（projectRootOf），不回落桌面或主目录。
      sandboxProjectRoot: (sessionId) =>
        sessionId === undefined || sessionId === ''
          ? undefined
          : managedRoot(sessionId) === null
            ? undefined
            : sessionProjects.projectRootOf(parentSessionIdOf(sessionId)),
      sandboxRun: (request) => {
        if (sandboxDriver === undefined || !restrictedSandboxReady()) {
          return Promise.resolve({
            command: request.command,
            exitCode: null,
            stdout: '',
            stderr: '命令未执行（isolation-unavailable）',
            timedOut: false,
            aborted: false,
            durationMs: 0,
            cwd: request.cwd ?? request.projectRoot,
          })
        }
        return sandboxDriver.runCommand({
          command: request.command,
          shell: request.shell === 'cmd' ? 'cmd' : 'powershell',
          cwd: request.cwd ?? request.projectRoot,
          projectRoot: request.projectRoot,
          timeoutMs: request.timeoutMs ?? 60_000,
          maxOutputBytes: 1024 * 1024,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      },
      authorize: (request) =>
        commandPolicyRuntime!.evaluate({
          sessionId: request.sessionId,
          origin: request.origin,
          confirmation: request.confirmation,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          ...(request.policyGeneration === undefined
            ? {}
            : { policyGeneration: request.policyGeneration }),
          ...(request.executionHandle === undefined
            ? {}
            : { executionHandle: request.executionHandle }),
        }),
      logger: logger.child('tools'),
    }),
    files: createNodeFilePort({
      allowOutsideReads: true,
      strictWorkspaceRoot: managedRoot,
      // 六个文件方法的项目根边界同样按会话解析（与 runner 同一个取值器，别再抄第三份；子代理剥回父会话）
      workspaceRoot: (sessionId) => toolchainProjects.boundaryRoot(sessionId),
      logger: logger.child('tools'),
      snapshots: filePortSnapshots,
    }),
    office: createNodeOfficePort({
      allowOutsideReads: true,
      pool: ensureOfficePool(),
      snapshots: filePortSnapshots,
      workspaceRoot: (sessionId) => toolchainProjects.boundaryRoot(sessionId),
      renderRoot: join(userData, 'office-previews'),
      logger: logger.child('office'),
    }),
    officeAvailable: officeCliAvailable,
    open: createShellOpenPort({
      urlMode: () => settings!.get().agent.tools.open.urlMode,
      present: (target, sessionId) => {
        windows?.showChat()
        windows?.sendTo('chat', IPC.preview.show, {
          sessionId,
          url: target,
          display: target,
          title: '模型打开的网址',
        })
      },
    }),
  })
  settingsTool = registerSettingsTool({ tools, port: settingsPort, logger: logger.child('tools') })
  const centerSettings = createCenterAwareSettingsStore(settings, {
    serviceOf: (capability) => centerModelServices?.service(capability),
    catalogLoaded: () => centerModelServices?.loaded() === true,
    noticeFallback: (capability) =>
      emitOfficialFallback(capability, OFFICIAL_FALLBACK_LABELS[capability]),
    logger: logger.child('center-official'),
  })
  // 7.1.2 STT / 生图服务（docs/06 §15）：出网走注入的 netFetch（代理生效），
  //     生图落盘到 `userData/generated`（imagegen:read 的白名单根，见 ipc.ts 的路径校验）。
  const centerSttService = createSttService({
    settings: centerSettings,
    logger: logger.child('stt'),
    resolveFetch: () => netFetch,
  })
  const localSttService = createSttService({
    settings,
    logger: logger.child('stt-local'),
    resolveFetch: () => netFetch,
  })
  const sttService = {
    transcribe: async (input: Parameters<typeof centerSttService.transcribe>[0]) => {
      const current = settings!.get()
      const route = resolveCapabilityRoute(
        '语音输入',
        current.stt,
        current.center.officialModels.stt.enabled,
        CENTER_OFFICIAL_PROVIDER_IDS.stt,
        (providerId, provider) =>
          provider.baseUrl.trim() !== '' &&
          provider.model.trim() !== '' &&
          settings!.getSecret(`stt.providers.${providerId}.apiKey`) !== '',
      )
      if (route.mode === 'error') throw new Error(route.message)
      let result: Awaited<ReturnType<typeof centerSttService.transcribe>>
      if (route.mode === 'local') {
        result = await localSttService.transcribe({ ...input, providerId: route.providerId })
      } else {
        try {
          result = await centerSttService.transcribe(input)
        } catch (error) {
          emitOfficialFallback('stt', '语音识别')
          logger?.warn('Center 官方 STT 失败，回落本机模型', { error: String(error) })
          if (route.fallbackProviderId === undefined) throw error
          result = await localSttService.transcribe({
            ...input,
            providerId: route.fallbackProviderId,
          })
        }
      }
      // 只在**成功**返回后计数（失败 / 超时不进账本，docs/14 §4.1）
      usageStats?.recordStt(result.text.length)
      return result
    },
  }
  const centerImageGenService = createImageGenService({
    settings: centerSettings,
    logger: logger.child('imagegen'),
    generatedDir: join(userData, 'generated'),
    resolveFetch: () => netFetch,
  })
  const localImageGenService = createImageGenService({
    settings,
    logger: logger.child('imagegen-local'),
    generatedDir: join(userData, 'generated'),
    resolveFetch: () => netFetch,
  })
  const imageGenService = {
    generate: async (input: Parameters<typeof centerImageGenService.generate>[0]) => {
      const current = settings!.get()
      const route = resolveCapabilityRoute(
        '图像生成',
        current.imagegen,
        current.center.officialModels.imagegen.enabled,
        CENTER_OFFICIAL_PROVIDER_IDS.imagegen,
        (providerId, provider) =>
          provider.baseUrl.trim() !== '' &&
          provider.model.trim() !== '' &&
          settings!.getSecret(`imagegen.providers.${providerId}.apiKey`) !== '',
      )
      if (route.mode === 'error') throw new Error(route.message)
      let result: Awaited<ReturnType<typeof centerImageGenService.generate>>
      if (route.mode === 'local') {
        result = await localImageGenService.generate({ ...input, providerId: route.providerId })
      } else {
        try {
          result = await centerImageGenService.generate(input)
        } catch (error) {
          emitOfficialFallback('imagegen', '图像生成')
          logger?.warn('Center 官方生图失败，回落本机模型', { error: String(error) })
          if (route.fallbackProviderId === undefined) throw error
          result = await localImageGenService.generate({
            ...input,
            providerId: route.fallbackProviderId,
          })
        }
      }
      // 只在成功落盘后计数（docs/14 §4.1：失败 / 超时不算生图次数）
      usageStats?.recordImage()
      return result
    },
    read: (input: Parameters<typeof centerImageGenService.read>[0]) =>
      centerImageGenService.read(input),
  }
  imageDisplayPort = createImageDisplayPort({
    allowOutsideReads: true,
    workspaceDirOf: (sessionId) => toolchainProjects.workspaceDir(sessionId),
    boundaryRootOf: (sessionId) => toolchainProjects.boundaryRoot(sessionId),
    ownedDirs: OWNED_IMAGE_SUBDIRS.map((name) => join(userData, name)),
    logger: logger.child('tools'),
  })
  // 7.1.2b 内置浏览器会话驱动（v35，docs/06 §27）：并发上限 / 空闲释放 / webview guest 驱动。
  //      windows 已在 7.0 装配完成；这里只拿 getter，避免把窗口实例钉成构造期常量。
  browserAgent = new BrowserAgentManager({
    settings: () => settings!.get(),
    logger: logger.child('browser'),
    chatWebContentsId: () => windows?.webContentsId('chat'),
    sendToChat: (channel, payload) => windows?.sendTo('chat', channel, payload),
    // 先等 chat 窗口加载完再推 agentOpen：首建窗口时 showChat() 是异步加载，
    // 立刻推送会早于渲染层订阅（window-manager.showWithPayload 同款坑）。
    presentChat: async () => {
      windows?.showChat()
      await windows?.whenLoaded('chat')
    },
    // 页面自身发起的导航 / 弹窗也按当前设置判定（不只首次 open）：
    // 关掉「本机与内网地址」后，页面里的 location / 链接 / 302 与 window.open 都要被拦。
    allowNavigation: (raw) => {
      const normalized = normalizeBrowserUrl(raw)
      if (!normalized.ok) return { ok: false, reason: normalized.error }
      const browser = settings!.get().agent.browser
      if (!browser.allowPrivateNetwork) {
        const host = hostnameOf(normalized.url)
        if (isPrivateHostname(host)) {
          return { ok: false, reason: `不允许访问本机与内网地址（${host}）` }
        }
      }
      return { ok: true }
    },
    screenshotsDir: join(userData, 'screenshots'),
  })
  // 截图自测（`chat-browser-agent.png`）：capture.ts 拿不到这个实例，反向注册一个 runner。
  // 走的是与工具**同一条**管理器链路（open → snapshot → act → read → screenshot），
  // 因此它验证的是真实驱动，而不是另写一套假实现。
  registerBrowserAgentCaptureRunner(
    async () => {
      const manager = browserAgent
      if (manager === undefined) return { ok: false, reason: '浏览器管理器未装配' }
      const fixture = join(userData, 'capture-browser-agent.html')
      await fs.writeFile(
        fixture,
        [
          '<!doctype html><meta charset="utf-8"><title>Agent 夹具页</title>',
          '<h1>Agent 浏览器夹具</h1>',
          '<label>查询 <input id="q" aria-label="查询"></label>',
          '<button id="go">运行</button>',
          '<div id="out">idle</div>',
          '<script>',
          "document.getElementById('go').addEventListener('click', function () {",
          "  document.getElementById('out').textContent = 'ok:' + document.getElementById('q').value",
          '})',
          "console.error('agent-fixture-boom')",
          '</script>',
        ].join('\n'),
        'utf8',
      )
      manager.stopAll('capture 重跑')
      const sessionId = 'capture-browser-agent'
      try {
        await manager.open(sessionId, pathToFileURL(fixture).toString(), 'Agent 夹具页')
        const snapshot = await manager.snapshot(sessionId)
        const input = snapshot.elements.find((element) => element.name === '查询')
        const button = snapshot.elements.find((element) => element.name === '运行')
        if (input === undefined || button === undefined) {
          return {
            ok: false,
            reason: '快照里没有夹具元素',
            detail: {
              elements: snapshot.elements.map((element) => `${element.role}:${element.name}`),
            },
          }
        }
        await manager.act(sessionId, 'type', { ref: input.ref, text: 'aurora' })
        await manager.act(sessionId, 'click', { ref: button.ref })
        const out = await manager.evaluate(sessionId, "document.getElementById('out').textContent")
        const logs = await manager.read(sessionId, 'console')
        const shot = await manager.screenshot(sessionId, false)
        const consoleHit = (logs.console ?? []).some((entry) =>
          entry.message.includes('agent-fixture-boom'),
        )
        return {
          ok: out.value.includes('ok:aurora') && consoleHit && shot.bytes > 0,
          detail: {
            output: out.value,
            consoleHit,
            shotBytes: shot.bytes,
            elements: snapshot.elements.length,
          },
        }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    },
    () => browserAgent?.stopAll('capture 收尾'),
  )
  // 7.1.3 扩展工具七件套（docs/06 §14）：web_fetch / clipboard_read / clipboard_write /
  //     notify_user / generate_image / show_preview / show_image。与 set_setting 同级——不受
  //     `agent.tools.enabled` 门控，敏感动作靠工具自身的 `sensitivity: 'confirm'` 逐次确认。
  //     NotificationService 在下方 7.2 才装配，这里按调用时点取值（工具执行时必然已就绪）。
  extensionTools = registerExtensionTools({
    tools,
    logger: logger.child('tools'),
    webFetch: createNetWebFetchPort({ fetchImpl: () => netFetch }),
    clipboard: createElectronClipboardPort(),
    notify: createNotificationPort({
      notify: (request) => notifications?.notify(request) ?? false,
    }),
    // `notify_banner`（2026-10-24）：流光提醒端口 → BannerService（排队 / 去重 / 降级共用一份）
    banner: createBannerNotifyPort({
      show: (request, options) =>
        bannerService?.show(request, options) ?? { ok: false, reason: '提醒服务尚未就绪' },
      dismiss: (id) => bannerService?.dismiss(id) ?? { dismissed: false, pending: 0 },
      diagnostics: () =>
        bannerService?.diagnostics() ?? { visible: false, pending: 0, shownCount: 0 },
      currentId: () => bannerService?.currentId() ?? '',
      currentSessionId: () => bannerService?.currentSessionId() ?? '',
    }),
    imageGen: createImageGenPort(imageGenService),
    imageDisplay: imageDisplayPort,
    // `show_preview`（2026-10-03）：本地文件边界 / 相对路径基准都按**会话**解析
    //（`toolchainProjects` 即 file-port / command-runner 用的同一份取值器，子代理剥回父会话）；
    // 推送前先 showChat —— 窗口被隐藏时用户什么也看不到，展示就失去了意义。
    preview: createPreviewPort({
      allowOutsideReads: true,
      workspaceDirOf: (sessionId) => toolchainProjects.workspaceDir(sessionId),
      boundaryRootOf: (sessionId) => toolchainProjects.boundaryRoot(sessionId),
      urlMode: () => settings!.get().agent.tools.open.urlMode,
      openExternal: (url) => shell.openExternal(url),
      present: (payload) => {
        windows?.showChat()
        windows?.sendTo('chat', IPC.preview.show, payload)
      },
      logger: logger.child('tools'),
    }),
  })
  // 7.1.3a 内置浏览器工具组（v35，docs/06 §27）：browser_open / snapshot / act / read /
  //     wait / screenshot / eval / close。与扩展工具同级 —— 不受 agent.tools.enabled 门控，
  //     由 agent.browser.enabled 自己控制；readonly 档整组摘除（与 open_path 同口径）。
  browserTools = registerBrowserTools({
    tools,
    logger: logger.child('tools'),
    port: createBrowserAgentPort({
      driver: browserAgent,
      settings: () => {
        const browser = settings!.get().agent.browser
        return { enabled: browser.enabled, allowPrivateNetwork: browser.allowPrivateNetwork }
      },
      logger: logger.child('tools'),
    }),
    enabled: () => settings!.get().agent.browser.enabled,
    permissionMode: () => resolvePermissionMode(centerSettings.get()),
    onDisabled: () => browserAgent?.stopAll('内置浏览器能力已关闭'),
  })
  // 7.1.3b 图像工具（docs/06 §25）：view_image / screenshot / clipboard_read_image。
  //     门控是**模型能力**而不是开关：当前生效模型没开图片输入就一个都不注册（判据见 vision.ts）。
  //     三个落盘目录（generated / screenshots / clipboard）同时是 view_image 的白名单根 ——
  //     它们由 Agent 自己写出，`<userData>` 又在任何项目根之外，边界校验必须先放行这三处。
  imageTools = registerImageTools({
    tools,
    logger: logger.child('tools'),
    visionEnabled: () => visionEnabled(centerSettings.get()),
    viewImage: createViewImagePort({
      io: createNodeImageIo(),
      ownedDirs: OWNED_IMAGE_SUBDIRS.map((name) => join(userData, name)),
    }),
    screenshot: createScreenshotPort({
      dir: join(userData, 'screenshots'),
      logger: logger.child('tools'),
    }),
    clipboardImage: createElectronClipboardImagePort({
      dir: join(userData, 'clipboard'),
      logger: logger.child('tools'),
    }),
  })
  // 7.1.3c Computer Use（v39，docs/06 §28）：真实桌面操控。
  //     宿主是一个常驻 PowerShell（NDJSON），懒启动；窗口浮层由 WindowManager 创建。
  //     工具注册条件 = Windows + computerUse.enabled + 当前模型 vision + 非只读档；
  //     会话授权是请求级（computerUseRunProfile），不在这里。
  {
    const windowManager = windows
    if (windowManager === undefined) throw new Error('WindowManager 尚未装配')
    const cuLogger = logger.child('computer-use')
    const host = new ComputerUseInputHost({
      dir: join(userData, 'computer-use'),
      logger: cuLogger,
      onCrash: (reason) => computerUseService?.fail(reason),
    })
    computerUseHost = host
    const powerShellBackend = new PowerShellBackend(host)
    const backendProvider = new ComputerUseBackendProvider({
      powershell: powerShellBackend,
      createCua: (beforeReady) =>
        new CuaBackend({
          // 守卫探针复用同一个 PowerShell 宿主（静态分工：hit_test / window_* / mouse_move）。
          guard: powerShellBackend,
          logger: cuLogger,
          onCrash: (reason) => {
            logger?.warn('Computer Use Cua 后端异常', { reason })
            computerUseService?.notice(
              'warn',
              'Cua 驱动不可用，会话已停止；可在 Computer Use 设置切回 PowerShell 后重新授权',
            )
            computerUseService?.fail(reason)
          },
          beforeReady,
        }),
      logger: cuLogger,
    })
    computerUseBackends = backendProvider
    const service = new ComputerUseService({
      settings: () => settings!.get(),
      logger: cuLogger,
      overlay: {
        show: (displays) => windowManager.showComputerUseOverlays(displays),
        hide: () => windowManager.hideComputerUseOverlays(),
        emit: (event) => {
          windowManager.emitComputerUse(event)
          if (event.type === 'started') {
            registerComputerUseStopHotkey()
            tray?.refresh()
            // v49：按配置在会话开始时选择并锁定后端（默认 powershell；cua 才懒加载原生模块）。
            // 预热（授权 ≠ 操作）：把启动成本付在模型思考的几秒里，只启动 / 握手，
            // 不注入输入、不建浮层；失败只 warn（Cua 握手失败会经 onCrash 失败关闭）。
            const kind = settings!.get().computerUse.backend
            logger?.info('Computer Use 后端已选择', { backend: kind })
            const selected = backendProvider.select(kind)
            void selected.ensureReady().catch((error: unknown) => {
              logger?.warn('Computer Use 后端预热失败（首次调用时会重试）', {
                backend: kind,
                error: error instanceof Error ? error.message : String(error),
              })
            })
          } else if (event.type === 'ended') {
            unregisterComputerUseStopHotkey()
            tray?.refresh()
          }
        },
        applyConfig: (config) => windowManager.applyComputerUseConfig(config),
        diagnostics: () => {
          const diagnostics = windowManager.getComputerUseDiagnostics()
          return { visible: diagnostics.visible, displays: diagnostics.displays }
        },
      },
      visionForSession: (sessionId) =>
        visionEnabledForSession(settings!.get(), sessions?.modelOverrideOf(sessionId)),
      visionEnabled: () => visionEnabled(centerSettings.get()),
      permissionMode: () => resolvePermissionMode(centerSettings.get()),
      displays: () =>
        screen.getAllDisplays().map((display) => ({
          id: display.id,
          bounds: {
            x: display.bounds.x,
            y: display.bounds.y,
            width: display.bounds.width,
            height: display.bounds.height,
          },
        })),
      cursorPoint: () => screen.getCursorScreenPoint(),
      onStopped: (sessionId, reason) => {
        computerUsePort?.clearSession(sessionId)
        // Cua 的 session / 原生 runtime 按会话回收；PowerShell 宿主常驻（不杀）。
        backendProvider.finishSession()
        // v39 优化（docs/06 §28）：Computer Use 一结束就把主界面带回前台。
        // 任务完成 / 用户停止 / 闲置 / 预算 / 失败都算（见 `foreground.ts`）；
        // 设置页改配置 / 切模型 / 锁屏 / 退出不打扰，不抢焦点。
        if (shouldBringAuroraToFront(reason)) {
          const manager = windows
          if (manager !== undefined) {
            manager.bringToFront('chat')
            // 用户可能已经切到别的会话在看别的东西；把主界面切回**刚完成任务**的这条，
            // 否则「调前台」只是亮出一段不相干的对话。渲染层同 id 时是 early-return，
            // 不会重载正在收尾的这次回复。
            //
            // 先等本次加载完成再推：主界面从未打开过时 `bringToFront()` 会现场建窗，
            // 立刻 `sendTo()` 会推给还没挂载监听器的页面（与 `showWithPayload()` 同款坑）。
            void manager.whenLoaded('chat').then(() => {
              manager.sendTo('chat', IPC.chat.remoteActivate, { sessionId })
            })
          }
        }
      },
    })
    computerUseService = service
    computerUsePort = new DesktopComputerUsePort({
      settings: () => settings!.get(),
      service,
      backend: backendProvider,
      logger: cuLogger,
      screenshotDir: join(userData, 'screenshots'),
    })
    computerUseTools = registerComputerUseTools({
      tools,
      logger: logger.child('tools'),
      port: computerUsePort,
      enabled: () => settings!.get().computerUse.enabled,
      available: () => process.platform === 'win32',
      visionEnabled: () => visionEnabled(centerSettings.get()),
      permissionMode: () => resolvePermissionMode(centerSettings.get()),
      onDisabled: () => computerUseService?.stop('settings'),
    })
    // 锁屏 / 休眠：桌面不可见，失败关闭（用户输入干扰不触发这里）。
    powerMonitor.on('lock-screen', () => computerUseService?.stop('system'))
    powerMonitor.on('suspend', () => computerUseService?.stop('system'))
  }
  // 7.1.4 Agent 内核自带工具（docs/06 §18/§19）：todo_write / todo_read / task。
  //     与 set_setting / 扩展工具七件套同级——不受 `agent.tools.enabled` 门控
  //     （todo / task 是 Agent 自身能力，不是电脑操控）。
  //     清单按会话落盘到 `<userData>/todos/`（子代理用 `<sessionId>-sub` 独立清单）。
  todoPort = createFileTodoPort({
    dir: join(userData, 'todos'),
    logger: logger.child('todos'),
    onWriteError: (error) => logger?.error('任务清单写入失败', { error: error.message }),
  })
  // 7.1.4b 写前快照（docs/06 §11.8，v14）：`<userData>/backups/<sessionId>/` 下一条一个 `.snap`。
  //     挂给 file-port 的是**稳定的代理对象**（不是某个具体实例）：设置页改保留份数 / 上限后，
  //     `ensureSnapshotPort()` 会换一个新实例，而 file-port 手里的引用不变 ——
  //     否则「改配置要重启」会成为又一个静默失效的配置字段。
  snapshotDir = join(userData, 'backups')
  snapshotPort = createSnapshotPortFor(settings.get().agent.snapshots)
  // 7.1.4c Job（任务）持久化（docs/06 §4.1，v15）：`<userData>/jobs/<sessionId>.json`。
  //     一次请求一条 job，每轮结束落游标；轮次 / 预算用尽落 `paused`，重启后可续跑。
  jobStore = createFileJobStore({
    dir: join(userData, 'jobs'),
    fs: nodeFileSystem,
    logger: logger.child('jobs'),
  })
  // 7.1.4c-2 副作用追加日志（docs/06 §4.1.1，阶段 03）：`<userData>/jobs/effects/<session>/<job>.jsonl`
  effectLogStore = createFileEffectLog({
    dir: join(userData, 'jobs', 'effects'),
    fs: nodeFileSystem,
    logger: logger.child('effects'),
  })
  // 7.1.4d Agent 向用户提问（docs/06 §21）：卡片推送 + 等回执，超时 3 分钟按"未回答"继续。
  //     在这里（工具装配**之前**）建：`ask_user` 的工具实例要注入它的 `ask` 端口。
  //     推送走 ipc 的 `askUser:request` 广播（见 registerIpc 的 deps.askUser），
  //     这里只负责"把卡片对应的窗口显示出来"——卡片无处可显示就是一次静默超时。
  askUserService = createAskUserService({
    logger: logger.child('askUser'),
    present: () => {
      windows?.showChat()
      windows?.focus('chat')
    },
    /**
     * 提问的**流光提醒**（2026-10-24，docs/07 §2.2.3）：交互窗不在前台时才补一条 ——
     * 用户正看着提问卡时再弹一条纯属重复打扰。
     *
     * 这个回调在 `present()` **之前**执行，所以读到的是「窗口是否本来就在前台」；
     * 放在 `present()` 之后就永远是 true（它刚把窗口拉到前台），提醒等于不发。
     * 不朗读（`speak: false`）：提问需要用户读题并作答，语音念一遍反而拖慢。
     */
    announce: (request) => {
      if (windows?.isVisible('chat') === true && windows.isFocused('chat')) return
      bannerService?.show(
        {
          title: request.header ?? 'Aurora 提问',
          body: request.question,
          speak: false,
          sound: true,
          // 同一次提问只提醒一次；超时重建的 requestId 不同，不会误合并
          dedupeKey: `ask:${request.requestId}`,
        },
        { source: 'ask' },
      )
    },
  })
  const centerCatalogCacheFile = join(userData, 'center-model-services.json')
  centerModelServices = new CenterModelServices({
    settings: settings!,
    logger: logger.child('center-models'),
    fetchImpl: () => netFetch,
    config: () => {
      const center = settings!.get().center
      return {
        enabled: center.enabled,
        serverUrl: center.serverUrl,
        token: settings!.getSecret('center.token'),
        clientId: center.clientId,
      }
    },
    cache: {
      read: (serverUrl) => {
        try {
          const cached = JSON.parse(readFileSync(centerCatalogCacheFile, 'utf8')) as {
            serverUrl?: unknown
            catalog?: unknown
          }
          return cached.serverUrl === serverUrl ? cached.catalog : null
        } catch {
          return null
        }
      },
      write: (serverUrl, catalog) => {
        try {
          writeFileSync(centerCatalogCacheFile, JSON.stringify({ serverUrl, catalog }), 'utf8')
        } catch (error) {
          logger?.warn('缓存 Center 官方模型目录失败', { error: String(error) })
        }
      },
    },
    onChanged: (catalog) => {
      if (catalog !== null) centerFallbackNoticeKeys.clear()
      for (const listener of centerModelServicesListeners) listener(catalog)
    },
  })
  // 目录只存在内存 + 本机快照：启动即拉一次。等连接器 `connected` 再拉的话，
  // 启动自动化 / 首条消息会赶在目录之前，被误判成「官方模型不可用」并弹回落提示。
  void centerModelServices.refresh()

  // 7.1.5 provider 工厂提取成常量：KernelAgentHost 与 `task` 子代理共享同一实例，
  //     「常规构造失败 → 临时回退可用条目」的启动自愈语义（docs/06 §12、step 02 第 6 条）
  //     两处一致；create() 每次请求即时构造，设置页改 Key 后无需重启即生效。
  // 会话级模型覆盖（docs/06 §3）：同步读会话 meta（`SessionStore.modelOverrideOf`）——
  // 覆盖失效 / 未装载一律回落全局档，回落语义与日志都在 `createProviderFactory` 里。
  const providerFactory = createProviderFactory(settings, logger.child('llm'), () => netFetch, {
    modelProfileTarget: () => modelProfileTarget(process.env['AURORA_MODEL_OUTPUT_PROFILE']),
    // 本机用量账本（docs/14 §4.1）：在 provider 层收真实 usage，连子代理 / 摘要等
    // 不经 AgentHost 事件的内部轮次也能算进去；后台自感知会话单独归入 background。
    onUsage: (usage, meta) => {
      usageStats?.recordTokens(usage, {
        background:
          meta.sessionId !== undefined && meta.sessionId.startsWith(FILE_AWARENESS_SESSION_PREFIX),
      })
    },
    sessionModelOf: (sessionId) => {
      if (isFileAwarenessSession(sessionId)) return fileAwarenessModelOverride(settings!.get())
      return sessions?.modelOverrideOf(sessionId)
    },
    strictSessionModelOf: (sessionId) =>
      isFileAwarenessSession(sessionId) && hasExplicitFileAwarenessModel(settings!.get()),
    centerOfficial: {
      token: () => settings!.getSecret('center.token'),
      service: (capability) => centerModelServices?.service(capability),
      selection: (capability) => settings!.get().center.officialModels[capability],
      loaded: () => centerModelServices?.loaded() === true,
      refresh: () => centerModelServices?.refreshIfStale(),
      onFallback: (input) => {
        const key = `${input.sessionId ?? 'global'}:llm`
        if (centerFallbackNoticeKeys.has(key)) return
        centerFallbackNoticeKeys.add(key)
        // 回落目标只说「本机模型 + 真实条目」：官方 id 出现在这里会让用户以为
        // 「回落到官方自己」，而它恰恰是刚刚构造不出来的那个。
        const target =
          input.fallbackProviderId === '' || isCenterOfficialProviderId(input.fallbackProviderId)
            ? '本机模型'
            : `本机模型 ${input.fallbackProviderId}`
        emitCenterRuntimeNotice({
          capability: 'llm',
          message: `Aurora Center 官方语言模型当前不可用，已回落到${target}`,
          at: new Date().toISOString(),
        })
      },
    },
  })
  const agentProvider: AgentProviderFactory = {
    create: (options?: { allowFallback?: boolean; sessionId?: string }) => {
      try {
        const config = providerFactory.create(options)
        if (config !== undefined) return config
        if (
          options?.sessionId !== undefined &&
          isFileAwarenessSession(options.sessionId) &&
          hasExplicitFileAwarenessModel(settings!.get())
        ) {
          return undefined
        }
        return providerFactory.create({ ...options, allowFallback: true })
      } catch (error) {
        logger?.warn('默认模型配置构造失败，尝试回退到可用条目', { error: String(error) })
        if (
          options?.sessionId !== undefined &&
          isFileAwarenessSession(options.sessionId) &&
          hasExplicitFileAwarenessModel(settings!.get())
        ) {
          return undefined
        }
        return providerFactory.create({ ...options, allowFallback: true })
      }
    },
  }
  const quietHints = new QuietHintSession({
    present: (text) => windows?.presentQuietHint(text),
    clear: () => windows?.clearQuietHint(),
    hide: () => windows?.hideQuietHint(),
    setInteractive: (active) => {
      windows?.setQuietHintInteractive(active)
    },
  })
  quietHintSession = quietHints
  quietHints.setDurationMs(
    settings?.snapshot().notifications.quietHintDurationMs ?? QUIET_HINT_DURATION_MS,
  )
  offQuietHintSettings = settings?.onChange((next) => {
    quietHints.setDurationMs(next.notifications.quietHintDurationMs)
  })
  const backgroundVision = () => {
    const current = settings!.snapshot()
    const selected = resolveFileAwarenessModel(current)
    const provider = current.llm.providers[selected.providerId]
    if (provider === undefined || selected.model.trim() === '') return false
    return resolveModelParams(provider, selected.model).vision === true
  }
  tools.register(historyTool(sessions))
  const personal = new PersonalContext(
    userData,
    (hint) => {
      if (hint !== null) quietHints.show(hint)
      else quietHints.dismiss()
    },
    () => {
      const current = settings!.snapshot()
      // 轻声建议是独立的右上角浮层，不依赖侧边提示条启用 / 可见。
      return (
        activeAgentRequests.size === 0 &&
        !isQuietHour(new Date(), current.advanced.quietHours) &&
        !isQuietHour(new Date(), current.general.edgeBar.quietHours)
      )
    },
    {
      provider: agentProvider,
      visionReady: backgroundVision,
      screenshot: activityScreenshot,
      maintenanceError: (message) => logger?.warn(message),
      maintenanceProvider: {
        create: (options) => providerFactory.create({ ...options, strictProvider: true }),
      },
      indexBackground: (includeActivity, summarize, signal, scope) =>
        fileAwareness?.indexBackground(includeActivity, summarize, signal, scope) ??
        Promise.resolve(undefined),
      memories: (query, context) => fileAwareness?.searchActivityMemory(query, context) ?? [],
      suggestions: (query) => fileAwareness?.pastSuggestions(query) ?? [],
      remember: (memory, signal) =>
        fileAwareness?.rememberActivity(memory, signal) ?? Promise.resolve(false),
      rememberHint: (text) => fileAwareness?.rememberHint(text),
      history: (query, signal) => searchHistory(sessions!, query, undefined, signal),
      work: () =>
        unfinishedWork({
          summaries: () => sessions!.summaries(),
          jobs: jobStore!,
          todos: todoPort!,
        }),
      model: () => {
        const { providerId, model } = resolveFileAwarenessModel(settings!.snapshot())
        return providerId + ' / ' + model
      },
      modelError: () =>
        hasExplicitFileAwarenessModel(settings!.snapshot())
          ? fileAwarenessModelError(
              settings!.snapshot(),
              (path) => settings!.getSecret(path),
              fileAwarenessCenterAvailability(),
            )
          : '请先选择后台模型',
    },
  )
  personalContext = personal
  const sessionTitles = new SessionTitleService({
    sessions,
    provider: agentProvider,
    logger: logger.child('session-title'),
    // 标题落盘成功后才广播：渲染层看到标题时，重启 / Center 再拉列表也一定读得到。
    onTitle: (event) => windows?.sendTo('chat', IPC.chat.sessionTitleChanged, event),
  })
  // 子代理起草（v0.8.1，docs/06 §19.6）：设置页「新建子代理」的 Aurora 起草。
  // 与标题服务同一套「裸 provider 请求」形态；已存在名称现读，防模型起重名。
  const subagentDraft = new SubagentDraftService({
    provider: agentProvider,
    logger: logger.child('subagent-draft'),
    existingNames: () =>
      (settings?.get().agent.subagents ?? [])
        .filter((item) => item.enabled)
        .map((item) => item.name),
  })
  registerPlanTool({
    tools,
    logger: logger.child('tools'),
    // 工具端口要求 `{ok, plan|error}` 形状；PlanService 以抛错表达失败，
    // 这里做一层薄适配（错误文案原样回给模型，不能静默吞掉计划没落盘）。
    port: {
      submit: async (input) => {
        try {
          return { ok: true, plan: await planService!.submit(input) }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
    },
  })
  agentCoreTools = registerAgentCoreTools({
    tools,
    logger: logger.child('tools'),
    todoPort,
    provider: agentProvider,
    // `ask_user` 的提问端口（docs/06 §21）：未接上时工具会如实回填"这里问不了人"
    askUserPort: askUserService,
    // 只读档下摘掉 `todo_write`（safe 级但会往 userData/todos 落盘）——档位每次 sync 现读，
    // 用户切档后由 `settings:changed` → `syncToolRegistries()` 立即生效
    getSettings: () => settings!.get(),
    // `task` 的 `permission: 'write'`（2026-09）用它把子代理的写操作确认交回同一条判定链
    // （档位 / 项目根 / 免确认模式）。给 getter 而不是值：`confirmTool` 在本行**之后**才创建
    // （装配顺序如此），取值发生在工具执行时，那时它已经就位。
    getConfirmTool: () => confirmTool,
    // 受限执行环境：执行级守卫随 task 继承到子代理循环，写 / 命令入口即使绕过父表也被拒。
    toolGuard: (name) =>
      restrictedExecutionEnabled() && !restrictedToolAllowed(name)
        ? 'isolation-unavailable'
        : undefined,
    // 子代理只读上下文（阶段 3 / T3.1）：按父会话 id 现取项目约定 / 工作目录 / 感知 /
    // Skill 清单 / 父会话压缩摘要。`projectInstructions` 在本行之后才声明，闭包只在
    // 子代理真正派生时执行，那时装配已完成；每个片段独立降级，读不到就不注入。
    subagentContext: async (parentSessionId) => {
      const readPart = async <T>(
        part: string,
        read: () => Promise<T> | T,
      ): Promise<T | undefined> => {
        try {
          return await read()
        } catch (error) {
          logger?.warn('读取子代理只读上下文片段失败，已省略该片段', {
            part,
            sessionId: parentSessionId,
            error: String(error),
          })
          return undefined
        }
      }
      const project = await readPart('projectInstructions', () =>
        projectInstructions(parentSessionId),
      )
      const workspace = await readPart('workspaceHint', async () => {
        await sessions!.projectIdOf(parentSessionId)
        const dir = sessionProjects.workspaceDir(parentSessionId)
        return dir.trim() === '' ? undefined : dir
      })
      const perceived = await readPart('perceptionSummary', async () => {
        const text = perception === undefined ? '' : await perception.contextSummary()
        return text.trim() === '' ? undefined : text
      })
      const skills = await readPart('skillCatalog', () => skillBridge.catalogPrompt)
      const parentSummary = await readPart('parentSummary', async () => {
        const [auto, compact] = await Promise.all([
          sessions!.autoSummaryOf(parentSessionId),
          sessions!.compactOf(parentSessionId),
        ])
        const autoText = auto?.summary?.trim() ?? ''
        const compactText = compact?.summary?.trim() ?? ''
        if (autoText !== '' && compactText !== '') {
          return (auto?.at ?? '') >= (compact?.at ?? '') ? autoText : compactText
        }
        return autoText !== '' ? autoText : compactText !== '' ? compactText : undefined
      })
      return {
        ...(project === undefined ? {} : { projectInstructions: project }),
        ...(workspace === undefined ? {} : { workspaceHint: workspace }),
        ...(perceived === undefined ? {} : { perceptionSummary: perceived }),
        ...(skills === undefined || skills.trim() === '' ? {} : { skillCatalog: skills }),
        ...(parentSummary === undefined ? {} : { parentSummary }),
      }
    },
  })
  // 7.1.6 ClassIsland 提醒工具（docs/05 §3.4 v3）：`classisland_remind`。
  //     与扩展工具七件套同级——不受 `agent.tools.enabled` 门控；但**按可用性注册**：
  //     桥接未配置时先不进工具表（模型看不到就不会承诺），用户填完端点后
  //     `settings:changed` 触发 `syncToolRegistries()` 自动补上，无需重启。
  classIslandTools = registerClassIslandTools({
    tools,
    logger: logger.child('tools'),
    port: {
      notify: (request) => classIslandNotifierFor().notify(request),
      available: () => isClassIslandActive(),
    },
  })
  centerTools = registerCenterTools({
    tools,
    logger: logger.child('tools'),
    port: {
      status: () =>
        centerConnector?.status() ?? {
          enabled: false,
          connected: false,
          serverUrl: '',
          displayName: '',
        },
      sendFile: async (path, note) => {
        // 上传路径此前**完全没有进度上报**，本轮补齐（docs/12 §5）：
        // 同一份登记表也让插件能查询 / 取消在途上传。
        const controller = new AbortController()
        let totalBytes = 0
        try {
          totalBytes = (await fs.stat(path)).size
        } catch {
          totalBytes = 0
        }
        let activityId: string | undefined
        try {
          activityId = transferActivity?.begin({
            direction: 'upload',
            transport: 'relay',
            name: basename(path),
            totalBytes,
            abort: () => controller.abort(),
          })
        } catch {
          // 在途条数达上限：进度与取消能力缺席，但上传照常
          activityId = undefined
        }
        let lastProgressAt = 0
        try {
          const result = await uploadFileToCenter({
            serverUrl: settings!.get().center.serverUrl,
            token: settings!.getSecret('center.token'),
            clientId: settings!.get().center.clientId,
            path,
            ...(note === undefined ? {} : { note }),
            signal: controller.signal,
            onProgress: ({ sentBytes, bytesPerSecond }) => {
              const now = Date.now()
              if (now - lastProgressAt < 200) return
              lastProgressAt = now
              if (activityId !== undefined) {
                transferActivity?.update(activityId, { receivedBytes: sentBytes, bytesPerSecond })
              }
            },
          })
          if (activityId !== undefined) {
            transferActivity?.finish(activityId, { ok: true, path, fileId: result.fileId })
          }
          await centerTransferStore?.append({
            direction: 'upload',
            transport: 'relay',
            name: result.name,
            size: result.size,
            fileId: result.fileId,
            path,
            ...(note === undefined ? {} : { note }),
          })
          return result
        } catch (error) {
          if (activityId !== undefined) {
            transferActivity?.finish(activityId, {
              ok: false,
              error: controller.signal.aborted
                ? '已取消'
                : error instanceof Error
                  ? error.message
                  : String(error),
            })
          }
          throw error
        }
      },
    },
    config: () => {
      const center = settings!.get().center
      return {
        enabled: center.enabled,
        serverUrl: center.serverUrl,
        allowFileTransfer: center.allowFileTransfer,
        maxFileMb: center.maxFileMb,
      }
    },
  })
  // 7.1.7 自动化管理工具（docs/13 §8）：automation_list / create / update / delete / run / history。
  //     不受 `agent.tools.enabled` 门控；只读档摘掉写类工具；create / update / delete / run
  //     自身 confirm 逐次确认。引擎在下方 7.x 才装配，端口经惰性闭包取值。
  automationTools = registerAutomationTools({
    tools,
    logger: logger.child('tools'),
    port: {
      list: async () => ({
        user: (await automationEngine?.listDefinitions()) ?? [],
        builtin: automationEngine?.listBuiltin() ?? [],
      }),
      save: (input) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.saveDefinition(input),
      delete: (id) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.deleteDefinition(id),
      run: (id) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.runNow(id),
      history: (query) => automationEngine?.history(query) ?? Promise.resolve([]),
      catalog: () => automationEngine?.catalog() ?? { conditions: [], actions: [] },
    },
    getSettings: () => settings!.get(),
  })
  // 文件自感知只读工具（docs/06 §26）：状态始终可见，其余三个按启用 / 授权动态注册。
  awarenessTools = registerAwarenessTools({
    tools,
    logger: logger.child('tools'),
    active: () => fileAwareness?.status().active === true,
    port: {
      status: () => {
        if (fileAwareness === undefined) throw new Error('文件自感知尚未装配')
        return fileAwareness.status()
      },
      notes: (limit) => fileAwareness?.agentNotes(limit) ?? [],
      records: (limit) => fileAwareness?.agentRecords(limit) ?? [],
      readNote: async (noteId) => {
        if (fileAwareness === undefined) throw new Error('文件自感知尚未装配')
        return await fileAwareness.readAgentNote(noteId)
      },
    },
  })
  syncToolRegistries()
  // 首次注册完成后启动 `activation: "startup"` 的插件进程（fire-and-forget，失败只标状态）
  void pluginManager?.start()

  const mcpLogger = logger.child('mcp')
  mcp = new McpController({
    settings,
    tools,
    logger: mcpLogger,
    resolveFetch: () => netFetch,
    imageDir: join(app.getPath('userData'), 'mcp-images'),
    onStatusChanged: (statuses) => mcpStatusListeners.forEach((listener) => listener(statuses)),
  })
  /*
   * MCP 建连**不阻塞启动主链**（2026-09-29）：`start()` 会把每个已启用的服务器挨个握手，
   * 单台超时 30s（`agent-core/src/mcp/hub.ts` 的 timeoutMs）。`await` 它等于把后面所有
   * 启动步骤（含本函数末尾的 `centerConnector.start()`）一起推迟 —— 用户配了一台连不上的
   * MCP 服务器时，Center 网页端要等半分钟才看到设备上线，这正是「上线太慢」的成因之一。
   * 工具是**连上即注册**进同一个 `tools` 注册表（系统提示词按请求现组装），
   * 因此这里 fire-and-forget 只影响「MCP 工具多早可用」，不影响可用性本身。
   */
  void mcp.start().catch((error) => {
    mcpLogger.error('MCP 启动失败', { error: String(error) })
  })

  // 7.1 主动引导 / 敏感工具确认（docs/06 §5、§9）——必须在内核之前装配：
  //     内核的 `confirmTool` 钩子需要它作为确认载体。
  proactiveScheduler = new ProactiveScheduler({
    quietHours: () => settings!.get().advanced.quietHours,
    logger: logger.child('proactive'),
    // 推送本身走 IPC 广播（见 ipc.ts 的 proactive.sensitiveTool），
    // 但必须**先把交互窗显示出来**：否则用户在服务窗发起请求后交互窗若未打开，
    // 确认卡片无处可显示，60s 后会被当作拒绝——静默失败最难排查。
    present: () => {
      windows?.showChat()
      windows?.focus('chat')
    },
  })
  confirmTool = createConfirmTool({
    proactive: proactiveScheduler,
    // 每次调用即时判断：设置页改档位无需重启（docs/06 §11.2）。
    // v0.2.3 起按会话现解析：会话级覆盖（SessionMeta.permissionMode，docs/12 §6.3）
    // > 全局档（resolvePermissionMode）；会话 meta 惰性读盘，允许 await。
    mode: async (sessionId) => {
      if (sessionId !== '') {
        const overridden = await sessions!.permissionModeOf(sessionId)
        if (overridden !== undefined) return overridden
      }
      return resolvePermissionMode(settings!.get())
    },
    // 免确认命令模式（docs/06 §11.7）：与 `mode` 同款闭包 —— 每次调用即时读设置，
    // 用户在设置页加完模式立刻生效，无需重启（该字段是只读前缀，AI 改不动）。
    allowPatterns: () => settings!.get().agent.tools.terminal.allowPatterns,
    // confirm 档根内免确认边界 = 当前**会话**的项目根边界（会话绑定项目 > 会话空间目录 >
    // 激活模式目录；全局 `projects.current` 一级已于 v25 退役，docs/06 §5.1）。
    // 先 `projectIdOf` 预热（允许 await 读盘），再走与缺省 cwd / projectInstructions
    // 同源的解析器，别再抄第三份
    projectRoot: async (sessionId) => {
      await sessions!.projectIdOf(sessionId)
      return sessionProjects.boundaryRoot(sessionId)
    },
    logger: logger.child('confirm'),
  })

  // 项目机制（v13，docs/06 §5.1）：每轮按「项目根 → 当前工作目录」逐层收集 AGENTS.md
  // （同目录 AGENTS.override.md 优先）。取用器内部按 root + 文件 mtime 缓存，
  // 无项目 / 读不到文件一律降级为不注入 —— 装配层只提供"当前值"的取值闭包。
  // （`projectLogger` 已上移到 `projectRoot` 之前声明，原因见那里的承重注释。）
  const projectInstructions = createProjectInstructionsSource({
    fs: nodeProjectFs,
    ...(projectLogger === undefined ? {} : { logger: projectLogger }),
    // 复用上方解析器（与 confirmTool 的边界判定同源）：按**会话**解析项目根 ——
    // 会话绑定项目 > 会话空间目录 > 激活模式目录（docs/06 §5.1，v25 起无全局回落）
    resolveRoot: async (sessionId) => {
      await sessions!.projectIdOf(sessionId ?? '')
      return managedRoot(sessionId) === null ? undefined : sessionProjects.boundaryRoot(sessionId)
    },
    resolveCwd: () => process.cwd(),
    resolveMaxBytes: () => settings!.snapshot().projects.maxAgentsBytes,
  })

  const kernel = new KernelAgentHost({
    sessions,
    completion: worktreeVerification.completion(
      createFileCompletionStore(join(userData, 'jobs', 'completion'), nodeFileSystem),
    ),
    // 启动自愈（docs/06 §12、step 02 第 6 条）：与 task 子代理共享同一 provider 实例
    // （见上方 agentProvider 注释），常规构造失败时回退到可用条目，不让 Agent 彻底失能。
    provider: agentProvider,
    tools,
    skills: skillBridge,
    policyGeneration: (sessionId) => commandPolicyRuntime!.generation(sessionId),
    executionHandle: () => commandPolicyRuntime!.handle(),
    toolGuard: ({ name, sessionId }) => {
      const managed = managedRoot(sessionId)
      if (managed === null || (managed !== undefined && !managedAllowedTools().includes(name))) {
        return 'workspace-boundary'
      }
      return restrictedExecutionEnabled() && !restrictedToolAllowed(name)
        ? 'isolation-unavailable'
        : undefined
    },
    logger: logger.child('agent'),
    traceEnabled: () => settings!.snapshot().advanced.trace.enabled,
    traceSink: (record) => traceWriter?.write(record),
    countTokens: countTokensWithTiktoken,
    validateToolInput: createToolInputValidator(logger.child('tool-schema')),
    // settingsHint / todoSummary / projectInstructions 走 agent-core 正式通道
    // （docs/06 §17/§18/§5.1）：前者是「Agent 可修改的设置」固定清单，后两者按会话 / 项目
    // 即时读取——空值一律由 buildSystemPrompt 自动省略对应小节。
    agentMemory: async ({ sessionId, origin, query }) => {
      if (!personal.organizing || !localTask(sessionId, origin)) return
      const boundProject = await sessions!.projectIdOf(sessionId)
      const hasProject = () =>
        settings!.get().projects.list.some((project) => project.id === boundProject)
      const scope = hasProject() ? boundProject : undefined
      return personal.taskPrompt(
        sessionId,
        origin,
        scope,
        query,
        async () =>
          (await sessions!.projectIdOf(sessionId)) === boundProject &&
          (scope === undefined || hasProject()),
      )
    },
    manualMemory: (context) => personal.prompt(context),
    settingsHint: () => SETTINGS_HINT,
    todoSummary: async (sessionId) => renderTodoList(await todoPort!.read(sessionId)),
    // job 的待办快照（docs/06 §4.1）：与 `todoSummary` 读的是**同一份**会话级清单，
    // 只是换给界面画的形状（`content` → `text`）。旧 JobPanel 自 v15 起就在渲染
    // `job.todos`，而内核这一侧此前没人写它，面板因此永远显示不出清单。
    jobTodos: async (sessionId) =>
      (await todoPort!.read(sessionId)).map((item) => ({
        id: item.id,
        text: item.content,
        status: item.status,
      })),
    projectInstructions,
    // 工作目录提示（docs/06 §4 会话三分，2026-09-30）：按会话现解析生效工作目录，
    // 渲染为「## 工作目录」易变小节 —— 模型要先知道「在哪干活」，再读「那片地方的约定」。
    workspaceHint: async (sessionId) => {
      if (sessionId === undefined || sessionId === '') return undefined
      await sessions!.projectIdOf(sessionId)
      if (managedRoot(sessionId) === null) return undefined
      const dir = sessionProjects.workspaceDir(sessionId)
      return dir.trim() === '' ? undefined : dir
    },
    modePrompt: () => modes.systemPrompt(),
    perceptionSummary: () => perception?.contextSummary() ?? Promise.resolve(''),
    // 长上下文摘要（docs/06 §4）：被截断的旧消息交给当前 provider 压成一段摘要。
    // 装配层实现、内核只接受注入 —— agent-core 保持不依赖网络与 Electron。
    summarize: createSummarizer(agentProvider),
    // 快速会话上下文只带最近 5 分钟，防旧上下文污染（docs/06 §4 滑动窗口）
    quickContextWindowMs: 5 * 60_000,
    confirmTool,
    // 图片附件读盘（多模态输入，docs/06 §3.1，v22）：内核不碰文件系统，端口在这里注入。
    // 与 `attachmentExtract` 同一套「降级不阻断」口径：读不出 / 超限的图如实记 warn，
    // 本轮按未读取处理（模型不会以为它看见过）。
    loadImages: async (paths) => {
      // io 与 `view_image` 的读盘端口**共用同一份**（`createNodeImageIo`）：
      // 单图 8 MiB 上限、空文件、读失败三种降级由 `readImages` 统一判定，两处不会漂移
      const loaded = await readImages(paths, createNodeImageIo())
      return loaded.map((item) => {
        if (item.image === undefined) {
          logger?.warn('图片附件未读入上下文', { path: item.path, note: item.note })
          return { path: item.path }
        }
        return { path: item.path, image: item.image }
      })
    },
    // Job 持久化（docs/06 §4.1，v15）：一次请求 = 一条可查询 / 可续跑的 job。
    jobs: jobStore,
    // 副作用日志端口（docs/06 §4.1.1，阶段 03）：循环逐条落账与启动恢复核对共用
    effects: effectLogStore,
    verifyInterruptedWrite: async (sessionId, snapshotId, callId, digest) => {
      if (managedRoot(sessionId) === null) return false
      const root = sessionProjects.boundaryRoot(sessionId)
      if (!root || !(await fs.stat(root)).isDirectory()) return false
      const refs = (await ensureSnapshotPort().list({ sessionId })).filter(
        (item) =>
          item.id === snapshotId && item.toolCallId === callId && item.sessionId === sessionId,
      )
      const snap = refs[0]
      if (!snap || refs.length !== 1 || snap.sha256 === digest) return false
      const file = await resolveWithin(snap.path, false, { workspaceRoot: () => root }, sessionId)
      const info = await fs.lstat(file)
      if (!info.isFile() || info.size > 8 * 1024 * 1024) return false
      return (
        createHash('sha256')
          .update(await fs.readFile(file))
          .digest('hex') === digest
      )
    },
    // 上限类 getter 走 snapshot()（只读、不深拷贝）：每轮都会读，
    // `get()` 的整份深拷贝在这里是纯浪费（docs/08 §2，2026-10-04 性能轮）。
    // v34：只剩并发度一项可配 —— 轮次上限回到内核常量 `RUNAWAY_MAX_ROUNDS`、
    // token 预算取消（只统计不限制），所以这里不再有三个 getter。
    maxParallelCalls: () => settings!.snapshot().agent.loop.maxParallelCalls,
    // 冒烟专用钩子（`AURORA_SMOKE_MAX_ROUNDS=2`）：v34 起轮次上限不再是设置项，
    // 而「轮次用尽 → paused → 续跑 → done」这一圈必须在**真实 IPC + 真实 job 磁盘链**上跑一遍
    // （单测只能证明内存形状对）。生产不设这个变量 → 走内核常量 `RUNAWAY_MAX_ROUNDS`。
    ...(smokeMode
      ? {
          maxRounds: () => {
            const parsed = Number((process.env['AURORA_SMOKE_MAX_ROUNDS'] ?? '').trim())
            return Number.isInteger(parsed) && parsed >= 1 ? parsed : RUNAWAY_MAX_ROUNDS
          },
        }
      : {}),
    // 运行档（v0.2.8，docs/06 §5.2 / docs/13 §7.1）：自动化触发的会话换一套人设
    // （无人值守：不反问、自己决定、做完汇报）并摘掉写类自动化工具
    // （create / update / delete / run）——「自动化 → 会话 → 自动化」不得成为闭环。
    // 判据是 origin 或会话 id 前缀；普通会话返回 undefined，提示词与工具面与从前逐字一致。
    // 运行档（v0.2.8 / v39）：自动化换人设并摘写类工具；Computer Use 未授权时
    // 只留 `computer_start`（Agent 自行进入的入口），授权后换成「动作工具 + computer_stop」。
    // 注册表仍是进程级的，这里只做请求级视图。
    runProfileFor: (context) =>
      composeRunProfiles(
        fileAwarenessRunProfile(context) ?? automationRunProfile(context),
        localTask(context.sessionId, context.origin)
          ? undefined
          : { hiddenTools: ['search_history'] },
        computerUseRunProfile({
          enabled: settings!.get().computerUse.enabled,
          vision: visionEnabledForSession(
            settings!.get(),
            sessions?.modelOverrideOf(context.sessionId),
          ),
          authorized: computerUseService?.isAuthorized(context.sessionId) === true,
          eligible: canHoldComputerUseSession(context.sessionId),
        }),
        // 计划模式（docs/06 §29）：未进入时只摘 submit_plan；进入后 allowedTools 取交集，
        // 只读白名单压过其它档位新增的工具。
        planModeRunProfile({ active: planService?.isActiveSync(context.sessionId) === true }),
        managedRoot(context.sessionId) === undefined
          ? undefined
          : {
              allowedTools: managedRoot(context.sessionId) === null ? [] : managedAllowedTools(),
              toolTrimReason: '独立工作区限制文件范围和命令执行端',
            },
        // 模式级工具组裁剪（docs/06 §5.4，阶段 3）：ClassRoom 摘除 Computer Use 组。
        modeToolGroupProfile(modes.currentId()),
        // 受限执行环境（内部测试开关）：只保留白名单内的只读工具；
        // 写盘 / 命令 / 外部执行入口不可见，执行级守卫再拒绝一次。
        restrictedExecutionEnabled()
          ? {
              allowedTools: restrictedAllowedToolNames(),
              toolTrimReason: restrictedSandboxReady()
                ? '受限执行环境仅保留只读工具与私有副本隔离命令'
                : '隔离驱动未就绪，受限执行环境仅保留只读工具',
            }
          : undefined,
      ),
  })
  agent = new DesktopAgentHost({
    settings,
    modes,
    perception,
    logger: logger.child('agent-host'),
    kernel,
    confirmTool,
  })
  fileAwarenessAnalyzer = new FileAwarenessAnalyzer({
    agent,
    logger: logger.child('awareness-agent'),
  })
  awarenessExtractPool = new ExtractPool({
    fork: () =>
      utilityProcess.fork(join(__dirname, 'extract-worker.js'), [], {
        serviceName: 'aurora-awareness-extract',
      }) as unknown as ExtractWorkerChild,
    logger: logger.child('awareness-extract'),
    // 内嵌图片提取比纯正文多一轮附件解码；超时仍按期降级，不拖住后台队列。
    timeoutMs: 30_000,
  })
  const fileAwarenessCenterAvailability = (): {
    enabled: boolean
    available: boolean
    tokenSet: boolean
  } => {
    const current = settings!.get()
    return {
      enabled: current.center.officialModels.llm.enabled,
      available: centerModelServices?.service('llm') !== undefined,
      tokenSet: settings!.getSecret('center.token') !== '',
    }
  }
  fileAwareness = new FileAwarenessService({
    userData,
    settings: () => settings!.snapshot(),
    logger: logger.child('file-awareness'),
    extract: (input) =>
      awarenessExtractPool!.extract({
        ...input,
        hashContent: true,
        extractDocumentImages: input.includeImages,
        extractImages: input.includeImages,
        evidenceLimitBytes: SELF_AWARENESS_EVIDENCE_LIMIT_BYTES,
      }),
    analyze: (input) => fileAwarenessAnalyzer!.analyze(input),
    initialUsage: () => sessions!.usageTotals(FILE_AWARENESS_SESSION_PREFIX),
    providerReady: () =>
      fileAwarenessModelError(
        settings!.get(),
        (path) => settings!.getSecret(path),
        fileAwarenessCenterAvailability(),
      ) === undefined,
    modelError: () =>
      fileAwarenessModelError(
        settings!.get(),
        (path) => settings!.getSecret(path),
        fileAwarenessCenterAvailability(),
      ),
    visionReady: backgroundVision,
    canNotify: () => {
      const current = settings!.get()
      return (
        current.fileAwareness.suggestionsEnabled &&
        current.general.edgeBar.enabled &&
        windows?.isVisible('edge-bar') === true &&
        !isQuietHour(new Date(), current.advanced.quietHours) &&
        !isQuietHour(new Date(), current.general.edgeBar.quietHours)
      )
    },
    removeAwarenessSessions: async () => {
      const ids = (await sessions!.listSessions()).filter((id) =>
        id.startsWith(FILE_AWARENESS_SESSION_PREFIX),
      )
      for (const id of ids) await sessions!.remove(id)
    },
    openPath: async (path) => {
      const error = await shell.openPath(path)
      if (error !== '') throw new Error(error)
    },
  })
  // ───────── 轮终改动汇总 + 「任务完成」提醒（2026-11-07，docs/06 §4.2 / docs/07 §4）─────────

  /** 记一次已结算的写文件工具调用（同请求同工具 id 只记一次；按请求数有界）。 */
  const trackTurnWriteCall = (requestId: string, call: AgentToolCall): void => {
    const existing = turnWriteToolCalls.get(requestId)
    if (existing === undefined) {
      while (turnWriteToolCalls.size >= TURN_WRITE_REQUESTS_MAX) {
        const oldest = turnWriteToolCalls.keys().next().value
        if (oldest === undefined) break
        turnWriteToolCalls.delete(oldest)
      }
      turnWriteToolCalls.set(requestId, [call])
      return
    }
    if (existing.some((item) => item.id === call.id)) return
    if (existing.length >= TURN_WRITE_CALLS_MAX) return
    existing.push(call)
  }

  const takeTurnWriteCalls = (requestId: string): AgentToolCall[] => {
    const calls = turnWriteToolCalls.get(requestId)
    turnWriteToolCalls.delete(requestId)
    return calls ?? []
  }

  /** 「任务完成」提醒正文：会话标题 + 改动文件数，缺失的半句整句省略（不造空括号）。 */
  const taskDoneBody = (title: string, changedFiles: number): string => {
    const head = title.trim() === '' ? '本次任务' : `《${title.trim()}》`
    const tail = changedFiles > 0 ? `已完成，改动 ${changedFiles} 个文件` : '已完成'
    const text = `${head}${tail}`
    return text.length <= 120 ? text : `${text.slice(0, 119)}…`
  }

  /** 任务完成提醒偏好（v41，docs/07 §4）：设置读失败按「开 + 仅后台」的出厂值处理。 */
  const taskDonePreferences = (): typeof DEFAULT_TASK_DONE_PREFERENCES => {
    try {
      const notifications = settings!.get().notifications
      return {
        enabled: notifications.taskDoneEnabled,
        backgroundOnly: notifications.taskDoneBackgroundOnly,
      }
    } catch (error) {
      logger?.debug('读取任务完成提醒设置失败，按缺省处理', { error: String(error) })
      return DEFAULT_TASK_DONE_PREFERENCES
    }
  }

  /** 正常收敛后投递「任务完成」提醒；smoke 只记录不真投（避免冒烟期间刷系统通知）。 */
  const notifyTaskDone = async (
    sessionId: string,
    requestId: string,
    changedFiles: number,
  ): Promise<void> => {
    // 用户偏好先判：关掉就彻底静默；「仅后台」时主界面正在前台就不打扰。
    // smoke 一律按「不在前台」跑，保证自测断言的是投递路径本身。
    const focused = smokeMode ? false : windows?.isFocused('chat') === true
    if (!shouldSendTaskDoneNotice(taskDonePreferences(), focused)) {
      logger?.debug('任务完成提醒已按设置跳过', { sessionId, requestId, focused })
      return
    }
    let title = ''
    try {
      title = (await sessions?.titleStateOf(sessionId))?.title?.trim() ?? ''
    } catch (error) {
      logger?.debug('读取会话标题失败，任务完成提醒不带标题', { error: String(error) })
    }
    const notice = { title: '任务完成', body: taskDoneBody(title, changedFiles), sessionId }
    if (smokeMode) {
      smokeTaskNotices.push(notice)
      if (smokeTaskNotices.length > 50) smokeTaskNotices.shift()
      return
    }
    // 标题 / 正文 / 会话归属与默认提醒方式都走既有 NotificationService：不另开一条通道
    notifications?.notify({
      title: notice.title,
      body: notice.body,
      sessionId,
      level: 'success',
      dedupeKey: `task-done:${requestId}`,
    })
  }

  /**
   * 一条 job 正常收敛：汇总本轮改动 → 推给 chat 渲染层 → 发「任务完成」提醒。
   * 任何一步失败都只 warn，不能影响收尾（卡片与提醒都只是锦上添花）。
   */
  const finalizeTurnChanges = async (sessionId: string, requestId: string): Promise<void> => {
    const toolCalls = takeTurnWriteCalls(requestId)
    const start = worktreeStarts.get(requestId)
    worktreeStarts.delete(requestId)
    if (toolCalls.length === 0 && start === undefined) {
      await notifyTaskDone(sessionId, requestId, 0)
      return
    }
    let files: ChangedFileInfo[] = []
    try {
      files = await collectTurnChanges(
        { sessionId, toolCalls },
        {
          snapshots: {
            list: (query) => ensureSnapshotPort().list(query),
            readContent: (ref) => ensureSnapshotPort().readContent(ref),
          },
          readFile: (path) => fs.readFile(path),
          stat: async (path) => ({ size: (await fs.stat(path)).size }),
          logger: logger?.child('turn-changes') ?? createNoopLogger(),
          workspaceRootOf: (id) => sessionProjects.boundaryRoot(id),
          homeDir: app.getPath('home'),
        },
      )
      if (start !== undefined) {
        const record = await worktrees.check(sessionId)
        if (record?.id === start.workspaceId) {
          const callIds = new Set(toolCalls.map((call) => call.id))
          const snapshots =
            callIds.size === 0 ? [] : await ensureSnapshotPort().list({ sessionId, limit: 200 })
          const snapshotPaths = new Set(
            snapshots
              .filter(
                (snapshot) =>
                  snapshot.toolCallId && callIds.has(snapshot.toolCallId) && !snapshot.truncated,
              )
              .map((snapshot) => path.relative(record.root, snapshot.path).replaceAll('\\', '/')),
          )
          const check = worktreeVerification.last(record.id)
          const review = await collectWorktreeReview({
            record,
            git: worktreeGit,
            start: start.content,
            snapshotPaths,
            ...(check === undefined ? {} : { check }),
          })
          lastWorktreeReview.set(record.id, { start: start.content, snapshotPaths })
          while (lastWorktreeReview.size > 8)
            lastWorktreeReview.delete(lastWorktreeReview.keys().next().value!)
          const listed = new Set(files.map((file) => file.path))
          files.push(
            ...review.files
              .filter((item) => item.attribution !== 'pre-existing' && !listed.has(item.file.path))
              .map((item) => item.file),
          )
          files = files.slice(0, 200)
        }
      }
    } catch (error) {
      logger?.warn('轮终改动汇总失败（任务完成提醒照常）', {
        sessionId,
        requestId,
        error: String(error),
      })
    }
    if (files.length > 0) {
      const payload: ChatTurnChangesPayload = { sessionId, requestId, files }
      windows?.sendTo('chat', IPC.chat.turnChanges, payload)
      if (smokeMode) {
        smokeTurnChanges.push(payload)
        if (smokeTurnChanges.length > 50) smokeTurnChanges.shift()
      }
    }
    await notifyTaskDone(sessionId, requestId, files.length)
  }

  /** 提醒被点击：打开主界面到前台（最小化恢复）并切到该会话（与 Computer Use 收尾同一套顺序）。 */
  const activateSessionFromNotice = async (sessionId: string): Promise<void> => {
    await sessions?.get(sessionId)
    const manager = windows
    if (manager === undefined) return
    manager.bringToFront('chat')
    // 主界面首次打开时 bringToFront 会现场建窗：等加载完再推，否则推给还没挂监听器的页面
    void manager.whenLoaded('chat').then(() => {
      manager.sendTo('chat', IPC.chat.remoteActivate, { sessionId })
    })
  }

  async function organizeTask(jobId: string, requestId: string) {
    const job = await jobStore!.get(jobId)
    if (!job || !localTask(job.sessionId, job.origin)) return
    const messages = await sessions!.get(job.sessionId)
    const answer = messages
      .reverse()
      .find((m) => m.requestId === requestId && m.role === 'assistant' && !m.toolCalls?.length)
    if (answer) await personal.organize(job, answer.content, sessions!.projectOf(job.sessionId))
  }
  agentActivityDetach = agent.onEvent((event) => {
    if (event.sessionId.startsWith(FILE_AWARENESS_SESSION_PREFIX)) return
    if (event.type === 'queued') activeAgentRequests.add(event.requestId)
    else if (event.type === 'done' || event.type === 'error') {
      activeAgentRequests.delete(event.requestId)
    }
    // 轮终改动汇总（docs/06 §4.2）：写文件工具一结算就记下来，job 落 done 时再汇总；
    // 失败 / 取消 / 暂停的终态把记录清掉，别让内存随会话越积越多。
    if (event.type === 'tool') {
      if (event.call.state !== 'running' && TURN_CHANGE_TOOL_NAMES.has(event.call.name)) {
        trackTurnWriteCall(event.requestId, event.call)
      }
      // 用户确认卡拒绝 process_write 时内核不会调用工具 execute：这里按会话归属释放旧句柄，
      // 保证「拒绝后写入字节数为 0、句柄正确释放」（T06.5 / X06）。
      if (
        event.call.name === 'process_write' &&
        event.call.state === 'error' &&
        event.call.outputSummary === '用户拒绝执行'
      ) {
        const input = event.call.input as { handle?: unknown } | undefined
        const handle = typeof input?.handle === 'string' ? input.handle : ''
        if (handle !== '') {
          void persistentProcessService
            ?.stopForSession(parentSessionIdOf(event.sessionId), handle)
            .catch(() => undefined)
        }
      }
    } else if (event.type === 'job') {
      if (event.job.status !== 'running') {
        // 任务收尾（完成 / 取消 / 暂停 / 失败）统一停止归属于该会话的后台进程树。
        void persistentProcessService
          ?.stopSession(parentSessionIdOf(event.job.sessionId), 'job-terminal')
          .catch(() => undefined)
      }
      if (event.job.status === 'done') {
        if (personal.organizing)
          void organizeTask(event.job.id, event.requestId).catch(() =>
            logger?.warn('Agent 记忆整理失败'),
          )
        void finalizeTurnChanges(event.job.sessionId, event.requestId)
      } else if (event.job.status !== 'running') {
        turnWriteToolCalls.delete(event.requestId)
        worktreeStarts.delete(event.requestId)
      }
    } else if (event.type === 'error') {
      turnWriteToolCalls.delete(event.requestId)
      worktreeStarts.delete(event.requestId)
    }
    fileAwareness?.setAgentBusy(activeAgentRequests.size > 0)
  })
  fileAwareness.setAgentBusy(activeAgentRequests.size > 0)
  await fileAwareness.init()
  syncToolRegistries()
  const llm = new LlmTester({
    settings,
    logger: logger.child('llm'),
    resolveFetch: () => netFetch,
  })
  const centerTts = new TtsSynthesizer({
    settings: centerSettings,
    logger: logger.child('tts'),
    resolveFetch: () => netFetch,
  })
  const localTts = new TtsSynthesizer({
    settings,
    logger: logger.child('tts-local'),
    resolveFetch: () => netFetch,
  })
  const tts = {
    synthesize: async (request: Parameters<typeof centerTts.synthesize>[0]) => {
      let result: Awaited<ReturnType<typeof centerTts.synthesize>>
      if (request.providerId !== undefined) {
        result = await localTts.synthesize(request)
      } else {
        const current = settings!.get()
        const route = resolveCapabilityRoute(
          'TTS',
          current.tts,
          current.center.officialModels.tts.enabled,
          CENTER_OFFICIAL_PROVIDER_IDS.tts,
          (providerId, provider) =>
            provider.baseUrl.trim() !== '' &&
            provider.model.trim() !== '' &&
            provider.voice.trim() !== '' &&
            settings!.getSecret(`tts.providers.${providerId}.apiKey`) !== '',
        )
        if (route.mode === 'error') throw new Error(route.message)
        if (route.mode === 'local') {
          result = await localTts.synthesize({ ...request, providerId: route.providerId })
        } else {
          try {
            result = await centerTts.synthesize(request)
          } catch (error) {
            emitOfficialFallback('tts', '语音合成')
            logger?.warn('Center 官方 TTS 失败，回落本机模型', { error: String(error) })
            if (route.fallbackProviderId === undefined) throw error
            result = await localTts.synthesize({
              ...request,
              providerId: route.fallbackProviderId,
            })
          }
        }
      }
      // 只在成功合成后计数（docs/14 §4.1：失败 / 超时不算语音次数）
      usageStats?.recordTts(result.chars)
      return result
    },
    test: (request: Parameters<typeof centerTts.test>[0]) => centerTts.test(request),
    listModels: (request: Parameters<typeof centerTts.listModels>[0]) =>
      centerTts.listModels(request),
  }

  // 7.1a Aurora Center 连接（docs/12）：出站 WS + 远程会话桥 + 远程配置。
  //     远程会话与本地 chat:send 走同一个 DesktopAgentHost；远程配置先在副本上
  //     演练再落库（mutate 的 draft 是活对象，半写会污染内存态）。
  /**
   * 附件提取（docs/07 §2.3）：`chat:send` 与 Center 远程附件**共用同一份**实现 ——
   * 复用分类管线的提取器（`extract.ts`，与 officeparser 同一套能力），走 utilityProcess
   * 池以免一个几十 MB 的 PDF 卡住主进程事件循环。
   * `extractPool` 在下方 7.2 才装配；这里只定义函数，真正调用发生在消息到达时（那时已就绪）。
   */
  const extractAttachmentDigest = async (path: string): Promise<AttachmentDigest | undefined> => {
    const fileName = basename(path)
    const ext = extname(path).replace(/^\./, '').toLowerCase()
    try {
      const stat = await fs.stat(path)
      if (!stat.isFile()) return { path, fileName, note: '不是文件' }
      const result = await extractPool!.extract({ path, ext, sizeBytes: stat.size })
      const warnings = result.warnings ?? []
      return {
        path,
        fileName,
        ...(result.evidence.trim() === '' ? {} : { text: result.evidence }),
        ...(warnings.length > 0 ? { note: warnings.join('；') } : {}),
      }
    } catch (error) {
      return { path, fileName, note: `提取失败：${String(error)}` }
    }
  }
  /**
   * 远程附件的准备链（与 `chat:send` 同一份 `prepareAttachments`）：vision 取**当前设置**、
   * 提取复用上面的 `extractAttachmentDigest` —— 两条发送通路的降级口径不会漂移。
   */
  const prepareRemoteAttachments = (paths: string[]) =>
    prepareAttachments(
      {
        settings: centerSettings,
        logger: logger!.child('center-attachments'),
        attachmentExtract: extractAttachmentDigest,
        visionEnabled: () => visionEnabled(centerSettings.get()),
      },
      paths,
    )
  sessionBridge = new SessionBridge({
    agent,
    logger: logger.child('center-bridge'),
    // 网页端随 `session.input` 上行的图片附件（2026-10-18，docs/12 §5）：用自身令牌拉回
    // 本机独立目录（一条消息一个目录），再走与本地 `chat:send` 同一条附件准备链。
    fetchAttachment: async (input) => {
      const root = join(userData, 'center-attachments')
      const targetDir = centerAttachmentDir(root, Date.now(), randomBytes(3).toString('hex'))
      const result = await downloadFileFromCenter({
        serverUrl: settings!.get().center.serverUrl,
        token: settings!.getSecret('center.token'),
        clientId: settings!.get().center.clientId,
        fileId: input.fileId,
        name: input.name,
        targetDir,
        maxBytes: CENTER_INPUT_IMAGE_MAX_BYTES,
      })
      logger!.info('已下载远程会话附件', {
        fileId: input.fileId,
        size: result.size,
        path: result.path,
      })
      await pruneCenterAttachmentDirs(root, CENTER_ATTACHMENT_KEEP, logger!)
      return result.path
    },
    prepareAttachments: prepareRemoteAttachments,
  })
  // 局域网直传（docs/12 §5）：与 Center 连接器、插件 `transfer.prepare` 共用同一实例
  lanTransferService = new LanTransfer({
    enabled: () => settings!.get().center.enabled && settings!.get().center.allowFileTransfer,
    // 局域网直传不限大小（docs/12 §1）：不再受 center.maxFileMb 约束；接收端仍按
    // 声明大小与实际字节数严格校验，避免半截 / 超声明写入。
    maxBytes: () => Number.MAX_SAFE_INTEGER,
    targetDir: app.getPath('downloads'),
    // 局域网可能几十毫秒就传完：完成通知稍后弹，先让进度卡至少亮 0.7s 展示 100%
    received: (name, path, size) => {
      void centerTransferStore?.append({
        direction: 'download',
        transport: 'lan',
        name,
        size,
        path,
      })
      setTimeout(() => notify('已收到文件', `${name}\n${path}`, path), 700).unref?.()
    },
    // 传输活动登记表：插件可查进度、可取消这条在途传输（docs/12 §5）
    activity: transferActivity,
    // 局域网直传与 Center 中转共用同一套流光进度卡（docs/07 §2.2.3）
    progress: {
      start: (name, size) =>
        bannerService?.startProgress(
          {
            title: '正在接收文件',
            body: name,
            progress: size > 0 ? 0 : undefined,
            detail: '局域网直传 · 准备接收',
          },
          { source: 'system' },
        ),
      update: (id, { receivedBytes, totalBytes, bytesPerSecond }) => {
        const percent = totalBytes > 0 ? (receivedBytes / totalBytes) * 100 : undefined
        bannerService?.updateProgress(id, {
          ...(percent === undefined ? {} : { progress: percent }),
          detail: `局域网直传 · ${formatTransferSpeed(bytesPerSecond)} · ${formatTransferSize(receivedBytes)} / ${formatTransferSize(totalBytes)}`,
        })
      },
      finish: (id, { ok, name, cancelled }) => {
        if (ok) {
          bannerService?.updateProgress(id, {
            progress: 100,
            detail: '局域网直传 · 已保存',
          })
          // 与完成通知同节奏：先展示 100% 再收卡
          setTimeout(() => bannerService?.finishProgress(id), 700).unref?.()
          return
        }
        bannerService?.finishProgress(id)
        // 取消 ≠ 失败：用户主动取消不该看到「文件接收失败」
        if (cancelled === true) {
          bannerService?.show(
            {
              title: '已取消接收',
              body: `${name} · 已放弃接收，临时文件已清理`,
              level: 'info',
            },
            { source: 'system' },
          )
          return
        }
        bannerService?.show(
          { title: '文件接收失败', body: `${name} · 局域网直传未完成，请重试`, level: 'error' },
          { source: 'system' },
        )
      },
    },
  })
  centerConnector = new CenterConnector({
    lanTransfer: lanTransferService,
    logger: logger.child('center'),
    config: () => {
      const center = settings!.get().center
      return {
        enabled: center.enabled,
        serverUrl: center.serverUrl,
        token: settings!.getSecret('center.token'),
        clientId: center.clientId,
        displayName: center.displayName,
        allowRemoteSession: center.allowRemoteSession,
        allowRemoteConfig: center.allowRemoteConfig,
        allowFileTransfer: center.allowFileTransfer,
      }
    },
    statusSnapshot: () => {
      const current = centerSettings.get()
      // 插件目录（docs/12 §6.5）复用「允许 Center 远程操作本机」总闸：闸门关闭时不下发，
      // 网页端就没有插件入口；也不新增设置项 / 不升 CONFIG_VERSION。
      const plugins =
        current.center.allowRemoteSession && pluginManager !== undefined
          ? buildPluginCatalog(pluginManager.list())
          : undefined
      return buildClientStatus(current, app.getVersion(), process.platform, plugins)
    },
    // 语音中转（docs/12 §6.4）：与 `stt:transcribe` / `tts:synthesize` IPC **同一实例**
    //（sttService / tts 都在上方装配）；门控判定与 ClientStatus.voice 能力位共用
    // voiceReadiness（remote-control.ts），不在 connector 里另写一套口径。
    voice: {
      readiness: () => voiceReadiness(centerSettings.get()),
      transcribe: async (input) => {
        return sttService.transcribe(input)
      },
      synthesize: async (text) => {
        const result = await tts.synthesize({ text })
        return { audioBase64: result.audioBase64, mimeType: result.mimeType }
      },
    },
    version: app.getVersion(),
    platform: process.platform,
    hostname: () => osHostname(),
    // 插件侧栏面板中继（docs/12 §6.5）：与桌面 `plugins:panelData` 同一条数据链路，
    // 这里允许页面型面板（桌面 IPC 仍只走 `plugins:pageRpc`）
    pluginPanels: {
      invoke: (input) => {
        if (pluginManager === undefined) throw new Error('插件系统尚未装配')
        return readPluginPanelData(pluginManager, input, { allowPage: true })
      },
    },
    // 网页端对提问卡的作答（docs/12 §5，v0.3.3）走 AskUserService.resolve 结算；
    // 未知 / 已结算 requestId 幂等返回 false（本地卡与网页卡先到先得，settled=false 也算 ok）。
    resolveAsk: (input) => askUserService?.resolve(input) ?? false,
    // 服务器下发的文件落地（docs/12 §5，`file.send`）：拉回本机下载目录并通知用户。
    // 目标目录用系统「下载」目录；中转额度由 Center 按账号角色判定（普通 500 MB /
    // 管理员 1 GB），本机只保留 1 GB 的读流兜底，不再用 `center.maxFileMb` 二次卡额度
    //（否则本机设置 64 MB 会把管理员的中转文件也挡在门外）。
    fileReceiver: {
      receive: async (input) => {
        const maxBytes = CENTER_TRANSFER_RELAY_ADMIN_MAX_BYTES
        const progressId = bannerService?.startProgress(
          {
            title: '正在接收文件',
            body: input.name,
            progress: input.size > 0 ? 0 : undefined,
            detail: 'Center 中转 · 准备下载',
          },
          { source: 'system' },
        )
        // 分块回调很密（64KB 级）：进度卡按 200ms 节流，避免把窗口刷新刷成抖动
        let lastProgressAt = 0
        // 取消能力（docs/12 §5）：插件可叫停这条在途传输（fetch 中断 → 删 .part）
        const controller = new AbortController()
        let activityId: string | undefined
        try {
          activityId = transferActivity?.begin({
            direction: 'download',
            transport: 'relay',
            name: input.name,
            totalBytes: input.size,
            abort: () => controller.abort(),
          })
        } catch {
          // 在途条数达上限：进度与取消能力缺席，但传输照常（进度是锦上添花）
          activityId = undefined
        }
        try {
          const result = await downloadFileFromCenter({
            serverUrl: settings!.get().center.serverUrl,
            token: settings!.getSecret('center.token'),
            clientId: settings!.get().center.clientId,
            fileId: input.fileId,
            name: input.name,
            targetDir: app.getPath('downloads'),
            maxBytes,
            signal: controller.signal,
            onProgress: ({ receivedBytes, totalBytes, bytesPerSecond }) => {
              const now = Date.now()
              if (now - lastProgressAt < 200) return
              lastProgressAt = now
              const total = totalBytes ?? input.size
              const progress = total > 0 ? (receivedBytes / total) * 100 : undefined
              const speed = formatTransferSpeed(bytesPerSecond)
              const received = formatTransferSize(receivedBytes)
              const totalLabel = total > 0 ? ` / ${formatTransferSize(total)}` : ''
              if (progressId !== undefined) {
                bannerService?.updateProgress(progressId, {
                  body: input.name,
                  ...(progress === undefined ? {} : { progress }),
                  detail: `Center 中转 · ${speed} · ${received}${totalLabel}`,
                })
              }
              if (activityId !== undefined) {
                transferActivity?.update(activityId, { receivedBytes, bytesPerSecond })
              }
            },
          })
          if (activityId !== undefined) {
            transferActivity?.finish(activityId, {
              ok: true,
              path: result.path,
              fileId: input.fileId,
            })
          }
          logger?.info('已接收来自 Aurora Center 的文件', {
            fileId: input.fileId,
            name: input.name,
            size: result.size,
            path: result.path,
          })
          await centerTransferStore?.append({
            direction: 'download',
            transport: 'relay',
            name: input.name,
            size: result.size,
            fileId: input.fileId,
            path: result.path,
          })
          notify('已收到文件', `${input.name}\n${result.path}`, result.path)
          if (progressId !== undefined) {
            bannerService?.updateProgress(progressId, {
              progress: 100,
              detail: `Center 中转 · 已保存 · ${formatTransferSize(result.size)}`,
            })
            bannerService?.finishProgress(progressId)
          }
          return { ok: true, path: result.path }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const cancelled = controller.signal.aborted
          logger?.warn('接收来自 Aurora Center 的文件失败', {
            fileId: input.fileId,
            error: message,
            cancelled,
          })
          if (activityId !== undefined) {
            transferActivity?.finish(activityId, {
              ok: false,
              error: cancelled ? '已取消' : message,
            })
          }
          if (progressId !== undefined) bannerService?.finishProgress(progressId)
          // 取消 ≠ 失败：不当成「文件接收失败」告诉用户
          if (cancelled) {
            bannerService?.show(
              { title: '已取消接收', body: `${input.name} · 已放弃接收`, level: 'info' },
              { source: 'system' },
            )
            return { ok: false, error: 'E_CANCELLED' }
          }
          // 失败要让用户看见：进度卡收起后补一条普通提醒（智慧提醒闸照常生效）
          bannerService?.show(
            { title: '文件接收失败', body: `${input.name} · ${message}`, level: 'error' },
            { source: 'system' },
          )
          return { ok: false, error: `E_IO: ${message}` }
        }
      },
    },
    applyRemotePatch: async (patch) => {
      const rehearsal = structuredClone(settings!.get())
      if (!applyWhitelistedPaths(rehearsal, patch)) return '配置结构无法应用该补丁'
      const updated = settings!.mutate((draft) => {
        void applyWhitelistedPaths(draft, patch)
      })
      if (updated === undefined) return '配置校验失败：请检查补丁内容'
      logger?.info('已应用来自 Aurora Center 的远程配置', { paths: Object.keys(patch) })
      return undefined
    },
    getRedactedConfig: () =>
      JSON.parse(JSON.stringify(centerSettings.exportRedacted())) as Record<string, unknown>,
    switchMode: async (mode) => {
      const result = await modes.setCurrent(mode)
      if (!result.ok) return result.message
      if (result.guideRequired) modes.requestGuideIfNeeded(mode, 'user-switch')
      logger?.info('已切换到来自 Aurora Center 的远程模式', { mode })
      return undefined
    },
    sessionHandler: {
      handleInput: async (message) => {
        const result = await sessionBridge!.handleInput(message)
        return {
          ok: result.ok,
          ...(result.data === undefined ? {} : { data: result.data }),
          ...(result.error === undefined ? {} : { error: result.error }),
        }
      },
      handleAbort: (message) => {
        const result = sessionBridge!.handleAbort(message)
        return {
          ok: result.ok,
          ...(result.data === undefined ? {} : { data: result.data }),
          ...(result.error === undefined ? {} : { error: result.error }),
        }
      },
    },
    // 远程会话管理（docs/12 §6.3，v0.2.3）：center- 前缀校验与门控在连接器，
    // 这里只管执行 —— 会话数据操作走 SessionStore，切换主界面走 chat:remoteActivate 推送。
    sessionManager: {
      listSessions: async () => {
        const all = await sessions!.summaries()
        return all
          .filter((summary) => summary.id.startsWith(CENTER_SESSION_PREFIX))
          .map((summary) => ({
            sessionId: summary.id,
            title: summary.title,
            updatedAt: summary.updatedAt,
            ...(summary.projectId === undefined ? {} : { projectId: summary.projectId }),
            ...(summary.permissionMode === undefined
              ? {}
              : { permissionMode: summary.permissionMode }),
            ...(summary.centerVisible === undefined
              ? {}
              : { centerVisible: summary.centerVisible }),
            // 会话级模型覆盖（docs/06 §3，本轮）：未覆盖不带键（网页端显示「跟随全局」）
            ...(summary.llm === undefined ? {} : { llm: summary.llm }),
          }))
      },
      activateSession: async (sessionId) => {
        // 兜底装载（docs/12 §6.3「会话未落盘时客户端兜底创建」）：get 会惰性读盘，
        // 盘上没有 = 登记为空会话（首条消息落盘时才真正创建文件，与本地新建同款）。
        await sessions!.get(sessionId)
        windows?.sendTo('chat', IPC.chat.remoteActivate, { sessionId })
        return { ok: true }
      },
      setVisibility: async (sessionId, visible) => {
        await sessions!.setCenterVisible(sessionId, visible)
        // 可见性变更同步（docs/12 §5 第 8 步，v0.2.4）：落盘成功后推 chat 渲染层
        // 重拉会话列表 —— 左栏按 `centerVisible === false` 过滤，不推送的话列表要等
        // 用户手动刷新才会消失/出现（与 activateSession 的推送套路相同）。
        windows?.sendTo('chat', IPC.chat.centerVisibilityChanged, { sessionId })
        return { ok: true }
      },
      setPermissionMode: async (sessionId, permissionMode) => {
        await sessions!.setPermissionMode(sessionId, permissionMode)
        return { ok: true }
      },
      setProject: async (sessionId, projectId) => {
        // 与 chat:setSessionProject 同一口径：绑到不存在的项目报错而不静默
        //（静默成功后解析链按「绑定已失效」回落全局，网页端却以为绑定生效了）
        if (
          projectId !== '' &&
          !settings!.get().projects.list.some((project) => project.id === projectId)
        ) {
          return { ok: false, error: 'E_INVALID_ARGUMENT: 项目不存在（可能已被删除）' }
        }
        await sessions!.setProject(sessionId, projectId)
        return { ok: true }
      },
      listProjects: () =>
        settings!.get().projects.list.map((project) => ({
          id: project.id,
          name: project.name,
          root: project.root,
        })),
      addProject: async (input) => {
        const root = typeof input.root === 'string' ? input.root.trim() : ''
        if (
          root === '' ||
          root.length > 2048 ||
          (!path.isAbsolute(root) && !/^[a-zA-Z]:[\\/]/.test(root) && !root.startsWith('\\\\'))
        ) {
          return { ok: false, error: 'E_INVALID_ARGUMENT: 项目路径必须是绝对路径' }
        }
        const resolvedRoot = path.resolve(root)
        try {
          if (input.createDirectory === true) {
            await fs.mkdir(resolvedRoot, { recursive: true })
          }
          const stat = await fs.stat(resolvedRoot)
          if (!stat.isDirectory()) {
            return { ok: false, error: 'E_NOT_DIRECTORY: 所选路径不是文件夹' }
          }
        } catch (error) {
          const code = (error as { code?: string } | null)?.code
          if (code === 'ENOENT') return { ok: false, error: 'E_NOT_FOUND: 文件夹不存在' }
          return {
            ok: false,
            error: `E_IO: ${error instanceof Error ? error.message : String(error)}`,
          }
        }

        const projects = settings!.get().projects
        const normalizeKey = (value: string): string =>
          process.platform === 'win32' ? value.toLowerCase() : value
        const normalized = normalizeKey(resolvedRoot)
        const existing = projects.list.find(
          (item) => normalizeKey(path.resolve(item.root)) === normalized,
        )
        if (existing !== undefined) {
          return {
            ok: true,
            data: { id: existing.id, name: existing.name, root: existing.root },
          }
        }

        const rawName = typeof input.name === 'string' ? input.name.trim() : ''
        const name = (rawName !== '' ? rawName : path.basename(resolvedRoot)).slice(0, 120)
        const entry = {
          id: `proj-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
          name: name !== '' ? name : resolvedRoot,
          root: resolvedRoot,
        }
        const updated = settings!.mutate((draft) => {
          draft.projects.list = [...draft.projects.list, entry]
        })
        if (updated === undefined) return { ok: false, error: '配置校验失败：无法保存项目' }
        logger?.info('已从 Aurora Center 登记项目目录', { projectId: entry.id, root: resolvedRoot })
        return { ok: true, data: entry }
      },
      browseDirectory: async (input) => {
        const result = await browseClientDirectory(input.path)
        if (!result.ok) return { ok: false, error: result.code }
        return { ok: true, data: result.data }
      },
      mkdir: async (input) => {
        const result = await mkdirClientDirectory(input.parent, input.name)
        if (!result.ok) return { ok: false, error: result.code }
        return { ok: true, data: result.data }
      },
      // 历史回放（docs/12 §5 第 7 步，v0.2.4；本轮加提问留痕）：
      // rendererHistoryWithAsks 过滤 tool/system 角色、把工具卡参数解析成对象，
      // 并把提问留痕按时间交错进去（`kind: 'ask'`），形状即协议的 CenterSessionHistoryMessage。
      // 上限 200 条防历史超长会话把回执 payload 撑爆；center- 前缀校验在连接器。
      history: async (sessionId) => {
        const messages = await sessions!.rendererHistoryWithAsks(sessionId, 200)
        return { ok: true, data: messages satisfies CenterSessionHistoryMessage[] }
      },
      readImage: async (sessionId, imageId) => {
        const image = await sessions!.displayImageOf(sessionId, imageId)
        if (image === undefined) return { ok: false, error: 'E_NOT_FOUND' }
        try {
          const data = await imageDisplayPort!.readImage({ path: image.path, sessionId })
          return { ok: true, data }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
      // llm.switch 的 handler（docs/12 §6.3）：只点改 active / model / reasoningEffort，
      // 绝不触碰 apiKeyEnc / baseUrl；settings.onChange 已驱动连接器重报 status。
      switchLlm: async (request) => {
        const current = settings!.get().llm
        const targetId = request.providerId ?? current.active
        // 四条前置守卫抽在 `llm-params.ts` 的纯函数里（`index.ts` 依赖 Electron，vitest 收不了，
        // 那段判定此前零覆盖）。语义与顺序见那个函数的注释。
        const rejection = llmSwitchRejection(current.providers, current.active, request)
        if (rejection !== undefined) return { ok: false, error: rejection }
        const updated = settings!.mutate((draft) => {
          if (request.providerId !== undefined) draft.llm.active = request.providerId
          const provider = draft.llm.providers[targetId]
          if (provider !== undefined) {
            // 先落 `model`，再写参数 —— 思考等级是**模型级**的（v23）：远端同时切模型与等级时，
            // 该等级要落在**新模型**名下，而不是留在旧模型那条上。
            if (request.model !== undefined) provider.model = request.model.trim()
            if (request.reasoningEffort !== undefined) {
              // 整份替换该模型条目（`withModelParams` 补齐缺的键）：`modelParams` 的
              // 三项一起写（半截条目会让另外两项被静默重置成默认值）。
              draft.llm.providers[targetId] = withModelParams(provider, {
                reasoningEffort: request.reasoningEffort,
              })
            }
          }
        })
        if (updated === undefined) return { ok: false, error: '配置校验失败：请检查补丁内容' }
        logger?.info('已应用来自 Aurora Center 的远程 LLM 切换', {
          providerId: request.providerId,
          modelChanged: request.model !== undefined,
          reasoningEffort: request.reasoningEffort,
        })
        return { ok: true }
      },
      // 会话级模型覆盖（docs/06 §3，本轮 `session.setModel`）：与 `chat:setSessionModel`
      // 同一口径 —— 写会话文件 meta.llm，不动全局 llm.active。`model` 空串 = 清除覆盖。
      setModel: async (sessionId, providerId, model) => {
        const trimmedModel = model.trim()
        const effectiveProviderId = providerId.trim() || settings!.get().llm.active
        // 清除路径（model 空）= 不校验 provider，直接删键
        if (trimmedModel === '') {
          await sessions!.setModelOverride(sessionId, null)
          return { ok: true }
        }
        if (settings!.get().llm.providers[effectiveProviderId] === undefined) {
          return { ok: false, error: 'E_INVALID_ARGUMENT: 模型配置不存在（可能已被删除）' }
        }
        await sessions!.setModelOverride(sessionId, {
          providerId: effectiveProviderId,
          model: trimmedModel,
        })
        return { ok: true }
      },
    },
    // 远程自动化管理（docs/13 §10）：复用自动化引擎的同一批方法（与 7.1.7 的
    // automationTools 端口同款闭包）。引擎在本函数下方 7.x 才装配，automationEngine
    // 是模块级变量 —— 全部经惰性闭包现取，不得在构造期解引用。
    automation: {
      list: async () => ({
        user: (await automationEngine?.listDefinitions()) ?? [],
        builtin: automationEngine?.listBuiltin() ?? [],
      }),
      catalog: () => automationEngine?.catalog() ?? { conditions: [], actions: [] },
      save: (input) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.saveDefinition(input),
      delete: (id) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.deleteDefinition(id),
      run: (id) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.runNow(id),
      history: (query) => automationEngine?.history(query) ?? Promise.resolve([]),
    },
    bindSessionEmit: (emit) => {
      sessionBridge?.bindEmit(emit)
      // 确认卡（docs/12 §5.1）与 session.event 共用同一条下发通道：连接器在线时
      // 绑定发送函数，断开时置 undefined —— center- 会话的确认请求据此静默跳过
      //（本地 chat 窗口的卡片照旧，确认不会挂起）。
      centerConfirmEmit = emit
    },
    // 网页端对确认卡的批复（docs/12 §5.1）走 proactive.resolve 结算；
    // 未知 / 已结算 confirmId 幂等返回 false（settled=false 也算 ok）。
    resolveConfirm: (confirmId, approved) =>
      proactiveScheduler?.resolve(confirmId, approved) ?? false,
    onStatusChange: (state) => {
      tray?.refresh()
      if (state === 'connected') void centerModelServices?.refresh()
    },
  })
  centerConnector.start()
  // 目录只在「连接建立」时刷新会漏掉服务端在线改协议：长连期间管理员把 TTS
  // 从 dashscope 改成 dashscope-audio 后，镜像类型会一直停在旧值（2026-12 线上
  // 400 url error 的直接原因）。在线时每 30s 补拉一次，变更最迟半分钟生效。
  const CENTER_CATALOG_POLL_MS = 30_000
  centerCatalogTimer = setInterval(() => {
    if (centerConnector?.connectionState().state !== 'connected') return
    centerModelServices?.refreshIfStale(CENTER_CATALOG_POLL_MS - 5_000)
  }, CENTER_CATALOG_POLL_MS)
  settings.onChange(() => centerConnector?.onConfigChanged())

  // 确认卡双通道（docs/12 §5 第 4 步）：center- 会话的敏感工具确认在本地卡片之外，
  // 同时经 CenterConnector 的 socket 推给 Center 网页端（路由给会话属主 + 管理员）。
  // v0.2.4 起 center_send_file 改为直接发送（不逐次确认），本地会话不再有需要推网页端
  // 的确认卡 —— 推送范围只剩 center- 前缀会话的其余敏感工具。
  // 两条通道并存、先到先得 —— proactive.resolve 对已结算 confirmId 幂等返回 false。
  proactiveScheduler.onRequest((request) => {
    if (!request.sessionId.startsWith(CENTER_SESSION_PREFIX)) return
    const emit = centerConfirmEmit
    if (emit === undefined) {
      // 连接器离线：入补发队列（FIFO 上限 20，重连后 flush），不再静默丢
      centerConnector?.enqueueConfirm(toConfirmRequest(request))
      return
    }
    try {
      emit(toConfirmRequest(request))
    } catch (error) {
      logger?.warn('向 Center 发送确认请求失败', { error: String(error) })
      centerConnector?.enqueueConfirm(toConfirmRequest(request))
    }
  })

  // 提问卡双通道（docs/12 §5，v0.3.3）：`center-` 会话里 `ask_user` 提问时，本地卡片之外
  // 同时经同一连接器推给 Center 网页端（路由给会话属主 + 管理员）。判定逻辑（前缀过滤 /
  // 闸门 / 离线入队）抽在 `center/ask-relay.ts` 里，理由见那个文件的头注释。
  // 与确认卡的区别是**闸门更严**：`center.allowRemoteSession` 关闭时整条通道静默
  //（不下行、也拒绝网页作答，见 connector 的 ask.resolve 分支）—— 本地卡照常显示，
  // 用户在本机答即可。
  askUserService?.onRequest(
    createAskRelay({
      emit: () => centerConfirmEmit,
      allowRemoteSession: () => settings!.get().center.allowRemoteSession,
      enqueue: (message) => centerConnector?.enqueueAsk(message),
      ...(logger === undefined ? {} : { logger }),
    }),
  )
  // 提问在本地结算（本轮，docs/12 §5）：上行 `ask.settled`，让网页端的卡片立即收起 ——
  // 此前网页卡只能靠自己的倒计时，本地先答了它也不知道。闸门与上行同源（仅 center- 会话
  // + allowRemoteSession），离线不入队（结算通知过期即无意义，见 createAskSettleRelay）。
  askUserService?.onSettle(
    createAskSettleRelay({
      emit: () => centerConfirmEmit,
      allowRemoteSession: () => settings!.get().center.allowRemoteSession,
      ...(logger === undefined ? {} : { logger }),
    }),
  )
  // 提问留痕（本轮，docs/12 §5）：**只对 `center-` 会话**落盘 —— 留痕的消费方是
  // Center 的历史回放（`session.history` 的 `kind: 'ask'` 条目）；本地会话的提问卡
  // 是刻意的瞬时卡片，给它们写 sidecar 只会让本地会话文件白长。
  //
  // 提问原文在这里先记一份（结算事件只带 requestId / 作答 / 结算原因），
  // 键是 requestId，结算后立刻删；上限 50 条兜住"提问后客户端直接退出"的泄漏。
  askUserService?.onRequest((request) => {
    if (!request.sessionId.startsWith(CENTER_SESSION_PREFIX)) return
    if (askQuestionText.size >= 50) {
      const oldest = askQuestionText.keys().next().value
      if (oldest !== undefined) askQuestionText.delete(oldest)
    }
    askQuestionText.set(request.requestId, {
      question: request.question,
      ...(request.header === undefined ? {} : { header: request.header }),
      ...(request.options === undefined ? {} : { options: request.options }),
      multiSelect: request.multiSelect,
      createdAt: new Date(request.expiresAt - ASK_USER_TIMEOUT_MS).toISOString(),
    })
  })
  askUserService?.onSettle((event) => {
    if (!event.sessionId.startsWith(CENTER_SESSION_PREFIX)) return
    const question = askQuestionText.get(event.requestId)
    const settledAt = new Date().toISOString()
    sessions?.appendAskRecord(event.sessionId, {
      requestId: event.requestId,
      question: question?.question ?? '',
      ...(question?.header === undefined ? {} : { header: question.header }),
      ...(question?.options === undefined ? {} : { options: question.options }),
      multiSelect: question?.multiSelect === true,
      answers: [...event.answers],
      ...(event.answersByQuestion === undefined
        ? {}
        : { answersByQuestion: event.answersByQuestion.map((group) => [...group]) }),
      outcome: event.outcome,
      createdAt: question?.createdAt ?? settledAt,
      settledAt,
    })
    askQuestionText.delete(event.requestId)
  })

  // 7.2 分类管线装配（docs/05 §3、docs/02 §5.2）
  //     chokidar 监听 → 并发队列 → utilityProcess 内容提取 → 规则/LLM 判定 → 落盘 → 提醒
  //
  //     提醒出口按用户设置的**默认提醒方式**分流（v37，docs/07 §4）：`present` 是系统通知，
  //     `banner` 是流光提醒。两个载体都在这里注入 —— 本服务只决定「发哪条通道」，
  //     通道自身的长相 / 时长 / 朗读全归各自的实现（`notifications.channel` 是唯一开关）。
  //
  //     智慧提醒（v40，docs/07 §4）挂在同一条路由上：免打扰期（手动时段 / ClassRoom 上课
  //     期间）里的提醒不弹而是入队，期结束后由模型总结成一条摘要按默认方式投递。
  //     队列落盘 `<userData>/smart-reminder-queue.json`（docs/08 §1.2，不进配置版本）。
  const smartQueuePath = join(userData, 'smart-reminder-queue.json')
  smartReminderService = new SmartReminderService({
    logger: logger.child('smart-reminder'),
    clock: () => new Date(),
    settings: () => {
      const n = settings!.get().notifications
      return {
        smartEnabled: n.smartEnabled,
        smartWindow: n.smartWindow,
        smartDuringClass: n.smartDuringClass,
        smartSummarize: n.smartSummarize,
        smartDelayMinutes: n.smartDelayMinutes,
      }
    },
    // 与 ModeManager.currentId() 同源：模式 id 就存在 `modes.current` 里
    mode: () => settings!.get().modes.current,
    lessonsToday: (now) => currentScheduleProvider().getToday(now),
    loadQueue: async () => {
      try {
        const raw = JSON.parse(await fs.readFile(smartQueuePath, 'utf8')) as {
          queue?: SmartReminderEntry[]
          pendingSince?: string
        }
        // v1 旧文件没有 pendingSince → null（无待投，启动即补结算）；非法时刻同样回落
        const pendingSince =
          typeof raw.pendingSince === 'string' && Number.isFinite(Date.parse(raw.pendingSince))
            ? raw.pendingSince
            : null
        return { queue: Array.isArray(raw.queue) ? raw.queue : [], pendingSince }
      } catch {
        // 不存在 / 损坏都按空队列：丢的是「待汇总」而非「已投递」，不构成提醒丢失
        return { queue: [], pendingSince: null }
      }
    },
    saveQueue: async (file) => {
      const tmp = `${smartQueuePath}.tmp`
      await fs.writeFile(tmp, JSON.stringify(file), 'utf8')
      await fs.rename(tmp, smartQueuePath)
    },
    clearWindow: async () => {
      settings!.update({
        notifications: { ...settings!.get().notifications, smartWindow: null },
      })
    },
    summarize: createSmartReminderSummarizer(agentProvider, logger.child('smart-reminder')),
    deliverDigest: (text) => {
      notifications?.notifyDigest({
        title: '免打扰期间的提醒摘要',
        body: text,
        dedupeKey: 'smart-digest',
        bannerDurationMs: 12_000,
      })
    },
  })
  void smartReminderService.start().catch((error: unknown) => {
    logger?.warn('智慧提醒服务启动失败', { error: String(error) })
  })
  notifications = new NotificationService({
    logger: logger.child('notify'),
    present: createNotificationPresenter(),
    channel: () => settings!.get().notifications.channel,
    banner: (request) =>
      bannerService?.show(
        {
          title: request.title,
          body: request.body,
          // 系统级提醒（分类完成 / 课前提醒 / 引导 / notify_user）统一按 info 档 + 提示音；
          // 「任务完成」带自己的 success 档；是否朗读仍由请求级 speak 缺省（= 用户 TTS 配置）决定
          level: request.level ?? 'info',
          sound: true,
          ...(request.dedupeKey === undefined ? {} : { dedupeKey: request.dedupeKey }),
          // 智慧提醒的汇总内容长，投递时会带更长的停留请求（仍受流光 2–30s 钳制）
          ...(request.durationMs === undefined ? {} : { durationMs: request.durationMs }),
          // 「任务完成」带会话 id：卡片可点，主进程点击时跳回该会话
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        },
        {
          source: 'system',
          ...(request.bypassSmartGate === true ? { bypassSmartGate: true } : {}),
        },
      ).ok ?? false,
    openPath: (target) =>
      shell.openPath(target).then((error) => {
        if (error !== '') throw new Error(error)
      }),
    // 点击带 sessionId 的提醒（系统通知 / 流光卡片同一入口）→ 打开主界面并切会话
    activateSession: (sessionId) => activateSessionFromNotice(sessionId),
    smartGate: (request) => smartReminderService?.gate(request) ?? 'deliver',
  })
  extractPool = new ExtractPool({
    fork: () =>
      utilityProcess.fork(join(__dirname, 'extract-worker.js'), [], {
        serviceName: 'aurora-extract',
      }) as unknown as ExtractWorkerChild,
    logger: logger.child('extract'),
  })
  previewExtractPool = new ExtractPool({
    fork: () =>
      utilityProcess.fork(join(__dirname, 'extract-worker.js'), [], {
        serviceName: 'aurora-preview-extract',
      }) as unknown as ExtractWorkerChild,
    logger: logger.child('preview-extract'),
    // 预览是人在等：12s 不回就降级给信息卡，不像后台管线那样容忍 30s
    timeoutMs: 12_000,
  })
  previewExtractor = createPreviewExtractor(previewExtractPool)
  // 版式预览另实例化一个 office-port：只调 render，产物落自管目录，Agent 工具表不受影响
  const previewOfficePort = createNodeOfficePort({
    pool: ensureOfficePool(),
    workspaceRoot: (sessionId) => sessionProjects.boundaryRoot(sessionId),
    renderRoot: join(userData, 'office-previews', 'panel-tmp'),
    maxFileBytes: LAYOUT_MAX_BYTES,
    renderTimeoutMs: 90_000,
    logger: logger.child('file-layout'),
  })
  fileLayout = createFileLayoutService(
    {
      rootOf: (sessionId) => sessionProjects.boundaryRoot(sessionId),
      render: (request) => previewOfficePort.render(request),
      busy: () => officePool?.running ?? false,
    },
    {
      cacheRoot: join(userData, 'office-previews', 'panel'),
      sweepRoot: join(userData, 'office-previews'),
      logger: logger.child('file-layout'),
    },
  )
  void fileLayout.sweep()
  const classificationHistory = new ClassificationHistory({
    dir: userData,
    logger: logger.child('classification-history'),
  })
  await classificationHistory.init()
  classification = new ClassificationService({
    getSettings: () => settings!.get(),
    extract: (input) => extractPool!.extract(input),
    // 复用 Agent 共享的 provider 工厂：与对话同一套默认模型解析（含 Center 官方模型）、
    // 代理、启动自愈与本机用量计量；每次请求现读设置，改模型 / Key 后立即生效。
    providerFactory: createClassifyFactory(agentProvider),
    history: classificationHistory,
    notifications: notifications,
    fs: {
      exists: async (path) => {
        try {
          await fs.access(path)
          return true
        } catch {
          return false
        }
      },
      ensureDir: async (path) => {
        await fs.mkdir(path, { recursive: true })
      },
      rename: async (from, to) => {
        await fs.rename(from, to)
      },
      copy: async (from, to) => {
        await fs.copyFile(from, to)
      },
      remove: async (path) => {
        await fs.rm(path, { force: true })
      },
      sizeOf: async (path) => {
        try {
          const stat = await fs.stat(path)
          return stat.isDirectory() ? undefined : stat.size
        } catch {
          return undefined
        }
      },
    },
    logger: logger.child('classification'),
    suppressPath: (path) => fileWatcher?.suppress(path),
  })

  fileWatcher = new AuroraFileWatcher({ logger: logger.child('watcher') })
  fileWatcher.onAdd((file) => classification?.handleFile(file))

  // 7.3 自动更新（docs/09）：electron-updater 适配层 + 状态机。
  // 客户端只使用 Aurora Center 公开更新源，不要求登录 Center，也不回退 GitHub。
  const updateCenterBase = (): string => {
    const configured = (settings?.get().center.serverUrl ?? '').trim()
    const raw = configured === '' ? CENTER_SERVER_URL : configured
    const base = httpBaseUrlOf(raw)
    if (base === undefined) throw new Error(`无法解析 Aurora Center 地址：${raw}`)
    return base.replace(/\/+$/, '')
  }
  updater = new UpdateService({
    port: createUpdaterPort(logger.child('updater'), {
      centerFeed: () => `${updateCenterBase()}/api/updates`,
      centerReleaseUrl: () => `${updateCenterBase()}/`,
      fetchCenterMetadata: async (feed) => {
        const fetchImpl = netFetch ?? globalThis.fetch
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8_000)
        timer.unref?.()
        try {
          const response = await fetchImpl(`${feed}/current`, {
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          })
          if (!response.ok) throw new Error(`Center 更新说明接口返回 HTTP ${response.status}`)
          return (await response.json()) as unknown
        } finally {
          clearTimeout(timer)
        }
      },
    }),
    currentVersion: app.getVersion(),
    logger: logger.child('updater'),
    // 自测/发布验证用：允许把"启动后延迟自动检查"调短（默认 20s）
    ...(readAutoCheckDelay() === undefined ? {} : { autoCheckDelayMs: readAutoCheckDelay() }),
  })
  updatePreferences = new UpdatePreferencesStore({
    userData,
    logger: logger.child('updater'),
  })

  // 7.3b 更新说明弹窗（docs/07 §2.2.4、docs/09 §5）：发现新版本自动弹一次（每版本），
  //      托盘文案随状态变化刷新（修复旧版「托盘菜单可能停在旧状态」）。
  updateNoticeStore = new UpdateNoticeStore({ userData, logger: logger?.child('updater') })
  {
    let lastStatus = updater.getState().status
    updater.onStateChanged((state) => {
      if (state.status !== lastStatus) {
        lastStatus = state.status
        tray?.refresh()
      }
      if (state.status !== 'available') return
      void (async () => {
        const version = await updateNoticeStore?.shouldAutoShow(state)
        if (version === undefined) return
        if (windows?.showUpdateNotice() === true) await updateNoticeStore?.markSeen(version)
      })().catch((error: unknown) => {
        logger?.warn('自动打开更新说明窗口失败', { error: String(error) })
      })
    })
  }

  // 7.4 全局快捷键（docs/07 §5）：`general.hotkey` 之前只是个存了不注册的死字段
  hotkeys = new HotkeyManager({
    port: {
      register: (accelerator, handler) => globalShortcut.register(accelerator, handler),
      unregister: (accelerator) => globalShortcut.unregister(accelerator),
      unregisterAll: () => globalShortcut.unregisterAll(),
    },
    // 切换交互窗显隐：与托盘左键同一动作，用户习惯一致
    onTrigger: () => {
      logger?.debug('全局快捷键触发：切换交互窗')
      windows?.toggle('chat')
    },
    logger: logger.child('hotkey'),
  })
  hotkeys.apply(settings.get().general.hotkey)

  // 7.5 课前提醒（docs/05 §3.4）：按课程表在课前 5 分钟通知并打开科目文件夹
  //
  // 自测（smokeMode）下把"打开文件夹"记为**真实回执**而不是真的弹资源管理器：
  // 无头/CI 环境弹出资源管理器没有意义，但"到底有没有调用打开"必须可观测，
  // 否则"自动打开科目文件夹"这条验收就只能靠看代码。
  let preClassOpened = false
  // 7.x 自动化引擎（docs/13）：定义 / 历史存 `<userData>/automations/`，Agent 触发复用
  //     `agent`（origin: 'automation'），内置「课前提醒 / 课前打开科目文件夹」由引擎承接
  //     （旧 PreClassReminder 服务的语义等价迁移，启停条件现读既有配置字段）。
  automationStore = new AutomationStore({
    dir: join(userData, 'automations'),
    fs: nodeFileSystem,
    logger: logger.child('automations'),
  })
  const automationActionPorts: AutomationActionPorts = {
    notify: (request) => notifications?.notify(request) ?? false,
    classisland: {
      available: () => isClassIslandActive(),
      notify: (request) => classIslandNotifierFor().notify(request),
    },
    openPath: async (target) => {
      if (smokeMode) {
        preClassOpened = true
        logger?.info('自测：跳过真实打开文件夹，已记录回执', { target })
        return
      }
      const error = await shell.openPath(target)
      if (error !== '') throw new Error(error)
    },
    openExternal: async (url) => {
      if (smokeMode) {
        logger?.info('自测：跳过真实打开网址，已记录回执', { url })
        return
      }
      await shell.openExternal(url)
    },
    resolveSubjectDir: (subjectName) => {
      const classroom = settings!.get().modes.classroom
      const subject = classroom.subjects.find((item) => item.name === subjectName)
      return resolveSubjectFolder(classroom.watchDir, subject?.folder ?? '')
    },
    // 插件动作（docs/14 §3.5）：插件未装配 / 已停用 / 执行失败都回落成步骤错误，
    // 由引擎落进运行历史（绝不抛错拖垮后续步骤）。
    pluginAction: async (input) => {
      if (pluginManager === undefined) return { ok: false, error: '插件系统尚未装配' }
      try {
        const result = await pluginManager.invokeAutomationAction(
          input.pluginId,
          input.action,
          input.params,
        )
        return { ok: true, ...(result.summary === undefined ? {} : { summary: result.summary }) }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
    logger: logger.child('automation-actions'),
  }
  automationEngine = new AutomationEngine({
    store: automationStore,
    agent: agent!,
    settings: () => settings!.get(),
    provider: () => currentScheduleProvider(),
    actions: automationActionPorts,
    logger: logger.child('automation'),
    onDefinitionsChanged: () => {
      automationDefinitionListeners.forEach((listener) => listener())
    },
    onHistoryChanged: () => {
      automationHistoryListeners.forEach((listener) => listener())
    },
    // 自测诊断（docs/13 §13）：把每次运行的落库 / 收尾拷一份到内存环形缓冲
    onRunRecorded: (run) => {
      if (!smokeMode) return
      const index = automationRunLog.findIndex((item) => item.id === run.id)
      if (index === -1) automationRunLog.unshift(run)
      else automationRunLog[index] = run
      if (automationRunLog.length > 20) automationRunLog.length = 20
    },
    ...(smokeMode
      ? {
          onBuiltinFired: (info: {
            builtinId: string
            subject: string
            minutesUntil: number
            targetDir: string
          }) => {
            preClassFired.unshift({ ...info, opened: preClassOpened })
            if (preClassFired.length > 10) preClassFired.length = 10
          },
        }
      : {}),
  })
  automationEngine.start()

  const childTasksEnabled = () => worktreeEnabled() && process.env['AURORA_CHILD_TASKS'] === '1'
  const queueWorkspace = async (id: string) => {
    if (
      !childTasksEnabled() ||
      id.startsWith(CENTER_SESSION_PREFIX) ||
      agent?.isBusy(id) ||
      planService?.isActiveSync(id)
    )
      return undefined
    await sessions!.projectIdOf(id)
    const workspace = await worktrees.check(id)
    if (!workspace || !worktreeVerification.hasBaseline(workspace.id) || worktrees.isBusy(id))
      return undefined
    const unresolved = (await jobStore!.list({ sessionId: id, limit: 0 })).some(
      (job) => job.pendingReason === 'needs-reconcile',
    )
    return unresolved ? undefined : workspace
  }
  childTaskService = new ChildTaskService({
    directory: join(userData, 'jobs', 'child-tasks'),
    enabled: childTasksEnabled,
    workspace: async (id) => (await queueWorkspace(id))?.id,
    dispatch: async ({ scope, task, attemptId, signal: parentSignal, begin, settle }, notes) => {
      const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(240_000)])
      const id = scope.sessionId
      const workspace = await queueWorkspace(id)
      const policy = commandPolicyRuntime
      const config = settings!.snapshot()
      if (!workspace || workspace.id !== task.workspaceId || !policy || !task.prompt)
        return undefined
      const globalMode = resolvePermissionMode(config)
      const mode =
        globalMode === 'readonly'
          ? globalMode
          : ((await sessions!.permissionModeOf(id)) ?? globalMode)
      const generation = await policy.generation(id)
      const modelOverride = JSON.stringify(sessions!.modelOverrideOf(id))
      const stillAuthorized = () =>
        !signal.aborted &&
        childTasksEnabled() &&
        config === settings!.snapshot() &&
        modelOverride === JSON.stringify(sessions!.modelOverrideOf(id)) &&
        managedRoot(id) === workspace.root &&
        planService?.isActiveSync(id) !== true
      // Managed dispatch uses the same tool definitions as the parent and excludes unrelated bridges.
      const allowed = new Set(managedAllowedTools())
      const registry = new ToolRegistry()
      for (const tool of tools!.list()) {
        if (
          allowed.has(tool.name) &&
          !['ask_user', 'todo_read', 'todo_write'].includes(tool.name) &&
          (mode !== 'readonly' || tool.sensitivity !== 'confirm') &&
          (!restrictedExecutionEnabled() || restrictedToolAllowed(tool.name))
        ) {
          if (tool.name !== 'run_command') {
            registry.register(tool)
            continue
          }
          registry.register({
            ...tool,
            // Confirmation approves execution inside the managed worktree.
            execute(input, { approvedByUser: _outsideGrant, ...context }) {
              return tool.execute(input, context)
            },
          })
        }
      }
      const writer = effectLogStore!.openWriter({ sessionId: id, jobId: attemptId })
      const effects = new EffectLedgerRecorder({
        sessionId: id,
        jobId: attemptId,
        writer,
        instructionVersion: () => `child-${scope.objectiveVersion}`,
      })
      const abortConfirm = () => proactiveScheduler?.rejectSession(id)
      signal.addEventListener('abort', abortConfirm, { once: true })
      try {
        let report: { version: string; text: string } | undefined
        let trace: AgentTraceCollector | undefined
        let traceDiagnostics: AgentTraceDiagnostics | undefined
        const tool = createTaskTool({
          provider:
            smokeMode && smokePhase === 'child-tasks' ? childTaskSmokeProvider : agentProvider,
          profiles: toSubagentProfiles(settings!.get()),
          tools: registry,
          context: async () => ({
            projectInstructions: await projectInstructions(id),
            workspaceHint: workspace.root,
          }),
          toolGuard: () => (stillAuthorized() ? undefined : '子任务授权或工作区已变化'),
          confirmTool: async (info) => {
            if (!stillAuthorized() || (await policy.generation(id)) !== generation) return false
            const decision = await confirmTool?.(info)
            return stillAuthorized() && (await policy.generation(id)) === generation
              ? (decision ?? false)
              : false
          },
          managed: {
            attemptId,
            effects,
            policyGeneration: generation,
            executionHandle: policy.handle(),
            begin: async (grant, modelParams) => {
              if (
                !stillAuthorized() ||
                (await policy.generation(id)) !== generation ||
                (await queueWorkspace(id))?.id !== workspace.id
              )
                throw new Error('子任务授权或工作区已变化。')
              await begin(grant)
              if (!stillAuthorized() || (await policy.generation(id)) !== generation)
                throw new Error('子任务授权已变化。')
              if (settings!.snapshot().advanced.trace.enabled) {
                traceDiagnostics = {
                  parentJobId: scope.jobId,
                  objectiveVersion: scope.objectiveVersion,
                  ...(grant.modelFallback ? { modelFallback: true } : {}),
                  ...(modelParams.contextWindow ? { modelWindow: modelParams.contextWindow } : {}),
                  ...(modelParams.maxOutputTokens
                    ? { outputLimit: modelParams.maxOutputTokens }
                    : {}),
                  ...(modelParams.modelProfileVersion
                    ? { modelProfileVersion: modelParams.modelProfileVersion }
                    : {}),
                }
                trace = new AgentTraceCollector({
                  requestId: attemptId,
                  sessionId: id,
                  origin: 'subagent',
                  model: grant.model.model,
                  providerId: grant.model.providerId,
                  startedAt: new Date().toISOString(),
                })
                return trace
              }
              return undefined
            },
            finish: async (result) => {
              try {
                if (!result || result.isError || !stillAuthorized()) return
                const log = await writer.read()
                if (!log.recoveryAllowed || Object.values(log.state.steps).some(needsReconcile))
                  return
                const version = (await readWorkspaceContent(workspace, worktreeGit)).version
                report = { version, text: result.subagent?.report ?? result.content }
              } finally {
                await settle(report)
                if (trace && traceDiagnostics) {
                  const log = await writer.read().catch(() => undefined)
                  if (log?.recoveryAllowed) {
                    traceDiagnostics.unresolvedEffects = Object.values(log.state.steps).filter(
                      needsReconcile,
                    ).length
                  }
                  traceWriter?.write(
                    trace.finish({
                      status: signal.aborted ? 'aborted' : report ? 'paused' : 'error',
                      ...(signal.aborted
                        ? { pendingReason: 'aborted' }
                        : traceDiagnostics.unresolvedEffects
                          ? { pendingReason: 'needs-reconcile' }
                          : report
                            ? { pendingReason: 'verification' }
                            : {}),
                      diagnostics: traceDiagnostics,
                    }),
                  )
                }
              }
            },
          },
        })
        const prompt = notes.length
          ? `${task.prompt}\n\n追加约束：\n${notes.join('\n')}`
          : task.prompt
        await tool.execute(
          {
            description: task.label ?? task.id,
            prompt,
            ...(task.agent ? { agent: task.agent } : {}),
          },
          { sessionId: id, signal },
        )
        return report
      } finally {
        signal.removeEventListener('abort', abortConfirm)
        writer.close()
      }
    },
    verify: async (scope, task, signal) => {
      const workspace = await queueWorkspace(scope.sessionId)
      if (!workspace || workspace.id !== task.workspaceId || !('report' in task) || !task.report)
        return undefined
      const result = await worktreeVerification.verifyVersion(
        workspace,
        task.report.version,
        signal,
      )
      return (
        result && {
          version: result.version,
          evidenceIds: [`${result.recipe}:${result.version}:${result.timestamp}`],
        }
      )
    },
    publish: async (id, content) => {
      await sessions!.append(id, { role: 'assistant', content })
      await sessions!.flush()
    },
    onError: (error) => logger?.warn('子任务队列操作失败', { error: String(error) }),
  })

  const deps: DesktopDeps = {
    settings,
    childTasks: (request) => childTaskService!.handle(request),
    childTasksBusy: (id) => childTaskService?.busy(id) === true,
    removeChildTasks: (id) => childTaskService!.removeSession(id),
    workspaceCommand: async (id, text) => {
      const command = text.trim()
      if (!/^\/worktree(?:\s|$)/.test(command)) return undefined
      if (command !== '/worktree' && childTaskService?.busy(id))
        throw new Error('请等待当前子任务操作结束。')
      await sessions!.projectIdOf(id)
      if (command === '/worktree') {
        const record = worktrees.record(id)
        return record
          ? `独立工作区 ${record.state === 'active' ? '已绑定' : '待核对'} ${record.root}`
          : '当前会话使用原项目。输入 /worktree create 可创建独立工作区。'
      }
      if (command === '/worktree create' || command === '/worktree create --committed') {
        const record = await worktrees.create(id, command.endsWith('--committed'))
        return `已绑定独立工作区 ${record.root}`
      }
      if (command === '/worktree release') {
        const record = await worktrees.release(id)
        lastWorktreeReview.delete(record.id)
        return `已释放绑定，工作树保留在 ${record.root}`
      }
      if (command === '/worktree review') {
        const record = await worktrees.check(id)
        if (!record) throw new Error('请先创建并核对独立工作区。')
        const check = worktreeVerification.last(record.id)
        const review = await collectWorktreeReview({
          record,
          git: worktreeGit,
          ...lastWorktreeReview.get(record.id),
          ...(check === undefined ? {} : { check }),
        })
        const path = await writeWorktreeDraft(join(worktreeDirectory, 'reviews'), record, review)
        return `已生成交付草稿（${review.files.length} 项变更） ${path}`
      }
      const recipe = WORKTREE_RECIPES.find((item) => command === `/worktree check ${item}`)
      if (recipe !== undefined) {
        if (agent?.isBusy(id) === true || worktrees.isBusy(id))
          throw new Error('请等待会话空闲后再检查。')
        const record = await worktrees.check(id)
        if (!record) throw new Error('请先创建并核对独立工作区。')
        const result = await worktreeVerification.freeze(record, recipe)
        return formatWorktreeCheck(result)
      }
      if (command.startsWith(WORKTREE_TASK_PREFIX)) {
        const record = await worktrees.check(id)
        if (!record || !worktreeVerification.hasBaseline(record.id))
          throw new Error('请先用 /worktree check 固定验证基线。')
        return undefined
      }
      throw new Error(
        '可用操作：/worktree、/worktree create、/worktree check node-test、/worktree task <要求>、/worktree review、/worktree release。',
      )
    },
    checkWorkspace: async (id) => {
      if (childTaskService?.busy(id)) throw new Error('请等待当前子任务操作结束。')
      if (worktrees.isBusy(id)) throw new Error('工作区正在切换，请稍后重试。')
      if (worktrees.record(id)) {
        await sessions!.projectIdOf(id)
        if (!(await worktrees.check(id))) throw new Error('独立工作区待核对，请先查看 /worktree。')
      }
    },
    workspaceTurn: async (id) => {
      const record = managedRoot(id) ? worktrees.record(id) : undefined
      if (!record || agent?.isBusy(id)) return undefined
      try {
        const content = await readWorkspaceContent(record, worktreeGit)
        if (managedRoot(id) !== record.root || agent?.isBusy(id)) return undefined
        const requestId = randomUUID()
        worktreeStarts.set(requestId, { workspaceId: record.id, content })
        return {
          requestId,
          discard: () => {
            worktreeStarts.delete(requestId)
          },
        }
      } catch {
        logger?.warn('独立工作区起始摘要不可用', { sessionId: id })
        return undefined
      }
    },
    commandIsolation: () => {
      const driver = sandboxDriverStatus()
      const restricted = restrictedExecutionEnabled()
      return {
        restricted,
        endpointState: driver.state,
        available: driver.available,
        runCommandExposed: restricted && restrictedSandboxReady(),
        detail: driver.detail,
      }
    },
    windows,
    modes,
    guides,
    agent,
    perception,
    llm,
    tts,
    stt: sttService,
    imagegen: imageGenService,
    skills: skillsService,
    // 插件系统（docs/14）：plugins:* 的 IPC 切片；未装配时各通道如实回 E_INVALID_STATE
    plugins: pluginManager,
    // 插件工具面注册快照（docs/14 §3.1.1）：`plugins:list` 据此标注已注册 / 未注册与全局用量
    pluginToolFace: () => pluginToolFaceSnapshot,
    widgets: widgetManager,
    dialogs: dialogManager,
    pluginMarketplace,
    sessions,
    sessionTitles,
    // 子代理起草（v0.8.1）：设置页「新建子代理」→ Aurora 起草（只回草稿，不写配置）
    subagentDraft,
    // 计划模式（docs/06 §29）：chat:plan* 与 plans:* 的唯一服务实例
    ...(planService === undefined ? {} : { plan: planService }),
    readDisplayImage: async ({ sessionId, imageId }) => {
      const image = await sessions!.displayImageOf(sessionId, imageId)
      if (image === undefined) throw new Error('图片不存在或已被会话清理')
      return imageDisplayPort!.readImage({ path: image.path, sessionId })
    },
    classification,
    proactive: adaptProactive(proactiveScheduler),
    // Agent 向用户提问（docs/06 §21）：`ask:answer` 回执 + `askUser:request` 推送。
    // 与内核端口是**同一个实例**（见 askUserService 的声明处注释）。
    ...(askUserService === undefined ? {} : { askUser: askUserService }),
    // 流光提醒（docs/07 §2.2.3）：渲染层只有 `banner:dismiss` 一条回执，推送由服务的
    // `present` 直接驱动窗口，不经过 IPC 层（少一层"推给谁"的判定）。
    ...(bannerService === undefined ? {} : { banner: bannerService }),
    hotkey: hotkeys,
    // 写前快照（docs/06 §11.8）：ipc 的 snapshots:* 三条通道用它；配置变了由 ensureSnapshotPort 换实例
    jobs: jobStore,
    effects: effectLogStore,
    reconcileJob: kernel.resolveReconcile.bind(kernel),
    // 删除会话时级联清理任务清单（docs/06 §18）：与 todo 工具共用同一个端口实例。
    ...(todoPort === undefined ? {} : { todoCleanup: todoPort }),
    // 阶段 06 持久后台进程（T06.6）：IPC 按会话读取脱敏摘要 / 用户点停止 / 删除会话级联清理。
    processes: {
      list: (sessionId) => [
        ...(persistentProcessService?.listForSession(sessionId) ?? []),
        ...captureProcessFixtures(sessionId),
      ],
      stop: async (sessionId, handle) =>
        (await persistentProcessService?.stopForSession(sessionId, handle)) === true,
      stopSession: async (sessionId) =>
        await persistentProcessService?.stopSession(sessionId, 'session-cleanup'),
    },
    // 快照**回滚**路径的项目根边界（P2-07，docs/06 §11.8）：与 file-port / run_command
    // 同一个取值器（别再抄第二份），按快照所属会话现解析
    snapshotGuard: {
      workspaceRoot: (sessionId) => sessionProjects.boundaryRoot(sessionId),
      logger: logger.child('snapshots'),
    },
    // `/init` 内置命令的生成目标目录（docs/06 §6）：同一条 boundaryRoot 回落链，
    // 与快照 guard、file-port 边界同源（别再抄第二份解析）
    workspaceRootOf: (sessionId) => sessionProjects.boundaryRoot(sessionId),
    // 文件面板的 Office / PDF 正文（docs/07 §2.3）：预览专用池，不与分类 / 自感知排队
    previewDocumentBodyOf: (path, ext, sizeBytes, mtimeMs) =>
      previewExtractor!.documentBodyOf(path, ext, sizeBytes, mtimeMs),
    previewLayoutAvailable: officeCliAvailable,
    ...(fileLayout === undefined ? {} : { previewLayout: fileLayout }),
    snapshots: {
      capture: (input) => ensureSnapshotPort().capture(input),
      list: (query) => ensureSnapshotPort().list(query),
      readContent: (ref) => ensureSnapshotPort().readContent(ref),
      prune: (sessionId) => ensureSnapshotPort().prune(sessionId),
      flush: () => ensureSnapshotPort().flush(),
    },
    classisland: {
      enabled: () => isClassIslandActive(),
      status: () => classIslandStatus(),
      test: () => testClassIsland(),
      // 提醒通道（v3，docs/05 §3.4）：`classisland:notify` 与 `classisland_remind` 工具共用
      notify: (request) => classIslandNotifierFor().notify(request),
    },
    // 自动化（docs/13 §9）：引擎的 IPC 切片（list / save / delete / history / run / catalog + 两路推送）
    automation: {
      list: async () => ({
        user: (await automationEngine?.listDefinitions()) ?? [],
        builtin: automationEngine?.listBuiltin() ?? [],
      }),
      save: (input) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.saveDefinition(input),
      delete: (id) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.deleteDefinition(id),
      history: (query) => automationEngine?.history(query) ?? Promise.resolve([]),
      run: (id) =>
        automationEngine === undefined
          ? Promise.resolve({ ok: false as const, error: '自动化引擎尚未装配' })
          : automationEngine.runNow(id),
      catalog: () => automationEngine?.catalog() ?? { conditions: [], actions: [] },
      onDefinitionsChanged: (listener) => {
        automationDefinitionListeners.add(listener)
        return () => {
          automationDefinitionListeners.delete(listener)
        }
      },
      onHistoryChanged: (listener) => {
        automationHistoryListeners.add(listener)
        return () => {
          automationHistoryListeners.delete(listener)
        }
      },
    },
    personal,
    quietHint: quietHints,
    awareness: fileAwareness!,
    mcpStatus: () => mcp?.statuses() ?? [],
    onMcpStatusChanged: (listener) => {
      mcpStatusListeners.add(listener)
      return () => {
        mcpStatusListeners.delete(listener)
      }
    },
    updater,
    setUpdateAutoCheck: async (enabled) => {
      const preferences = updatePreferences
      if (preferences === undefined) throw new Error('更新偏好尚未初始化')
      const saved = await preferences.setAutoCheck(enabled)
      // 写盘成功后才切换内存状态；广播由 UpdateService 负责
      return updater!.setAutoCheckEnabled(saved.autoCheck)
    },
    updateNoticeAck: async (request) => {
      const state = updater?.getState()
      // 版本以状态机为准：渲染层传来的版本只做等值比较（07 §2.2.4）
      if (
        state === undefined ||
        state.availableVersion === undefined ||
        state.availableVersion !== request.version
      ) {
        return false
      }
      await updateNoticeStore?.acknowledge(request.version, request.ignore === true)
      windows?.hideUpdateNotice()
      logger?.info('更新说明窗口已回执', {
        version: request.version,
        ignore: request.ignore === true,
      })
      return true
    },
    center: {
      status: () => centerStatus(),
      login: (request) => centerLogin(request),
      // 设备授权登录（docs/12 §4.3）：触发后立即回执，最终结果走 deviceLoginResult 推送
      deviceLogin: (request) => startCenterDeviceLogin(request),
      onDeviceLoginResult: (listener) => {
        deviceLoginListeners.add(listener)
        return () => {
          deviceLoginListeners.delete(listener)
        }
      },
      deviceLoginCancel: () => {
        deviceLoginController?.cancel()
        return Promise.resolve(ok(true))
      },
      modelServices: () => centerModelServices?.current() ?? null,
      refreshModelServices: () => centerModelServices?.refresh() ?? Promise.resolve(null),
      onModelServicesChanged: (listener) => {
        centerModelServicesListeners.add(listener)
        return () => {
          centerModelServicesListeners.delete(listener)
        }
      },
      onRuntimeNotice: (listener) => {
        centerRuntimeNoticeListeners.add(listener)
        return () => {
          centerRuntimeNoticeListeners.delete(listener)
        }
      },
    },
    logger: logger.child('ipc'),
    paths,
    isDev,
    smokeMode,
    visionEnabled: () => visionEnabled(centerSettings.get()),
    smokeDiagnostics: () => ({
      enabled: true,
      preClassFired: smokeMode ? [...preClassFired] : undefined,
      automationRuns: smokeMode ? [...automationRunLog] : undefined,
      widgetWindows: smokeMode ? widgetManager?.diagnostics() : undefined,
      // 原生 Acrylic 判据（Win11 22H2+）与已挂材质窗口：Win10 上 windows 必须为空
      nativeGlass: smokeMode
        ? {
            supported: windows?.supportsNativeGlass() ?? false,
            windows: windows?.nativeGlassWindowNames() ?? [],
          }
        : undefined,
      // 流光提醒：服务队列 + 两个原生窗口的真实可见性（自测断言「show 后可见 / dismiss 后不可见」）
      banner: smokeMode ? bannerDiagnostics() : undefined,
      // 智慧提醒：抑制状态 / 队列长度 / 是否已结算（自测断言「抑制入队 → 结算出摘要」）
      smartReminder: smokeMode ? smartReminderService?.diagnostics() : undefined,
      // 轮终改动汇总 / 任务完成提醒（2026-11-07，docs/06 §4.2）：自测断言真实写文件后的回执
      turnChanges: smokeMode ? [...smokeTurnChanges] : undefined,
      taskNotices: smokeMode ? [...smokeTaskNotices] : undefined,
    }),
    // 仅自测：`app:smokeBanner` 的触发器（窗口可见性由上面的 diagnostics 读回）
    smokeBanner: (action) => smokeBannerAction(action),
    /** 点击带 sessionId 的提醒卡片（`banner:activate`）：打开主界面并切会话 */
    noticeActivate: (sessionId) => activateSessionFromNotice(sessionId),
    /**
     * 卡片内容高度上报（`banner:measure`）。
     *
     * 有正在显示的那一条时**只认它的 id** —— 迟到的上报（上一条量完时新的已经顶上来了）
     * 会被丢掉，否则新卡片会按旧高度被裁切。
     * 没有正在显示的（截图预览 / `?preview=1`）时只做高度钳制：那时页面上只有预览卡片，
     * 不存在"把别的卡片量歪"的风险。
     */
    bannerCardResize: (request) => {
      const id = request.id ?? ''
      const current = bannerService?.currentId() ?? ''
      if (id !== '' && current !== '' && id !== current) return false
      // 分页数先于窗口 resize 落到服务：两者都只认当前 id，迟到上报自动丢弃
      if (id !== '' && request.pages !== undefined) {
        bannerService?.reportPages(id, request.pages)
      }
      return windows?.resizeBannerCard(request.height) ?? false
    },
    /**
     * 默认提醒方式的「试一下」（v37，docs/07 §4）：走**同一条** `NotificationService.notify`，
     * 因此验证的是真实路由（系统通知 / 流光 / 两者 / 不打扰），不是另开一条演示通道。
     */
    notificationTest: () => {
      const channel = settings!.get().notifications.channel
      const delivered =
        notifications?.notify({
          title: '这是一条测试提醒',
          body: '当前默认提醒方式已生效。',
          // 每次换 key：试一下不该被 3s 去重挡成"没反应"
          dedupeKey: `settings:test:${Date.now()}`,
        }) ?? false
      // 免打扰期里 delivered=false 属预期（已入队待汇总）：标记出来，设置页别误报「系统关闭了通知」
      const suppressed =
        !delivered && (smartReminderService?.diagnostics().active ?? false) && channel !== 'off'
      return suppressed ? { channel, delivered, suppressed } : { channel, delivered }
    },
    onQuit: () => app.quit(),
    // 附件提取（docs/07 §2.3）：与 Center 远程附件共用 `extractAttachmentDigest`
    //（复用分类管线的提取器，走 utilityProcess 池以免一个几十 MB 的 PDF 卡住主进程）。
    attachmentExtract: extractAttachmentDigest,
    onSettingsChanged: (next) => {
      // 高级页的三项「真生效」路径（docs/08 §6）：
      // 日志级别热改、代理即时重应用、提示条透明度重新取值。
      logger?.setLevel(next.advanced.logLevel)
      void applyAdvancedNetwork(next.advanced.proxy)
      windows?.applyEdgeBarOpacity(next.general.edgeBar.opacity)
      // 外观三件套（v32，docs/07 §5.1）：档位落到 `nativeTheme.themeSource`、
      // 毛玻璃开关即时摘 / 挂原生材质（幂等，值没变时内部直接返回）。
      // 渲染层那半走 `settings:changed` 广播 → settings store 的 watch，不需要在这里推。
      syncThemeSource()
      windows?.applyGlass(next.appearance.glass)
      // 快捷键改绑（幂等：值没变时内部直接返回，不会闪断）
      hotkeys?.apply(next.general.hotkey)
      if (!next.general.edgeBar.enabled) windows?.hide('edge-bar')
      // Skill 用户目录可能被改（`skills.userDir`），按新配置重解析并重扫
      void skillsService?.reconfigure(next)
      // 插件总开关 / 开发目录：停用全部或重载开发目录；贡献同步由 manager 的 onChanged 触发
      void pluginManager?.onSettingsChanged()
      // 宿主事件（docs/14 §3.5）：载荷暂为空对象，插件应重新读自己关心的配置
      void pluginManager?.deliverEvent('settings.changed', {})
      syncLaunchAtLogin(next.general.launchAtLogin)
      // 电脑操控工具（docs/06 §11）+ `set_setting`（docs/06 §12）：开关 / 超时 / 上限改完立即生效
      // ——重建工具实例，工具表变化会进下一次请求的系统提示词，无需重启。
      syncToolRegistries()
      // Computer Use（v39）：关闭总开关 / 切只读档立即结束会话；视觉设置热更新
      computerUseService?.reconfigure(next)
      tray?.refresh()
      // 感知文件夹 / 科目 / 阈值变更后，让分类管线按新配置重新武装
      syncClassification()
      void fileAwareness?.reconfigure()
      gameMode?.reconfigure()
    },
  }
  // 右栏「终端」（docs/07 §2.3）：PTY 常驻 shell 服务；cwd 走会话工作目录回落链。
  // 刻意在 registerIpc **之前**创建：handlers 在调用时才读 deps.terminal，
  // 但先建好能让「注册即注入」的顺序看得见，不留一个可被踩中的中间态。
  terminalService = new TerminalService({
    logger: logger.child('terminal'),
    rootOf: (sessionId) => sessionProjects.boundaryRoot(sessionId),
    shellOf: () => settings!.get().general.terminal.shell,
  })
  deps.terminal = terminalService
  if (centerTransferStore !== undefined) deps.transfers = centerTransferStore
  // 局域网入站放行（docs/12 §7）：三个通道都走主进程，主进程负责弹 UAC
  if (lanNetworkAccess !== undefined) {
    const access = lanNetworkAccess
    deps.centerNetworkAccess = {
      status: () => access.status(),
      ensure: () => access.ensure({ userInitiated: true }),
      revoke: () => access.revoke(),
    }
  }
  // 内置浏览器的两条回执通道（browser:agentReport / agentStop）：管理器在 7.1.2b 已建好
  if (browserAgent !== undefined) deps.browserAgent = browserAgent
  // Computer Use（v39）：start/stop 只由 `/computer` 斜杠命令 / 状态条经 IPC 调用
  if (
    computerUseService !== undefined &&
    computerUsePort !== undefined &&
    computerUseBackends !== undefined
  ) {
    const service = computerUseService
    const port = computerUsePort
    const backends = computerUseBackends
    deps.computerUse = {
      status: () => service.status(),
      start: (request) => service.start(request.sessionId),
      stop: (request) => service.stop(request?.reason ?? 'user'),
      apps: () => port.apps(),
      diagnose: async () => {
        try {
          const kind = settings!.get().computerUse.backend
          const backend = backends.select(kind)
          const health = await backend.diagnose()
          const details = health.details ?? {}
          const powershellVersion =
            typeof details['powershell'] === 'string'
              ? details['powershell']
              : (health.version ?? '')
          const errorText = details['error'] ?? details['probeError']
          // 诊断触发的 Cua 握手 session 若不在 Aurora 授权会话内，立即回收原生 runtime。
          if (service.activeSessionId === undefined && kind === 'cua') backends.finishSession()
          return {
            platformSupported: process.platform === 'win32',
            helperReady: health.ready,
            powershellVersion,
            uiaAvailable: health.uia === true,
            displayCount: screen.getAllDisplays().length,
            protectedApps: [],
            ...(health.ready
              ? {}
              : { error: typeof errorText === 'string' ? errorText : '后端未就绪' }),
          }
        } catch (error) {
          return {
            platformSupported: process.platform === 'win32',
            helperReady: false,
            uiaAvailable: false,
            displayCount: screen.getAllDisplays().length,
            protectedApps: [],
            error: error instanceof Error ? error.message : String(error),
          }
        }
      },
    }
  }
  desktopDeps = deps
  disposeIpc = registerIpc(deps)
  // 启动恢复核对（docs/06 §4.1.1，阶段 03 T03.4）：把上次进程遗留的 running 任务对账后
  // 转为可见暂停（待核对），不自动续跑；失败只留痕，不阻断启动。
  await kernel
    .reconcileInterrupted()
    .then((summary) => {
      if (summary.scanned > 0) {
        logger?.info('启动恢复核对完成', summary)
      }
    })
    .catch((error: unknown) => {
      logger?.warn('启动恢复核对失败，保留原状态', { error: String(error) })
    })
  // IPC handler 已注册：现在才允许创建桌面小组件窗口（docs/14 §2.1，2026-10-24）。
  widgetManager?.markReady()
  dialogManager?.markReady()

  // 8. 托盘
  tray = createTray(deps, resolveTrayIcon())
  modes.onChange(() => {
    tray?.refresh()
    // 切到 / 离开 ClassRoom 都要调整文件监听
    syncClassification()
    // 模式切出 classroom 可能让「上课期间免打扰」当场失效：立即评估结算，不等下一拍
    void smartReminderService?.evaluate()
  })
  settings.onChange(() => tray?.refresh())
  // 智慧提醒：设置一变就评估（清空时段 / 关总开关的结算不必等下一个 30s 节拍）
  settings.onChange(() => void smartReminderService?.evaluate())

  // 8.1 分类管线：按当前模式与感知文件夹启动监听并武装队列（docs/05 §3.1）
  syncClassification()

  // 8.2 开机自启：必须在 ready 之后调用（docs/04 §P1）
  syncLaunchAtLogin(settings.get().general.launchAtLogin)

  // 8.2.1 提示条透明度与独立勿扰时段（docs/07 §2.2、docs/08 §1）：
  //       透明度立即应用；勿扰由 EdgeBarScheduler 每 30s 判定，与 advanced.quietHours 相互独立。
  windows.applyEdgeBarOpacity(settings.get().general.edgeBar.opacity)
  // 外观档位（v32）：建窗时 `WindowManager` 已按 `appearance.*` 取过值，这里补一次
  // 主题同步 —— `bootstrap()` 早期把 themeSource 定在 `system`，配置读完要落到用户档位。
  // 毛玻璃那半不需要：窗口还没创建时建窗路径就会读到正确值（`applyGlass` 只管已存在的窗口）。
  syncThemeSource()
  edgeBarScheduler = new EdgeBarScheduler({
    // 首次引导期间不显示提示条：那时用户还没配好模型，竖条只会挡视线
    enabled: () => settings!.get().general.edgeBar.enabled && settings!.needsOnboarding() === false,
    quietHours: () => settings!.get().general.edgeBar.quietHours,
    show: () => windows?.show('edge-bar'),
    hide: () => windows?.hide('edge-bar'),
    logger: logger.child('edge-bar'),
  })
  edgeBarScheduler.start()
  fileAwareness.onChanged(syncAwarenessGlow)
  windows.onStateChanged(syncAwarenessGlow)
  settings.onChange(syncAwarenessGlow)
  syncAwarenessGlow()
  // 局域网入站放行（docs/12 §7）：直传走的是随机端口，Windows 默认拦入站，
  // 只能按程序放行。缺规则时启动自动申请一次（会弹 UAC）；
  // 用户拒绝后**本次运行**不再反复弹（规则本身记住成功状态）。
  lastFileTransferAllowed = settings.get().center.enabled && settings.get().center.allowFileTransfer
  settings.onChange((next) => {
    const allowed = next.center.enabled && next.center.allowFileTransfer
    if (allowed && !lastFileTransferAllowed) {
      void lanNetworkAccess?.ensure()
    }
    lastFileTransferAllowed = allowed
  })
  if (lastFileTransferAllowed) {
    void lanNetworkAccess?.ensure()
  }

  // 8.2.2 游戏模式联动（docs/06 §8.3）：进入游戏时隐藏提示条并挂起文件自感知，
  //       退出后恢复。检测放在单条常驻 PowerShell 子进程里，避免周期性新建进程。
  let locked = false
  let sleeping = false
  let gaming = false
  const syncActivity = () => personal.sync(locked || sleeping || gaming)
  powerMonitor.on('lock-screen', () => {
    locked = true
    syncActivity()
  })
  powerMonitor.on('unlock-screen', () => {
    locked = false
    syncActivity()
  })
  powerMonitor.on('suspend', () => {
    sleeping = true
    syncActivity()
  })
  powerMonitor.on('resume', () => {
    sleeping = false
    syncActivity()
  })
  syncActivity()
  let gameModeEdgeBarWasVisible = false
  gameMode = new GameModeController({
    enabled: () => settings!.get().general.gameMode.enabled,
    watcher: new WindowsGameModeWatcher({
      logger: logger.child('game-mode'),
      helperDir: join(app.getPath('userData'), 'native'),
    }),
    logger: logger.child('game-mode'),
    enter: async () => {
      gameModeEdgeBarWasVisible = windows?.isVisible('edge-bar') === true
      if (gameModeEdgeBarWasVisible) windows?.hide('edge-bar')
      gaming = true
      syncActivity()
      await fileAwareness?.suspend()
      logger?.info('检测到游戏，已进入游戏模式', {
        edgeBarWasVisible: gameModeEdgeBarWasVisible,
      })
    },
    exit: async () => {
      gaming = false
      syncActivity()
      await fileAwareness?.resume()
      const current = settings!.get()
      const canRestoreEdgeBar =
        gameModeEdgeBarWasVisible &&
        current.general.edgeBar.enabled &&
        settings!.needsOnboarding() === false &&
        !isQuietHour(new Date(), current.general.edgeBar.quietHours)
      if (canRestoreEdgeBar) windows?.show('edge-bar')
      logger?.info('游戏模式已退出，已恢复后台服务', {
        edgeBarRestored: canRestoreEdgeBar,
      })
      gameModeEdgeBarWasVisible = false
    },
  })
  gameMode.start()

  // 8.3 自动更新：先加载用户偏好，再决定是否安排启动后的静默检查
  updater.setAutoCheckEnabled((await updatePreferences.load()).autoCheck)
  updater.scheduleAutoCheck()

  // 9. 首次引导 / 正常启动
  if (report.needsOnboarding) {
    logger.info('未配置 AI 模型，进入首次引导')
    windows.show('onboarding')
  } else {
    // 常驻入口收敛为提示条 + 托盘：提示条按配置显示，交互窗由用户按需呼出
    if (settings.get().general.edgeBar.enabled) windows.show('edge-bar')
    modes.requestGuideIfNeeded(settings.get().modes.current, 'startup')
  }

  // 引导刚结束（或本就在正常态）时立刻重算一次提示条可见性：
  // 上面的 `needsOnboarding()` 守卫会让首次启动的 tick 判定为不可见
  edgeBarScheduler?.tick()
  syncAwarenessGlow()

  logger.info('Aurora 就绪')

  // 10. 视觉核对（AURORA_CAPTURE=<目录>，仅开发态）：截完四个窗口 + 设置页各页后退出。
  //     与 AURORA_SMOKE 互斥：两者都会在结束时退出进程，同开只会互相抢窗口。
  const captureDir = process.env['AURORA_CAPTURE']
  if (isDev && captureDir !== undefined && captureDir.trim() !== '') {
    void runCapture(captureDir.trim())
  } else if (isDev && process.env[SMOKE_FLAG] === '1') {
    // 11. 开发自测（AURORA_SMOKE=1）：在真实渲染进程里跑一遍关键链路后退出
    void runSmokeTest(userData, agentProvider)
  }
}

/** 登记表快照 → 插件侧进度快照（字段名与渲染层账本同形）。 */
function toPluginTransferProgress(snapshot: TransferActivitySnapshot): PluginTransferProgress {
  return {
    id: snapshot.id,
    direction: snapshot.direction,
    transport: snapshot.transport,
    name: snapshot.name,
    totalBytes: snapshot.totalBytes,
    receivedBytes: snapshot.receivedBytes,
    bytesPerSecond: snapshot.bytesPerSecond,
    startedAt: snapshot.startedAt,
    state: snapshot.state,
    ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
  }
}

/** 登记表快照 → 插件事件载荷（终态多带完成时间与落盘位置）。 */
function toPluginTransferEvent(snapshot: TransferActivitySnapshot): PluginTransferProgress {
  const base = toPluginTransferProgress(snapshot)
  if (snapshot.state === 'active') return base
  const completed: PluginTransferCompleted = {
    ...base,
    completedAt: snapshot.completedAt ?? new Date().toISOString(),
    ...(snapshot.path === undefined ? {} : { path: snapshot.path }),
    ...(snapshot.fileId === undefined ? {} : { fileId: snapshot.fileId }),
  }
  return completed
}

function formatTransferSize(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function formatTransferSpeed(bytesPerSecond: number): string {
  return `${formatTransferSize(bytesPerSecond)}/s`
}

/**
 * 视觉核对（`AURORA_CAPTURE=<目录> pnpm dev`，docs/07 §5）：
 * 把四个窗口 + 提示条两态 + 设置页各页截成 PNG 后退出，供前端视觉验收用。
 *
 * 只用 `webContents.capturePage()`，不依赖屏幕是否可见 / 是否被别的窗口遮挡，
 * 因此可以在自动化流程里跑，也不会把用户的桌面状态当成断言依据。
 */
/** 截图模式下的本地桩 LLM（只有 `chat-stream.png` 场景会用；进程退出即结束） */
let captureStub: StubLlmServer | undefined

async function runCapture(dir: string): Promise<void> {
  if (windows === undefined) {
    logger?.error('截图失败：窗口管理器尚未就绪')
    app.exit(1)
    return
  }
  const manager = windows
  // TTS 场景的现场准备必须在跑计划**之前**做完：`SessionStore` 首次读会话即缓存，
  // 而交互窗 onMounted 就会读一次，计划开始后再写文件已经晚了（见 defaultCapturePlan 注释）。
  // `app.getPath('userData')` 在隔离模式下就是那个临时目录（见文件头注释）。
  await seedChatTtsHistory(app.getPath('userData'))
  /**
   * 写前快照夹具（v14）：`FileSnapshotPort` 是**首读即缓存**（`ensureLoaded`），
   * 设置页 Agent 页的「文件备份」列表在挂载时就会读一次。晚于首读再写 `backups/` 的
   * 索引，运行中的端口不会重读 —— `settings-snapshot-list.png` 会拍到空态并假 FAIL
   * （2026-10-31 全量设置页截图复现：单跑该场景通过、混在全量里偶发 rows:0）。
   * 与 `seedChatTtsHistory` 同一条口径：必须在任何窗口首读之前把现场种好。
   */
  await seedSnapshotFixture(app.getPath('userData'))
  /**
   * 自感知工作台截图现场：状态、最近理解、队列和记忆数都要有真实内容。
   * state.json 必须在 FileAwarenessService 首次读取前落地；配置更新后再 init()
   * 让运行中的服务重新读取夹具，而不是只让设置页看到开关。
   */
  const captureUserData = app.getPath('userData')
  await seedMemoryFixture(captureUserData)
  await fileAwareness?.init()
  if (settings !== undefined) {
    const current = settings.get()
    settings.update({
      fileAwareness: {
        ...current.fileAwareness,
        enabled: true,
        contentConsentAccepted: true,
        watchedDirs: [join(captureUserData, 'memory-fixture')],
        knowledgeDir: join(captureUserData, 'memory-fixture'),
        includeRecent: true,
        suggestionsEnabled: true,
      },
    })
    await settings.flush()
  }
  // ClassIsland 课堂状态卡的夹具（同上：必须在窗口首次读之前落盘）
  await seedClassIslandFixture(app.getPath('userData'))
  // 「任务」面板的 paused job 夹具（v15，docs/06 §4.1）：**同样必须在窗口首次读之前**——
  // 右栏活动任务挂载时会调 `chat:jobs`，而 `FileJobStore` 首读即缓存（读到空表后再写文件它看不见，
  // 表现为"面板一直显示暂无任务"）。种在这里而不是场景 prepare 里，就是为了抢在那个首读之前。
  await seedJobFixture(app.getPath('userData'))
  if (jobStore && process.env['AURORA_CAPTURE_ONLY']?.includes('chat-task-verification')) {
    const job = createJob({
      sessionId: 'main',
      origin: 'chat',
      text: '整理课程资料',
      maxRounds: 10,
    })
    await jobStore.create({
      ...job,
      status: 'paused',
      pendingReason: 'verification',
      error: '待核验：资料索引',
    })
  }
  if (
    jobStore &&
    effectLogStore &&
    process.env['AURORA_CAPTURE_ONLY']?.includes('chat-task-reconcile')
  ) {
    const job = createJob({
      sessionId: 'main',
      origin: 'chat',
      text: '核对中断的文件整理任务',
      maxRounds: 10,
    })
    await jobStore.create({ ...job, status: 'paused', pendingReason: 'needs-reconcile' })
    const writer = effectLogStore.openWriter({ sessionId: 'main', jobId: job.id })
    try {
      for (const [round, tool] of ['write_file', 'notify_user'].entries()) {
        const ref = {
          sessionId: 'main',
          jobId: job.id,
          instructionVersion: 'instr-1',
          round,
          callId: 'check-' + round,
          attempt: 1,
          at: new Date().toISOString(),
        }
        await writer.append({ ...ref, type: 'intent', semantics: 'opaque', tool })
        await writer.append({ ...ref, type: 'start' })
      }
    } finally {
      writer.close()
    }
  }
  // 自动化夹具（docs/13 §11）：1 份 Normal 定义 + 2 条历史 + 1 个 `auto-` 会话。
  // ⚠️ 与其它夹具不同，这里种完之后必须 **reload 一次**：引擎在 `bootstrap()` 里就已启动、
  // 首读即缓存空表（`AutomationStore.ensureLoaded` 的 in-flight 语义），
  // 不重读的话「夹具写了、界面照样是空的」（本场景首跑实测就是 0 条）。
  await seedAutomationFixture(app.getPath('userData'))
  await automationEngine?.reload()
  // 文件传输页（docs/12 §5）：账本同样惰性首读，必须在第一次 center:transfers 之前落盘。
  await seedTransferFixture(app.getPath('userData'))
  // 插件截图现场（P3，docs/14）：安装仓库里的示例插件。打包产物里没有 examples → 跳过，
  // 插件场景会如实报 FAIL（不是静默通过）。
  const capturePluginDir = join(__dirname, '../../../../examples/plugins/hello-aurora')
  if (pluginManager !== undefined && existsSync(capturePluginDir)) {
    try {
      await pluginManager.install({ kind: 'file', path: capturePluginDir })
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline && pluginManager.get('com.example.hello')?.status !== 'ready') {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    } catch (error) {
      logger?.warn('截图：示例插件安装失败', { error: String(error) })
    }
  }
  // `ask_user` 提问卡片场景（docs/06 §21）需要**主进程发起一次真实提问**：
  // capture.ts 拿不到这里的服务实例（循环依赖），所以由这边反向注册一个 spawner。
  // 注册的是同一个 `askUserService`（内核端口与 ipc 依赖的那个实例），
  // 因此探针点「回答」走的正是生产那条回执链。
  registerAskUserSpawner(async () => {
    const service = askUserService
    if (service === undefined) return { answers: [], skipped: true }
    return service.ask(ASK_USER_CAPTURE_QUESTION, { sessionId: 'main' })
  })
  // 输入框 → 真实（离线桩）模型往返场景：**排在计划最后**，因为它在 prepare 里把
  // `llm.active` 换成桩服务（前面的场景读到的是「未配置模型」的出厂态，不受影响）。
  // 为什么值得单列一个场景：`AURORA_SMOKE` 的断言跑在引导窗里、读不到对话窗 DOM，
  // 而两个模式互斥 —— 「事件层对了但界面没画出来」只有这里能抓到（见 capture.ts 的探针注释）。
  //
  // 桩配置抽成一处：下面三条场景（往返 / 爆发 / 轨迹折叠）**同走这条离线桩链路**，
  // 三条各自的 prepare 只该表达"用桩"，配置细节（provider 形状、凭据、reload 时机）只写一份。
  const useCaptureStub = async (): Promise<void> => {
    captureStub ??= await startStubLlmServer(logger?.child('capture-llm'))
    // `llm.providers` 是 record：给新 id 是「新增」，既有的 capture provider 不受影响
    await settings?.update({
      llm: {
        active: 'capture-stub',
        providers: {
          'capture-stub': {
            type: 'openai-compat',
            baseUrl: captureStub.baseUrl,
            apiKeyEnc: '',
            model: STUB_MODEL,
            modelList: [STUB_MODEL],
            // 生成参数按**模型 id** 键（v23/v52）；四个字段都写全，别留下半截条目。
            modelParams: {
              [STUB_MODEL]: {
                reasoningEffort: 'auto',
                // 故意给一个窗口值：本链路顺带钉住「占用比例」那一半（分母来自配置）
                contextWindow: 128_000,
                // 自测链路上关闭图片输入
                vision: false,
                maxOutputTokens: 0,
              },
            },
          },
        },
      },
    } as Partial<Settings>)
    settings?.setSecret('llm.providers.capture-stub.apiKey', STUB_API_KEY)
    await settings?.flush()
    // 配置改完必须 reload 让渲染层重新水合：`SettingsStore` 启动就把 config.json 读进内存，
    // 计划开始后再改文件对已运行的进程无效（AGENTS.md 的「两个缓存」那条）。
    await manager.reload('chat', {})
  }
  const chatStreamTarget: CaptureTarget = {
    name: 'chat',
    file: 'chat-stream.png',
    prepare: useCaptureStub,
    act: chatStreamAct('/system-status 我电脑现在什么状态'),
    check: chatStreamCheck(STUB_MARKER, REASONING_MARKER),
  }
  /**
   * 轨迹自动折叠（2026-10-01 用户实测的 bug）：**有工具调用、没有思考增量**的那一轮，
   * 流式结束后轨迹必须收成一行摘要。
   *
   * 为什么单列一条：桩服务的默认分流每轮都发 `reasoning_content`，而原先的收尾逻辑只收
   * 「思考增量到达时被打开过的」消息 —— 这个分支在既有场景里**一次都没被覆盖**，
   * 于是 bug 能在 34 条探针全 PASS 的情况下活下来（见 `CHAT_TRACE_FOLD_CHECK` 的注释）。
   * 提问走 `SKILL_ONLY_MARKER` 分流：第 1 轮只要一次 `use_skill`（无权限面），第 2 轮纯正文。
   */
  const chatTraceFoldTarget: CaptureTarget = {
    name: 'chat',
    file: 'chat-trace-fold.png',
    prepare: useCaptureStub,
    act: chatStreamAct(`${SKILL_ONLY_MARKER} 用一个技能查一下系统状态`),
    check: CHAT_TRACE_FOLD_CHECK,
  }
  // 1-D 爆发场景：与 chat-stream 同一条离线桩链路，但按真实推理模型的密度（150 + 150 片、
  // 5ms 一片）喷思考与正文 —— 这是「渲染跟不上输出」唯一能复现的现场，measure 见探针注释。
  // 排在 chat-stream **之后**：它沿用同一条会话（main），前面的现场对后续无害。
  const burstProbeQuestion = 'burst-probe 请把这段话一字不差地念完'
  const chatBurstTarget: CaptureTarget = {
    name: 'chat',
    file: 'chat-stream-burst.png',
    prepare: useCaptureStub,
    act: chatStreamBurstAct(burstProbeQuestion),
    check: chatStreamBurstCheck({
      textStart: BURST_TEXT_START_MARKER,
      textEnd: BURST_TEXT_END_MARKER,
      reasoningStart: BURST_REASONING_START_MARKER,
      reasoningEnd: BURST_REASONING_END_MARKER,
    }),
  }
  const chatAutoTitleTarget: CaptureTarget = {
    name: 'chat',
    file: 'chat-auto-title.png',
    prepare: useCaptureStub,
    act: chatAutoTitleAct('请帮我整理高数错题'),
    check: CHAT_AUTO_TITLE_CHECK,
  }

  /**
   * 多会话并行（2026-11-07，docs/06 §4.3）：A 发长流 → 新建 B 再发 → 切回 A。
   * 探针断言「A 的首片在切走后仍保留 / B 行是 running / 收尾后 unread 与药丸 / 两边正文不串」，
   * 收尾删除两个临时会话。token 带时间戳，避免与上一轮留下的会话内容撞串。
   */
  const parallelTokenA = `PAR_A_${Date.now().toString(36)}`
  const parallelTokenB = `PAR_B_${Date.now().toString(36)}`
  const chatParallelTarget: CaptureTarget = {
    name: 'chat',
    file: 'chat-parallel-sessions.png',
    prepare: useCaptureStub,
    act: chatParallelAct({
      marker: PARALLEL_SESSION_MARKER,
      tokenA: parallelTokenA,
      tokenB: parallelTokenB,
      startMarker: PARALLEL_START_MARKER,
    }),
    check: chatParallelCheck({
      tokenA: parallelTokenA,
      tokenB: parallelTokenB,
      startMarker: PARALLEL_START_MARKER,
      endMarker: PARALLEL_END_MARKER,
    }),
    // 截图落在 A 流式中段：给左栏状态点 / 头部药丸一帧稳定时间
    settleMs: 200,
  }

  // 计划模式（docs/06 §29）：进入现场 / 计划卡 / 右栏计划面板。
  // 三条都走离线桩（useCaptureStub）；计划卡场景按内容标记让桩服务返回 submit_plan。
  const chatPlanModeTarget: CaptureTarget = {
    name: 'chat',
    file: 'chat-plan-mode.png',
    prepare: useCaptureStub,
    act: CHAT_PLAN_MODE_ACT,
    check: CHAT_PLAN_MODE_CHECK,
  }
  const chatPlanCardTarget: CaptureTarget = {
    name: 'chat',
    file: 'chat-plan-card.png',
    prepare: useCaptureStub,
    act: chatPlanCardAct(PLAN_STUB_MARKER),
    check: chatPlanCardCheck(PLAN_STUB_TITLE),
  }
  const chatPlanPanelTarget: CaptureTarget = {
    name: 'chat',
    file: 'chat-plan-panel.png',
    prepare: useCaptureStub,
    act: chatPlanPanelAct(PLAN_STUB_MARKER, PLAN_STUB_MARKER_2, PLAN_STUB_TITLE, PLAN_STUB_TITLE_2),
    check: chatPlanPanelCheck(PLAN_STUB_TITLE, PLAN_STUB_TITLE_2),
  }

  const chatComputerUseTarget: CaptureTarget = {
    // Computer Use 授权入口（v39，2026-10-31 改为斜杠命令）：先打开总开关 + 当前模型 vision，
    // 再在输入框敲 `/computer` 唤起候选。只验证入口与候选，不真的 start（start 会占用会话）。
    name: 'chat',
    file: 'chat-computer-use.png',
    prepare: async () => {
      await useCaptureStub()
      const snapshot = settings?.get()
      if (snapshot === undefined) return
      const provider = snapshot.llm.providers[snapshot.llm.active]
      if (provider === undefined) return
      const model = provider.model
      await settings?.update({
        computerUse: { ...snapshot.computerUse, enabled: true },
        llm: {
          ...snapshot.llm,
          providers: {
            ...snapshot.llm.providers,
            [snapshot.llm.active]: {
              ...provider,
              modelParams: {
                ...(provider.modelParams ?? {}),
                [model]: {
                  ...(provider.modelParams?.[model] ?? {
                    reasoningEffort: 'auto',
                    contextWindow: 0,
                    maxOutputTokens: 0,
                  }),
                  vision: true,
                },
              },
            },
          },
        },
      })
    },
    act: '(async () => { const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); await wait(350); const el = document.querySelector("textarea.composer-input"); if (el === null) return false; const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set; setter.call(el, "/computer"); el.dispatchEvent(new Event("input", { bubbles: true })); await wait(260); return true; })()',
    check:
      "(() => { const item = document.querySelector('[data-field=\"chat.slash-computer\"]'); const toggle = document.querySelector('[data-field=\"chat.computer-use\"]'); const start = document.querySelector('[data-field=\"chat.computer-use-start\"]'); const text = item === null ? '' : item.textContent || ''; return { pass: item !== null && text.indexOf('/computer') !== -1 && toggle === null && start === null, text, item: item !== null, toggle: toggle !== null, start: start !== null }; })()",
  }

  // 场景级过滤：`AURORA_CAPTURE_ONLY=<文件名子串, ...>`；特殊值 `failed` = 只重跑上次
  // `report.json` 里没过的那几张（修完一轮只重验红的，不必全量重跑五六十张）。
  // ⚠️ `failed` 落在"上次全绿"时得到的是**空数组**，那表示"没有要重验的"，
  // 不是"没匹配上"—— 传空串会被 `filterCapturePlan` 当成全选，等于偷偷全量重跑。
  // ⚠️ 反过来，**没设** `AURORA_CAPTURE_ONLY` 必须解析成 `undefined`（= 不过滤），
  // 不能交给 `parseCaptureTokens('')` 得到 `[]` —— 空数组在 `filterCapturePlan` 里
  // 是「一个都不匹配」，于是 `AURORA_CAPTURE=<dir> pnpm dev`（文档里的标准全量用法）
  // 会静默一张都不截（实测：`开始窗口截图 {"count":0}` + 退出码 0）。
  const captureOnlyRaw = (process.env['AURORA_CAPTURE_ONLY'] ?? '').trim()
  const captureOnly =
    captureOnlyRaw === ''
      ? undefined
      : captureOnlyRaw === 'failed'
        ? await failedCaptureFiles(dir)
        : parseCaptureTokens(captureOnlyRaw)
  const quietHintNativeCheck = (interactive: boolean) => () => {
    const state = manager.getQuietHintDiagnostics()
    const target = manager.getQuietHintTargetBounds()
    const bounds = state.bounds
    const alignedTopRight =
      bounds !== undefined &&
      Math.abs(bounds.x + bounds.width - (target.x + target.width)) <= 2 &&
      Math.abs(bounds.y - target.y) <= 2 &&
      Math.abs(bounds.width - target.width) <= 2 &&
      Math.abs(bounds.height - target.height) <= 2
    return {
      pass:
        state.exists &&
        state.visible &&
        state.alwaysOnTop === true &&
        state.focusable === false &&
        state.focused === false &&
        !state.contentProtected &&
        state.mousePassthrough === !interactive &&
        alignedTopRight,
      expectedInteractive: interactive,
      alignedTopRight,
      ...state,
    }
  }
  const plan = filterCapturePlan(
    [
      // 项目卡已下线（2026-09-30）：项目现场改由 capture.ts 内部的 settingsProjectAct
      // 走 `settings:update` IPC 自建，装配层不再注入配置层钩子
      ...defaultCapturePlan(manager, app.getPath('userData')),
      chatStreamTarget,
      chatTraceFoldTarget,
      chatBurstTarget,
      chatAutoTitleTarget,
      chatParallelTarget,
      chatPlanModeTarget,
      chatPlanCardTarget,
      chatPlanPanelTarget,
      chatComputerUseTarget,
      // 记忆库独立窗口放在性能场景之后：多一个可见渲染窗口会污染 burst 的帧间隔读数。
      {
        name: 'agent-memory',
        file: 'agent-memory-window.png',
        prepare: async () => {
          const entries = [
            { id: 'one', text: '回答时先列结论，再给出可以复现的操作步骤。' },
            {
              id: 'two',
              projectId: '课程资料',
              text: '整理课件时按科目和上课日期归档，保留原始文件。',
            },
            { id: 'three', projectId: 'Aurora', text: '提交前运行类型检查和相关测试。' },
          ].map((item, i) => ({ ...item, at: new Date(Date.now() - i * 86400000).toISOString() }))
          await fs.writeFile(join(captureUserData, 'agent-memory.json'), JSON.stringify(entries))
          await manager.reload('agent-memory', {})
        },
        act: "(async()=>{const before=await window.aurora.settings.get();window.__memoryLiquid=before.value.appearance.liquidGlass;await window.aurora.settings.update({appearance:{liquidGlass:true}});document.querySelector('header .aurora-button')?.click();await new Promise(resolve=>setTimeout(resolve,300))})()",
        check:
          "(async()=>{const list=document.querySelectorAll('.memory-entry');const row=list[0]?.getBoundingClientRect();const scopes=document.querySelectorAll('.item');scopes[1]?.click();await new Promise(resolve=>setTimeout(resolve,100));document.querySelector('.memory-entry button')?.click();await new Promise(resolve=>setTimeout(resolve,100));const edit=document.querySelector('textarea')?.getBoundingClientRect();await window.aurora.settings.update({appearance:{liquidGlass:window.__memoryLiquid}});return {pass:list.length===3&&!!row&&row.width>240&&scopes.length===3&&document.querySelectorAll('.memory-entry').length===1&&!!edit&&edit.height>40,rows:list.length,scopes:scopes.length}})()",
        nativeCheck: nativeGlassCheck(manager, 'agent-memory'),
      },
      {
        name: 'activity-review',
        file: 'activity-review.png',
        prepare: async () => {
          const id = 'awareness-capture-review'
          if (!(await sessions!.get(id)).length) {
            await sessions!.append(id, {
              role: 'user',
              content: '请分析项目周报.docx，提取本周进度和下一步。',
            })
            await sessions!.append(id, {
              role: 'assistant',
              content: '本周已完成需求评审。下周需要核对交付时间，并补充测试计划。',
            })
          }
          await manager.reload('activity-review', {})
        },
        act: '(async()=>{const before=await window.aurora.settings.get();window.__reviewLiquid=before.value.appearance.liquidGlass;await window.aurora.settings.update({appearance:{liquidGlass:true}});await new Promise(resolve=>setTimeout(resolve,300))})()',
        check:
          "(async()=>{const row=document.querySelector('.item')?.getBoundingClientRect();const reply=document.querySelector('.reply')?.getBoundingClientRect();const lens=document.querySelector('nav .lens.ready')?.getBoundingClientRect();const allowed=matchMedia('(prefers-reduced-transparency: no-preference) and (prefers-contrast: no-preference) and (forced-colors: none)').matches;await window.aurora.settings.update({appearance:{liquidGlass:window.__reviewLiquid}});return {pass:!!row&&row.width>120&&!!reply&&reply.height>40&&reply.bottom<innerHeight&&(!allowed||!!lens&&lens.width>120),lens:lens?.width}})()",
        nativeCheck: nativeGlassCheck(manager, 'activity-review'),
      },
      {
        name: 'memory',
        file: 'memory-window.png',
        prepare: async () => {
          await seedMemoryFixture(app.getPath('userData'))
          await fileAwareness?.init()
          await manager.reload('memory', {})
        },
        check: MEMORY_WINDOW_CHECK,
        nativeCheck: nativeGlassCheck(manager, 'memory'),
      },
      {
        name: 'memory',
        file: 'memory-expire-now.png',
        act: MEMORY_EXPIRE_ACT,
        check: MEMORY_EXPIRE_CHECK,
      },
      {
        name: 'awareness-glow',
        file: 'awareness-glow.png',
        query: {
          preview: '1',
          holdMs: process.env['AURORA_GLOW_PREVIEW_MS'] ?? '1100',
        },
        act: AWARENESS_GLOW_SETTLE_ACT,
        check: AWARENESS_GLOW_CAPTURE_CHECK,
        nativeCheck: () => {
          const state = manager.getAwarenessGlowDiagnostics()
          // v33：四边流光的宿主前提是「窗口覆盖整块显示器」——渲染层读不到原生窗口矩形，
          // 所以这一条必须由主进程断言（只量矩形：72px 顶部条的旧几何会在这里立刻变红）。
          // 期望值取 `manager` 的同一个取屏口径（提示条可配置为跟随光标所在显示器）。
          // 容差 1px：Electron 给窗口矩形与显示器 bounds 之间留的这一像素差是既存行为，
          // 不是"没贴住"（贴边判定看的是窗口 ≥ 显示器，而不是逐像素相等）。
          const target = manager.getAwarenessGlowTargetBounds()
          const bounds = state.bounds
          const coversDisplay =
            bounds !== undefined &&
            bounds.x <= target.x &&
            bounds.y <= target.y &&
            bounds.x + bounds.width >= target.x + target.width &&
            bounds.y + bounds.height >= target.y + target.height
          return {
            pass:
              state.exists &&
              state.visible &&
              state.alwaysOnTop === true &&
              state.focused === false &&
              state.mousePassthrough &&
              coversDisplay,
            coversDisplay,
            targetBounds: `${target.x},${target.y},${target.width},${target.height}`,
            ...state,
          }
        },
      },
      {
        name: 'quiet-hint',
        file: 'quiet-hint.png',
        query: { preview: '1' },
        prepare: () => {
          const current = settings?.get()
          if (current !== undefined) {
            settings?.update({
              notifications: { ...current.notifications, quietHintParticles: true },
            })
          }
          // 走真实会话：建立 activeText（120s 生命周期与可交互状态机全部生效）
          quietHintSession?.show('要为《电路课程.pptx》补一页总结或演讲备注吗？')
        },
        settleMs: 2600,
        check: QUIET_HINT_IDLE_CHECK,
        nativeCheck: quietHintNativeCheck(false),
      },
      {
        name: 'quiet-hint',
        file: 'quiet-hint-hover.png',
        query: { preview: '1' },
        prepare: () => {
          const current = settings?.get()
          if (current !== undefined) {
            settings?.update({
              notifications: { ...current.notifications, quietHintParticles: true },
            })
          }
          quietHintSession?.show('要为《电路课程.pptx》补一页总结或演讲备注吗？')
        },
        act: QUIET_HINT_HOVER_ACT,
        settleMs: 2000,
        check: QUIET_HINT_HOVER_CHECK,
        nativeCheck: quietHintNativeCheck(true),
      },
      {
        name: 'settings',
        file: 'settings-awareness-agent.png',
        query: { page: 'awareness' },
        check:
          "(() => { const row=document.querySelector('.activity-control')?.getBoundingClientRect();const action=document.querySelector('[data-action=organize-background]')?.getBoundingClientRect();return {pass:!!row && row.width>100 && row.height>20 && row.bottom<innerHeight && action?.width>50 && action.height>20 && action.right<innerWidth} })()",
      },
      {
        name: 'settings',
        file: 'settings-awareness-records.png',
        query: { page: 'awareness' },
        act: SETTINGS_AWARENESS_RECORDS_ACT,
        check: SETTINGS_AWARENESS_RECORDS_CHECK,
      },
      // 提醒页的细节区组（v38）：通道选择在默认那张图里，这一张拍提示音 / 音量 / 朗读 / 大小 / 时长。
      // 拍之前把默认提醒方式切成「流光提醒」—— 否则整块细节区是置灰态（非流光通道时不可编辑），
      // 截图里看不到控件的真实样子。capture 的 userData 是隔离的，不用还原。
      {
        name: 'settings',
        file: 'settings-notifications-style.png',
        query: { page: 'notifications' },
        prepare: async () => {
          const current = settings?.get().notifications
          if (current === undefined) return
          settings?.update({ notifications: { ...current, channel: 'banner' } })
        },
        act: SETTINGS_NOTIFICATIONS_STYLE_ACT,
        check: SETTINGS_NOTIFICATIONS_STYLE_CHECK,
      },
      // 提醒页的智慧提醒区组（v40）：出厂态总开关关、整块置灰 —— 置灰态本身就是被验对象，
      // 不需要 prepare（capture 的 userData 是隔离的）。
      {
        name: 'settings',
        file: 'settings-notifications-smart.png',
        query: { page: 'notifications' },
        act: SETTINGS_NOTIFICATIONS_SMART_ACT,
        check: SETTINGS_NOTIFICATIONS_SMART_CHECK,
      },
      {
        name: 'settings',
        file: 'settings-notifications-hint.png',
        query: { page: 'notifications' },
        act: SETTINGS_NOTIFICATIONS_HINT_ACT,
        check: SETTINGS_NOTIFICATIONS_HINT_CHECK,
      },
      // 提醒页的「任务完成提醒」区组（v41）：出厂态两个开关都开、非置灰；check 还会
      // 点一次总开关验证子项置灰 / 恢复（最后点回默认态，capture 的 userData 本就是隔离的）。
      {
        name: 'settings',
        file: 'settings-notifications-task.png',
        query: { page: 'notifications' },
        act: SETTINGS_NOTIFICATIONS_TASK_ACT,
        check: SETTINGS_NOTIFICATIONS_TASK_CHECK,
      },
      // 提醒页的「定时提醒 + 勿扰时段」区组（2026-10-25 聚合，docs/08 §6/§6.1）。
      // 课前提醒三件套的门控是「ClassRoom 模式 + 课表有节次」，所以 prepare 先造现场：
      // 切模式 + 保证至少一节课（capture 的 userData 是隔离的，不用还原）。
      {
        name: 'settings',
        file: 'settings-notifications-schedule.png',
        query: { page: 'notifications' },
        prepare: async () => {
          const snapshot = settings?.get()
          if (snapshot === undefined) return
          const classroom = snapshot.modes.classroom
          const lessons =
            classroom.schedule.lessons.length > 0
              ? classroom.schedule.lessons
              : [
                  {
                    weekday: new Date().getDay(),
                    startTime: '08:00',
                    endTime: '08:45',
                    subject: '数学',
                  },
                ]
          settings?.update({
            modes: {
              ...snapshot.modes,
              current: 'classroom',
              classroom: { ...classroom, schedule: { ...classroom.schedule, lessons } },
            },
          })
        },
        act: SETTINGS_NOTIFICATIONS_SCHEDULE_ACT,
        check: SETTINGS_NOTIFICATIONS_SCHEDULE_CHECK,
      },
      // 流光提醒（docs/07 §2.2.3，2026-10-24）：两个内部窗口各截一张 —— 它们职责不同
      // （卡片可点 / 光带穿透），合不到一张图里；`preview=1` 让页面渲染固定的示例内容，
      // 不依赖 BannerService（截图不该被"排队里还有几条"影响）。
      {
        name: 'banner-card',
        file: 'banner-card.png',
        query: { layer: 'card', preview: '1' },
        check: BANNER_CARD_CAPTURE_CHECK,
        nativeCheck: () => {
          const card = manager.getBannerDiagnostics().card
          return {
            // 卡片窗：可见、置顶、不抢焦点（用户可能正在打字）
            pass:
              card.exists && card.visible && card.alwaysOnTop === true && card.focused === false,
            ...card,
          }
        },
      },
      {
        name: 'banner-glow',
        file: 'banner-glow.png',
        query: { layer: 'glow', preview: '1' },
        check: BANNER_GLOW_CAPTURE_CHECK,
        nativeCheck: () => {
          const state = manager.getBannerDiagnostics().glow
          const target = manager.getBannerGlowTargetBounds()
          const bounds = state.bounds
          // 覆盖整块显示器（与自感知流光同一条几何口径：用 bounds 而不是 workArea）
          const coversDisplay =
            bounds !== undefined &&
            bounds.x <= target.x &&
            bounds.y <= target.y &&
            bounds.x + bounds.width >= target.x + target.width &&
            bounds.y + bounds.height >= target.y + target.height
          return {
            pass:
              state.exists &&
              state.visible &&
              state.alwaysOnTop === true &&
              state.mousePassthrough &&
              coversDisplay,
            coversDisplay,
            targetBounds: `${target.x},${target.y},${target.width},${target.height}`,
            ...state,
          }
        },
      },
      // 光带层的进度语义（2026-12，docs/07 §2.2.3）：`?preview=progress` 固定 62%，
      // check 断言整条流光退成微光、已点亮段裁到 62%、前沿光斑落在同一位置。
      {
        name: 'banner-glow-progress',
        file: 'banner-glow-progress.png',
        query: { layer: 'glow', preview: 'progress' },
        check: BANNER_GLOW_PROGRESS_CAPTURE_CHECK,
        nativeCheck: () => {
          const state = manager.getBannerDiagnostics().glow
          return { pass: state.exists && state.visible && state.mousePassthrough, ...state }
        },
      },
      // 长文分页（2026-12，docs/07 §2.2.3）：`?preview=pages` 固定长文；
      // act 等页码点出现后点最后一页，check 断言正文变化与视口高度稳定。
      {
        name: 'banner-card-pages',
        file: 'banner-card-pages.png',
        query: { layer: 'card', preview: 'pages' },
        act: BANNER_CARD_PAGES_ACT,
        settleMs: 520,
        check: BANNER_CARD_PAGES_CAPTURE_CHECK,
        nativeCheck: () => {
          const card = manager.getBannerDiagnostics().card
          return { pass: card.exists && card.visible, ...card }
        },
      },
      // 进度卡（2026-12，docs/07 §2.2.3）：`?preview=progress` 固定 62% 示例；
      // check 断言进度条填充比例 / 百分比 / 状态行，且正文与页码点不出现。
      {
        name: 'banner-card-progress',
        file: 'banner-card-progress.png',
        query: { layer: 'card', preview: 'progress' },
        check: BANNER_CARD_PROGRESS_CAPTURE_CHECK,
        nativeCheck: () => {
          const card = manager.getBannerDiagnostics().card
          return { pass: card.exists && card.visible, ...card }
        },
      },
      // 更新说明窗口（docs/07 §2.2.4，2026-12）：`preview=1` 渲染固定示例 + 长说明，
      // 不依赖真实更新状态（dev 下 updater 恒 disabled）。
      {
        name: 'update-notice',
        file: 'update-notice.png',
        query: { preview: '1' },
        check: UPDATE_NOTICE_CAPTURE_CHECK,
        nativeCheck: () => {
          const state = manager.getUpdateNoticeDiagnostics()
          return {
            // 说明窗：可见、可聚焦、可调尺寸、**不置顶**（普通窗口，不抢长期置顶层级）
            pass:
              state.exists &&
              state.visible &&
              state.focusable === true &&
              state.resizable === true &&
              state.alwaysOnTop === false,
            ...state,
          }
        },
      },
      // Computer Use（v39，docs/06 §28）：虚拟光标 + 流光浮层、顶部操作过程面板、设置页。
      {
        name: 'computer-use-overlay',
        file: 'computer-use-overlay.png',
        query: { layer: 'overlay', preview: '1' },
        check:
          "(() => { const root = document.querySelector('[data-field=\"computer-use.root\"]'); const glow = document.querySelector('[data-field=\"computer-use.glow\"]'); const band = document.querySelector('[data-field=\"computer-use.glow-band\"]'); const bloom = document.querySelector('.cu-glow-bloom'); const halo = document.querySelector('.cu-glow-halo'); const line = document.querySelector('.cu-glow-line'); const bloomStyle = bloom === null ? null : getComputedStyle(bloom); const lineStyle = line === null ? null : getComputedStyle(line); const cursor = document.querySelector('[data-field=\"computer-use.cursor\"]'); const ring = document.querySelector('[data-field=\"computer-use.cursor-ring\"]'); return { pass: root !== null && glow !== null && band !== null && bloom !== null && halo !== null && line !== null && bloomStyle !== null && bloomStyle.animationName.indexOf('computer-use-glow-breathe') !== -1 && lineStyle !== null && lineStyle.animationName.indexOf('computer-use-glow-spectrum') !== -1 && cursor !== null && ring !== null, bloomAnimation: bloomStyle === null ? '' : bloomStyle.animationName, lineAnimation: lineStyle === null ? '' : lineStyle.animationName, cursor: cursor !== null, ring: ring !== null }; })()",
        nativeCheck: () => {
          const diagnostics = manager.getComputerUseDiagnostics()
          const overlay = diagnostics.overlays[0]
          return {
            pass:
              overlay !== undefined &&
              overlay.visible &&
              overlay.alwaysOnTop &&
              overlay.focusable === false &&
              overlay.mousePassthrough &&
              // 回归护栏：内容保护会让远程桌面看不到浮层，必须是 false（改用截屏前隐藏）
              overlay.contentProtected === false,
            ...diagnostics,
          }
        },
      },
      {
        name: 'computer-use-hud',
        file: 'computer-use-hud.png',
        query: { layer: 'hud', preview: '1' },
        check:
          "(() => { const hud = document.querySelector('[data-field=\"computer-use.hud\"]'); const text = document.querySelector('[data-field=\"computer-use.hud-text\"]'); const next = document.querySelector('[data-field=\"computer-use.hud-next\"]'); const count = document.querySelector('[data-field=\"computer-use.hud-count\"]'); const repeat = document.querySelector('[data-field=\"computer-use.hud-repeat\"]'); const icon = document.querySelector('.hud-current-icon'); const dot = document.querySelector('.hud-dot'); const timer = document.querySelector('.hud-time'); const history = document.querySelector('.hud-history'); const stepList = document.querySelector('[data-field=\"computer-use.hud-step\"]'); const style = dot === null ? null : getComputedStyle(dot); const rect = hud === null ? null : hud.getBoundingClientRect(); const stepText = text === null ? '' : text.textContent || ''; const nextText = next === null ? '' : next.textContent || ''; const countText = count === null ? '' : count.textContent || ''; return { pass: hud !== null && text !== null && stepText.indexOf('正在') !== -1 && stepText.indexOf('(') === -1 && next !== null && nextText.indexOf('下一步') !== -1 && nextText.indexOf('(') === -1 && count !== null && countText.indexOf('/') !== -1 && repeat !== null && icon !== null && timer === null && history === null && stepList === null && rect !== null && rect.width >= 200 && rect.width <= 520 && rect.height >= 36 && rect.height <= 64 && style !== null && style.animationName.indexOf('computer-use-hud-heartbeat') !== -1, text: stepText, next: nextText, count: countText, repeat: repeat !== null, width: rect === null ? 0 : Math.round(rect.width), height: rect === null ? 0 : Math.round(rect.height), hasTimer: timer !== null, hasHistory: history !== null, hasStepList: stepList !== null, animation: style === null ? '' : style.animationName }; })()",
        nativeCheck: () => {
          const hud = manager.getComputerUseDiagnostics().hud
          const display =
            hud.bounds === undefined ? undefined : screen.getDisplayMatching(hud.bounds)
          // 「顶部状态胶囊」（v39.2）：必须贴在显示器顶部、且足够小 ——
          // 旧 560×140 / y+20 会盖住标签栏与地址栏，模型截图里最该看清的那一条就没了。
          const topPinned =
            hud.bounds !== undefined &&
            display !== undefined &&
            hud.bounds.y - display.bounds.y <= 24
          const compact =
            hud.bounds !== undefined && hud.bounds.width <= 540 && hud.bounds.height <= 96
          return {
            pass:
              hud.exists &&
              hud.visible &&
              hud.focusable === false &&
              hud.mousePassthrough &&
              hud.contentProtected === false &&
              topPinned &&
              compact,
            topPinned,
            compact,
            ...hud,
          }
        },
      },
      {
        name: 'settings',
        file: 'settings-computer-use.png',
        query: { page: 'computer-use' },
        check:
          "(() => { const fields = ['computer-use.enabled', 'computer-use.backend', 'computer-use.showVirtualCursor', 'computer-use.glow', 'computer-use.showHud', 'computer-use.moveDurationMs', 'computer-use.typingDelayMs', 'computer-use.screenshotMaxWidth', 'computer-use.maxActions', 'computer-use.idleStopMinutes', 'computer-use.allowedApps', 'computer-use.deniedApps']; const missing = fields.filter((name) => document.querySelector('[data-field=\"' + name + '\"]') === null); return { pass: missing.length === 0, missing, title: (document.querySelector('.page-title') || {}).textContent || '' }; })()",
      },
    ],
    process.env['AURORA_CAPTURE_WINDOWS'],
    captureOnly,
  )
  const nothingDue = plan.length === 0 && captureOnlyRaw === 'failed'
  logger?.info('开始窗口截图', {
    dir,
    count: plan.length,
    only: captureOnlyRaw === '' ? undefined : captureOnlyRaw,
  })
  const result = await captureWindows({
    dir,
    targets: plan,
    manager,
    widgetWindow: (pluginId, widgetId) => widgetManager?.windowOf(pluginId, widgetId),
    widgetLoaded: (pluginId, widgetId) =>
      widgetManager?.whenLoaded(pluginId, widgetId) ?? Promise.resolve(),
    // 插件临时对话框：先经真实 openDialog 唤起（插件自己的 manifest 声明），再按插件取窗口。
    // 带 `command` 时走真实插件命令（命令内部 await ctx.ui.openDialog），覆盖完整链路。
    openDialog: async (pluginId, dialogId, command) => {
      // 上一条对话框场景的「截图后提交」可能还在异步收尾：先给它 1.5s 自然关闭；
      // 仍挂着才按取消结算（每个插件只允许一扇窗，不能把下一条挡住）。
      const deadline = Date.now() + 1500
      while (dialogManager?.activeRequestOf(pluginId) !== undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const existing = dialogManager?.activeRequestOf(pluginId)
      if (existing !== undefined) {
        dialogManager?.close(existing, { submitted: false, values: {} })
      }
      if (command !== undefined && pluginManager !== undefined) {
        void pluginManager
          .invokeCommand(pluginId, command, '')
          .then((result) => {
            logger?.info('截图：插件命令返回', { pluginId, command, result })
          })
          .catch((error: unknown) => {
            logger?.warn('截图：插件命令唤起临时对话框失败', {
              pluginId,
              command,
              error: String(error),
            })
          })
        return
      }
      void dialogManager?.open(pluginId, dialogId, { from: 'capture' }).catch((error: unknown) => {
        logger?.warn('截图：临时对话框唤起失败', { pluginId, dialogId, error: String(error) })
      })
    },
    dialogWindow: (pluginId) => {
      const requestId = dialogManager?.activeRequestOf(pluginId)
      return requestId === undefined ? undefined : dialogManager?.windowOf(requestId)
    },
    dialogLoaded: async (pluginId) => {
      const requestId = dialogManager?.activeRequestOf(pluginId)
      if (requestId !== undefined) await dialogManager?.whenLoaded(requestId)
    },
    logger: logger ?? undefined,
    // `delayMs` 不在这里传：它是「等两帧渲染后再补多久」的 settle 值，
    // 缺省由 capture.ts 定义（原先写死 700 是"固定等待"，已随 waitForPaint 一起改语义）。
  })
  logger?.info('窗口截图完成', { written: result.files.length, dir })

  // 渲染层探针结果与截图一起落盘：截图回答"长什么样"，探针回答"能不能点"。
  // 用与 AURORA_SMOKE 相同的前缀，方便在同一条命令链里 grep 结果。
  //
  // ⚠️ 只在**真的跑过场景**时才写：`AURORA_CAPTURE_ONLY=failed` 碰上"上一轮全绿"时 plan 为空，
  // 照写就会把上一份"有失败项"的报告覆盖成空 checks —— 下次再 `failed` 就什么都读不到了。
  if (plan.length > 0) {
    try {
      const report = {
        dir,
        // 档位要能**自证**：`AURORA_CAPTURE_THEME` 拼错（如 'LIGHT'）会静默回落 system，
        // 只留 PNG 的话两份报告的目录名与实际档位对不上也看不出来，所以请求值与实际生效值都落盘。
        requestedTheme: (process.env['AURORA_CAPTURE_THEME'] ?? '').trim() || 'system',
        theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
        files: result.files,
        checks: result.checks,
      }
      await fs.writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
    } catch (error) {
      logger?.warn('截图报告写出失败', { error: String(error) })
    }
  }
  for (const item of result.checks) {
    if (item.result == null) {
      // 配了探针却没拿到结果（undefined / null）= 断言没生效，必须显式报出来
      //（`failed` 也会因此判失败）。日志带上文件名：8 条 settings-* 场景的 name 都是 settings，
      // 只打 name 时定位不到是哪张图。
      if (item.checked) {
        logger?.error(
          `${SMOKE_RESULT_PREFIX} FAIL 截图探针 ${item.name}（${basename(item.file)}）— 未返回结果（断言未生效）`,
        )
      }
      continue
    }
    // 探针脚本可以返回 `pass: boolean` 表达一条明确断言；没有 pass 时只当作信息记录
    const verdict = (item.result as { pass?: unknown }).pass
    const label = verdict === undefined ? 'INFO' : verdict === true ? 'PASS' : 'FAIL'
    logger?.[verdict === false ? 'error' : 'info'](
      `${SMOKE_RESULT_PREFIX} ${label} 截图探针 ${item.name} — ${JSON.stringify(item.result)}`,
    )
  }

  // 退出码必须反映探针结论：只写出一张图就 exit 0 会让脚本化的调用方
  // 把「5 条断言里有 FAIL」当成功。
  if (result.failed) logger?.error('截图探针存在失败项，退出码 2')

  // 一次性任务：写完就退出，不常驻（与 AURORA_SMOKE 同一约定）。
  // 隔离出来的临时 userData 也一并删掉，避免每跑一次截图就留一个目录。
  manager.prepareQuit()
  // 固定工作区（两次启动验证）**不删**：第二次启动还要读它；普通自测照旧一跑一清
  if (smokeWorkspace !== undefined && pinnedSmokeWorkspace === undefined) {
    // 先停技能目录监听再删树：app.exit() 不走 before-quit，shutdown() 的 stopWatching
    // 到不了这里，被监听的 userData/skills 会随整树删除触发一次 watcher EPERM
    //（skills 的 error 处理保证不弹窗，先停掉则连告警与收尾重扫都不发生）。
    skillsService?.stopWatching()
    await fs.rm(smokeWorkspace, { recursive: true, force: true }).catch(() => undefined)
  }
  if (result.files.length === 0) app.exit(nothingDue ? 0 : 1)
  else app.exit(result.failed ? 2 : 0)
}

/**
 * 在 onboarding 窗口的渲染进程里执行自测脚本：
 * 覆盖 preload 暴露面、IPC 往返、凭据加密、模式引导、窗口状态机、真实对话循环。
 *
 * 对话部分使用本地假 LLM 服务（`smoke-llm.ts`）：自测**离线可跑**，
 * 且"桩服务收到 3 轮 chat 请求 + 其中一轮带回 tool 结果"能证明工具循环真的执行了。
 */
/**
 * 给自测会话绑定一个临时项目根。
 *
 * v17 起项目根**按会话解析**（`tools/session-project.ts`），链是「会话绑定项目 >
 * 会话空间目录 > 激活模式目录」；未标记的会话恒落 Agent 空间、其目录固定为
 * 「桌面\Aurora」—— 全局 `projects.current` 一级已于 v25 退役，凡是走真实文件链路的
 * 自测段都必须先绑定会话。凡是走真实文件链路的自测段都必须先绑定，否则写进 userData / %TEMP%
 * 的夹具一律被判越界，断言测的就成了「越界拒绝」而不是被测行为；
 * 落进等待确认卡的那条分支时还会白挂一个 60s 超时（2026-09-30 的口径变更 smoke 没跟着改，
 * 13 条断言因此连续多轮恒红）。
 *
 * `projectId` 复用同一个 key：本函数替换同 id 的旧项，同一段里改绑不同目录不会让
 * `projects.list` 越积越长。
 */
async function bindSmokeProject(sessionId: string, projectId: string, root: string): Promise<void> {
  if (settings === undefined || sessions === undefined) return
  const projects = settings.get().projects
  settings.update({
    projects: {
      ...projects,
      list: [
        ...projects.list.filter((item) => item.id !== projectId),
        { id: projectId, name: '自测项目', root },
      ],
    },
  })
  await sessions.setProject(sessionId, projectId)
}

async function runCenterRace(target: BrowserWindow, userData: string): Promise<void> {
  const port = Number(process.env['AURORA_RACE_PORT'])
  const password = process.env['AURORA_RACE_PASSWORD']
  delete process.env['AURORA_RACE_PASSWORD']
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    !password ||
    !pinnedSmokeWorkspace ||
    !settings ||
    !agent ||
    !jobStore ||
    !sessions
  ) {
    throw new Error('Invalid race workspace')
  }
  process.env['AURORA_SMOKE_MAX_ROUNDS'] = '2'
  settings.mutate((draft) => {
    draft.center.allowRemoteSession = true
  })
  const login = await centerLogin({
    serverUrl: 'http://127.0.0.1:' + port,
    username: 'admin',
    password,
  })
  if (!login.ok) throw new Error('Race login failed')
  const deadline = Date.now() + 65000
  const wait = async (test: () => boolean) => {
    while (!test()) {
      if (Date.now() > deadline) throw new Error('Race barrier timed out')
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
  }
  let sessionId = '',
    jobId = '',
    initial = '',
    terminal = ''
  const requests = new Set<string>()
  let successes = 0,
    done = 0
  const off = agent.onEvent((event) => {
    if (!event.sessionId.startsWith('center-')) return
    if (!initial && event.type === 'job' && event.job.status === 'paused') {
      initial = event.requestId
      sessionId = event.sessionId
      jobId = event.job.id
    }
    if (event.sessionId !== sessionId || event.requestId === initial || !initial) return
    requests.add(event.requestId)
    if (event.type === 'job' && event.job.id === jobId) terminal = event.job.status
    if (event.type === 'tool' && event.call.name === 'list_dir' && event.call.state === 'success')
      successes++
    if (event.type === 'done') done++
  })
  try {
    await wait(() => centerConnector?.connectionState().state === 'connected')
    await fs.writeFile(join(userData, 'connected'), '1')
    await wait(() => !!jobId)
    await fs.writeFile(join(userData, 'paused'), '1')
    const barrier = join(userData, 'barrier')
    await wait(() => existsSync(barrier))
    const at = Number(await fs.readFile(barrier, 'utf8'))
    if (!Number.isSafeInteger(at) || at <= Date.now() || at > Date.now() + 5000)
      throw new Error('Bad race start')
    const input = JSON.stringify({ sessionId, jobId })
    const local = await target.webContents.executeJavaScript(
      `(async()=>{await new Promise(r=>setTimeout(r,${at}-Date.now()));const time=Date.now();const result=await window.aurora.chat.resumeJob(${input});return {time,code:result.ok?'ok':result.code}})()`,
    )
    await wait(() => done > 0)
    await new Promise((resolve) => setTimeout(resolve, 500))
    await jobStore.flush()
    const status = (await jobStore.get(jobId))?.status
    const history = await sessions.get(sessionId)
    const users = history.filter((m) => m.role === 'user').length
    const results = history.filter((m) => m.role === 'tool').length
    const pass =
      requests.size === 1 &&
      successes === 1 &&
      done === 1 &&
      terminal === 'done' &&
      status === 'done' &&
      users === 1 &&
      results === 3 &&
      ['ok', 'E_BUSY', 'E_JOB_STATE'].includes(local.code)
    await fs.writeFile(
      join(userData, 'race.json'),
      JSON.stringify({
        local,
        pass,
        requests: requests.size,
        successes,
        done,
        terminal,
        status,
        users,
        results,
      }),
    )
    await wait(() => existsSync(join(userData, 'observed')))
    if (!pass) throw new Error('Desktop race assertions failed')
  } finally {
    off()
  }
}

async function runSmokeTest(userData: string, provider: AgentProviderFactory): Promise<void> {
  // 断言覆盖真实对话链，脚本必须注入 chat 窗口；不能依赖 `getAllWindows()` 的顺序
  //（onboarding / edge-bar 谁先创建会随后续窗口改动漂移）。
  const target = windows?.ensure('chat') ?? BrowserWindow.getAllWindows()[0]
  if (!target) {
    logger?.error('自测失败：没有可用窗口')
    return
  }

  // 第二次启动（`AURORA_SMOKE_PHASE=resume` + 固定工作区）：只跑"重启续跑"这一段。
  // 其余断言的对象是"首次启动的全新现场"（科目模板、无历史会话、桩服务计数），
  // 在同一个工作区上重跑必然红 —— 那不是缺陷，是断言写错了对象。因此按阶段分流，
  // 而不是把整套自测跑两遍。
  if (smokePhase === 'resume') {
    await runResumePhase(userData)
    return
  }

  if (smokePhase === 'worktree' || smokePhase === 'child-tasks') {
    let total = 0
    let passed = 0
    const record = (name: string, pass: boolean) => {
      total++
      if (pass) passed++
      logger?.[pass ? 'info' : 'error'](`${SMOKE_RESULT_PREFIX} ${pass ? 'PASS' : 'FAIL'} ${name}`)
    }
    try {
      await runWorktreeSmoke({
        window: target,
        workspace: userData,
        tools: tools!,
        installProjects: (list) =>
          settings?.update({ projects: { ...settings.get().projects, list } }),
        bind: (id, projectId) => sessions!.setProject(id, projectId),
        sandboxReady: restrictedSandboxReady,
        record,
        ...(smokePhase !== 'child-tasks'
          ? {}
          : {
              afterVerification: async (sessionId: string) => {
                const { agent: agentSettings, advanced } = settings!.get()
                settings!.update({
                  advanced: { ...advanced, trace: { enabled: true } },
                  agent: {
                    ...agentSettings,
                    tools: {
                      ...agentSettings.tools,
                      terminal: { ...agentSettings.tools.terminal, shell: 'cmd' },
                    },
                    subagents: [
                      {
                        id: 'smoke-worker',
                        name: '测试子代理',
                        description: 'Fixture',
                        instructions: 'Return the result.',
                        enabled: true,
                        builtin: false,
                        access: 'execute',
                        model: { providerId: 'unavailable', model: 'original' },
                      },
                    ],
                  },
                })
                await runChildTaskSmoke({
                  window: target,
                  sessionId,
                  directory:
                    process.env['AURORA_CHILD_TASKS_CAPTURE'] ??
                    join(userData, 'child-task-capture'),
                  tools: tools!,
                  record,
                  activate: () => {
                    target.show()
                    windows?.sendTo('chat', IPC.chat.remoteActivate, { sessionId })
                  },
                })
                const deadline = Date.now() + 2000
                let recorded = false
                do {
                  await traceWriter?.close()
                  const page = await readTracePage(join(userData, 'traces'), true, {})
                  recorded = page.records.some(
                    (row) =>
                      row.source === 'subagent' &&
                      row.model === 'offline-fallback' &&
                      row.modelFallback === true &&
                      Boolean(row.parentJobId) &&
                      row.rounds >= 2 &&
                      row.modelWindow === 8192 &&
                      row.outputLimit === 2048 &&
                      row.category === 'verification',
                  )
                  if (recorded) break
                  await new Promise((resolve) => setTimeout(resolve, 25))
                } while (Date.now() < deadline)
                record('子任务诊断记录实际模型、回退后的预算及父任务 ID', recorded)
              },
            }),
      })
    } catch (error) {
      total++
      logger?.error('Worktree smoke failed', { phase: smokePhase, error: String(error) })
    } finally {
      await childTaskService?.shutdown()
      repoMapPort?.dispose()
      await sandboxDriver?.dispose()
      logger?.info(`${SMOKE_RESULT_PREFIX} SUMMARY ${passed}/${total} passed`)
      await logger?.close()
      const expected = smokePhase === 'child-tasks' ? 20 : 9
      app.exit(passed === expected && total === expected ? 0 : 2)
    }
    return
  }

  logger?.info('开始开发自测（真实 Electron / preload / IPC）')

  // 1. 启本地桩 LLM，并把配置指向它（凭据走 safeStorage 加密路径）
  let stub: StubLlmServer | undefined
  let activitySilent = false
  let watchDir = ''
  try {
    stub = await startStubLlmServer(logger?.child('smoke-llm'))
    const smokePatch: SettingsPatch = {
      // Host game detection can pause the isolated memory assertions.
      general: { ...settings!.get().general, gameMode: { enabled: false } },
      llm: {
        active: 'smoke',
        providers: {
          smoke: {
            type: 'openai-compat',
            baseUrl: stub.baseUrl,
            apiKeyEnc: '',
            model: STUB_MODEL,
            // `LlmProviderConfig.modelList` 是 output 必填字段（zod `.default([])` 只放宽输入类型），
            // 这里显式给出候选列表：自测也顺带覆盖「选择器能列出两个模型」的场景。
            modelList: [STUB_MODEL, `${STUB_MODEL}-alt`],
            // 生成参数按**模型 id** 键（v23/v52）；四项都写全，别留半截条目
            modelParams: {
              [STUB_MODEL]: {
                reasoningEffort: 'auto',
                // 0 = 未知：界面此时只显示 token 数、不显示占用比例
                contextWindow: 0,
                // 自测链路上关闭图片输入
                vision: false,
                maxOutputTokens: 0,
              },
            },
          },
        },
      },
      // 任务完成提醒（v41，docs/07 §4）：自测断言投递路径本身，固定成「开 + 每次完成都提醒」，
      // 免得隔离 userData 的默认「仅后台」在窗口有焦点时把断言变成空真。
      notifications: {
        ...settings!.get().notifications,
        taskDoneEnabled: true,
        taskDoneBackgroundOnly: false,
      },
    }
    settings?.update(smokePatch as Partial<Settings>)
    settings?.setSecret('llm.providers.smoke.apiKey', STUB_API_KEY)
    if (smokePhase === 'center-race') {
      let exitCode = 0
      try {
        await runCenterRace(target, userData)
      } catch (error) {
        logger?.error('Center race failed', { error: String(error) })
        exitCode = 2
      } finally {
        await stub.close()
        app.exit(exitCode)
      }
      return
    }
    const before = settings!.get().fileAwareness
    settings!.update({
      fileAwareness: { ...before, backgroundModel: { providerId: 'smoke', model: STUB_MODEL } },
    })
    try {
      const request = activityPrompt([{ app: 'sample', at: Date.now() }], [], '', Date.now())
      const result = await evaluateActivity(provider, request, AbortSignal.timeout(12000))
      activitySilent =
        parseDecision(result).suggestion === null &&
        stub.chatRequestCount() === 0 &&
        stub.getRecordedRequests().length === 0
    } finally {
      settings!.update({ fileAwareness: before })
    }
    // 自测断言依赖确定的会话长度：每次运行前清空快速会话
    await sessions?.clear('quick')
    await sessions?.flush()
    // P4/P5 断言的前置：把感知文件夹指向本轮临时目录、配好科目与一节即将开始的课。
    // 待分类文件**不在这里**预放——由渲染层脚本在订阅事件后经 app:smokeDropFile 实时投放，
    // 这样验证的是真实的 chokidar add 链路（而不是启动扫描）。
    watchDir = await seedSmokeClassroom(userData)
    await settings?.flush()
  } catch (error) {
    logger?.error('自测准备失败：无法启动桩 LLM 服务', { error: String(error) })
    app.exit(1)
    return
  }

  // 2.0 主进程侧另订一份 Agent 事件流，收集整轮自测的 token 用量。
  //
  //     为什么主进程要自己订：`usage` 事件的形状由渲染层脚本断言（"有事件、轮次是整数"），
  //     但**解析结果**（provider 回传的缓存命中量有没有变成 `cachedTokens`）只有这里能看 ——
  //     渲染层拿到的是同一份 payload，读不出"解析丢了字段"与"provider 没回传"的区别。
  //     订阅必须赶在渲染层脚本**之前**：`executeJavaScript` 是 await 整段跑完的，
  //     等它返回再订就只能收到空气。
  const usageEvents: TokenUsage[] = []
  const offUsage = agent?.onEvent((event) => {
    if (event.type === 'usage') usageEvents.push(event.usage)
  })

  let payload: { results?: Array<{ name: string; ok: boolean; detail: string }>; fatal?: string }
  // 示例插件目录只用于自测安装链路（仓库内相对位置；打包产物里不存在 → 跳过插件断言）
  const pluginExampleDir = join(__dirname, '../../../../examples/plugins/hello-aurora')
  try {
    payload = (await target.webContents.executeJavaScript(
      smokeScript(
        stub.baseUrl,
        STUB_MODEL,
        watchDir,
        existsSync(pluginExampleDir) ? pluginExampleDir : '',
        PLAN_STUB_MARKER,
        PLAN_EXECUTED_MARKER,
        PLAN_STUB_TITLE,
        PLAN_STUB_DONE_MARKER,
      ),
      true,
    )) as typeof payload
  } catch (error) {
    logger?.error('自测脚本执行异常', { error: String(error) })
    offUsage?.()
    app.exit(1)
    return
  }
  offUsage?.()

  if (payload.fatal) {
    logger?.error(`${SMOKE_RESULT_PREFIX} FATAL ${payload.fatal}`)
    app.exit(1)
    return
  }

  const results = payload.results ?? []
  const record = (name: string, ok: boolean, detail = ''): void => {
    results.push({ name, ok, detail })
  }

  // 1.1 凭据保真的**磁盘**断言。
  //     渲染层看不到密文（`settings:get` 一律回空串），而 `hasSecret` 走 `getSecret()` 会**先读
  //     `memorySecrets` 缓存** —— 即使磁盘密文被空串覆盖，同一进程里它照样返回 true。
  //     所以「带空 `apiKeyEnc` 回传不会清掉凭据」这条只有读盘才能证明：脚本里那个 `fresh-*`
  //     provider 写完 key 之后又被回传过一次空串，此刻磁盘上必须仍是密文。
  try {
    await settings?.flush()
    const disk = JSON.parse(await fs.readFile(join(userData, 'config.json'), 'utf8')) as {
      llm?: { providers?: Record<string, { apiKeyEnc?: unknown }> }
      mcp?: { servers?: Array<{ name?: string; envEnc?: Record<string, unknown> }> }
    }
    const providers = disk.llm?.providers ?? {}
    const fresh = Object.entries(providers).find(([id]) => id.startsWith('fresh-'))
    const cipher = fresh?.[1]?.apiKeyEnc
    record(
      '磁盘上的 fresh provider 仍是密文（空 apiKeyEnc 回传没有清掉凭据）',
      typeof cipher === 'string' && cipher !== '',
      fresh === undefined
        ? `未找到 fresh-* provider（实际 provider：${Object.keys(providers).join(',') || '空'}）`
        : `${fresh[0]}: apiKeyEnc 长度=${typeof cipher === 'string' ? cipher.length : String(cipher)}`,
    )

    // MCP 侧同类断言：脚本把脱敏后的服务器列表（envEnc 为空对象）原样回传过一次，
    // 此刻磁盘上该服务器的 env 密文必须还在 —— 与 provider 一样，只有读盘才能证明。
    const mcpServers = disk.mcp?.servers ?? []
    const smokeMcp = mcpServers.find((server) => (server.name ?? '').startsWith('smoke-mcp-'))
    const envCipher = smokeMcp?.envEnc?.['TOKEN']
    record(
      '磁盘上的 smoke-mcp 仍有 env 密文（空 envEnc 回传没有清掉凭据）',
      typeof envCipher === 'string' && envCipher !== '',
      smokeMcp === undefined
        ? `未找到 smoke-mcp-* 服务器（实际：${mcpServers.map((server) => server.name ?? '?').join(',') || '空'}）`
        : `${smokeMcp.name}: envEnc.TOKEN 长度=${typeof envCipher === 'string' ? envCipher.length : String(envCipher)}`,
    )

    // 删除 provider 的落盘证据：脚本经 `removedProviders` 删掉的那个 provider
    // 必须从磁盘上消失（旧行为是「provider 还在、密文被清掉」）。
    const leakedRemoval = Object.keys(providers).find((id) => id.startsWith('remove-'))
    record(
      '磁盘上没有已删除的 provider（removedProviders 真正落盘生效）',
      leakedRemoval === undefined,
      leakedRemoval === undefined ? 'config.json 里已无 remove-*' : `仍存在：${leakedRemoval}`,
    )
  } catch (error) {
    record(
      '磁盘上的 fresh provider 仍是密文（空 apiKeyEnc 回传没有清掉凭据）',
      false,
      `读盘失败：${String(error)}`,
    )
  }

  // 2. 主进程侧断言：工具循环真的走了两轮，且第二轮带回了 tool 结果
  //    只统计**对话**请求：分类管线也会打桩服务，不能混在一起数。
  record('智慧感知：后台模型可选择安静且不占对话计数', activitySilent)
  const chatRequests = stub.chatRequestCount()
  // 基础对话 3 次：第一轮 2 次（工具调用 + 最终回复）、第二轮 1 次（纯文本）；
  // 子代理场景（renderer 侧 9.4）另加 4 次：父对话 2 次（派 task + 收尾）
  // + 子代理自己 2 次（先要一次 list_dir、再给报告）；
  // 免确认命令模式的两条断言（renderer 侧 9.5）各加 2 次：run_command 工具调用轮 + 收尾轮
  // （未命中那条命令被拒后循环照常继续，同样要一次收尾轮）。
  // 自动化场景（docs/13）另加 1 次：手动触发一条 Agent 模式自动化，会真的起一轮会话。
  // "第二次请求带回 tool 结果"证明工具循环真实走通。
  const expectedChatRequests = 3 + 4 + 2 * 2 + 1
  record(
    `桩 LLM 收到 ${expectedChatRequests} 轮 chat 请求（工具循环 + 子代理 + 自动化成立）`,
    // 口径是**至少**这些轮：下面的用例只增不减，写死等号会让每条新用例都变成假失败
    chatRequests >= expectedChatRequests,
    `count=${chatRequests}`,
  )
  record('第二次请求带回了 tool 结果', stub.sawToolResult(), '')
  record('请求携带了工具清单（use_skill 已注册）', stub.sawTools(), '')
  // 流光提醒的 Agent 入口（docs/07 §2.2.3）：工具表里必须有 `notify_banner`。
  // 这里读的是**桩服务真实收到的请求体**（模型看到什么就是什么），而不是主进程的注册列表 ——
  // 「注册了但没进请求」正是工具名过滤 / 门控这类改动最容易漏的中间层。
  {
    const allTools = stub
      .getRecordedRequests()
      .flatMap((request) => request.tools.map((tool) => String(tool.function?.name ?? '')))
    record(
      '工具清单里含 notify_banner（流光提醒）',
      allTools.includes('notify_banner'),
      `${allTools.length} 个工具`,
    )
  }
  // 计划模式（docs/06 §29）：读**桩服务真实收到的请求体**，确认只读白名单落到请求上。
  // 只筛 systemPrompt 含 "Plan Mode" 的请求（执行轮是普通工具面，不能混进来）。
  {
    const planRequests = stub
      .getRecordedRequests()
      .filter((request) => request.systemPrompt.includes('Plan Mode'))
    const planTools = planRequests.flatMap((request) =>
      request.tools.map((tool) => String(tool.function?.name ?? '')),
    )
    const forbidden = PLAN_DENIED_TOOL_NAMES.filter((name) => planTools.includes(name))
    record(
      '计划模式工具面：只读白名单 + submit_plan，且不含写 / 命令 / task',
      planRequests.length > 0 &&
        planTools.includes('submit_plan') &&
        planTools.includes('read_file') &&
        planTools.includes('grep') &&
        forbidden.length === 0,
      `requests=${planRequests.length} tools=${planTools.length} forbidden=${forbidden.join(',')}`,
    )
  }
  // 分类管线确实调用过模型（低置信文件走了 LLM 分支）
  record(
    '分类管线调用过模型（结构化输出）',
    stub.classifyRequestCount() > 0,
    `classify=${stub.classifyRequestCount()}`,
  )

  // 2.1 缓存前缀稳定性与命中量（docs/06 §21.1 / §21.4）：三条**端到端**断言，读的是桩服务
  //     实际收到的字节（请求体历史）与内核解析后的用量（上面那份事件订阅）。
  //     单测覆盖不到这两条：`systemPrompt.test.ts` 那对确定性构造的 a / b 只证组装函数
  //     正确，证不了「请求真的这么发出去了」；`toLlmTools()` 的排序单测同理证不了
  //     agentLoop 的**生效路径**用的是它（step 6 的已知风险 ③）。
  if (smokeSection('2.1')) {
    // 只取**父对话**请求：分类与子代理各走自己的分流，系统提示词不是同一份，混进来必然假 FAIL。
    // 再要求"整份组装结果"（含安全规则 + 系统状态）才对：桩服务是公用的，将来若有别的场景
    // 在对话之前打它（设置页的"测试连接"这类只发最小提示词），不筛就会拿它当第一轮。
    // 这两条 `includes` 同时是断言的一部分（少一个小节会匹配不到 → 条数不足直接红），
    // 不存在"筛掉之后就恒真"的口子。
    const conversation = stub
      .getRecordedRequests()
      .filter(
        (item) =>
          !item.classify &&
          !item.subagent &&
          item.systemPrompt.includes(SAFETY_TITLE) &&
          item.systemPrompt.includes(PERCEPTION_SECTION_TITLE),
      )
    // 「连续两轮」取前两条：第 1 轮的两个请求（带工具调用那一轮 + 拿到工具结果后的收尾轮）
    // ——同一会话、同一轮上下文，静态段必然一致，且它们相隔最近。
    const [first, second] = conversation
    const promptA = first?.systemPrompt ?? ''
    const promptB = second?.systemPrompt ?? ''
    record(
      '全局 Agent 记忆进入后续会话且包含历史检索工具',
      conversation
        .slice(2)
        .some(
          (item) =>
            item.systemPrompt.includes('偏好简明回答') &&
            item.tools.some((t) => t.function?.name === 'search_history'),
        ),
    )
    record(
      '手写 Markdown 进入首轮，停用后下一轮不再加载',
      promptA.includes('## AURORA_MANUAL_MEMORY_TEST') &&
        conversation
          .slice(2)
          .some((item) => !item.systemPrompt.includes('AURORA_MANUAL_MEMORY_TEST')),
      '',
    )
    const sharedPrefix = commonPrefixLength(promptA, promptB)
    const volatileAt = firstVolatileIndex(promptA)
    // 静态段的末尾：安全规则小节是最后一个静态小节（易变段一律在它之后）
    const safetyEnd = promptA.indexOf(SAFETY_TITLE) + SAFETY_TITLE.length
    // 判据用 `公共前缀长度 >= 首个易变小节的位置`，**不是** `===`：`## 系统状态` 里的时间只到
    // 分钟，两轮隔几秒时整份提示词可能一字不差（此时公共前缀 = 全长 > 该位置）。
    // 反过来断言「两轮必须不同」才是随机失败 —— 假 FAIL 比假 PASS 更坏。
    // 这个式子仍抓得住真回归：静态段少了/多了一个字节，公共前缀就会停在静态段中间。
    // 防恒真由 `systemPrompt.test.ts` 那对构造的 a / b 承担（那里两轮**必然**不同），不靠这里。
    record(
      '两轮系统提示词静态前缀逐字节相同',
      conversation.length >= 2 &&
        volatileAt >= 0 &&
        sharedPrefix >= volatileAt &&
        volatileAt >= safetyEnd &&
        promptA.includes(PERCEPTION_SECTION_TITLE) &&
        promptB.includes(PERCEPTION_SECTION_TITLE),
      `commonPrefix=${sharedPrefix} aLen=${promptA.length} bLen=${promptB.length} ` +
        `firstVolatile@${volatileAt} safetyEnd@${safetyEnd} identical=${promptA === promptB}`,
    )

    // 工具顺序稳定（docs/06 §21.2）：排序的生效点在 `agentLoop`（走 `toLlmTools()`），
    // 只改 registry 而漏改生效路径时，单测照样绿、这里必红。
    const toolNamesA = toolNamesOf(first)
    const toolNamesB = toolNamesOf(second)
    // 与 `ToolRegistry.toLlmTools()` 同一条排序口径（**不用 localeCompare**：它依赖 locale，
    // 跨机器可能给出不同结果）
    const ordered = [...toolNamesA]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .every((name, index) => name === toolNamesA[index])
    record(
      '两轮 tools 顺序相同且已排序',
      toolNamesA.length > 0 &&
        toolNamesA.length === toolNamesB.length &&
        toolNamesA.every((name, index) => name === toolNamesB[index]) &&
        ordered,
      `a=[${toolNamesA.join(',')}] b=[${toolNamesB.join(',')}]`,
    )

    // 缓存命中可观测（docs/06 §21.4）：桩服务固定回 512（OpenAI 形态
    // `prompt_tokens_details.cached_tokens`），内核必须把它解析成 `cachedTokens` 再发出来
    // ——渲染层那侧只断言"有 usage 事件"，解析丢字段在那边看不出来。
    record(
      'usage 事件带 cachedTokens=512',
      usageEvents.length > 0 && usageEvents.every((usage) => usage.cachedTokens === 512),
      `events=${usageEvents.length} cached=${JSON.stringify(usageEvents.map((usage) => usage.cachedTokens ?? null))}`,
    )
  }

  // 2.2 项目机制（v13，docs/06 §5.1）：端到端证明「项目级 AGENTS.md 真的进了请求体」，
  //     并且同目录的 `AGENTS.override.md` 顶掉了 `AGENTS.md`。
  //     走的是**真实链路**：写盘 → `settings.update` → 发一轮真实对话（桩服务记录请求体）
  //     → 从桩的 `systemPrompt` 里读回注入文本。单测只证收集器与渲染顺序，
  //     证不了「装配层的闭包 + 每轮即时读取」这条生效路径。
  //     位置必须在上面那组断言**之后**：那里有一条"桩共收到 11 轮 chat 请求"的精确计数，
  //     本轮会多打一次桩 —— 让 record 先跑完就不会互相影响。
  if (smokeSection('2.2')) {
    const projectRoot = join(userData, 'smoke-project')
    const agentsMarker = 'AURORA_AGENTS_MD_MARKER'
    const overrideMarker = 'AURORA_AGENTS_OVERRIDE_MARKER'
    let injected = false
    let overrideWins = false
    let agentsDropped = false
    let detail = ''
    try {
      await fs.mkdir(projectRoot, { recursive: true })
      await fs.writeFile(join(projectRoot, 'AGENTS.md'), `# 项目约定\n${agentsMarker}\n`, 'utf8')
      await fs.writeFile(
        join(projectRoot, 'AGENTS.override.md'),
        `# 覆盖约定\n${overrideMarker}\n`,
        'utf8',
      )

      if (settings !== undefined && agent !== undefined) {
        // 收窄到局部常量：下面有闭包（事件回调）要引用它，`let` 的可变绑定会让 TS 丢掉收窄
        const host = agent
        const projectsBefore = settings.get().projects
        settings.update({
          projects: {
            ...projectsBefore,
            list: [{ id: 'smoke-project', name: '自测项目', root: projectRoot }],
          },
        })
        // v17 起边界根按**会话**解析（v25 起更无全局 current 一级）——
        // 必须绑定会话，夹具才落得到根上（详见 `bindSmokeProject` 注释）。
        await bindSmokeProject('smoke-project', 'smoke-project', projectRoot)

        // 等这一轮的 done 再断言：`send` 只入队，事件流才是"请求真的发出去了"的证据
        let offDone: (() => void) | undefined
        const done = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            offDone?.()
            resolve()
          }, 15_000)
          offDone = host.onEvent((event) => {
            if (event.type === 'done' && event.sessionId === 'smoke-project') {
              clearTimeout(timer)
              offDone?.()
              resolve()
            }
          })
        })
        const before = stub.getRecordedRequests().length
        await host.send({ sessionId: 'smoke-project', text: '项目约定自测', origin: 'chat' })
        await done

        // 只看本轮新增、且是父对话的请求（子代理 / 分流各走自己的系统提示词）
        const fresh = stub
          .getRecordedRequests()
          .slice(before)
          .filter((item) => !item.classify && !item.subagent)
        const prompt = fresh[0]?.systemPrompt ?? ''
        injected = prompt.includes('## 项目约定') && prompt.includes(overrideMarker)
        overrideWins = prompt.includes(overrideMarker)
        agentsDropped = !prompt.includes(agentsMarker)
        detail = `rounds=${fresh.length} markerAgents=${prompt.includes(agentsMarker)} markerOverride=${overrideWins}`

        // 收尾：把项目还原成"无项目"，免得带进后面的断言
        settings.update({ projects: { ...settings.get().projects, list: [] } })
      } else {
        detail = 'settings / agent 不可用'
      }
    } catch (error) {
      detail = `异常：${String(error)}`
    }
    record(
      '项目级 AGENTS.md 进了请求体且 override 优先（AGENTS.md 内容被顶掉）',
      injected && overrideWins && agentsDropped,
      detail,
    )
  }

  // 2.3 三档权限（v13，docs/06 §11.2）：只读档"根本不在工具表里"、auto 档完全权限不再弹卡、
  //     confirm 档保留旧 auto 的根内免确认与越界确认。
  //     这里断言的是**真实装配实例**（`syncToolRegistries()` 重建出的注册表 + 注入内核的同一个
  //     `confirmTool`）——单测各自覆盖过函数，但"改设置 → 注册表跟着变 → 确认判定跟着变"这条
  //     生效路径只有整机跑得出来。
  if (smokeSection('2.3')) {
    let readonlyToolNames: string[] = []
    let readonlyRemoved = false
    let autoInsideNoCard = false
    let autoInsideWritten = false
    let autoOutsideNoCard = false
    let autoOutsideWritten = false
    let autoRead = false
    let restrictedRead = false
    let confirmBoundaryOk = false
    let confirmBoundaryDetail = '前置不可用'
    let detail = ''
    const projectRoot = join(userData, 'smoke-permission-project')
    try {
      await fs.mkdir(projectRoot, { recursive: true })
      const insideFile = join(projectRoot, 'inside.txt')
      const outsideFile = join(userData, 'smoke-permission-outside.txt')
      await fs.rm(insideFile, { force: true })
      await fs.rm(outsideFile, { force: true })

      if (settings !== undefined && confirmTool !== undefined && proactiveScheduler !== undefined) {
        const scheduler = proactiveScheduler
        const agentBefore = settings.get().agent
        const advancedBefore = settings.get().advanced
        const projectsBefore = settings.get().projects
        // 登记权限自测项目：confirm 档的「根内」判据来自**会话绑定**的项目根
        settings.update({
          projects: {
            ...projectsBefore,
            list: [{ id: 'smoke-perm', name: '权限自测', root: projectRoot }],
          },
        })
        // 会话 id 与项目 id 在这里**必须分开写**：绑的是会话，解析出来的根才是夹具根。
        // 不绑的话下面 confirm 档的链接取证落不到「根内」分支，会去等 60s 确认超时。
        await bindSmokeProject('smoke-permission', 'smoke-perm', projectRoot)

        // ① 只读档：写 / 执行 / 有副作用的工具必须从注册表里消失
        settings.update({ agent: { ...agentBefore, permissionMode: 'readonly' } })
        syncToolRegistries()
        const mustBeGone = ['run_command', 'write_file', 'edit_file', 'open_path', 'todo_write']
        const gone = mustBeGone.filter((name) => tools?.get(name) === undefined)
        readonlyRemoved = gone.length === mustBeGone.length
        const kept = ['read_file', 'list_dir', 'grep', 'glob', 'todo_read'].filter(
          (name) => tools?.get(name) !== undefined,
        )
        readonlyToolNames = kept

        // ② auto 档 + 项目根内：完全权限直接放行（**不产生在途卡片**），且真的写得进去
        settings.update({ agent: { ...agentBefore, permissionMode: 'auto' } })
        syncToolRegistries()
        if (agent && !restrictedExecutionEnabled()) {
          const previous = process.env['AURORA_RESTRICTED_EXECUTION']
          const previousDisable = process.env['AURORA_SANDBOX_DISABLE']
          const controls = ['run_command', 'write_file', 'edit_file']
          const initial = controls.every((name) => tools?.get(name) !== undefined)
          const sessionId = 'smoke-restricted-request'
          await bindSmokeProject(sessionId, 'p-restricted', projectRoot)
          const readSentNames = async (marker: string): Promise<string[]> => {
            const activeAgent = agent
            if (!activeAgent) throw new Error('agent unavailable')
            const offset = stub.requests.length
            await activeAgent.send({ sessionId, text: marker, origin: 'chat' })
            const deadline = Date.now() + 10000
            while (activeAgent.isBusy(sessionId) && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 25))
            }
            const sent = stub.requests
              .slice(offset)
              .find((r) =>
                r.body?.messages?.some(
                  (m) =>
                    m.role === 'user' &&
                    typeof m.content === 'string' &&
                    m.content.includes(marker),
                ),
              )
            return (sent?.body?.tools ?? []).map(
              (t) => (t as { function?: { name?: string } }).function?.name ?? '',
            )
          }
          let isolatedReady = false
          let isolatedRefused = false
          let isolatedRunOk = false
          let processToolsReady = false
          let processToolsGone = false
          try {
            process.env['AURORA_RESTRICTED_EXECUTION'] = '1'
            delete process.env['AURORA_SANDBOX_DISABLE']
            syncToolRegistries()
            // 先确保驱动预热完成（探针通常已在启动后数秒内完成）。
            const readyDeadline = Date.now() + 25000
            while (!restrictedSandboxReady() && Date.now() < readyDeadline) {
              await new Promise((resolve) => setTimeout(resolve, 100))
            }
            syncToolRegistries()
            const readyDriver = restrictedSandboxReady()
            const isolatedCommandOk = readyDriver && tools?.get('run_command') !== undefined
            const writeAbsent =
              tools?.get('write_file') === undefined && tools?.get('edit_file') === undefined
            const namesReady = await readSentNames('AURORA_RESTRICTED_READY_PROBE')
            processToolsReady =
              readyDriver &&
              PROCESS_TOOL_NAMES.every((name) => tools?.get(name) !== undefined) &&
              namesReady.includes('process_start') &&
              namesReady.includes('process_write')
            isolatedReady =
              isolatedCommandOk &&
              writeAbsent &&
              namesReady.includes('run_command') &&
              namesReady.includes('list_dir') &&
              namesReady.every(restrictedToolAllowed) &&
              processToolsReady

            if (readyDriver) {
              const generation = await commandPolicyRuntime?.generation(sessionId)
              const runTool = tools?.get('run_command')
              const execResult = await runTool?.execute(
                { command: 'echo SANDBOX_OK > isolated-proof.txt' },
                {
                  sessionId,
                  origin: 'chat',
                  confirmation: 'machine',
                  ...(generation === undefined ? {} : { policyGeneration: generation }),
                  executionHandle: commandPolicyRuntime?.handle() ?? '',
                },
              )
              isolatedRunOk =
                execResult !== undefined &&
                execResult.isError !== true &&
                !existsSync(join(projectRoot, 'isolated-proof.txt'))
            }

            // 驱动失活演练：模拟隔离组件不可用，run_command 立即从注册表与出站工具摘除。
            process.env['AURORA_SANDBOX_DISABLE'] = '1'
            syncToolRegistries()
            const goneNow =
              controls.every((name) => tools?.get(name) === undefined) &&
              restrictedSandboxReady() === false
            const namesDown = await readSentNames('AURORA_RESTRICTED_DOWN_PROBE')
            processToolsGone =
              PROCESS_TOOL_NAMES.every((name) => tools?.get(name) === undefined) &&
              PROCESS_TOOL_NAMES.every((name) => !namesDown.includes(name))
            isolatedRefused =
              goneNow &&
              !namesDown.includes('run_command') &&
              namesDown.includes('list_dir') &&
              namesDown.every(restrictedToolAllowed) &&
              processToolsGone
          } finally {
            if (previous === undefined) delete process.env['AURORA_RESTRICTED_EXECUTION']
            else process.env['AURORA_RESTRICTED_EXECUTION'] = previous
            if (previousDisable === undefined) delete process.env['AURORA_SANDBOX_DISABLE']
            else process.env['AURORA_SANDBOX_DISABLE'] = previousDisable
            syncToolRegistries()
          }
          const restored =
            controls.every((name) => tools?.get(name) !== undefined) &&
            PROCESS_TOOL_NAMES.every((name) => tools?.get(name) === undefined)
          record(
            '受限开关按实际隔离驱动裁剪命令入口，驱动失活拒绝、关闭恢复原工具表',
            initial && isolatedReady && isolatedRefused && isolatedRunOk && restored,
            `initial=${initial} ready=${isolatedReady} refused=${isolatedRefused} run=${isolatedRunOk} restored=${restored}`,
          )
          record(
            '受限模式随隔离驱动就绪注册持久后台进程工具，驱动失活立即摘除且默认工具表不变',
            processToolsReady && processToolsGone && restored,
            `registered=${processToolsReady} removed=${processToolsGone} defaultUnchanged=${restored}`,
          )
        }
        const insideDecision = await confirmTool({
          name: 'write_file',
          input: { path: insideFile },
          sessionId: 'smoke-permission',
          sensitivity: 'confirm',
        })
        autoInsideNoCard = insideDecision === true && scheduler.pendingCount === 0
        // 完全权限返回 true，内核会置 approvedByUser；这里直接模拟同一授权形态。
        const written = await tools
          ?.get('write_file')
          ?.execute(
            { path: insideFile, content: 'AURORA_PERMISSION_INSIDE' },
            { sessionId: 'smoke-permission', approvedByUser: true },
          )
        autoInsideWritten =
          written?.isError !== true &&
          (await fs.readFile(insideFile, 'utf8').catch(() => '')).includes(
            'AURORA_PERMISSION_INSIDE',
          )

        // ②b auto 档 + 项目根外：完全权限直接放行、零弹卡，且把文件真的写进去。
        const outsideDecision = await confirmTool({
          name: 'write_file',
          input: { path: outsideFile },
          sessionId: 'smoke-permission',
          sensitivity: 'confirm',
        })
        autoOutsideNoCard = outsideDecision === true && scheduler.pendingCount === 0
        const outsideWrite = await tools
          ?.get('write_file')
          ?.execute(
            { path: outsideFile, content: 'AURORA_PERMISSION_OUTSIDE' },
            { sessionId: 'smoke-permission', approvedByUser: true },
          )
        autoOutsideWritten =
          outsideWrite?.isError !== true &&
          (await fs.readFile(outsideFile, 'utf8').catch(() => '')).includes(
            'AURORA_PERMISSION_OUTSIDE',
          )

        const readOutside = (sessionId = 'smoke-permission') =>
          tools?.get('read_file')?.execute({ path: outsideFile }, { sessionId })
        autoRead = (await readOutside())?.content.includes('AURORA_PERMISSION_OUTSIDE') === true

        const parent = 'smoke-permission-override'
        await bindSmokeProject(parent, 'smoke-perm', projectRoot)
        await sessions!.setPermissionMode(parent, 'readonly')
        const child = await readOutside(parent + '-sub')
        record(
          '只读父会话的子代理可读取项目外文件',
          child?.content.includes('AURORA_PERMISSION_OUTSIDE') === true,
          child?.content ?? '',
        )

        settings.update({ agent: { ...agentBefore, permissionMode: 'readonly' } })
        syncToolRegistries()
        const readOnlyResult = await readOutside()
        record(
          '只读档可跨项目读取但不能写入',
          readOnlyResult?.content.includes('AURORA_PERMISSION_OUTSIDE') === true &&
            !tools?.get('write_file') &&
            !tools?.get('edit_file'),
          readOnlyResult?.content ?? '',
        )

        // ②c confirm 档 + 根内指向根外的链接：判定端机器放行，执行端仍由 realpath 拒绝。
        settings.update({
          agent: { ...agentBefore, permissionMode: 'confirm' },
          advanced: { ...advancedBefore, confirmSensitiveTools: true },
        })
        syncToolRegistries()
        restrictedRead =
          (await readOutside())?.content.includes('AURORA_PERMISSION_OUTSIDE') === true
        const escapeTargetDir = join(userData, 'smoke-escape-target')
        const escapeLink = join(projectRoot, 'escape-link')
        const escapeProbe = join(escapeTargetDir, 'probe.txt')
        let linkCreated = true
        try {
          await fs.mkdir(escapeTargetDir, { recursive: true })
          await fs.rm(escapeProbe, { force: true })
          await fs.rm(escapeLink, { force: true, recursive: true })
          try {
            // junction 不需要管理员；realpath 穿透到目标（file-port.test.ts 实测锚定）
            await fs.symlink(escapeTargetDir, escapeLink, 'junction')
          } catch {
            await fs.symlink(escapeTargetDir, escapeLink, 'dir')
          }
        } catch {
          linkCreated = false
        }
        if (linkCreated) {
          const boundaryDecision = await confirmTool({
            name: 'write_file',
            input: { path: join(escapeLink, 'probe.txt') },
            sessionId: 'smoke-permission',
            sensitivity: 'confirm',
          })
          const boundaryNoCard = scheduler.pendingCount === 0
          const escaped = await tools
            ?.get('write_file')
            ?.execute(
              { path: join(escapeLink, 'probe.txt'), content: 'AURORA_ESCAPE' },
              { sessionId: 'smoke-permission' },
            )
          const escapeBlocked =
            escaped?.isError === true &&
            (await fs.readFile(escapeProbe, 'utf8').catch(() => '')) === ''
          confirmBoundaryOk = boundaryDecision === 'machine' && boundaryNoCard && escapeBlocked
          confirmBoundaryDetail = `machine:${boundaryDecision === 'machine'} noCard:${boundaryNoCard} blocked:${escapeBlocked}`
          await fs.rm(escapeLink, { force: true, recursive: true })
          await fs.rm(escapeTargetDir, { force: true, recursive: true })
        } else {
          confirmBoundaryOk = true
          confirmBoundaryDetail = 'SKIP:建不出link'
        }

        // 收尾：档位与项目都还原
        settings.update({ agent: agentBefore, advanced: advancedBefore, projects: projectsBefore })
        syncToolRegistries()
        detail =
          `readonlyKept=[${readonlyToolNames.join(',')}] ` +
          `autoInside=noCard:${autoInsideNoCard} written:${autoInsideWritten} ` +
          `autoOutside=noCard:${autoOutsideNoCard} written:${autoOutsideWritten} ` +
          `confirmBoundary=${confirmBoundaryDetail}`
      } else {
        detail = 'settings / confirmTool 不可用'
      }
    } catch (error) {
      detail = `异常：${String(error)}`
    }
    record(
      '只读档：写 / 执行类工具不进注册表（含 todo_write），只读工具保留',
      readonlyRemoved && readonlyToolNames.length >= 4,
      detail,
    )
    record(
      'auto 档：项目根内外都直接放行、零弹卡，并且文件真的写入',
      autoInsideNoCard && autoInsideWritten && autoOutsideNoCard && autoOutsideWritten,
      detail,
    )
    record('完全权限可直接读取项目外文件', autoRead, detail)
    record('确认档可直接读取项目外文件', restrictedRead, detail)
    record(
      'confirm 档根内经指向根外的链接写入仍被 realpath 兜底拒绝',
      confirmBoundaryOk,
      `confirmBoundary=${confirmBoundaryDetail}`,
    )
  }

  // 2.4 写前快照与一键回滚（v14，docs/06 §11.8）：走**真实链路** —— 注册表里的 write_file /
  //     edit_file 工具 → file-port 的写前钩子 → 真实快照端口 → 磁盘。
  //     这是"回滚能救回原内容"的端到端证据：单测各自覆盖了端口与端口钩子，
  //     但"工具层带上 snapshot 参数、装配层真的注入了端口"这条链只有整机跑得出来。
  if (smokeSection('2.4')) {
    const snapshotDemoDir = join(userData, 'smoke-snapshot')
    const snapshotDemoFile = join(snapshotDemoDir, 'note.txt')
    let snapshotOnWrite = false
    let contentRestored = false
    let rollbackHasOwnSnapshot = false
    let appendKeepsBefore = false
    let editAlsoSnapshots = false
    let ringKept = -1
    let detail = ''
    try {
      await fs.mkdir(snapshotDemoDir, { recursive: true })
      await fs.writeFile(snapshotDemoFile, 'V1', 'utf8')
      // 快照存储本身不走 file-port、不受边界约束；受约束的是 write_file / edit_file /
      // read_file —— 让它们落在绑定的项目根内，测到的才是快照链路而不是越界拒绝。
      await bindSmokeProject('smoke-snapshot', 'smoke-snapshot', snapshotDemoDir)
      const port = ensureSnapshotPort()
      const write = tools?.get('write_file')
      const edit = tools?.get('edit_file')
      const read = tools?.get('read_file')
      if (write !== undefined && edit !== undefined && desktopDeps !== undefined) {
        // ① write_file（overwrite）→ 写前留底的是 V1，结果文本里回带快照 id
        const first = await write.execute(
          { path: snapshotDemoFile, content: 'V2' },
          { sessionId: 'smoke-snapshot' },
        )
        snapshotOnWrite = (first.content ?? '').includes('已保存快照：')
        await port.flush()
        const listed = await port.list({ path: snapshotDemoFile })

        // ② 回滚到第一份快照 → 磁盘内容回到 V1；③ 回滚自身留下 origin:'rollback'
        const restored = await restoreSnapshot(desktopDeps, port, {
          snapshotId: listed[0]?.id ?? '',
        })
        contentRestored = restored.ok && (await fs.readFile(snapshotDemoFile, 'utf8')) === 'V1'
        await port.flush()
        const afterRestore = await port.list({ path: snapshotDemoFile })
        rollbackHasOwnSnapshot = afterRestore.some((item) => item.origin === 'rollback')

        // ④ append 的快照是**追加前**的内容（V1），且 edit_file 同样留底
        await write.execute(
          { path: snapshotDemoFile, content: '+追加', mode: 'append' },
          { sessionId: 'smoke-snapshot' },
        )
        await port.flush()
        const afterAppend = await port.list({ path: snapshotDemoFile })
        const appended = afterAppend.find((item) => item.mode === 'append')
        if (appended !== undefined) {
          const content = await port.readContent(appended)
          appendKeepsBefore =
            content !== undefined && Buffer.from(content.bytes).toString('utf8') === 'V1'
        }
        // `edit_file` 有"改前必须先读"的守卫：先真的读一次（与生产路径一致）
        await read?.execute({ path: snapshotDemoFile }, { sessionId: 'smoke-snapshot' })
        const edited = await edit.execute(
          { path: snapshotDemoFile, oldString: 'V1', newString: 'V3' },
          { sessionId: 'smoke-snapshot' },
        )
        editAlsoSnapshots = (edited.content ?? '').includes('已保存快照：')

        // ⑤ 环形上限真的生效：同一文件连写 30 次（默认每文件保留 20 份）
        for (let index = 0; index < 30; index += 1) {
          await write.execute(
            { path: snapshotDemoFile, content: `V${index}` },
            { sessionId: 'smoke-snapshot' },
          )
        }
        await port.flush()
        const snapDir = join(snapshotDir, 'smoke-snapshot')
        const snaps = (await fs.readdir(snapDir).catch(() => [] as string[])).filter((name) =>
          name.endsWith('.snap'),
        )
        ringKept = snaps.length
        detail = `listed=${listed.length} restored=${contentRestored} rollback=${rollbackHasOwnSnapshot} append=${appendKeepsBefore} edit=${editAlsoSnapshots} snaps=${ringKept}`
      } else {
        detail = 'tools / deps 不可用'
      }
    } catch (error) {
      detail = `异常：${String(error)}`
    }
    record(
      '写前快照：write_file 结果回带快照 id，且索引里能查到该文件的那一份',
      snapshotOnWrite,
      detail,
    )
    record(
      '一键回滚：内容还原到写前，且回滚自身留下 origin=rollback 的快照（可再撤回）',
      contentRestored && rollbackHasOwnSnapshot,
      detail,
    )
    record(
      'append 的快照是追加前内容；edit_file 同样留底',
      appendKeepsBefore && editAlsoSnapshots,
      detail,
    )
    record(
      `每文件环形保留生效（连写 30 次后 .snap 数 ≤ ${settings?.get().agent.snapshots.keepPerFile ?? 20}）`,
      ringKept >= 0 && ringKept <= (settings?.get().agent.snapshots.keepPerFile ?? 20),
      detail,
    )
  }

  // 2.5 Job 持久化与续跑（v15，docs/06 §4.1）：走**真实链路** —— `kernel.send()` → 真循环 →
  //     真 job 存储 → 磁盘。桩服务按 JOB_LOOP_MARKER 一直要工具，"轮次用尽 → paused"
  //     因此是**确定发生**的，不依赖模型自觉。
  //     v34：轮次上限不再来自设置，这里改用 `AURORA_SMOKE_MAX_ROUNDS` 环境变量压小它
  //     （装配处只在冒烟模式下读），token 预算那一态已随预算一起退役。
  if (smokeSection('2.5')) {
    const jobSession = 'smoke-job'
    let pausedOk = false
    let resumeOk = false
    let singleUserMessage = false
    let cancelOk = false
    let cursorOk = false
    let jobDetail = ''
    // 收窄到局部常量：下面有闭包（事件回调）要引用它们，`let` 的可变绑定会让 TS 丢掉收窄
    const host = agent
    const store = jobStore
    const settingsStore = settings
    const sessionStore = sessions
    /** 等某个会话的请求跑完（done 事件；30s 兜底，避免自测整体挂死） */
    const waitDone = async (sessionId: string): Promise<void> => {
      if (host === undefined) return
      await new Promise<void>((resolve) => {
        const off = host.onEvent((event) => {
          if (event.sessionId !== sessionId || event.type !== 'done') return
          off()
          clearTimeout(timer)
          resolve()
        })
        const timer = setTimeout(() => {
          off()
          resolve()
        }, 30_000)
      })
    }
    try {
      if (
        store !== undefined &&
        settingsStore !== undefined &&
        sessionStore !== undefined &&
        host !== undefined
      ) {
        // 轮次上限由装配处在冒烟模式下读这个变量（见 KernelAgentHost 装配）
        const setMaxRounds = (rounds: number | undefined): void => {
          if (rounds === undefined) delete process.env['AURORA_SMOKE_MAX_ROUNDS']
          else process.env['AURORA_SMOKE_MAX_ROUNDS'] = String(rounds)
        }

        // ① 轮次用尽 → paused + pendingReason='max-rounds'
        setMaxRounds(2)
        const pausedDone = waitDone(jobSession)
        await host.send({ sessionId: jobSession, text: JOB_LOOP_MARKER, origin: 'chat' })
        await pausedDone
        await store.flush()
        const first = (await store.list({ sessionId: jobSession }))[0]
        pausedOk = first?.status === 'paused' && first.pendingReason === 'max-rounds'
        cursorOk = (first?.cursor.nextRound ?? 0) > 0 && (first?.stepsDone.length ?? 0) > 0

        // ② 续跑：跑到 done，且那条用户消息**只有一条**（续跑最容易踩的重复落盘）
        const userBefore = (await sessionStore.get(jobSession)).filter(
          (m) => m.role === 'user',
        ).length
        if (first !== undefined) {
          const resumedDone = waitDone(jobSession)
          await host.send({
            sessionId: jobSession,
            text: first.text,
            origin: 'chat',
            resumeJobId: first.id,
          })
          await resumedDone
          await store.flush()
          const second = await store.get(first.id)
          const userAfter = (await sessionStore.get(jobSession)).filter(
            (m) => m.role === 'user',
          ).length
          resumeOk = second?.status === 'done'
          singleUserMessage = userBefore === 1 && userAfter === 1
        }

        // Cancel as soon as the durable job is running, before the stub can finish the turn.
        setMaxRounds(undefined)
        const cancelSession = 'smoke-job-cancel'
        const cancelRequestId = randomUUID()
        const cancelledDone = waitDone(cancelSession)
        let abortAccepted = false
        const offRunning = host.onEvent((event) => {
          if (
            event.requestId !== cancelRequestId ||
            event.type !== 'job' ||
            event.job.status !== 'running'
          )
            return
          offRunning()
          queueMicrotask(() => {
            abortAccepted = host.abort(cancelRequestId)
          })
        })
        try {
          await host.send({
            requestId: cancelRequestId,
            sessionId: cancelSession,
            text: JOB_LOOP_MARKER,
            origin: 'chat',
          })
          await cancelledDone
        } finally {
          offRunning()
        }
        await store.flush()
        cancelOk =
          abortAccepted && (await store.list({ sessionId: cancelSession }))[0]?.status === 'aborted'

        jobDetail = `paused=${pausedOk} cursor=${cursorOk} resume=${resumeOk} oneUserMsg=${singleUserMessage} cancel=${cancelOk}`
      } else {
        jobDetail = 'jobStore / settings / agent 不可用'
      }
    } catch (error) {
      jobDetail = `异常：${String(error)}`
    } finally {
      // 还原轮次上限：后面的场景（提示条 / 分类 / 重启续跑）不该被 maxRounds=2 影响
      delete process.env['AURORA_SMOKE_MAX_ROUNDS']
    }
    record(
      "Job：轮次用尽落 paused 且 pendingReason='max-rounds'，游标与已完成步骤都已落盘",
      pausedOk && cursorOk,
      jobDetail,
    )
    record(
      'Job 续跑：跑到 done，且会话文件里那条用户消息**只有一条**（不重复落盘）',
      resumeOk && singleUserMessage,
      jobDetail,
    )
    record('Job：取消后状态是 aborted（不是 paused）', cancelOk, jobDetail)
  }

  // 2.5.1 会话删除级联清理 todo（docs/06 §18）：running job 仍拒绝；守卫通过后
  //       主清单与 -sub 清单随会话一起删除，避免固定会话 id 重建后复活旧任务。
  if (smokeSection('2.5.1')) {
    const sessionId = 'smoke-delete-todo'
    const jobId = 'job-smoke-delete-todo'
    let guardOk = false
    let cascadeOk = false
    let detail = ''
    const sessionStore = sessions
    const store = jobStore
    const todos = todoPort
    const deps = desktopDeps
    try {
      if (
        sessionStore !== undefined &&
        store !== undefined &&
        todos !== undefined &&
        deps !== undefined
      ) {
        const now = new Date().toISOString()
        await sessionStore.append(sessionId, { role: 'user', content: '删除会话 Todo 级联测试' })
        await todos.write(sessionId, [{ id: 't1', content: '主任务', status: 'in_progress' }])
        await todos.write(`${sessionId}-sub`, [
          { id: 't1', content: '子代理任务', status: 'pending' },
        ])
        await todos.flush()
        await store.create({
          id: jobId,
          sessionId,
          status: 'running',
          origin: 'chat',
          text: '删除会话 Todo 级联测试',
          round: 0,
          maxRounds: 8,
          stepsDone: [],
          todos: [],
          cursor: { nextRound: 0 },
          budget: { usedTokens: 0 },
          createdAt: now,
          updatedAt: now,
        })

        const blocked = await deleteSessionState(deps, sessionId)
        guardOk =
          !blocked.ok &&
          (await todos.read(sessionId)).length > 0 &&
          (await sessionStore.get(sessionId)).length > 0

        await store.update(jobId, {
          status: 'aborted',
          pendingReason: 'aborted',
          updatedAt: new Date().toISOString(),
        })
        const deleted = await deleteSessionState(deps, sessionId)
        await sessionStore.flush()
        await todos.flush()
        cascadeOk =
          deleted.ok &&
          !existsSync(join(userData, 'sessions', `${sessionId}.json`)) &&
          !existsSync(join(todos.directory, `${sessionId}.json`)) &&
          !existsSync(join(todos.directory, `${sessionId}-sub.json`)) &&
          !(await sessionStore.listSessions()).includes(sessionId) &&
          (await todos.read(sessionId)).length === 0
        detail = `guard=${guardOk} cascade=${cascadeOk} result=${deleted.ok ? 'ok' : deleted.message}`
      } else {
        detail = 'sessionStore / jobStore / todoPort / desktopDeps 不可用'
      }
    } catch (error) {
      detail = `异常：${String(error)}`
    }
    record('会话删除：running job 仍拒绝，且不会提前清掉 todo', guardOk, detail)
    record('会话删除：守卫通过后级联清理主 todo 与 -sub todo', cascadeOk, detail)
  }

  // 2.6 跨特性集成（step 5）：把四步串成一条链 —— 选项目 → 设权限档 → Agent 真的写文件（留快照）
  //     → 只读档写不动 → 一键回滚。每条断言都必须能回答"这个特性坏了它会失败吗"：
  //     于是写文件走**真实桩驱动**（标记之后那一行是目标路径），而不是直接调工具注册表。
  if (smokeSection('2.6')) {
    const outerMarker = 'AURORA_AGENTS_OUTER_MARKER'
    const innerMarker = 'AURORA_AGENTS_INNER_MARKER'
    let scopeOk = false
    let autoOk = false
    let readonlyOk = false
    let rollbackOk = false
    let eventsOk = false
    let changesOk = false
    let noticeOk = false
    /** 本次观察到的所有事件类型（用于"白名单没被放宽"的断言） */
    const seenTypes = new Set<string>()
    let integrationDetail = ''
    /** 等一个异步旁路结果（轮终汇总 / 任务完成提醒都是 job done 之后异步产出的） */
    const waitForSmoke = async (predicate: () => boolean, timeoutMs = 5000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate()) return true
        await new Promise<void>((resolve) => setTimeout(resolve, 50))
      }
      return predicate()
    }
    /** 等某个会话的请求跑完（done 事件；30s 兜底，避免自测整体挂死） */
    const waitForSessionDone = async (
      h: NonNullable<typeof agent>,
      sessionId: string,
    ): Promise<void> => {
      await new Promise<void>((resolve) => {
        const off = h.onEvent((event) => {
          if (event.sessionId !== sessionId || event.type !== 'done') return
          off()
          resolve()
        })
        setTimeout(() => {
          off()
          resolve()
        }, 30_000)
      })
    }
    try {
      const host = agent
      const snapshotStore = ensureSnapshotPort()
      const projectRoot = join(userData, 'smoke-integration-project')
      const target = join(projectRoot, 'note.txt')
      const readonlyTarget = join(projectRoot, 'blocked.txt')
      const previousProjects = settings?.get().projects
      const previousAgent = settings?.get().agent
      const projectId = 'smoke-integration'
      if (
        host !== undefined &&
        settings !== undefined &&
        desktopDeps !== undefined &&
        previousProjects !== undefined &&
        previousAgent !== undefined
      ) {
        // AGENTS.md 两层：项目根里的必须进提示词，**项目根的父目录**里的绝不能进
        // （收集范围是"项目根 → 当前工作目录"，父目录的内容漏进来就是边界破了）
        await fs.mkdir(projectRoot, { recursive: true })
        await fs.writeFile(join(projectRoot, 'AGENTS.md'), `# 项目内约定\n${innerMarker}\n`, 'utf8')
        await fs.writeFile(join(userData, 'AGENTS.md'), `# 项目外约定\n${outerMarker}\n`, 'utf8')
        await fs.writeFile(target, 'ORIGINAL', 'utf8')
        await fs.writeFile(readonlyTarget, 'UNTOUCHED', 'utf8')

        const off = host.onEvent((event) => seenTypes.add(event.type))
        settings.update({
          projects: {
            ...previousProjects,
            list: [{ id: projectId, name: '集成自测项目', root: projectRoot }],
          },
        })
        // 一轮工具就够：第 0 轮写文件、第 1 轮收尾。轮次上限走冒烟环境变量（v34 起不是设置项）
        process.env['AURORA_SMOKE_MAX_ROUNDS'] = '2'
        // 会话绑定（v17 口径）：项目边界与 AGENTS.md 注入都按**会话**解析根，
        // 只设全局 current 落不到夹具根上 —— 断言会退化成"越界拒绝"。
        await bindSmokeProject('smoke-integration', projectId, projectRoot)

        // ① auto 档：根内写文件**不弹卡**、真的落盘、并且留下了快照
        settings.update({
          agent: {
            ...settings.get().agent,
            permissionMode: 'auto',
            tools: settings.get().agent.tools,
          },
        })
        const beforeSnapshots = await snapshotStore.list({ path: target })
        const beforeRequests = stub.getRecordedRequests().length
        const autoSend = await host.send({
          sessionId: 'smoke-integration',
          text: `${WRITE_FILE_MARKER}\n${target}`,
          origin: 'chat',
        })
        await waitForSessionDone(host, 'smoke-integration')
        // 轮终汇总在 job 落 done 之后异步产出：等它出现再断言（与排障时"点开卡片才看到"同一条链）
        const turnReady = await waitForSmoke(() =>
          smokeTurnChanges.some((payload) => payload.requestId === autoSend.requestId),
        )
        const turnPayload = smokeTurnChanges.find((entry) => entry.requestId === autoSend.requestId)
        const changed = turnPayload?.files.find((file) => file.path === target)
        changesOk =
          turnReady &&
          turnPayload?.sessionId === 'smoke-integration' &&
          changed?.status === 'modified' &&
          changed.added === 1 &&
          changed.removed === 1
        const noticeReady = await waitForSmoke(() =>
          smokeTaskNotices.some((notice) => notice.sessionId === 'smoke-integration'),
        )
        const notice = smokeTaskNotices.find((entry) => entry.sessionId === 'smoke-integration')
        noticeOk =
          noticeReady &&
          notice?.title === '任务完成' &&
          (notice.body.includes('改动 1 个文件') || notice.body.includes('本次任务已完成'))
        await snapshotStore.flush()
        const prompt = stub
          .getRecordedRequests()
          .slice(beforeRequests)
          .find((item) => !item.classify && !item.subagent)?.systemPrompt
        scopeOk =
          (prompt ?? '').includes(innerMarker) &&
          (prompt ?? '').includes('## 项目约定') &&
          !(prompt ?? '').includes(outerMarker)
        const written = await fs.readFile(target, 'utf8').catch(() => '')
        const afterSnapshots = await snapshotStore.list({ path: target })
        autoOk =
          written === WRITE_FILE_CONTENT &&
          (proactiveScheduler?.pendingCount ?? 0) === 0 &&
          afterSnapshots.length > beforeSnapshots.length

        // ③ readonly 档：同一条提问，工具不在清单 → 写不进去（文件内容一字未变）
        settings.update({
          agent: {
            ...settings.get().agent,
            permissionMode: 'readonly',
            tools: settings.get().agent.tools,
          },
        })
        await host.send({
          sessionId: 'smoke-integration',
          text: `${WRITE_FILE_MARKER}\n${readonlyTarget}`,
          origin: 'chat',
        })
        await waitForSessionDone(host, 'smoke-integration')
        const blockedContent = await fs.readFile(readonlyTarget, 'utf8').catch(() => '')
        // 判据挂在 `autoOk` 上：只读档"写不动"只有在**同一链路在 auto 档下确实写得动**的
        // 前提下才有证明力。否则这条是空真 —— 文件从头到尾没被碰过（因为 auto 那段就没写成）
        // 时 `blockedContent === 'UNTOUCHED'` 照样成立，它在 2026-09-30 之后就一直这么"假绿"着。
        readonlyOk = autoOk && blockedContent === 'UNTOUCHED'

        // ⑤ 回滚：把 ① 里的写操作撤回，且回滚自身留下 origin:'rollback' 的快照
        const first = afterSnapshots[0]
        if (first !== undefined) {
          const restored = await restoreSnapshot(desktopDeps, snapshotStore, {
            snapshotId: first.id,
          })
          await snapshotStore.flush()
          const backContent = await fs.readFile(target, 'utf8').catch(() => '')
          const afterRollback = await snapshotStore.list({ path: target })
          rollbackOk =
            restored.ok &&
            backContent === 'ORIGINAL' &&
            afterRollback.some((item) => item.origin === 'rollback')
        }

        // ⑥ 事件白名单：本轮新增的 `job` 必须在其中，且断言不是"任意类型都算过"
        const allowed = new Set([
          'queued',
          'user-message',
          'reasoning',
          'text',
          'tool',
          'subagent',
          'usage',
          'job',
          'done',
          'error',
        ])
        const unknown = [...seenTypes].filter((type) => !allowed.has(type))
        eventsOk = seenTypes.has('job') && unknown.length === 0

        off()
        settings.update({
          projects: { ...settings.get().projects, list: [] },
          agent: { ...settings.get().agent, permissionMode: 'confirm' },
        })
        // 还原冒烟期间压小的轮次上限（v34 起它走环境变量，不再是设置）
        delete process.env['AURORA_SMOKE_MAX_ROUNDS']
        integrationDetail = `scope=${scopeOk} auto=${autoOk} readonly=${readonlyOk} rollback=${rollbackOk} changes=${changesOk} notice=${noticeOk} events=[${[...seenTypes].join(',')}] unknown=[${unknown.join(',')}]`
      } else {
        integrationDetail = 'settings / agent / deps 不可用'
      }
    } catch (error) {
      integrationDetail = `异常：${String(error)}`
    }
    record(
      '集成①：项目根的 AGENTS.md 进了请求体，**项目根父目录**的没进（收集边界没破）',
      scopeOk,
      integrationDetail,
    )
    record(
      '集成②：auto 档根内写文件 —— 不弹确认卡、内容真的落盘、并留下快照',
      autoOk,
      integrationDetail,
    )
    record(
      '集成③：只读档同一条提问写不动文件（工具不在清单，内容一字未变）',
      readonlyOk,
      integrationDetail,
    )
    record(
      "集成⑤：一键回滚把内容还原，且新增一条 origin:'rollback' 的快照",
      rollbackOk,
      integrationDetail,
    )
    record(
      '集成⑥：事件类型白名单含本轮新增的 job，且没有放宽到"任意类型"',
      eventsOk,
      integrationDetail,
    )
    record('集成⑦：轮终改动汇总带上了真实写过的文件与 +/- 行数', changesOk, integrationDetail)
    record('集成⑧：正常收敛后组装「任务完成」提醒并带会话归属', noticeOk, integrationDetail)
  }

  // 2.7 给"第二次启动"留一条 paused 的 job（step 5 的跨进程续跑验证前置）：
  //     轮次用尽 + 关掉自动续轮 + 这里**不**续跑 → 它就停在这个工作区里等下一次启动。
  //     跨进程证据的另一半在 `runResumePhase`（`AURORA_SMOKE_PHASE=resume`）。
  if (smokeSection('2.7')) {
    let prepared = false
    let detail = ''
    try {
      const host = agent
      const store = jobStore
      const sessionStore = sessions
      if (host !== undefined && store !== undefined && sessionStore !== undefined) {
        const sessionId = 'smoke-job-restart'
        // 轮次上限压到 2（v34 起走冒烟环境变量，不再是设置项）：让桩服务确定在第 2 轮停下
        process.env['AURORA_SMOKE_MAX_ROUNDS'] = '2'
        const paused = new Promise<void>((resolve) => {
          const off = host.onEvent((event) => {
            if (event.sessionId !== sessionId || event.type !== 'done') return
            off()
            clearTimeout(timer)
            resolve()
          })
          const timer = setTimeout(() => {
            off()
            resolve()
          }, 30_000)
        })
        try {
          await host.send({ sessionId, text: JOB_LOOP_MARKER, origin: 'chat' })
          await paused
          // Smoke exits via app.exit(), so the production quit handler cannot flush either store.
          await Promise.all([store.flush(), sessionStore.flush()])
          const job = (await store.list({ sessionId }))[0]
          const jobOnDisk = existsSync(join(userData, 'jobs', `${sessionId}.json`))
          const sessionOnDisk = existsSync(join(userData, 'sessions', `${sessionId}.jsonl`))
          const users = (await sessionStore.get(sessionId)).filter(({ role }) => role === 'user')
          prepared =
            job?.status === 'paused' &&
            job.cursor.nextRound > 0 &&
            jobOnDisk &&
            sessionOnDisk &&
            users.length === 1
          detail = `status=${job?.status ?? '-'} cursor=${job?.cursor.nextRound ?? -1} steps=${job?.stepsDone.length ?? -1} job=${jobOnDisk} session=${sessionOnDisk} users=${users.length}`
        } finally {
          delete process.env['AURORA_SMOKE_MAX_ROUNDS']
        }
      } else {
        detail = 'agent / jobStore / sessions 不可用'
      }
    } catch (error) {
      detail = `异常：${String(error)}`
    }
    record('为第二次启动留下一条 paused 的 job（重启续跑验证的前置）', prepared, detail)
  }

  // 3. 提示条两态：断言**真实 BrowserWindow + 原生 shape**（不只状态机）。
  //    纯函数由 edge-bar-geometry.test.ts 覆盖；这里证明稳定宿主只换 shape，
  //    两态切换不会触发布局跳动，且收起态没有不可见的鼠标遮挡区（docs/07 §2.2）。
  //
  //    注意：Windows 的 `getBounds()` / `getShape()` 会带 DPI 或平台 inset 舍入，
  //    因此这里断言**不变量 + 容差**，而不是精确相等。
  if (smokeSection('3')) {
    const near = (a: number, b: number, tolerance: number): boolean => Math.abs(a - b) <= tolerance
    const workArea = screen.getPrimaryDisplay().workArea
    const rightEdge = workArea.x + workArea.width
    // 2026-10-11：两态 shape 都是**多块**（圆角用 1px 阶梯近似成原生区域，DWM 材质按窗口区域
    // 裁剪，见 edge-bar-geometry.ts 的 roundLeftCorners），因此这里一律量**并集**、不取第 0 块。
    const union = (rects: readonly { x: number; y: number; width: number; height: number }[]) => ({
      left: Math.min(...rects.map((r) => r.x)),
      top: Math.min(...rects.map((r) => r.y)),
      right: Math.max(...rects.map((r) => r.x + r.width)),
      bottom: Math.max(...rects.map((r) => r.y + r.height)),
    })
    windows?.setEdgeBarExpanded(false)
    const barCollapsed = windows?.getBounds('edge-bar')
    const collapsedRects = windows?.getEdgeBarShape() ?? []
    const collapsedUnion = union(collapsedRects)
    windows?.setEdgeBarExpanded(true)
    const barExpanded = windows?.getBounds('edge-bar')
    const expandedRects = windows?.getEdgeBarShape() ?? []
    const expandedUnion = union(expandedRects)
    windows?.setEdgeBarExpanded(false)
    const barBack = windows?.getBounds('edge-bar')
    const backRects = windows?.getEdgeBarShape() ?? []
    const backUnion = union(backRects)
    record(
      '提示条收起态只暴露贴右缘且垂直居中的 8×200px shape',
      barCollapsed !== undefined &&
        near(collapsedUnion.right - collapsedUnion.left, EDGE_BAR_WIDTHS.collapsed, 1) &&
        near(collapsedUnion.bottom - collapsedUnion.top, 200, 1) &&
        near(collapsedUnion.top, (barCollapsed.height - 200) / 2, 1) &&
        near(collapsedUnion.left, barCollapsed.width - EDGE_BAR_WIDTHS.collapsed, 1) &&
        near(barCollapsed.x + barCollapsed.width, rightEdge, 4),
      JSON.stringify({ bounds: barCollapsed, union: collapsedUnion, count: collapsedRects.length }),
    )
    record(
      '提示条展开只换 shape：宿主几何不变，展开 shape 铺满面板列 + 竖条（并集贴满整窗）',
      barCollapsed !== undefined &&
        barExpanded !== undefined &&
        near(barExpanded.x, barCollapsed.x, 2) &&
        near(barExpanded.y, barCollapsed.y, 2) &&
        near(barExpanded.width, barCollapsed.width, 2) &&
        near(barExpanded.height, barCollapsed.height, 2) &&
        expandedRects.length > 2 &&
        near(expandedUnion.left, 0, 1) &&
        near(expandedUnion.top, 0, 1) &&
        near(expandedUnion.right, barExpanded.width, 1) &&
        near(expandedUnion.bottom, barExpanded.height, 1),
      JSON.stringify({
        bounds: barExpanded,
        shape: expandedRects.slice(0, 3),
        count: expandedRects.length,
      }),
    )
    record(
      '提示条展开态占满工作区高度（面板按钮不会被挤出可视区）',
      barExpanded !== undefined &&
        barExpanded.height >= workArea.height - 2 * 24 - 6 &&
        barExpanded.height <= workArea.height,
      barExpanded !== undefined ? `height=${barExpanded.height}, workArea=${workArea.height}` : '',
    )
    record(
      '提示条展开 shape 的首块被圆角内缩、收起后重新收成 8×200px',
      (expandedRects[0]?.x ?? 0) > 0 &&
        near(backUnion.right - backUnion.left, EDGE_BAR_WIDTHS.collapsed, 1) &&
        near(backUnion.bottom - backUnion.top, 200, 1),
      JSON.stringify({ firstExpanded: expandedRects[0], backUnion }),
    )
    record(
      '提示条收起后宿主仍稳定且可见 shape 回到初始档位（往返幂等）',
      barBack !== undefined &&
        barCollapsed !== undefined &&
        near(barBack.x, barCollapsed.x, 2) &&
        near(barBack.y, barCollapsed.y, 2) &&
        near(barBack.width, barCollapsed.width, 2) &&
        near(barBack.height, barCollapsed.height, 2) &&
        // 宿主宽度会被 Electron 的透明 inset 抖动 ±2px，因此断言「相对宿主右缘的关系」而不是绝对 x
        near(backUnion.right, barBack.width, 2) &&
        near(backUnion.right - backUnion.left, EDGE_BAR_WIDTHS.collapsed, 1) &&
        near(backUnion.top, (barBack.height - 200) / 2, 1) &&
        near(backUnion.bottom - backUnion.top, 200, 1),
      JSON.stringify({ before: barCollapsed, after: barBack, union: backUnion }),
    )
    const nativeEdge = BrowserWindow.getAllWindows().find(
      (win) => win.getTitle() === 'Aurora 提示条',
    )
    const edgeTopBefore = nativeEdge?.isAlwaysOnTop() === true
    nativeEdge?.setAlwaysOnTop(false)
    const edgeTopRestored = windows?.reassertEdgeBarTopForDiagnostics() === true
    record(
      '提示条置顶丢失后可立即恢复为 screen-saver 置顶',
      edgeTopBefore && edgeTopRestored && nativeEdge?.isAlwaysOnTop() === true,
      JSON.stringify({
        before: edgeTopBefore,
        restored: edgeTopRestored,
        nativeAfter: nativeEdge?.isAlwaysOnTop() ?? null,
      }),
    )

    const automationEditorState = await windows?.showWithPayload(
      'automation',
      IPC.automation.windowRequest,
      {
        requestId: 'smoke-automation-editor',
        view: 'editor',
        mode: 'normal',
      },
    )
    await windows?.whenLoaded('automation')
    const firstAutomationWindow = BrowserWindow.getAllWindows().find(
      (win) => win.getTitle() === 'Aurora 自动化',
    )
    const automationEditorVisible = automationEditorState?.visible['automation'] === true
    const automationHistoryState = await windows?.showWithPayload(
      'automation',
      IPC.automation.windowRequest,
      {
        requestId: 'smoke-automation-history',
        view: 'history',
        mode: 'agent',
      },
    )
    const automationWindows = BrowserWindow.getAllWindows().filter(
      (win) => win.getTitle() === 'Aurora 自动化',
    )
    const automationReused =
      firstAutomationWindow !== undefined &&
      automationWindows.length === 1 &&
      automationWindows[0] === firstAutomationWindow
    windows?.hide('automation')
    const automationHidden = windows?.getState().visible['automation'] !== true
    record(
      '自动化详情窗口单例复用，可依次切换编辑器 / 历史并在关闭后隐藏',
      automationEditorVisible &&
        automationHistoryState?.visible['automation'] === true &&
        automationReused &&
        automationHidden,
      JSON.stringify({
        editorVisible: automationEditorVisible,
        historyVisible: automationHistoryState?.visible['automation'] === true,
        windowCount: automationWindows.length,
        reused: automationReused,
        hidden: automationHidden,
      }),
    )

    windows?.ensure('chat')
    const nativeChat = BrowserWindow.getAllWindows().find((win) => win.getTitle() === 'Aurora 对话')
    const nativeBeforeMaximize = windows?.usesNativeGlass('chat') === true
    const boundsBeforeMaximize = windows?.getBounds('chat')
    windows?.toggleMaximize('chat')
    await new Promise((resolve) => setTimeout(resolve, 350))
    const maximizedState = windows?.getState().maximized ?? {}
    const maximized = maximizedState.chat === true
    const nativeWhileMaximized = windows?.usesNativeGlass('chat') === true
    const nativeMaximized = nativeChat?.isMaximized() === true
    windows?.toggleMaximize('chat')
    await new Promise((resolve) => setTimeout(resolve, 350))
    const nativeAfterRestore = windows?.usesNativeGlass('chat') === true
    const restoredMaximized = windows?.getState().maximized?.chat === true
    const boundsAfterRestore = windows?.getBounds('chat')
    const restoredGeometry =
      boundsBeforeMaximize !== undefined &&
      boundsAfterRestore !== undefined &&
      near(boundsAfterRestore.x, boundsBeforeMaximize.x, 8) &&
      near(boundsAfterRestore.y, boundsBeforeMaximize.y, 8) &&
      near(boundsAfterRestore.width, boundsBeforeMaximize.width, 8) &&
      near(boundsAfterRestore.height, boundsBeforeMaximize.height, 8)
    record(
      '毛玻璃窗口使用系统最大化，还原后仍保持 Acrylic',
      nativeBeforeMaximize &&
        maximized &&
        nativeMaximized &&
        nativeWhileMaximized &&
        nativeAfterRestore &&
        restoredMaximized !== true &&
        restoredGeometry,
      JSON.stringify({
        nativeBeforeMaximize,
        maximized,
        nativeMaximized,
        nativeWhileMaximized,
        nativeAfterRestore,
        restoredMaximized,
        restoredGeometry,
        boundsBeforeMaximize,
        boundsAfterRestore,
      }),
    )

    // 拖动区双击 / Win+↑ 直接触发原生 maximize，也必须保持原生最大化语义与材质。
    if (nativeChat !== undefined) {
      nativeChat.maximize()
      await new Promise((resolve) => setTimeout(resolve, 350))
      const nativeEntryMaximized = windows?.getState().maximized?.chat === true
      const nativeEntryStayedNative = nativeChat.isMaximized() === true
      windows?.toggleMaximize('chat')
      await new Promise((resolve) => setTimeout(resolve, 350))
      const nativeRestoreBounds = windows?.getBounds('chat')
      const nativeEntryRestored =
        nativeRestoreBounds !== undefined &&
        boundsBeforeMaximize !== undefined &&
        near(nativeRestoreBounds.x, boundsBeforeMaximize.x, 8) &&
        near(nativeRestoreBounds.y, boundsBeforeMaximize.y, 8) &&
        near(nativeRestoreBounds.width, boundsBeforeMaximize.width, 8) &&
        near(nativeRestoreBounds.height, boundsBeforeMaximize.height, 8)
      record(
        '原生 maximize 入口保持系统最大化语义，关闭后还原几何',
        nativeEntryMaximized &&
          nativeEntryStayedNative &&
          windows?.usesNativeGlass('chat') === true &&
          nativeEntryRestored,
        JSON.stringify({
          nativeEntryMaximized,
          nativeEntryStayedNative,
          nativeGlassAfterRestore: windows?.usesNativeGlass('chat') === true,
          nativeEntryRestored,
          boundsAfterNativeEntryRestore: windows?.getBounds('chat'),
        }),
      )
    }
  }

  // 4. 电脑操控工具（docs/06 §11）：用**真实的 Windows 进程与文件系统**证明
  //    「模型真的能操控电脑」这条链路在主进程装配下是通的。
  //
  //    这里断言的是**已装配**的清单而不是 `COMPUTER_TOOL_NAMES` 全量：后者是「开关要认的名字」，
  //    它的元素要等对应工具真正被创建出来才算数（当前 15 个全部交付，两处一致但仍显式列出）。
  //    显式列出而不写死长度：新增工具时同步加名字，断言仍是逐条精确的。
  const SMOKE_IMPLEMENTED_TOOLS = [
    'run_command',
    'read_file',
    'write_file',
    'edit_file',
    'office_read',
    'office_help',
    'office_create',
    'office_edit',
    'office_render',
    'office_pdf',
    'office_raw_edit',
    'list_dir',
    'open_path',
    'grep',
    'glob',
  ] as const
  if (smokeSection('4')) {
    const names = tools ? tools.list().map((tool) => tool.name) : []
    const missing = SMOKE_IMPLEMENTED_TOOLS.filter((name) => !names.includes(name))
    record(
      `电脑操控工具已注册（${SMOKE_IMPLEMENTED_TOOLS.length} 个）`,
      missing.length === 0,
      `names=${names.join(',')}${missing.length === 0 ? '' : ` missing=${missing.join(',')}`}`,
    )

    // 敏感级直接钉住 step 1 文档里写的值：这几个工具的每一次调用都必须弹确认卡片
    const runCommand = tools?.get('run_command')
    const writeFile = tools?.get('write_file')
    const editFile = tools?.get('edit_file')
    const readFile = tools?.get('read_file')
    const officeRead = tools?.get('office_read')
    const officeHelp = tools?.get('office_help')
    const officeCreate = tools?.get('office_create')
    const officeEdit = tools?.get('office_edit')
    const officeRender = tools?.get('office_render')
    const officePdf = tools?.get('office_pdf')
    const officeRawEdit = tools?.get('office_raw_edit')
    const grep = tools?.get('grep')
    const glob = tools?.get('glob')
    record(
      '敏感级与文档一致（写类 Office / PDF / raw = confirm，read/help/render = safe）',
      runCommand?.sensitivity === 'confirm' &&
        writeFile?.sensitivity === 'confirm' &&
        editFile?.sensitivity === 'confirm' &&
        officeCreate?.sensitivity === 'confirm' &&
        officeEdit?.sensitivity === 'confirm' &&
        officePdf?.sensitivity === 'confirm' &&
        officeRawEdit?.sensitivity === 'confirm' &&
        readFile?.sensitivity === 'safe' &&
        officeRead?.sensitivity === 'safe' &&
        officeHelp?.sensitivity === 'safe' &&
        officeRender?.sensitivity === 'safe' &&
        grep?.sensitivity === 'safe' &&
        glob?.sensitivity === 'safe',
      `office_create=${officeCreate?.sensitivity ?? 'missing'} office_edit=${officeEdit?.sensitivity ?? 'missing'} office_pdf=${officePdf?.sensitivity ?? 'missing'} office_raw_edit=${officeRawEdit?.sensitivity ?? 'missing'} office_read=${officeRead?.sensitivity ?? 'missing'} office_help=${officeHelp?.sensitivity ?? 'missing'} office_render=${officeRender?.sensitivity ?? 'missing'}`,
    )

    // 真实执行一条命令并读回产物。
    // 注 1：这里**直接调 `execute` 而不走确认链路** —— 自测下没有渲染层点击确认，
    //       走状态机会白等 60s 然后被拒；确认链路本身已由 `proactive.test.ts` 与既有 smoke 覆盖。
    // 注 2：产物写在**专用空目录**里，而不是直接丢进 `%TEMP%`：`list_dir` 的默认上限是 200 条
    //       且目录排在文件前面，系统临时目录里有上千个子目录时文件会被整段截掉 ——
    //       那会变成"断言永远失败"，而不是"功能坏了"。
    const probeDir = join(tmpdir(), `aurora-smoke-tools-${Date.now()}`)
    const probeFile = join(probeDir, 'aurora-ctrl-ok.txt')
    let executed = false
    let readBackOk = false
    let listedOk = false
    let officeOk = false
    let officeDetail = ''
    let commandDetail = ''
    try {
      await fs.mkdir(probeDir, { recursive: true })
      // 探针目录即本段的"临时项目根"：文件类工具的边界按会话解析，未绑定会话恒落
      // Agent 空间（桌面\Aurora），%TEMP% 下的探针会被整片拒掉 —— 那测到的就不是
      //「工具能不能用」而是「越界拒绝」了。
      await bindSmokeProject('smoke', 'smoke-tools', probeDir)
      const command = await runCommand?.execute(
        {
          // PowerShell 单引号字面量里的单引号要写成两个：路径来自 tmpdir()，正常不会含引号，
          // 但拼接前先转义，免得将来换成用户可控路径时这里变成一个注入点。
          command: `Set-Content -LiteralPath '${probeFile.replace(/'/g, "''")}' -Value AURORA_CTRL_OK -Encoding UTF8`,
        },
        { sessionId: 'smoke', origin: 'chat', confirmation: 'machine' },
      )
      executed = command !== undefined && command.isError !== true
      commandDetail = command === undefined ? 'run_command 未注册' : command.content.slice(0, 80)

      const readBack = await readFile?.execute({ path: probeFile }, { sessionId: 'smoke' })
      readBackOk = readBack !== undefined && readBack.content.includes('AURORA_CTRL_OK')

      const listed = await tools
        ?.get('list_dir')
        ?.execute({ path: probeDir }, { sessionId: 'smoke' })
      listedOk =
        listed !== undefined &&
        listed.isError !== true &&
        listed.content.includes(basename(probeFile))
      if (!listedOk && listed !== undefined) commandDetail = listed.content.slice(0, 120)

      const officeFile = join(probeDir, 'aurora-office-smoke.docx')
      const created = await officeCreate?.execute(
        {
          path: officeFile,
          format: 'docx',
          commands: [
            {
              command: 'add',
              parent: '/body',
              type: 'paragraph',
              props: { text: 'AURORA_OFFICE_OK' },
            },
          ],
        },
        { sessionId: 'smoke' },
      )
      const officeReadBack = await officeRead?.execute(
        { path: officeFile, mode: 'text' },
        { sessionId: 'smoke' },
      )
      const officeEdited = await officeEdit?.execute(
        {
          path: officeFile,
          overwrite: true,
          commands: [
            {
              command: 'set',
              path: '/',
              props: { find: 'AURORA_OFFICE_OK', replace: 'AURORA_OFFICE_EDITED' },
            },
          ],
        },
        { sessionId: 'smoke' },
      )
      const officeRendered = await officeRender?.execute(
        { path: officeFile, mode: 'screenshot', pageStart: 1, pageEnd: 1, maxPages: 1 },
        { sessionId: 'smoke' },
      )
      const pdfPath = join(probeDir, 'aurora-office-smoke.pdf')
      const officePdfResult = await officePdf?.execute(
        { path: officeFile, outputPath: pdfPath },
        { sessionId: 'smoke' },
      )
      officeOk =
        created !== undefined &&
        created.isError !== true &&
        officeReadBack !== undefined &&
        officeReadBack.isError !== true &&
        officeReadBack.content.includes('AURORA_OFFICE_OK') &&
        officeEdited !== undefined &&
        officeEdited.isError !== true &&
        officeRendered !== undefined &&
        officeRendered.isError !== true &&
        (officeRendered.images?.length ?? 0) > 0 &&
        officePdfResult !== undefined &&
        officePdfResult.isError !== true &&
        existsSync(pdfPath)
      officeDetail =
        officePdfResult?.content.slice(0, 140) ??
        officeEdited?.content.slice(0, 140) ??
        created?.content.slice(0, 140) ??
        ''
    } catch (error) {
      commandDetail = `异常：${String(error)}`
    }

    record(
      '真实执行 run_command 后 read_file 能读回产物',
      executed && readBackOk,
      `exit=${executed ? 'ok' : 'fail'} readBack=${readBackOk ? 'ok' : 'fail'} file=${probeFile}`,
    )
    record('list_dir 能在该目录看到刚写入的文件', listedOk, commandDetail)
    record('Office 专用工具在真实 worker 中创建、读取并另存编辑', officeOk, officeDetail)
    await fs.rm(probeDir, { recursive: true, force: true }).catch(() => undefined)

    // 4.1 搜索层（docs/06 §11.5）：`glob` 按名字找、`grep` 按内容找，都走真实文件系统。
    //     两层子目录 + 一个 node_modules 里的同名文件，用来同时证明「递归」与「忽略目录」。
    let globOk = false
    let grepOk = false
    let grepIgnoredOk = false
    let searchDetail = ''
    const searchDir = join(tmpdir(), `aurora-smoke-search-${Date.now()}`)
    try {
      await fs.mkdir(join(searchDir, 'src', 'deep'), { recursive: true })
      // 复用同一个项目 id 改绑到搜索目录（`bindSmokeProject` 会替换同 id 的旧项）。
      await bindSmokeProject('smoke', 'smoke-tools', searchDir)
      await fs.mkdir(join(searchDir, 'node_modules', 'pkg'), { recursive: true })
      await fs.writeFile(
        join(searchDir, 'src', 'deep', 'marker.txt'),
        'first\nAURORA_GREP_OK\n',
        'utf8',
      )
      await fs.writeFile(
        join(searchDir, 'node_modules', 'pkg', 'skipped.txt'),
        'AURORA_GREP_OK\n',
        'utf8',
      )

      const globbed = await tools
        ?.get('glob')
        ?.execute({ path: searchDir, pattern: '**/*.txt' }, { sessionId: 'smoke' })
      const globText = globbed?.content ?? ''
      globOk =
        globbed !== undefined &&
        globbed.isError !== true &&
        globText.includes('src/deep/marker.txt') &&
        // 忽略目录整棵子树跳过：node_modules 里的文件不该出现在结果里
        !globText.includes('skipped.txt')

      const grepped = await tools
        ?.get('grep')
        ?.execute({ path: searchDir, pattern: 'AURORA_GREP_OK' }, { sessionId: 'smoke' })
      const grepText = grepped?.content ?? ''
      // 命中行格式是 `<相对路径>:<行号>: <内容>`，行号 1 起始（marker.txt 的命中在第 2 行）
      // 负对照（"没扫 node_modules"）必须建立在**调用真的成功**之上：grep 失败时返回的是
      // 错误文案，里面当然不含 `skipped.txt` —— 那样 `grepIgnoredOk` 恒真，这半条断言
      // 等于没跑（2026-09-30 起 grep 被边界拒绝，它就是靠这个空真一直报 ok 的）。
      const grepSucceeded = grepped !== undefined && grepped.isError !== true
      grepOk = grepSucceeded && grepText.includes('src/deep/marker.txt:2: AURORA_GREP_OK')
      grepIgnoredOk = grepSucceeded && !grepText.includes('skipped.txt')
      searchDetail = globText.slice(0, 100)
    } catch (error) {
      searchDetail = `异常：${String(error)}`
    }
    record('glob 递归找到嵌套文件（正斜杠相对路径）且不扫 node_modules', globOk, searchDetail)
    record(
      'grep 命中行带「相对路径:行号」且不扫 node_modules',
      grepOk && grepIgnoredOk,
      `match=${grepOk ? 'ok' : 'fail'} ignored=${grepIgnoredOk ? 'ok' : 'fail'}`,
    )
    await fs.rm(searchDir, { recursive: true, force: true }).catch(() => undefined)

    // 开关热生效：`settings:update` 是顶层浅合并，必须带**完整**的 agent.tools 子树，
    // 否则会把 files / open 配置写丢 —— 这条断言顺带回归这一点。
    // ⚠️ v13 起 `agent` 组还多了 `permissionMode`，而 `SettingsStore.update` 的 `Partial<Settings>`
    // 只放宽顶层键、**值仍是完整类型**：少带一个兄弟键就会被 Schema 的默认值补回，
    // 等于把用户选的 readonly / auto 档静默重置成 confirm。所以整组展开，别只写 tools。
    let hotSwitchOk = false
    let subtreeKept = false
    if (settings !== undefined) {
      const agentBefore = settings.get().agent
      const before = agentBefore.tools
      settings.update({
        agent: {
          ...agentBefore,
          tools: { ...before, terminal: { ...before.terminal, enabled: false } },
        },
      })
      syncToolRegistries()
      const offSoFar =
        tools?.get('run_command') === undefined && tools?.get('open_path') !== undefined

      settings.update({
        agent: {
          ...agentBefore,
          tools: { ...before, terminal: { ...before.terminal, enabled: true } },
        },
      })
      syncToolRegistries()
      const backOn = tools?.get('run_command') !== undefined

      const after = settings.get().agent.tools
      subtreeKept =
        after.files.maxReadBytes === before.files.maxReadBytes &&
        after.open.enabled === before.open.enabled
      hotSwitchOk = offSoFar && backOn && subtreeKept
    }
    record(
      '开关热生效：关掉终端立刻摘掉 run_command（open_path 仍在），改回即恢复且 files/open 没被写丢',
      hotSwitchOk,
      hotSwitchOk ? '' : `subtreeKept=${subtreeKept}`,
    )

    // AI 终端 Shell（v53）：设置更新触发工具重建，说明与下一次执行所用的 Shell 同步切换；
    // 模型入参不能自己带 shell，切回 PowerShell 后恢复原说明。
    let terminalShellHotOk = false
    if (settings !== undefined) {
      const agentBefore = settings.get().agent
      const before = agentBefore.tools
      settings.update({
        agent: {
          ...agentBefore,
          tools: { ...before, terminal: { ...before.terminal, shell: 'cmd' } },
        },
      })
      syncToolRegistries()
      const cmdTool = tools?.get('run_command')
      const cmdReady =
        cmdTool?.description.includes('以 CMD 执行') === true &&
        cmdTool.parameters.properties?.['shell'] === undefined

      settings.update({
        agent: {
          ...agentBefore,
          tools: { ...before, terminal: { ...before.terminal, shell: 'powershell' } },
        },
      })
      syncToolRegistries()
      const restored =
        tools?.get('run_command')?.description.includes('以 PowerShell 执行') === true
      terminalShellHotOk = cmdReady && restored
    }
    record(
      'AI 终端 Shell 热生效：切到 CMD 后说明同步且模型不能逐次覆盖，切回 PowerShell 恢复',
      terminalShellHotOk,
      terminalShellHotOk ? '' : 'terminalShellHotOk=false',
    )

    // 总开关：`00-index.md` 完成标准点名的那一条 —— 关闭后全部电脑操控工具**一个都不剩**，
    // 且不能误伤其它工具（`unregister` 只按 `COMPUTER_TOOL_NAMES` 摘，`use_skill` / `mcp.*` 不受影响）。
    let masterOffOk = false
    if (settings !== undefined) {
      // 同「开关热生效」：`agent` 整组展开，别把 permissionMode 这类兄弟键写丢
      const agentBefore = settings.get().agent
      const before = agentBefore.tools
      settings.update({ agent: { ...agentBefore, tools: { ...before, enabled: false } } })
      syncToolRegistries()
      // 「关掉后一个都不剩」按 `COMPUTER_TOOL_NAMES` 全量断言（比已装配清单更宽：
      // 连将来才装配的名字也要求被摘掉）；「改回即恢复」只能按**已装配**清单断言。
      const allGone = COMPUTER_TOOL_NAMES.every((name) => tools?.get(name) === undefined)
      const othersKept = tools?.get('use_skill') !== undefined

      settings.update({ agent: { ...agentBefore, tools: { ...before, enabled: true } } })
      syncToolRegistries()
      const restored = SMOKE_IMPLEMENTED_TOOLS.every((name) => tools?.get(name) !== undefined)
      masterOffOk = allGone && othersKept && restored
    }
    record(
      `总开关热生效：关闭后 ${SMOKE_IMPLEMENTED_TOOLS.length} 个工具全部从注册表移除（其它工具不受影响），改回即恢复`,
      masterOffOk,
      masterOffOk ? '' : '总开关断言失败',
    )

    // 图像工具的门控（docs/06 §25）：它是**按模型能力**注册的，而不是按开关 ——
    // 这里在真实的 `syncToolRegistries()` 链上钉「注册表里有没有这三个工具」，
    // 单测只覆盖了装配器本身，覆盖不到「settings:changed → sync」这段接线。
    let imageGateOk = false
    let imageGateDetail = '配置存储未就绪'
    if (settings !== undefined) {
      // 收进局部常量：闭包里的窄化不会保留（`settings` 是可能为 undefined 的 let）
      const store = settings
      const llmBefore = store.get().llm
      const writeVision = (vision: boolean): void => {
        const current = store.get().llm
        store.update({
          llm: {
            active: 'smoke-image',
            providers: {
              ...current.providers,
              'smoke-image': {
                type: 'openai-compat',
                baseUrl: 'http://127.0.0.1:1/v1',
                apiKeyEnc: '',
                model: 'vision-model',
                modelList: ['vision-model'],
                // 四个字段都写全：本段要的是 vision 这一位的效果，别的取值无关
                modelParams: {
                  'vision-model': {
                    reasoningEffort: 'auto',
                    contextWindow: 0,
                    vision,
                    maxOutputTokens: 0,
                  },
                },
              },
            },
          },
        })
        syncToolRegistries()
      }
      const present = (): boolean[] =>
        IMAGE_TOOL_NAMES.map((name) => tools?.get(name) !== undefined)

      writeVision(false)
      const off = present()
      writeVision(true)
      const on = present()

      // 复原：把 `llm` 整组写回（`settings:update` 是顶层浅合并，少带一个键就丢配置）
      store.update({ llm: { active: llmBefore.active, providers: llmBefore.providers } })
      syncToolRegistries()

      imageGateOk = off.every((value) => !value) && on.every((value) => value)
      imageGateDetail = imageGateOk ? '' : `off=${off.join(',')} on=${on.join(',')}`
    }
    record(
      '图像工具按模型能力注册：vision 关着时三个工具都不在表里，打开后全部出现',
      imageGateOk,
      imageGateDetail,
    )
  }

  // 5. `set_setting` 的 crash 矩阵（docs/06 §12、step 02 第 8 条）：
  //    逐条写入「AI 可能写出的坏值」，每条都断言**四件事**：
  //    ① 工具的接受 / 拒绝符合预期；② `set_setting` 自己没被写没；
  //    ③ 期望生效的值**真的生效**（含三层路径与同分组兄弟字段是否被抹掉）；
  //    ④ **磁盘上**的 config.json 仍是 `SettingsSchema` 能解析的合法配置。
  //    第 ④ 条刻意读盘、而不是 `safeParse(settings.get())` —— 后者恒真：
  //    `SettingsStore.get()` 的内存态本来就只装「通过了 safeParse」的候选值，
  //    拿它当证据等于什么都没测；而「AI 改设置导致应用崩」的真实风险正是**下次启动读盘**时炸。
  if (smokeSection('5') && settings !== undefined && tools !== undefined) {
    const setSetting = tools.get('set_setting')
    const configPath = join(userData, 'config.json')
    // 「拒绝后逐字未变」的判据取**改动前**的实测值，不写死数字：
    // `agent.loop.maxParallelCalls` 的默认值可能随版本调整 —— 写死数字的断言
    // 会在默认值变化时变成假失败（本轮实测就踩到）。
    const loopParallelBefore = settings.get().agent.loop.maxParallelCalls
    const crashMatrix: Array<{
      path: string
      value: unknown
      expectReject: boolean
      /** 接受后的**可观测**结果（含被 `sanitize` 规范化的情形） */
      expect?: (current: Settings) => boolean
      expectNote?: string
    }> = [
      {
        path: 'agent.tools.enabled',
        value: false,
        expectReject: false,
        expect: (current) => current.agent.tools.enabled === false,
        expectNote: '总开关确实被关掉（深合并没有抹掉同分组兄弟字段）',
      },
      {
        path: 'agent.tools.terminal.timeoutMs',
        value: 20_000,
        expectReject: false,
        expect: (current) => current.agent.tools.terminal.timeoutMs === 20_000,
        expectNote: '三层路径可写',
      },
      {
        path: 'general.edgeBar.opacity',
        value: 0.5,
        expectReject: false,
        expect: (current) => current.general.edgeBar.opacity === 0.5,
        expectNote: 'general 分组深合并',
      },
      { path: 'advanced.logLevel', value: 'verbose', expectReject: true },
      {
        path: 'llm.active',
        value: 'nope',
        expectReject: false,
        expect: (current) => current.llm.active === '',
        expectNote: '指向不存在的 provider 被 sanitize 规范化成空串（工具应如实回报「未生效」）',
      },
      { path: 'modes.classroom.typo', value: 1, expectReject: true },
      { path: 'llm.providers.x.apiKeyEnc', value: 'leak', expectReject: true },
      {
        path: 'agent.loop.maxParallelCalls',
        value: 32,
        expectReject: true,
        expect: (current) => current.agent.loop.maxParallelCalls === loopParallelBefore,
        expectNote: '拒绝后配置逐字未变',
      },
      {
        path: 'agent.snapshots.enabled',
        value: false,
        expectReject: true,
        expect: (current) => current.agent.snapshots.enabled === true,
        expectNote: '拒绝后配置逐字未变',
      },
    ]

    for (const item of crashMatrix) {
      const outcome =
        setSetting === undefined
          ? { rejected: false, note: 'set_setting 未注册' }
          : await writeSettingThroughTool(setSetting, item.path, item.value)
      await settings.flush()
      let diskOk = false
      let diskNote = ''
      try {
        diskOk = SettingsSchema.safeParse(JSON.parse(await fs.readFile(configPath, 'utf8'))).success
      } catch (error) {
        diskNote = `磁盘配置不可解析：${String(error)}`
      }
      const toolKept = tools.get('set_setting') !== undefined
      const rejectOk = item.expectReject ? outcome.rejected : true
      const effectOk = item.expect === undefined ? true : item.expect(settings.get())
      record(
        `配置写入不会写坏（${item.path}）`,
        diskOk && toolKept && rejectOk && effectOk,
        [
          `accepted=${outcome.rejected ? 'no' : 'yes'}`,
          `expected=${item.expectReject ? 'reject' : 'accept'}`,
          `effect=${effectOk ? 'ok' : 'FAIL'}`,
          `disk=${diskOk ? 'ok' : 'FAIL'}`,
          `toolKept=${toolKept ? 'yes' : 'no'}`,
          item.expectNote ?? '',
          outcome.note,
          diskNote,
        ]
          .filter((part) => part !== '')
          .join(' '),
      )
    }

    // 复位：第 1 条故意关了总开关、`llm.active` 那条会被 sanitize 清空，都复原回去，
    // 让收尾清理与下一次 dev 运行看到的是正常状态。
    const afterMatrix = settings.get()
    settings.update({
      // `agent` 整组展开（同「开关热生效」那条）：少带 permissionMode 会被默认值补回
      agent: { ...afterMatrix.agent, tools: { ...afterMatrix.agent.tools, enabled: true } },
      llm: { active: 'smoke', providers: afterMatrix.llm.providers },
    })
    syncToolRegistries()

    // 5.1 「AI 用 run_command 手改配置文件」这条路径：直接把 config.json 写成非法 JSON，
    //     重新走一遍 `SettingsStore.init()` 的读取链路后，`settings.get()` 必须仍是一份
    //     合法配置（损坏文件走「备份后重建」，见 packages/shared 的 store.ts）。
    //     没有这条断言，"AI 绕过一切校验改配置"就只是文档里的承诺。
    let corruptRecovered = false
    let corruptDetail = ''
    try {
      await fs.writeFile(configPath, '{ 这不是合法 JSON ---', 'utf8')
      const report = await settings.init()
      const parsedAfter = SettingsSchema.safeParse(settings.get())
      corruptRecovered = report.corrupted && parsedAfter.success
      corruptDetail = `corrupted=${report.corrupted} backup=${report.backupPath ?? 'none'}`
      // 内存里已是重建后的合法配置，但落盘是防抖的：显式 flush 一次，
      // 让"损坏文件已被合法配置替换"在磁盘上也立刻成立（下面的收尾清理依赖它）。
      await settings.flush()
    } catch (error) {
      corruptDetail = `异常：${String(error)}`
    }
    record('损坏 config.json 仍能恢复为合法配置', corruptRecovered, corruptDetail)
  }

  // 2.8 多模态输入（docs/06 §3.1，v22）：真实图片文件 → 主进程读盘 → 内核组装 → 真实 HTTP 桩。
  //     两个方向都断言，因为**少任何一半都测不出这条链的价值**：
  //     ① 开关打开时请求体里必须出现 `image_url` 分片（否则"图片进模型"只是文档里的承诺）；
  //     ② 开关关闭时**一个分片都不许有**（对不支持视觉的模型发图片会被服务端 400，
  //        这个开关就是为此存在的 —— 退化方向错了等于把可用性事故引回来）。
  if (smokeSection('2.8') && settings !== undefined && agent !== undefined && stub !== undefined) {
    const imagePath = join(userData, 'smoke-image.png')
    let detail = ''
    let multimodalOk = false
    try {
      // 1×1 透明 PNG：不需要真的能解码 —— 这条链验的是「字节被读成 base64 并作为图片分片下发」
      await fs.writeFile(
        imagePath,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
          'base64',
        ),
      )
      const sendWithImages = async (
        sessionId: string,
        images: readonly string[],
      ): Promise<string> => {
        let outcome = ''
        const off = agent!.onEvent((event) => {
          if (event.sessionId !== sessionId) return
          if (event.type === 'done') outcome = 'done'
          else if (event.type === 'error') outcome = `error:${event.code}:${event.message}`
        })
        await agent!.send({ sessionId, text: '多模态自测', origin: 'chat', images })
        const deadline = Date.now() + 20_000
        while (outcome === '' && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        off()
        return outcome === '' ? 'timeout' : outcome
      }
      /** 最后一个请求里那条 user 消息的 `content`（形状取决于是不是带图片的那一轮） */
      const lastUserContentOf = (): unknown => {
        for (const request of [...stub.requests].reverse()) {
          if (!request.path.endsWith('/chat/completions')) continue
          const messages = request.body?.messages ?? []
          const user = [...messages].reverse().find((message) => message.role === 'user')
          if (user !== undefined) return user.content
        }
        return undefined
      }
      /**
       * 写开关。这里做三件事，缺一条都会让本段以**看着像图片链路坏了**的方式失败：
       * ① `llm.active` 拽回 `smoke` —— 第 5 段的 crash 矩阵会把 `llm.active` 写成不存在的 id，
       *    `sanitize` 随后把它规范化成**空串**；
       * ② 重新写回 `smoke` 的 API Key —— 渲染层脚本收尾时按卫生习惯 `clearSecret` 过它，
       *    没有 Key 时 `createProviderFactory` 会**静默回退**到另一个可用条目
       *    （日志里是一条 `默认模型配置不可用，已回退到可用条目`），而那一条的 `vision` 是关的，
       *    于是请求照发、图却没进请求体；
       * ③ 设 `vision` 本身。
       */
      /**
       * 写开关。这里做三件事，缺一条都会让本段以**看着像图片链路坏了**的方式失败：
       * ① `llm.active` 拽回 `smoke` —— 第 5 段的 crash 矩阵会把 `llm.active` 写成不存在的 id，
       *    `sanitize` 随后把它规范化成**空串**；
       * ② **把 `smoke` 条目整体写回去**（而不是只改 `vision`）—— 前面的段可能已经把它删了，
       *    条目不存在时 `setSecret` 会以「无法识别的凭据路径」抛错，整段直接进 catch；
       * ③ 重新写回 API Key —— 渲染层脚本收尾时按卫生习惯 `clearSecret` 过它，没有 Key 时
       *    `createProviderFactory` 会**静默回退**到另一个可用条目（日志里是
       *    `默认模型配置不可用，已回退到可用条目`），而那一条的 `vision` 是关的，
       *    于是请求照发、图却没进请求体。
       * 顺序不可换：`setSecret` 要求该 provider 已经存在于配置里。
       */
      const setVision = (vision: boolean): void => {
        settings!.update({
          llm: {
            active: 'smoke',
            providers: {
              ...settings!.get().llm.providers,
              smoke: {
                type: 'openai-compat',
                baseUrl: stub!.baseUrl,
                apiKeyEnc: '',
                model: STUB_MODEL,
                modelList: [STUB_MODEL],
                // 开关落在**当前生效模型**的参数里；四项写全，别只翻 vision
                modelParams: {
                  [STUB_MODEL]: {
                    reasoningEffort: 'auto',
                    contextWindow: 0,
                    vision,
                    maxOutputTokens: 0,
                  },
                },
              },
            },
          },
        })
        settings!.setSecret('llm.providers.smoke.apiKey', STUB_API_KEY)
      }

      /** 请求体里那条 user 消息的形状摘要（失败详情用：看得见「有没有图片分片」即可） */
      const shapeOf = (content: unknown): string => {
        if (typeof content === 'string') return `string(${content.length})`
        if (!Array.isArray(content)) return String(content)
        const kinds = content
          .map((part) => String((part as { type?: unknown }).type ?? '?'))
          .join('+')
        return `array:${kinds}`
      }

      setVision(true)
      const requestsBefore = stub.requests.length
      const onOutcome = await sendWithImages('smoke-image-on', [imagePath])
      const withImages = lastUserContentOf()
      const onRequests = stub.requests.slice(requestsBefore).length
      const onShape = shapeOf(withImages)
      const onOk =
        onOutcome === 'done' &&
        Array.isArray(withImages) &&
        withImages.some(
          (part) =>
            (part as { type?: unknown }).type === 'image_url' &&
            typeof (part as { image_url?: { url?: unknown } }).image_url?.url === 'string' &&
            (part as { image_url: { url: string } }).image_url.url.startsWith(
              'data:image/png;base64,',
            ),
        )

      setVision(false)
      const offOutcome = await sendWithImages('smoke-image-off', [imagePath])
      const withoutImages = lastUserContentOf()
      const offRequests = stub.requests.slice(requestsBefore).length - onRequests
      const offShape = shapeOf(withoutImages)
      const offOk = offOutcome === 'done' && typeof withoutImages === 'string'

      // 会话历史里存的是**路径**（跨轮次重放的前提）：一张 4 MB 的图 base64 后是 5.3 MB，
      // 存内容会把 sessions/*.json 顶成几十 MB
      const stored = await sessions!.get('smoke-image-on')
      const storedUser = stored.find((message) => message.role === 'user')
      const storedOk = Array.isArray(storedUser?.images) && storedUser?.images[0] === imagePath

      multimodalOk = onOk && offOk && storedOk
      detail =
        `on=${onOk}(${onOutcome},${onShape}) off=${offOk}(${offOutcome},${offShape})` +
        ` storedPath=${storedOk} req=${onRequests}+${offRequests}`
    } catch (error) {
      detail = `异常：${String(error)}`
    }
    record(
      '多模态输入：开启时图片作为 image_url 分片下发且历史只存路径；关闭时不下发图片分片',
      multimodalOk,
      detail,
    )
    // 收尾：把开关与默认 provider 复原（后续清理与磁盘不变量断言都假设配置是"干净"的）。
    // 注意 `llm.active` 也一并写回：本段开头为了绕开第 5 段留下的空 active 而把它设成了 `smoke`。
    try {
      const llm = settings.get().llm
      const smoke = llm.providers['smoke']
      settings.update({
        llm: {
          ...llm,
          active: 'smoke',
          providers:
            smoke === undefined
              ? { ...llm.providers }
              : { ...llm.providers, smoke: withModelParams(smoke, { vision: false }) },
        },
      })
    } catch {
      /* 复原失败不影响断言结果 */
    }
  }

  /**
   * 2.9 内置浏览器（v35，docs/06 §27）：真实 webview guest 驱动 + 并发上限。
   *
   * 走的是与工具**同一条**管理器链路（渲染层建标签 → 上报 webContentsId → 主进程
   * loadURL / executeJavaScript / CDP），因此这一段失败就是功能真的不可用；
   * 端口层的 URL / 总开关策略由 `browser-port.test.ts` 覆盖，这里不重复造开关。
   */
  if (smokeSection('2.9') && browserAgent !== undefined) {
    const manager = browserAgent
    const fixture = join(userData, 'smoke-browser.html')
    const first = 'smoke-browser-1'
    try {
      await fs.writeFile(
        fixture,
        [
          '<!doctype html><meta charset="utf-8"><title>自测夹具</title>',
          '<label>查询 <input id="q" aria-label="查询"></label>',
          '<button id="go">运行</button>',
          '<div id="out">idle</div>',
          '<script>',
          "document.getElementById('go').addEventListener('click', function () {",
          "  document.getElementById('out').textContent = 'ok:' + document.getElementById('q').value",
          '})',
          "console.error('smoke-browser-boom')",
          '</script>',
        ].join('\n'),
        'utf8',
      )
      const fixtureUrl = pathToFileURL(fixture).toString()
      await manager.open(first, fixtureUrl, '自测夹具')
      record('内置浏览器：打开本地夹具页', true, fixture)

      const snapshot = await manager.snapshot(first)
      const input = snapshot.elements.find((element) => element.name === '查询')
      const button = snapshot.elements.find((element) => element.name === '运行')
      record(
        '内置浏览器：快照含可交互元素',
        input !== undefined &&
          button !== undefined &&
          snapshot.url.indexOf('smoke-browser.html') !== -1,
        `elements=${snapshot.elements.length}`,
      )
      if (input !== undefined && button !== undefined) {
        await manager.act(first, 'type', { ref: input.ref, text: 'aurora' })
        await manager.act(first, 'click', { ref: button.ref })
        const out = await manager.evaluate(first, "document.getElementById('out').textContent")
        record('内置浏览器：输入 + 点击生效', out.value.indexOf('ok:aurora') !== -1, out.value)
      } else {
        record('内置浏览器：输入 + 点击生效', false, '缺少夹具元素')
      }

      const logs = await manager.read(first, 'console')
      record(
        '内置浏览器：控制台错误可读',
        (logs.console ?? []).some((entry) => entry.message.includes('smoke-browser-boom')),
        `console=${(logs.console ?? []).length}`,
      )

      const shot = await manager.screenshot(first, false)
      const stat = await fs.stat(shot.path).catch(() => undefined)
      record(
        '内置浏览器：截图落盘',
        shot.bytes > 0 && stat !== undefined && stat.size === shot.bytes,
        `${shot.width}x${shot.height} ${shot.bytes}B`,
      )

      // 并发上限：按 manager 现读的 limit 开满（默认 2），再多一个必须被拒绝（不是静默排队）。
      // 不写死 2：默认值以后调整时这条断言不该跟着变红。
      const limit = manager.diagnostics().limit
      for (let index = 2; index <= limit; index += 1) {
        await manager.open(`smoke-browser-${index}`, fixtureUrl, '自测夹具')
      }
      let rejected = false
      let rejectedMessage = ''
      try {
        await manager.open(`smoke-browser-${limit + 1}`, fixtureUrl, '自测夹具')
      } catch (error) {
        rejected = true
        rejectedMessage = error instanceof Error ? error.message : String(error)
      }
      record(
        '内置浏览器：并发上限拒绝超出上限的会话',
        rejected && rejectedMessage.includes('上限'),
        `limit=${limit} ${rejectedMessage}`,
      )

      manager.stopAll('smoke 收尾')
      record(
        '内置浏览器：收尾后没有残留会话',
        manager.diagnostics().sessions.length === 0,
        `sessions=${manager.diagnostics().sessions.length}`,
      )
      await manager.open(first, fixtureUrl, '自测夹具')
      record('内置浏览器：释放名额后可重新打开', true, first)
      manager.stopAll('smoke 收尾')
    } catch (error) {
      record('内置浏览器：自测链路', false, error instanceof Error ? error.message : String(error))
      manager.stopAll('smoke 失败收尾')
    }
  } else if (smokeSection('2.9')) {
    // 管理器没装配时**必须记一条失败**：否则整段 8 条断言静默消失，summary 看起来仍然全绿。
    record('内置浏览器：管理器未装配', false, 'browserAgent undefined')
  }

  for (const item of results) {
    const line = `${item.ok ? 'PASS' : 'FAIL'} ${item.name}${item.detail === '' ? '' : ` — ${item.detail}`}`
    if (item.ok) logger?.info(`${SMOKE_RESULT_PREFIX} ${line}`)
    else logger?.error(`${SMOKE_RESULT_PREFIX} ${line}`)
  }

  // 磁盘不变量：任何时刻都不得出现明文凭据。
  // 注：这里刻意**不再**断言"apiKeyEnc 非空" —— 脚本最后一步会主动 clearSecret
  // （正确的卫生习惯），因此该时点已无密文；"密文确实落库且可解密"由
  // 脚本内的 hasSecret#smoke / update(llm#stub) 断言在清理**之前**覆盖。
  try {
    const raw = await fs.readFile(join(userData, 'config.json'), 'utf8')
    const leaked =
      raw.includes('sk-smoke-plaintext-marker') ||
      raw.includes('sk-fresh-marker') ||
      raw.includes('sk-mcp-plaintext-marker') ||
      raw.includes('sk-remove-marker') ||
      /"apiKey"\s*:/.test(raw)
    logger?.[leaked ? 'error' : 'info'](
      `${SMOKE_RESULT_PREFIX} ${leaked ? 'FAIL' : 'PASS'} 磁盘无明文 API Key`,
    )
  } catch (error) {
    logger?.error(`${SMOKE_RESULT_PREFIX} FAIL 读取配置文件 — ${String(error)}`)
  }

  const failed = results.filter((item) => !item.ok)
  logger?.info(
    `${SMOKE_RESULT_PREFIX} SUMMARY ${results.length - failed.length}/${results.length} passed`,
  )

  // 清理：关闭桩服务、移除自测 provider 与其凭据
  await stub.close().catch(() => undefined)
  try {
    settings?.clearSecret('llm.providers.smoke.apiKey')
    const cleanup = settings?.mutate((draft) => {
      delete draft.llm.providers['smoke']
      if (draft.llm.active === 'smoke') draft.llm.active = ''
    })
    void cleanup
    await settings?.flush()
  } catch (error) {
    logger?.warn('自测清理失败', { error: String(error) })
  }

  await traceWriter?.close()
  await logger?.close()
  // 临时 userData 是整个自测的产物，清理掉避免堆在系统临时目录。
  // ⚠️ 固定工作区（两次启动验证）**绝不能删**：第二次启动正要读它 ——
  // 不排除的话症状是"第一次启动明明 file=yes，第二次却 found=0"，而且因为是 `rm -rf`
  // 与收尾写入抢时序，偶尔还能剩下几个文件，看起来像随机丢数据（实测踩过）。
  if (smokeWorkspace !== undefined && pinnedSmokeWorkspace === undefined) {
    // 同 runCapture：先停技能目录监听再删树（app.exit 不走 before-quit，见彼处注释）
    skillsService?.stopWatching()
    await fs.rm(smokeWorkspace, { recursive: true, force: true }).catch(() => undefined)
  }
  app.exit(failed.length === 0 ? 0 : 2)
}

/**
 * 第二次启动的续跑验证（step 5，`AURORA_SMOKE_PHASE=resume` + `AURORA_SMOKE_WORKSPACE=<同一个目录>`）。
 *
 * 这是 job 的核心承诺（docs/06 §4.1「重启后还能接着跑」）唯一的**跨进程**证据：
 * 第一次启动把一条任务跑到 `paused` 就退出，第二次启动在**同一个 userData** 上把它读回来、
 * 点「继续」跑完。前四步的断言都在同一次启动内，"进程内续跑"证明不了"重启后还在"。
 *
 * 只跑这一段：其余断言依赖全新环境（科目模板 9 科、无历史会话、桩请求计数），
 * 在同一个工作区上重跑必然红 —— 那是断言写错了对象，不是缺陷。
 */
async function runResumePhase(userData: string): Promise<void> {
  logger?.info('开始第二次启动的续跑验证（AURORA_SMOKE_PHASE=resume）')
  const results: Array<{ label: string; ok: boolean; detail: string }> = []
  const record = (label: string, ok: boolean, detail: string): void => {
    results.push({ label, ok, detail })
    logger?.[ok ? 'info' : 'error'](
      `${SMOKE_RESULT_PREFIX} ${ok ? 'PASS' : 'FAIL'} ${label} — ${detail}`,
    )
  }
  const host = agent
  const store = jobStore
  const sessionStore = sessions
  const sessionId = 'smoke-job-restart'
  // 第二次启动同样要有一个可用的模型：上一个进程的桩服务端口已经随进程消失，
  // 而配置里记的还是那个死端口 —— 不重新起一个桩并改指向，续跑只会回 `E_NO_MODEL`，
  // 表现为"点了继续但什么都没发生"（这正是本阶段第一版的现象）。
  let resumeStub: StubLlmServer | undefined
  try {
    resumeStub = await startStubLlmServer(logger?.child('smoke-llm'))
    if (settings !== undefined) {
      settings.update({
        llm: {
          ...settings.get().llm,
          active: 'smoke',
          providers: {
            ...settings.get().llm.providers,
            smoke: {
              type: 'openai-compat',
              baseUrl: resumeStub.baseUrl,
              apiKeyEnc: '',
              model: STUB_MODEL,
              modelList: [STUB_MODEL, `${STUB_MODEL}-alt`],
              // 生成参数按**模型 id** 键（v23/v52）；四项写全，别留半截条目
              modelParams: {
                [STUB_MODEL]: {
                  reasoningEffort: 'auto',
                  contextWindow: 0,
                  vision: false,
                  maxOutputTokens: 0,
                },
              },
            },
          },
        },
      })
      settings.setSecret('llm.providers.smoke.apiKey', STUB_API_KEY)
      await settings.flush()
    }
  } catch (error) {
    logger?.error('续跑验证准备失败：无法启动桩 LLM 服务', { error: String(error) })
  }
  // 读盘前的现场自检：把工作区与 jobs 目录的实际内容打进日志，
  // 「第二次启动读不到」时一眼能区分"文件没写"还是"工作区不对"。
  const jobsDir = join(userData, 'jobs')
  logger?.info('续跑验证的工作区', {
    userData,
    jobFiles: await fs.readdir(jobsDir).catch(() => [] as string[]),
  })
  let persistedOk = false
  let resumeOk = false
  let stepsGrew = false
  let oneUserMsg = false
  let cursorMonotonic = false
  let detail = ''
  try {
    if (host !== undefined && store !== undefined && sessionStore !== undefined) {
      // 读盘：这一步本身就在证明"上一个进程写的 job 还在"
      const paused = (await store.list({ sessionId })).find((item) => item.status === 'paused')
      persistedOk =
        paused !== undefined && paused.cursor.nextRound > 0 && paused.stepsDone.length > 0
      detail = `found=${paused === undefined ? 0 : 1} status=${paused?.status ?? '-'}`
      if (paused !== undefined) {
        const stepsBefore = paused.stepsDone.length
        const cursorBefore = paused.cursor.nextRound
        const usersBefore = (await sessionStore.get(sessionId)).filter(
          (item) => item.role === 'user',
        ).length
        const done = new Promise<void>((resolve) => {
          const off = host.onEvent((event) => {
            if (event.sessionId !== sessionId || event.type !== 'done') return
            off()
            clearTimeout(timer)
            resolve()
          })
          const timer = setTimeout(() => {
            off()
            resolve()
          }, 30_000)
        })
        await host.send({
          sessionId,
          text: paused.text,
          origin: 'chat',
          resumeJobId: paused.id,
        })
        await done
        await Promise.all([store.flush(), sessionStore.flush()])
        const after = await store.get(paused.id)
        const usersAfter = (await sessionStore.get(sessionId)).filter(
          (item) => item.role === 'user',
        ).length
        resumeOk = after?.status === 'done'
        stepsGrew = (after?.stepsDone.length ?? 0) > stepsBefore
        cursorMonotonic = (after?.cursor.nextRound ?? 0) >= cursorBefore
        oneUserMsg = usersBefore === 1 && usersAfter === 1
        detail = `${detail} → status=${after?.status ?? '-'} steps=${stepsBefore}→${after?.stepsDone.length ?? -1} cursor=${cursorBefore}→${after?.cursor.nextRound ?? -1} users=${usersBefore}→${usersAfter}`
      }
    } else {
      detail = 'agent / jobStore / sessions 不可用'
    }
  } catch (error) {
    detail = `异常：${String(error)}`
  }
  record('重启①：上一次启动留下的 paused job 仍能读回（游标与已完成步骤都在）', persistedOk, detail)
  record(
    '重启②：chat:resumeJob 之后这条 job 跑到 done，且已完成步骤增加',
    resumeOk && stepsGrew,
    detail,
  )
  record(
    '重启③：游标单调不减，且会话文件里那条用户消息**仍然只有一条**',
    cursorMonotonic && oneUserMsg,
    detail,
  )

  const failed = results.filter((item) => !item.ok)
  logger?.info(
    `${SMOKE_RESULT_PREFIX} SUMMARY ${results.length - failed.length}/${results.length} passed`,
  )
  await resumeStub?.close().catch(() => undefined)
  await traceWriter?.close()
  await logger?.close()
  // 固定工作区**不删**：它是这两次启动的共同产物，留着便于人工复核 job 文件
  void userData
  app.exit(failed.length === 0 ? 0 : 2)
}

/**
 * 安全规则小节的标题（`## 安全规则`）——静态段的**末尾**。取自 `SAFETY_RULES` 的首行，
 * 不在自测里另写一份字面量：那个字符串就是被断言的产物本身，两处一旦漂移，
 * 「易变段在静态段之后」这条断言会变成对着一份过期口径的自我确认。
 */
const SAFETY_TITLE = SAFETY_RULES.split('\n')[0] ?? ''

/**
 * 系统状态小节标题（`## 系统状态`）：易变段的最后一个，断言它确实渲染了（证明易变段在）。
 *
 * ⚠️ 取**末位**而不是写死下标：`VOLATILE_SECTION_TITLES` 会随新易变小节增减
 * （v13 就插入了「## 项目约定」），写死 `[2]` 会在加小节时静默指向别人
 * ——`as const` 的字面量类型跟着变，编译器一句话都不会说。
 */
const PERCEPTION_SECTION_TITLE = VOLATILE_SECTION_TITLES.at(-1) ?? ''

/**
 * 两个字符串的**最长公共前缀长度**（逐字符比较）——缓存前缀断言的核心量。
 *
 * 刻意不复用 agent-core 测试里的同名私有实现：那是被测侧的测试工具，
 * 主进程侧再引一份就成了「自己证明自己」，独立实现才有互相印证的价值。
 */
function commonPrefixLength(left: string, right: string): number {
  const max = Math.min(left.length, right.length)
  let index = 0
  while (index < max && left[index] === right[index]) index += 1
  return index
}

/**
 * 文本里**第一个易变小节**的起始位置（`VOLATILE_SECTION_TITLES` 中位置最小的那个；
 * 一个小节都没渲染时返回 `-1`）。
 *
 * 它是「静态前缀该有多长」的期望值：静态段逐字节相同 ⇔ 公共前缀至少覆盖到该位置。
 */
function firstVolatileIndex(text: string): number {
  let found = -1
  for (const title of VOLATILE_SECTION_TITLES) {
    const at = text.indexOf(title)
    if (at < 0) continue
    if (found < 0 || at < found) found = at
  }
  return found
}

/** 一次请求里 `tools` 数组的工具名（名字非字符串的一律丢弃；请求缺失时为空数组） */
function toolNamesOf(record: StubChatRequestRecord | undefined): string[] {
  return (record?.tools ?? [])
    .map((tool) => tool.function?.name)
    .filter((name): name is string => typeof name === 'string')
}

/**
 * 自测前置（仅 `AURORA_SMOKE=1`，docs/04 §P4/§P5 验收）：
 * 1. 把感知文件夹指向自测临时目录（不碰开发者的真实目录）；
 * 2. 科目只留「数学 / 物理 / 语文」，使断言不受默认九科模板干扰；
 * 3. 课表来源切成 **ClassIsland 桥接**（file 模式），并写一份夹具 JSON，
 *    里面放一节 **3 分钟后开始** 的数学课 —— 落在课前 5 分钟窗口内，
 *    首轮 tick 就会命中，无需等待真实课前时间。
 *
 * 第 3 条把「桥接 JSON → provider 解析 → 感知摘要 → 课前提醒」整条链路
 * 串起来验证：只测解析器无法证明装配真的接通了。
 *
 * **刻意不预先放入待分类文件**：文件由渲染层脚本经 `app:smokeDropFile` 在
 * 订阅了分类事件之后写入，这样才真正验证了「新文件拖入 → 自动归类」的
 * 实时链路（chokidar add），而不是启动时的兜底扫描。
 */
async function seedSmokeClassroom(userData: string): Promise<string> {
  const watchDir = join(userData, '感知文件夹')
  await fs.mkdir(watchDir, { recursive: true })

  // 2. 一节 3 分钟后开始的课：落在课前 5 分钟窗口内，
  //    首轮 tick（默认 30s 间隔）就会命中，无需等待真实时刻
  //
  //
  //    跨零点：这一节课按**今天与明天各写一份**（weekday 两个值），因为两个消费方的「天」口径不同 ——
  //    `classisland:test` 只返回**今日**课程（`getTodayLessons()` 按 `now.getDay()` 过滤），
  //    而 `preClassTrigger` 同时看今天与明天（dayOffset [0, 1]）。只写一份时，
  //    「3 分钟后」在 23:57 之后属于次日：今日课程里没有它（断言假 FAIL），
  //    或反过来今天有它但提醒窗口落在明天（提醒断言假 FAIL）。两份覆盖两种口径，
  //    且任一时刻只有一份能被 `getTodayLessons` 选中（同一 clock 只有一个日期匹配）。
  const now = new Date()
  const startTime = new Date(now.getTime() + 3 * 60_000)
  const clock = `${pad2(startTime.getHours())}:${pad2(startTime.getMinutes())}`
  // 用 Date 推进 45 分钟：手算 `分钟 + 45` 在 [HH:15, HH:59] 会溢出成 "HH:60+"，
  // 被桥接解析器判为非法时间（endTime 需 HH:mm）而丢弃整节课，导致课前提醒断言假失败。
  const endTime = new Date(startTime.getTime() + 45 * 60_000)
  const endClock = `${pad2(endTime.getHours())}:${pad2(endTime.getMinutes())}`

  // 3. 桥接夹具：与真实插件写出的契约完全一致（docs/05 §3.4 v2/v3）。
  //    夹具里带上 status v3（含 v3 新增的三个时间字段），这样自测能断言
  //    「桥接快照 → provider 缓存 → 感知摘要（classStatus + 课堂状态行）」整条链路，
  //    而不只是课表数组。onClass / 当前科目与夹具的那节课一致（同一份数据两处输出）。
  const bridgePath = join(userData, 'classisland-bridge.json')
  await fs.writeFile(
    bridgePath,
    JSON.stringify(
      {
        version: 1,
        generatedAt: new Date().toISOString(),
        lessons: [
          {
            weekday: startTime.getDay(),
            startTime: clock,
            endTime: endClock,
            subject: '数学',
          },
          {
            // 明天那一份（跨零点的兜底，见上）：weekday 取次日
            weekday: (startTime.getDay() + 1) % 7,
            startTime: clock,
            endTime: endClock,
            subject: '数学',
          },
        ],
        status: {
          version: 3,
          generatedAt: new Date().toISOString(),
          onClass: true,
          currentSubject: '数学',
          currentStartTime: clock,
          currentEndTime: endClock,
          nextSubject: '语文',
          nextStartTime: endClock,
          nextEndTime: endClock,
        },
      },
      null,
      2,
    ),
    'utf8',
  )

  settings?.mutate((draft) => {
    draft.modes.current = 'classroom'
    draft.modes.classroom.watchDir = watchDir
    draft.modes.classroom.subjects = [
      { name: '数学', folder: '分类/数学', keywords: ['方程'] },
      { name: '物理', folder: '分类/物理', keywords: ['电路'] },
      { name: '语文', folder: '分类/语文', keywords: [] },
    ]
    draft.modes.classroom.preClassReminder = true
    draft.modes.classroom.schedule = {
      provider: 'classisland',
      // 手动课表留空：走 classisland 时它不参与解析，但 Schema 要求字段存在
      lessons: [],
      classisland: {
        source: 'file',
        endpoint: bridgePath,
        timeoutMs: 2000,
      },
    }
  })
  logger?.info('自测已配置 ClassRoom（课表来自 ClassIsland 桥接夹具）', {
    watchDir,
    lesson: clock,
    bridgePath,
  })
  return watchDir
}

function pad2(value: number): string {
  return `${value}`.padStart(2, '0')
}

/**
 * 应用系统代理（docs/08 §6 `advanced.proxy`）。
 *
 * 同时做两件事：把代理交给 Chromium 会话（`session.setProxy`），并按新配置重建
 * 出网 fetch —— LLM / MCP HTTP / 连接测试都读这个引用，因此改完即刻生效。
 * 任何失败只记日志：代理配错不应该让应用起不来。
 */
async function applyAdvancedNetwork(proxy: string): Promise<void> {
  try {
    netFetch = createNetFetch()
    await applyProxy(proxy)
    logger?.info('系统代理已应用', { proxy: proxy.trim() === '' ? '（直连）' : proxy.trim() })
  } catch (error) {
    logger?.warn('应用系统代理失败，保持原设置', { error: String(error) })
  }
}

/** ClassIsland 联动是否启用（选了 classisland 且填了端点）。 */
function isClassIslandActive(): boolean {
  const schedule = settings?.get().modes.classroom.schedule
  if (schedule === undefined || schedule.provider !== 'classisland') return false
  return schedule.classisland.endpoint.trim() !== ''
}

/**
 * ClassIsland provider 单例（按配置签名缓存）。
 *
 * provider 内部持有「上次读取的原文」，缓存它才能让「内容未变则跳过重复解析」生效；
 * 端点变化时重建，避免继续读旧地址。
 */
function classIslandProviderFor(): ClassIslandProvider | undefined {
  const schedule = settings?.get().modes.classroom.schedule
  if (schedule === undefined) return undefined
  const config = schedule.classisland
  if (config.endpoint.trim() === '') {
    classIslandProvider = undefined
    return undefined
  }
  const signature = `${config.source}|${config.endpoint}|${config.timeoutMs}`
  if (classIslandProvider !== undefined && classIslandSignature === signature) {
    return classIslandProvider
  }
  classIslandProvider = new ClassIslandProvider({
    ...config,
    // 桥接插件默认输出位置（v0.2.4，docs/05 §3.4）：端点读不到时回落试一次，
    // 让「Aurora 端点与插件 outputPath 对不上」从静默空课表变成带告警的诊断信息
    fallbackFilePath: join(app.getPath('appData'), 'ClassIsland', 'aurora-bridge', 'schedule.json'),
    logger: logger?.child('classisland'),
  })
  classIslandSignature = signature
  return classIslandProvider
}

/**
 * ClassIsland 提醒通道单例（v3，docs/05 §3.4）。
 *
 * 与 provider **分开实例**：提醒通道不依赖课表读取（端点填了就能用），
 * 且「最近一次结果」要跨设置页反复开合长期保留，因此不随 provider 的配置签名重建。
 * 配置每次调用即时读取（`getConfig`），端点 / 来源改完无需重启。
 * 出网走 `netFetch`（`advanced.proxy` 对它生效）。
 */
function classIslandNotifierFor(): ClassIslandNotifier {
  classIslandNotifier ??= new ClassIslandNotifier({
    getConfig: () =>
      settings?.get().modes.classroom.schedule.classisland ?? {
        source: 'file' as const,
        endpoint: '',
        timeoutMs: 3000,
      },
    fetchImpl: () => netFetch ?? globalThis.fetch,
    logger: logger?.child('classisland-notify'),
  })
  return classIslandNotifier
}

async function classIslandStatus(): Promise<ClassIslandStatus> {
  const schedule = settings?.get().modes.classroom.schedule
  const config = schedule?.classisland ?? { source: 'file' as const, endpoint: '', timeoutMs: 3000 }
  const enabled = isClassIslandActive()
  const provider = enabled ? classIslandProviderFor() : undefined
  // 缓存过期就重读一次：右栏课堂状态卡是 30 秒轮询这个接口的，
  // 不主动刷新的话，刚切到 ClassIsland 时卡片会空着等下一次感知摘要（见 provider.refreshIfStale）
  await provider?.refreshIfStale()
  const status = provider?.getStatus()
  const notifier = classIslandNotifierFor()
  // 端点变化时刷新「通道是否可用」的回显（未配置端点 = 不可用）
  notifier.refreshAvailability()
  return {
    enabled,
    source: config.source,
    endpoint: config.endpoint,
    ok: status?.ok ?? false,
    lastSyncAt: status?.lastSyncAt ?? null,
    lessonCount: status?.lessonCount ?? 0,
    warnings: status?.warnings ?? [],
    ...(status?.error === undefined ? {} : { error: status.error }),
    // 桥接 v2 起内嵌的当前课状态快照（payload.status，docs/05 §3.4）：
    // `ClassIslandStatus.status` 已是 shared 的具名字段（v3 契约），不再是运行时透传。
    ...(status?.status === undefined ? {} : { status: status.status }),
    // 提醒通道状态（v3）：可用性与最近一次结果，设置页就地回显
    notify: notifier.getState(),
  }
}

/** 设置页「测试连接」：立即按当前配置解析一次（临时实例，不影响缓存中的 provider）。 */
async function testClassIsland(): Promise<ClassIslandTestResult> {
  const schedule = settings?.get().modes.classroom.schedule
  const config = schedule?.classisland ?? { source: 'file' as const, endpoint: '', timeoutMs: 3000 }
  const provider = new ClassIslandProvider({ ...config, logger: logger?.child('classisland') })
  const result = await provider.test(new Date())
  return {
    ok: result.ok,
    source: config.source,
    endpoint: config.endpoint,
    lessons: result.lessons,
    warnings: result.warnings,
    ...(result.error === undefined ? {} : { error: result.error }),
    // 桥接快照（v2/v3）：测试连接时一并回传，设置页可以顺手显示「当前 / 下节课」
    ...(result.status === undefined ? {} : { status: result.status }),
    elapsedMs: result.elapsedMs,
  }
}

/**
 * 当前课程表 provider（`manual` / `classisland`，docs/05 §3.4）。
 * 感知摘要与课前提醒共用此函数，保证两处看到同一份课表。
 */
function currentScheduleProvider(): IScheduleProvider {
  const classroom = settings!.get().modes.classroom
  return resolveScheduleProvider(classroom, { classisland: classIslandProviderFor() })
}

/**
 * 长上下文摘要器（docs/06 §4）。
 *
 * 复用 Agent 共享的 provider 工厂：摘要是一次普通的非流式对话请求，天然继承
 * 用户配置的默认模型（含 Center 官方模型）/ 代理 / 重试策略与启动自愈。
 * 失败向上抛，由 `compressHistory` 退回纯截断 —— 摘要失败绝不能拖垮用户这次提问。
 */
function createSummarizer(
  provider: AgentProviderFactory,
): (input: {
  dropped: Array<{ role: string; content: string }>
  previousSummary?: string
}) => Promise<string> {
  return async (input) => {
    const config = provider.create()
    if (config === undefined) throw new Error('尚无可用模型配置，跳过摘要')
    const transcript = input.dropped
      .map((message) => `${message.role === 'user' ? '用户' : '助手'}：${message.content}`)
      .join('\n')
    const prompt = [
      input.previousSummary === undefined
        ? '请把下面这段对话压缩成要点摘要。'
        : '这是对话的累计摘要与新增片段，请合并更新为一份要点摘要。',
      '要求：保留用户的目标、已确认的结论、未完成事项与关键事实；',
      '去掉寒暄与重复；用中文；不超过 300 字；只输出摘要正文。',
      input.previousSummary === undefined ? '' : `\n【已有摘要】\n${input.previousSummary}`,
      `\n【新增对话】\n${transcript}`,
    ]
      .filter((part) => part !== '')
      .join('\n')

    let text = ''
    for await (const event of config.provider.chat({
      model: config.model,
      messages: [{ role: 'user', content: prompt }],
    })) {
      if (event.type === 'text') text += event.delta
      if (event.type === 'error') throw new Error(event.message)
    }
    return text
  }
}

/**
 * 智慧提醒汇总器（v40，docs/07 §4）。
 *
 * 与 `createSummarizer` 同款裸 `provider.chat`：一次普通的非流式请求，
 * 不进会话、不落 job、不污染历史。模型来自 Agent 共享 provider 工厂
 * （全局默认模型，含 Center 官方模型 / 代理 / 启动自愈 / 用量计量）。
 * 提示词首行带 `SMART_DIGEST_PROMPT_MARKER`（离线桩模型据此分流，见 smart-reminder.ts）。
 * 无可用模型 / 失败时返回 `null` —— `SmartReminderService` 会回落为逐条纯文本投递
 * （不丢提醒），因此这里不重试。
 */
function createSmartReminderSummarizer(
  provider: AgentProviderFactory,
  log: Logger,
): (entries: readonly SmartReminderEntry[]) => Promise<string | null> {
  return async (entries) => {
    const config = provider.create()
    if (config === undefined) {
      log.info('尚无可用模型配置，免打扰期汇总按纯文本回落')
      return null
    }

    let text = ''
    for await (const event of config.provider.chat({
      model: config.model,
      messages: [{ role: 'user', content: buildDigestPrompt(entries) }],
    })) {
      if (event.type === 'text') text += event.delta
      if (event.type === 'error') throw new Error(event.message)
    }
    const cleaned = stripDigestMarker(text).trim()
    return cleaned === '' ? null : cleaned
  }
}

/**
 * 退出收尾（P1-12：调用方是 `before-quit` 的「先挡后退」协议）。
 *
 * ⚠️ 这里**不再**调用 `windows.prepareQuit()`（旧实现在首个 `await automationStore.flush()`
 * **之后**才调，于是置位 `quitting` 被推到了异步之后 —— 各窗口 close 早已到达并取消了整次退出，
 * 见 `before-quit` 的注释）。置位已提前到 `before-quit` 的同步段，本函数只负责**收尾落盘**：
 * 段落顺序（先停在途、再逐层 flush、最后关日志）保持不变。
 *
 * 调用方必须 `.finally(() => app.quit())`：本函数**不是**退出动作，只是退出前的收尾。
 */
async function shutdown(): Promise<void> {
  logger?.info('Aurora 退出中')
  disposeIpc?.()
  await childTaskService?.shutdown()
  repoMapPort?.dispose()
  // Computer Use 先停：隐藏浮层、释放合成输入、结束会话（宿主 kill 前会 release_all）
  unregisterComputerUseStopHotkey()
  computerUseService?.dispose()
  if (computerUseBackends !== undefined) await computerUseBackends.dispose()
  else void computerUseHost?.stop()
  // 内置浏览器会话要先收掉：detach 调试器、停空闲计时器、推 released（标签交给用户）
  browserAgent?.dispose()
  // PTY shell 先收掉：孤儿 conpty 进程会一直挂着，比任何落盘失败都难看
  terminalService?.dispose()
  // 隔离执行端：停止全部受管进程树、关闭 broker（Job 句柄随进程退出关闭即杀树）。
  if (processReconcileTimer !== undefined) {
    clearInterval(processReconcileTimer)
    processReconcileTimer = undefined
  }
  await persistentProcessService?.dispose()
  persistentProcessService = undefined
  processPolicyGenerations.clear()
  await sandboxDriver?.dispose()
  centerConnector?.dispose()
  if (centerCatalogTimer !== undefined) {
    clearInterval(centerCatalogTimer)
    centerCatalogTimer = undefined
  }
  sessionBridge?.dispose()
  agentActivityDetach?.()
  agentActivityDetach = undefined
  activeAgentRequests.clear()
  perception?.stop()
  agent?.dispose()
  updater?.dispose()
  // 全局快捷键必须在退出前注销，否则会残留到进程消亡（Electron 只在正常退出时自动清）
  hotkeys?.dispose()
  edgeBarScheduler?.stop()
  // 智慧提醒：停评估节拍（队列已落盘；跨重启的遗留由下次启动补结算）
  smartReminderService?.stop()
  if (awarenessGlowHideTimer !== undefined) {
    clearTimeout(awarenessGlowHideTimer)
    awarenessGlowHideTimer = undefined
  }
  windows?.hideAwarenessGlow()
  personalContext?.sync(true)
  windows?.hideQuietHint()
  offQuietHintSettings?.()
  offQuietHintSettings = undefined
  quietHintSession?.dispose()
  quietHintSession = undefined
  gameMode?.stop()
  // 主动引导：让在途的敏感工具确认立即失败，不留下悬挂的 Promise
  proactiveScheduler?.dispose()
  // 自动化引擎：停评估、清在途 Agent 运行监听，并落盘定义与历史
  automationEngine?.stop()
  await automationStore?.flush().catch((error: unknown) => {
    logger?.warn('退出前落盘自动化数据失败', { error: String(error) })
  })
  // 分类管线：先停监听（不再进新文件），再排在途任务，最后落盘流水
  await fileWatcher?.stop().catch(() => undefined)
  await classification?.drain().catch(() => undefined)
  await classification?.close().catch(() => undefined)
  fileAwarenessAnalyzer?.dispose()
  await fileAwareness?.close().catch((error: unknown) => {
    logger?.warn('退出前关闭文件自感知失败', { error: String(error) })
  })
  extractPool?.close()
  awarenessExtractPool?.close()
  previewExtractPool?.close()
  previewExtractor?.clear()
  await fileLayout?.dispose().catch(() => undefined)
  officePool?.close()
  // 流光提醒先收尾：清掉兜底定时器与队列，退出过程中不再操作已经开始销毁的窗口
  bannerService?.dispose()
  // 会话与任务清单必须在退出前收尾（docs/06 §4 / §18，同一套防抖 + flush 约定）
  skillsService?.stopWatching()
  // 插件子进程先停（拒绝在途 RPC、释放句柄），再继续落盘
  dialogManager?.dispose()
  await widgetManager?.dispose().catch((error: unknown) => {
    logger?.warn('退出前关闭桌面小组件失败', { error: String(error) })
  })
  await pluginManager?.stopAll().catch((error: unknown) => {
    logger?.warn('退出前停止插件进程失败', { error: String(error) })
  })
  await sessions?.flush().catch((error: unknown) => {
    logger?.warn('退出前落盘会话失败', { error: String(error) })
  })
  await usageStats?.flush().catch((error: unknown) => {
    logger?.warn('退出前落盘用量账本失败', { error: String(error) })
  })
  await centerTransferStore?.flush().catch((error: unknown) => {
    logger?.warn('退出前落盘文件传输账本失败', { error: String(error) })
  })
  await todoPort?.flush().catch((error: unknown) => {
    logger?.warn('退出前落盘任务清单失败', { error: String(error) })
  })
  await snapshotPort?.flush().catch((error: unknown) => {
    logger?.warn('退出前落盘快照索引失败', { error: String(error) })
  })
  await jobStore?.flush().catch((error: unknown) => {
    logger?.warn('退出前落盘任务失败', { error: String(error) })
  })
  await mcp?.close().catch((error: unknown) => {
    logger?.warn('退出前关闭 MCP 连接失败', { error: String(error) })
  })
  try {
    await settings?.flush()
  } catch (error) {
    logger?.warn('退出前落盘配置失败', { error: String(error) })
  }
  tray?.destroy()
  await traceWriter?.close()
  await logger?.close()
}

/**
 * 同步「开机自启」到系统（Windows 注册表 Run 项，由 Electron 维护）。
 * 幂等：仅在当前状态与期望不一致时写入，避免每次启动都改注册表。
 */
/** 流光渲染层退场动画约 620ms；原生窗口多留一帧再隐藏，避免裁掉尾段。 */
const AWARENESS_GLOW_FADE_OUT_MS = 680

function awarenessGlowShouldShow(): boolean {
  if (settings === undefined || windows === undefined || fileAwareness === undefined) return false
  const current = settings.get()
  const status = fileAwareness.status()
  return shouldShowAwarenessGlow({
    edgeBarEnabled: current.general.edgeBar.enabled,
    edgeBarVisible: windows.isVisible('edge-bar'),
    needsOnboarding: settings.needsOnboarding(),
    edgeBarQuiet: isQuietHour(new Date(), current.general.edgeBar.quietHours),
    systemQuiet: isQuietHour(new Date(), current.advanced.quietHours),
    awarenessEnabled: status.enabled,
    consentAccepted: status.consentAccepted,
    knowledgeDirAvailable: status.knowledgeDirAvailable,
    // v33：流光特效总开关。缺字段按开启兜底（`!== false`）—— 与 Schema 的 `.default(true)`
    // 同一口径，不允许出现「Schema 说开、这里按关」的第二套默认值。
    awarenessGlow: current.appearance.awarenessGlow !== false,
    ...(status.analysisProgress === undefined ? {} : { stage: status.analysisProgress.stage }),
  })
}

/**
 * 四周流光的唯一显隐入口。
 *
 * 主进程只负责创建 / 显示 / 收起透明浮层；动画本身在渲染层用合成分层完成。分析结束后
 * 等一帧级的淡出窗口再隐藏，若同一时间重新开始分析则直接取消隐藏。
 */
function syncAwarenessGlow(): void {
  if (windows === undefined) return
  if (awarenessGlowHideTimer !== undefined) {
    clearTimeout(awarenessGlowHideTimer)
    awarenessGlowHideTimer = undefined
  }
  if (awarenessGlowShouldShow()) {
    windows.showAwarenessGlow()
    return
  }
  if (!windows.isAwarenessGlowVisible()) return
  awarenessGlowHideTimer = setTimeout(() => {
    awarenessGlowHideTimer = undefined
    if (!awarenessGlowShouldShow()) windows?.hideAwarenessGlow()
  }, AWARENESS_GLOW_FADE_OUT_MS)
  awarenessGlowHideTimer.unref?.()
}

/**
 * 界面明暗档位的唯一落地入口（v32，docs/07 §5.1）。
 *
 * `appearance.theme` → `nativeTheme.themeSource`；渲染层不经过这里，它照旧只读
 * `prefers-color-scheme`（`nativeTheme` 变更会同步过去），因此「改完即时生效」不需要重建窗口。
 *
 * 三条口径：
 * - **截图运行独占**：`AURORA_CAPTURE_THEME` 有值时整个跳过（两档主题基线不被用户设置顶掉）；
 * - 值没变就不赋值：避免无谓的 `updated` 广播与四窗底色同步；
 * - 配置还没加载（`settings === undefined`）时直接返回 —— 启动时序上它先于窗口创建。
 */
function syncThemeSource(): void {
  const current = settings?.get()
  if (current === undefined || captureThemeOverride !== undefined) return
  const theme = current.appearance.theme
  if (nativeTheme.themeSource === theme) return
  nativeTheme.themeSource = theme
  logger?.info('界面明暗档位已切换', { theme })
}

function syncLaunchAtLogin(enabled: boolean): void {
  try {
    const current = app.getLoginItemSettings()
    if (current.openAtLogin === enabled) return
    app.setLoginItemSettings({ openAtLogin: enabled })
    logger?.info('已更新开机自启设置', { openAtLogin: enabled })
  } catch (error) {
    logger?.warn('设置开机自启失败（不影响主流程）', { error: String(error) })
  }
}

/**
 * `ProactiveScheduler` → IPC 依赖面（`ProactiveLike`）的适配。
 *
 * 只做命名对齐（`onSensitiveTool` ↔ `onRequest`）：调度器是纯 `agent-core` 风格的
 * 业务实现，IPC 契约用的是名字更中性的 `onRequest`，两者不必强绑。
 */
function adaptProactive(scheduler: ProactiveScheduler): ProactiveLike {
  return {
    requestSensitiveToolConfirm: (input) => scheduler.requestSensitiveToolConfirm(input),
    resolve: (confirmId, approved, always) => scheduler.resolve(confirmId, approved, always),
    rejectAll: (reason) => scheduler.rejectAll(reason),
    onRequest: (listener) => scheduler.onRequest(listener),
  }
}

/**
 * 让分类管线与当前配置对齐（docs/05 §3.1）：
 * 仅在 ClassRoom 激活且已配置感知文件夹时监听；否则停掉，避免无谓的 I/O。
 * 感知文件夹变化时重建监听（`watch()` 本身幂等）。
 */
/**
 * 工具注册表的**唯一**同步入口（docs/06 §11、§12、§14、§18/§19）。 *
 * 四个装配器必须一起同步：
 * - `computerTools`：按 `agent.tools.*` 重建全部电脑操控工具；
 * - `settingsTool`：重建 `set_setting`（不受 `agent.tools.enabled` 影响，见 tools/index.ts）；
 * - `extensionTools`：重建扩展工具七件套（同样不受 `agent.tools.enabled` 影响）；
 * - `agentCoreTools`：重建 todo_write / todo_read / task（同样不受门控，见 tools/index.ts）。
 *
 * 拆开写会让「改开关后工具表变化」的时机不一致：后三者不依赖 `agent.tools.enabled`，
 * 但都与电脑操控工具共用同一张注册表，必须在同一拍完成重建。
 */
/** Aurora Center 连接状态（center:status IPC 的展示口径，docs/12） */
function centerStatus(): CenterConnectionStatus {
  const info = centerConnector?.status()
  const conn = centerConnector?.connectionState()
  return {
    enabled: info?.enabled ?? false,
    connected: info?.connected ?? false,
    serverUrl: info?.serverUrl ?? '',
    displayName: info?.displayName ?? '',
    state: conn?.state ?? 'disabled',
    ...(conn?.lastError === undefined ? {} : { lastError: conn.lastError }),
  }
}

/**
 * 取（必要时生成并持久化）本机 clientId。
 *
 * 旧版只有设置页展示、没有任何生成逻辑，连接器因 clientId 为空永远停在
 * 「尚未配置」——那正是「配对两端没反应」的根因。账号登录与设备授权登录
 * 共用这一份，避免两处漂移。
 */
function ensureCenterClientId(): Result<string> {
  if (settings === undefined) return err('E_INVALID_STATE', '配置存储尚未就绪')
  const existing = settings.get().center.clientId.trim()
  if (existing !== '') return ok(existing)
  const clientId = `aurora-${randomUUID()}`
  const saved = settings.mutate((draft) => {
    draft.center.clientId = clientId
  })
  if (saved === undefined) return err('E_IO', '无法保存客户端 ID，请重试')
  return ok(clientId)
}

/**
 * 登录成功的**公共落库**（账号登录与设备授权登录共用，docs/12 §3/§4.3）：
 * 令牌先进凭据链路（safeStorage 不可用时留在内存 = 本次运行有效），再落普通配置；
 * enabled / serverUrl / account 变化经 settings:changed 驱动连接器自动重连。
 */
async function persistCenterLogin(
  token: string,
  account: string,
  serverUrl: string,
): Promise<Result<CenterLoginResult>> {
  if (settings === undefined) {
    return err('E_INVALID_STATE', '配置存储尚未就绪')
  }
  const persisted = settings.setSecret('center.token', token)
  const mutated = settings.mutate((draft) => {
    draft.center.enabled = true
    draft.center.serverUrl = serverUrl
    draft.center.account = account
  })
  if (mutated === undefined) {
    return err('E_IO', '登录成功但配置保存失败，请重试')
  }
  void centerModelServices?.refresh()
  return ok({ account, tokenPersisted: persisted })
}

/**
 * Aurora Center 账号登录（center:login IPC，docs/12 §3/§7，v0.2.1）：
 * 密码换客户端令牌（凭据链路落库）+ 记住账号名 + 自动启用连接。
 * 密码只在本次请求里使用，不落配置、不进日志；`center:login` 不对 AI 的
 * `set_setting` 通道开放（`center.*` 整组只读前缀不变）。
 */
async function centerLogin(request: CenterLoginRequest): Promise<Result<CenterLoginResult>> {
  const serverUrl = request.serverUrl.trim()
  const username = request.username.trim()
  const password = request.password
  if (serverUrl === '' || username === '' || password === '') {
    return err('E_INVALID_ARGUMENT', '请填写服务器地址、账号与密码')
  }
  if (settings === undefined) {
    return err('E_INVALID_STATE', '配置存储尚未就绪')
  }
  const clientIdResult = ensureCenterClientId()
  if (!clientIdResult.ok) return clientIdResult
  const outcome = await requestClientLogin(
    { serverUrl, username, password, clientId: clientIdResult.value },
    { fetchImpl: netFetch ?? fetch, logger: logger?.child('center') },
  )
  if (!outcome.ok) return err('E_AUTH', outcome.message)
  return persistCenterLogin(outcome.token, outcome.account, serverUrl)
}

/**
 * 广播设备授权登录的最终结果给渲染层（center:deviceLoginResult 推送）。
 * 监听器异常互不影响（设置页未打开时集合为空，结果只进日志）。
 */
function emitDeviceLoginResult(result: CenterDeviceLoginResult): void {
  for (const listener of deviceLoginListeners) {
    try {
      listener(result)
    } catch (error) {
      logger?.warn('设备授权登录结果监听器抛错', { error: String(error) })
    }
  }
}

/** 设备授权最终结果 → 落库 + 推送（approved 才落库；expired / denied / error 只推送） */
async function handleDeviceLoginOutcome(outcome: DeviceLoginOutcome): Promise<void> {
  if (outcome.status === 'approved') {
    const result = await persistCenterLogin(outcome.token, outcome.username, deviceLoginServerUrl)
    if (result.ok) {
      emitDeviceLoginResult({ status: 'approved' })
    } else {
      emitDeviceLoginResult({ status: 'error', message: result.message })
    }
    return
  }
  emitDeviceLoginResult(
    outcome.status === 'error'
      ? { status: 'error', message: outcome.message }
      : { status: outcome.status },
  )
}

/**
 * Aurora Center 设备授权登录（center:deviceLogin IPC，docs/12 §4.3）：
 * 打开确认页 + 后台轮询，**立即**回执；最终结果经 deviceLoginResult 推送。
 * 令牌拿到后的落库走 `persistCenterLogin`（与账号登录同一份），连接器自动重连。
 */
async function startCenterDeviceLogin(
  request: CenterDeviceLoginRequest,
): Promise<Result<CenterDeviceLoginStarted>> {
  const serverUrl = request.serverUrl.trim()
  if (serverUrl === '') {
    return err('E_INVALID_ARGUMENT', '请先填写服务器地址')
  }
  if (settings === undefined) {
    return err('E_INVALID_STATE', '配置存储尚未就绪')
  }
  const clientIdResult = ensureCenterClientId()
  if (!clientIdResult.ok) return clientIdResult
  // 懒创建：控制器持有 netFetch / shell.openExternal 等注入，整个生命周期复用
  //（start() 内部会先取消上一次的轮询，重复点击天然安全）。
  if (deviceLoginController === undefined) {
    deviceLoginController = new DeviceLoginController({
      fetchImpl: netFetch ?? fetch,
      logger: logger?.child('center'),
      openExternal: (url) => shell.openExternal(url),
      onResult: (outcome) => void handleDeviceLoginOutcome(outcome),
    })
  }
  deviceLoginServerUrl = serverUrl
  const started = await deviceLoginController.start({ serverUrl, clientId: clientIdResult.value })
  if (!started.started) return err('E_NETWORK', started.message)
  logger?.info('设备授权登录已发起', { serverUrl })
  return ok({ started: true, verifyUrl: started.verifyUrl })
}

function registerComputerUseStopHotkey(): void {
  if (computerUseStopRegistered) return
  try {
    computerUseStopRegistered = globalShortcut.register('Control+Alt+Shift+Esc', () => {
      logger?.info('Computer Use 全局停止快捷键触发')
      computerUseService?.stop('user')
    })
  } catch (error) {
    logger?.warn('Computer Use 停止快捷键注册失败', { error: String(error) })
    computerUseStopRegistered = false
  }
  computerUseService?.setStopHotkeyAvailable(computerUseStopRegistered)
  if (!computerUseStopRegistered) {
    logger?.warn('Computer Use 停止快捷键不可用：请用对话窗状态条 / 托盘停止')
  }
}

function unregisterComputerUseStopHotkey(): void {
  if (!computerUseStopRegistered) return
  try {
    globalShortcut.unregister('Control+Alt+Shift+Esc')
  } catch {
    // 退出路径忽略
  }
  computerUseStopRegistered = false
  computerUseService?.setStopHotkeyAvailable(false)
}

/**
 * 上一次工具面测量是否超预算（docs/06 §5.4）。
 *
 * 只在**跨阈值**时打一条日志：`syncToolRegistries()` 会随设置 / 插件变化频繁触发，
 * 每次都 warn 会把日志刷满；提示词 / 工具表本身不受影响，超限只用于提醒评审。
 */
let toolFaceOverBudget = false

function checkToolFaceBudget(): void {
  if (tools === undefined) return
  // 只统计内置：插件 / MCP 工具各有全局硬上限（docs/14 §3.1.1、docs/06 §7），
  // 再计入 65 的 ratchet 会让任何装了 3 个以上工具的插件 / MCP 永久越过阈值（docs/06 §5.4）。
  const face = measureBuiltinToolFace(tools.toLlmTools())
  const over = face.count > TOOL_FACE_BUDGET.maxTools || face.chars > TOOL_FACE_BUDGET.maxChars
  if (over && !toolFaceOverBudget) {
    logger?.warn('工具面超出预算（考虑按需注册或收敛重叠工具）', {
      ...face,
      ...TOOL_FACE_BUDGET,
    })
  } else if (!over && toolFaceOverBudget) {
    logger?.info('工具面回到预算内', face)
  }
  toolFaceOverBudget = over
}

function syncToolRegistries(): void {
  computerTools?.sync()
  settingsTool?.sync()
  extensionTools?.sync()
  // 内置浏览器（v35，docs/06 §27）：开关 / 权限档变化即时注册或摘除；关闭时收掉全部会话
  browserTools?.sync()
  // 图像工具（docs/06 §25）：换模型 / 改「支持图片输入」开关后即时注册或摘除
  imageTools?.sync()
  // Computer Use（v39，docs/06 §28）：开关 / 平台 / vision / 权限档变化即时生效
  computerUseTools?.sync()
  agentCoreTools?.sync()
  // ClassIsland 提醒工具（v3）：端点填了 / 改了就即时注册或摘除（无需重启）
  classIslandTools?.sync()
  // Aurora Center 工具（docs/12 §8）：enabled / serverUrl 变了就即时注册或摘除
  centerTools?.sync()
  // 自动化管理工具（docs/13 §8）：只读档切档即时生效
  automationTools?.sync()
  // 文件自感知工具（docs/06 §26）：启用 / 授权 / 知识库可用性变化即时生效
  awarenessTools?.sync()
  // 插件工具（docs/14）：`plugin.<id>.<name>`，默认 confirm；只读档只注册 readonly 工具；
  // 全局上限 64 的截断也在 sync() 内完成（docs/14 §3.1.1），快照留给 `plugins:list` 装饰
  const pluginFace = pluginTools?.sync()
  if (pluginFace !== undefined) pluginToolFaceSnapshot = pluginFace
  // 工具面预算（docs/06 §5.4）：内置 + MCP 注册完再测一次；超限只 warn，不阻断请求
  checkToolFaceBudget()
  // 受限开关 / 档位 / 驱动状态变化后立即核对并停止已失去授权的后台进程。
  void reconcileProcessesNow().catch(() => undefined)
}

/**
 * 插件贡献变化（启停 / 信任 / 安装 / 开发目录热重载）的统一落点。
 *
 * 工具表重建是同步的；Skill 目录重扫是异步的（`setPluginDirs` 内部会重扫并广播），
 * 因此这里不 await —— 管理器本身也不等 IPC 广播。
 */
function syncPluginContributions(): void {
  syncToolRegistries()
  if (pluginManager === undefined) return
  if (skillsService !== undefined) {
    void skillsService.setPluginDirs(pluginManager.skillDirs()).catch((error: unknown) => {
      logger?.warn('插件 Skill 目录重扫失败', { error: String(error) })
    })
  }
  // 启停 / 卸载 / 崩溃 / 重启都会走到这里：同步创建或关闭桌面小组件窗口。
  widgetManager?.sync()
  // 广播面必须覆盖所有承载插件界面的窗口：聊天右栏面板 / 页面、设置列表、
  // 提示条小组件、插件配置窗口与全部桌面小组件窗口（重启按钮的可见效果依赖它）。
  for (const name of ['chat', 'settings', 'edge-bar', 'plugin-config'] as const) {
    windows?.sendTo(name, IPC.plugins.changed, {})
  }
  widgetManager?.broadcast(IPC.plugins.changed, {})
  // Center 侧栏的插件入口跟随目录变化（docs/12 §6.5）：安装 / 卸载 / 启停 / 重启都重推快照
  centerConnector?.notifyPluginsChanged()
}

function syncClassification(): void {
  const service = classification
  const watcher = fileWatcher
  if (service === undefined || watcher === undefined || settings === undefined) return

  const current = settings.get()
  const classroom = current.modes.classroom
  const shouldWatch = current.modes.current === 'classroom' && classroom.watchDir !== ''

  // 课前提醒（内置自动化）由常驻的自动化引擎承接（docs/13 §6）：引擎每次 tick 现读
  // 「当前模式 + preClassReminder / preClassOpenFolder」，不再在这里做启停同步。

  if (!shouldWatch) {
    void watcher.stop()
    service.reconfigure()
    return
  }
  if (watcher.watchDir === classroom.watchDir) {
    service.reconfigure()
    return
  }
  void watcher
    .watch(classroom.watchDir)
    .then(() => service.reconfigure())
    .catch((error: unknown) => {
      logger?.warn('启动文件监听失败（分类功能不可用，不影响其它功能）', {
        error: String(error),
      })
    })
}

/**
 * 走**真实工具**写一条配置（自测用）。
 *
 * 刻意调 `set_setting.execute` 而不是 `settingsPort.write`：这样 crash 矩阵覆盖的
 * 是模型真正会走到的那条链路（内核工具的参数解析 / 可写性前置校验 / 异常收敛），
 * 而不是只测端口。确认卡片不在自测里弹（`execute` 由内核在循环中调用 `confirmTool` 之前
 * 就已经过参数校验），因此不会白等 60s。
 */
async function writeSettingThroughTool(
  tool: ToolDefinition,
  path: string,
  value: unknown,
): Promise<{ rejected: boolean; note: string }> {
  try {
    const result = await tool.execute(
      { action: 'set', values: [{ path, value }] },
      { sessionId: 'smoke' },
    )
    return {
      rejected: result.isError === true,
      note: result.content.slice(0, 120).replace(/\s+/g, ' '),
    }
  } catch (error) {
    // 工具把内建异常收敛成 isError；真抛出来说明**异常冒泡进了工具循环**，
    // 正是本步要防的「AI 改设置导致整轮对话中断」，如实记成失败。
    return { rejected: false, note: `异常冒泡：${String(error)}` }
  }
}

/** 模式层（`ModeWindowPort`）发起的通知（docs/05 §3.3）。 */
function notify(title: string, body: string, openPath?: string): void {
  if (notifications === undefined) {
    logger?.info('通知（通知服务尚未就绪）', { title, body, openPath })
    return
  }
  notifications.notify({ title, body, ...(openPath === undefined ? {} : { openPath }) })
}

/**
 * 流光提醒的运行态（仅开发自测）：服务侧队列 + 两个内部窗口的**原生**可见性。
 *
 * 为什么两者都读：服务说「有一条正在显示」与窗口真的可见是两件事 ——
 * 窗口没建起来 / 建了但没 show 时，只看服务字段会给出假绿。
 */
function bannerDiagnostics(): BannerDiagnostics {
  const service = bannerService?.diagnostics() ?? { visible: false, pending: 0, shownCount: 0 }
  const state = windows?.getBannerDiagnostics()
  return {
    ...service,
    cardVisible: state?.card.visible === true,
    glowVisible: state?.glow.visible === true,
    ...(state?.card.bounds === undefined ? {} : { cardWidth: state.card.bounds.width }),
  }
}

/**
 * 仅开发自测：手动推一条 / 收一条流光提醒（`IPC.app.smokeBanner`）。
 *
 * 三个真实入口都不适合当自测触发器（Agent 要跑一整轮模型、插件要装包、提问要等 3 分钟），
 * 因此留这一个受 `smokeMode` 保护的口子，只验证「show → 两扇窗可见 → dismiss → 都不可见」。
 */
function smokeBannerAction(action: 'show' | 'dismiss'): BannerDiagnostics {
  if (bannerService !== undefined) {
    if (action === 'show') {
      bannerService.show(
        {
          title: '流光提醒自测',
          body: '这是一条仅开发自测可见的提醒。',
          speak: false,
          sound: false,
          // 每次调用换一个 key：自测只该验证显示链路，不该被去重挡住
          dedupeKey: `smoke:banner:${Date.now()}`,
        },
        { source: 'smoke' },
      )
    } else {
      const id = bannerService.currentId()
      if (id !== '') bannerService.dismiss(id)
    }
  }
  return bannerDiagnostics()
}

/** 系统通知载体（docs/05 §3.3）。展示失败返回 false，由 NotificationService 记日志降级。 */
function createNotificationPresenter(): (request: NotificationRequest) => boolean {
  return (request) => {
    if (!Notification.isSupported()) return false
    try {
      const notification = new Notification({ title: request.title, body: request.body })
      notification.on('click', () => {
        // 带 sessionId（任务完成）→ 跳会话；否则打开文件夹。目标语义只在 handleClick 一份实现
        void notifications?.handleClick(request)
      })
      notification.show()
      return true
    } catch (error) {
      logger?.warn('系统通知不可用，已降级为日志', { error: String(error) })
      return false
    }
  }
}

/**
 * 把 Agent 共享的 provider 工厂适配成分类管线需要的形状（docs/05 §3.2 ②）。
 * 必须传 `agentProvider`（默认模型含 Center 官方 / 代理 / 启动自愈 / 用量计量），
 * **不要**在装配处另建 `createProviderFactory(...)`。
 * `OpenAiCompatProvider.chat()` 已满足 `ClassifyProvider`，这里只做结构收窄。
 */
function createClassifyFactory(factory: AgentProviderFactory): ClassifyProviderFactory {
  return {
    create: () => {
      const config = factory.create()
      if (config === undefined) return undefined
      return { provider: config.provider, model: config.model }
    },
  }
}

/** `AURORA_UPDATE_AUTODELAY_MS`：仅用于自测/发布验证，缩短启动后的自动检查延迟 */
function readAutoCheckDelay(): number | undefined {
  const raw = (process.env['AURORA_UPDATE_AUTODELAY_MS'] ?? '').trim()
  if (raw === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

function resolveTrayIcon(): string {
  const candidates = [
    join(process.resourcesPath ?? '', 'tray.png'),
    join(__dirname, '../../resources/tray.png'),
    join(app.getAppPath(), 'resources/tray.png'),
  ]
  for (const candidate of candidates) {
    if (candidate !== '' && existsSync(candidate)) return candidate
  }
  logger?.warn('未找到托盘图标，使用内置兜底图标')
  return ''
}

/**
 * 窗口 / 任务栏图标。用 256px 那张而不是 `tray.png`（16px 在任务栏上糊）。
 * 候选顺序与 `resolveTrayIcon` 一致：打包后先看 `resources/`（extraResources 带过来的），
 * 再看 dev 下的仓库资源目录。找不到就返回 undefined，交给 Electron 回落到 exe 图标。
 */
function resolveWindowIcon(): string | undefined {
  const candidates = [
    join(process.resourcesPath ?? '', 'icon-256.png'),
    join(__dirname, '../../resources/icon-256.png'),
    join(app.getAppPath(), 'resources/icon-256.png'),
  ]
  for (const candidate of candidates) {
    if (candidate !== '' && existsSync(candidate)) return candidate
  }
  logger?.warn('未找到窗口图标，任务栏沿用可执行文件图标')
  return undefined
}

function resolveBuiltinSkillsDir(): string {
  const candidates = [
    join(process.resourcesPath ?? '', 'skills'),
    join(__dirname, '../../skills'),
    join(app.getAppPath(), '..', '..', 'skills'),
    join(process.cwd(), 'skills'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return join(process.cwd(), 'skills')
}
