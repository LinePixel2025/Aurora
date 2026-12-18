import { describe, expect, it, vi } from 'vitest'
import { createMemoryLogger } from '@aurora/shared'
import type { UpdateState } from '@aurora/shared'
import {
  UpdateService,
  describeUpdateError,
  normalizeReleaseNotes,
  parseCenterReleaseMetadata,
  resolveUpdateFeed,
  RELEASE_NOTES_MAX,
  type UpdaterPort,
} from './updater.js'

interface FakePortOptions {
  supported?: boolean
  checkResult?: { version: string; releaseNotes?: string; releaseDate?: string } | null
  checkError?: unknown
  downloadError?: unknown
  feed?: string
}

function createFakePort(options: FakePortOptions = {}) {
  const state = {
    checkCalls: 0,
    downloadCalls: 0,
    installCalls: 0,
    progressListeners: new Set<
      (progress: { percent: number; transferred: number; total: number }) => void
    >(),
  }
  const port: UpdaterPort = {
    isSupported: () => options.supported ?? true,
    describeFeed: () => options.feed ?? 'Aurora Center',
    async checkForUpdates() {
      state.checkCalls += 1
      if (options.checkError !== undefined) throw options.checkError
      return options.checkResult ?? null
    },
    async downloadUpdate() {
      state.downloadCalls += 1
      if (options.downloadError !== undefined) throw options.downloadError
      // 模拟真实进度回调
      for (const listener of state.progressListeners) {
        listener({ percent: 42.4, transferred: 424, total: 1000 })
      }
    },
    quitAndInstall() {
      state.installCalls += 1
    },
    onDownloadProgress(listener) {
      state.progressListeners.add(listener)
      return () => state.progressListeners.delete(listener)
    },
  }
  return { port, state }
}

function createService(options: FakePortOptions & { autoCheckDelayMs?: number } = {}) {
  const { port, state } = createFakePort(options)
  const logger = createMemoryLogger()
  const service = new UpdateService({
    port,
    currentVersion: '0.3.0',
    logger,
    autoCheckDelayMs: options.autoCheckDelayMs ?? 0,
  })
  return { service, port, state, logger }
}

describe('UpdateService 状态机', () => {
  it('未打包（不支持自动更新）时为 disabled 且不发请求', async () => {
    const { service } = createService({ supported: false })
    expect(service.getState()).toMatchObject({ status: 'disabled', enabled: false })
    await service.check()
    expect(service.getState().status).toBe('disabled')
  })

  it('检查到新版本 → available，带可用版本与检查时间', async () => {
    const { service, state } = createService({ checkResult: { version: '0.4.0' } })
    const next = await service.check()
    expect(next).toMatchObject({
      status: 'available',
      availableVersion: '0.4.0',
      currentVersion: '0.3.0',
      enabled: true,
      autoCheckEnabled: true,
      feed: 'Aurora Center',
    })
    expect(next.checkedAt).toBeDefined()
    expect(state.checkCalls).toBe(1)
  })

  it('已是最新 → up-to-date', async () => {
    const { service } = createService({ checkResult: null })
    expect((await service.check()).status).toBe('up-to-date')
  })

  it('下载 → downloading 进度 → downloaded', async () => {
    const { service, state } = createService({ checkResult: { version: '0.4.0' } })
    await service.check()
    const next = await service.download()
    expect(next).toMatchObject({ status: 'downloaded', progressPercent: 100 })
    expect(state.downloadCalls).toBe(1)
  })

  it('下载过程中的进度事件被转换成百分比', async () => {
    const { service } = createService({ checkResult: { version: '0.4.0' } })
    const seen: number[] = []
    service.onStateChanged((snapshot) => {
      if (snapshot.status === 'downloading') seen.push(snapshot.progressPercent ?? -1)
    })
    await service.check()
    await service.download()
    expect(seen).toContain(42)
  })

  it('未检查到新版本时不允许下载', async () => {
    const { service, state } = createService({ checkResult: null })
    await service.check()
    await service.download()
    expect(state.downloadCalls).toBe(0)
    expect(service.getState().status).toBe('up-to-date')
  })

  it('检查失败 → error 且带人话说明；网络错误可识别', async () => {
    const { service } = createService({
      checkError: new Error('getaddrinfo ENOTFOUND github.com'),
    })
    const next = await service.check()
    expect(next.status).toBe('error')
    expect(next.error).toContain('无法连接 Aurora Center')
  })

  it('静默自动检查失败时只记 warn，不打断启动', async () => {
    // 关键顺序：**必须先装假定时器，再构造服务**。
    // `UpdateService` 在构造时就把 `setTimeout` 抓进 `setTimeoutImpl`，
    // 若先构造再 useFakeTimers，服务持有的是真实定时器 —— 假定时器推进不到它，
    // 只能赌真实 1ms 定时器抢在断言前跑完，于是这条断言会在负载高时随机失败。
    vi.useFakeTimers()
    try {
      const { service, logger } = createService({
        checkError: new Error('ENOTFOUND'),
        autoCheckDelayMs: 1,
      })
      service.scheduleAutoCheck()
      // 自动检查是 fire-and-forget：触发定时器后还要让 `checkForUpdates()` 的
      // Promise 落地（catch → fail → 写日志）才会留下 warn。
      await vi.advanceTimersByTimeAsync(10)
      expect(
        logger.entries.some((line) => line.includes('[warn]') && line.includes('更新失败')),
      ).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('只允许在 downloaded 状态安装，安装后调用 quitAndInstall', async () => {
    const { service, state } = createService({ checkResult: { version: '0.4.0' } })
    expect(service.install()).toBe(false)
    await service.check()
    expect(service.install()).toBe(false) // available 还不能装
    await service.download()
    expect(service.install()).toBe(true)
    expect(state.installCalls).toBe(1)
  })

  it('状态变化会广播快照（不会泄漏内部引用）', async () => {
    const { service } = createService({ checkResult: { version: '0.4.0' } })
    const snapshots: UpdateState[] = []
    service.onStateChanged((snapshot) => snapshots.push(snapshot))
    await service.check()
    expect(snapshots.map((item) => item.status)).toEqual(['checking', 'available'])
    snapshots[0]!.status = 'error'
    expect(service.getState().status).toBe('available')
  })

  it('busy 期间重复 check 被忽略（不并发请求）', async () => {
    let release: (() => void) | undefined
    const { port, state } = createFakePort()
    port.checkForUpdates = async () => {
      state.checkCalls += 1
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return { version: '0.4.0' }
    }
    const service = new UpdateService({ port, currentVersion: '0.3.0', autoCheckDelayMs: 0 })
    const first = service.check()
    await service.check()
    expect(state.checkCalls).toBe(1)
    release?.()
    await first
    expect(service.getState().status).toBe('available')
  })

  it('dispose 清理定时器与进度订阅', () => {
    const { port, state } = createFakePort()
    const service = new UpdateService({ port, currentVersion: '0.3.0', autoCheckDelayMs: 1000 })
    service.scheduleAutoCheck()
    service.dispose()
    expect(state.progressListeners.size).toBe(0)
  })
})

describe('更新源选择', () => {
  it('只使用 Center 更新源；调试覆盖是唯一优先级更高且不附带回退的来源', () => {
    expect(resolveUpdateFeed('', 'http://center.example/api/updates')).toBe(
      'http://center.example/api/updates',
    )
    expect(resolveUpdateFeed('  ', 'http://center.example/api/updates')).toBe(
      'http://center.example/api/updates',
    )
    expect(resolveUpdateFeed('http://127.0.0.1:9000/updates', 'http://center.example')).toBe(
      'http://127.0.0.1:9000/updates',
    )
    expect(resolveUpdateFeed('', '')).toBe('')
  })
})

describe('Center 当前发布记录解析', () => {
  it('版本匹配时取说明与发布时间，超长说明截断、非法形状回落 undefined', () => {
    const parsed = parseCenterReleaseMetadata({
      current: {
        version: '1.2.3',
        releaseNotes: '  ## 本次更新\r\n- 来自 Center  ',
        publishedAt: '2026-12-18T00:00:00.000Z',
      },
    })
    expect(parsed).toEqual({
      version: '1.2.3',
      releaseNotes: '## 本次更新\n- 来自 Center',
      publishedAt: '2026-12-18T00:00:00.000Z',
    })
    expect(parseCenterReleaseMetadata({ current: null })).toBeUndefined()
    expect(parseCenterReleaseMetadata({ current: { version: '' } })).toBeUndefined()
    const long = parseCenterReleaseMetadata({
      current: { version: '1.2.4', releaseNotes: 'x'.repeat(RELEASE_NOTES_MAX + 5) },
    })
    expect(long?.releaseNotes?.endsWith('（更新说明过长，已截断）')).toBe(true)
  })
})

describe('自动更新开关', () => {
  it('关闭时不安排启动检查；手动 check 仍可执行', async () => {
    vi.useFakeTimers()
    try {
      const { port, state } = createFakePort({ checkResult: { version: '0.4.0' } })
      const service = new UpdateService({
        port,
        currentVersion: '0.3.0',
        autoCheckDelayMs: 10,
        autoCheckEnabled: false,
      })
      expect(service.getState().autoCheckEnabled).toBe(false)
      service.scheduleAutoCheck()
      await vi.advanceTimersByTimeAsync(50)
      expect(state.checkCalls).toBe(0)
      await service.check()
      expect(state.checkCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('关闭取消待触发的定时器；不撤下已发现的新版本', async () => {
    vi.useFakeTimers()
    try {
      const { port, state } = createFakePort({ checkResult: { version: '0.4.0' } })
      const service = new UpdateService({ port, currentVersion: '0.3.0', autoCheckDelayMs: 10 })
      service.scheduleAutoCheck()
      service.setAutoCheckEnabled(false)
      await vi.advanceTimersByTimeAsync(50)
      expect(state.checkCalls).toBe(0)
      await service.check()
      const next = service.setAutoCheckEnabled(false)
      expect(next.status).toBe('available')
      expect(next.autoCheckEnabled).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('在途检查不被关闭中止；本次启动已触发过自动检查后再次开启不重排', async () => {
    vi.useFakeTimers()
    try {
      let release: ((value: { version: string }) => void) | undefined
      const { port, state } = createFakePort()
      port.checkForUpdates = () => {
        state.checkCalls += 1
        return new Promise<{ version: string }>((resolve) => {
          release = resolve
        })
      }
      const service = new UpdateService({ port, currentVersion: '0.3.0', autoCheckDelayMs: 10 })
      service.scheduleAutoCheck()
      await vi.advanceTimersByTimeAsync(10)
      expect(state.checkCalls).toBe(1)
      service.setAutoCheckEnabled(false)
      expect(service.getState().status).toBe('checking')
      release?.({ version: '0.4.0' })
      await vi.runAllTimersAsync()
      expect(service.getState().status).toBe('available')
      expect(service.getState().autoCheckEnabled).toBe(false)
      service.setAutoCheckEnabled(true)
      await vi.advanceTimersByTimeAsync(50)
      expect(state.checkCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('定时器尚未触发时关闭再开启会重新安排一次检查', async () => {
    vi.useFakeTimers()
    try {
      const { port, state } = createFakePort({ checkResult: null })
      const service = new UpdateService({ port, currentVersion: '0.3.0', autoCheckDelayMs: 10 })
      service.scheduleAutoCheck()
      service.setAutoCheckEnabled(false)
      service.setAutoCheckEnabled(true)
      await vi.advanceTimersByTimeAsync(10)
      expect(state.checkCalls).toBe(1)
      expect(service.getState().status).toBe('up-to-date')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('describeUpdateError', () => {
  it('识别网络 / 清单缺失 / 校验失败三类常见错误，文案指向 Center', () => {
    expect(describeUpdateError(new Error('ETIMEDOUT'))).toContain('Aurora Center')
    expect(describeUpdateError(new Error('Cannot find latest.yml'))).toContain('Aurora Center')
    expect(describeUpdateError(new Error('Cannot find latest.yml'))).toContain('尚无可用发行版')
    expect(describeUpdateError(new Error('sha512 checksum mismatch'))).toContain('校验失败')
    expect(describeUpdateError(new Error('something else'))).toContain('something else')
  })
})

describe('更新说明（releaseNotes）', () => {
  it('string 直取并 trim；空白说明按无说明处理', () => {
    expect(normalizeReleaseNotes('  ## 更新\n- 内容  ', '1.0.0')).toBe('## 更新\n- 内容')
    expect(normalizeReleaseNotes('   ', '1.0.0')).toBeUndefined()
    expect(normalizeReleaseNotes(undefined, '1.0.0')).toBeUndefined()
    expect(normalizeReleaseNotes({ note: 'x' }, '1.0.0')).toBeUndefined()
  })

  it('数组优先取匹配版本，其次取最后一条', () => {
    const notes = [
      { version: '0.9.0', note: '旧版说明' },
      { version: '1.0.0', note: '新版说明' },
    ]
    expect(normalizeReleaseNotes(notes, '1.0.0')).toBe('新版说明')
    expect(normalizeReleaseNotes(notes, '9.9.9')).toBe('新版说明')
    expect(normalizeReleaseNotes([{ version: '1.0.0' }], '1.0.0')).toBeUndefined()
  })

  it('超长说明截断并标注', () => {
    const long = 'a'.repeat(RELEASE_NOTES_MAX + 50)
    const normalized = normalizeReleaseNotes(long, '1.0.0') ?? ''
    expect(normalized.length).toBeLessThan(long.length)
    expect(normalized.endsWith('（更新说明过长，已截断）')).toBe(true)
  })

  it('available 透传说明与日期；转为 up-to-date 时清空', async () => {
    const { port } = createFakePort()
    port.checkForUpdates = async () => ({
      version: '0.4.0',
      releaseNotes: '## 本版更新\n- 弹窗显示更新内容',
      releaseDate: '2026-12-01T00:00:00.000Z',
    })
    const service = new UpdateService({ port, currentVersion: '0.3.0', autoCheckDelayMs: 0 })
    let next = await service.check()
    expect(next.status).toBe('available')
    expect(next.releaseNotes).toContain('弹窗显示更新内容')
    expect(next.releaseDate).toBe('2026-12-01T00:00:00.000Z')

    port.checkForUpdates = async () => null
    next = await service.check()
    expect(next.status).toBe('up-to-date')
    expect(next.releaseNotes).toBeUndefined()
    expect(next.releaseDate).toBeUndefined()
    expect(next.availableVersion).toBeUndefined()
  })
})
