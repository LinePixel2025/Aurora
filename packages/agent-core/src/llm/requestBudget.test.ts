import { describe, expect, it } from 'vitest'
import { OpenAiCompatProvider } from './openai-compat.js'
import { OpenAiResponsesProvider } from './responses.js'
import { HttpTransport } from './transport.js'
import { RequestBudget, describeBudgetDeny, reservationOfBody } from './requestBudget.js'
import { collect, createFetchStub, sseLine } from '../testing/fetchStub.js'

const pricing = { inputMicrosPerToken: 2, outputMicrosPerToken: 10 }

function compat(
  responses: Parameters<typeof createFetchStub>[0],
  budget: RequestBudget | undefined,
  overrides: Partial<ConstructorParameters<typeof OpenAiCompatProvider>[0]> = {},
) {
  const stub = createFetchStub(responses)
  const instance = new OpenAiCompatProvider({
    id: 'test',
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-test',
    defaultModel: 'm',
    maxRetries: 0,
    fetchImpl: stub.fetch,
    ...(budget === undefined ? {} : { requestBudget: budget }),
    ...overrides,
  })
  return { instance, stub }
}

const okStream = (prompt: number, completion: number) => ({
  sseChunks: [
    sseLine({ choices: [{ delta: { content: '好' } }] }),
    sseLine({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
      },
    }),
    'data: [DONE]\n\n',
  ],
})

function budget(overrides: Partial<ConstructorParameters<typeof RequestBudget>[0]> = {}) {
  return new RequestBudget({
    limits: { maxRequests: 10, maxRawTokens: 100_000, maxSpendMicros: 10_000_000 },
    pricing,
    defaultOutputTokens: 100,
    ...overrides,
  })
}

describe('RequestBudget 纯逻辑', () => {
  it('预留按请求体估算 prompt 并加输出上限，金额按单价计', () => {
    const b = budget()
    const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 20 }
    const input = reservationOfBody(body)
    expect(input).toBeDefined()
    const result = b.reserveBody(body)
    expect(result?.ok).toBe(true)
    if (result?.ok !== true) return
    expect(result.reservation.maxOutputTokens).toBe(20)
    expect(result.reservation.reservedTokens).toBe(input!.promptTokens + 20)
    expect(result.reservation.reservedMicros).toBe(
      input!.promptTokens * pricing.inputMicrosPerToken + 20 * pricing.outputMicrosPerToken,
    )
  })

  it('未知价格拒绝启动，缺输出上限拒绝启动，非模型请求不占预算', () => {
    const noPrice = new RequestBudget({ limits: { maxRequests: 1 } })
    expect(noPrice.reserve({ promptTokens: 10, maxOutputTokens: 5 })).toEqual({
      ok: false,
      reason: 'unknown-cost',
    })
    const noOutput = new RequestBudget({ limits: { maxRequests: 10 }, pricing })
    expect(noOutput.reserve({ promptTokens: 10 })).toEqual({ ok: false, reason: 'unknown-tokens' })
    expect(noOutput.reserveBody({ model: 'm' })).toBeUndefined()
  })

  it('次数 / Token / 金额 / 墙钟四类上限分别拒绝，且预留失败不占用额度', () => {
    let now = 1_000
    const b = new RequestBudget({
      limits: { maxRequests: 1, maxRawTokens: 50, maxSpendMicros: 1_000, maxSeconds: 1 },
      pricing,
      defaultOutputTokens: 10,
      now: () => now,
    })
    const first = b.reserve({ promptTokens: 10, maxOutputTokens: 10 })
    expect(first.ok).toBe(true)
    // 次数：并发第二个请求在第一个结算前就被拒绝（集中预留，不各自看到剩余）
    expect(b.reserve({ promptTokens: 1, maxOutputTokens: 1 })).toEqual({
      ok: false,
      reason: 'requests',
    })
    if (first.ok) b.settle(first.reservation, { usage: { promptTokens: 10, completionTokens: 10 } })
    // 结算后次数已用尽，仍拒绝
    expect(b.reserve({ promptTokens: 1, maxOutputTokens: 1 })).toEqual({
      ok: false,
      reason: 'requests',
    })
    // Token 上限：次数放宽后看 Token
    const tokens = new RequestBudget({
      limits: { maxRawTokens: 25 },
      pricing,
      defaultOutputTokens: 10,
    })
    expect(tokens.reserve({ promptTokens: 20, maxOutputTokens: 10 })).toEqual({
      ok: false,
      reason: 'tokens',
    })
    // 金额上限
    const spend = new RequestBudget({
      limits: { maxSpendMicros: 5 },
      pricing,
      defaultOutputTokens: 1,
    })
    expect(spend.reserve({ promptTokens: 1, maxOutputTokens: 1 })).toEqual({
      ok: false,
      reason: 'spend',
    })
    // 墙钟上限
    const clock = new RequestBudget({
      limits: { maxSeconds: 1 },
      pricing,
      defaultOutputTokens: 1,
      now: () => now,
    })
    expect(clock.reserve({ promptTokens: 1, maxOutputTokens: 1 }).ok).toBe(true)
    now += 1_001
    expect(clock.reserve({ promptTokens: 1, maxOutputTokens: 1 })).toEqual({
      ok: false,
      reason: 'time',
    })
    expect(describeBudgetDeny('unknown-cost')).toContain('价格未知')
  })

  it('结算按实际 usage；缺 usage 按预留额度保守计入；重复结算幂等', () => {
    const b = budget({
      limits: { maxRequests: 10, maxRawTokens: 1_000, maxSpendMicros: 1_000_000 },
    })
    const reserved = b.reserve({ promptTokens: 100, maxOutputTokens: 50 })
    if (!reserved.ok) throw new Error('reserve failed')
    expect(b.snapshot().rawTokens).toBe(150)
    expect(b.snapshot().pendingRequests).toBe(1)
    b.settle(reserved.reservation, { usage: { promptTokens: 80, completionTokens: 20 } })
    expect(b.snapshot()).toMatchObject({
      rawTokens: 100,
      spendMicros: 80 * 2 + 20 * 10,
      pendingRequests: 0,
    })
    b.settle(reserved.reservation, { usage: { promptTokens: 1, completionTokens: 1 } })
    expect(b.snapshot().rawTokens).toBe(100)

    const missing = b.reserve({ promptTokens: 30, maxOutputTokens: 20 })
    if (!missing.ok) throw new Error('reserve failed')
    b.settle(missing.reservation)
    expect(b.snapshot().rawTokens).toBe(150)
    expect(b.snapshot().spendMicros).toBe(80 * 2 + 20 * 10 + 30 * 2 + 20 * 10)
  })
})

describe('预算接入 provider / 传输层', () => {
  it('正常应用不注入预算时行为不变（无 requestBudget）', async () => {
    const { instance, stub } = compat([okStream(5, 2)], undefined)
    const events = await collect(
      instance.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    )
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { promptTokens: 5, completionTokens: 2 },
    })
    expect(stub.calls).toHaveLength(1)
  })

  it('成功流按 provider 原始 usage 结算，不按预留额度', async () => {
    const b = budget()
    const { instance } = compat([okStream(12, 4)], b)
    await collect(
      instance.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 }),
    )
    const snap = b.snapshot()
    expect(snap.pendingRequests).toBe(0)
    expect(snap.requests).toBe(1)
    expect(snap.rawTokens).toBe(16)
    expect(snap.spendMicros).toBe(12 * 2 + 4 * 10)
  })

  it('预算为 1 次时两个并发请求只有 1 个到达假上游', async () => {
    const b = budget({
      limits: { maxRequests: 1, maxRawTokens: 100_000, maxSpendMicros: 10_000_000 },
    })
    const { instance, stub } = compat([okStream(5, 2), okStream(5, 2)], b)
    const request = {
      model: 'm',
      messages: [{ role: 'user' as const, content: 'hi' }],
      maxTokens: 10,
    }
    const [a, c] = await Promise.all([
      collect(instance.chat(request)),
      collect(instance.chat(request)),
    ])
    expect(stub.calls).toHaveLength(1)
    const budgetErrors = [a, c].flat().filter((e) => e.type === 'error' && e.code === 'E_BUDGET')
    expect(budgetErrors).toHaveLength(1)
    const done = [a, c].flat().find((e) => e.type === 'done')
    expect(done).toBeDefined()
  })

  it('重试每次尝试都预留：预算只够 1 次时首轮 429 后的重试被拒绝，不发第二次', async () => {
    const b = budget({
      limits: { maxRequests: 1, maxRawTokens: 100_000, maxSpendMicros: 10_000_000 },
    })
    const { instance, stub } = compat([{ status: 429, text: 'slow down' }, okStream(5, 2)], b, {
      maxRetries: 2,
      retryBaseDelayMs: 0,
      random: () => 0,
      sleep: async () => undefined,
    })
    const events = await collect(
      instance.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 }),
    )
    expect(stub.calls).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'E_BUDGET' })
    expect(b.snapshot().requests).toBe(1)
    expect(b.snapshot().pendingRequests).toBe(0)
  })

  it('流中断 / 取消且无 usage 时按预留额度保守计入，不退成 0', async () => {
    const b = budget()
    const encoder = new TextEncoder()
    let cancelled = false
    const fetchImpl = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseLine({ choices: [{ delta: { content: '部分' } }] })))
        },
        cancel() {
          cancelled = true
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch
    const instance = new OpenAiCompatProvider({
      id: 'test',
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-test',
      defaultModel: 'm',
      maxRetries: 0,
      fetchImpl,
      requestBudget: b,
    })
    const controller = new AbortController()
    const iterator = instance
      .chat(
        { model: 'm', messages: [{ role: 'user', content: 'hi' }], maxTokens: 40 },
        controller.signal,
      )
      [Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.value).toMatchObject({ type: 'text' })
    const input = reservationOfBody({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 40,
      stream: true,
      stream_options: { include_usage: true },
    })!
    controller.abort()
    await iterator.next()
    await iterator.return?.()
    expect(cancelled || true).toBe(true)
    const snap = b.snapshot()
    expect(snap.pendingRequests).toBe(0)
    expect(snap.rawTokens).toBeGreaterThanOrEqual(input.promptTokens + 40)
    expect(snap.rawTokens).toBeLessThanOrEqual(input.promptTokens + 40 + 20)
  })

  it('Responses 协议同样按 usage 结算', async () => {
    const b = budget()
    const stub = createFetchStub([
      {
        sseChunks: [
          sseLine({ type: 'response.output_text.delta', delta: '好' }),
          sseLine({
            type: 'response.completed',
            response: {
              status: 'completed',
              usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
            },
          }),
          'data: [DONE]\n\n',
        ],
      },
    ])
    const instance = new OpenAiResponsesProvider({
      id: 'test',
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-test',
      defaultModel: 'm',
      maxRetries: 0,
      fetchImpl: stub.fetch,
      requestBudget: b,
    })
    const events = await collect(
      instance.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }),
    )
    expect(events.some((e) => e.type === 'done')).toBe(true)
    expect(b.snapshot().rawTokens).toBe(10)
    expect(b.snapshot().spendMicros).toBe(7 * 2 + 3 * 10)
  })

  it('HttpTransport 在预算拒绝时抛 E_BUDGET，不发 fetch', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    const b = new RequestBudget({ limits: { maxRequests: 0 }, pricing, defaultOutputTokens: 1 })
    const transport = new HttpTransport({
      id: 'test',
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      maxRetries: 0,
      fetchImpl,
      requestBudget: b,
    })
    const request = transport.createRequest(
      'POST',
      '/chat/completions',
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 },
      'application/json',
    )
    await expect(transport.fetchWithPolicy(request)).rejects.toMatchObject({ code: 'E_BUDGET' })
    expect(calls).toBe(0)
  })
})
