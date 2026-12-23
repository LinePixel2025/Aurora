import { describe, expect, it } from 'vitest'
import {
  WINDOW_RECLAIM_DELAY_MS,
  chatReclaimProbeSource,
  settingsReclaimProbeSource,
  shouldReclaimWindow,
} from './window-reclaim.js'

describe('window reclaim', () => {
  const base = {
    name: 'chat' as const,
    visible: false,
    loading: false,
    quitting: false,
    hiddenMs: WINDOW_RECLAIM_DELAY_MS + 1_000,
    probe: { ok: true, locationToken: 'main', busy: false },
  }

  it('只在隐藏、空闲、探针明确给出位置标记时允许回收', () => {
    expect(shouldReclaimWindow(base)).toBe(true)
    expect(shouldReclaimWindow({ ...base, name: 'settings' })).toBe(true)
    expect(shouldReclaimWindow({ ...base, visible: true })).toBe(false)
    expect(shouldReclaimWindow({ ...base, loading: true })).toBe(false)
    expect(shouldReclaimWindow({ ...base, quitting: true })).toBe(false)
    expect(shouldReclaimWindow({ ...base, hiddenMs: 1_000 })).toBe(false)
    expect(shouldReclaimWindow({ ...base, probe: undefined })).toBe(false)
    expect(
      shouldReclaimWindow({
        ...base,
        probe: { ok: false, locationToken: 'main', busy: false },
      }),
    ).toBe(false)
    expect(
      shouldReclaimWindow({
        ...base,
        probe: { ok: true, locationToken: 'main', busy: true },
      }),
    ).toBe(false)
    expect(
      shouldReclaimWindow({ ...base, probe: { ok: true, locationToken: '', busy: false } }),
    ).toBe(false)
  })

  it('探针脚本不包含反引号或反斜杠正则，且对话探针在桥缺失时拒绝回收', () => {
    expect(settingsReclaimProbeSource()).not.toContain('`')
    expect(chatReclaimProbeSource()).not.toContain('`')
    expect(chatReclaimProbeSource()).toContain('busy: true')
  })
})
