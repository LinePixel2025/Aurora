/**
 * 配置版本迁移链（docs/08 §2「version 字段 + migrations 链式执行」）。
 *
 * 约定：每次 Schema 破坏性变更向 `MIGRATIONS` 追加一条，永不修改历史条目。
 */
import {
  CENTER_SERVER_URL,
  CONFIG_VERSION,
  LlmProviderTypes,
  normalizeModelParams,
  REASONING_EFFORT_LEVELS,
  SETTINGS_READONLY_PREFIXES,
  SttProviderTypes,
  TTS_INSTRUCTIONS_MAX_CHARS,
  TTS_LANGUAGES,
} from './schema.js'
import {
  DEFAULT_TOOLCHAIN_CONFIG,
  DEFAULT_AGENT_BROWSER,
  DEFAULT_AGENT_SUBAGENTS,
  DEFAULT_AGENT_TOOLS,
  DEFAULT_CLASSIFICATION,
  DEFAULT_CLASSISLAND_SCHEDULE,
  DEFAULT_FILE_AWARENESS,
  DEFAULT_IMAGEGEN,
  DEFAULT_NOTIFICATIONS,
  DEFAULT_COMPUTER_USE,
  DEFAULT_PLUGINS,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_STT,
  DEFAULT_TTS,
} from './defaults.js'
import type { Logger } from '../utils/logger.js'

export interface Migration {
  from: number
  to: number
  describe: string
  transform(raw: Record<string, unknown>): Record<string, unknown>
}

/** v0（无 version 字段的早期草稿）→ v1 */
const migrateV0ToV1: Migration = {
  from: 0,
  to: 1,
  describe: 'v0 → v1：补齐 version；扁平模式字段归一到 modes.*；llm.apiKey → apiKeyEnc',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    // 旧的扁平模式字段
    const mode = raw['mode']
    if (typeof mode === 'string' && (mode === 'work' || mode === 'code' || mode === 'classroom')) {
      next['modes'] = { ...(asRecord(raw['modes']) ?? {}), current: mode }
      delete next['mode']
    }

    // 旧的扁平 LLM 字段
    const llm = asRecord(raw['llm'])
    if (llm) {
      const apiKey = llm['apiKey']
      if (typeof apiKey === 'string' && apiKey.length > 0) {
        const providers = asRecord(llm['providers']) ?? {}
        providers['deepseek'] = {
          type: 'openai-compat',
          baseUrl: typeof llm['baseUrl'] === 'string' ? llm['baseUrl'] : 'https://api.deepseek.com',
          apiKeyEnc: apiKey,
          model: typeof llm['model'] === 'string' ? llm['model'] : 'deepseek-chat',
          ...(asRecord(providers['deepseek']) ?? {}),
        }
        next['llm'] = { ...llm, providers, active: 'deepseek' }
        delete (next['llm'] as Record<string, unknown>)['apiKey']
        delete (next['llm'] as Record<string, unknown>)['baseUrl']
        delete (next['llm'] as Record<string, unknown>)['model']
      }
    }

    next['version'] = 1
    return next
  },
}

/**
 * v1 → v2：为 P4 分类管线与 P5 敏感工具确认补齐配置字段。
 *
 * 只补缺失字段，**不覆盖**用户已写入的值（幂等：重复执行结果一致）。
 */
const migrateV1ToV2: Migration = {
  from: 1,
  to: 2,
  describe: 'v1 → v2：补齐 modes.classroom.classification 与 advanced.confirmSensitiveTools',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const modes = { ...(asRecord(raw['modes']) ?? {}) }
    const classroom = { ...(asRecord(modes['classroom']) ?? {}) }
    if (asRecord(classroom['classification']) === undefined) {
      classroom['classification'] = { ...DEFAULT_CLASSIFICATION }
    }
    modes['classroom'] = classroom
    next['modes'] = modes

    const advanced = { ...(asRecord(raw['advanced']) ?? {}) }
    if (typeof advanced['confirmSensitiveTools'] !== 'boolean') {
      advanced['confirmSensitiveTools'] = true
    }
    next['advanced'] = advanced

    next['version'] = 2
    return next
  },
}

/**
 * v2 → v3：为 ClassIsland 联动（docs/05 §3.4 v2）补齐 `schedule.classisland`。
 *
 * 只补缺失字段、**不覆盖**用户已写入的值（幂等）。
 */
const migrateV2ToV3: Migration = {
  from: 2,
  to: 3,
  describe: 'v2 → v3：补齐 modes.classroom.schedule.classisland（ClassIsland 桥接数据源）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const modes = { ...(asRecord(raw['modes']) ?? {}) }
    const classroom = { ...(asRecord(modes['classroom']) ?? {}) }
    const schedule = { ...(asRecord(classroom['schedule']) ?? {}) }
    if (asRecord(schedule['classisland']) === undefined) {
      schedule['classisland'] = { ...DEFAULT_CLASSISLAND_SCHEDULE }
    }
    classroom['schedule'] = schedule
    modes['classroom'] = classroom
    next['modes'] = modes

    next['version'] = 3
    return next
  },
}

/**
 * v3 → v4：AI 悬浮窗（`service-dock`）已删除，清掉它的窗口几何记录。
 *
 * 只删该 key，**不动**其它字段与其它窗口的几何（幂等）。
 */
const migrateV3ToV4: Migration = {
  from: 3,
  to: 4,
  describe: "v3 → v4：移除 general.windowState['service-dock']（AI 悬浮窗已删除）",
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const general = { ...(asRecord(raw['general']) ?? {}) }
    const windowState = { ...(asRecord(general['windowState']) ?? {}) }
    delete windowState['service-dock']
    general['windowState'] = windowState
    next['general'] = general
    next['version'] = 4
    return next
  },
}

/**
 * v4 → v5：补齐思考等级（`llm.providers.*.reasoningEffort`）与电脑操控工具配置（`agent.tools.*`）。
 *
 * 只补**缺失**字段：用户已写入的 provider 字段、已改过的上限值一个都不动（幂等）。
 * 唯一例外是 `reasoningEffort` —— 它必须是四个合法枚举值之一，非法值（含手改配置文件写错的）
 * 统一回落 `'auto'`，否则会一路活到 `SettingsSchema.parse` 把整份配置判为损坏。
 */
const migrateV4ToV5: Migration = {
  from: 4,
  to: 5,
  describe: 'v4 → v5：补齐 llm.providers.*.reasoningEffort 与 agent.tools.*',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    // providers 里**已有**的条目逐条补 reasoningEffort；
    // 没有 providers 时不凭空造出这个键（保持「空的 llm 迁移后仍是空的」这一既有语义）。
    const llm = asRecord(raw['llm'])
    const providersRaw = asRecord(llm?.['providers'])
    if (llm !== undefined && providersRaw !== undefined) {
      const providers = { ...providersRaw }
      for (const [id, value] of Object.entries(providers)) {
        const provider = asRecord(value)
        if (provider === undefined) continue
        const effort = provider['reasoningEffort']
        if (typeof effort !== 'string' || !isReasoningEffort(effort)) {
          providers[id] = { ...provider, reasoningEffort: DEFAULT_REASONING_EFFORT }
        }
      }
      next['llm'] = { ...llm, providers }
    }

    const agent = { ...(asRecord(raw['agent']) ?? {}) }
    agent['tools'] = fillMissing(
      asRecord(agent['tools']) ?? {},
      DEFAULT_AGENT_TOOLS as unknown as Record<string, unknown>,
    )
    next['agent'] = agent

    next['version'] = 5
    return next
  },
}

function isReasoningEffort(value: string): boolean {
  return (REASONING_EFFORT_LEVELS as readonly string[]).includes(value)
}

/** 用默认值补齐 `target` 缺失的键（递归进嵌套对象）；已存在的值一律保留。 */
function fillMissing(
  target: Record<string, unknown>,
  defaults: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target }
  for (const [key, fallback] of Object.entries(defaults)) {
    const current = result[key]
    if (asRecord(fallback) !== undefined) {
      result[key] = fillMissing(asRecord(current) ?? {}, fallback as Record<string, unknown>)
      continue
    }
    if (current === undefined) result[key] = fallback
  }
  return result
}

/**
 * v5 → v6：独立小窗（`mini-chat`）已删除，清掉它的窗口几何记录；同时补上
 * `advanced.readonlyPrefixes`（AI 改配置的路径黑名单，见 `schema.ts`）与
 * `llm.providers.*.modelList`（模型候选列表，见 `schema.ts` / docs/08 §5）。
 *
 * 窗口几何半边：只删该 key，**不动**其它字段与其它窗口的几何（幂等）。
 * 与 v3 → v4 删 `service-dock` 的唯一差别：**只在 `general.windowState` 已存在时改写**，
 * 不给本来没有窗口几何的配置凭空造出一个空对象。
 * `advanced` 半边照 v4 → v5 对 `agent` 的做法**无条件**补默认值（用户已写入的黑名单一个都不动）。
 * `modelList` 半边照 v4 → v5 补 `reasoningEffort` 的做法：**遍历已有 provider、只补缺失键**，
 * 没有 `providers` 时不凭空造出 `llm.providers`（保持「空 llm 迁移后仍为空」这一既有语义）；
 * 唯一例外是非数组的 `modelList`（手改配置写错）统一归零 —— 同 `reasoningEffort` 的非法值回落。
 */
const migrateV5ToV6: Migration = {
  from: 5,
  to: 6,
  describe:
    "v5 → v6：移除 general.windowState['mini-chat']；补齐 llm.providers.*.modelList 与 advanced.readonlyPrefixes",
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const general = asRecord(raw['general'])
    const windowState = asRecord(general?.['windowState'])
    if (general !== undefined && windowState !== undefined) {
      const cleaned = { ...windowState }
      delete cleaned['mini-chat']
      next['general'] = { ...general, windowState: cleaned }
    }

    // providers 里**已有**的条目逐条补 modelList：只补缺失的键（`fillMissing` 已存在的值一律保留），
    // 因此用户/设置页写入的候选列表在重复执行时一个都不动（幂等）。
    const llm = asRecord(raw['llm'])
    const providersRaw = asRecord(llm?.['providers'])
    if (llm !== undefined && providersRaw !== undefined) {
      const providers = { ...providersRaw }
      for (const [id, value] of Object.entries(providers)) {
        const provider = asRecord(value)
        if (provider === undefined) continue
        // 每轮新建 `[]`：不同 provider 之间不共享同一个数组实例
        const filled = fillMissing(provider, { modelList: [] })
        // 非数组（用户手改配置写错）一律归零：`llm.providers.*` 是 `z.record`，
        // `sanitizeWithDefaults` 对这棵子树**不做逐字段回退**，非法值会一路活到
        // `SettingsSchema.parse`，把整份配置判成损坏（备份 + 重建）。
        // v4 → v5 为 `reasoningEffort` 专门做「非法枚举回落 auto」就是同一个理由。
        const list = filled['modelList']
        if (list !== undefined && !Array.isArray(list)) filled['modelList'] = []
        providers[id] = filled
      }
      next['llm'] = { ...llm, providers }
    }

    next['advanced'] = fillMissing(asRecord(raw['advanced']) ?? {}, {
      readonlyPrefixes: [...SETTINGS_READONLY_PREFIXES],
    })

    next['version'] = 6
    return next
  },
}

/**
 * v6 → v7：为语音合成（TTS 朗读）补齐 `tts.*`（docs/06 §13、docs/08 §1）。
 *
 * 照 v4 → v5 对 `agent` 的做法**无条件**补默认值：`fillMissing` 对**已存在**的值一律保留，
 * 所以用户/设置页写过的 `enabled` / `active` / `autoRead` / `maxChars` 与已有 provider 条目
 * 一个都不动，重复执行结果也一致（幂等）。
 * 唯一被补出来的是缺失字段——老配置因此拿到「关闭自动朗读、无 provider」的干净默认态，
 * 不会被凭空打开朗读。
 */
const migrateV6ToV7: Migration = {
  from: 6,
  to: 7,
  describe:
    'v6 → v7：补齐 tts.*（语音合成配置：总开关 / 默认模型 / 自动朗读 / 截断上限 / providers）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    next['tts'] = fillMissing(
      asRecord(raw['tts']) ?? {},
      DEFAULT_TTS as unknown as Record<string, unknown>,
    )

    next['version'] = 7
    return next
  },
}

/**
 * v7 → v8：补齐语音输入（`stt.*`）、图像生成（`imagegen.*`）、Work 模式工作目录
 * （`modes.work.workspaceDir`）、课前提醒打开文件夹（`modes.classroom.preClassOpenFolder`）
 * 与对话思考过程开关（`general.chat.showThinking`）（Betav2 规格 §4）。
 *
 * 分三种既有套路：
 * - `stt` / `imagegen` 是**新增顶层分组**：照 v6 → v7 对 `tts` 的做法**无条件**补默认值
 *   （`fillMissing` 对已存在的值一律保留，幂等）；
 * - `modes.classroom` / `modes.work` 是**已存在分组里的新字段**：照 v5 → v6 对 `llm.providers`
 *   的做法**只在分组已存在时**补缺失键，不凭空造出半截对象（缺失时由默认配置兜底）；
 * - `general.chat` 是**已存在分组里的新子组**：同样只在 `general` 已存在时补，
 *   保持「缺少 general 分组时迁移不凭空造出 general」的既有语义。
 */
const migrateV7ToV8: Migration = {
  from: 7,
  to: 8,
  describe:
    'v7 → v8：补齐 stt.* 与 imagegen.*（语音输入 / 生图）、modes.work.workspaceDir、modes.classroom.preClassOpenFolder、general.chat.showThinking',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    next['stt'] = fillMissing(
      asRecord(raw['stt']) ?? {},
      DEFAULT_STT as unknown as Record<string, unknown>,
    )
    next['imagegen'] = fillMissing(
      asRecord(raw['imagegen']) ?? {},
      DEFAULT_IMAGEGEN as unknown as Record<string, unknown>,
    )

    const modes = asRecord(raw['modes'])
    if (modes !== undefined) {
      const nextModes = { ...modes }
      const classroom = asRecord(nextModes['classroom'])
      if (classroom !== undefined) {
        nextModes['classroom'] = fillMissing(classroom, { preClassOpenFolder: true })
      }
      const work = asRecord(nextModes['work'])
      if (work !== undefined) {
        nextModes['work'] = fillMissing(work, { workspaceDir: '' })
      }
      next['modes'] = nextModes
    }

    const general = asRecord(raw['general'])
    if (general !== undefined) {
      next['general'] = fillMissing(general, { chat: { showThinking: true } })
    }

    next['version'] = 8
    return next
  },
}

/**
 * v8 → v9：为每个已有 `mcp.servers` 条目补 `headersEnc: {}`（HTTP 传输自定义请求头，
 * docs/08 §1 / docs/06 §7）。
 *
 * 照 v7 → v8 对「已存在分组里的新字段」的口径：**只在 `mcp` 分组已存在时**补，
 * 不凭空造出半截对象（缺失时由默认配置兜底）；`headersEnc` 已存在的条目原样保留（幂等）。
 */
const migrateV8ToV9: Migration = {
  from: 8,
  to: 9,
  describe: 'v8 → v9：为每个已有 mcp.servers 条目补 headersEnc: {}（HTTP 传输自定义请求头）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const mcp = asRecord(raw['mcp'])
    const serversRaw = mcp?.['servers']
    if (mcp !== undefined && Array.isArray(serversRaw)) {
      const servers = serversRaw.map((value) => {
        const server = asRecord(value)
        if (server === undefined) return value
        // 每轮新建 `{}`：不同服务器之间不共享同一个对象实例
        if (asRecord(server['headersEnc']) === undefined) {
          return { ...server, headersEnc: {} }
        }
        return server
      })
      next['mcp'] = { ...mcp, servers }
    }

    next['version'] = 9
    return next
  },
}

/**
 * v9 → v10：为已存在的 `modes.classroom` 补 `preClassLeadMinutes: 5`（课前提早分钟数，
 * docs/05 §3.4、docs/08 §1）。
 *
 * 照 v7 → v8 对「已存在分组里的新字段」的口径：**只在 `modes.classroom` 已存在时**补，
 * 不凭空造出半截对象（缺失时由默认配置兜底）；已写过的值原样保留（幂等）。
 * 这里**不做范围修正** —— 越界值由 Schema 校验回退默认（迁移只负责补缺）。
 */
const migrateV9ToV10: Migration = {
  from: 9,
  to: 10,
  describe: 'v9 → v10：为 modes.classroom 补 preClassLeadMinutes: 5（课前提前分钟数）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const modes = asRecord(raw['modes'])
    if (modes !== undefined) {
      const nextModes = { ...modes }
      const classroom = asRecord(nextModes['classroom'])
      if (classroom !== undefined) {
        nextModes['classroom'] = fillMissing(classroom, { preClassLeadMinutes: 5 })
      }
      next['modes'] = nextModes
    }

    next['version'] = 10
    return next
  },
}

/**
 * v10 → v11：为每个 `llm.providers.<id>` 补 `contextWindow: 0`（上下文窗口，docs/08 §1）。
 *
 * 补 `0`（= 未知）而不是某个猜测的窗口值：这个字段唯一的用途是「上下文占用比例」的分母，
 * 猜错一个数量级会让用户以为快爆上下文了（或以为还很空）。用户在设置页填了才算数。
 *
 * 照 v9 → v10 的口径：只在 `llm.providers` 已存在时补，不凭空造出 provider；
 * 已写过的值原样保留（幂等）。
 */
const migrateV10ToV11: Migration = {
  from: 10,
  to: 11,
  describe: 'v10 → v11：为 llm.providers 各条目补 contextWindow: 0（上下文窗口，0 = 未知）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const llm = asRecord(raw['llm'])
    if (llm !== undefined) {
      const providers = asRecord(llm['providers'])
      if (providers !== undefined) {
        const nextProviders: Record<string, unknown> = {}
        for (const [id, provider] of Object.entries(providers)) {
          const entry = asRecord(provider)
          nextProviders[id] =
            entry === undefined ? provider : fillMissing(entry, { contextWindow: 0 })
        }
        next['llm'] = { ...llm, providers: nextProviders }
      }
    }

    next['version'] = 11
    return next
  },
}

/**
 * v11 → v12：为已存在的 `agent.tools` 补 `search.*`（文件检索工具开关与结果上限）
 * 与 `terminal.allowPatterns`（免确认命令模式，docs/06 §11.5 / §11.7、docs/08 §1）。
 *
 * 照 v9 → v10 对「已存在分组里的新字段」的口径：**只在 `agent.tools` 已存在时**补，
 * 不凭空造出半截对象（缺失时由默认配置兜底）；两个字段都**只补缺不覆盖**，
 * 用户已写过的模式列表与上限值原样保留（幂等）。这里**不做范围修正** ——
 * 越界值由 Schema 校验回退默认（迁移只负责补缺）。
 */
const migrateV11ToV12: Migration = {
  from: 11,
  to: 12,
  describe:
    'v11 → v12：为 agent.tools 补 search.* 与 terminal.allowPatterns（文件检索与免确认模式）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const agent = asRecord(raw['agent'])
    const tools = agent === undefined ? undefined : asRecord(agent['tools'])
    if (agent !== undefined && tools !== undefined) {
      // 每轮新建对象与数组：不与 `DEFAULT_AGENT_TOOLS` 共享实例
      const terminal = asRecord(tools['terminal'])
      const filled =
        terminal === undefined
          ? tools
          : { ...tools, terminal: fillMissing(terminal, { allowPatterns: [] }) }
      // `search` 缺失时由 `fillMissing` 递归补出整组；已存在时只补缺键
      next['agent'] = {
        ...agent,
        tools: fillMissing(filled, { search: { enabled: true, maxResults: 200 } }),
      }
    }

    next['version'] = 12
    return next
  },
}

/**
 * v12 → v13：新增 `projects`（项目机制）与 `agent.permissionMode`（三档权限）
 * （docs/06 §5.1 / §12.2、docs/08 §1）。
 *
 * 口径与 v9 → v10 / v11 → v12 一致：**只补缺、不覆盖**。
 * - `projects` 整组缺失时不凭空造半截对象（由默认配置兜底），已存在时只补缺键；
 * - `agent` 已存在时只补 `permissionMode`，用户已写过的档位原样保留（幂等）；
 * - 两者都缺失时什么都不做 —— 默认配置会把它们补齐（默认 = 无项目 + `confirm` 档，
 *   即与 v12 的行为完全一致）。
 */
const migrateV12ToV13: Migration = {
  from: 12,
  to: 13,
  describe: 'v12 → v13：新增 projects（项目机制）与 agent.permissionMode（三档权限）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const projects = asRecord(raw['projects'])
    if (projects !== undefined) {
      next['projects'] = fillMissing(projects, { current: '', list: [], maxAgentsBytes: 32768 })
    }

    const agent = asRecord(raw['agent'])
    if (agent !== undefined) {
      next['agent'] = fillMissing(agent, { permissionMode: 'confirm' })
    }

    next['version'] = 13
    return next
  },
}

/**
 * v13 → v14：为已存在的 `agent` 补 `snapshots.*`（写前快照与保留策略，docs/06 §11.8）。
 *
 * 口径与 v12 → v13 一致：**只在 `agent` 已存在时补，只补缺不覆盖**（用户已调过的保留份数
 * 原样保留，幂等）；`agent` 整组缺失时交给默认配置兜底，不凭空造半截对象。
 */
const migrateV13ToV14: Migration = {
  from: 13,
  to: 14,
  describe: 'v13 → v14：为 agent 补 snapshots.*（写前快照的开关、保留份数与容量上限）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const agent = asRecord(raw['agent'])
    if (agent !== undefined) {
      next['agent'] = fillMissing(agent, {
        snapshots: {
          enabled: true,
          keepPerFile: 20,
          maxSnapshotBytes: 524288,
          totalBudgetBytes: 200 * 1024 * 1024,
        },
      })
    }

    next['version'] = 14
    return next
  },
}

/**
 * v14 → v15：为已存在的 `agent` 补 `loop.*`（轮次上限、token 预算、自动续轮，docs/06 §5 / §4.1）。
 *
 * 口径同 v13 → v14：只在 `agent` 已存在时补、只补缺不覆盖、幂等；`agent` 缺失时交默认配置兜底。
 * 默认值刻意等于 v15 之前写死的行为（`maxRounds: 8`、预算不限、自动续 2 轮），
 * 因此升级后既有的长任务表现不变 —— 只是现在"停下来"会明确说是停在哪。
 */
const migrateV14ToV15: Migration = {
  from: 14,
  to: 15,
  describe: 'v14 → v15：为 agent 补 loop.*（轮次上限、token 预算与自动续轮）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const agent = asRecord(raw['agent'])
    if (agent !== undefined) {
      next['agent'] = fillMissing(agent, {
        loop: { maxRounds: 8, maxTotalTokens: 0, autoContinueRounds: 2 },
      })
    }

    next['version'] = 15
    return next
  },
}

/**
 * v15 → v16：新增顶层分组 `center`（Aurora Center 连接，docs/12）。
 *
 * 口径同 v12 → v13 的新增分组：`center` 已存在时只补缺失键（幂等，用户已填的
 * serverUrl / 令牌原样保留）；整组缺失时**不凭空造对象**，交给默认配置兜底。
 * `tokenEnc` 是凭据路径（`center.token`），迁移只补空串默认值，不碰已有密文。
 */
const migrateV15ToV16: Migration = {
  from: 15,
  to: 16,
  describe: 'v15 → v16：新增 center 分组（Aurora Center 连接，docs/12）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const center = asRecord(raw['center'])
    if (center !== undefined) {
      next['center'] = fillMissing(center, {
        enabled: false,
        serverUrl: '',
        tokenEnc: '',
        clientId: '',
        displayName: '',
        allowRemoteSession: true,
        allowRemoteConfig: true,
        allowFileTransfer: true,
        maxFileMb: 64,
      })
    }

    next['version'] = 16
    return next
  },
}

/**
 * v16 → v17：为 `center` 补 `account: ''`（账号登录后记住的账号名，docs/12 §7）。
 *
 * 口径同 v15 → v16：`center` 已存在时只补缺失键（幂等，令牌 / 服务器地址原样保留）；
 * 整组缺失时**不凭空造对象**，交给默认配置兜底。`account` 非凭据，与 `tokenEnc` 互不干扰。
 */
const migrateV16ToV17: Migration = {
  from: 16,
  to: 17,
  describe: 'v16 → v17：center 补 account（账号登录记住的账号名，docs/12 §7）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const center = asRecord(raw['center'])
    if (center !== undefined) {
      next['center'] = fillMissing(center, { account: '' })
    }

    next['version'] = 17
    return next
  },
}

/**
 * v17 → v18：放宽 Agent 循环上限（docs/06 §5）。
 *
 * v15 的迁移把当时的默认值（`maxRounds: 8`、`autoContinueRounds: 2`）**显式写进了**
 * 已存在的配置里，因此单改 Schema 默认值对老用户无效 —— 这里把**恰好等于旧默认值**的
 * 两个哨兵抬到新默认值（32 / 8）。用户若显式改过（哪怕就填了 8 / 2）也会被抬升：
 * 这是「放宽」方向的迁移，宁可多放不误收紧，已在 docs/08 §1 说明。
 */
const migrateV17ToV18: Migration = {
  from: 17,
  to: 18,
  describe: 'v17 → v18：放宽 agent.loop 轮次上限（maxRounds 8→32，autoContinueRounds 2→8）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const agent = asRecord(raw['agent'])
    const loop = asRecord(agent?.['loop'])
    if (loop !== undefined) {
      const patched: Record<string, unknown> = { ...loop }
      if (patched['maxRounds'] === 8) patched['maxRounds'] = 32
      if (patched['autoContinueRounds'] === 2) patched['autoContinueRounds'] = 8
      if (agent !== undefined) {
        next['agent'] = { ...agent, loop: patched }
      }
    }

    next['version'] = 18
    return next
  },
}

/**
 * v18 → v19：新增自动化分组（docs/13）。
 *
 * 只有一个总开关 `automations.enabled`（默认 true）——自动化的定义与历史是用户数据，
 * 落在 `<userData>/automations/` 独立存储，不走迁移链。迁移只补默认值、
 * 不覆盖用户已写值；缺分组补整组，已有分组原样保留（幂等）。
 */
const migrateV18ToV19: Migration = {
  from: 18,
  to: 19,
  describe: 'v18 → v19：新增 automations 分组（自动化总开关，默认开启）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    if (next['automations'] === undefined) {
      next['automations'] = { enabled: true }
    }
    next['version'] = 19
    return next
  },
}

/**
 * v19 → v20：新增 `general.requireAdmin`（要求管理员身份启动，docs/08 §1）。
 *
 * 幂等：只补缺字段，用户已写值（false）原样保留；`general` 整组缺失时留给 Schema 兜底
 * （那时会出现一次"整体保留候选对象"的路径，默认值由 defaults.ts 提供）。
 */
const migrateV19ToV20: Migration = {
  from: 19,
  to: 20,
  describe: 'v19 → v20：新增 general.requireAdmin（要求管理员身份启动，默认开启）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const general = asRecord(next['general'])
    if (general !== undefined && general['requireAdmin'] === undefined) {
      next['general'] = { ...general, requireAdmin: true }
    }
    next['version'] = 20
    return next
  },
}

/**
 * v20 → v21：新增 `general.edgeBar.display` / `general.edgeBar.position`
 * （提示条贴附的显示器与屏幕侧，docs/08 §1 / docs/07 §2.2）。
 *
 * 幂等：只为**已有 `general.edgeBar`** 补缺字段（默认主显示器 + 右缘），已写值原样保留；
 * `edgeBar` 整组缺失时留给 Schema 兜底，不凭空造半截对象。
 */
const migrateV20ToV21: Migration = {
  from: 20,
  to: 21,
  describe: 'v20 → v21：新增 general.edgeBar.display / position 与 appearance.accent',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const general = asRecord(next['general'])
    const edgeBar = general === undefined ? undefined : asRecord(general['edgeBar'])
    if (edgeBar !== undefined) {
      next['general'] = {
        ...general,
        edgeBar: {
          ...edgeBar,
          display: edgeBar['display'] ?? 'primary',
          position: edgeBar['position'] ?? 'right',
        },
      }
    }
    // 外观分组：整组缺失补默认（与 v18 → v19 的 automations 同套路），已存在原样保留
    if (next['appearance'] === undefined) {
      next['appearance'] = { accent: 'aurora' }
    }
    next['version'] = 21
    return next
  },
}

/**
 * v21 → v22：**多模态输入 + Responses API**（docs/06 §3.1 / §3.2、docs/08 §1）。
 *
 * 为**每个已有的** `llm.providers.<id>` 补两件事：
 * - `vision: false`（该模型是否支持图片输入，出厂关：对不支持视觉的模型发图片会被 400）；
 * - 缺失或非法的 `type` 归一为 `openai-compat`（v21 及更早的配置写的本来就是这个值，
 *   因此**不改正值**、只补缺字段与不可识别的值 —— 旧配置升级后请求体逐字不变）。
 *
 * 与 v10 → v11 给 `llm.providers` 补 `contextWindow` 是同一条口径：只在
 * `llm.providers` 已存在时逐条目补缺，`llm` 分组整个缺失时留给 Schema 兜底，
 * 不凭空造半截对象。既有的 `type` 与 `vision` 一律原样保留（幂等）。
 */
const migrateV21ToV22: Migration = {
  from: 21,
  to: 22,
  describe:
    'v21 → v22：为 llm.providers 各条目补 vision: false 并归一 type（多模态输入 / Responses API）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const llm = asRecord(raw['llm'])
    if (llm !== undefined) {
      const providers = asRecord(llm['providers'])
      if (providers !== undefined) {
        const nextProviders: Record<string, unknown> = {}
        for (const [id, provider] of Object.entries(providers)) {
          const entry = asRecord(provider)
          if (entry === undefined) {
            nextProviders[id] = provider
            continue
          }
          const patched = fillMissing(entry, { vision: false })
          // `type` 是被 Schema 扩过的枚举：只把「缺 / 不是已知取值」的归一为旧协议，
          // 已是 `openai-responses` 的**不动**（迁移不替用户改协议）。
          const type = patched['type']
          if (typeof type !== 'string' || !(LlmProviderTypes as readonly string[]).includes(type)) {
            patched['type'] = 'openai-compat'
          }
          nextProviders[id] = patched
        }
        next['llm'] = { ...llm, providers: nextProviders }
      }
    }

    next['version'] = 22
    return next
  },
}

/**
 * v22 → v23：把 provider 级的三项生成参数搬进**按模型 id 键**的 `modelParams`，
 * 并删除 provider 级的 `temperature`（docs/08 §1 / §2）。
 *
 * 四条语义：
 * ① **幂等** —— 重复执行结果一致；
 * ② **不覆盖已写值** —— 该模型在 `modelParams` 里已有条目时以它为准，旧值只补它缺的键；
 * ③ **`model` 为空串时不造模型条目** —— 此时 `modelParams` 为空表，四个旧键照删
 *   （不凭一个不存在的模型名编出条目）；
 * ④ **旧非法值归一到默认** —— `reasoningEffort: 'ultra'` / `contextWindow: '128k'` /
 *   `vision: 'yes'` 一律回落 `auto` / `0` / `false`。
 *
 * ④ 不是洁癖：`llm.providers` 是 `z.record`，`SettingsStore` 的字段级回退对这类动态键
 * **整体保留候选对象**（`store.ts` 的 `sanitizeWithDefaults`）—— 非法值没法被逐字段回退，
 * 一旦原样搬进 `modelParams` 就会让 `SettingsSchema.parse` 抛错，走「备份 + 重建出厂配置」，
 * 用户的 provider / 凭据 / 项目配置一起消失。归一统一走 `normalizeModelParams`（schema.ts），
 * 保证「什么算合法」只有一份口径。
 *
 * 与 v10 → v11 / v21 → v22 同一条口径：只在 `llm.providers` 已存在时逐条目处理，
 * `llm` 或 `providers` 缺失时留给默认配置兜底，不凭空造半截对象。
 */
const migrateV22ToV23: Migration = {
  from: 22,
  to: 23,
  describe:
    'v22 → v23：把 provider 级 reasoningEffort / contextWindow / vision 搬进 modelParams[model]，删除 temperature',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const llm = asRecord(raw['llm'])
    if (llm !== undefined) {
      const providers = asRecord(llm['providers'])
      if (providers !== undefined) {
        const nextProviders: Record<string, unknown> = {}
        for (const [id, provider] of Object.entries(providers)) {
          const entry = asRecord(provider)
          nextProviders[id] = entry === undefined ? provider : migrateProviderToModelParams(entry)
        }
        next['llm'] = { ...llm, providers: nextProviders }
      }
    }

    next['version'] = 23
    return next
  },
}

/** 单个 provider 的 v22 → v23 搬运（语义见 `migrateV22ToV23`）。 */
function migrateProviderToModelParams(entry: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = { ...entry }

  // 先把四个旧键摘出来（provider 级一律删除）：三个值待会儿搬进 modelParams，
  // `temperature` 直接丢弃 —— v23 起请求体不再下发它，配置里也就不该留着。
  const legacy = {
    reasoningEffort: patch['reasoningEffort'],
    contextWindow: patch['contextWindow'],
    vision: patch['vision'],
  }
  delete patch['reasoningEffort']
  delete patch['contextWindow']
  delete patch['vision']
  delete patch['temperature']

  // 已有的 `modelParams` 只可能是**手改**出来的（v22 及更早没有任何代码写过它）。
  // 写回时逐条目归一（理由见 `migrateV22ToV23` 的语义 ④），但**合并必须用原始值**：
  // 先归一再合并的话，归一出来的默认值会把旧值整个盖掉 —— 语义② 承诺的
  // 「用旧值补它缺的键」就永远不成立（`reasoningEffort` 会被静默重置成 `auto`）。
  const rawTable = asRecord(patch['modelParams']) ?? {}
  const table: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawTable)) table[key] = normalizeModelParams(value)

  const model = patch['model']
  if (typeof model !== 'string' || model.length === 0) {
    // ③ 没有生效模型：写下（可能为空的）表，四个旧键照删。
    patch['modelParams'] = table
    return patch
  }

  // ② 不覆盖已写值 + 补缺键：把该模型**已写的原始值**盖在旧值之上再整体归一 ——
  // 缺的键拿旧值（旧值非法则拿默认）、已写且合法的值原样保留。
  const written = asRecord(rawTable[model]) ?? {}
  table[model] = normalizeModelParams({ ...legacy, ...written })
  patch['modelParams'] = table
  return patch
}

/**
 * v23 → v24：**语音输入支持阿里云百炼原生 ASR**（docs/06 §15.1、docs/08 §1）。
 *
 * `stt.providers.<id>.type` 是被 Schema 扩过的枚举（新增 `dashscope-native`）。本迁移
 * **只补缺失 / 非法的值**，归一为旧协议 `openai-compat` —— v23 及更早的配置写的本来就是这个值，
 * 因此旧配置升级后请求体逐字不变；已经是 `dashscope-native` 的（手改或从新版回写）**不动**
 * （迁移不替用户改协议，与 v21 → v22 归一 `llm.providers.*.type` 同一条口径）。
 *
 * 与 v7 → v8 / v10 → v11 同款：只在 `stt.providers` 已存在时逐条目处理，
 * `stt` 分组整个缺失时留给默认配置兜底，不凭空造半截对象。
 */
const migrateV23ToV24: Migration = {
  from: 23,
  to: 24,
  describe: 'v23 → v24：归一 stt.providers 各条目的 type（语音输入新增阿里云百炼原生 ASR）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const stt = asRecord(raw['stt'])
    if (stt !== undefined) {
      const providers = asRecord(stt['providers'])
      if (providers !== undefined) {
        const nextProviders: Record<string, unknown> = {}
        for (const [id, provider] of Object.entries(providers)) {
          const entry = asRecord(provider)
          if (entry === undefined) {
            nextProviders[id] = provider
            continue
          }
          const patched: Record<string, unknown> = { ...entry }
          const type = patched['type']
          if (typeof type !== 'string' || !(SttProviderTypes as readonly string[]).includes(type)) {
            patched['type'] = 'openai-compat'
          }
          nextProviders[id] = patched
        }
        next['stt'] = { ...stt, providers: nextProviders }
      }
    }

    next['version'] = 24
    return next
  },
}

const migrateV24ToV25: Migration = {
  from: 24,
  to: 25,
  describe: 'v24 → v25：退役全局 projects.current（项目改为按会话绑定，docs/06 §5.1）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const projects = asRecord(raw['projects'])
    if (projects !== undefined) {
      // 字段删除而不是置空串：v25 的 Schema 里已无 `current` 定义，
      // 留着未知键会走「整体保留候选对象」路径，等于让死字段永生。
      const { current: _current, ...rest } = projects
      next['projects'] = rest
    }

    next['version'] = 25
    return next
  },
}

/**
 * v25 → v26：主界面默认尺寸上调（1120×720 → 1280×800，min 940×600 → 1060×660）。
 *
 * 窗口几何是**用户态**（拖动即落盘），所以这里只做一次「跟着新默认长大」的补偿：
 * 存量 chat 窗口的宽/高若**小于**新默认就抬到新默认，**只放大、不缩小** ——
 * 用户自己拖得更大的尺寸原样保留。窗口管理器还有第二级抬底（`SPECS.chat` 的
 * minWidth/minHeight 会把越界旧值夹上来），两者不冲突。
 *
 * 数值**写死在这里**（不在迁移里读运行时常量）：迁移必须冻结成「当时做了什么」，
 * 以后默认值再变也只能靠新的迁移步去改，否则同一份老配置会被改写出不同结果。
 */
const migrateV25ToV26: Migration = {
  from: 25,
  to: 26,
  describe: 'v25 → v26：主界面默认尺寸上调到 1280×800（历史窗口几何只放大不缩小）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const general = asRecord(raw['general'])
    const windowState = asRecord(general?.['windowState'])
    const chat = asRecord(windowState?.['chat'])
    if (general !== undefined && windowState !== undefined && chat !== undefined) {
      const width = typeof chat['width'] === 'number' ? chat['width'] : undefined
      const height = typeof chat['height'] === 'number' ? chat['height'] : undefined
      next['general'] = {
        ...general,
        windowState: {
          ...windowState,
          chat: {
            ...chat,
            ...(width === undefined ? {} : { width: Math.max(width, 1280) }),
            ...(height === undefined ? {} : { height: Math.max(height, 800) }),
          },
        },
      }
    }

    next['version'] = 26
    return next
  },
}

/**
 * v26 → v27：模型打开网址默认进右栏内置浏览器，并允许切到外部浏览器。
 *
 * 只处理**已存在**的 `agent.tools.open` 分组：缺失时交给默认配置兜底，
 * 不凭空造半截对象。已有合法值原样保留，缺字段才补 `internal`。
 */
const migrateV26ToV27: Migration = {
  from: 26,
  to: 27,
  describe: 'v26 → v27：agent.tools.open 补 urlMode（默认内置浏览器）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const agent = asRecord(raw['agent'])
    const tools = asRecord(agent?.['tools'])
    const open = asRecord(tools?.['open'])

    if (agent !== undefined && tools !== undefined && open !== undefined) {
      next['agent'] = {
        ...agent,
        tools: {
          ...tools,
          open: {
            ...open,
            ...(open['urlMode'] === 'internal' || open['urlMode'] === 'external'
              ? { urlMode: open['urlMode'] }
              : { urlMode: 'internal' }),
          },
        },
      }
    }

    next['version'] = 27
    return next
  },
}

/** v27 → v28：补齐默认关闭的文件自感知分组（docs/06 §26）。 */
const migrateV27ToV28: Migration = {
  from: 27,
  to: 28,
  describe: 'v27 → v28：补齐 fileAwareness（默认关闭，显式同意后才读取正文）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const existing = asRecord(raw['fileAwareness'])
    next['fileAwareness'] = {
      ...DEFAULT_FILE_AWARENESS,
      ...(existing ?? {}),
    }
    next['version'] = 28
    return next
  },
}

/** v28 → v29：补齐记忆默认有效期与自感知后台模型（docs/06 §26）。 */
const migrateV28ToV29: Migration = {
  from: 28,
  to: 29,
  describe: 'v28 → v29：补齐 fileAwareness 记忆过期与后台模型',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const existing = asRecord(raw['fileAwareness'])
    next['fileAwareness'] = {
      ...DEFAULT_FILE_AWARENESS,
      ...(existing ?? {}),
      backgroundModel: {
        ...DEFAULT_FILE_AWARENESS.backgroundModel,
        ...(asRecord(existing?.['backgroundModel']) ?? {}),
      },
    }
    next['version'] = 29
    return next
  },
}

/**
 * v29 → v30：为已有 `general` 补游戏模式开关（docs/06 §8.3）。
 *
 * 与 v19 → v20 的 requireAdmin 同一口径：只为已有分组补缺字段，用户已写的值原样保留；
 * `general` 整组缺失时交给 Schema 默认值兜底，不凭空造半截对象。
 */
const migrateV29ToV30: Migration = {
  from: 29,
  to: 30,
  describe: 'v29 → v30：新增 general.gameMode（游戏模式联动，默认开启）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const general = asRecord(raw['general'])
    if (general !== undefined) {
      const gameMode = asRecord(general['gameMode'])
      next['general'] = {
        ...general,
        gameMode: {
          ...(gameMode ?? {}),
          enabled: gameMode?.['enabled'] === false ? false : true,
        },
      }
    }
    next['version'] = 30
    return next
  },
}

/**
 * v30 → v31：为已有 `center` 补官方模型选择（docs/08 §8）。
 * 只补缺失字段，不改变已有 Center 连接与远端许可开关。
 */
const migrateV30ToV31: Migration = {
  from: 30,
  to: 31,
  describe: 'v30 → v31：新增 center.officialModels（Center 官方模型，默认全部关闭）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const center = asRecord(raw['center'])
    if (center !== undefined) {
      const official = asRecord(center['officialModels'])
      const selection = (key: 'llm' | 'imagegen' | 'tts' | 'stt'): Record<string, unknown> => {
        const existing = asRecord(official?.[key])
        return {
          enabled: existing?.['enabled'] === true,
          model: typeof existing?.['model'] === 'string' ? existing['model'] : '',
        }
      }
      next['center'] = {
        ...center,
        officialModels: {
          llm: selection('llm'),
          imagegen: selection('imagegen'),
          tts: selection('tts'),
          stt: selection('stt'),
        },
      }
    }
    next['version'] = 31
    return next
  },
}

/**
 * v31 → v32：为已有 `appearance` 补明暗档位与毛玻璃开关（docs/08 §1、docs/07 §5.1）。
 *
 * 两条默认值都是「保持 v32 之前的行为」：`theme: 'system'`（此前 `nativeTheme.themeSource`
 * 恒为 system）与 `glass: true`（此前原生 Acrylic 与页面玻璃一直开着）。
 * 与 v20 → v21 的 appearance 同一套路：整组缺失补完整默认，已存在时只补缺字段，
 * 用户已写的 `accent`（以及未来任何已写值）原样保留、幂等。
 */
const migrateV31ToV32: Migration = {
  from: 31,
  to: 32,
  describe: 'v31 → v32：新增 appearance.theme / glass（明暗档位与毛玻璃开关）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const appearance = asRecord(next['appearance'])
    next['appearance'] =
      appearance === undefined
        ? { theme: 'system', accent: 'aurora', glass: true }
        : {
            ...appearance,
            theme: appearance['theme'] ?? 'system',
            glass: appearance['glass'] ?? true,
          }
    next['version'] = 32
    return next
  },
}

/**
 * v32 → v33：为已有 `appearance` 补流光特效开关（docs/08 §1、docs/06 §26）。
 *
 * 默认值 `awarenessGlow: true` = 「保持 v33 之前的行为」（此前自感知流光一直开着）。
 * 与 v31 → v32 同一套路：整组缺失补完整默认，已存在时只补缺字段，
 * 用户已写的 `theme` / `accent` / `glass` 原样保留、幂等。
 */
const migrateV32ToV33: Migration = {
  from: 32,
  to: 33,
  describe: 'v32 → v33：新增 appearance.awarenessGlow（自感知流光特效开关）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const appearance = asRecord(next['appearance'])
    next['appearance'] =
      appearance === undefined
        ? { theme: 'system', accent: 'aurora', glass: true, awarenessGlow: true }
        : {
            ...appearance,
            awarenessGlow: appearance['awarenessGlow'] ?? true,
          }
    next['version'] = 33
    return next
  },
}

/**
 * v33 → v34：`agent.loop` 三退一（docs/08 §1、docs/06 §5）。
 *
 * 删 `maxRounds` / `maxTotalTokens` / `autoContinueRounds`，只留新的 `maxParallelCalls`（默认 8）。
 * 三个旧值**不做映射**：轮次上限回到内核常量（防失控，见 `RUNAWAY_MAX_ROUNDS`）、
 * token 预算取消（只统计不限制）、自动续轮额度随「轮次用尽」这个概念一起消失。
 * 把旧数字搬进新字段只会造出一个谁都不消费的影子配置 —— 迁移的职责是换形状，不是留档。
 * 整组缺失时**不造对象**（与 v13 → v14 等步骤同一约定，缺失交给默认配置兜底）；
 * `agent.loop` 存在时整体换成新形状（旧键因此被显式丢掉，不靠 Schema 兜）。
 */
const migrateV33ToV34: Migration = {
  from: 33,
  to: 34,
  describe: 'v33 → v34：agent.loop 换成单一 maxParallelCalls（轮次上限与 token 预算退役）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const agent = asRecord(next['agent'])
    const loop = asRecord(agent?.['loop'])
    if (agent === undefined || loop === undefined) {
      next['version'] = 34
      return next
    }
    next['agent'] = {
      ...agent,
      loop: { maxParallelCalls: loop['maxParallelCalls'] ?? 8 },
    }
    next['version'] = 34
    return next
  },
}

/**
 * v34 → v35：为已存在的 `agent` 补 `browser.*`（Agent 内置浏览器，docs/06 §27、docs/08 §1）。
 *
 * 口径同 v13 → v14 / v14 → v15：只在 `agent` 已存在时补，`agent` 整组缺失时不凭空造对象
 * （交给默认配置兜底）。已有 `browser` 原样保留、缺失字段由默认值补齐，因此幂等；
 * 补齐时以默认值为底、已有对象在上，用户已写的开关 / 上限不会被覆盖。
 */
const migrateV34ToV35: Migration = {
  from: 34,
  to: 35,
  describe: 'v34 → v35：新增 agent.browser（Agent 内置浏览器与并发上限）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const agent = asRecord(next['agent'])
    if (agent !== undefined) {
      next['agent'] = {
        ...agent,
        browser: { ...DEFAULT_AGENT_BROWSER, ...(asRecord(agent['browser']) ?? {}) },
      }
    }
    next['version'] = 35
    return next
  },
}

/**
 * v35 → v36：新增 `plugins` 组（插件系统，docs/14 §5）。
 *
 * 口径同 v19 → v20 等步骤：只在缺失时补默认；已有 `plugins` 原样保留、
 * 缺字段由 Schema 默认值补齐，因此幂等。
 */
const migrateV35ToV36: Migration = {
  from: 35,
  to: 36,
  describe: 'v35 → v36：新增 plugins（插件总开关 / 开发目录 / 当前主题）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const plugins = asRecord(next['plugins'])
    next['plugins'] = {
      ...DEFAULT_PLUGINS,
      ...(plugins ?? {}),
      activeTheme: {
        ...DEFAULT_PLUGINS.activeTheme,
        ...(asRecord(plugins?.['activeTheme']) ?? {}),
      },
    }
    next['version'] = 36
    return next
  },
}

/**
 * v36 → v37：新增 `notifications` 组（默认提醒方式，docs/07 §4、docs/08 §6.1）。
 *
 * 口径同前面各步：只在缺失时补默认；已有 `notifications` 原样保留（缺字段由 Schema 默认值
 * 补齐），因此幂等。旧配置补出来的 `channel: 'system'` 与 v37 之前的行为一字不差。
 */
const migrateV36ToV37: Migration = {
  from: 36,
  to: 37,
  describe: 'v36 → v37：新增 notifications（默认提醒方式）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const notifications = asRecord(next['notifications'])
    next['notifications'] = {
      ...DEFAULT_NOTIFICATIONS,
      ...(notifications ?? {}),
    }
    next['version'] = 37
    return next
  },
}

/**
 * v37 → v38：`notifications` 补齐提醒细节（提示音 / 音量 / 朗读 / 卡片大小 / 停留时长）。
 *
 * 口径同前面各步：以默认值为底、已有对象在上 —— 用户已经选好的 `channel` 原样保留，
 * 补出来的五项等于 v38 之前写死在代码里的行为（提示音开、朗读开、标准卡、6 秒）。
 */
const migrateV37ToV38: Migration = {
  from: 37,
  to: 38,
  describe: 'v37 → v38：notifications 补提示音 / 音量 / 朗读 / 卡片大小 / 停留时长',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const notifications = asRecord(next['notifications'])
    next['notifications'] = {
      ...DEFAULT_NOTIFICATIONS,
      ...(notifications ?? {}),
    }
    next['version'] = 38
    return next
  },
}

/**
 * v38 → v39：新增 `computerUse`（Computer Use，docs/06 §28）。
 *
 * 口径同前面各步：以默认值为底、已有对象在上；老配置没有该组时补一份**关闭**的默认值
 * （`enabled: false`），升级本身不会打开任何桌面操控能力。
 */
const migrateV38ToV39: Migration = {
  from: 38,
  to: 39,
  describe: 'v38 → v39：新增 computerUse（Computer Use 桌面操控，默认关闭）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const computerUse = asRecord(next['computerUse'])
    next['computerUse'] = {
      ...DEFAULT_COMPUTER_USE,
      ...(computerUse ?? {}),
    }
    next['version'] = 39
    return next
  },
}

/**
 * v39 → v40：`notifications` 补智慧提醒四字段（docs/07 §4）。
 *
 * 口径同 `migrateV37ToV38`：以默认值为底、已有对象在上 —— 用户已选的 `channel` 等
 * 字段原样保留；补出来的四项等于 v39 之前的行为（智慧提醒不存在 = 全关）。
 */
const migrateV39ToV40: Migration = {
  from: 39,
  to: 40,
  describe: 'v39 → v40：notifications 补智慧提醒（免打扰时段 / 上课期间 / Agent 总结）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const notifications = asRecord(next['notifications'])
    next['notifications'] = {
      ...DEFAULT_NOTIFICATIONS,
      ...(notifications ?? {}),
    }
    next['version'] = 40
    return next
  },
}

/**
 * v40 → v41：`notifications` 补任务完成提醒两字段（docs/07 §4）。
 *
 * 口径同上：以默认值为底、已有对象在上 —— 用户已选的 channel / 智慧提醒设置原样保留；
 * 补出来的两项 = v41 之前的行为（每次正常收敛都提醒），只是默认改成「仅主界面不在前台时」。
 */
const migrateV40ToV41: Migration = {
  from: 40,
  to: 41,
  describe: 'v40 → v41：notifications 补任务完成提醒（开关 / 仅主界面不在前台时发）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const notifications = asRecord(next['notifications'])
    next['notifications'] = {
      ...DEFAULT_NOTIFICATIONS,
      ...(notifications ?? {}),
    }
    next['version'] = 41
    return next
  },
}

/**
 * v41 → v42：`notifications` 补自定义音效路径（docs/07 §2.2.3 R4）。
 *
 * 口径同上：以默认值为底、已有对象在上。补出来的 `customSoundPath: ''` = 默认提示音，
 * 升级本身不改变任何用户已写的设置；默认音的音色变化（对齐 Win11 风格）发生在
 * 渲染层合成参数里，不需要迁移表达。
 */
const migrateV41ToV42: Migration = {
  from: 41,
  to: 42,
  describe: 'v41 → v42：notifications 补自定义音效路径（空 = 默认提示音）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const notifications = asRecord(next['notifications'])
    next['notifications'] = {
      ...DEFAULT_NOTIFICATIONS,
      ...(notifications ?? {}),
    }
    next['version'] = 42
    return next
  },
}

/**
 * v42 → v43：`tts.providers` 各条目补语气指令与合成语言（docs/06 §13.1、docs/08 §1）。
 *
 * 与 v23 → v24 同款：只在 `tts.providers` 已存在时逐条目处理，`tts` 分组整个缺失时
 * 留给默认配置兜底，不凭空造半截对象。**只补缺失 / 非法值，不改正值**：
 * `instructions` 缺失 / 非字符串 / 超长 → `''`，`language` 缺失 / 不是已知短码 → `'auto'`。
 * 补出来的两个默认值都 = 「不发送」，旧配置升级后请求体逐字不变。
 * 同批新增的 `dashscope-audio` 接口类型是纯增量枚举，旧 type 值天然合法，不需要归一。
 */
const migrateV42ToV43: Migration = {
  from: 42,
  to: 43,
  describe: 'v42 → v43：tts.providers 各条目补 instructions / language（语气指令与合成语言）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const tts = asRecord(raw['tts'])
    if (tts !== undefined) {
      const providers = asRecord(tts['providers'])
      if (providers !== undefined) {
        const nextProviders: Record<string, unknown> = {}
        for (const [id, provider] of Object.entries(providers)) {
          const entry = asRecord(provider)
          if (entry === undefined) {
            nextProviders[id] = provider
            continue
          }
          const patched: Record<string, unknown> = { ...entry }
          const instructions = patched['instructions']
          if (
            typeof instructions !== 'string' ||
            instructions.length > TTS_INSTRUCTIONS_MAX_CHARS
          ) {
            patched['instructions'] = ''
          }
          const language = patched['language']
          if (
            typeof language !== 'string' ||
            !(TTS_LANGUAGES as readonly string[]).includes(language)
          ) {
            patched['language'] = 'auto'
          }
          nextProviders[id] = patched
        }
        next['tts'] = { ...tts, providers: nextProviders }
      }
    }

    next['version'] = 43
    return next
  },
}

/**
 * v43 → v44：`notifications` 补智慧提醒延迟投递分钟数（docs/07 §4）。
 *
 * 口径同 v41 → v42：以默认值为底、已有对象在上。补出来的 `smartDelayMinutes: 0` =
 * 期结束立即结算，升级本身不改变任何用户已写的设置与 v43 的投递时机。
 */
const migrateV43ToV44: Migration = {
  from: 43,
  to: 44,
  describe: 'v43 → v44：notifications 补智慧提醒延迟投递分钟数（0 = 立即）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const notifications = asRecord(next['notifications'])
    next['notifications'] = {
      ...DEFAULT_NOTIFICATIONS,
      ...(notifications ?? {}),
    }
    next['version'] = 44
    return next
  },
}

/**
 * v44 → v45：移除已下线的 Code Mode（占位实现删除，docs/05）。
 *
 * 两件事，各自幂等：
 * ① 删 `modes.code`（占位配置组，Schema 已无此键）—— 与 v24 → v25 删
 *    `projects.current` 同一口径：**删键**而不是留着等 Zod strip；
 * ② `modes.current === 'code'` 归一为 `'classroom'`（出厂默认 / 推荐首发模式）。
 *    不写这一步的话，老配置会在 `SettingsSchema.parse` 失败后走字段级回退，
 *    结果一样但会多一条 sanitizeIssue，且「静默换模式」无从归因。
 * `modes` 分组缺失时不凭空造对象（交默认配置兜底）。
 */
const migrateV44ToV45: Migration = {
  from: 44,
  to: 45,
  describe: 'v44 → v45：移除 Code Mode（删 modes.code，modes.current=code 归一 classroom）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const modes = asRecord(raw['modes'])
    if (modes !== undefined) {
      const { code: _code, ...rest } = modes
      const normalized: Record<string, unknown> = { ...rest }
      if (normalized['current'] === 'code') normalized['current'] = 'classroom'
      next['modes'] = normalized
    }
    next['version'] = 45
    return next
  },
}

/**
 * v45 → v46：新增 `agent.subagents`（子代理定义 / 权限档 / 独立模型，docs/06 §19.6）。
 *
 * 只做一件事：`agent.subagents` 不是数组时写入出厂预设（Searcher / Coder）。
 * - 已有合法数组时**原样保留**（幂等：重复执行结果一致）；
 * - `agent` 分组缺失时不凭空造对象（与 v17 → v18、v33 → v34 同一口径，交默认配置兜底）。
 */
const migrateV45ToV46: Migration = {
  from: 45,
  to: 46,
  describe: 'v45 → v46：新增 agent.subagents（子代理定义 / 权限档 / 独立模型）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const agent = asRecord(raw['agent'])
    if (agent !== undefined && !Array.isArray(agent['subagents'])) {
      next['agent'] = {
        ...agent,
        subagents: DEFAULT_AGENT_SUBAGENTS.map((item) => ({ ...item, model: { ...item.model } })),
      }
    }
    next['version'] = 46
    return next
  },
}

/**
 * v46 → v47：Center 官方模型默认开启（选择入口并入各模型管理页，docs/08 §8）。
 *
 * 设置页不再提供「官方模型」总开关，存量配置若保持 `enabled: false` 将永远没有入口启用。
 * 因此这里只做一件事：把四类选择的 `enabled` 置 `true`，**已选模型原样保留**；
 * `center` 分组缺失时不凭空造对象（交默认配置兜底）。幂等。
 */
const migrateV46ToV47: Migration = {
  from: 46,
  to: 47,
  describe: 'v46 → v47：Center 官方模型默认开启（选择入口并入模型管理）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const center = asRecord(raw['center'])
    if (center !== undefined) {
      const official = asRecord(center['officialModels'])
      const selection = (key: 'llm' | 'imagegen' | 'tts' | 'stt'): Record<string, unknown> => {
        const existing = asRecord(official?.[key])
        return {
          enabled: true,
          model: typeof existing?.['model'] === 'string' ? existing['model'] : '',
        }
      }
      next['center'] = {
        ...center,
        officialModels: {
          llm: selection('llm'),
          imagegen: selection('imagegen'),
          tts: selection('tts'),
          stt: selection('stt'),
        },
      }
    }
    next['version'] = 47
    return next
  },
}

/**
 * v47 → v48：Center 单文件上限对齐（docs/12 §1 / §15.8）。
 *
 * 旧出厂默认 center.maxFileMb = 64 会把「Agent → Center」中转在本地先卡死，
 * 即使服务器已允许普通用户 500 MB / 管理员 1 GB。这里只把**恰好等于旧默认 64**
 * 的值提升到 1024；显式设置过其它值的配置原样保留（本机闸门仍可低于服务器额度）。
 * center 分组缺失时不凭空造对象（交默认配置兜底）。幂等。
 */
const migrateV47ToV48: Migration = {
  from: 47,
  to: 48,
  describe: 'v47 → v48：Center 单文件上限默认 64 → 1024（对齐中转 500 MB / 1 GB）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const center = asRecord(raw['center'])
    if (center !== undefined && center['maxFileMb'] === 64) {
      next['center'] = { ...center, maxFileMb: 1024 }
    }
    next['version'] = 48
    return next
  },
}

/**
 * v48 → v49：Computer Use 驱动后端（docs/06 §28.1、docs/08 §1/§2）。
 *
 * 为已有 computerUse 对象补 `backend`：合法值 `powershell` / `cua` 原样保留，缺失 / 非法
 * 归一为 `powershell`；整组缺失时不凭空造对象（交 Schema 默认兜底）；幂等、不覆盖其它字段。
 */
const migrateV48ToV49: Migration = {
  from: 48,
  to: 49,
  describe: 'v48 → v49：Computer Use 新增驱动后端 backend（默认 powershell）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const computerUse = asRecord(raw['computerUse'])
    if (computerUse !== undefined) {
      const backend = computerUse['backend']
      next['computerUse'] = {
        ...computerUse,
        backend: backend === 'powershell' || backend === 'cua' ? backend : 'powershell',
      }
    }
    next['version'] = 49
    return next
  },
}

/**
 * v49 → v50：官方 Center 改为 HTTPS 子路径部署（docs/12 §7）。
 *
 * 只迁移精确匹配旧官方入口的配置；自托管 / 自定义地址保持原样。令牌与 clientId
 * 都绑定同一套 Center 数据，不需要因 Origin 变化而清空或重新配对。
 */
const migrateV49ToV50: Migration = {
  from: 49,
  to: 50,
  describe: 'v49 → v50：官方 Center 地址迁到 HTTPS /center 子路径',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const center = asRecord(raw['center'])
    if (center !== undefined && typeof center['serverUrl'] === 'string') {
      const old = center['serverUrl'].trim().replace(/\/+$/, '')
      if (old === 'http://120.24.223.65:8787' || old === 'ws://120.24.223.65:8787') {
        next['center'] = { ...center, serverUrl: CENTER_SERVER_URL }
      }
    }
    next['version'] = 50
    return next
  },
}

const migrateV50ToV51: Migration = {
  from: 50,
  to: 51,
  describe: '新增独立的液态玻璃开关',
  transform(raw) {
    const appearance = asRecord(raw['appearance'])
    return {
      ...raw,
      version: 51,
      appearance: {
        ...DEFAULT_TOOLCHAIN_CONFIG.appearance,
        ...appearance,
        liquidGlass: appearance?.['liquidGlass'] ?? false,
      },
    }
  },
}

/**
 * v51 → v52：Agent 内核加固的一次性配置字段。
 *
 * 只补缺失 / 非法值：模型参数统一走 `normalizeModelParams`，MCP 字段与 trace 已写入的合法
 * 布尔值原样保留；缺失的外层分组不在这里凭空构造，交给 SettingsSchema 的默认值兜底。
 */
const migrateV51ToV52: Migration = {
  from: 51,
  to: 52,
  describe: 'Agent 内核加固：输出上限、MCP 权限字段与 trace 开关',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }

    const llm = asRecord(raw['llm'])
    const providers = asRecord(llm?.['providers'])
    if (llm !== undefined && providers !== undefined) {
      const nextProviders: Record<string, unknown> = { ...providers }
      for (const [providerId, candidate] of Object.entries(providers)) {
        const provider = asRecord(candidate)
        if (provider === undefined) continue
        const modelParams = asRecord(provider['modelParams'])
        const nextModelParams: Record<string, unknown> = {}
        for (const [modelId, value] of Object.entries(modelParams ?? {})) {
          nextModelParams[modelId] = normalizeModelParams(value)
        }
        nextProviders[providerId] = { ...provider, modelParams: nextModelParams }
      }
      next['llm'] = { ...llm, providers: nextProviders }
    }

    const mcp = asRecord(raw['mcp'])
    if (mcp !== undefined && Array.isArray(mcp['servers'])) {
      next['mcp'] = {
        ...mcp,
        servers: mcp['servers'].map((candidate) => {
          const server = asRecord(candidate)
          if (server === undefined) return candidate
          return {
            ...server,
            autoApprove: typeof server['autoApprove'] === 'boolean' ? server['autoApprove'] : false,
            readonly: typeof server['readonly'] === 'boolean' ? server['readonly'] : false,
          }
        }),
      }
    }

    const advanced = asRecord(raw['advanced'])
    if (advanced !== undefined) {
      const trace = asRecord(advanced['trace'])
      next['advanced'] = {
        ...advanced,
        trace: {
          ...(trace ?? {}),
          enabled: typeof trace?.['enabled'] === 'boolean' ? trace['enabled'] : false,
        },
      }
    }

    next['version'] = 52
    return next
  },
}

/**
 * v52 → v53：为两条独立的终端链路补缺省 Shell。
 *
 * 只补已经存在的分组，已有合法值原样保留；缺失或非法值回落 PowerShell，保证升级后行为不变。
 */
const migrateV52ToV53: Migration = {
  from: 52,
  to: 53,
  describe: '终端 Shell：AI 命令与手动终端分别选择 PowerShell / CMD',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const readShell = (value: unknown): 'powershell' | 'cmd' =>
      value === 'cmd' ? 'cmd' : 'powershell'

    const general = asRecord(raw['general'])
    if (general !== undefined) {
      const terminal = asRecord(general['terminal'])
      next['general'] = {
        ...general,
        terminal: {
          ...(terminal ?? {}),
          shell: readShell(terminal?.['shell']),
        },
      }
    }

    const agent = asRecord(raw['agent'])
    const tools = asRecord(agent?.['tools'])
    const terminal = asRecord(tools?.['terminal'])
    if (agent !== undefined && tools !== undefined && terminal !== undefined) {
      next['agent'] = {
        ...agent,
        tools: {
          ...tools,
          terminal: {
            ...terminal,
            shell: readShell(terminal['shell']),
          },
        },
      }
    }

    next['version'] = 53
    return next
  },
}

/**
 * v53 → v54：右栏「任务」标签页展示偏好。
 *
 * 只补已有 `general.chat`；九个布尔键缺失或非法时回落 true，已有合法值原样保留。
 * 缺失的外层分组留给 Schema 默认值兜底，不凭空造半截对象。
 */
const migrateV53ToV54: Migration = {
  from: 53,
  to: 54,
  describe: '任务标签页：补齐工具类型与归档展示偏好（默认全开）',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const general = asRecord(raw['general'])
    const chat = asRecord(general?.['chat'])
    if (general !== undefined && chat !== undefined) {
      const current = asRecord(chat['taskSidebar']) ?? {}
      const keys = [
        'terminal',
        'subagent',
        'browser',
        'mcp',
        'computer',
        'office',
        'file',
        'other',
        'archived',
      ] as const
      const taskSidebar: Record<string, boolean> = {}
      for (const key of keys) {
        taskSidebar[key] = typeof current[key] === 'boolean' ? current[key] : true
      }
      next['general'] = {
        ...general,
        chat: { ...chat, taskSidebar },
      }
    }
    next['version'] = 54
    return next
  },
}

/**
 * v54 → v55：轻声提醒的停留时长与粒子光尘偏好（挂在 notifications 扁平叶子下）。
 * 已有合法值保留，缺失 / 非法值补默认；缺失 notifications 组交给 Schema 默认兜底。
 */
const migrateV54ToV55: Migration = {
  from: 54,
  to: 55,
  describe: 'notifications 补轻声提醒停留时长（120s）与粒子光尘开关',
  transform(raw) {
    const next: Record<string, unknown> = { ...raw }
    const notifications = asRecord(raw['notifications'])
    if (notifications !== undefined) {
      const duration = notifications['quietHintDurationMs']
      const particles = notifications['quietHintParticles']
      next['notifications'] = {
        ...notifications,
        quietHintDurationMs:
          typeof duration === 'number' &&
          Number.isInteger(duration) &&
          duration >= 15_000 &&
          duration <= 600_000
            ? duration
            : DEFAULT_NOTIFICATIONS.quietHintDurationMs,
        quietHintParticles:
          typeof particles === 'boolean' ? particles : DEFAULT_NOTIFICATIONS.quietHintParticles,
      }
    }
    next['version'] = 55
    return next
  },
}

export const MIGRATIONS: Migration[] = [
  migrateV0ToV1,
  migrateV1ToV2,
  migrateV2ToV3,
  migrateV3ToV4,
  migrateV4ToV5,
  migrateV5ToV6,
  migrateV6ToV7,
  migrateV7ToV8,
  migrateV8ToV9,
  migrateV9ToV10,
  migrateV10ToV11,
  migrateV11ToV12,
  migrateV12ToV13,
  migrateV13ToV14,
  migrateV14ToV15,
  migrateV15ToV16,
  migrateV16ToV17,
  migrateV17ToV18,
  migrateV18ToV19,
  migrateV19ToV20,
  migrateV20ToV21,
  migrateV21ToV22,
  migrateV22ToV23,
  migrateV23ToV24,
  migrateV24ToV25,
  migrateV25ToV26,
  migrateV26ToV27,
  migrateV27ToV28,
  migrateV28ToV29,
  migrateV29ToV30,
  migrateV30ToV31,
  migrateV31ToV32,
  migrateV32ToV33,
  migrateV33ToV34,
  migrateV34ToV35,
  migrateV35ToV36,
  migrateV36ToV37,
  migrateV37ToV38,
  migrateV38ToV39,
  migrateV39ToV40,
  migrateV40ToV41,
  migrateV41ToV42,
  migrateV42ToV43,
  migrateV43ToV44,
  migrateV44ToV45,
  migrateV45ToV46,
  migrateV46ToV47,
  migrateV47ToV48,
  migrateV48ToV49,
  migrateV49ToV50,
  migrateV50ToV51,
  migrateV51ToV52,
  migrateV52ToV53,
  migrateV53ToV54,
  migrateV54ToV55,
]

export interface MigrationOutcome {
  data: Record<string, unknown>
  /** 从哪个版本开始迁移 */
  fromVersion: number
  applied: string[]
  warnings: string[]
}

export function readVersion(raw: Record<string, unknown>): number {
  const version = raw['version']
  if (typeof version === 'number' && Number.isInteger(version) && version >= 0) return version
  return 0
}

export function migrate(
  raw: Record<string, unknown>,
  logger?: Logger,
  targetVersion: number = CONFIG_VERSION,
): MigrationOutcome {
  const warnings: string[] = []
  const applied: string[] = []
  const fromVersion = readVersion(raw)

  if (fromVersion > targetVersion) {
    warnings.push(
      `配置版本 ${fromVersion} 高于当前程序支持的 ${targetVersion}，已按当前版本读取（可能丢失新字段）`,
    )
    logger?.warn('配置版本高于程序支持版本', { fromVersion, targetVersion })
    return { data: raw, fromVersion, applied, warnings }
  }

  let data = raw
  let version = fromVersion
  let guard = 0

  while (version < targetVersion) {
    const step = MIGRATIONS.find((m) => m.from === version)
    if (!step) {
      warnings.push(`缺少 v${version} → v${targetVersion} 的迁移规则，已按默认值重建缺失字段`)
      logger?.warn('缺少迁移规则', { version, targetVersion })
      break
    }
    try {
      data = step.transform(data)
      applied.push(`v${step.from} → v${step.to}：${step.describe}`)
      logger?.info('已执行配置迁移', { describe: step.describe })
    } catch (error) {
      warnings.push(`迁移 v${step.from} → v${step.to} 失败：${String(error)}`)
      logger?.error('配置迁移失败', { error: String(error) })
      break
    }
    version = step.to
    if (++guard > MIGRATIONS.length + 1) break
  }

  data['version'] = targetVersion
  return { data, fromVersion, applied, warnings }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
