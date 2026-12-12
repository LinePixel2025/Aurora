/**
 * 流光提醒服务的单测（docs/07 §2.2.3）。
 *
 * 断言的是**纯逻辑**（队列 / 去重 / 降级 / 时长钳制 / 迟到的回执），
 * 窗口与语音那两段由 `capture` 与冒烟覆盖 —— 这里不 import electron。
 */
import { describe, expect, it, vi } from 'vitest'
import { BannerService, type BannerServiceOptions } from './banner.js'
import type { BannerShowPayload, Logger } from '@aurora/shared'

function quietLogger(): Logger {
  const noop = (): void => {}
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => quietLogger(),
    setLevel: noop,
  } as unknown as Logger
}

interface Harness {
  service: BannerService
  shown: BannerShowPayload[]
  hide: ReturnType<typeof vi.fn>
}

function createHarness(overrides: Partial<BannerServiceOptions> = {}): Harness {
  const shown: BannerShowPayload[] = []
  const hide = vi.fn()
  const service = new BannerService({
    logger: quietLogger(),
    present: (payload) => {
      shown.push(payload)
      return true
    },
    hide,
    now: () => 1_000,
    ...overrides,
  })
  return { service, shown, hide }
}

describe('BannerService', () => {
  it('第一条直接显示：标题 / 正文 / 缺省值都按约定解算', () => {
    const { service, shown } = createHarness({
      preferences: () => ({ sound: true, speak: true, volume: 0.6, durationMs: 6000 }),
    })
    const outcome = service.show({ title: '构建完成', body: '产物已写到 out/' })
    expect(outcome.ok).toBe(true)
    expect(outcome.queued).toBe(false)
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({
      title: '构建完成',
      body: '产物已写到 out/',
      speak: true,
      sound: true,
      volume: 0.6,
      durationMs: 6000,
      level: 'info',
    })
    expect(service.diagnostics().visible).toBe(true)
  })

  it('智慧提醒开启时，流光入口不建卡也不播声音', () => {
    const { service, shown } = createHarness({
      smartGate: () => 'suppress',
    })
    const outcome = service.show({ title: '插件提醒', body: '插件内容' }, { source: 'plugin' })
    expect(outcome).toMatchObject({
      ok: false,
      reason: '智慧提醒免打扰期内，本条已入队，结束后统一汇总（未展示）',
    })
    expect(shown).toHaveLength(0)
    expect(service.diagnostics()).toMatchObject({ visible: false, pending: 0, shownCount: 0 })
  })

  it('流光队列出队前重查智慧提醒，刚进入免打扰时不会继续弹出', () => {
    let verdict: 'deliver' | 'suppress' = 'deliver'
    const { service, shown } = createHarness({ smartGate: () => verdict })
    const first = service.show({ title: '第一条', body: '' })
    service.show({ title: '第二条', body: '' })
    verdict = 'suppress'

    service.dismiss(first.id ?? '')

    expect(shown).toHaveLength(1)
    expect(shown[0]?.title).toBe('第一条')
    expect(service.diagnostics()).toMatchObject({ visible: false, pending: 0, shownCount: 1 })
  })
  it('提醒细节来自用户设置；请求级只能再关，不能越过总闸', () => {
    let prefs = { sound: true, speak: true, volume: 0.4, durationMs: 9000 }
    const { service, shown } = createHarness({ preferences: () => prefs })
    const first = service.show({ title: 'A', body: '' })
    service.dismiss(first.id ?? '')
    // 请求级显式关掉其中两项、并覆盖时长
    service.show({ title: 'B', body: '', sound: false, speak: false, durationMs: 3000 })
    expect(shown[0]).toMatchObject({ sound: true, speak: true, volume: 0.4, durationMs: 9000 })
    expect(shown[1]).toMatchObject({ sound: false, speak: false, volume: 0.4, durationMs: 3000 })

    // 总闸关掉后，请求级 true 也不能越过
    prefs = { ...prefs, sound: false, speak: false }
    service.dismiss(shown[1]?.id ?? '')
    service.show({ title: 'C', body: '', sound: true, speak: true })
    expect(shown[2]).toMatchObject({ sound: false, speak: false })
  })

  it('未注入设置时按保守缺省（提示音开、不朗读、满音量、6 秒）', () => {
    const { service, shown } = createHarness()
    service.show({ title: 'A', body: 'B' })
    expect(shown[0]).toMatchObject({ speak: false, sound: true, volume: 1, durationMs: 6000 })
  })

  it('设置读取失败时按保守缺省处理（不能因为读配置失败就不弹）', () => {
    const { service, shown } = createHarness({
      preferences: () => {
        throw new Error('配置读不出来')
      },
    })
    expect(service.show({ title: 'A', body: 'B' }).ok).toBe(true)
    expect(shown[0]).toMatchObject({ speak: false, sound: true })
  })

  it('一次只显示一条：第二条进队列，dismiss 后自动补上', () => {
    const { service, shown, hide } = createHarness()
    const first = service.show({ title: '第一条', body: '' })
    const second = service.show({ title: '第二条', body: '正文' })
    expect(shown).toHaveLength(1)
    expect(second.queued).toBe(true)
    expect(service.diagnostics()).toEqual({ visible: true, pending: 1, shownCount: 1 })

    const dismissed = service.dismiss(first.id ?? '')
    expect(dismissed).toEqual({ dismissed: true, pending: 0 })
    expect(hide).toHaveBeenCalledTimes(1)
    // 队首自动显示，不需要第二次 show
    expect(shown).toHaveLength(2)
    expect(shown[1]?.title).toBe('第二条')
  })

  it('迟到的回执不会关掉新卡片（id 不匹配一律忽略）', () => {
    const { service, shown, hide } = createHarness()
    const first = service.show({ title: '旧', body: '' })
    service.dismiss(first.id ?? '')
    const second = service.show({ title: '新', body: '' })
    expect(shown).toHaveLength(2)

    expect(service.dismiss(first.id ?? '')).toEqual({ dismissed: false, pending: 0 })
    expect(service.dismiss(second.id ?? '')).toEqual({ dismissed: true, pending: 0 })
    // 只有两次真实关闭（旧 / 新），迟到回执没有触发第三次 hide
    expect(hide).toHaveBeenCalledTimes(2)
  })

  it('同内容在去重窗口内只显示一次，显式 dedupeKey 也生效', () => {
    const { service, shown } = createHarness()
    expect(service.show({ title: '同一条', body: '正文' }).ok).toBe(true)
    const duplicate = service.show({ title: '同一条', body: '正文' })
    expect(duplicate.ok).toBe(false)
    expect(duplicate.reason).toContain('重复')
    expect(shown).toHaveLength(1)

    service.show({ title: '甲', body: '', dedupeKey: 'k' })
    expect(service.show({ title: '乙', body: '', dedupeKey: 'k' }).ok).toBe(false)
  })

  it('去重按时间窗失效（过了窗口就能再弹）', () => {
    let now = 1_000
    const shown: BannerShowPayload[] = []
    const service = new BannerService({
      logger: quietLogger(),
      present: (payload) => {
        shown.push(payload)
        return true
      },
      hide: () => {},
      now: () => now,
      dedupeWindowMs: 1_000,
    })
    const first = service.show({ title: '周期提醒', body: '' })
    service.dismiss(first.id ?? '')
    now = 1_200
    expect(service.show({ title: '周期提醒', body: '' }).ok).toBe(false)
    now = 2_100
    const third = service.show({ title: '周期提醒', body: '' })
    expect(third.ok).toBe(true)
    expect(shown).toHaveLength(2)
  })

  it('队列满了拒绝新请求并说明原因（而不是静默丢弃）', () => {
    const { service } = createHarness({ maxQueue: 2 })
    service.show({ title: '一', body: '' })
    expect(service.show({ title: '二', body: '' }).queued).toBe(true)
    expect(service.show({ title: '三', body: '' }).queued).toBe(true)
    const rejected = service.show({ title: '四', body: '' })
    expect(rejected.ok).toBe(false)
    expect(rejected.reason).toContain('队列已满')
    expect(service.diagnostics().pending).toBe(2)
  })

  it('载体失败时降级：不抛错、不卡队列，下一条继续尝试', () => {
    const attempts: string[] = []
    let failFirst = true
    const service = new BannerService({
      logger: quietLogger(),
      present: (payload) => {
        attempts.push(payload.title)
        if (failFirst) {
          failFirst = false
          throw new Error('窗口销毁')
        }
        return true
      },
      hide: () => {},
    })
    const outcome = service.show({ title: '第一条', body: '' })
    expect(outcome.ok).toBe(true)
    expect(attempts).toEqual(['第一条'])
    expect(service.diagnostics().visible).toBe(false)

    // 第二条必须还能正常显示（失败的那条不留在队列里）
    expect(service.show({ title: '第二条', body: '' }).ok).toBe(true)
    expect(service.diagnostics().visible).toBe(true)
  })

  it('present 返回 false 也算失败（窗口没显示出来）', () => {
    const { service } = createHarness({ present: () => false })
    service.show({ title: '看不见', body: '' })
    expect(service.diagnostics()).toEqual({ visible: false, pending: 0, shownCount: 0 })
  })

  it('时长钳制在 2s–30s，标题 / 正文按上限截断且正文可空', () => {
    const { service, shown } = createHarness()
    service.show({ title: 'x'.repeat(300), body: '', durationMs: 10 })
    service.dismiss(shown[0]?.id ?? '')
    service.show({ title: 'y', body: 'z'.repeat(2000), durationMs: 999_999 })
    expect(shown[0]?.title.length).toBeLessThanOrEqual(120)
    expect(shown[0]?.durationMs).toBe(2000)
    expect(shown[0]?.body).toBe('')
    expect(shown[1]?.body.length).toBeLessThanOrEqual(800)
    expect(shown[1]?.durationMs).toBe(30_000)
  })

  it('空标题回落成「Aurora 提醒」，等级非法按 info', () => {
    const { service, shown } = createHarness()
    service.show({ title: '   ', body: '', level: 'bogus' as never })
    expect(shown[0]?.title).toBe('Aurora 提醒')
    expect(shown[0]?.level).toBe('info')
  })

  it('dispose 之后不再接受请求（应用退出路径）', () => {
    const { service, shown } = createHarness()
    service.dispose()
    const outcome = service.show({ title: '退出后', body: '' })
    expect(outcome.ok).toBe(false)
    expect(shown).toHaveLength(0)
  })

  it('超时兜底：没收到渲染层回执时按 durationMs + 宽限强制收尾', async () => {
    vi.useFakeTimers()
    try {
      const { service, hide } = createHarness({
        minDurationMs: 2_000,
        // 用户设置的停留时长（v38）：兜底判据跟着它走
        preferences: () => ({ sound: true, speak: false, volume: 1, durationMs: 2_000 }),
      })
      service.show({ title: '无人回执', body: '' })
      expect(hide).not.toHaveBeenCalled()
      // 兜底 = durationMs + 1500ms 宽限
      vi.advanceTimersByTime(3_600)
      expect(hide).toHaveBeenCalledTimes(1)
      expect(service.diagnostics().visible).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('分页上报：>1 页按共享公式延长兜底，且只认当前 id', () => {
    vi.useFakeTimers()
    try {
      const { service, hide } = createHarness({
        minDurationMs: 2_000,
        preferences: () => ({ sound: true, speak: false, volume: 1, durationMs: 2_000 }),
      })
      const outcome = service.show({ title: '分页', body: '长正文' })
      const id = outcome.id ?? ''
      // 3 页 → effective = max(2000, 3 × 2800) = 8400 → 兜底 8400 + 1500
      expect(service.reportPages(id, 3)).toBe(true)
      // 重复上报幂等
      expect(service.reportPages(id, 3)).toBe(true)
      // 错误 id / 非有限值 / 单页都不延长
      expect(service.reportPages('banner-other', 4)).toBe(false)
      expect(service.reportPages(id, Number.NaN)).toBe(false)
      expect(service.reportPages(id, 1)).toBe(false)
      // 原兜底（2000 + 1500）已过，但被延长了：不能收
      vi.advanceTimersByTime(3_600)
      expect(hide).not.toHaveBeenCalled()
      vi.advanceTimersByTime(6_400)
      expect(hide).toHaveBeenCalledTimes(1)
      expect(service.diagnostics().visible).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('分页上报超过 8 页时按 8 页钳制', () => {
    vi.useFakeTimers()
    try {
      const { service, hide } = createHarness({
        minDurationMs: 2_000,
        preferences: () => ({ sound: true, speak: false, volume: 1, durationMs: 2_000 }),
      })
      const id = service.show({ title: '超长', body: '很多页' }).id ?? ''
      expect(service.reportPages(id, 100)).toBe(true)
      // 8 × 2800 = 22400 → 兜底 22400 + 1500
      vi.advanceTimersByTime(23_800)
      expect(hide).not.toHaveBeenCalled()
      vi.advanceTimersByTime(200)
      expect(hide).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('带 sessionId 的提醒把会话写进载荷；没有时不带这个键（点卡片 = 关闭）', () => {
    const { service, shown } = createHarness()
    service.show({ title: '任务完成', body: '已完成', sessionId: 'main' })
    expect(shown[0]?.sessionId).toBe('main')
    expect(service.currentSessionId()).toBe('main')

    service.dismiss(shown[0]?.id ?? '')
    service.show({ title: '普通提醒', body: '' })
    expect(shown[1]?.sessionId).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(shown[1], 'sessionId')).toBe(false)
    expect(service.currentSessionId()).toBe('')
  })

  it('currentSessionId 只跟当前这一条：排队的那条不算', () => {
    const { service, shown } = createHarness()
    service.show({ title: '第一条', body: '', sessionId: 'first' })
    service.show({ title: '第二条', body: '', sessionId: 'second' })
    expect(service.currentSessionId()).toBe('first')
    service.dismiss(shown[0]?.id ?? '')
    expect(service.currentSessionId()).toBe('second')
  })
})

describe('BannerService · 进度卡（2026-12，docs/07 §2.2.3）', () => {
  it('不按停留时长自动关闭；更新复用同一张卡，结束后让位队列', () => {
    vi.useFakeTimers()
    try {
      const { service, shown, hide } = createHarness()
      const id = service.startProgress({
        title: '正在接收文件',
        body: '报告.pdf',
        progress: 12.6,
      })
      expect(id).toBeDefined()
      expect(shown).toHaveLength(1)
      expect(shown[0]).toMatchObject({
        kind: 'progress',
        title: '正在接收文件',
        body: '报告.pdf',
        progress: 13,
        durationMs: 0,
        speak: false,
        sound: false,
      })

      // 进度卡没有普通提醒的兜底定时器：放再久也不能自己消失
      vi.advanceTimersByTime(120_000)
      expect(hide).not.toHaveBeenCalled()
      expect(service.diagnostics().visible).toBe(true)

      // 更新刷新当前这张卡；进度值钳到 0–100
      expect(service.updateProgress(id!, { progress: 140, detail: '已保存' })).toBe(true)
      expect(shown).toHaveLength(2)
      expect(shown[1]).toMatchObject({ progress: 100, detail: '已保存' })

      expect(service.finishProgress(id!)).toBe(true)
      expect(hide).toHaveBeenCalledTimes(1)
      expect(service.diagnostics().visible).toBe(false)
      // 结束之后同一 id 的更新不再生效（插件据此停止轮询）
      expect(service.updateProgress(id!, { progress: 50 })).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('普通提醒优先：到达时收起进度卡，队列清空后恢复显示', () => {
    const { service, shown } = createHarness()
    const id = service.startProgress({ title: '长时间任务' })
    const notice = service.show({ title: '普通提醒', body: '先看这个' })
    expect(shown.map((item) => item.title)).toEqual(['长时间任务', '普通提醒'])
    expect(service.currentId()).toBe(notice.id)

    service.dismiss(notice.id ?? '')
    expect(service.currentId()).toBe(id)
    expect(shown.map((item) => item.title)).toEqual(['长时间任务', '普通提醒', '长时间任务'])
  })

  it('智慧提醒抑制期间创建也保留句柄；闸门放行后由更新恢复显示', () => {
    let verdict: 'deliver' | 'suppress' = 'suppress'
    const { service, shown } = createHarness({ smartGate: () => verdict })
    const id = service.startProgress({ title: '后台导出', body: '准备中' })
    expect(id).toBeDefined()
    expect(shown).toHaveLength(0)

    expect(service.updateProgress(id!, { progress: 10 })).toBe(true)
    expect(shown).toHaveLength(0)

    verdict = 'deliver'
    expect(service.updateProgress(id!, { progress: 20 })).toBe(true)
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ kind: 'progress', progress: 20 })
  })

  it('owner 隔离：只能更新 / 结束自己的卡；用户关闭后更新返回 false', () => {
    const { service, shown } = createHarness()
    const mine = service.startProgress({ title: 'A' }, { ownerId: 'p1' })
    const other = service.startProgress({ title: 'B' }, { ownerId: 'p2' })
    expect(mine).toBeDefined()
    expect(other).toBeDefined()
    // A 先插入且 updatedAt 相同，按插入序先展示
    expect(service.currentId()).toBe(mine)

    expect(service.updateProgress(other!, { progress: 1 }, 'p1')).toBe(false)
    expect(service.finishProgress(other!, 'p1')).toBe(false)

    service.finishProgressOwner('p1')
    expect(service.updateProgress(mine!, { progress: 1 })).toBe(false)
    // A 结束后 B 自动接上
    expect(service.currentId()).toBe(other)
    expect(shown.map((item) => item.title)).toEqual(['A', 'B'])

    expect(service.dismiss(other!)).toEqual({ dismissed: true, pending: 0 })
    expect(service.updateProgress(other!, { progress: 2 })).toBe(false)
  })
})
