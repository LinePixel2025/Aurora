import { describe, expect, it } from 'vitest'
import { HttpTransport, retryAfterMs, retryDelayMs } from './transport.js'

describe('传输重试策略', () => {
  it('Retry-After 支持秒与 HTTP 日期，并封顶 60 秒', () => {
    expect(retryAfterMs('2', 1_000)).toBe(2_000)
    expect(retryAfterMs('120', 1_000)).toBe(60_000)
    expect(retryAfterMs(new Date(10_500).toUTCString(), 1_000)).toBe(9_000)
    expect(retryAfterMs('not-a-date')).toBeUndefined()
  })

  it('无 Retry-After 时用 full jitter；有头时优先按头等待', () => {
    expect(retryDelayMs(500, 2, undefined, () => 0.25)).toBe(500)
    expect(retryDelayMs(500, 2, undefined, () => 1.5)).toBe(2_000)
    expect(retryDelayMs(500, 0, 1_234, () => 0)).toBe(1_234)
  })

  it('HttpTransport 在 429 后读取 Retry-After 再发下一次请求', async () => {
    const waits: number[] = []
    let attempts = 0
    const fetchImpl = (async () => {
      attempts += 1
      if (attempts === 1) {
        return new Response('slow down', {
          status: 429,
          headers: { 'retry-after': '2' },
        })
      }
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    const transport = new HttpTransport({
      id: 'test',
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      maxRetries: 1,
      retryBaseDelayMs: 500,
      random: () => 0,
      sleep: async (ms) => {
        waits.push(ms)
      },
      fetchImpl,
    })
    const response = await transport.fetchWithPolicy(
      transport.createRequest('GET', '/models', undefined, 'application/json'),
    )
    expect(response.status).toBe(200)
    expect(attempts).toBe(2)
    expect(waits).toEqual([2_000])
  })
})
