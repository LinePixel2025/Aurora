import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  QUIET_HINT_PREVIEW_TEXT,
  QuietHintSession,
  type QuietHintSessionPort,
} from './quiet-hint-session.js'

function makePort() {
  return {
    present: vi.fn(),
    clear: vi.fn(),
    hide: vi.fn(),
    setInteractive: vi.fn(),
  } satisfies QuietHintSessionPort
}

describe('QuietHintSession', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('默认 120 秒后进入离场态并在 680ms 后隐藏原生窗', () => {
    const port = makePort()
    const session = new QuietHintSession(port)
    expect(session.show('整理今天的电路笔记')).toBe(true)
    expect(port.present).toHaveBeenCalledWith('整理今天的电路笔记')
    expect(port.setInteractive).toHaveBeenLastCalledWith(false)

    vi.advanceTimersByTime(120_000)
    expect(port.clear).toHaveBeenCalledTimes(1)
    expect(port.hide).not.toHaveBeenCalled()
    expect(port.setInteractive).toHaveBeenLastCalledWith(false)

    vi.advanceTimersByTime(680)
    expect(port.hide).toHaveBeenCalledTimes(1)
  })

  it('悬停暂停过期计时，移开后重新计满 120 秒并切换原生穿透', () => {
    const port = makePort()
    const session = new QuietHintSession(port)
    session.show('要不要把刚才的思路落成任务？')
    vi.advanceTimersByTime(119_000)

    expect(session.setInteractive(true)).toBe(true)
    expect(port.setInteractive).toHaveBeenLastCalledWith(true)
    vi.advanceTimersByTime(600_000)
    expect(port.clear).not.toHaveBeenCalled()

    session.setInteractive(false)
    expect(port.setInteractive).toHaveBeenLastCalledWith(false)
    vi.advanceTimersByTime(119_999)
    expect(port.clear).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(port.clear).toHaveBeenCalledTimes(1)
  })

  it('离场期间收到新建议会取消旧隐藏定时器', () => {
    const port = makePort()
    const session = new QuietHintSession(port)
    session.show('第一条建议')
    session.dismiss()
    vi.advanceTimersByTime(200)
    session.show('第二条建议')
    vi.advanceTimersByTime(1_000)

    expect(port.hide).not.toHaveBeenCalled()
    expect(port.present).toHaveBeenLastCalledWith('第二条建议')
  })

  it('拒绝空白 / 超长内容；未展示时交互请求保持穿透', () => {
    const port = makePort()
    const session = new QuietHintSession(port)
    expect(session.show('   ')).toBe(false)
    expect(session.show('x'.repeat(301))).toBe(false)
    expect(session.setInteractive(true)).toBe(false)
    expect(port.present).not.toHaveBeenCalled()
    expect(port.setInteractive).toHaveBeenLastCalledWith(false)
  })

  it('setDurationMs 热更新正在展示的卡片时长，悬停时不重排计时', () => {
    const port = makePort()
    const session = new QuietHintSession(port)
    session.show('第一条建议')
    vi.advanceTimersByTime(20_000)

    session.setDurationMs(60_000)
    vi.advanceTimersByTime(59_999)
    expect(port.clear).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(port.clear).toHaveBeenCalledTimes(1)

    session.show('第二条建议')
    session.setInteractive(true)
    session.setDurationMs(30_000)
    vi.advanceTimersByTime(120_000)
    expect(port.clear).toHaveBeenCalledTimes(1)
  })

  it('preview 不要求外部先开启开关，直接投递示例文本', () => {
    const port = makePort()
    const session = new QuietHintSession(port)
    expect(session.preview()).toBe(true)
    expect(port.present).toHaveBeenCalledWith(QUIET_HINT_PREVIEW_TEXT)
    session.dispose()
    expect(session.preview()).toBe(false)
  })
})
