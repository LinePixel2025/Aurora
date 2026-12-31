/**
 * preload 专用通道表（**零依赖**）。
 *
 * 为什么单独一份：preload 运行在**沙箱化**渲染进程里（`sandbox: true`），
 * 既没有 `node:fs` 之类能力，也无法解析 pnpm 的工作区包
 * （实测 `require('@aurora/shared')` → `Error: module not found`）。
 * 因此 preload 必须是自包含产物：只 `require('electron')` + 字符串常量。
 *
 * 一致性保障：下方的类型断言在编译期要求本表与 `@aurora/shared` 的 `IPC`
 * **双向**键集一致（共享包新增 / 删除通道而这里没跟上 → `pnpm typecheck` 直接报错）。
 * `import type` 会被完全擦除，不产生运行时依赖。
 */
import type { IPC as SharedIpc } from '@aurora/shared'

/** 规范化形状：`{ 分组: { 通道: string } }`（由共享契约推导） */
type Mirror<T> = {
  -readonly [K in keyof T]: { -readonly [A in keyof T[K]]: string }
}

const CHANNELS = {
  app: {
    getInfo: 'app:getInfo',
    quit: 'app:quit',
    openLogs: 'app:openLogs',
    openPath: 'app:openPath',
    smokeDiagnostics: 'app:smokeDiagnostics',
    smokeDropFile: 'app:smokeDropFile',
    // 仅开发态自测（流光提醒窗口可见性）：与 shared 契约同构，双向断言兜住
    smokeBanner: 'app:smokeBanner',
  },
  settings: {
    get: 'settings:get',
    update: 'settings:update',
    reset: 'settings:reset',
    setSecret: 'settings:setSecrets',
    hasSecret: 'settings:hasSecret',
    clearSecret: 'settings:clearSecret',
    exportRedacted: 'settings:exportRedacted',
    changed: 'settings:changed',
  },
  trace: {
    list: 'trace:list',
    exportPage: 'trace:exportPage',
  },
  mode: {
    list: 'mode:list',
    set: 'mode:set',
    completeGuide: 'mode:completeGuide',
    resetGuide: 'mode:resetGuide',
    guideStart: 'guide:start',
    guideAnswer: 'guide:answer',
    guideReset: 'guide:reset',
    changed: 'mode:changed',
  },
  llm: {
    testConnection: 'llm:testConnection',
    listModels: 'llm:listModels',
  },
  tts: {
    synthesize: 'tts:synthesize',
    testConnection: 'tts:testConnection',
    listModels: 'tts:listModels',
  },
  // v8 新增（Design/betav2-spec.md §5）：与 shared 的 IPC 同步维护，编译期双向断言会兜住
  stt: {
    transcribe: 'stt:transcribe',
  },
  imagegen: {
    generate: 'imagegen:generate',
    read: 'imagegen:read',
  },
  // 右栏「文件」预览（2026-10-03）：与 shared 契约同构，编译期双向断言兜住
  preview: {
    read: 'preview:read',
    // 列目录 + Agent 展示推送（show_preview 工具）：同上，双向断言兜住
    list: 'preview:list',
    show: 'preview:show',
    // Office 版式（2026-11-12）：manifest 只带首页，其余页按 index 单取；open = 交给系统
    render: 'preview:render',
    renderPage: 'preview:renderPage',
    open: 'preview:open',
  },
  // 右栏「终端」（2026-10-03）：与 shared 契约同构，编译期双向断言兜住
  browser: {
    openTab: 'browser:openTab',
    // Agent 内置浏览器（v35，docs/06 §27）：open/status 是主→渲染推送，
    // report/stop 是渲染→主 invoke —— 四条都要与 shared 同步，漏改 typecheck 会挂
    agentOpen: 'browser:agentOpen',
    agentStatus: 'browser:agentStatus',
    agentReport: 'browser:agentReport',
    agentStop: 'browser:agentStop',
  },
  terminal: {
    create: 'terminal:create',
    input: 'terminal:input',
    resize: 'terminal:resize',
    kill: 'terminal:kill',
    data: 'terminal:data',
    exit: 'terminal:exit',
  },
  process: {
    list: 'process:list',
    stop: 'process:stop',
    changed: 'process:changed',
  },
  window: {
    show: 'window:show',
    hide: 'window:hide',
    toggle: 'window:toggle',
    showChat: 'window:showChat',
    setPosition: 'window:setPosition',
    setEdgeBarExpanded: 'window:setEdgeBarExpanded',
    minimize: 'window:minimize',
    toggleMaximize: 'window:toggleMaximize',
    stateChanged: 'window:stateChanged',
    getState: 'window:getState',
  },
  perception: {
    summary: 'perception:summary',
  },
  project: {
    status: 'project:status',
    pickDirectory: 'project:pickDirectory',
  },
  snapshots: {
    list: 'snapshots:list',
    restore: 'snapshots:restore',
    prune: 'snapshots:prune',
  },
  skills: {
    list: 'skills:list',
    rescan: 'skills:rescan',
    status: 'skills:status',
  },
  /** 子代理定义起草（v0.8.1，docs/06 §19.6）：设置页新建子代理的 Aurora 起草 */
  subagents: {
    draft: 'subagents:draft',
  },
  chat: {
    childTasks: 'chat:childTasks',
    send: 'chat:send',
    abort: 'chat:abort',
    history: 'chat:history',
    event: 'chat:event',
    sessions: 'chat:sessions',
    // 远程会话激活推送（docs/12 §6.3）：与 shared 契约同构，编译期双向断言会兜住
    remoteActivate: 'chat:remoteActivate',
    // 远程会话可见性变更推送（docs/12 §5 第 8 步，v0.2.4）：同上，双向断言兜住
    centerVisibilityChanged: 'chat:centerVisibilityChanged',
    // 通道表与 shared 契约同构：新增通道必须两处同步（编译期双向断言会兜住）
    newSession: 'chat:newSession',
    archiveSession: 'chat:archiveSession',
    setSessionProject: 'chat:setSessionProject',
    // 会话级模型覆盖（docs/06 §3）：与 shared 契约同构，编译期双向断言兜住
    setSessionModel: 'chat:setSessionModel',
    // 真删除会话（docs/08 会话管理页）：与 shared 契约同构，编译期双向断言兜住
    deleteSession: 'chat:deleteSession',
    // 手动压缩上下文（/compact，docs/06 §4）：与 shared 契约同构，编译期双向断言兜住
    compact: 'chat:compact',
    // 会话删除推送（docs/07 §2.3）：删除成功后主进程广播被删 id，同上，双向断言兜住
    sessionDeleted: 'chat:sessionDeleted',
    // 会话自动标题推送（docs/06 §4）：生成成功后广播 { sessionId, title }
    sessionTitleChanged: 'chat:sessionTitleChanged',
    // 轮终改动汇总推送（2026-11-07，docs/06 §4.2）：主进程 → chat 渲染层，只在内存
    turnChanges: 'chat:turnChanges',
    jobs: 'chat:jobs',
    reconcileJob: 'chat:reconcileJob',
    resumeJob: 'chat:resumeJob',
    cancelJob: 'chat:cancelJob',
    // 附件缩略图（v22 多模态输入，docs/07 §2.3）：与 shared 契约同构，编译期双向断言兜住
    readAttachment: 'chat:readAttachment',
    // 粘贴图片暂存（2026-10-18，docs/07 §2.3）：写 <userData>/pasted/ 后回路径与预览图
    stageImage: 'chat:stageImage',
    // 助手消息图片区（show_image / generate_image）：与 shared 契约同构
    readDisplayImage: 'chat:readDisplayImage',
    // 计划模式（docs/06 §29）：状态 / 进入退出 / 批准执行
    planStatus: 'chat:planStatus',
    setSessionPlanMode: 'chat:setSessionPlanMode',
    approvePlan: 'chat:approvePlan',
  },
  // 计划文件只读通道（右栏「计划」面板）
  plans: {
    list: 'plans:list',
    read: 'plans:read',
  },
  hotkey: {
    status: 'hotkey:status',
    changed: 'hotkey:changed',
  },
  classisland: {
    status: 'classisland:status',
    test: 'classisland:test',
    notify: 'classisland:notify',
  },
  classification: {
    history: 'classification:history',
    state: 'classification:state',
    correct: 'classification:correct',
    clear: 'classification:clear',
    event: 'classification:event',
  },
  proactive: {
    sensitiveTool: 'proactive:sensitiveTool',
    resolveSensitiveTool: 'proactive:resolveSensitiveTool',
  },
  // Agent 向用户提问（`ask_user`，docs/06 §21）：与 proactive 分组语义不同
  //（协作问答 vs 敏感动作的确认闸门：超时口径、可否跳过都不一样），刻意分表。
  // 本文件与 `@aurora/shared` 的 `ipc/channels.ts` 有编译期双向断言，漏改一侧 typecheck 会挂。
  askUser: {
    request: 'askUser:request',
    answer: 'askUser:answer',
  },
  // 流光提醒（docs/07 §2.2.3）：show 是主→渲染推送，dismiss 是渲染→主回执
  banner: {
    show: 'banner:show',
    dismiss: 'banner:dismiss',
    measure: 'banner:measure',
    // 点击带 sessionId 的卡片 → 主进程校验当前 id 后跳会话（2026-11-07）
    activate: 'banner:activate',
  },
  // 默认提醒方式（v37，docs/07 §4）：设置页「试一下」按当前方式投递一条示例提醒
  // v42 自定义提示音（docs/07 §2.2.3 R4）：pickSound 弹选择框 / readSound 读设置里那条路径
  notifications: {
    test: 'notifications:test',
    pickSound: 'notifications:pickSound',
    readSound: 'notifications:readSound',
  },
  // Computer Use（v39，docs/06 §28）：与 shared 契约同构，编译期双向断言会兜住
  computerUse: {
    status: 'computerUse:status',
    start: 'computerUse:start',
    stop: 'computerUse:stop',
    event: 'computerUse:event',
    apps: 'computerUse:apps',
    diagnose: 'computerUse:diagnose',
  },
  mcp: {
    status: 'mcp:status',
    statusChanged: 'mcp:statusChanged',
  },
  update: {
    getState: 'update:getState',
    check: 'update:check',
    download: 'update:download',
    install: 'update:install',
    stateChanged: 'update:stateChanged',
    noticeAck: 'update:noticeAck',
    setAutoCheck: 'update:setAutoCheck',
  },
  center: {
    status: 'center:status',
    login: 'center:login',
    // 设备授权登录（docs/12 §4.3）：与 shared 契约同构，编译期双向断言会兜住
    deviceLogin: 'center:deviceLogin',
    deviceLoginResult: 'center:deviceLoginResult',
    deviceLoginCancel: 'center:deviceLoginCancel',
    modelServices: 'center:modelServices',
    refreshModelServices: 'center:refreshModelServices',
    modelServicesChanged: 'center:modelServicesChanged',
    runtimeNotice: 'center:runtimeNotice',
    transfers: 'center:transfers',
    transfersChanged: 'center:transfersChanged',
    openTransfer: 'center:openTransfer',
    networkAccess: 'center:networkAccess',
    networkAccessEnsure: 'center:networkAccessEnsure',
    networkAccessRevoke: 'center:networkAccessRevoke',
  },
  // 自动化（docs/13 §9）：与 shared 契约同构，编译期双向断言会兜住
  automation: {
    list: 'automation:list',
    save: 'automation:save',
    delete: 'automation:delete',
    history: 'automation:history',
    run: 'automation:run',
    catalog: 'automation:catalog',
    openWindow: 'automation:openWindow',
    windowRequest: 'automation:windowRequest',
    changed: 'automation:changed',
    historyChanged: 'automation:historyChanged',
  },
  // 文件自感知（v28，docs/06 §26）：与 shared 契约同构，编译期双向断言兜住
  awareness: {
    sessions: 'awareness:sessions',
    configureActivity: 'awareness:configureActivity',
    organizeBackground: 'awareness:organizeBackground',
    agentMemory: 'awareness:agentMemory',
    activity: 'awareness:activity',
    setActivity: 'awareness:setActivity',
    clearActivity: 'awareness:clearActivity',
    hint: 'awareness:hint',
    hintInteractive: 'awareness:hintInteractive',
    dismissHint: 'awareness:dismissHint',
    previewHint: 'awareness:previewHint',
    prepareDraft: 'awareness:prepareDraft',
    draft: 'awareness:draft',
    memory: 'awareness:memory',
    saveMemory: 'awareness:saveMemory',
    status: 'awareness:status',
    records: 'awareness:records',
    notes: 'awareness:notes',
    readNote: 'awareness:readNote',
    setNoteExpiry: 'awareness:setNoteExpiry',
    presentNote: 'awareness:presentNote',
    notePresented: 'awareness:notePresented',
    analyzeNow: 'awareness:analyzeNow',
    ignore: 'awareness:ignore',
    execute: 'awareness:execute',
    openKnowledge: 'awareness:openKnowledge',
    openNote: 'awareness:openNote',
    openSource: 'awareness:openSource',
    clearHistory: 'awareness:clearHistory',
    reset: 'awareness:reset',
    scanNow: 'awareness:scanNow',
    suggestion: 'awareness:suggestion',
    changed: 'awareness:changed',
  },
  // 插件（v36，docs/14）：与 shared 契约同构，编译期双向断言会兜住
  plugins: {
    list: 'plugins:list',
    inspect: 'plugins:inspect',
    install: 'plugins:install',
    uninstall: 'plugins:uninstall',
    setEnabled: 'plugins:setEnabled',
    setTrusted: 'plugins:setTrusted',
    restart: 'plugins:restart',
    rollback: 'plugins:rollback',
    choosePackage: 'plugins:choosePackage',
    chooseDir: 'plugins:chooseDir',
    openFolder: 'plugins:openFolder',
    openLog: 'plugins:openLog',
    getConfig: 'plugins:getConfig',
    setConfig: 'plugins:setConfig',
    listCommands: 'plugins:listCommands',
    runCommand: 'plugins:runCommand',
    panelData: 'plugins:panelData',
    widgetData: 'plugins:widgetData',
    widgetLayout: 'plugins:widgetLayout',
    setWidgetVisible: 'plugins:setWidgetVisible',
    setWidgetWindowLevel: 'plugins:setWidgetWindowLevel',
    setWidgetLocked: 'plugins:setWidgetLocked',
    dialogInfo: 'plugins:dialogInfo',
    dialogData: 'plugins:dialogData',
    closeDialog: 'plugins:closeDialog',
    widgetMaterial: 'plugins:widgetMaterial',
    pageRpc: 'plugins:pageRpc',
    marketplaceList: 'plugins:marketplaceList',
    marketplaceInstall: 'plugins:marketplaceInstall',
    checkUpdates: 'plugins:checkUpdates',
    openWindow: 'plugins:openWindow',
    windowRequest: 'plugins:windowRequest',
    changed: 'plugins:changed',
    openPanel: 'plugins:openPanel',
    panelEvent: 'plugins:panelEvent',
    widgetEvent: 'plugins:widgetEvent',
  },
} as const

/**
 * 编译期双向校验：
 * - 共享包的每个分组都必须在本地表中存在，且本地表不得有共享包没有的分组；
 * - 共享包的每个分组下，本地表必须**完全覆盖**其通道（反向多出的通道由运行时自测兜底）。
 */
type HasAllGroups<Local, Shared> = keyof Shared extends keyof Local ? true : never
type HasNoExtraGroups<Local, Shared> = keyof Local extends keyof Shared ? true : never
type HasAllChannels<Local, Shared> = {
  [G in keyof Shared]: G extends keyof Local
    ? keyof Shared[G] extends keyof Local[G]
      ? true
      : never
    : never
}[keyof Shared]

const _groupsCovered: HasAllGroups<typeof CHANNELS, Mirror<typeof SharedIpc>> = true
const _groupsExact: HasNoExtraGroups<typeof CHANNELS, Mirror<typeof SharedIpc>> = true
const _channelsCovered: HasAllChannels<typeof CHANNELS, Mirror<typeof SharedIpc>> = true
void _groupsCovered
void _groupsExact
void _channelsCovered

export const PRELOAD_CHANNELS = CHANNELS
export type PreloadChannels = typeof CHANNELS
