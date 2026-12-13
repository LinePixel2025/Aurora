/**
 * Aurora 插件契约（手写副本，字段与 `packages/shared/src/plugin/protocol.ts` 对齐）。
 *
 * 插件项目不依赖 Aurora 源码时用它获得编辑器补全；升级 `apiVersion` 时以宿主文档为准。
 */

export interface PluginInfo {
  id: string
  version: string
  root: string
  dataDir: string
  isDev: boolean
}

export interface PluginStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  list(): Promise<string[]>
}

export interface PluginNet {
  fetch(input: {
    url: string
    method?: string
    headers?: Record<string, string>
    body?: string
    timeoutMs?: number
  }): Promise<{ status: number; headers: Record<string, string>; body: string }>
}

export interface PluginUsageTokenTotals {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens: number
  rounds: number
}

export interface PluginUsageSummary {
  days: number
  from: string
  to: string
  tokens: PluginUsageTokenTotals & {
    cacheHitRate: number
    background: PluginUsageTokenTotals
  }
  images: { generated: number }
  voice: { tts: number; ttsChars: number; stt: number; sttChars: number }
  daily: Array<{
    date: string
    tokens: PluginUsageTokenTotals & { cacheHitRate: number }
    images: number
    voice: { tts: number; stt: number }
  }>
}

export interface PluginTransferRecord {
  id: string
  direction: 'upload' | 'download'
  transport: 'relay' | 'lan'
  name: string
  size: number
  completedAt: string
  /** 本机源文件 / 落盘文件路径（绝对路径） */
  path?: string
  /** Center 文件索引 id（局域网直传没有） */
  fileId?: string
}

export interface PluginTransferProgress {
  id: string
  direction: 'upload' | 'download'
  transport: 'relay' | 'lan'
  name: string
  totalBytes: number
  receivedBytes: number
  bytesPerSecond: number
  startedAt: string
  /** cancelled = 用户主动取消（不是失败） */
  state: 'active' | 'done' | 'failed' | 'cancelled'
  error?: string
}

export interface PluginTransferPrepared {
  /** 局域网接收地址（一次性票据，5 分钟内有效） */
  urls: string[]
  token: string
  expiresAt: string
}

export interface PluginDialogOpenInput {
  dialogId: string
  /** 初始参数（≤ 64 KB）；每次 invokeDialog 以 `init` 字段提供 */
  params?: unknown
}

export interface PluginDialogOpenResult {
  /** true = 确定 / 提交；false = 取消 / 关闭 / 超时 */
  submitted: boolean
  /** 声明式控件值（bind → value）；页面型为空对象 */
  values: Record<string, unknown>
  /** 插件 invokeDialog 返回的 data */
  data?: unknown
}

export interface PluginUi {
  openPanel(panelId: string): Promise<void>
  toast(message: string, kind?: 'info' | 'error'): Promise<void>
  panelEvent(input: {
    panelId?: string
    widgetId?: string
    event: string
    payload?: unknown
  }): Promise<void>
  /** 打开清单声明的临时输入窗口（需 `ui.dialogs` 权限；结算后窗口销毁） */
  openDialog(input: PluginDialogOpenInput): Promise<PluginDialogOpenResult>
}

export interface PluginContext {
  plugin: PluginInfo
  config: Readonly<Record<string, unknown>>
  storage: PluginStorage
  usage: {
    /** 本机最近 N 天的 Token / 生图 / 语音用量（N 缺省 30，夹取到 1–90） */
    summary(query?: { days?: number }): Promise<PluginUsageSummary>
  }
  /** 本机文件传输（需 `transfer` 权限） */
  transfer: {
    /** 已完成的记录（时间倒序；limit 缺省 50，上限 200） */
    list(input?: { limit?: number }): Promise<PluginTransferRecord[]>
    /** 正在进行的传输快照 */
    active(): Promise<PluginTransferProgress[]>
    /** 取消一条在途传输；未知 / 已终态返回 false */
    cancel(input: { id: string }): Promise<boolean>
    /** 清空传输账本（只清元数据，不删文件本体） */
    clear(): Promise<{ cleared: number }>
    /** 发起一次局域网接收，返回一次性票据 */
    prepare(input: { name: string; size: number }): Promise<PluginTransferPrepared>
  }
  net: PluginNet
  notify(input: { title: string; body: string }): Promise<boolean>
  /** 流光提醒（屏幕顶端流光 + 置顶卡片）：需 `notifications` 权限 */
  banner(input: { title: string; body: string; speak?: boolean; sound?: boolean }): Promise<boolean>
  progress: {
    start(input: { title: string; body?: string }): Promise<{ id: string } | null>
    update(
      id: string,
      input: { body?: string; progress?: number; detail?: string },
    ): Promise<boolean>
    finish(id: string): Promise<boolean>
  }
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, detail?: unknown): void
  emitEvent(name: string, payload?: unknown): Promise<void>
  ui: PluginUi
  signal: AbortSignal
}

export interface PluginToolResult {
  content: string
  isError?: boolean
  summary?: string
}

export interface PluginCommandResult {
  prompt?: string
  summary?: string
}

export interface PluginAutomationActionResult {
  summary?: string
}

export interface PluginPanelResult {
  schema?: unknown
  toast?: string
  /** 页面型面板：原样交给 `auroraPlugin.request()` 的调用方 */
  data?: unknown
}

/** 小组件调用与面板同形。 */
export type PluginWidgetResult = PluginPanelResult

/** 临时对话框（声明式与页面型共用）：返回 close 即关闭并结算 openDialog。 */
export interface PluginDialogResult extends PluginPanelResult {
  close?: boolean
  submitted?: boolean
  /** close: false 时保留窗口并展示这条错误 */
  message?: string
  error?: string
}

export interface PluginModule {
  activate?(ctx: PluginContext): void | Promise<void>
  deactivate?(): void | Promise<void>
  invokeTool?(
    name: string,
    input: Record<string, unknown>,
    ctx: PluginContext,
  ): PluginToolResult | Promise<PluginToolResult>
  invokeCommand?(
    name: string,
    args: string,
    ctx: PluginContext,
  ): PluginCommandResult | Promise<PluginCommandResult>
  invokeAutomationAction?(
    name: string,
    params: Record<string, unknown>,
    ctx: PluginContext,
  ): PluginAutomationActionResult | Promise<PluginAutomationActionResult>
  invokePanel?(
    panelId: string,
    method: string,
    params: unknown,
    ctx: PluginContext,
  ): PluginPanelResult | Promise<PluginPanelResult>
  invokeWidget?(
    widgetId: string,
    method: string,
    params: unknown,
    ctx: PluginContext,
  ): PluginWidgetResult | Promise<PluginWidgetResult>
  invokeDialog?(
    dialogId: string,
    method: string,
    params: unknown,
    ctx: PluginContext,
  ): PluginDialogResult | Promise<PluginDialogResult>
  onEvent?(event: string, payload: unknown, ctx: PluginContext): void | Promise<void>
  onConfigChanged?(
    config: Readonly<Record<string, unknown>>,
    ctx: PluginContext,
  ): void | Promise<void>
}
