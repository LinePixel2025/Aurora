/** IPC 通道常量（docs/02 §6：命名 `namespace:action`）。 */

export const IPC = {
  app: {
    getInfo: 'app:getInfo',
    quit: 'app:quit',
    openLogs: 'app:openLogs',
    openPath: 'app:openPath',
    /** 仅开发态自测用（`AURORA_SMOKE=1`），生产环境返回 enabled: false */
    smokeDiagnostics: 'app:smokeDiagnostics',
    /** 仅开发态自测用：把文件放进感知文件夹，触发真实的 chokidar add 事件 */
    smokeDropFile: 'app:smokeDropFile',
    /** 仅开发态自测用：推一条 / 收一条流光提醒（验证窗口可见性，不影响真实来源） */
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
  /** 语音合成（TTS 朗读，docs/06 §13） */
  tts: {
    synthesize: 'tts:synthesize',
    testConnection: 'tts:testConnection',
    /** 拉取模型列表（GET {baseUrl}/models，设置页「获取模型列表」） */
    listModels: 'tts:listModels',
  },
  /** 语音输入（STT 转写，docs/08 §1） */
  stt: {
    transcribe: 'stt:transcribe',
  },
  /** 图像生成（docs/08 §1）：`read` 仅允许 userData/generated 下的文件（主进程路径校验） */
  imagegen: {
    generate: 'imagegen:generate',
    read: 'imagegen:read',
  },
  /** 右栏「文件」预览（2026-10-03）：主进程读盘，路径受会话边界根约束（docs/07 §2.3） */
  preview: {
    read: 'preview:read',
    /**
     * 列目录（2026-10-03）：右栏「文件」tab 变成小文件管理器 —— 缺省列出**会话项目根**
     * （未绑定项目时是会话空间目录），可在边界根内逐层进入。
     */
    list: 'preview:list',
    /**
     * Agent 展示推送（`show_preview` 工具，2026-10-03，主进程 → 渲染层，on/off 成对）：
     * 主进程校验目标（http(s) 或边界根内的本地文件）后，让主界面右栏切到「浏览器」tab
     * 并展示它 —— 成果直接出现在对话旁边，而不是把大段内容贴进消息里。
     */
    show: 'preview:show',
    /**
     * Office 版式渲染（2026-11-12，docs/07 §2.3）：按需触发，回 manifest（页数 / 页标签 /
     * **只带首页** dataUrl）。其余页走 `renderPage` 单取 —— 一次推 N 张 base64 会撑爆 IPC。
     */
    render: 'preview:render',
    /** 按 index 单取一页版式图（2026-11-12）；命中主进程缓存时不调 OfficeCLI */
    renderPage: 'preview:renderPage',
    /**
     * 交给系统（2026-11-12）：`default` = 默认程序打开、`reveal` = 资源管理器定位。
     * 用户直接点击的手动操作面，不走工具确认闸门、不暴露给 Agent；边界校验与 read 同源。
     */
    open: 'preview:open',
  },
  /**
   * 内置浏览器的**站点自开标签**（2026-10-03，主进程 → 渲染层，on/off 成对）。
   *
   * 网页里 `target="_blank"` / `window.open` 的 http(s) 目标不再把当前页顶掉（旧口径是
   * 「同窗导航」），而是让右栏**另开一个浏览器标签**加载它 —— 用户口径「网站需要单独跳出
   * 一个标签页的话可以单开」。非 http(s)（file: / 自定义协议 / about:blank）仍一律拒绝。
   */
  browser: {
    /** 站点请求另开标签：{ url }（地址栏回显同一个 URL） */
    openTab: 'browser:openTab',
    /**
     * Agent 内置浏览器（v35，docs/06 §27，主进程 → 渲染层，on/off 成对）：
     * 请求渲染层新建/复用 **Agent 专属**浏览器标签；渲染层拿到 webview 的
     * `webContentsId` 后经 `agentReport` 回执，主进程才接管驱动。
     */
    agentOpen: 'browser:agentOpen',
    /** Agent 会话状态（opening / ready / busy / released）：徽章、激活标签、释放 */
    agentStatus: 'browser:agentStatus',
    /** 渲染层 → 主进程回执：成功带 webContentsId，失败带 error（不再造第二条打开 URL 的展示通道） */
    agentReport: 'browser:agentReport',
    /** 渲染层 → 主进程：用户点停止 / 关标签，结束该会话的控制（标签保留） */
    agentStop: 'browser:agentStop',
  },
  /**
   * 右栏「终端」tab（2026-10-03，docs/07 §2.3）：PTY 交互终端。
   * `data` / `exit` 是主进程 → 渲染层的推送（on/off 成对），且**只推给创建终端的窗口**。
   */
  terminal: {
    /** 创建（或复用）发起窗口的常驻 shell */
    create: 'terminal:create',
    /** 向 shell 写入（键盘输入） */
    input: 'terminal:input',
    /** 尺寸变化（cols/rows） */
    resize: 'terminal:resize',
    /** 主动关闭 shell */
    kill: 'terminal:kill',
    /** shell 输出推送：{ terminalId, data } */
    data: 'terminal:data',
    /** shell 退出推送：{ terminalId, exitCode } */
    exit: 'terminal:exit',
  },
  /** 阶段 06 T06.6：Agent 持久后台进程摘要 / 用户停止 / 变更推送（on/off 成对）。 */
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
    /** Windows 式标题栏：真最小化（进任务栏）与最大化切换（frame:false，渲染层自绘按钮） */
    minimize: 'window:minimize',
    toggleMaximize: 'window:toggleMaximize',
    stateChanged: 'window:stateChanged',
    getState: 'window:getState',
  },
  perception: {
    summary: 'perception:summary',
  },
  /** 项目机制（v13，docs/06 §5.1）：当前项目状态探测与目录选择 */
  project: {
    status: 'project:status',
    pickDirectory: 'project:pickDirectory',
  },
  /** 写前快照与一键回滚（v14，docs/06 §11.8） */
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
  /**
   * 子代理定义（v0.8.1，docs/06 §19.6）。只有设置页用：
   * `draft` 把用户的一句话需求交给模型起草一条子代理定义，**只回草稿、不写配置**
   * （用户确认后仍走 `settings:update`）；Agent 工具面没有对应入口。
   */
  subagents: {
    draft: 'subagents:draft',
  },
  chat: {
    childTasks: 'chat:childTasks',
    send: 'chat:send',
    abort: 'chat:abort',
    history: 'chat:history',
    event: 'chat:event',
    /** 会话列表 / 新建会话（docs/06 §4） */
    sessions: 'chat:sessions',
    /** 远程会话激活推送（docs/12 §6.3，主进程 → 渲染层，on/off 成对） */
    remoteActivate: 'chat:remoteActivate',
    /**
     * 远程会话可见性变更推送（docs/12 §5 第 8 步，v0.2.4，on/off 成对）：
     * Center 的 `session.visibility` 在客户端落盘成功后，主进程经此通道通知
     * chat 渲染层重拉会话列表（左栏立即按新可见性过滤）。
     */
    centerVisibilityChanged: 'chat:centerVisibilityChanged',
    newSession: 'chat:newSession',
    /**
     * 归档 / 取消归档（docs/06 §4）。状态存在会话文件自身的 `meta` 里，
     * **不是**配置项，所以这条通道与 settings 无关、也不进 `SETTINGS_READONLY_PREFIXES`。
     */
    archiveSession: 'chat:archiveSession',
    /** 绑定 / 解绑会话项目（docs/06 §5.1 会话级项目）：写会话文件 meta.projectId，与 settings 无关 */
    setSessionProject: 'chat:setSessionProject',
    /**
     * 会话级模型覆盖（docs/06 §3，本轮）：写会话文件 `meta.llm = { providerId, model }`，
     * 与 settings 无关（全局默认仍由设置页 / `settings:update` 维护）。`model` 空串 = 清除覆盖。
     */
    setSessionModel: 'chat:setSessionModel',
    /**
     * 真删除会话（docs/08 会话管理页）：删 `sessions/<id>.json` 文件 + 清全部内存态，
     * **不可逆**。主进程守卫：该会话有 running 状态的 job 时拒绝（E_INVALID_STATE）。
     */
    deleteSession: 'chat:deleteSession',
    /**
     * 手动压缩会话上下文（`/compact`，docs/06 §4）：把全部消息压成摘要写进 `meta.compact`，
     * 此后组装请求只取压缩点之后的消息。消息本体不删。在跑的会话拒绝（E_BUSY 文案）。
     */
    compact: 'chat:compact',
    /**
     * 真删除会话成功后的跨窗口推送（on/off 成对，docs/07 §2.3）：
     * 主进程在 `chat:deleteSession` 删除成功后向所有窗口广播 `{ sessionId }`，
     * chat 窗口据此重拉会话列表，当前会话被删时按「最近会话 / 新建」回落。
     */
    sessionDeleted: 'chat:sessionDeleted',
    /**
     * 会话自动标题变更推送（docs/06 §4，on/off 成对）：
     * 主进程生成并落盘成功后广播 `{ sessionId, title }`。
     */
    sessionTitleChanged: 'chat:sessionTitleChanged',
    /**
     * 轮终改动汇总推送（2026-11-07，docs/06 §4.2，主进程 → chat 渲染层，on/off 成对）：
     * payload `ChatTurnChangesPayload`（本轮改动的文件 + 增删行数）。只在内存、不落盘。
     */
    turnChanges: 'chat:turnChanges',
    /** Job（任务）列表 / 续跑 / 取消（v15，docs/06 §4.1） */
    jobs: 'chat:jobs',
    reconcileJob: 'chat:reconcileJob',
    resumeJob: 'chat:resumeJob',
    cancelJob: 'chat:cancelJob',
    /**
     * 附件缩略图（v22 多模态输入，docs/07 §2.3）：把本地图片附件读成 `data:` URL
     * 供渲染层在 chip 上显示缩略图。**只读、只回数据 URL**（渲染层拿不到任意文件内容，
     * 上限 `PREVIEW_MAX_BYTES`，超出即如实回 `note` 不返回半张图）。
     */
    readAttachment: 'chat:readAttachment',
    /**
     * 剪贴板图片暂存（2026-10-18，docs/07 §2.3）：paste 的 `File` 没有本地路径，
     * 主进程写进 `<userData>/pasted/` 后回路径与 96px 预览图。**只写这一个目录**。
     */
    stageImage: 'chat:stageImage',
    /**
     * 助手消息图片区（`show_image` / `generate_image`，docs/06 §14）：
     * 按会话 + imageId 读盘并只回 data URL。
     */
    readDisplayImage: 'chat:readDisplayImage',
    /**
     * 计划模式（docs/06 §29）：状态读取 / 进入退出 / 批准执行。
     * 计划状态存会话文件 `meta.plan`（零迁移），计划正文另落 `<userData>/plans/`。
     */
    planStatus: 'chat:planStatus',
    setSessionPlanMode: 'chat:setSessionPlanMode',
    approvePlan: 'chat:approvePlan',
  },
  /** 计划文件只读通道（docs/06 §29 / docs/07 §2.3）：右栏「计划」面板用 */
  plans: {
    list: 'plans:list',
    read: 'plans:read',
  },
  /** 全局快捷键注册状态（docs/07 §5、docs/08 §1） */
  hotkey: {
    status: 'hotkey:status',
    changed: 'hotkey:changed',
  },
  /** ClassIsland 桥接（docs/05 §3.4 v2/v3） */
  classisland: {
    status: 'classisland:status',
    test: 'classisland:test',
    notify: 'classisland:notify',
  },
  /** ClassRoom 分类管线（docs/05 §3、docs/02 §5.2） */
  classification: {
    history: 'classification:history',
    state: 'classification:state',
    correct: 'classification:correct',
    clear: 'classification:clear',
    event: 'classification:event',
  },
  /** 主动引导与敏感工具确认（docs/06 §5、§9） */
  proactive: {
    sensitiveTool: 'proactive:sensitiveTool',
    resolveSensitiveTool: 'proactive:resolveSensitiveTool',
  },
  /**
   * Agent 向用户提问（`ask_user`，docs/06 §21）：请求推送 + 回答回执。
   *
   * 与 `proactive:*` 分开而不是塞进去：那个分组的语义是「**敏感动作**的确认闸门」
   * （超时按拒绝、有 always 记忆），提问是**协作**（超时不算拒绝、可跳过）——
   * 语义不同、超时口径不同，混在一组里迟早会被谁按错语义改一处。
   */
  askUser: {
    request: 'askUser:request',
    answer: 'askUser:answer',
  },
  /**
   * 流光提醒（Banner Notification，docs/07 §2.2.3）：独立于系统通知（`NotificationService`）
   * 与 ClassIsland 提醒的第三条通道 —— 屏幕顶点流光 + 置顶卡片。
   *
   * `show` 是主进程 → banner 渲染层的推送（on/off 成对），`dismiss` 是渲染层 → 主进程的
   * 关闭回执（invoke，带本次展示的 id，主进程据此丢弃迟到回执）。
   */
  banner: {
    show: 'banner:show',
    dismiss: 'banner:dismiss',
    /** 渲染层上报卡片内容高度（窗口必须与卡片同大，不能靠字符数估算） */
    measure: 'banner:measure',
    /**
     * 点击带 `sessionId` 的提醒卡片（2026-11-07）：主进程只认当前那一条的 id，
     * 且 sessionId **只从服务里取**（不接受渲染层传入的会话 id）。
     */
    activate: 'banner:activate',
  },
  /**
   * 默认提醒方式（v37，docs/07 §4、docs/08 §6.1）：
   * 设置页「提醒」的**试一下**按钮 —— 按当前默认方式真的投递一条示例提醒。
   * v42 起另有自定义提示音两条（docs/07 §2.2.3 R4）：`pickSound` 弹文件选择框，
   * `readSound` 读**设置里那条**自定义音效路径（渲染层不能传任意路径）。
   */
  notifications: {
    test: 'notifications:test',
    pickSound: 'notifications:pickSound',
    readSound: 'notifications:readSound',
  },
  /**
   * Computer Use（v39，docs/06 §28）：用户对「截屏 + 合成鼠标键盘」的显式授权。
   *
   * `start` / `stop` 只能由渲染层（`/computer` 斜杠命令 / 状态条）调用；Agent 没有开启入口
   * （`computerUse` 整组在 `SETTINGS_READONLY_PREFIXES`）。`event` 是主进程 → 渲染层的
   * 动作 / 光标 / 状态推送（on/off 成对）。
   */
  computerUse: {
    status: 'computerUse:status',
    start: 'computerUse:start',
    stop: 'computerUse:stop',
    event: 'computerUse:event',
    /** P1：设置页「从当前窗口添加应用」列出可操作窗口 */
    apps: 'computerUse:apps',
    /** P1：设置页环境检查（PowerShell / UIA / 显示屏） */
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
    /** 更新说明窗口回执（稍后 / 忽略此版本，2026-12） */
    noticeAck: 'update:noticeAck',
    /** 自动更新开关（只控制启动后自动检查；偏好独立落盘） */
    setAutoCheck: 'update:setAutoCheck',
  },
  /** Aurora Center 连接（docs/12）：状态查询 + 账号登录（v0.2.1，§3/§7）+ 设备授权登录（§4.3） */
  center: {
    status: 'center:status',
    login: 'center:login',
    /** 设备授权登录：触发后立即回执（已打开浏览器），最终结果走 deviceLoginResult 推送 */
    deviceLogin: 'center:deviceLogin',
    /** 设备授权登录的最终结果推送（on/off 成对） */
    deviceLoginResult: 'center:deviceLoginResult',
    /** 取消在途的设备授权轮询（设置页关闭时调用；幂等） */
    deviceLoginCancel: 'center:deviceLoginCancel',
    /** 官方模型目录（未登录/未拉到时为 null） */
    modelServices: 'center:modelServices',
    /** 手动刷新官方模型目录 */
    refreshModelServices: 'center:refreshModelServices',
    /** 官方模型目录变化推送（on/off 成对） */
    modelServicesChanged: 'center:modelServicesChanged',
    /** Center 远程模型回落 / 运行态提示（on/off 成对） */
    runtimeNotice: 'center:runtimeNotice',
    /** 本机文件传输账本（docs/12 §5，主界面「文件传输」页） */
    transfers: 'center:transfers',
    /** 成功新增一笔传输后推送（on/off 成对） */
    transfersChanged: 'center:transfersChanged',
    /** 按账本记录 id 打开文件 / 定位（不开放任意路径打开） */
    openTransfer: 'center:openTransfer',
    /** 局域网入站放行状态（Windows 防火墙规则） */
    networkAccess: 'center:networkAccess',
    /** 申请局域网入站放行（会弹 UAC；已放行则直接返回，不打扰用户） */
    networkAccessEnsure: 'center:networkAccessEnsure',
    /** 撤销局域网入站放行（会弹 UAC；撤销后不再自动申请） */
    networkAccessRevoke: 'center:networkAccessRevoke',
  },
  /**
   * 自动化（v0.2.5，docs/13 §9）：定义 CRUD + 历史 + 手动触发 + 组件目录。
   * 定义与历史存储在 `<userData>/automations/*.json`（不进配置）；
   * 内置自动化的启停走既有 `settings:update`（`modes.classroom.preClass*`），不经这里。
   */
  automation: {
    list: 'automation:list',
    save: 'automation:save',
    delete: 'automation:delete',
    history: 'automation:history',
    run: 'automation:run',
    catalog: 'automation:catalog',
    /** 打开单例自动化详情窗口（历史 / 编辑器），参数经 windowRequest 推送 */
    openWindow: 'automation:openWindow',
    /** 自动化详情窗口的视图请求推送（on/off 成对） */
    windowRequest: 'automation:windowRequest',
    /** 定义变化推送（on/off 成对）：各窗口重拉 list */
    changed: 'automation:changed',
    /** 运行记录落库 / 状态变化推送（on/off 成对）：历史面板开着时重拉 */
    historyChanged: 'automation:historyChanged',
  },
  /** 文件自感知（v28，docs/06 §26） */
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
  /**
   * 插件（v36，docs/14）：安装 / 启停 / 信任 / 配置 / 命令 / 面板 / 市场。
   * 安装态数据在 `<userData>/plugins/registry.json`，与 `plugins` 配置组（总开关/开发目录）
   * 是两回事 —— 后者走 `settings:update`，且对 AI 只读。
   */
  plugins: {
    list: 'plugins:list',
    inspect: 'plugins:inspect',
    install: 'plugins:install',
    uninstall: 'plugins:uninstall',
    setEnabled: 'plugins:setEnabled',
    setTrusted: 'plugins:setTrusted',
    restart: 'plugins:restart',
    rollback: 'plugins:rollback',
    /** 弹系统文件选择框选 .aurora-plugin / .zip，返回路径（不安装） */
    choosePackage: 'plugins:choosePackage',
    /** 弹系统目录选择框选开发目录，返回路径（只返回，不写配置） */
    chooseDir: 'plugins:chooseDir',
    openFolder: 'plugins:openFolder',
    openLog: 'plugins:openLog',
    getConfig: 'plugins:getConfig',
    setConfig: 'plugins:setConfig',
    listCommands: 'plugins:listCommands',
    runCommand: 'plugins:runCommand',
    panelData: 'plugins:panelData',
    /** 渲染层拉取小组件 schema / 执行小组件动作 */
    widgetData: 'plugins:widgetData',
    /** 桌面小组件布局（位置 / 尺寸 / 显隐）读取与显隐切换 */
    widgetLayout: 'plugins:widgetLayout',
    setWidgetVisible: 'plugins:setWidgetVisible',
    /** 桌面小组件层级覆盖（v37）：写入布局并即时应用 */
    setWidgetWindowLevel: 'plugins:setWidgetWindowLevel',
    /** 桌面小组件固定（锁定位置 / 尺寸，2026-10-30）：写入布局并即时应用 */
    setWidgetLocked: 'plugins:setWidgetLocked',
    /** 临时对话框（docs/14 §5.8）：按 requestId 取窗口参数 / 拉内容与动作 / 主动关闭 */
    dialogInfo: 'plugins:dialogInfo',
    dialogData: 'plugins:dialogData',
    closeDialog: 'plugins:closeDialog',
    /** 主进程 → 小组件窗口：实际可用的原生材质（on/off 成对，v37） */
    widgetMaterial: 'plugins:widgetMaterial',
    /** 插件页面（webview）的 RPC 中继：主进程校验归属后转发给插件进程 */
    pageRpc: 'plugins:pageRpc',
    marketplaceList: 'plugins:marketplaceList',
    marketplaceInstall: 'plugins:marketplaceInstall',
    checkUpdates: 'plugins:checkUpdates',
    /** 打开 / 复用单例插件配置窗口；返回窗口状态 */
    openWindow: 'plugins:openWindow',
    /** 插件配置窗口的「打开哪个插件」推送（on/off 成对） */
    windowRequest: 'plugins:windowRequest',
    /** 插件集合变化推送（on/off 成对）：各窗口重拉 list */
    changed: 'plugins:changed',
    /** 主进程 → 渲染层：插件请求打开右栏面板（on/off 成对） */
    openPanel: 'plugins:openPanel',
    /** 主进程 → 渲染层：插件推送的面板事件（on/off 成对） */
    panelEvent: 'plugins:panelEvent',
    /** 主进程 → 渲染层：插件推送的小组件事件（on/off 成对） */
    widgetEvent: 'plugins:widgetEvent',
  },
} as const

export type IpcChannel =
  | (typeof IPC.app)[keyof typeof IPC.app]
  | (typeof IPC.settings)[keyof typeof IPC.settings]
  | (typeof IPC.mode)[keyof typeof IPC.mode]
  | (typeof IPC.llm)[keyof typeof IPC.llm]
  | (typeof IPC.tts)[keyof typeof IPC.tts]
  | (typeof IPC.stt)[keyof typeof IPC.stt]
  | (typeof IPC.imagegen)[keyof typeof IPC.imagegen]
  | (typeof IPC.preview)[keyof typeof IPC.preview]
  | (typeof IPC.terminal)[keyof typeof IPC.terminal]
  | (typeof IPC.window)[keyof typeof IPC.window]
  | (typeof IPC.perception)[keyof typeof IPC.perception]
  | (typeof IPC.project)[keyof typeof IPC.project]
  | (typeof IPC.snapshots)[keyof typeof IPC.snapshots]
  | (typeof IPC.skills)[keyof typeof IPC.skills]
  | (typeof IPC.chat)[keyof typeof IPC.chat]
  | (typeof IPC.hotkey)[keyof typeof IPC.hotkey]
  | (typeof IPC.classisland)[keyof typeof IPC.classisland]
  | (typeof IPC.classification)[keyof typeof IPC.classification]
  | (typeof IPC.proactive)[keyof typeof IPC.proactive]
  | (typeof IPC.askUser)[keyof typeof IPC.askUser]
  | (typeof IPC.mcp)[keyof typeof IPC.mcp]
  | (typeof IPC.update)[keyof typeof IPC.update]
  | (typeof IPC.automation)[keyof typeof IPC.automation]
  | (typeof IPC.plugins)[keyof typeof IPC.plugins]
