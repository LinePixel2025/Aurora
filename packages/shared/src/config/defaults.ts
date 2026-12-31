/** 全量默认配置（docs/08 §1）。必须与 `schema.ts` 一一对应，由单测保证。 */
import {
  CENTER_SERVER_URL,
  CONFIG_VERSION,
  DEFAULT_SUBJECT_FOLDER_PREFIX,
  DEFAULT_SUBJECT_NAMES,
  SETTINGS_READONLY_PREFIXES,
  type ReasoningEffort,
  type Settings,
  type WindowName,
} from './schema.js'

export const DEEPSEEK_PRESET = {
  id: 'deepseek',
  label: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
} as const

export const OPENAI_PRESET = {
  id: 'openai',
  label: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
} as const

export const LOCAL_PRESET = {
  id: 'local',
  label: '本地 / 自定义 (OpenAI 兼容)',
  baseUrl: 'http://localhost:11434/v1',
  model: 'qwen2.5:7b',
} as const

export const PROVIDER_PRESETS = [DEEPSEEK_PRESET, OPENAI_PRESET, LOCAL_PRESET] as const

/**
 * TTS provider 预设（docs/08 §1、docs/06 §13）：设置页「添加 TTS 模型」的 chips。
 *
 * 提供 id / label / type / baseUrl / model / voice / language 七个字段，
 * 其余字段（语速 / 输出格式 / 语气指令）由新建流程用页面默认值补齐。
 * `type` 必须写在预设里（与 `STT_PRESETS` 同理，不能由页面写死）：
 * 后两条走 DashScope 系协议，baseUrl 是**服务根**（主进程拼完整原生路径）。
 * 后两条的 `language: 'zh'` 是刻意的：中文场景指定语种显著优于 Auto（docs/06 §13.1）。
 */
export const TTS_PRESETS = [
  {
    id: 'openai',
    label: 'OpenAI TTS',
    type: 'openai-compat',
    baseUrl: 'https://api.openai.com/v1',
    model: 'tts-1',
    voice: 'alloy',
    language: 'auto',
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow 语音',
    type: 'openai-compat',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/CosyVoice2-0.5B',
    voice: 'alex',
    language: 'auto',
  },
  {
    id: 'qwen3-tts',
    label: 'Qwen3-TTS（百炼 / 千问AI平台）',
    type: 'dashscope',
    baseUrl: 'https://maas.qianwenaiapi.com/api/v1',
    model: 'qwen3-tts-flash',
    voice: 'Cherry',
    language: 'zh',
  },
  {
    id: 'qwen-audio-tts',
    label: 'Qwen-Audio-TTS（语气指令 / 复刻音色）',
    type: 'dashscope-audio',
    baseUrl: 'https://maas.qianwenaiapi.com/api/v1',
    model: 'qwen-audio-3.1-tts-flash',
    voice: 'longanhuan_v3.1',
    language: 'zh',
  },
] as const

/** TTS 配置默认值（docs/08 §1）：默认无 provider（`active` 空 = 未配置，朗读入口不出现）。 */
export const DEFAULT_TTS = {
  enabled: true,
  active: '',
  autoRead: false,
  maxChars: 2000,
  providers: {},
} as const

/**
 * STT provider 预设（docs/08 §1）：设置页「添加语音输入模型」的 chips。
 *
 * 与 `TTS_PRESETS` 一样只提供 id / label / type / baseUrl / model / language，
 * 其余字段由新建流程用页面默认值补齐。
 *
 * `type` 必须写在预设里（不能由页面写死）：两条预设走的是**两套协议**
 * —— `openai-compat` 的 baseUrl 是 `<端点根>`（页面拼 `/audio/transcriptions`），
 * `dashscope-native` 的 baseUrl 是**服务根**（主进程拼
 * `/api/v1/services/aigc/multimodal-generation/generation`，见 docs/06 §15.1）。
 * 阿里云那条填**官方域名**：qianwenai 之类的 MaaS 专属网关把同一原生路径
 * 挂在 `/compatible-mode/v1` 之外的根路径上，改用网关时把 baseUrl 换成
 * 网关根地址（或 `…/api`）即可，协议不用改。
 */
export const STT_PRESETS = [
  {
    id: 'openai',
    label: 'OpenAI 语音识别',
    type: 'openai-compat',
    baseUrl: 'https://api.openai.com/v1',
    model: 'whisper-1',
    language: 'zh',
  },
  {
    id: 'dashscope',
    label: '阿里云百炼（原生 ASR）',
    type: 'dashscope-native',
    baseUrl: 'https://dashscope.aliyuncs.com',
    model: 'qwen3-asr-flash',
    language: 'zh',
  },
] as const

/**
 * 生图 provider 预设（docs/08 §1）：设置页「添加生图模型」的 chips。
 */
export const IMAGEGEN_PRESETS = [
  {
    id: 'openai',
    label: 'OpenAI 生图',
    baseUrl: 'https://api.openai.com/v1',
    model: 'dall-e-3',
    size: '1024x1024',
  },
] as const

/**
 * STT 配置默认值（docs/08 §1）：默认**关闭**且无 provider ——
 * 未配置时对话窗连麦克风按钮都不渲染（门控口径同 TTS，docs/07 §2.3）。
 */
export const DEFAULT_STT = {
  enabled: false,
  active: '',
  providers: {},
} as const

/** 生图配置默认值（docs/08 §1）：默认关闭且无 provider。 */
export const DEFAULT_IMAGEGEN = {
  enabled: false,
  active: '',
  providers: {},
} as const

/** 文件自感知默认配置（docs/06 §26）：默认关闭，且未同意正文出网。 */
export const DEFAULT_FILE_AWARENESS = {
  enabled: false,
  contentConsentAccepted: false,
  watchedDirs: [] as string[],
  knowledgeDir: '',
  includeRecent: true,
  suggestionsEnabled: true,
  dailyAnalysisLimit: 20,
  maxFileMb: 100,
  defaultMemoryTtlDays: 0,
  backgroundModel: {
    providerId: '',
    model: '',
  },
} as const

/**
 * 新建 provider 时的思考等级默认值（docs/08 §1、docs/06 §11）。
 *
 * 单独抽成常量而不是到处写字符串 `'auto'`：`auto` 表示「请求体里不带 `reasoning_effort`」，
 * 是不认该参数的厂商唯一能正常工作的取值，所有创建 provider 的入口都必须用它。
 */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'auto'

/** 05 §2 默认科目模板 → 科目/文件夹映射 */
export function createDefaultSubjects(): Settings['modes']['classroom']['subjects'] {
  return DEFAULT_SUBJECT_NAMES.map((name) => ({
    name,
    folder: `${DEFAULT_SUBJECT_FOLDER_PREFIX}/${name}`,
    keywords: [],
  }))
}

/** 05 §3.2 分类管线默认行为 */
export const DEFAULT_CLASSIFICATION = {
  autoMove: true,
  confidenceThreshold: 0.6,
  fallbackFolder: '待分类',
} as const

/** 05 §3.4 ClassIsland 桥接默认：文件源 + 未配置端点（此时 provider 返回空课表） */
export const DEFAULT_CLASSISLAND_SCHEDULE = {
  source: 'file',
  endpoint: '',
  timeoutMs: 3000,
} as const

/**
 * 电脑操控工具默认配置（docs/08 §1、docs/06 §11）。
 *
 * 默认全开，但每一个敏感工具（`run_command` / `write_file` / `open_path`）执行前都要用户确认，
 * 所以"默认开"并不等于"默认能被静默操控"。
 */
export const DEFAULT_AGENT_TOOLS = {
  enabled: true,
  workspaceDir: '',
  terminal: {
    enabled: true,
    shell: 'powershell',
    timeoutMs: 60_000,
    maxOutputChars: 8000,
    /**
     * 命中即免确认的命令模式（v12，docs/06 §11.7）：默认空数组 = 全部逐次确认（v12 之前的行为）。
     * 加 `as string[]` 是因为本对象是 `as const`：否则 `[]` 会被推断成只读空元组
     * `readonly []`，无法赋给 Schema 推出的可变 `string[]`。
     * 该字段在 `SETTINGS_READONLY_PREFIXES` 里（AI 改不动，防自我提权）。
     */
    allowPatterns: [] as string[],
  },
  files: {
    enabled: true,
    maxReadBytes: 262_144,
  },
  /** 文件检索（`grep` / `glob`）配置（v12，docs/06 §11.5）：默认开启、单次最多 200 条结果。 */
  search: {
    enabled: true,
    maxResults: 200,
  },
  open: {
    enabled: true,
    urlMode: 'internal',
  },
} as const

/**
 * Agent 内置浏览器默认值（v35，docs/06 §27、docs/08 §1）。
 *
 * 默认开启、最多两个并发会话、闲置 10 分钟回收；允许访问私网地址并伪装成常见浏览器 UA
 * （很多站点对非浏览器 UA 直接拒绝），媒体（音视频）默认关闭。
 * 该分组在 `SETTINGS_READONLY_PREFIXES` 里（AI 改不动，防自我扩权）。
 */
export const DEFAULT_AGENT_BROWSER = {
  enabled: true,
  maxSessions: 2,
  idleMinutes: 10,
  allowPrivateNetwork: true,
  compatUserAgent: true,
  allowMedia: false,
} as const

/**
 * 出厂预设子代理（v46，docs/06 §19.6）。
 *
 * 两个预设分别覆盖主代理最常外包的两类活：
 * - `Searcher`：只读调研（定位实现 / 追调用链 / 汇总相关文件），不碰写与命令；
 * - `Coder`：可写 + 可执行的实现型子任务（改代码、跑构建 / 测试自检）；
 *   档位与主代理同一权限面 —— 写入与命令仍逐次回父会话确认链判定，
 *   只读档 / 未接确认链时内核会如实降级（docs/06 §19.2）。
 *
 * 两个都要能被用户编辑 / 禁用（`builtin` 只用于「恢复预设」）。`model` 全空 = 跟随会话模型。
 */
export const DEFAULT_AGENT_SUBAGENTS = [
  {
    id: 'searcher',
    name: 'Searcher',
    description:
      '在项目 / 代码库里定位实现、追调用链、汇总相关文件与结论，只读不改。适合「这个功能在哪实现 / 怎么调用 / 改这里会影响什么」这类调研。',
    instructions: [
      '你是 Searcher，负责在代码库 / 项目里做只读调研。',
      '先定位再回答：用 grep / glob 找到位置，用 read_file 读关键片段，不要凭印象猜测。',
      '报告里必须给出：结论、关键文件与行号、调用链或数据流的关键环节、尚不确定的点。',
      '不要修改任何文件，也不要尝试执行命令；需要动手实现时把建议写进报告，交回主代理。',
    ].join('\n'),
    enabled: true,
    access: 'read',
    model: { providerId: '', model: '' },
    builtin: true,
  },
  {
    id: 'coder',
    name: 'Coder',
    description:
      '按明确目标修改代码并自检：可读写文件、可执行构建 / 测试命令（按当前权限档确认）。适合「把 X 改成 Y / 实现 Z / 修这个 bug」这类实现型子任务。',
    instructions: [
      '你是 Coder，负责按主代理给出的目标完成代码改动并自检。',
      '先读后改：改文件前必须读过它；优先做最小改动，不要顺手重构无关代码。',
      '改完用项目已有的构建 / 测试 / 类型检查命令验证（命令按当前权限档确认），失败就修到通过或如实说明。',
      '报告里必须给出：改了哪些文件与关键改动、验证命令与结果、未完成或存疑的部分。',
    ].join('\n'),
    enabled: true,
    access: 'execute',
    model: { providerId: '', model: '' },
    builtin: true,
  },
] as const

/**
 * 插件默认配置（v36，docs/14 §5）：总开关默认开（未安装插件时零行为变化），
 * 无开发目录、无插件主题。
 */
export const DEFAULT_PLUGINS = {
  enabled: true,
  devDirs: [] as string[],
  activeTheme: { pluginId: '', themeId: '' },
} as const

/**
 * 默认提醒方式与提醒细节（v37 / v38 / v40 / v41 / v42 / v44，docs/07 §4）：
 * `channel` 缺省 `system` = 与 v37 之前完全一致（系统通知中心）；
 * 五项流光细节只作用于流光提醒（提示音 / 音量 / 朗读 / 卡宽 / 停留时长），缺省值与
 * 各实现里的历史常量一致，因此升级不改变观感；
 * 四项智慧提醒（v40）缺省**全关**，升级后行为与 v39 逐字一致；
 * 任务完成提醒（v41）缺省**开** + **仅主界面不在前台时发**：用户正看着回复时不再打断；
 * 自定义音效（v42）缺省**空串** = 默认提示音（合成音自本版起对齐 Win11 风格，
 * 那是合成参数变化，不是配置变化）；
 * 延迟投递（v44）缺省 **0 = 立即**，升级后行为与 v43 逐字一致。
 */
export const DEFAULT_NOTIFICATIONS = {
  channel: 'system',
  sound: true,
  customSoundPath: '',
  volume: 60,
  speak: true,
  size: 'standard',
  durationMs: 6000,
  quietHintDurationMs: 120_000,
  quietHintParticles: true,
  smartEnabled: false,
  smartWindow: null,
  smartDuringClass: false,
  smartSummarize: true,
  smartDelayMinutes: 0,
  taskDoneEnabled: true,
  taskDoneBackgroundOnly: true,
} as const

/**
 * Computer Use 默认配置（v39，docs/06 §28、docs/08 §1）。
 *
 * 默认**关闭**：它会截屏并合成鼠标 / 键盘 / 窗口操作，属于本机最高权限的授权面。
 * 视觉默认开启（虚拟光标 / 流光 / HUD），节奏取「看得见但不拖沓」的档位；
 * 应用名单为空 = 除保护目标外全部允许（禁止名单优先）。
 */
export const DEFAULT_COMPUTER_USE = {
  enabled: false,
  backend: 'powershell',
  showVirtualCursor: true,
  glow: true,
  showHud: true,
  moveDurationMs: 160,
  typingDelayMs: 10,
  screenshotMaxWidth: 1280,
  maxActions: 300,
  idleStopMinutes: 10,
  allowedApps: [] as string[],
  deniedApps: [] as string[],
} as const

export const DEFAULT_TOOLCHAIN_CONFIG: Settings = {
  version: CONFIG_VERSION,
  general: {
    language: 'zh-CN',
    launchAtLogin: false,
    hotkey: 'Alt+Space',
    // v53：右侧手动终端的新标签默认保持 PowerShell；AI 命令终端在 agent.tools.terminal 下独立配置。
    terminal: {
      shell: 'powershell',
    },
    // v20 出厂档：要求管理员身份（docs/08 §1）。用户可在设置页「常规」关掉。
    requireAdmin: true,
    edgeBar: {
      enabled: true,
      opacity: 0.9,
      quietHours: null,
      // v21：提示条贴附的显示器与屏幕侧（docs/08 §1 / docs/07 §2.2）
      display: 'primary',
      position: 'right',
    },
    // v30：Windows 游戏模式联动（docs/06 §8.3）
    gameMode: {
      enabled: true,
    },
    windowState: {},
    chat: {
      showThinking: true,
      taskSidebar: {
        terminal: true,
        subagent: true,
        browser: true,
        mcp: true,
        computer: true,
        office: true,
        file: true,
        other: true,
        archived: true,
      },
    },
  },
  appearance: {
    theme: 'system',
    accent: 'aurora',
    glass: true,
    liquidGlass: false,
    // v33：文件自感知的四周流光总开关（保持 v33 之前的行为 = 开）
    awarenessGlow: true,
  },
  llm: {
    active: '',
    providers: {},
  },
  tts: { ...DEFAULT_TTS },
  stt: { ...DEFAULT_STT },
  imagegen: { ...DEFAULT_IMAGEGEN },
  modes: {
    current: 'classroom',
    classroom: {
      guideCompleted: false,
      watchDir: '',
      subjects: createDefaultSubjects(),
      schedule: {
        provider: 'manual',
        lessons: [],
        classisland: { ...DEFAULT_CLASSISLAND_SCHEDULE },
      },
      preClassReminder: true,
      preClassOpenFolder: true,
      // v10 新增：课前提前分钟数（装配层注入 PreClassReminder，改完即时生效）
      preClassLeadMinutes: 5,
      classification: { ...DEFAULT_CLASSIFICATION },
    },
    work: { guideCompleted: false, workspaceDir: '' },
  },
  skills: {
    userDir: '',
    disabled: [],
  },
  mcp: {
    servers: [],
    lazyConnect: false,
  },
  /**
   * 项目机制（v13，docs/06 §5.1）：默认**空列表**；AGENTS.md 只在用户显式登记项目、
   * 且会话绑定它之后才注入（v25 起无全局 `current`）。
   * `maxAgentsBytes` 是每轮注入的字节预算（32 KiB，够放一份长 AGENTS.md）。
   */
  projects: {
    list: [],
    maxAgentsBytes: 32768,
  },
  advanced: {
    proxy: '',
    logLevel: 'info',
    quietHours: null,
    /*
     * 老开关（v13 之前唯一的确认闸门）与 `agent.permissionMode` 是**镜像**关系：
     * 界面每次改档位都同时写两个字段（`mode !== 'auto'`）。默认档既然提到 `auto`，
     * 这里就必须一起是 `false` —— 否则出厂配置本身就处在「两个字段互相矛盾」的状态，
     * 任何直接读这个老开关的消费方（Center 状态映射 / 老版本回退）都会读到一个谎。
     */
    confirmSensitiveTools: false,
    trace: { enabled: false },
    readonlyPrefixes: [...SETTINGS_READONLY_PREFIXES],
  },
  agent: {
    tools: { ...DEFAULT_AGENT_TOOLS },
    /*
     * 三档权限默认 `auto`（完全权限，2026-09-29 起）：所有敏感工具不再弹确认卡 ——
     * `confirm` 不再是出厂档，用户随时能在对话窗 / 设置页切回旧 auto 的项目边界语义。
     * 改这条的理由与护栏见 schema.ts 上的长注释。
     */
    permissionMode: 'auto',
    /**
     * 写前快照（v14，docs/06 §11.8）：默认开启、每文件留 20 份、单份 ≤512 KiB、
     * 目录总预算 200 MiB。默认值刻意"够用不夸张"——用户第一次改文件就应该能回滚。
     */
    snapshots: {
      enabled: true,
      keepPerFile: 20,
      maxSnapshotBytes: 524288,
      totalBudgetBytes: 200 * 1024 * 1024,
    },
    /**
     * Agent 循环（v15 引入，v18 放宽，docs/06 §5 / §4.1）：轮次上限 32、token 预算不限、
     * 轮次用尽后允许自动再续 8 轮 —— 对齐业界（Codex / OpenHands 等都不在个位数轮次上
     * 卡断长任务），复杂任务不必频繁手动点「继续」。用尽即 job 暂停（附原因），不再静默收尾。
     */
    loop: {
      maxParallelCalls: 8,
    },
    // Agent 内置浏览器（v35，docs/06 §27、docs/08 §1）：默认开启，授权边界见 schema.ts。
    browser: { ...DEFAULT_AGENT_BROWSER },
    // 子代理（v46，docs/06 §19.6）：出厂两个预设，用户可改档位 / 模型 / 指令或禁用。
    // `as const` 的只读数组在这里展开成可变副本（`createDefaultSettings` 还会再深拷贝一次）。
    subagents: DEFAULT_AGENT_SUBAGENTS.map((item) => ({ ...item, model: { ...item.model } })),
  },
  /**
   * Aurora Center 连接（v16；v17 补 `account`，docs/12）：默认**不启用**（`enabled: false`）
   * —— 不配置时零行为变化：不出站连接、不注册 Center 工具、设置页之外无任何入口。
   * v47 起地址固定为官方 Center，官方模型默认全部开启（选择入口在各模型管理页）。
   */
  center: {
    enabled: false,
    serverUrl: CENTER_SERVER_URL,
    tokenEnc: '',
    account: '',
    clientId: '',
    displayName: '',
    allowRemoteSession: true,
    allowRemoteConfig: true,
    allowFileTransfer: true,
    maxFileMb: 64,
    // v31 新增 / v47 起默认开启：配置保留在本机，凭据始终取 center.token。
    officialModels: {
      llm: { enabled: true, model: '' },
      imagegen: { enabled: true, model: '' },
      tts: { enabled: true, model: '' },
      stt: { enabled: true, model: '' },
    },
  },
  /**
   * 自动化（v19，docs/13）：总开关默认开启。自动化的定义与历史是用户数据，
   * 落在 `<userData>/automations/*.json` 独立存储、不进配置（见 AutomationsSchema 注释）。
   */
  automations: {
    enabled: true,
  },
  fileAwareness: { ...DEFAULT_FILE_AWARENESS },
  plugins: {
    enabled: DEFAULT_PLUGINS.enabled,
    devDirs: [...DEFAULT_PLUGINS.devDirs],
    activeTheme: { ...DEFAULT_PLUGINS.activeTheme },
  },
  // v37：默认提醒方式（docs/07 §4）
  notifications: { ...DEFAULT_NOTIFICATIONS },
  // v39：Computer Use（docs/06 §28、docs/08 §1）
  computerUse: { ...DEFAULT_COMPUTER_USE },
}

/** 返回一份全新的默认配置（避免调用方共享同一引用）。 */
export function createDefaultSettings(): Settings {
  return structuredClone(DEFAULT_TOOLCHAIN_CONFIG)
}

/** 记忆窗口几何信息时的默认结构。 */
export function defaultWindowGeometry(
  window: WindowName,
): Record<string, unknown> & { name: WindowName } {
  return { name: window }
}
