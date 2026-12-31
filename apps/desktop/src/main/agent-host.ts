/**
 * AgentHost 装配层（docs/02 §3.1、docs/06 §5）。
 *
 * 本文件只做"接线"：把 `SettingsStore` 的凭据、当前模式提示词、系统感知、
 * Skill 注册表与 MCP Hub 组装成内核需要的依赖，再交给 `KernelAgentHost`。
 * 真实逻辑全部在 `packages/agent-core`（纯 Node、可单测）。
 */
import {
  describeError,
  isLlmError,
  matchAllowPatterns,
  modelOutputProfile,
  type AgentProviderFactory,
  type ChatEvent,
  type ConfirmDecision,
  type LoopProvider,
  type ModelProfileTarget,
  type ProviderConfig,
  type ProviderModelTarget,
  type RequestBudget,
  type SessionModelOverride,
} from '@aurora/agent-core'
import { createLlmProvider } from './llm-provider.js'
import { resolveOfficialModelEntry } from './center/official-selection.js'
import type {
  AgentEvent,
  AgentHost,
  CenterOfficialCapability,
  CenterOfficialServiceCatalog,
  LlmSettings,
  LlmProviderConfig,
  TokenUsage,
} from '@aurora/shared'
import type { Logger, PermissionMode } from '@aurora/shared'
// 三档权限的判定是纯函数、主进程与渲染层共用同一份（docs/06 §11.2）
import {
  CENTER_OFFICIAL_PROVIDER_IDS,
  isWithinRoot,
  isCenterOfficialProviderId,
  permissionTargetOf,
  resolveModelParams,
  resolveSessionModel,
} from '@aurora/shared'
import type {
  ModeManagerLike,
  PerceptionLike,
  SendMessageRequest,
  SettingsStoreLike,
} from './contracts.js'
import type { ConfirmResolution } from './proactive.js'

export interface AgentHostOptions {
  settings: SettingsStoreLike
  modes: ModeManagerLike
  perception: PerceptionLike
  logger: Logger
  /** 已装配好的内核 AgentHost（由 index.ts 构造） */
  kernel: AgentHost
  /**
   * 敏感工具确认（docs/06 §5）。运行时由主进程注入内核的 `runAgentLoop.confirmTool`；
   * 未提供时保持 P3 行为（仅按 `sensitivity` 留痕、不阻断执行）。
   */
  confirmTool?: ConfirmToolDecision
}

/**
 * 敏感工具执行前的用户确认回调（docs/06 §5）。
 * 形状与 `@aurora/agent-core` 的 `AgentLoopOptions.confirmTool` 一致：
 * 由内核在工具 `sensitivity === 'confirm'` 时调用，`false` 表示用户拒绝执行，
 * `'always'` 表示"本次放行 + 本会话内同名工具不再询问"（docs/06 §11.2）。
 */
export type ConfirmToolDecision = (info: {
  name: string
  input: unknown
  sessionId: string
  sensitivity: 'confirm'
}) => Promise<ConfirmDecision>

/** 确认载体（结构上由 `proactive.ts` 的 `ProactiveScheduler` 满足） */
export interface SensitiveToolConfirmerLike {
  requestSensitiveToolConfirm(input: {
    sessionId: string
    toolName: string
    input: unknown
  }): Promise<ConfirmResolution>
}

/**
 * 包装内核 AgentHost：替换掉 P1 的占位回复，并在事件流出口补上
 * LLM 错误码的中文可操作提示（IPC 契约与渲染层无需改动）。
 */
export class DesktopAgentHost implements AgentHost {
  private readonly options: AgentHostOptions
  private readonly detach: () => void
  private readonly listeners = new Set<(event: AgentEvent) => void>()

  constructor(options: AgentHostOptions) {
    this.options = options
    this.detach = options.kernel.onEvent((event) => this.dispatch(event))
  }

  isReady(): boolean {
    return this.options.kernel.isReady()
  }

  /**
   * 与 `AgentHost` 契约同形（见 `contracts.ts`）：`extraContext` 是附件提取的文本，
   * `images` 是本轮**图片附件的路径**（多模态输入，docs/06 §3.1）——
   * 后者由 `ipc.ts` 按扩展名挑出、并按 `vision` 判定是否下发，主进程只是透传给内核。
   *
   * `queued`（docs/06 §5.3）原样透传：会话正在跑时这条已进队列而不是立即执行，
   * 渲染层要在气泡上挂「排队中」。
   */
  send(
    request: SendMessageRequest & {
      extraContext?: string
      images?: readonly string[]
      requestId?: string
    },
  ): Promise<{ requestId: string; queued?: boolean }> {
    return this.options.kernel.send(request)
  }

  abort(requestId: string): boolean {
    return this.options.kernel.abort(requestId)
  }

  /** 该会话是否正在跑请求（`/compact` 的 E_BUSY 判定；透传内核） */
  isBusy(sessionId: string): boolean {
    return this.options.kernel.isBusy(sessionId)
  }

  /** 手动压缩会话上下文（`/compact`，docs/06 §4；透传内核，结局由 CompactOutcome 表达） */
  compact(sessionId: string) {
    return this.options.kernel.compact(sessionId)
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 敏感工具确认钩子：由 `index.ts` 在装配内核时交给 `KernelAgentHost`，
   * 再由内核透传给 `runAgentLoop`（docs/06 §5）。未配置时为 `undefined`。
   */
  get confirmTool(): ConfirmToolDecision | undefined {
    return this.options.confirmTool
  }

  /** 供设置页 / 诊断使用：当前系统提示词预览。 */
  async buildSystemPromptPreview(): Promise<string> {
    return [this.options.modes.systemPrompt(), await this.options.perception.contextSummary()]
      .filter((part) => part !== '')
      .join('\n\n')
  }

  dispose(): void {
    this.detach()
    this.listeners.clear()
  }

  private dispatch(event: AgentEvent): void {
    const outgoing =
      event.type === 'error'
        ? { ...event, message: explainError(event.code, event.message) }
        : event
    for (const listener of this.listeners) {
      try {
        listener(outgoing)
      } catch (error) {
        this.options.logger.warn('Agent 事件监听器抛错', { error: String(error) })
      }
    }
  }
}

/**
 * provider 工厂的可选依赖（v-next 会话级模型，docs/06 §3）。
 */
export interface ProviderFactoryOptions {
  /**
   * 会话级模型覆盖：同步读会话 meta（`SessionStore.modelOverrideOf`），
   * 未覆盖 / 缓存未装载返回 `undefined`。缺省 = 无会话级能力（行为与从前逐字一致，
   * 老装配器与单测不受影响）。
   */
  sessionModelOf?: (sessionId: string) => SessionModelOverride | undefined
  /**
   * 每轮 LLM 流收尾时回报真实 `usage`（docs/14 §4.1 的本机用量账本）。
   *
   * 为什么在 provider 层而不是 `AgentHost` 事件层收：子代理 / 摘要等内部轮次不会把
   * `usage` 事件转发给宿主，只订宿主事件会漏计；这里包住 `LoopProvider.chat`，
   * 任何经本工厂构造的请求都恰好回报一次（provider 没回传 usage 时不回报）。
   */
  onUsage?: (usage: TokenUsage, meta: { sessionId?: string }) => void
  /**
   * 模型请求预算（阶段 02 T02.4）：评测 / 受控运行注入**同一个实例**，主对话、
   * 摘要与子代理经本工厂构造的 provider 共享它，每次 HTTP 尝试前集中预留。
   * 正常应用不注入。
   */
  requestBudget?: RequestBudget
  modelProfileTarget?: () => ModelProfileTarget | undefined
  /**
   * 该会话是否使用**严格专用模型**：显式配置但不可用时返回 undefined，
   * 不允许回落到全局档。文件自感知用它保证文件正文不会发给未选择的模型。
   */
  strictSessionModelOf?: (sessionId: string) => boolean
  /** Center 官方模型运行态：目录只存在于内存，API Key 仍取 center.token。 */
  centerOfficial?: {
    token: () => string
    service: (capability: CenterOfficialCapability) => CenterOfficialServiceCatalog | undefined
    selection: (
      capability: CenterOfficialCapability,
    ) => { enabled: boolean; model: string } | undefined
    /** 目录是否已就绪（含本机缓存）；false = 尚未加载，不能当成「官方不可用」。 */
    loaded?: () => boolean
    /** 目录缺失时后台补拉（自愈），由装配层节流。 */
    refresh?: () => void
    onFallback?: (input: {
      requestedProviderId: string
      fallbackProviderId: string
      sessionId?: string
    }) => void
  }
}

/**
 * 用当前设置即时构造 provider（每次请求都重新读取 + 解密）。
 * 这样在设置页改完 API Key / 模型后**无需重启**即可生效。
 *
 * `resolveFetch` 同理按调用即时取值：系统代理改完，下一次请求就走新代理
 * （docs/08 §6；在此之前 `advanced.proxy` 是个没有消费方的死字段）。
 *
 * `create({ allowFallback: true })` 额外提供**启动自愈**：默认条目不可用时临时回退到
 * 另一个可用条目（只影响本次请求构造，不写配置）。见下方 `fallback`。
 *
 * `create({ sessionId })`（v-next，docs/06 §3）叠加**会话级模型覆盖**：
 * 该会话在 `meta.llm` 里写了 `(providerId, model)` 且它仍然可用时，用这一对构造；
 * 覆盖指向的 provider 已被删除 / model 为空 / Key 取不到 → **静默回落全局档**
 * （只记 `debug`：会话级绑定是可选的，逐次执行刷 warn 只会淹掉真问题）。
 */
export function createProviderFactory(
  settings: SettingsStoreLike,
  logger: Logger,
  resolveFetch?: () => typeof fetch | undefined,
  options?: ProviderFactoryOptions,
) {
  /**
   * 用某个已配置条目构造 provider。
   * 返回 `undefined` 的原因都会记日志（缺 baseUrl / model / 可用 Key），
   * 因此自愈回退时跳过哪些条目是可查的；`quiet` 用于探测回退候选（那些条目本就不是
   * 当前默认，缺 Key 属于正常状态，不该刷 warn）。
   */
  const build = (
    providerId: string,
    config: LlmProviderConfig,
    quiet = false,
    sessionId?: string,
  ): ProviderConfig | undefined => {
    const officialCapability = officialCapabilityOf(providerId)
    let effectiveConfig = config
    if (officialCapability !== undefined) {
      if (options?.centerOfficial?.selection(officialCapability)?.enabled !== true) {
        if (!quiet) logger.warn('Center 官方能力已关闭', { providerId })
        return undefined
      }
      const service = options?.centerOfficial?.service(officialCapability)
      const token = options?.centerOfficial?.token() ?? ''
      if (service === undefined || token === '') {
        if (service === undefined) options?.centerOfficial?.refresh?.()
        if (!quiet) {
          if (service === undefined && options?.centerOfficial?.loaded?.() === false) {
            logger.debug('Center 官方模型目录尚未就绪', { providerId })
          } else {
            logger.warn('Center 官方模型当前不可用', { providerId })
          }
        }
        return undefined
      }
      if (!service.models.some((model) => model.id === config.model)) {
        if (!quiet) logger.warn('Center 官方模型已不再开放当前模型', { providerId })
        return undefined
      }
      const model = service.models.find((entry) => entry.id === config.model)
      effectiveConfig = {
        ...config,
        modelParams: {
          ...config.modelParams,
          [config.model]: {
            reasoningEffort: model?.reasoningEffort ?? 'auto',
            contextWindow: model?.contextWindow ?? 0,
            vision: model?.vision === true,
            maxOutputTokens: 0,
          },
        },
      }
    }
    if (effectiveConfig.baseUrl.trim() === '' || effectiveConfig.model.trim() === '') {
      if (!quiet) logger.warn('模型配置缺少 baseUrl 或 model', { providerId })
      return undefined
    }

    const apiKey =
      officialCapability === undefined
        ? settings.getSecret(`llm.providers.${providerId}.apiKey`)
        : (options?.centerOfficial?.token() ?? '')
    if (apiKey === '') {
      if (!quiet) logger.warn('模型配置缺少 API Key（可能加密不可用或尚未填写）', { providerId })
      return undefined
    }

    // 模型能力与思考等级按**当前生效模型**解析（v23：`llm.providers.<id>.modelParams[model]`，
    // 唯一取值口径 `resolveModelParams`；缺省按 `provider.model` 取，未命中按字段回落默认）。
    const params = resolveModelParams(effectiveConfig)
    const outputProfile = modelOutputProfile(
      {
        protocol: effectiveConfig.type ?? 'openai-compat',
        providerId,
        model: effectiveConfig.model,
      },
      params.maxOutputTokens,
      options?.modelProfileTarget?.(),
    )

    // 「思考等级」按用户设置透传给内核；`auto` 约定为「不下发 reasoning_effort」，
    // 在内核边界之前就映射成 undefined —— 其它层不许再判断 `'auto'`。
    const reasoningEffort = params.reasoningEffort === 'auto' ? undefined : params.reasoningEffort
    const provider = createLlmProvider(config.type, {
      id: providerId,
      baseUrl: effectiveConfig.baseUrl,
      apiKey,
      defaultModel: effectiveConfig.model,
      ...(fetchImplOf(resolveFetch) === undefined ? {} : { fetchImpl: fetchImplOf(resolveFetch) }),
      ...(options?.requestBudget === undefined ? {} : { requestBudget: options.requestBudget }),
      onRetry: (info) =>
        logger.warn(info.reason === undefined ? 'LLM 请求重试' : 'LLM 请求降级重试', {
          providerId,
          attempt: info.attempt,
          code: info.code,
          delayMs: info.delayMs,
          ...(info.reason === undefined ? {} : { reason: info.reason }),
        }),
    })
    const onUsage = options?.onUsage
    return {
      provider:
        onUsage === undefined
          ? provider
          : observeProviderUsage(provider, (usage) => {
              onUsage(usage, sessionId === undefined ? {} : { sessionId })
            }),
      model: effectiveConfig.model,
      // 能力开关（docs/06 §3.1）：内核据它决定要不要把历史里的图片读出来重放。
      // 默认档是**关**（模型级表未命中时 `resolveModelParams` 回落 `false`），与 Schema 一致。
      vision: params.vision === true,
      contextWindow: params.contextWindow,
      maxOutputTokens: outputProfile?.maxOutputTokens ?? params.maxOutputTokens,
      ...(outputProfile ? { modelProfileVersion: outputProfile.version } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
  }

  /** 官方选中模型被目录下线时只 warn 一次（避免每次请求刷日志）。 */
  const warnedStaleOfficial = new Set<string>()

  /**
   * 全局默认指向 `center-llm` 时的构造路径（docs/08 §8，2026-10-24）。
   *
   * `llm.active` 是唯一事实来源：只有它指向官方才走这里；本机 active 永不因官方
   * 开关开启而改道。选模解析链与非语言能力同源（选中 → defaultModel → 首个），
   * 但由工厂在每次请求时现算，不写回配置。
   */
  const buildGlobalOfficial = (
    llm: LlmSettings,
    sessionId?: string,
  ): ProviderConfig | undefined => {
    const officialProviderId = CENTER_OFFICIAL_PROVIDER_IDS.llm
    const selection = options?.centerOfficial?.selection('llm')
    if (selection?.enabled !== true) return undefined
    const service = options?.centerOfficial?.service('llm')
    const token = options?.centerOfficial?.token() ?? ''
    if (service === undefined || token === '') {
      if (service === undefined) options?.centerOfficial?.refresh?.()
      if (!(service === undefined && options?.centerOfficial?.loaded?.() === false)) {
        logger.warn('Center 官方语言模型当前不可用', { providerId: officialProviderId })
      }
      return undefined
    }
    const resolved = resolveOfficialModelEntry(service, selection.model)
    if (resolved === undefined) return undefined
    if (resolved.fellBack) {
      const key = `llm:${selection.model}`
      if (!warnedStaleOfficial.has(key)) {
        warnedStaleOfficial.add(key)
        logger.warn('Center 官方目录已不再开放所选模型，回落目录默认模型', {
          capability: 'llm',
          selection: selection.model,
          fallback: resolved.entry.id,
        })
      }
    }
    const config = llm.providers[officialProviderId]
    if (config === undefined) return undefined
    return build(officialProviderId, { ...config, model: resolved.entry.id }, false, sessionId)
  }

  /**
   * 官方回落提示的唯一出口：目录尚未加载时**不提示** —— 那不是故障，只是首个请求
   * 赶在目录到达之前（启动自动化 / 刚登录），静默用本机档，下次请求会自然切回官方。
   */
  const notifyOfficialFallback = (
    requestedProviderId: string,
    fallbackProviderId: string,
    sessionId?: string,
  ): void => {
    // 只有「请求的是官方、实际用了本机」才算官方回落；本机条目之间的自愈不该借这条通道报官方故障。
    if (!isCenterOfficialProviderId(requestedProviderId)) return
    if (options?.centerOfficial?.loaded?.() === false) return
    options?.centerOfficial?.onFallback?.({
      requestedProviderId,
      fallbackProviderId,
      ...(sessionId === undefined ? {} : { sessionId }),
    })
  }

  /**
   * 启动自愈（docs/06 §12）：默认条目不可用时，临时借一个**确实可用**的条目把本轮请求建起来。
   *
   * 这件事只影响本次请求构造：**不写配置**（`llm.active` 改不改由用户或设置页决定），
   * 否则一次模型调用就会悄悄改掉用户的选择。
   *
   * 触发场景有二：AI 把 `llm.active` 写空 / 写成一个不存在的 id（见 `set_setting` 的黑名单与
   * `SettingsStore.sanitize` 的重置），或用户在配置文件里手改错了字段。
   */
  const fallback = (
    llm: LlmSettings,
    requestedProviderId: string,
    sessionId?: string,
  ): ProviderConfig | undefined => {
    for (const [id, candidate] of Object.entries(llm.providers)) {
      if (id === requestedProviderId || isCenterOfficialProviderId(id)) continue
      const built = build(id, { ...candidate, model: firstModelOf(candidate) }, true, sessionId)
      if (built !== undefined) {
        logger.warn('默认模型配置不可用，已回退到可用条目', { active: llm.active, fallback: id })
        notifyOfficialFallback(requestedProviderId, id, sessionId)
        return built
      }
    }
    return undefined
  }

  const pickFallback = (
    llm: LlmSettings,
    requestedProviderId: string,
    sessionId?: string,
  ): ProviderConfig | undefined => {
    for (const [id, candidate] of Object.entries(llm.providers)) {
      if (id === requestedProviderId || isCenterOfficialProviderId(id)) continue
      const built = build(id, { ...candidate, model: firstModelOf(candidate) }, true, sessionId)
      if (built !== undefined) return built
    }
    return undefined
  }

  return {
    create(
      createOptions?: Parameters<AgentProviderFactory['create']>[0] & { strictProvider?: boolean },
    ): ProviderConfig | undefined {
      const llm: LlmSettings = settings.get().llm
      // 子代理的固定模型（v46，docs/06 §19.6）：**优先级最高**的显式目标。
      // 不可用（provider 已删 / model 空 / 未配 Key / 官方模型下线）时**回落**会话 / 全局档，
      // 不把整次派生打挂：配置漂移不该让一次调研直接失败，回落事实由 `task` 工具比对后写进结果。
      const explicit = normalizeModelTarget(createOptions?.model)
      if (explicit !== undefined) {
        const explicitConfig: LlmProviderConfig | undefined = llm.providers[explicit.providerId]
        if (explicitConfig !== undefined) {
          const builtExplicit = build(
            explicit.providerId,
            { ...explicitConfig, model: explicit.model },
            false,
            createOptions?.sessionId,
          )
          if (builtExplicit !== undefined) return builtExplicit
        }
        logger.debug('子代理指定模型不可用，回落会话 / 全局档', {
          ...(createOptions?.sessionId === undefined ? {} : { sessionId: createOptions.sessionId }),
          providerId: explicit.providerId,
          model: explicit.model,
          providerExists: explicitConfig !== undefined,
        })
      }
      // 会话级覆盖（docs/06 §3）：判据收在 shared 的 `resolveSessionModel`（唯一口径，
      // 渲染层与 Center 网页端同用一份）—— 这里只负责「拿它算出来的 (pid, model) 去构造」，
      // 构造不出来（Key 没配 / baseUrl 空）再回落全局档，绝不把会话拖成 E_NO_MODEL。
      const override =
        createOptions?.sessionId === undefined
          ? undefined
          : options?.sessionModelOf?.(createOptions.sessionId)
      const effective = resolveSessionModel(llm, override)
      let centerOverrideUnavailable = false
      if (effective.overridden) {
        const overrideConfig: LlmProviderConfig | undefined = llm.providers[effective.providerId]
        if (overrideConfig !== undefined) {
          const builtOverride = build(
            effective.providerId,
            {
              ...overrideConfig,
              model: effective.model,
            },
            false,
            createOptions?.sessionId,
          )
          if (builtOverride !== undefined) return builtOverride
          centerOverrideUnavailable =
            centerOverrideUnavailable || isCenterOfficialProviderId(effective.providerId)
          if (options?.strictSessionModelOf?.(createOptions?.sessionId ?? '') === true) {
            logger.warn('专用模型配置不可用，已暂停请求（不回落全局模型）', {
              sessionId: createOptions?.sessionId,
              providerId: effective.providerId,
              model: effective.model,
            })
            return undefined
          }
          logger.debug('会话级模型覆盖不可用，已回落全局档', {
            sessionId: createOptions?.sessionId,
            providerId: effective.providerId,
            model: effective.model,
          })
        }
      }
      if (
        createOptions?.sessionId !== undefined &&
        options?.strictSessionModelOf?.(createOptions.sessionId) === true
      ) {
        logger.warn('专用模型配置不可用，已暂停请求（不回落全局模型）', {
          sessionId: createOptions.sessionId,
          providerId: effective.providerId,
          model: effective.model,
        })
        return undefined
      }
      if (centerOverrideUnavailable) {
        // 回落目标由 `fallback` 按真实构造结果回传，不再用 `llm.active` 猜（它可能本身就是官方 id）。
        return fallback(llm, effective.providerId, createOptions?.sessionId)
      }

      const officialProviderId = CENTER_OFFICIAL_PROVIDER_IDS.llm
      // 全局默认严格按 llm.active 解析：指向官方才走官方，指向本机就绝不因官方开关而改道。
      if (llm.active === officialProviderId) {
        const builtOfficial = buildGlobalOfficial(llm, createOptions?.sessionId)
        if (builtOfficial !== undefined) {
          if (createOptions?.strictProvider) return builtOfficial
          const localFallback = pickFallback(llm, officialProviderId, createOptions?.sessionId)
          return localFallback === undefined
            ? builtOfficial
            : withProviderFallback(builtOfficial, localFallback, () =>
                notifyOfficialFallback(
                  officialProviderId,
                  localFallback.provider.id,
                  createOptions?.sessionId,
                ),
              )
        }
        return allowFallbackOf(createOptions)
          ? fallback(llm, officialProviderId, createOptions?.sessionId)
          : undefined
      }
      const providerId = llm.active
      if (providerId === '') {
        logger.debug('尚未选择默认模型配置')
        return allowFallbackOf(createOptions)
          ? fallback(llm, officialProviderId, createOptions?.sessionId)
          : undefined
      }
      const config: LlmProviderConfig | undefined = llm.providers[providerId]
      if (config === undefined) {
        logger.warn('默认模型配置不存在', { providerId })
        return allowFallbackOf(createOptions)
          ? fallback(llm, providerId, createOptions?.sessionId)
          : undefined
      }
      const built = build(providerId, config, false, createOptions?.sessionId)
      if (built !== undefined) return built
      if (allowFallbackOf(createOptions)) {
        return fallback(llm, providerId, createOptions?.sessionId)
      }
      return built
    },
  } satisfies AgentProviderFactory
}

function firstModelOf(provider: LlmProviderConfig): string {
  for (const candidate of provider.modelList) {
    const model = candidate.trim()
    if (model !== '') return model
  }
  return provider.model.trim()
}

/**
 * 子代理固定模型（v46）的归一：providerId 与 model 都非空才算"给了显式目标"，
 * 任一为空（含 `{providerId:'', model:''}` = 跟随会话模型）返回 undefined。
 */
function normalizeModelTarget(
  target: ProviderModelTarget | undefined,
): ProviderModelTarget | undefined {
  if (target === undefined) return undefined
  const providerId = target.providerId.trim()
  const model = target.model.trim()
  return providerId === '' || model === '' ? undefined : { providerId, model }
}

/** 只有显式要求自愈时才回退：普通调用（如设置页「测试连接」）必须如实报告失败。 */
function allowFallbackOf(options?: { allowFallback?: boolean }): boolean {
  return options?.allowFallback === true
}

function officialCapabilityOf(providerId: string): CenterOfficialCapability | undefined {
  for (const [capability, id] of Object.entries(CENTER_OFFICIAL_PROVIDER_IDS)) {
    if (id === providerId) return capability as CenterOfficialCapability
  }
  return undefined
}

/** Center 网关在连接建立后仍可能中途失败；只有尚未产出任何模型事件时才静默重试本地。 */
function withProviderFallback(
  primary: ProviderConfig,
  fallback: ProviderConfig,
  onFallback: () => void,
): ProviderConfig {
  const provider = {
    id: primary.provider.id,
    async *chat(
      request: Parameters<typeof primary.provider.chat>[0],
      signal?: AbortSignal,
    ): ReturnType<typeof primary.provider.chat> {
      let emitted = false
      let failed: ChatEvent | undefined
      for await (const event of primary.provider.chat(request, signal)) {
        if (event.type === 'error') {
          failed = event
          break
        }
        emitted = true
        yield event
      }
      if (failed === undefined) return
      if (emitted) {
        yield failed
        return
      }
      onFallback()
      yield* fallback.provider.chat(request, signal)
    },
  }
  return { ...primary, provider }
}

/**
 * 包住 `provider.chat`，在流收尾（`done` + usage）时回报一次真实用量。
 *
 * 只是旁路观察：事件原样透传，不改变循环看到的流；provider 没回传 usage 时不回报
 * （不伪造 0，与内核 `usage` 事件同一口径）。
 */
function observeProviderUsage(
  provider: LoopProvider,
  onUsage: (usage: TokenUsage) => void,
): LoopProvider {
  return {
    id: provider.id,
    async *chat(
      request: Parameters<LoopProvider['chat']>[0],
      signal?: AbortSignal,
    ): AsyncGenerator<ChatEvent> {
      for await (const event of provider.chat(request, signal)) {
        if (event.type === 'done' && event.usage !== undefined) onUsage(event.usage)
        yield event
      }
    },
  }
}

/** 取当前出网 fetch；解析失败按「未提供」处理，让内核回落到全局 fetch。 */
function fetchImplOf(resolveFetch?: () => typeof fetch | undefined): typeof fetch | undefined {
  if (resolveFetch === undefined) return undefined
  try {
    return resolveFetch()
  } catch {
    return undefined
  }
}

/**
 * 把主动引导的确认载体适配成内核需要的 `confirmTool` 钩子（docs/06 §5）。
 *
 * - `auto`（完全权限）**每次调用即时判断**并直接放行：不解析项目根、不弹确认卡
 *   （改设置无需重启；内核仍会按 `sensitivity` 写日志留痕）；
 * - `run_command` 命中用户维护的**免确认模式列表**（docs/06 §11.7）时跳过确认卡片、直接放行。
 *   这条路径是**减少打扰**、不是安全加固 —— 它只是少问一次，不增加任何权限，
 *   也没有把"未命中"变成放行。命中时**仍然写 `info` 级审计日志**（含被命中的模式与命令前缀），
 *   否则"为什么这次没弹卡片"将无从追溯；
 * - 模式本身非法（纯通配 / 含花括号 / 语法不合法）时匹配器一律跳过，等价于没有这条模式；
 * - 确认链路自身失败时按"拒绝"处理：确认交互不可用时宁可不执行敏感工具。
 */
export function createConfirmTool(options: {
  proactive: SensitiveToolConfirmerLike
  /**
   * 当前**生效**的权限档位（每次调用即时读，改设置无需重启，与 v13 之前的 `enabled` 同款）。
   * 取值由 `resolvePermissionMode()` 从 `agent.permissionMode` + `advanced.confirmSensitiveTools`
   * 双开关算出来（docs/06 §11.2）。
   *
   * v0.2.3 起按 `info.sessionId` **现解析**（与 `agent.loop` 上限的 getter 套路同款）：
   * 解析链为 **会话级覆盖（`SessionMeta.permissionMode`，docs/12 §6.3）> 全局档**。
   * 允许 async：会话 meta 存在会话文件里，装配层可能要先读盘。未注入会话覆盖时
   * 装配层自行回落全局档，这里只认返回值。
   */
  mode: (sessionId: string) => Promise<PermissionMode> | PermissionMode
  /** `run_command` 的免确认模式列表（每次调用即时读） */
  allowPatterns?: () => readonly string[]
  /**
   * 按会话解析的项目根（绝对路径）；无项目时返回 undefined（允许 async：会话绑定
   * 存在会话文件里，装配层可能要先读盘）。按**会话绑定**的项目根边界判定
   * （docs/06 §5.1；全局 `projects.current` 一级已于 v25 退役）。
   *
   * `confirm` 档的「根内写文件免确认」消费它；`auto` 完全权限档不消费。
   * 会话级项目（docs/06 §5.1）起它按 `info.sessionId` 解析——会话绑定了项目就用那个根，
   * 未绑定 / 绑定已失效回落全局当前项目。
   */
  projectRoot?: (sessionId: string) => Promise<string | undefined>
  logger?: Logger
}): ConfirmToolDecision {
  return async (info) => {
    // 档位按会话现解析（getter 注入；会话级覆盖 > 全局档，docs/06 §11.2 / docs/12 §6.3）
    const mode = await options.mode(info.sessionId)

    // ── 只读档：写 / 执行类工具本来就不注册，这里是双保险 ──
    // 走到这里说明工具表与设置不一致（例如刚好在切换档位的瞬间），宁可不执行。
    if (mode === 'readonly') {
      options.logger?.warn('只读档下收到敏感工具调用，已拒绝', {
        tool: info.name,
        sessionId: info.sessionId,
      })
      return false
    }

    // ── auto（完全权限）：直接放行，不解析项目根、不访问确认载体 ──
    // 这是用户显式选择的权限档。返回 true 让内核按“已授权”透传 allowOutside，
    // 因而项目根外也能执行；不再保留旧版“根内免确认、越界弹卡”的语义。
    if (mode === 'auto') {
      options.logger?.info('auto 档为完全权限，已跳过确认卡片并直接放行', {
        tool: info.name,
        sessionId: info.sessionId,
      })
      return true
    }

    // ── 免确认模式（仅 confirm 档需要）──
    // 命中即跳过卡片，但审计日志照写 —— 见上方函数注释。
    if (info.name === 'run_command') {
      const command = readCommand(info.input)
      if (command !== undefined) {
        const matched = matchAllowPatterns(command, options.allowPatterns?.() ?? [])
        if (matched !== undefined) {
          options.logger?.info(
            '命令命中免确认模式，已跳过确认卡片（边界校验仍生效，不带 allowOutside）',
            {
              tool: info.name,
              pattern: matched,
              command: command.slice(0, 200), // 超长命令只记前 200 字符
            },
          )
          return 'machine'
        }
      }
    }

    // ── confirm 档：旧 auto 语义（根内免确认、越界确认、无项目直接放行）──
    // 这是“变更前确认”档保留的项目边界行为：根内敏感工具直接执行；
    // 根外回到确认卡；未配置项目时没有“根内 / 根外”判据，按直接放行。
    if (mode === 'confirm') {
      const root = await options.projectRoot?.(info.sessionId)
      if (root === undefined || root.trim() === '') {
        options.logger?.info('confirm 档未配置项目，按旧 auto 语义免确认放行', {
          tool: info.name,
        })
        return 'machine'
      }
      const approved = reasonWithinRoot(info, root)
      if (approved !== undefined) {
        options.logger?.info('confirm 档：调用落在项目根内，免确认放行（边界校验仍生效）', {
          tool: info.name,
          root,
          target: approved,
        })
        return 'machine'
      }
    }

    try {
      return await options.proactive.requestSensitiveToolConfirm({
        sessionId: info.sessionId,
        toolName: info.name,
        input: info.input,
      })
    } catch (error) {
      options.logger?.warn('敏感工具确认链路失败，按拒绝处理', {
        tool: info.name,
        error: String(error),
      })
      return false
    }
  }
}

/**
 * `confirm` 档的旧 auto 判定：返回被判定用的目标路径；不在 / 判不出时 undefined。
 *
 * 保守方向永远是“不自动放行”：
 * - 取不到目标路径时只有 `run_command` 例外：缺省 cwd 回落到生效工作目录（通常是项目根）；
 * - 命令串里出现绝对路径时一律按越界处理，交给确认卡。
 */
function reasonWithinRoot(
  info: { name: string; input: unknown },
  root: string,
): string | undefined {
  if (info.name === 'run_command') {
    const command = readCommand(info.input)
    if (command !== undefined && containsAbsolutePath(command)) return undefined
  }
  const target = permissionTargetOf(info.name, info.input)
  if (target === undefined) return info.name === 'run_command' ? root : undefined
  return isWithinRoot(target, root) ? target : undefined
}

/**
 * 命令串里是否出现“看起来是绝对路径”的片段。
 *
 * 只需要宁可多问：命中就回到确认卡；真越界会在执行时被 `command-runner` 的 cwd 校验拦下。
 */
export function containsAbsolutePath(command: string): boolean {
  return (
    /[A-Za-z]:[\\/]/.test(command) || command.includes('\\\\') || /(^|[\s"'=])[/\\]/.test(command)
  )
}

/**
 * 从工具入参里取 `run_command` 的命令串（`createConfirmTool` 的私有实现细节）。
 *
 * **只信任"确实是对象，且 `command` 是一个非空、非纯空白的字符串"这一种形态**；
 * 其余情形 —— 入参不是对象（字符串 / 数字 / 数组 / null）、缺 `command` 字段、
 * `command` 不是字符串（数字 / 对象 / 数组）、空串或纯空白 —— 一律返回 `undefined`。
 *
 * 调用方拿到 `undefined` 时的行为是**走正常确认**，绝不放行：
 * "解析不出命令"不能被当成"命中免确认"，否则模型只要换一种参数写法就能摘掉确认闸门。
 *
 * 返回值**去掉首尾空白**（`trim()`）：真正执行时 `terminal.ts` 用的是 `rawCommand.trim()`，
 * 若这里拿未 trim 的原串去匹配，模型传 `'  git status'`（前导空格）就对 `git status*`
 * 不命中、白弹一张卡片 —— 是 fail-safe（不会误放行），但"加了模式却有时不生效"极难排查，
 * 所以「被匹配的命令」与「被执行的命令」必须是**同一个串**。注意只改**匹配用的副本**：
 * 传给确认卡片的 `info.input` 保持原样，用户看到的仍是他实际要执行的那条命令（含空白）。
 */
function readCommand(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const command = (input as Record<string, unknown>)['command']
  if (typeof command !== 'string') return undefined
  const trimmed = command.trim()
  if (trimmed === '') return undefined
  return trimmed
}

/** LLM 错误 → 可操作的中文提示（IPC 层只做透传，文案集中在这里）。 */
export function explainError(code: string, message: string): string {
  if (isLlmErrorCode(code)) return describeError(code, message)
  return message
}

const LLM_ERROR_CODES = [
  'E_AUTH',
  'E_RATE_LIMIT',
  'E_TIMEOUT',
  'E_NETWORK',
  'E_NOT_FOUND',
  'E_BAD_REQUEST',
  'E_SERVER',
  'E_ABORTED',
  'E_BUDGET',
  'E_UNKNOWN',
] as const

function isLlmErrorCode(code: string): code is (typeof LLM_ERROR_CODES)[number] {
  return (LLM_ERROR_CODES as readonly string[]).includes(code)
}

export { isLlmError }
export type { AgentHost, AgentEvent }
