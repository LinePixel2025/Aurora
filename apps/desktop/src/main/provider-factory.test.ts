/**
 * provider 工厂的会话级模型覆盖（docs/06 §3，本轮）。
 *
 * 覆盖链只有一级（会话覆盖 > 全局 `llm.active`），但**回落**有四条分支必须逐条钉住：
 * 未覆盖 / provider 已删 / model 空 / Key 取不到 —— 任何一条走错都会让用户以为
 * 「这个会话绑了模型」，实际却静默跑了另一个（或干脆报 E_NO_MODEL）。
 */
import { describe, expect, it } from 'vitest'
import { createDefaultSettings, createMemoryLogger } from '@aurora/shared'
import { modelProfileTarget, type ChatRequest, type ProviderConfig } from '@aurora/agent-core'
import type { LlmProviderConfig, Settings, TokenUsage } from '@aurora/shared'
import { createProviderFactory } from './agent-host.js'
import type { SettingsStoreLike } from './contracts.js'

function provider(model: string, models: string[] = []): LlmProviderConfig {
  return {
    type: 'openai-compat',
    baseUrl: 'https://api.example.com/v1',
    apiKeyEnc: 'enc',
    model,
    modelList: models,
    modelParams: {},
  }
}

/** 两个 provider：p-global（全局档）与 p-session（会话覆盖用），各带一个模型。 */
function settingsWith(overrides: Partial<Settings['llm']> = {}): Settings {
  const base = createDefaultSettings()
  return {
    ...base,
    llm: {
      ...base.llm,
      active: 'p-global',
      providers: {
        'p-global': provider('m-global', ['m-global', 'm-other']),
        'p-session': provider('m-session', ['m-session']),
        ...overrides.providers,
      },
      ...overrides,
    },
  }
}

/** 极简 SettingsStoreLike：只有本文件用到的两个方法有实现（其余抛错，避免误用）。 */
function storeOf(settings: Settings, secrets: Record<string, string> = {}): SettingsStoreLike {
  const unsupported = (): never => {
    throw new Error('测试桩未实现该 SettingsStoreLike 方法')
  }
  return {
    get: () => settings,
    getSecret: (path) => secrets[path] ?? 'sk-test',
    mutate: unsupported,
    update: unsupported,
    setSecret: unsupported,
    clearSecret: unsupported,
    isCryptoAvailable: () => true,
    needsOnboarding: () => false,
    exportRedacted: () => settings,
    flush: async () => undefined,
    onChange: () => () => undefined,
  }
}

function build(settings: Settings, sessionModel?: { providerId: string; model: string }) {
  return createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
    sessionModelOf: () => sessionModel,
  })
}

function buildStrict(
  settings: Settings,
  sessionModel: { providerId: string; model: string },
  secrets: Record<string, string> = {},
) {
  return createProviderFactory(storeOf(settings, secrets), createMemoryLogger(), undefined, {
    sessionModelOf: () => sessionModel,
    strictSessionModelOf: () => true,
  })
}

describe('createProviderFactory · 全局档（未传 sessionId）', () => {
  it('用 llm.active 的 provider 与其 model 构造', () => {
    const factory = build(settingsWith())
    const config = factory.create()
    expect(config?.provider.id).toBe('p-global')
    expect(config?.model).toBe('m-global')
  })
})

describe('opt-in model output profile', () => {
  it.each(['openai-compat', 'openai-responses'] as const)(
    'changes only the output limit on the %s wire',
    async (protocol) => {
      const settings = settingsWith()
      const configured = settings.llm.providers['p-global']!
      configured.type = protocol
      const bodies: Array<Record<string, unknown>> = []
      const fetchImpl: typeof fetch = async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response('data: [DONE]\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }
      let profile: string | undefined
      const factory = createProviderFactory(
        storeOf(settings),
        createMemoryLogger(),
        () => fetchImpl,
        {
          modelProfileTarget: () => modelProfileTarget(profile),
        },
      )
      const observe = async (configuration: ProviderConfig | undefined) => {
        if (!configuration) throw new Error('Missing provider')
        const request: ChatRequest = {
          model: configuration.model,
          messages: [
            { role: 'system', content: 'Stable prefix' },
            { role: 'user', content: 'Test prompt' },
          ],
          tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }],
          reasoningEffort: 'low',
          ...(configuration.maxOutputTokens ? { maxTokens: configuration.maxOutputTokens } : {}),
        }
        for await (const _event of configuration.provider.chat(request)) {
          /* Drain the stub. */
        }
      }
      await observe(factory.create())
      profile = `${protocol}|p-global|m-global`
      const candidate = factory.create()
      expect(candidate?.modelProfileVersion).toBe('output-1024-v1')
      await observe(candidate)
      const limitKey = protocol === 'openai-compat' ? 'max_tokens' : 'max_output_tokens'
      const otherKey = protocol === 'openai-compat' ? 'max_output_tokens' : 'max_tokens'
      expect(bodies[1]).toEqual({ ...bodies[0], [limitKey]: 1024 })
      expect(bodies[1]).not.toHaveProperty(otherKey)
      expect(bodies[1]).toHaveProperty(
        protocol === 'openai-compat' ? 'reasoning_effort' : 'reasoning',
      )
      expect(configured.modelParams).toEqual({})
      profile = `${protocol}|p-global|unlisted`
      await observe(factory.create())
      expect(bodies[2]).toEqual(bodies[0])

      profile = `${protocol}|p-global|m-global`
      configured.modelParams = {
        'm-global': {
          maxOutputTokens: 2048,
          contextWindow: 16384,
          reasoningEffort: 'low',
          vision: false,
        },
      }
      const userOverride = factory.create()
      expect(userOverride?.modelProfileVersion).toBeUndefined()
      expect(userOverride?.contextWindow).toBe(16384)
      await observe(userOverride)
      expect(bodies[3]).toEqual({ ...bodies[0], [limitKey]: 2048 })
    },
  )

  it('reselects against the actual model and preserves explicit user settings', () => {
    const settings = settingsWith()
    settings.llm.providers['p-global']!.modelParams = {
      'm-global': {
        reasoningEffort: 'medium',
        contextWindow: 64000,
        maxOutputTokens: 3000,
        vision: false,
      },
    }
    const factory = createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
      modelProfileTarget: () => modelProfileTarget('openai-compat|p-session|m-session'),
    })
    const candidate = factory.create({ model: { providerId: 'p-session', model: 'm-session' } })
    expect(candidate).toMatchObject({
      maxOutputTokens: 1024,
      modelProfileVersion: 'output-1024-v1',
    })
    settings.llm.providers['p-session']!.type = 'openai-responses'
    expect(
      factory.create({ model: { providerId: 'p-session', model: 'm-session' } })
        ?.modelProfileVersion,
    ).toBeUndefined()
    delete settings.llm.providers['p-session']
    const fallback = factory.create({ model: { providerId: 'p-session', model: 'm-session' } })
    expect(fallback).toMatchObject({
      model: 'm-global',
      contextWindow: 64000,
      maxOutputTokens: 3000,
    })
    expect(fallback?.modelProfileVersion).toBeUndefined()
  })
})

describe('createProviderFactory · 会话级模型覆盖（docs/06 §3）', () => {
  it('命中覆盖时用覆盖的 (providerId, model) 构造，且该模型的参数随之取', () => {
    const settings = settingsWith()
    // 覆盖模型名下的思考等级：断言参数取的是「覆盖模型」而不是全局模型那一条
    settings.llm.providers['p-session']!.modelParams = {
      'm-session': {
        reasoningEffort: 'high',
        contextWindow: 0,
        vision: false,
        maxOutputTokens: 0,
      },
    }
    settings.llm.providers['p-global']!.modelParams = {
      'm-global': {
        reasoningEffort: 'low',
        contextWindow: 0,
        vision: false,
        maxOutputTokens: 0,
      },
    }

    const config = build(settings, { providerId: 'p-session', model: 'm-session' }).create({
      sessionId: 'center-abc',
    })
    expect(config?.provider.id).toBe('p-session')
    expect(config?.model).toBe('m-session')
    expect(config?.reasoningEffort).toBe('high')
  })

  it('覆盖 provider 已被删除 → 静默回落全局档', () => {
    const config = build(settingsWith(), { providerId: 'p-gone', model: 'm-session' }).create({
      sessionId: 'center-abc',
    })
    expect(config?.provider.id).toBe('p-global')
    expect(config?.model).toBe('m-global')
  })

  it('覆盖 model 为空 / 全空白 → 回落全局档（不构造出空模型）', () => {
    for (const model of ['', '   ']) {
      const config = build(settingsWith(), { providerId: 'p-session', model }).create({
        sessionId: 'center-abc',
      })
      expect(config?.provider.id).toBe('p-global')
      expect(config?.model).toBe('m-global')
    }
  })

  it('覆盖命中但该 provider 取不到 Key → 回落全局档（不把会话拖成 E_NO_MODEL）', () => {
    const settings = settingsWith()
    const factory = createProviderFactory(
      storeOf(settings, { 'llm.providers.p-session.apiKey': '' }),
      createMemoryLogger(),
      undefined,
      { sessionModelOf: () => ({ providerId: 'p-session', model: 'm-session' }) },
    )
    const config = factory.create({ sessionId: 'center-abc' })
    expect(config?.provider.id).toBe('p-global')
  })

  it('未注入 sessionModelOf（老装配器）时行为与从前逐字一致', () => {
    const factory = createProviderFactory(storeOf(settingsWith()), createMemoryLogger())
    expect(factory.create({ sessionId: 'center-abc' })?.model).toBe('m-global')
  })

  it('未覆盖（sessionModelOf 返回 undefined）→ 全局档', () => {
    const config = build(settingsWith()).create({ sessionId: 'center-abc' })
    expect(config?.model).toBe('m-global')
  })

  it('严格专用模型命中时正常构造，思考等级取所选模型', () => {
    const settings = settingsWith()
    settings.llm.providers['p-session']!.modelParams = {
      'm-session': {
        reasoningEffort: 'high',
        contextWindow: 0,
        vision: false,
        maxOutputTokens: 0,
      },
    }
    const config = buildStrict(settings, {
      providerId: 'p-session',
      model: 'm-session',
    }).create({ sessionId: 'awareness-note' })
    expect(config?.provider.id).toBe('p-session')
    expect(config?.model).toBe('m-session')
    expect(config?.reasoningEffort).toBe('high')
  })

  it('严格专用模型 provider 失效 / 模型为空 / Key 缺失时返回 undefined，不回落全局', () => {
    expect(
      buildStrict(settingsWith(), { providerId: 'p-gone', model: 'm-session' }).create({
        sessionId: 'awareness-note',
      }),
    ).toBeUndefined()
    expect(
      buildStrict(settingsWith(), { providerId: 'p-session', model: '' }).create({
        sessionId: 'awareness-note',
      }),
    ).toBeUndefined()
    expect(
      buildStrict(
        settingsWith(),
        { providerId: 'p-session', model: 'm-session' },
        { 'llm.providers.p-session.apiKey': '' },
      ).create({ sessionId: 'awareness-note' }),
    ).toBeUndefined()
  })
})

describe('createProviderFactory · Aurora Center 官方模型', () => {
  it('官方开启但全局默认在本机：仍使用本机 Provider（不再被官方抢占）', () => {
    const settings = settingsWith()
    settings.center.officialModels.llm = { enabled: true, model: 'm-center' }
    settings.llm.providers['center-llm'] = provider('m-center', ['m-center'])
    const factory = createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
      centerOfficial: {
        token: () => 'ac-token',
        service: () => ({
          type: 'openai-compat',
          defaultModel: 'm-center',
          models: [{ id: 'm-center', contextWindow: 128000, vision: true }],
        }),
        selection: () => settings.center.officialModels.llm,
      },
    })

    const config = factory.create()
    expect(config?.provider.id).toBe('p-global')
    expect(config?.model).toBe('m-global')
  })

  it('全局默认指向 center-llm 时构造官方 Provider，且用目录选中的模型与参数', () => {
    const settings = settingsWith()
    settings.llm.active = 'center-llm'
    settings.center.officialModels.llm = { enabled: true, model: 'm-center' }
    settings.llm.providers['center-llm'] = provider('m-center', ['m-center', 'm-alt'])
    const factory = createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
      centerOfficial: {
        token: () => 'ac-token',
        service: (capability) =>
          capability === 'llm'
            ? {
                type: 'openai-compat',
                defaultModel: 'm-center',
                models: [
                  { id: 'm-center', contextWindow: 128000, vision: true },
                  { id: 'm-alt', contextWindow: 64000, vision: false },
                ],
              }
            : undefined,
        selection: () => settings.center.officialModels.llm,
      },
    })

    const config = factory.create()
    expect(config?.provider.id).toBe('center-llm')
    expect(config?.model).toBe('m-center')
    expect(config?.vision).toBe(true)
  })

  it('官方选中模型被目录下线：回落 defaultModel，而不是回落本机', () => {
    const settings = settingsWith()
    settings.llm.active = 'center-llm'
    settings.center.officialModels.llm = { enabled: true, model: 'm-removed' }
    settings.llm.providers['center-llm'] = provider('m-center', ['m-center'])
    const factory = createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
      centerOfficial: {
        token: () => 'ac-token',
        service: () => ({
          type: 'openai-compat',
          defaultModel: 'm-center',
          models: [{ id: 'm-center' }],
        }),
        selection: () => settings.center.officialModels.llm,
      },
    })

    const config = factory.create()
    expect(config?.provider.id).toBe('center-llm')
    expect(config?.model).toBe('m-center')
  })

  it('Center 目录不可用时回调回落，并使用本机默认 Provider', () => {
    const settings = settingsWith()
    settings.llm.active = 'center-llm'
    settings.center.officialModels.llm = { enabled: true, model: 'm-center' }
    settings.llm.providers['center-llm'] = provider('m-center', ['m-center'])
    const fallbacks: Array<{ requestedProviderId: string; fallbackProviderId: string }> = []
    const factory = createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
      centerOfficial: {
        token: () => 'ac-token',
        service: () => undefined,
        selection: () => settings.center.officialModels.llm,
        loaded: () => true,
        onFallback: (input) => fallbacks.push(input),
      },
    })

    const config = factory.create({ allowFallback: true })
    expect(config?.provider.id).toBe('p-global')
    expect(fallbacks).toEqual([
      { requestedProviderId: 'center-llm', fallbackProviderId: 'p-global' },
    ])
  })

  it('目录尚未加载：静默回落本机、不提示，并在后台补拉一次', () => {
    const settings = settingsWith()
    settings.llm.active = 'center-llm'
    settings.center.officialModels.llm = { enabled: true, model: 'm-center' }
    settings.llm.providers['center-llm'] = provider('m-center', ['m-center'])
    let refreshed = 0
    const fallbacks: unknown[] = []
    const factory = createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
      centerOfficial: {
        token: () => 'ac-token',
        service: () => undefined,
        selection: () => settings.center.officialModels.llm,
        loaded: () => false,
        refresh: () => {
          refreshed += 1
        },
        onFallback: (input) => fallbacks.push(input),
      },
    })

    const config = factory.create({ allowFallback: true })
    expect(config?.provider.id).toBe('p-global')
    expect(fallbacks).toEqual([])
    expect(refreshed).toBeGreaterThan(0)
  })

  it('会话覆盖指向官方但目录未就绪：静默回落本机，不误报「官方不可用」', () => {
    const settings = settingsWith()
    settings.center.officialModels.llm = { enabled: true, model: 'm-center' }
    settings.llm.providers['center-llm'] = provider('m-center', ['m-center'])
    const fallbacks: unknown[] = []
    const factory = createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
      sessionModelOf: () => ({ providerId: 'center-llm', model: 'm-center' }),
      centerOfficial: {
        token: () => 'ac-token',
        service: () => undefined,
        selection: () => settings.center.officialModels.llm,
        loaded: () => false,
        onFallback: (input) => fallbacks.push(input),
      },
    })

    const config = factory.create({ sessionId: 's-1' })
    expect(config?.provider.id).toBe('p-global')
    expect(fallbacks).toEqual([])
  })

  it('Center 官方关闭后，旧会话覆盖失效并回落第一个本地 Provider 的第一个模型', () => {
    const settings = settingsWith()
    settings.llm.providers['p-global'] = provider('m-second', ['m-first', 'm-second'])
    settings.center.officialModels.llm = { enabled: false, model: 'm-center' }
    settings.llm.providers['center-llm'] = provider('m-center', ['m-center'])
    const factory = createProviderFactory(storeOf(settings), createMemoryLogger(), undefined, {
      sessionModelOf: () => ({ providerId: 'center-llm', model: 'm-center' }),
      centerOfficial: {
        token: () => 'ac-token',
        service: () => ({
          type: 'openai-compat',
          defaultModel: 'm-center',
          models: [{ id: 'm-center' }],
        }),
        selection: () => settings.center.officialModels.llm,
      },
    })

    const config = factory.create({ allowFallback: true, sessionId: 's-1' })
    expect(config?.provider.id).toBe('p-global')
    expect(config?.model).toBe('m-first')
  })

  it('onUsage：流收尾回报一次真实 usage（含缓存命中），并带上会话 id', async () => {
    const reported: Array<{ usage: TokenUsage; sessionId?: string }> = []
    const body = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":5}}}',
      'data: [DONE]',
      '',
    ].join('\n\n')
    const fakeFetch = (async () =>
      new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch
    const factory = createProviderFactory(
      storeOf(settingsWith()),
      createMemoryLogger(),
      () => fakeFetch,
      {
        onUsage: (usage, meta) => {
          reported.push({
            usage,
            ...(meta.sessionId === undefined ? {} : { sessionId: meta.sessionId }),
          })
        },
      },
    )

    const config = factory.create({ sessionId: 'awareness-1' })
    expect(config).toBeDefined()
    const events = []
    for await (const event of config!.provider.chat({
      model: config!.model,
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      events.push(event)
    }

    expect(events.some((event) => event.type === 'done' && event.usage?.totalTokens === 15)).toBe(
      true,
    )
    expect(reported).toEqual([
      {
        usage: {
          promptTokens: 12,
          completionTokens: 3,
          totalTokens: 15,
          cachedTokens: 5,
        },
        sessionId: 'awareness-1',
      },
    ])
  })

  it('requestBudget：主对话 / 摘要 / 子代理共用同一预算实例，流结束按原始 usage 结算', async () => {
    const { RequestBudget } = await import('@aurora/agent-core')
    let calls = 0
    const body = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}',
      'data: [DONE]',
      '',
    ].join('\n\n')
    const fakeFetch = (async () => {
      calls += 1
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const requestBudget = new RequestBudget({
      limits: { maxRequests: 2, maxRawTokens: 10_000, maxSpendMicros: 10_000_000 },
      pricing: { inputMicrosPerToken: 2, outputMicrosPerToken: 10 },
      defaultOutputTokens: 50,
    })
    const factory = createProviderFactory(
      storeOf(settingsWith()),
      createMemoryLogger(),
      () => fakeFetch,
      { requestBudget },
    )
    const chatOnce = async (sessionId: string) => {
      const config = factory.create({ sessionId })
      expect(config).toBeDefined()
      const events = []
      for await (const event of config!.provider.chat({
        model: config!.model,
        messages: [{ role: 'user', content: 'hi' }],
        maxTokens: 20,
      })) {
        events.push(event)
      }
      return events
    }
    await chatOnce('main-1')
    await chatOnce('awareness-1')
    expect(calls).toBe(2)
    expect(requestBudget.snapshot()).toMatchObject({
      requests: 2,
      rawTokens: 30,
      pendingRequests: 0,
    })
    // 第三次（子代理 / 摘要）共享同一预算：次数已用尽，拒绝发请求
    const config = factory.create({ sessionId: 'sub-1' })
    const events = []
    for await (const event of config!.provider.chat({
      model: config!.model,
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 20,
    })) {
      events.push(event)
    }
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'E_BUDGET' })
    expect(calls).toBe(2)
  })
})

/**
 * 子代理的固定模型（v46，docs/06 §19.6）：**显式目标 > 会话覆盖 > 全局**。
 *
 * 关键不是"优先级对"，而是**不可用时必须回落而不是打挂**：子代理配置是可以漂移的
 * （用户删了 provider / 换了 Key），一次调研不该因为一个过期模型选择直接失败。
 * 回落事实由 `task` 工具比对实际模型后写进结果与快照（内核单测已钉）。
 */
describe('createProviderFactory · 子代理固定模型（v46）', () => {
  it('显式模型优先于会话覆盖与全局档', () => {
    const settings = settingsWith()
    settings.llm.providers['p-agent'] = provider('m-agent', ['m-agent'])
    const factory = build(settings, { providerId: 'p-session', model: 'm-session' })
    const config = factory.create({
      sessionId: 's-1',
      model: { providerId: 'p-agent', model: 'm-agent' },
    })
    expect(config?.provider.id).toBe('p-agent')
    expect(config?.model).toBe('m-agent')
  })

  it('显式 provider 已删：回落会话覆盖（不是全局）', () => {
    const factory = build(settingsWith(), { providerId: 'p-session', model: 'm-session' })
    const config = factory.create({
      sessionId: 's-1',
      model: { providerId: 'p-gone', model: 'm-x' },
    })
    expect(config?.provider.id).toBe('p-session')
    expect(config?.model).toBe('m-session')
  })

  it('显式模型空串 / 只给一半：视为未指定，走会话 / 全局链', () => {
    const factory = build(settingsWith())
    expect(factory.create({ sessionId: 's-1', model: { providerId: '', model: '' } })?.model).toBe(
      'm-global',
    )
    expect(
      factory.create({ sessionId: 's-1', model: { providerId: 'p-session', model: '  ' } })?.model,
    ).toBe('m-global')
  })

  it('显式模型所在 provider 取不到 Key：回落全局档（不返回 undefined）', () => {
    // 直接把第三个 provider 加进已构造好的配置：`settingsWith({providers})` 会整表替换，
    // 这里要的是"在既有 p-global / p-session 之外再加一个"。
    const settings = settingsWith()
    settings.llm.providers['p-agent'] = provider('m-agent', ['m-agent'])
    const factory = createProviderFactory(
      storeOf(settings, { 'llm.providers.p-agent.apiKey': '' }),
      createMemoryLogger(),
    )
    const config = factory.create({
      sessionId: 's-1',
      model: { providerId: 'p-agent', model: 'm-agent' },
    })
    expect(config?.provider.id).toBe('p-global')
    expect(config?.model).toBe('m-global')
  })
})
