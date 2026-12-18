import { describe, expect, it, vi } from 'vitest'
import type { BackendWindowInfo } from './backend.js'
import { HostCommandError, type ComputerUseInputHost } from './input-host.js'
import { PowerShellBackend } from './powershell-backend.js'

const WIN: BackendWindowInfo = {
  windowId: '1001',
  title: '测试窗口',
  className: 'TestWindow',
  pid: 4242,
  exe: 'testapp.exe',
  bounds: { x: 10, y: 20, width: 800, height: 600 },
  visible: true,
  minimized: false,
  maximized: false,
  foreground: true,
}

class FakeHost {
  calls: Array<{ op: string; payload: Record<string, unknown> }> = []
  responses: Record<string, unknown> = {}
  ensureReady = vi.fn(async () => ({ powershell: '7.6.11', uia: true }))
  diagnose = vi.fn(async () => ({ powershell: '7.6.11', uia: true }))
  stop = vi.fn(async () => undefined)
  request = vi.fn(async (op: string, payload: Record<string, unknown> = {}) => {
    this.calls.push({ op, payload })
    const configured = this.responses[op]
    if (configured instanceof Error) throw configured
    if (configured !== undefined) return configured
    switch (op) {
      case 'cursor_get':
        return { x: 100, y: 200 }
      case 'mouse_move':
        return { x: payload['x'], y: payload['y'] }
      case 'mouse_click':
        return { x: payload['x'] ?? 0, y: payload['y'] ?? 0 }
      case 'key_type':
        return { chars: String(payload['text'] ?? '').length }
      case 'window_list':
        return { windows: [WIN] }
      case 'window_info':
      case 'hit_test':
      case 'window_move':
      case 'window_show':
        return WIN
      case 'window_active':
        return WIN
      case 'window_activate':
        return { activated: true, message: '' }
      case 'app_launch':
        return { pid: 99, process: 'a.exe', window: null }
      case 'system_info':
        return { powershell: '7.6.11', uia: true }
      case 'ui_tree':
        return { nodes: [{ path: '0/1', role: 'Button', name: '保存' }], truncated: false }
      case 'ui_find':
        return { candidates: [{ path: '0/1', role: 'Button', name: '保存' }] }
      case 'ui_action':
        return { path: payload['path'], role: 'Button', name: '保存', automationId: '' }
      default:
        return { ok: true }
    }
  })
}

function makeBackend() {
  const host = new FakeHost()
  const backend = new PowerShellBackend(host as unknown as ComputerUseInputHost)
  return { host, backend }
}

describe('PowerShellBackend 1:1 包装现有宿主 op', () => {
  it('健康 / 诊断 / 停止', async () => {
    const { host, backend } = makeBackend()
    expect(backend.kind).toBe('powershell')
    await expect(backend.ensureReady()).resolves.toMatchObject({
      kind: 'powershell',
      ready: true,
      version: '7.6.11',
      uia: true,
    })
    await expect(backend.diagnose()).resolves.toMatchObject({ ready: true, version: '7.6.11' })
    await backend.endSession()
    expect(host.calls).toHaveLength(0)
    await backend.dispose()
    expect(host.stop).toHaveBeenCalledTimes(1)
  })

  it('cursorGet / mouseMove（含落点回执校验与 0ms 重试）', async () => {
    const { host, backend } = makeBackend()
    await expect(backend.cursorGet()).resolves.toEqual({ x: 100, y: 200 })
    await expect(backend.mouseMove({ x: 10.4, y: 20.6 }, 160)).resolves.toEqual({ x: 10, y: 21 })
    expect(host.calls[0]).toEqual({ op: 'cursor_get', payload: {} })
    expect(host.calls[1]).toEqual({
      op: 'mouse_move',
      payload: { x: 10, y: 21, durationMs: 160 },
    })

    // 第一次落点偏差 >2px → 第二次 durationMs:0 瞬移并校验
    let moveCount = 0
    host.request.mockImplementation(async (op: string, payload: Record<string, unknown> = {}) => {
      host.calls.push({ op, payload })
      if (op === 'mouse_move') {
        moveCount += 1
        if (moveCount === 1) return { x: 999, y: 999 }
        return { x: payload['x'], y: payload['y'] }
      }
      return { ok: true }
    })
    await expect(backend.mouseMove({ x: 5, y: 6 }, 160)).resolves.toEqual({ x: 5, y: 6 })
    const moves = host.calls.filter((call) => call.op === 'mouse_move')
    expect(moves.map((call) => call.payload['durationMs'])).toEqual([160, 160, 0])

    host.request.mockResolvedValue({ x: 999, y: 999 })
    await expect(backend.mouseMove({ x: 5, y: 6 }, 0)).rejects.toThrow('指针没有落到目标位置')
  })

  it('click：先瞬移指针 → key_down 修饰键 → mouse_click → 逆序 key_up；回执不带 effect/note', async () => {
    const { host, backend } = makeBackend()
    const outcome = await backend.click({
      point: { x: 200, y: 300 },
      target: WIN,
      button: 'left',
      count: 2,
      modifiers: ['ctrl', 'shift'],
    })
    expect(host.calls.map((call) => call.op)).toEqual([
      'mouse_move',
      'key_down',
      'key_down',
      'mouse_click',
      'key_up',
      'key_up',
    ])
    expect(host.calls[0]!.payload).toEqual({ x: 200, y: 300, durationMs: 0 })
    expect(host.calls[1]!.payload).toEqual({ key: 'ctrl' })
    expect(host.calls[2]!.payload).toEqual({ key: 'shift' })
    expect(host.calls[3]!.payload).toEqual({ button: 'left', count: 2 })
    expect(host.calls[4]!.payload).toEqual({ key: 'shift' })
    expect(host.calls[5]!.payload).toEqual({ key: 'ctrl' })
    expect(outcome).toEqual({ delivery: 'foreground' })
    expect(outcome.effect).toBeUndefined()
    expect(outcome.note).toBeUndefined()
  })

  it('click 任一步抛错也会释放已按下的修饰键', async () => {
    const { host, backend } = makeBackend()
    host.responses['mouse_click'] = new HostCommandError('INPUT_BLOCKED', 'blocked')
    await expect(
      backend.click({
        point: { x: 1, y: 2 },
        target: WIN,
        button: 'left',
        count: 1,
        modifiers: ['alt'],
      }),
    ).rejects.toThrow('blocked')
    expect(host.calls.filter((call) => call.op === 'key_up').map((call) => call.payload)).toEqual([
      { key: 'alt' },
    ])
  })

  it('drag / scroll / typeText / hotkey 的 payload 与旧端口一致', async () => {
    const { host, backend } = makeBackend()
    await backend.drag({
      from: { x: 10.4, y: 20.6 },
      to: { x: 110.5, y: 220.4 },
      target: WIN,
      button: 'right',
      durationMs: 320,
    })
    expect(host.calls[0]).toEqual({ op: 'mouse_move', payload: { x: 10, y: 21, durationMs: 0 } })
    expect(host.calls[1]).toEqual({
      op: 'mouse_drag',
      payload: { x: 10, y: 21, toX: 111, toY: 220, button: 'right', durationMs: 320 },
    })
    expect(host.calls[1]!.payload).not.toHaveProperty('modifiers')

    host.calls = []
    await backend.scroll({
      at: { x: 50, y: 60 },
      target: WIN,
      dx: 1,
      dy: -2,
      positionPointer: true,
    })
    expect(host.calls.map((call) => call.op)).toEqual(['mouse_move', 'mouse_scroll'])
    expect(host.calls[1]!.payload).toEqual({ dx: 1, dy: -2 })

    host.calls = []
    await backend.scroll({ at: { x: 50, y: 60 }, target: WIN, dx: 0, dy: 3 })
    expect(host.calls.map((call) => call.op)).toEqual(['mouse_scroll'])

    host.calls = []
    const typed = await backend.typeText({ text: 'abc', submit: true, delayMs: 5, target: WIN })
    expect(host.calls[0]).toEqual({
      op: 'key_type',
      payload: { text: 'abc', submit: true, delayMs: 5 },
    })
    expect(typed).toEqual({ delivery: 'foreground', chars: 3 })

    host.calls = []
    await backend.hotkey({ keys: ['ctrl', 'c'], target: WIN })
    expect(host.calls[0]).toEqual({ op: 'key_chord', payload: { keys: ['ctrl', 'c'] } })
  })

  it('窗口 / 启动 / UIA / 守卫探针 op 映射', async () => {
    const { host, backend } = makeBackend()
    await expect(backend.windowList()).resolves.toEqual([WIN])
    expect(host.calls.at(-1)).toEqual({ op: 'window_list', payload: {} })
    await expect(backend.windowActive()).resolves.toEqual(WIN)
    expect(host.calls.at(-1)).toEqual({ op: 'window_active', payload: {} })
    await expect(backend.windowInfo('1001')).resolves.toEqual(WIN)
    expect(host.calls.at(-1)).toEqual({ op: 'window_info', payload: { windowId: '1001' } })
    await expect(backend.windowActivate('1001')).resolves.toEqual({ activated: true, message: '' })
    expect(host.calls.at(-1)).toEqual({ op: 'window_activate', payload: { windowId: '1001' } })
    await backend.windowMove({ windowId: '1001', x: 1, y: 2, width: 3, height: 4 })
    expect(host.calls.at(-1)).toEqual({
      op: 'window_move',
      payload: { windowId: '1001', x: 1, y: 2, width: 3, height: 4 },
    })
    await backend.windowShow('1001', 'maximize')
    expect(host.calls.at(-1)).toEqual({
      op: 'window_show',
      payload: { windowId: '1001', state: 'maximize' },
    })
    await backend.windowClose('1001')
    expect(host.calls.at(-1)).toEqual({ op: 'window_close', payload: { windowId: '1001' } })
    await backend.appLaunch('C:\\a.exe', ['--x'])
    expect(host.calls.at(-1)).toEqual({
      op: 'app_launch',
      payload: { command: 'C:\\a.exe', args: ['--x'] },
    })
    await expect(backend.uiTree('1001', { maxDepth: 4, maxNodes: 50 })).resolves.toMatchObject({
      truncated: false,
    })
    expect(host.calls.at(-1)).toEqual({
      op: 'ui_tree',
      payload: { windowId: '1001', maxDepth: 4, maxNodes: 50 },
    })
    await expect(
      backend.uiFind('1001', { nameContains: '保存', role: 'Button' }),
    ).resolves.toMatchObject({
      candidates: [{ path: '0/1' }],
    })
    expect(host.calls.at(-1)).toEqual({
      op: 'ui_find',
      payload: { windowId: '1001', nameContains: '保存', role: 'Button' },
    })
    const action = await backend.uiAction('1001', { path: '0/1', action: 'invoke', value: 'x' })
    expect(action.node).toMatchObject({ path: '0/1', name: '保存' })
    expect(action.outcome).toBeUndefined()
    expect(host.calls.at(-1)).toEqual({
      op: 'ui_action',
      payload: { windowId: '1001', path: '0/1', action: 'invoke', value: 'x' },
    })

    await expect(backend.systemInfo()).resolves.toEqual({ powershell: '7.6.11', uia: true })
    expect(host.calls.at(-1)).toEqual({ op: 'system_info', payload: {} })
    await expect(backend.hitTest({ x: 9.6, y: 8.4 })).resolves.toEqual(WIN)
    expect(host.calls.at(-1)).toEqual({ op: 'hit_test', payload: { x: 10, y: 8 } })
    await backend.releaseAll()
    expect(host.calls.at(-1)).toEqual({ op: 'release_all', payload: {} })
  })

  it('windowActive 在 window_active 失败时回落 window_list 的 foreground 项', async () => {
    const { host, backend } = makeBackend()
    host.responses['window_active'] = new HostCommandError('HOST_COMMAND_FAILED', 'boom')
    host.responses['window_list'] = { windows: [{ ...WIN, foreground: false }, WIN] }
    await expect(backend.windowActive()).resolves.toEqual(WIN)
  })

  it('windowInfo 查不到返回 undefined（旧端口吞掉异常语义）', async () => {
    const { host, backend } = makeBackend()
    host.responses['window_info'] = new HostCommandError('WINDOW_NOT_FOUND', 'not found')
    await expect(backend.windowInfo('x')).resolves.toBeUndefined()
  })
})
