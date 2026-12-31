/**
 * Preload：把主进程能力以白名单形式暴露给渲染层（docs/02 §2.1、§6）。
 *
 * 安全约定：`contextIsolation: true` + `sandbox: true` + `nodeIntegration: false`，
 * 渲染层只能看到 `window.aurora`，事件订阅返回解除函数（卸载时自动解绑）。
 *
 * 依赖约定：本文件必须**自包含**——只 `require('electron')`，
 * 通道常量取自 `./channels.js`（字符串字面量表，编译期与共享契约比对）。
 * 不要在这里 import `@aurora/shared`：沙箱化 preload 无法解析工作区包。
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AuroraApi, Result } from '@aurora/shared'
import { PRELOAD_CHANNELS as IPC } from './channels.js'

function invoke<T>(channel: string, ...args: unknown[]): Promise<Result<T>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<Result<T>>
}

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: unknown, payload: T): void => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.removeListener(channel, handler)
  }
}

/**
 * 取拖入文件的**绝对路径**（docs/07 §2.3）。
 *
 * Electron 32 起 `File.path` 已被移除，必须走 `webUtils.getPathForFile`。
 * 这个能力只能在 preload 里提供（渲染进程拿不到文件系统路径），
 * 因此单独暴露一个同步方法，而不是把 File 对象塞进 IPC
 * （File 不可结构化克隆，塞过去会直接抛错）。
 */
function filePathOf(file: File): string {
  try {
    return webUtils.getPathForFile(file)
  } catch {
    return ''
  }
}

/**
 * DWM 原生 Acrylic 只在 Windows 11 22H2（build 22621）及以上可用。
 *
 * 与主进程 `window-manager.ts` 的 `supportsNativeWindowMaterial()` 是**同一份判据**
 * （沙箱 preload 不能 import 工作区包，只能各写一份，改动时两处同步）。
 * 低版本上 Electron 的 `setBackgroundMaterial` 静默 no-op、不抛错，渲染层只能靠这个
 * 同步布尔值把 `data-glass` 压成 off，否则半透明面板会叠在无模糊的透明窗口上。
 */
function supportsNativeWindowMaterial(): boolean {
  if (process.platform !== 'win32') return false
  const build = Number(process.getSystemVersion().split('.')[2] ?? '')
  return Number.isInteger(build) && build >= 22621
}

const api: AuroraApi = {
  app: {
    nativeGlassSupported: supportsNativeWindowMaterial(),
    getInfo: () => invoke(IPC.app.getInfo),
    quit: () => ipcRenderer.invoke(IPC.app.quit) as Promise<void>,
    openPath: (request) => invoke(IPC.app.openPath, request),
    openLogs: () => invoke(IPC.app.openLogs),
    getSmokeDiagnostics: () => invoke(IPC.app.smokeDiagnostics),
    smokeDropFile: (request) => invoke(IPC.app.smokeDropFile, request),
    smokeBanner: (action) => invoke(IPC.app.smokeBanner, action),
  },
  project: {
    status: () => invoke(IPC.project.status),
    pickDirectory: () => invoke(IPC.project.pickDirectory),
  },
  snapshots: {
    list: (request) => invoke(IPC.snapshots.list, request),
    restore: (request) => invoke(IPC.snapshots.restore, request),
    prune: (request) => invoke(IPC.snapshots.prune, request),
  },
  settings: {
    get: () => invoke(IPC.settings.get),
    update: (patch) => invoke(IPC.settings.update, patch),
    reset: () => invoke(IPC.settings.reset),
    setSecrets: (entries) => invoke(IPC.settings.setSecret, entries),
    hasSecret: (path) => invoke(IPC.settings.hasSecret, path),
    clearSecret: (path) => invoke(IPC.settings.clearSecret, path),
    exportRedacted: () => invoke(IPC.settings.exportRedacted),
    onChanged: (listener) => subscribe(IPC.settings.changed, listener),
  },
  mode: {
    list: () => invoke(IPC.mode.list),
    set: (id) => invoke(IPC.mode.set, id),
    completeGuide: (id) => invoke(IPC.mode.completeGuide, id),
    resetGuide: (id) => invoke(IPC.mode.resetGuide, id),
    guideStart: (id) => invoke(IPC.mode.guideStart, id),
    guideAnswer: (id, answer) => invoke(IPC.mode.guideAnswer, id, answer),
    guideReset: (id) => invoke(IPC.mode.guideReset, id),
    onChanged: (listener) => subscribe(IPC.mode.changed, listener),
  },
  llm: {
    testConnection: (request) => invoke(IPC.llm.testConnection, request),
    listModels: (request) => invoke(IPC.llm.listModels, request),
  },
  tts: {
    synthesize: (request) => invoke(IPC.tts.synthesize, request),
    testConnection: (request) => invoke(IPC.tts.testConnection, request),
    listModels: (request) => invoke(IPC.tts.listModels, request),
  },
  stt: {
    transcribe: (request) => invoke(IPC.stt.transcribe, request),
  },
  imagegen: {
    generate: (request) => invoke(IPC.imagegen.generate, request),
    read: (request) => invoke(IPC.imagegen.read, request),
  },
  preview: {
    // 右栏「文件」预览（docs/07 §2.3）：路径边界与大小上限都在主进程侧判定
    read: (request) => invoke(IPC.preview.read, request),
    // 列目录（小文件管理器，2026-10-03）：同样只在主进程侧解析边界与读盘
    list: (request) => invoke(IPC.preview.list, request),
    // Agent 展示推送（show_preview 工具）：主进程 → 渲染层，on/off 成对
    onShow: (listener) => subscribe(IPC.preview.show, listener),
    // Office 版式（2026-11-12）：manifest 只带首页，其余页按 index 单取，避免一次推 N 张图
    render: (request) => invoke(IPC.preview.render, request),
    renderPage: (request) => invoke(IPC.preview.renderPage, request),
    // 交给系统（默认程序打开 / 资源管理器定位）：边界校验与 read 同源，都在主进程侧
    open: (request) => invoke(IPC.preview.open, request),
  },
  browser: {
    // 站点自开标签（target="_blank" / window.open 的 http(s) 目标）：主进程 → 渲染层，成对
    onOpenTab: (listener) => subscribe(IPC.browser.openTab, listener),
    // Agent 内置浏览器（v35，docs/06 §27）：建标签请求 / 状态推送 / 回执 / 停止
    onAgentOpen: (listener) => subscribe(IPC.browser.agentOpen, listener),
    onAgentStatus: (listener) => subscribe(IPC.browser.agentStatus, listener),
    agentReport: (request) => invoke(IPC.browser.agentReport, request),
    agentStop: (request) => invoke(IPC.browser.agentStop, request),
  },
  terminal: {
    // 右栏「终端」（docs/07 §2.3）：PTY 交互终端，输出经 data/exit 推送（on/off 成对）
    create: (request) => invoke(IPC.terminal.create, request),
    input: (request) => invoke(IPC.terminal.input, request),
    resize: (request) => invoke(IPC.terminal.resize, request),
    kill: (request) => invoke(IPC.terminal.kill, request),
    onData: (listener) => subscribe(IPC.terminal.data, listener),
    onExit: (listener) => subscribe(IPC.terminal.exit, listener),
  },
  process: {
    list: (request) => invoke(IPC.process.list, request),
    stop: (request) => invoke(IPC.process.stop, request),
    onChanged: (listener) => subscribe(IPC.process.changed, listener),
  },
  window: {
    show: (name) => invoke(IPC.window.show, name),
    hide: (name) => invoke(IPC.window.hide, name),
    toggle: (name) => invoke(IPC.window.toggle, name),
    showChat: () => invoke(IPC.window.showChat),
    setPosition: (name, position) => invoke(IPC.window.setPosition, name, position),
    setEdgeBarExpanded: (expanded) => invoke(IPC.window.setEdgeBarExpanded, expanded),
    minimize: (name) => invoke(IPC.window.minimize, name),
    toggleMaximize: (name) => invoke(IPC.window.toggleMaximize, name),
    getState: () => invoke(IPC.window.getState),
    onStateChanged: (listener) => subscribe(IPC.window.stateChanged, listener),
  },
  perception: {
    summary: () => invoke(IPC.perception.summary),
  },
  skills: {
    list: () => invoke(IPC.skills.list),
    rescan: () => invoke(IPC.skills.rescan),
    status: () => invoke(IPC.skills.status),
  },
  // 子代理定义起草（v0.8.1，docs/06 §19.6）：设置页新建子代理的 Aurora 起草，只回草稿
  subagents: {
    draft: (request) => invoke(IPC.subagents.draft, request),
  },
  hotkey: {
    status: () => invoke(IPC.hotkey.status),
    onChanged: (listener) => subscribe(IPC.hotkey.changed, listener),
  },
  classisland: {
    status: () => invoke(IPC.classisland.status),
    test: () => invoke(IPC.classisland.test),
    notify: (request) => invoke(IPC.classisland.notify, request),
  },
  trace: {
    list: (request) => invoke(IPC.trace.list, request),
    exportPage: (request) => invoke(IPC.trace.exportPage, request),
  },
  chat: {
    childTasks: (request) => invoke(IPC.chat.childTasks, request),
    send: (request) => invoke(IPC.chat.send, request),
    abort: (requestId) => invoke(IPC.chat.abort, requestId),
    onEvent: (listener) => subscribe(IPC.chat.event, listener),
    history: (request) => invoke(IPC.chat.history, request),
    sessions: () => invoke(IPC.chat.sessions),
    // 远程会话激活推送（docs/12 §6.3）：Center 让主界面切会话时由主进程推
    onRemoteActivate: (listener) => subscribe(IPC.chat.remoteActivate, listener),
    // 远程会话可见性变更推送（docs/12 §5 第 8 步）：Center 开关左栏可见性后由主进程推
    onCenterVisibilityChanged: (listener) => subscribe(IPC.chat.centerVisibilityChanged, listener),
    // 会话删除推送（docs/07 §2.3）：主进程删成功后广播被删 id，各窗口重拉列表并对齐当前会话
    onSessionDeleted: (listener) => subscribe(IPC.chat.sessionDeleted, listener),
    // 会话自动标题推送（docs/06 §4）：生成成功后原位更新列表，不重新水合消息
    onSessionTitleChanged: (listener) => subscribe(IPC.chat.sessionTitleChanged, listener),
    // 轮终改动汇总推送（2026-11-07，docs/06 §4.2）：只在内存，供对话尾部卡片
    onTurnChanges: (listener) => subscribe(IPC.chat.turnChanges, listener),
    // 会话三分（docs/06 §4）：space / projectId 只透传（纯字面量，无 Proxy 克隆问题）
    newSession: (options) => invoke(IPC.chat.newSession, options),
    // 真删除会话（docs/08 会话管理页）：不可逆，二次确认由调用方负责
    deleteSession: (sessionId) => invoke(IPC.chat.deleteSession, { sessionId }),
    // 手动压缩上下文（/compact，docs/06 §4）：渲染层斜杠命令直接调，不进 chat:send
    compact: (sessionId: string) => invoke(IPC.chat.compact, { sessionId }),
    archiveSession: (request) => invoke(IPC.chat.archiveSession, request),
    setSessionProject: (request) => invoke(IPC.chat.setSessionProject, request),
    // 会话级模型覆盖（docs/06 §3，本轮）：model 空串 = 清除覆盖
    setSessionModel: (request) => invoke(IPC.chat.setSessionModel, request),
    jobs: (request) => invoke(IPC.chat.jobs, request),
    reconcileJob: (request) => invoke(IPC.chat.reconcileJob, request),
    resumeJob: (request) => invoke(IPC.chat.resumeJob, request),
    cancelJob: (request) => invoke(IPC.chat.cancelJob, request),
    // 附件缩略图（v22 多模态输入，docs/07 §2.3）：主进程读盘 → data URL，渲染层只拿结果
    readAttachment: (request) => invoke(IPC.chat.readAttachment, request),
    // 粘贴图片暂存（2026-10-18）：写入 <userData>/pasted/ 并回路径 + 96px 预览图；
    // `data` 是 ArrayBuffer（结构化克隆不需要额外编码），mime 由渲染层声明、主进程再校验。
    stageImage: (request) => invoke(IPC.chat.stageImage, request),
    // 助手消息图片区：同样只回 data URL，原图路径不进入渲染层
    readDisplayImage: (request) => invoke(IPC.chat.readDisplayImage, request),
    // 计划模式（docs/06 §29）：状态 / 进入退出 / 批准执行
    planStatus: (request) => invoke(IPC.chat.planStatus, request),
    setSessionPlanMode: (request) => invoke(IPC.chat.setSessionPlanMode, request),
    approvePlan: (request) => invoke(IPC.chat.approvePlan, request),
    // 附件拖拽：同步返回路径，渲染层再把它放进 chat.send 的 attachments
    filePath: (file) => filePathOf(file),
  },
  // 计划文件（右栏「计划」面板）：只读列表 + Markdown 正文，不暴露文件路径
  plans: {
    list: (request) => invoke(IPC.plans.list, request),
    read: (request) => invoke(IPC.plans.read, request),
  },
  classification: {
    history: (limit) => invoke(IPC.classification.history, limit),
    state: () => invoke(IPC.classification.state),
    correct: (input) => invoke(IPC.classification.correct, input),
    clear: () => invoke(IPC.classification.clear),
    onEvent: (listener) => subscribe(IPC.classification.event, listener),
  },
  proactive: {
    onSensitiveTool: (listener) => subscribe(IPC.proactive.sensitiveTool, listener),
    // `always` 缺省时显式传 false：主进程侧的判定是 `always === true`，不依赖 undefined 的序列化
    resolveSensitiveTool: (confirmId, approved, always) =>
      invoke(IPC.proactive.resolveSensitiveTool, confirmId, approved, always === true),
  },
  askUser: {
    onRequest: (listener) => subscribe(IPC.askUser.request, listener),
    // 把 skipped 归一成布尔再传：主进程按 `skipped === true` 判定，不依赖 undefined 的序列化
    answer: (input) =>
      invoke(IPC.askUser.answer, {
        requestId: input.requestId,
        answers: input.answers,
        // 多问的分组作答（本轮）：只在给定时带上，未给定时保持旧形状
        ...(input.answersByQuestion === undefined
          ? {}
          : { answersByQuestion: input.answersByQuestion }),
        skipped: input.skipped === true,
      }),
  },
  // 流光提醒（docs/07 §2.2.3）：只收推送 + 回关闭回执，渲染层没有 show（来源在主进程）
  banner: {
    onShow: (listener) => subscribe(IPC.banner.show, listener),
    dismiss: (id) => invoke(IPC.banner.dismiss, { id }),
    // 卡片内容高度上报：窗口矩形必须等于「卡片 + 24px」，靠估算会在某些文案上留死区
    measure: (request) => invoke(IPC.banner.measure, request),
    // 点击带 sessionId 的卡片：主进程只认当前那条，先关闭再切回对应会话
    activate: (id) => invoke(IPC.banner.activate, { id }),
  },
  // 提醒通道（v37）：设置页「提醒」的试一下按钮（按当前默认方式投递一条示例）
  // v42 自定义提示音：pickSound 弹选择框 / readSound 读设置里那条路径（docs/07 §2.2.3 R4）
  notifications: {
    test: () => invoke(IPC.notifications.test),
    pickSound: () => invoke(IPC.notifications.pickSound),
    readSound: () => invoke(IPC.notifications.readSound),
  },
  // Computer Use（v39，docs/06 §28）：start/stop 只由 `/computer` 斜杠命令 / 状态条调用
  computerUse: {
    status: () => invoke(IPC.computerUse.status),
    start: (request) => invoke(IPC.computerUse.start, request),
    stop: (request) => invoke(IPC.computerUse.stop, request),
    onEvent: (listener) => subscribe(IPC.computerUse.event, listener),
    apps: () => invoke(IPC.computerUse.apps),
    diagnose: () => invoke(IPC.computerUse.diagnose),
  },
  mcp: {
    status: () => invoke(IPC.mcp.status),
    onStatusChanged: (listener) => subscribe(IPC.mcp.statusChanged, listener),
  },
  update: {
    getState: () => invoke(IPC.update.getState),
    check: () => invoke(IPC.update.check),
    download: () => invoke(IPC.update.download),
    install: () => invoke(IPC.update.install),
    onStateChanged: (listener) => subscribe(IPC.update.stateChanged, listener),
    ackNotice: (request) => invoke(IPC.update.noticeAck, request),
    setAutoCheck: (enabled) => invoke(IPC.update.setAutoCheck, enabled),
  },
  center: {
    status: () => invoke(IPC.center.status),
    login: (request) => invoke(IPC.center.login, request),
    // 设备授权登录（docs/12 §4.3）：触发后立即回执，最终结果走独立推送通道
    deviceLogin: (request) => invoke(IPC.center.deviceLogin, request),
    onDeviceLoginResult: (listener) => subscribe(IPC.center.deviceLoginResult, listener),
    deviceLoginCancel: () => invoke(IPC.center.deviceLoginCancel),
    modelServices: () => invoke(IPC.center.modelServices),
    refreshModelServices: () => invoke(IPC.center.refreshModelServices),
    onModelServicesChanged: (listener) => subscribe(IPC.center.modelServicesChanged, listener),
    onRuntimeNotice: (listener) => subscribe(IPC.center.runtimeNotice, listener),
    transfers: () => invoke(IPC.center.transfers),
    onTransfersChanged: (listener) => subscribe(IPC.center.transfersChanged, listener),
    openTransfer: (request) => invoke(IPC.center.openTransfer, request),
    // 局域网入站放行：查询不带 UAC，申请 / 撤销会弹 UAC
    networkAccess: () => invoke(IPC.center.networkAccess),
    networkAccessEnsure: () => invoke(IPC.center.networkAccessEnsure),
    networkAccessRevoke: () => invoke(IPC.center.networkAccessRevoke),
  },
  // 自动化（docs/13 §9）：定义 CRUD + 历史 + 手动触发 + 组件目录
  automation: {
    list: () => invoke(IPC.automation.list),
    save: (definition) => invoke(IPC.automation.save, definition),
    delete: (request) => invoke(IPC.automation.delete, request),
    history: (request) => invoke(IPC.automation.history, request),
    run: (request) => invoke(IPC.automation.run, request),
    catalog: () => invoke(IPC.automation.catalog),
    openWindow: (request) => invoke(IPC.automation.openWindow, request),
    onWindowRequest: (listener) => subscribe(IPC.automation.windowRequest, listener),
    onChanged: (listener) => subscribe(IPC.automation.changed, listener),
    onHistoryChanged: (listener) => subscribe(IPC.automation.historyChanged, listener),
  },
  awareness: {
    sessions: () => invoke(IPC.awareness.sessions),
    organizeBackground: () => invoke(IPC.awareness.organizeBackground),
    configureActivity: (patch) => invoke(IPC.awareness.configureActivity, patch),
    agentMemory: (action) => invoke(IPC.awareness.agentMemory, action),
    activity: () => invoke(IPC.awareness.activity),
    setActivity: (enabled) => invoke(IPC.awareness.setActivity, enabled),
    clearActivity: () => invoke(IPC.awareness.clearActivity),
    memory: () => invoke(IPC.awareness.memory),
    saveMemory: (input) => invoke(IPC.awareness.saveMemory, input),
    status: () => invoke(IPC.awareness.status),
    records: (request) => invoke(IPC.awareness.records, request),
    notes: (request) => invoke(IPC.awareness.notes, request),
    readNote: (request) => invoke(IPC.awareness.readNote, request),
    setNoteExpiry: (request) => invoke(IPC.awareness.setNoteExpiry, request),
    presentNote: (request) => invoke(IPC.awareness.presentNote, request),
    onNotePresented: (listener) => subscribe(IPC.awareness.notePresented, listener),
    analyzeNow: (request) => invoke(IPC.awareness.analyzeNow, request),
    ignore: (request) => invoke(IPC.awareness.ignore, request),
    execute: (request) => invoke(IPC.awareness.execute, request),
    openKnowledge: () => invoke(IPC.awareness.openKnowledge),
    openNote: (request) => invoke(IPC.awareness.openNote, request),
    openSource: (request) => invoke(IPC.awareness.openSource, request),
    clearHistory: () => invoke(IPC.awareness.clearHistory),
    reset: () => invoke(IPC.awareness.reset),
    scanNow: () => invoke(IPC.awareness.scanNow),
    prepareDraft: (text) => invoke(IPC.awareness.prepareDraft, text),
    onDraft: (listener) => subscribe(IPC.awareness.draft, listener),
    onHint: (listener) => subscribe(IPC.awareness.hint, listener),
    setHintInteractive: (active) => invoke(IPC.awareness.hintInteractive, active),
    dismissHint: () => invoke(IPC.awareness.dismissHint),
    previewHint: () => invoke(IPC.awareness.previewHint),
    onSuggestion: (listener) => subscribe(IPC.awareness.suggestion, listener),
    onChanged: (listener) => subscribe(IPC.awareness.changed, listener),
  },
  // 插件（v36，docs/14）：安装 / 启停 / 配置 / 命令 / 面板 / 市场；页面 RPC 走独立 preload
  plugins: {
    list: () => invoke(IPC.plugins.list),
    inspect: (ref) => invoke(IPC.plugins.inspect, ref),
    install: (ref) => invoke(IPC.plugins.install, ref),
    uninstall: (request) => invoke(IPC.plugins.uninstall, request),
    setEnabled: (request) => invoke(IPC.plugins.setEnabled, request),
    setTrusted: (request) => invoke(IPC.plugins.setTrusted, request),
    restart: (request) => invoke(IPC.plugins.restart, request),
    rollback: (request) => invoke(IPC.plugins.rollback, request),
    openWindow: (request) => invoke(IPC.plugins.openWindow, request),
    onWindowRequest: (listener) => subscribe(IPC.plugins.windowRequest, listener),
    choosePackage: () => invoke(IPC.plugins.choosePackage),
    chooseDir: () => invoke(IPC.plugins.chooseDir),
    openFolder: (request) => invoke(IPC.plugins.openFolder, request),
    openLog: (request) => invoke(IPC.plugins.openLog, request),
    getConfig: (request) => invoke(IPC.plugins.getConfig, request),
    setConfig: (request) => invoke(IPC.plugins.setConfig, request),
    listCommands: () => invoke(IPC.plugins.listCommands),
    runCommand: (request) => invoke(IPC.plugins.runCommand, request),
    panelData: (request) => invoke(IPC.plugins.panelData, request),
    widgetData: (request) => invoke(IPC.plugins.widgetData, request),
    widgetLayout: () => invoke(IPC.plugins.widgetLayout),
    setWidgetVisible: (request) => invoke(IPC.plugins.setWidgetVisible, request),
    setWidgetWindowLevel: (request) => invoke(IPC.plugins.setWidgetWindowLevel, request),
    setWidgetLocked: (request) => invoke(IPC.plugins.setWidgetLocked, request),
    dialogInfo: (request) => invoke(IPC.plugins.dialogInfo, request),
    dialogData: (request) => invoke(IPC.plugins.dialogData, request),
    closeDialog: (request) => invoke(IPC.plugins.closeDialog, request),
    onWidgetMaterial: (listener) => subscribe(IPC.plugins.widgetMaterial, listener),
    pageRpc: (request) => invoke(IPC.plugins.pageRpc, request),
    marketplaceList: (request) => invoke(IPC.plugins.marketplaceList, request),
    marketplaceInstall: (request) => invoke(IPC.plugins.marketplaceInstall, request),
    checkUpdates: () => invoke(IPC.plugins.checkUpdates),
    onChanged: (listener) => subscribe(IPC.plugins.changed, listener),
    onOpenPanel: (listener) => subscribe(IPC.plugins.openPanel, listener),
    onPanelEvent: (listener) => subscribe(IPC.plugins.panelEvent, listener),
    onWidgetEvent: (listener) => subscribe(IPC.plugins.widgetEvent, listener),
  },
}

contextBridge.exposeInMainWorld('aurora', api)
