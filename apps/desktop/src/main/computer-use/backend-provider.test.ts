import { describe, expect, it, vi } from 'vitest'
import type { ComputerUseBackend, ComputerUseBackendKind } from './backend.js'
import { ComputerUseBackendProvider } from './backend-provider.js'

function fakeBackend(
  kind: ComputerUseBackendKind,
  log?: string[],
  name: string = kind,
): ComputerUseBackend {
  const record = (op: string) => log?.push(`${name}:${op}`)
  return {
    kind,
    available: true,
    ensureReady: vi.fn(async () => {
      record('ensureReady')
      return { kind, ready: true }
    }),
    diagnose: vi.fn(async () => {
      record('diagnose')
      return { kind, ready: true }
    }),
    endSession: vi.fn(async () => {
      record('endSession')
    }),
    dispose: vi.fn(async () => {
      record('dispose')
    }),
    clearSession: vi.fn(),
    cursorGet: vi.fn(async () => ({ x: 0, y: 0 })),
    mouseMove: vi.fn(async (point: { x: number; y: number }) => point),
    click: vi.fn(async () => ({ delivery: 'foreground' as const })),
    drag: vi.fn(async () => ({ delivery: 'foreground' as const })),
    scroll: vi.fn(async () => ({ delivery: 'foreground' as const })),
    typeText: vi.fn(async () => ({ delivery: 'foreground' as const, chars: 0 })),
    hotkey: vi.fn(async () => ({ delivery: 'foreground' as const })),
    hitTest: vi.fn(async () => undefined),
    windowList: vi.fn(async () => []),
    windowActive: vi.fn(async () => null),
    windowInfo: vi.fn(async () => undefined),
    windowActivate: vi.fn(async () => ({ activated: true })),
    windowMove: vi.fn(async () => {
      throw new Error('unused')
    }),
    windowShow: vi.fn(async () => {
      throw new Error('unused')
    }),
    windowClose: vi.fn(async () => undefined),
    appLaunch: vi.fn(async () => ({ window: null })),
    uiTree: vi.fn(async () => ({ nodes: [], truncated: false })),
    uiFind: vi.fn(async () => ({ candidates: [] })),
    uiAction: vi.fn(async () => ({})),
  }
}

const logger = {
  info: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
}

describe('ComputerUseBackendProvider 后端选择 / 会话回收', () => {
  it('默认 powershell；select(cua) 懒创建并委托；不触发原生模块的创建直到显式 select', async () => {
    const log: string[] = []
    const powershell = fakeBackend('powershell', log)
    const cua = fakeBackend('cua', log)
    const createCua = vi.fn((_beforeReady: () => Promise<void>) => cua)
    const provider = new ComputerUseBackendProvider({ powershell, createCua, logger })
    expect(provider.kind).toBe('powershell')
    expect(createCua).not.toHaveBeenCalled()

    provider.select('powershell')
    expect(createCua).not.toHaveBeenCalled()
    expect(provider.kind).toBe('powershell')

    const active = provider.select('cua')
    expect(active).toBe(cua)
    expect(createCua).toHaveBeenCalledTimes(1)
    expect(provider.kind).toBe('cua')
    await provider.ensureReady()
    expect(cua.ensureReady).toHaveBeenCalled()
    await provider.click({
      point: { x: 1, y: 2 },
      target: {
        windowId: '1',
        title: '',
        className: '',
        pid: 1,
        exe: '',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        visible: true,
        minimized: false,
        maximized: false,
        foreground: true,
      },
      button: 'left',
      count: 1,
    })
    expect(cua.click).toHaveBeenCalled()

    await provider.dispose()
    expect(cua.dispose).toHaveBeenCalled()
    expect(powershell.dispose).toHaveBeenCalled()
  })

  it('finishSession 异步回收 Cua；下一次 select(cua) 新实例的 beforeReady 等上一轮清理完', async () => {
    const log: string[] = []
    const powershell = fakeBackend('powershell', log)
    const instances: Array<{ backend: ComputerUseBackend; beforeReady: () => Promise<void> }> = []
    const gate: Array<() => void> = []
    const createCua = (beforeReady: () => Promise<void>) => {
      const order = instances.length + 1
      const backend = fakeBackend('cua', log, `cua${order}`)
      backend.endSession = vi.fn(async () => {
        log.push(`cua${order}:endSession`)
        await new Promise<void>((resolve) => gate.push(resolve))
      })
      instances.push({ backend, beforeReady })
      return backend
    }
    const provider = new ComputerUseBackendProvider({ powershell, createCua, logger })
    provider.select('cua')
    expect(instances).toHaveLength(1)
    provider.finishSession()
    // finishSession 同步把 active 放回 powershell；旧实例正在等待异步 endSession
    expect(provider.kind).toBe('powershell')
    provider.select('cua')
    expect(instances).toHaveLength(2)
    expect(instances[1]!.beforeReady).toBeTypeOf('function')
    // 新实例的 beforeReady 必须被旧清理阻塞
    let readyResolved = false
    const waiting = instances[1]!.beforeReady().then(() => {
      readyResolved = true
    })
    await Promise.resolve()
    expect(readyResolved).toBe(false)
    expect(instances[0]!.backend.endSession).toHaveBeenCalledTimes(1)
    gate.shift()?.()
    await waiting
    expect(readyResolved).toBe(true)
    await provider.waitForCuaCleanup()
    expect(instances[0]!.backend.dispose).toHaveBeenCalledTimes(1)
  })

  it('diagnose 失败的 Cua 实例被退役，后续 select 重新创建（不复用失效实例）', async () => {
    const powershell = fakeBackend('powershell')
    const instances: ComputerUseBackend[] = []
    const createCua = vi.fn(() => {
      const backend = fakeBackend('cua')
      backend.diagnose = vi.fn(async () => ({ kind: 'cua' as const, ready: false }))
      instances.push(backend)
      return backend
    })
    const provider = new ComputerUseBackendProvider({ powershell, createCua, logger })
    provider.select('cua')
    const health = await provider.diagnose()
    expect(health.ready).toBe(false)
    expect(provider.kind).toBe('powershell')
    await provider.waitForCuaCleanup()
    expect(instances[0]!.dispose).toHaveBeenCalledTimes(1)
    provider.select('cua')
    expect(createCua).toHaveBeenCalledTimes(2)
    expect(instances).toHaveLength(2)
  })
})
