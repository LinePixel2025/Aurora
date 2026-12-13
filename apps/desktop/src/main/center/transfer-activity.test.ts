import { afterEach, describe, expect, it } from 'vitest'
import {
  TransferActivityRegistry,
  TRANSFER_ACTIVITY_MAX_ACTIVE,
  TRANSFER_ACTIVITY_MAX_TERMINAL,
  TRANSFER_ACTIVITY_TERMINAL_TTL_MS,
  type TransferActivitySnapshot,
} from './transfer-activity.js'

const registries: TransferActivityRegistry[] = []

afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose()
})

/** 可推进的假时钟：终态保留时长要靠它验证，不能靠真等 60 秒。 */
function clock(start = Date.parse('2026-12-13T08:00:00.000Z')) {
  let current = start
  return {
    now: () => current,
    advance(ms: number) {
      current += ms
    },
  }
}

function makeRegistry(now?: () => number): TransferActivityRegistry {
  const registry = new TransferActivityRegistry(now === undefined ? {} : { now })
  registries.push(registry)
  return registry
}

describe('TransferActivityRegistry', () => {
  it('登记 / 上报 / 结算一条传输，并按序推送变化', () => {
    const registry = makeRegistry()
    const seen: TransferActivitySnapshot[] = []
    registry.onChange((snapshot) => seen.push(snapshot))

    const id = registry.begin({
      direction: 'download',
      transport: 'lan',
      name: '报告.pdf',
      totalBytes: 100,
    })
    expect(id).toMatch(/^ta-/)
    registry.update(id, { receivedBytes: 50, bytesPerSecond: 512 })
    registry.finish(id, { ok: true, path: 'C:\\下载\\报告.pdf' })

    expect(seen.map((item) => item.state)).toEqual(['active', 'active', 'done'])
    expect(seen[1]).toMatchObject({ receivedBytes: 50, bytesPerSecond: 512 })
    expect(seen[2]).toMatchObject({ path: 'C:\\下载\\报告.pdf' })
    expect(seen[2]?.completedAt).toBeTruthy()

    const listed = registry.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ id, state: 'done' })
  })

  it('取消会触发 abort，且取消后不被失败结算覆盖', () => {
    const registry = makeRegistry()
    let aborted = false
    const id = registry.begin({
      direction: 'download',
      transport: 'relay',
      name: '大文件.zip',
      totalBytes: 10,
      abort: () => {
        aborted = true
      },
    })

    expect(registry.cancel(id)).toBe(true)
    expect(aborted).toBe(true)
    expect(registry.list()[0]).toMatchObject({ state: 'cancelled' })

    // 路径层随后上报失败：不能把「已取消」改写成「失败」
    registry.finish(id, { ok: false, error: '接收未完成' })
    expect(registry.list()[0]).toMatchObject({ state: 'cancelled' })

    // 幂等：已终态再取消返回 false
    expect(registry.cancel(id)).toBe(false)
    expect(registry.cancel('ta-unknown')).toBe(false)
  })

  it('在途条数有上限，超出时拒绝登记', () => {
    const registry = makeRegistry()
    for (let index = 0; index < TRANSFER_ACTIVITY_MAX_ACTIVE; index += 1) {
      registry.begin({
        direction: 'upload',
        transport: 'relay',
        name: `f${index}.bin`,
        totalBytes: 1,
      })
    }
    expect(() =>
      registry.begin({
        direction: 'upload',
        transport: 'relay',
        name: 'overflow.bin',
        totalBytes: 1,
      }),
    ).toThrow(/过多/)
    expect(registry.active()).toHaveLength(TRANSFER_ACTIVITY_MAX_ACTIVE)
  })

  it('终态条目保留一段时间后清理，在途条目永不清理', () => {
    const time = clock()
    const registry = makeRegistry(time.now)
    const done = registry.begin({
      direction: 'download',
      transport: 'lan',
      name: 'a.bin',
      totalBytes: 1,
    })
    registry.finish(done, { ok: true })
    const running = registry.begin({
      direction: 'download',
      transport: 'lan',
      name: 'b.bin',
      totalBytes: 1,
    })

    time.advance(TRANSFER_ACTIVITY_TERMINAL_TTL_MS + 1)
    const listed = registry.list()
    expect(listed.map((item) => item.id)).toEqual([running])
  })

  it('终态条目超上限时淘汰最旧的', () => {
    const time = clock()
    const registry = makeRegistry(time.now)
    for (let index = 0; index < TRANSFER_ACTIVITY_MAX_TERMINAL + 2; index += 1) {
      const id = registry.begin({
        direction: 'upload',
        transport: 'relay',
        name: `f${index}.bin`,
        totalBytes: 1,
      })
      registry.finish(id, { ok: true })
      time.advance(1)
    }
    const listed = registry.list()
    expect(listed).toHaveLength(TRANSFER_ACTIVITY_MAX_TERMINAL)
    // 最旧的两个已被淘汰
    expect(listed.map((item) => item.name)).not.toContain('f0.bin')
    expect(listed.map((item) => item.name)).not.toContain('f1.bin')
  })

  it('active() 只看在途条目；list() 含终态', () => {
    const registry = makeRegistry()
    const done = registry.begin({
      direction: 'upload',
      transport: 'relay',
      name: 'a.bin',
      totalBytes: 1,
    })
    registry.finish(done, { ok: true })
    registry.begin({
      direction: 'upload',
      transport: 'relay',
      name: 'b.bin',
      totalBytes: 1,
    })
    expect(registry.active()).toHaveLength(1)
    expect(registry.list()).toHaveLength(2)
  })
})
