import { describe, expect, it, vi } from 'vitest'
import { awaitProcessReadiness } from './process.js'

function fakeClock() {
  let now = 0
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms
    },
  }
}

describe('awaitProcessReadiness（T06.2 独立就绪探针）', () => {
  it('进程创建后立即非零退出：不等就绪超时即返回 exited-before-ready', async () => {
    const clock = fakeClock()
    const probe = vi.fn(async () => false)
    const stopTree = vi.fn(async () => 0)
    const result = await awaitProcessReadiness(
      { timeoutMs: 5000, intervalMs: 50 },
      {
        ...clock,
        probe,
        exited: async () => ({ exited: true, code: 17 }),
        stopTree,
      },
    )
    expect(result.outcome).toBe('exited-before-ready')
    expect(result.exitCode).toBe(17)
    expect(result.ready).toBe(false)
    expect(stopTree).not.toHaveBeenCalled()
  })

  it('延迟就绪：前几次探针失败，后续探针成功才判 ready，且进程仍在运行', async () => {
    const clock = fakeClock()
    let checks = 0
    const result = await awaitProcessReadiness(
      { timeoutMs: 2000, intervalMs: 100 },
      {
        ...clock,
        probe: async () => ++checks >= 4,
        exited: async () => ({ exited: false, code: null }),
        stopTree: async () => 0,
      },
    )
    expect(result.outcome).toBe('ready')
    expect(result.probeAttempts).toBe(4)
    expect(result.finishedAtMs).toBe(300)
  })

  it('未就绪超时：存活但探针一直不通，主动终止清树并报告 ready-timeout', async () => {
    const clock = fakeClock()
    const stopTree = vi.fn(async () => 0)
    const result = await awaitProcessReadiness(
      { timeoutMs: 250, intervalMs: 100 },
      {
        ...clock,
        probe: async () => false,
        exited: async () => ({ exited: false, code: null }),
        stopTree,
      },
    )
    expect(result.outcome).toBe('ready-timeout')
    expect(result.ready).toBe(false)
    expect(result.finishedAtMs).toBeGreaterThanOrEqual(250)
    expect(stopTree).toHaveBeenCalledTimes(1)
    expect(result.remainingActive).toBe(0)
  })
})
