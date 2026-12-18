import { describe, expect, it, vi } from 'vitest'
import type { BackendClickRequest, BackendWindowInfo, ComputerUseGuardProbe } from './backend.js'
import { CuaBackend, CuaBackendError, type CuaDriverClient } from './cua-backend.js'
import {
  CUA_REQUIRED_TOOL_PROPERTIES,
  type CuaHandshakeMetadata,
  type CuaToolResultLike,
} from './cua-tool-map.js'

const SESSION = 'aurora-test-session'

function toolCatalogJson(): string {
  return JSON.stringify({
    tools: Object.entries(CUA_REQUIRED_TOOL_PROPERTIES).map(([name, properties]) => ({
      name,
      inputSchema: { properties: Object.fromEntries(properties.map((p) => [p, {}])) },
    })),
  })
}

function ok(structured: Record<string, unknown>, text = 'ok'): CuaToolResultLike {
  return {
    text,
    images: [],
    structuredJson: JSON.stringify(structured),
    isError: false,
    degraded: false,
  }
}

function refused(code: string, extra: Record<string, unknown> = {}): CuaToolResultLike {
  return {
    text: code,
    images: [],
    structuredJson: JSON.stringify({ code, effect: 'refused', ...extra }),
    isError: true,
    errorCode: code,
    degraded: false,
  }
}

function backgroundUnavailable(): CuaToolResultLike {
  return refused('background_unavailable', {
    event_kind: 'text_input',
    escalation: { recommended: 'foreground', reason: 'route_unavailable' },
  })
}

/** 真实 0.76.2 的过期 token 文案（无 structured code，isError=true）。 */
function elementTokenStale(): CuaToolResultLike {
  return {
    text: 'element_token is stale or unknown; call get_window_state again to refresh (a current token names its own pid); current snapshots for pid 4242: s00000002 (window 1001)',
    images: [],
    structuredJson: JSON.stringify({ effect: 'refused' }),
    isError: true,
    degraded: false,
  }
}

type Handler = (
  name: string,
  args: Record<string, unknown>,
) => CuaToolResultLike | Promise<CuaToolResultLike> | undefined

type ResolvedHandler = (
  name: string,
  args: Record<string, unknown>,
) => CuaToolResultLike | Promise<CuaToolResultLike>

class FakeCuaDriver implements CuaDriverClient {
  metadataResult: CuaHandshakeMetadata = {
    driverVersion: '0.76.2',
    contractVersion: '0.9.0',
    embedded: true,
  }
  toolsJson = toolCatalogJson()
  metadataCalls = 0
  listToolsCalls = 0
  startSessionCalls: Array<{ session?: string }> = []
  endSessionCalls: Array<{ session: string }> = []
  cursorEnabledCalls: Array<{ session: string; enabled: boolean }> = []
  shutdownCalls = 0
  destroyCalls = 0
  order: string[] = []
  calls: Array<{ name: string; args: Record<string, unknown> }> = []
  handler: ResolvedHandler = () => ok({ effect: 'confirmed' })

  async metadata(): Promise<CuaHandshakeMetadata> {
    this.metadataCalls += 1
    this.order.push('metadata')
    return this.metadataResult
  }
  async listToolsJson(): Promise<string> {
    this.listToolsCalls += 1
    this.order.push('listToolsJson')
    return this.toolsJson
  }
  async startSession(input: { session?: string }): Promise<unknown> {
    this.startSessionCalls.push(input)
    this.order.push('startSession')
    return { active: true }
  }
  async endSession(input: { session: string }): Promise<unknown> {
    this.endSessionCalls.push(input)
    this.order.push('endSession')
    return { active: false }
  }
  async setAgentCursorEnabled(input: {
    session: string
    enabled: boolean
  }): Promise<CuaToolResultLike> {
    this.cursorEnabledCalls.push(input)
    this.order.push('setAgentCursorEnabled')
    return ok({ enabled: input.enabled, session: input.session })
  }
  async callTool(name: string, argumentsJson: string): Promise<CuaToolResultLike> {
    const args = JSON.parse(argumentsJson) as Record<string, unknown>
    this.calls.push({ name, args })
    this.order.push(`call:${name}:${String(args['delivery_mode'] ?? '')}`)
    const response = await this.handler(name, args)
    return response
  }
  async shutdown(): Promise<void> {
    this.shutdownCalls += 1
    this.order.push('shutdown')
  }
  uniffiDestroy(): void {
    this.destroyCalls += 1
    this.order.push('uniffiDestroy')
  }
}

const WIN: BackendWindowInfo = {
  windowId: '1001',
  title: '测试窗口',
  className: 'TestWindow',
  pid: 4242,
  exe: 'testapp.exe',
  bounds: { x: 100, y: 200, width: 1600, height: 1000 },
  visible: true,
  minimized: false,
  maximized: false,
  foreground: true,
}

function makeGuard() {
  const guard = {
    windows: [WIN] as BackendWindowInfo[],
    active: WIN as BackendWindowInfo | null,
    systemInfo: vi.fn(async () => ({ powershell: '7.6.11', uia: true })),
    hitTest: vi.fn(async () => guard.windows[0]),
    windowList: vi.fn(async () => guard.windows),
    windowActive: vi.fn(async () => guard.active),
    windowInfo: vi.fn(async (windowId: string) =>
      guard.windows.find((w) => w.windowId === windowId),
    ),
    windowShow: vi.fn(async () => guard.windows[0]!),
    windowClose: vi.fn(async () => undefined),
    mouseMove: vi.fn(async (point: { x: number; y: number }) => ({ ...point })),
    cursorGet: vi.fn(async () => ({ x: 5, y: 6 })),
    releaseAll: vi.fn(async () => undefined),
  }
  return guard
}

function makeBackend(
  options: {
    handler?: Handler
    windowState?: (args: Record<string, unknown>) => CuaToolResultLike | undefined
    timeoutMs?: number
    teardownTimeoutMs?: number
    launchWindowWaitMs?: number
    guard?: ReturnType<typeof makeGuard>
    driver?: FakeCuaDriver
  } = {},
) {
  const driver = options.driver ?? new FakeCuaDriver()
  driver.handler = defaultHandler(options.handler, options.windowState)
  const guard = options.guard ?? makeGuard()
  const logger = {
    info: (_message: string, _detail?: Record<string, unknown>) => undefined,
    warn: (_message: string, _detail?: Record<string, unknown>) => undefined,
    debug: (_message: string, _detail?: Record<string, unknown>) => undefined,
  }
  const crashes: string[] = []
  let createOptions: Record<string, unknown> | undefined
  const backend = new CuaBackend({
    guard: guard as unknown as ComputerUseGuardProbe,
    logger,
    onCrash: (reason) => crashes.push(reason),
    loadDriver: async () => ({
      CuaDriver: {
        create: (opts?: Record<string, unknown>) => {
          createOptions = opts
          return driver
        },
      },
    }),
    sessionLabel: SESSION,
    timeoutMs: options.timeoutMs ?? 1000,
    teardownTimeoutMs: options.teardownTimeoutMs ?? 100,
    launchWindowWaitMs: options.launchWindowWaitMs ?? 200,
    activateVerifyDelayMs: 0,
  })
  return { backend, driver, guard, crashes, getCreateOptions: () => createOptions }
}

/** 未指定回执时的良性默认：get_window_state 给几何 / 元素，其余工具返回 confirmed。 */
function defaultHandler(
  custom: Handler | undefined,
  windowState?: (args: Record<string, unknown>) => CuaToolResultLike | undefined,
): ResolvedHandler {
  return async (name, args) => {
    if (name === 'get_window_state') {
      const override = windowState?.(args)
      if (override !== undefined) return override
      if (args['include_accessibility_tree'] === true) {
        return ok({
          elements: [
            {
              element_token: 's00000001:1',
              role: 'Button',
              label: '保存',
              automation_id: 'saveBtn',
              frame: { x: 10, y: 20, w: 80, h: 30 },
              actions: ['invoke', 'expand'],
              enabled: true,
            },
            {
              element_token: 's00000001:2',
              role: 'Edit',
              label: '名称',
              automation_id: 'nameEdit',
              frame: { x: 20, y: 80, w: 200, h: 30 },
              actions: ['set_value'],
              enabled: true,
            },
          ],
          truncated: false,
          elements_complete: true,
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        })
      }
      return ok({
        screenshot_width: 1600,
        screenshot_height: 1000,
        window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
      })
    }
    if (custom !== undefined) {
      const customResult = await custom(name, args)
      if (customResult !== undefined) return customResult
    }
    if (name === 'get_cursor_position') return ok({ x: 1234, y: 567 })
    if (name === 'launch_app') return ok({ pid: 4242, name: 'testapp' })
    return ok({ effect: 'confirmed', delivery: { mode: args['delivery_mode'] ?? 'background' } })
  }
}

function clickRequest(overrides: Partial<BackendClickRequest> = {}): BackendClickRequest {
  return {
    point: { x: 900, y: 700 },
    target: WIN,
    button: 'left',
    count: 1,
    ...overrides,
  }
}

describe('CuaBackend 握手与生命周期', () => {
  it('ensureReady：embedded 同进程创建 → metadata / tools 校验 → startSession → 关闭 overlay', async () => {
    const { backend, driver, crashes, getCreateOptions } = makeBackend()
    const health = await backend.ensureReady()
    expect(getCreateOptions()).toEqual({ embedded: true })
    expect(health).toMatchObject({ kind: 'cua', ready: true, version: '0.76.2' })
    expect(driver.startSessionCalls).toEqual([{ session: SESSION }])
    expect(driver.cursorEnabledCalls).toEqual([{ session: SESSION, enabled: false }])
    expect(driver.order.indexOf('startSession')).toBeLessThan(
      driver.order.indexOf('setAgentCursorEnabled'),
    )
    expect(driver.metadataCalls).toBe(1)

    const again = await backend.ensureReady()
    expect(again).toBe(health)
    expect(driver.metadataCalls).toBe(1)
    expect(driver.startSessionCalls).toHaveLength(1)
    expect(crashes).toEqual([])

    await backend.dispose()
    expect(driver.endSessionCalls).toHaveLength(1)
    expect(driver.shutdownCalls).toBe(1)
    expect(driver.destroyCalls).toBe(1)
    await backend.dispose()
    expect(driver.shutdownCalls).toBe(1)
  })

  it('版本不符 / 缺必要工具 → E_CU_HOST_START_FAILED 失败关闭、onCrash 仅一次、不 startSession', async () => {
    const driver = new FakeCuaDriver()
    driver.metadataResult = { driverVersion: '0.77.0', contractVersion: '0.9.0', embedded: true }
    const { backend, crashes } = makeBackend({ driver })
    await expect(backend.ensureReady()).rejects.toMatchObject({
      name: 'CuaBackendError',
      code: 'E_CU_HOST_START_FAILED',
    })
    expect(driver.startSessionCalls).toHaveLength(0)
    expect(crashes).toHaveLength(1)
    await expect(backend.ensureReady()).rejects.toMatchObject({ code: 'E_CU_HOST_START_FAILED' })
    expect(crashes).toHaveLength(1)
    await backend.dispose()
    expect(driver.shutdownCalls).toBe(1)

    const secondDriver = new FakeCuaDriver()
    secondDriver.toolsJson = JSON.stringify({ tools: [] })
    const second = makeBackend({ driver: secondDriver })
    await expect(second.backend.ensureReady()).rejects.toMatchObject({
      code: 'E_CU_HOST_START_FAILED',
    })
    expect(second.crashes).toHaveLength(1)
  })

  it('关闭 Cua overlay 失败视为启动失败（V3 阻塞项）', async () => {
    const driver = new FakeCuaDriver()
    driver.setAgentCursorEnabled = async (input) => {
      driver.cursorEnabledCalls.push(input)
      return refused('background_unavailable')
    }
    const { backend, crashes } = makeBackend({ driver })
    await expect(backend.ensureReady()).rejects.toMatchObject({ code: 'E_CU_HOST_START_FAILED' })
    expect(crashes).toHaveLength(1)
  })
})

describe('CuaBackend 坐标动作与投递回退', () => {
  it('click：首次补原生分辨率窗口快照（图丢弃）、窗口本地坐标、默认 background', async () => {
    const { backend, driver, guard } = makeBackend()
    await backend.ensureReady()
    const outcome = await backend.click(clickRequest())
    expect(driver.calls.map((call) => call.name)).toEqual(['get_window_state', 'click'])
    const snapshot = driver.calls[0]!.args
    expect(snapshot).toMatchObject({
      session: SESSION,
      pid: 4242,
      window_id: 1001,
      tree_format: 'elements',
      include_screenshot: true,
      include_accessibility_tree: true,
      max_image_dimension: 0,
      full_output: true,
    })
    const click = driver.calls[1]!.args
    expect(click).toMatchObject({
      session: SESSION,
      pid: 4242,
      window_id: 1001,
      x: 800,
      y: 500,
      button: 'left',
      count: 1,
      delivery_mode: 'background',
    })
    expect(click['modifier']).toBeUndefined()
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'confirmed' })
    expect(outcome.note).toContain('后台投递')
    expect(outcome.note).toContain('请截图验收')
    expect(guard.mouseMove).not.toHaveBeenCalled()

    // 同会话第二次坐标动作复用快照，不再额外 get_window_state
    await backend.click(
      clickRequest({ button: 'right', count: 2, modifiers: ['control', 'shift'] }),
    )
    expect(driver.calls.filter((call) => call.name === 'get_window_state')).toHaveLength(1)
    const second = driver.calls.at(-1)!.args
    expect(second).toMatchObject({ button: 'right', count: 2 })
    expect(second['modifier']).toEqual(['ctrl', 'shift'])
  })

  it('background_unavailable：同一动作显式回退 foreground 一次成功 → escalated + 文案', async () => {
    const { backend, driver, guard, crashes } = makeBackend({
      handler: (name, args) => {
        if (name === 'click' && args['delivery_mode'] === 'background') {
          return backgroundUnavailable()
        }
        if (name === 'click') {
          return ok({ effect: 'confirmed', delivery: { mode: 'foreground' } })
        }
        return ok({})
      },
    })
    await backend.ensureReady()
    const outcome = await backend.click(clickRequest())
    const clicks = driver.calls.filter((call) => call.name === 'click')
    expect(clicks).toHaveLength(2)
    expect(clicks[0]!.args['delivery_mode']).toBe('background')
    expect(clicks[1]!.args['delivery_mode']).toBe('foreground')
    expect(clicks[1]!.args['x']).toBe(clicks[0]!.args['x'])
    expect(outcome).toMatchObject({ delivery: 'foreground', effect: 'confirmed', escalated: true })
    expect(outcome.note).toContain('后台投递不可用，已回退前台')
    expect(outcome.note).toContain('真实指针会短暂移动并复原')
    expect(crashes).toEqual([])
    expect(guard.mouseMove).not.toHaveBeenCalled()
  })

  it('前台重试再失败 → E_CU_BG_UNAVAILABLE，只重试一次，会话继续（不 onCrash）', async () => {
    const { backend, driver, crashes } = makeBackend({
      handler: (name) => {
        if (name === 'click') return backgroundUnavailable()
        if (name === 'get_cursor_position') return ok({ x: 7, y: 8 })
        return ok({})
      },
    })
    await backend.ensureReady()
    await expect(backend.click(clickRequest())).rejects.toMatchObject({
      name: 'CuaBackendError',
      code: 'E_CU_BG_UNAVAILABLE',
      fatal: false,
    })
    const clicks = driver.calls.filter((call) => call.name === 'click')
    expect(clicks).toHaveLength(2)
    expect(clicks.map((call) => call.args['delivery_mode'])).toEqual(['background', 'foreground'])
    expect(crashes).toEqual([])
    // 结构化业务拒绝只影响本次动作，后续调用照常
    await expect(backend.cursorGet()).resolves.toEqual({ x: 7, y: 8 })
  })

  it('unverifiable 不重试也不当成已确认', async () => {
    const { backend, driver } = makeBackend({
      handler: (name) => {
        if (name === 'click') {
          return ok({
            effect: 'unverifiable',
            delivery: { mode: 'background' },
            hint: 'read what changed',
          })
        }
        return ok({})
      },
    })
    await backend.ensureReady()
    const outcome = await backend.click(clickRequest())
    expect(driver.calls.filter((call) => call.name === 'click')).toHaveLength(1)
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'unverifiable' })
    expect(outcome.note).toContain('无法确认生效')
    expect(outcome.note).toContain('不要重复同一动作')
    expect(outcome.escalated).toBeUndefined()
  })

  it('screenshot_context_missing：内部补一次快照后重试一次', async () => {
    let clickCount = 0
    const { backend, driver } = makeBackend({
      handler: (name) => {
        if (name === 'click') {
          clickCount += 1
          if (clickCount === 1) return refused('screenshot_context_missing')
          return ok({ effect: 'confirmed', delivery: { mode: 'background' } })
        }
        return ok({})
      },
    })
    await backend.ensureReady()
    const outcome = await backend.click(clickRequest())
    expect(driver.calls.filter((call) => call.name === 'get_window_state')).toHaveLength(2)
    expect(driver.calls.filter((call) => call.name === 'click')).toHaveLength(2)
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'confirmed' })
  })

  it('drag：起点 / 终点都换算为窗口本地并透传 duration/button/modifier', async () => {
    const { backend, driver } = makeBackend()
    await backend.ensureReady()
    const outcome = await backend.drag({
      from: { x: 500, y: 600 },
      to: { x: 1100, y: 900 },
      target: WIN,
      button: 'left',
      durationMs: 320,
      modifiers: ['alt'],
    })
    const drag = driver.calls.find((call) => call.name === 'drag')!
    expect(drag.args).toMatchObject({
      pid: 4242,
      window_id: 1001,
      from_x: 400,
      from_y: 400,
      to_x: 1000,
      to_y: 700,
      button: 'left',
      duration_ms: 320,
      modifier: ['alt'],
      delivery_mode: 'background',
    })
    expect(outcome.effect).toBe('confirmed')
  })

  it('drag（Chromium/Electron 目标）：直接 foreground 一次，不先发无效的 background drag', async () => {
    const { backend, driver } = makeBackend()
    await backend.ensureReady()
    const outcome = await backend.drag({
      from: { x: 500, y: 600 },
      to: { x: 700, y: 700 },
      target: { ...WIN, className: 'Chrome_WidgetWin_1' },
      button: 'left',
      durationMs: 200,
    })
    const drags = driver.calls.filter((call) => call.name === 'drag')
    expect(drags).toHaveLength(1)
    expect(drags[0]!.args['delivery_mode']).toBe('foreground')
    expect(outcome).toMatchObject({ delivery: 'foreground', effect: 'confirmed' })
    expect(outcome.escalated).toBeUndefined()
    expect(outcome.note).toContain('前台投递')
    expect(outcome.note).not.toContain('后台投递不可用')
  })

  it('drag（非 Chromium 目标）：仍默认 background；background_occluded 结构化拒绝 → 显式 foreground 一次', async () => {
    const { backend, driver } = makeBackend({
      handler: (name, args) => {
        if (name === 'drag' && args['delivery_mode'] === 'background') {
          return refused('background_occluded', {
            escalation: { recommended: 'foreground', reason: 'occluded' },
          })
        }
        return undefined
      },
    })
    await backend.ensureReady()
    const outcome = await backend.drag({
      from: { x: 500, y: 600 },
      to: { x: 700, y: 700 },
      target: WIN,
      button: 'left',
      durationMs: 200,
    })
    const drags = driver.calls.filter((call) => call.name === 'drag')
    expect(drags.map((call) => call.args['delivery_mode'])).toEqual(['background', 'foreground'])
    expect(outcome).toMatchObject({ delivery: 'foreground', escalated: true, effect: 'confirmed' })
  })

  it('scroll：dx/dy 拆步先竖后横；任一段升级后余下步骤直接 foreground；不重放已成功段', async () => {
    const { backend, driver } = makeBackend({
      handler: (name, args) => {
        if (name === 'scroll') {
          if (args['delivery_mode'] === 'background' && args['direction'] === 'right') {
            return backgroundUnavailable()
          }
          return ok({ effect: 'confirmed', delivery: { mode: args['delivery_mode'] } })
        }
        return ok({})
      },
    })
    await backend.ensureReady()
    const outcome = await backend.scroll({
      at: { x: 900, y: 700 },
      target: WIN,
      dx: 2,
      dy: -3,
    })
    const scrolls = driver.calls.filter((call) => call.name === 'scroll')
    expect(scrolls).toHaveLength(3)
    expect(scrolls[0]!.args).toMatchObject({
      direction: 'down',
      amount: 3,
      by: 'line',
      x: 800,
      y: 500,
      delivery_mode: 'background',
    })
    expect(scrolls[1]!.args).toMatchObject({
      direction: 'right',
      amount: 2,
      delivery_mode: 'background',
    })
    expect(scrolls[2]!.args).toMatchObject({
      direction: 'right',
      amount: 2,
      delivery_mode: 'foreground',
    })
    expect(outcome).toMatchObject({ delivery: 'mixed', effect: 'confirmed', escalated: true })
    expect(outcome.note).toContain('混合投递')
  })

  it('scroll + modifiers → E_CU_BACKEND_UNSUPPORTED（绝不静默丢修饰键）', async () => {
    const { backend, driver, crashes } = makeBackend()
    await backend.ensureReady()
    await expect(
      backend.scroll({
        at: { x: 900, y: 700 },
        target: WIN,
        dx: 0,
        dy: 3,
        modifiers: ['ctrl'],
      }),
    ).rejects.toMatchObject({ code: 'E_CU_BACKEND_UNSUPPORTED', fatal: false })
    expect(driver.calls.filter((call) => call.name === 'scroll')).toHaveLength(0)
    expect(crashes).toEqual([])
  })

  it('scroll 后段失败：不重放前段，错误文案说明已发送的段数', async () => {
    const { backend, driver } = makeBackend({
      handler: (name, args) => {
        if (name === 'scroll' && args['direction'] === 'right') {
          return refused('window_target_not_found')
        }
        return ok({ effect: 'confirmed' })
      },
    })
    await backend.ensureReady()
    await expect(
      backend.scroll({ at: { x: 900, y: 700 }, target: WIN, dx: 2, dy: -3 }),
    ).rejects.toMatchObject({ code: 'E_CU_WINDOW_NOT_FOUND' })
    const scrolls = driver.calls.filter((call) => call.name === 'scroll')
    expect(scrolls.map((call) => call.args['direction'])).toEqual(['down', 'right'])
  })
  it('click 后台按点命中快照 invoke 元素时复用 element_token；不传 x/y', async () => {
    const { backend, driver } = makeBackend({
      windowState: () =>
        ok({
          elements: [
            {
              element_token: 's00000001:7',
              role: 'Button',
              label: '保存',
              actions: ['invoke'],
              screenshot_frame: { x: 700, y: 400, w: 200, h: 200 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        }),
    })
    await backend.ensureReady()
    const outcome = await backend.click(clickRequest())
    const clicks = driver.calls.filter((call) => call.name === 'click')
    expect(clicks).toHaveLength(1)
    expect(clicks[0]!.args).toMatchObject({
      session: SESSION,
      element_token: 's00000001:7',
      delivery_mode: 'background',
    })
    expect(clicks[0]!.args['x']).toBeUndefined()
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'confirmed' })
  })

  it('click token 后台拒绝 → 显式前台重试改回坐标参数，不重复 token', async () => {
    const { backend, driver } = makeBackend({
      windowState: () =>
        ok({
          elements: [
            {
              element_token: 's00000001:7',
              role: 'Button',
              label: '保存',
              actions: ['invoke'],
              screenshot_frame: { x: 700, y: 400, w: 200, h: 200 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        }),
      handler: (name, args) => {
        if (name === 'click' && args['delivery_mode'] === 'background') {
          return backgroundUnavailable()
        }
        if (name === 'click') {
          return ok({ effect: 'confirmed', delivery: { mode: 'foreground' } })
        }
        return undefined
      },
    })
    await backend.ensureReady()
    const outcome = await backend.click(clickRequest())
    const clicks = driver.calls.filter((call) => call.name === 'click')
    expect(clicks).toHaveLength(2)
    expect(clicks[0]!.args).toMatchObject({
      element_token: 's00000001:7',
      delivery_mode: 'background',
    })
    expect(clicks[1]!.args).toMatchObject({
      session: SESSION,
      pid: 4242,
      window_id: 1001,
      x: 800,
      y: 500,
      delivery_mode: 'foreground',
    })
    expect(clicks[1]!.args['element_token']).toBeUndefined()
    expect(outcome).toMatchObject({
      delivery: 'foreground',
      effect: 'confirmed',
      escalated: true,
    })
  })

  it('click 修饰键 / 右键 / 双击不复用 invoke token（保持坐标语义）', async () => {
    const { backend, driver } = makeBackend({
      windowState: () =>
        ok({
          elements: [
            {
              element_token: 's00000001:7',
              role: 'Button',
              label: '保存',
              actions: ['invoke'],
              screenshot_frame: { x: 700, y: 400, w: 200, h: 200 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        }),
    })
    await backend.ensureReady()
    await backend.click(clickRequest({ modifiers: ['ctrl'] }))
    await backend.click(clickRequest({ button: 'right' }))
    await backend.click(clickRequest({ count: 2 }))
    const clicks = driver.calls.filter((call) => call.name === 'click')
    expect(clicks).toHaveLength(3)
    for (const call of clicks) expect(call.args['element_token']).toBeUndefined()
  })

  it('scroll 后台按点命中快照 scroll 元素时复用 element_token；不传 x/y', async () => {
    const { backend, driver } = makeBackend({
      windowState: () =>
        ok({
          elements: [
            {
              element_token: 's00000001:3',
              role: 'List',
              label: '条目',
              actions: ['scroll'],
              screenshot_frame: { x: 700, y: 400, w: 300, h: 300 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        }),
    })
    await backend.ensureReady()
    const winformsWin = { ...WIN, className: 'WindowsForms10.Window.8.app.0.34f5582_r6_ad1' }
    const outcome = await backend.scroll({
      at: { x: 900, y: 700 },
      target: winformsWin,
      dx: 0,
      dy: -3,
    })
    const scrolls = driver.calls.filter((call) => call.name === 'scroll')
    expect(scrolls).toHaveLength(1)
    expect(scrolls[0]!.args).toMatchObject({
      session: SESSION,
      element_token: 's00000001:3',
      direction: 'down',
      amount: 3,
      by: 'line',
      delivery_mode: 'background',
    })
    expect(scrolls[0]!.args['x']).toBeUndefined()
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'confirmed' })
  })

  it('scroll token 后台拒绝 → 前台重试改回坐标参数', async () => {
    const { backend, driver } = makeBackend({
      windowState: () =>
        ok({
          elements: [
            {
              element_token: 's00000001:3',
              role: 'List',
              actions: ['scroll'],
              screenshot_frame: { x: 700, y: 400, w: 300, h: 300 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        }),
      handler: (name, args) => {
        if (name === 'scroll' && args['delivery_mode'] === 'background') {
          return backgroundUnavailable()
        }
        if (name === 'scroll') return ok({ effect: 'confirmed' })
        return undefined
      },
    })
    await backend.ensureReady()
    const winformsWin = { ...WIN, className: 'WindowsForms10.Window.8.app.0.34f5582_r6_ad1' }
    const outcome = await backend.scroll({
      at: { x: 900, y: 700 },
      target: winformsWin,
      dx: 0,
      dy: -3,
    })
    const scrolls = driver.calls.filter((call) => call.name === 'scroll')
    expect(scrolls).toHaveLength(2)
    expect(scrolls[0]!.args['element_token']).toBe('s00000001:3')
    expect(scrolls[1]!.args).toMatchObject({
      pid: 4242,
      window_id: 1001,
      x: 800,
      y: 500,
      delivery_mode: 'foreground',
    })
    expect(scrolls[1]!.args['element_token']).toBeUndefined()
    expect(outcome).toMatchObject({
      delivery: 'foreground',
      effect: 'confirmed',
      escalated: true,
    })
  })

  it('uiTree 刷新快照后 click / uiAction 使用新 token，且不额外拉 get_window_state', async () => {
    let stateCalls = 0
    const { backend, driver } = makeBackend({
      windowState: () => {
        stateCalls += 1
        const snapshot = stateCalls === 1 ? 's00000002' : 's00000003'
        return ok({
          snapshot_id: snapshot,
          elements: [
            {
              element_token: `${snapshot}:1`,
              role: 'Button',
              label: '保存',
              actions: ['invoke'],
              screenshot_frame: { x: 700, y: 400, w: 200, h: 200 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        })
      },
    })
    await backend.ensureReady()
    const first = await backend.uiTree('1001', { maxDepth: 8, maxNodes: 1200 })
    expect(first.nodes[0]!.path).toBe('s00000002:1')
    await backend.click(clickRequest())
    const second = await backend.uiTree('1001', { maxDepth: 8, maxNodes: 1200 })
    expect(second.nodes[0]!.path).toBe('s00000003:1')
    await backend.click(clickRequest())
    const clicks = driver.calls.filter((call) => call.name === 'click')
    expect(clicks.map((call) => call.args['element_token'])).toEqual(['s00000002:1', 's00000003:1'])
    const action = await backend.uiAction('1001', { path: 's00000003:1', action: 'invoke' })
    expect(action.node?.path).toBe('s00000003:1')
    expect(driver.calls.filter((call) => call.name === 'get_window_state')).toHaveLength(2)
  })

  it('scroll Chromium/Electron 目标不用 UIA token（0.76.2 交替 no-op），保持坐标路径', async () => {
    const { backend, driver } = makeBackend({
      windowState: () =>
        ok({
          elements: [
            {
              element_token: 's00000001:3',
              role: 'List',
              actions: ['scroll'],
              screenshot_frame: { x: 700, y: 400, w: 300, h: 300 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        }),
    })
    await backend.ensureReady()
    const chromiumWin = { ...WIN, className: 'Chrome_WidgetWin_1' }
    const outcome = await backend.scroll({
      at: { x: 900, y: 700 },
      target: chromiumWin,
      dx: 0,
      dy: -3,
      positionPointer: true,
    })
    const scrolls = driver.calls.filter((call) => call.name === 'scroll')
    expect(scrolls).toHaveLength(1)
    expect(scrolls[0]!.args).toMatchObject({
      pid: 4242,
      window_id: 1001,
      x: 800,
      y: 500,
      direction: 'down',
      amount: 3,
      by: 'line',
      delivery_mode: 'background',
    })
    expect(scrolls[0]!.args['element_token']).toBeUndefined()
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'confirmed' })
    // 其它未验证类（非 WinForms10）同样不走 token
    await backend.scroll({
      at: { x: 900, y: 700 },
      target: { ...WIN, className: 'CustomControl' },
      dx: 0,
      dy: -3,
    })
    const allScrolls = driver.calls.filter((call) => call.name === 'scroll')
    expect(allScrolls).toHaveLength(2)
    expect(allScrolls[1]!.args['element_token']).toBeUndefined()
  })

  it('clearSession 清空快照元素表：下一次 click 重新拉快照并使用新 token', async () => {
    let stateCalls = 0
    const { backend, driver } = makeBackend({
      windowState: () => {
        stateCalls += 1
        return ok({
          elements: [
            {
              element_token: `s0000000${stateCalls + 1}:1`,
              role: 'Button',
              actions: ['invoke'],
              screenshot_frame: { x: 700, y: 400, w: 200, h: 200 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        })
      },
    })
    await backend.ensureReady()
    await backend.click(clickRequest())
    backend.clearSession()
    await backend.click(clickRequest())
    const clicks = driver.calls.filter((call) => call.name === 'click')
    expect(clicks.map((call) => call.args['element_token'])).toEqual(['s00000002:1', 's00000003:1'])
    expect(driver.calls.filter((call) => call.name === 'get_window_state')).toHaveLength(2)
  })

  it('click token 失效（view_stale）→ 内部回退坐标后台点击，不向模型抛 VIEW_STALE；随后清掉过期元素表', async () => {
    const { backend, driver } = makeBackend({
      windowState: () =>
        ok({
          elements: [
            {
              element_token: 's00000001:7',
              role: 'Button',
              label: '保存',
              actions: ['invoke'],
              screenshot_frame: { x: 700, y: 400, w: 200, h: 200 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        }),
      handler: (name, args) => {
        if (name === 'click' && args['element_token'] !== undefined) return elementTokenStale()
        if (name === 'click') return ok({ effect: 'confirmed', delivery: { mode: 'background' } })
        return undefined
      },
    })
    await backend.ensureReady()
    const outcome = await backend.click(clickRequest())
    const clicks = driver.calls.filter((call) => call.name === 'click')
    expect(clicks).toHaveLength(2)
    expect(clicks[0]!.args).toMatchObject({
      element_token: 's00000001:7',
      delivery_mode: 'background',
    })
    expect(clicks[1]!.args).toMatchObject({
      pid: 4242,
      window_id: 1001,
      x: 800,
      y: 500,
      delivery_mode: 'background',
    })
    expect(clicks[1]!.args['element_token']).toBeUndefined()
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'confirmed' })
    // 元素表已清：下一次点击直接走坐标路径，不再重复提交过期 token，也不额外拉快照
    await backend.click(clickRequest())
    const next = driver.calls.filter((call) => call.name === 'click')
    expect(next).toHaveLength(3)
    expect(next[2]!.args['element_token']).toBeUndefined()
    expect(next[2]!.args).toMatchObject({ x: 800, y: 500, delivery_mode: 'background' })
    expect(driver.calls.filter((call) => call.name === 'get_window_state')).toHaveLength(1)
  })

  it('scroll token 失效（view_stale）→ 内部回退坐标后台滚动，不向模型抛 VIEW_STALE', async () => {
    const { backend, driver } = makeBackend({
      windowState: () =>
        ok({
          elements: [
            {
              element_token: 's00000001:3',
              role: 'List',
              actions: ['scroll'],
              screenshot_frame: { x: 700, y: 400, w: 300, h: 300 },
            },
          ],
          screenshot_width: 1600,
          screenshot_height: 1000,
          window_bounds: { x: 100, y: 200, width: 1600, height: 1000 },
        }),
      handler: (name, args) => {
        if (name === 'scroll' && args['element_token'] !== undefined) return elementTokenStale()
        if (name === 'scroll') return ok({ effect: 'confirmed', delivery: { mode: 'background' } })
        return undefined
      },
    })
    await backend.ensureReady()
    const winformsWin = { ...WIN, className: 'WindowsForms10.Window.8.app.0.34f5582_r6_ad1' }
    const outcome = await backend.scroll({
      at: { x: 900, y: 700 },
      target: winformsWin,
      dx: 0,
      dy: -3,
    })
    const scrolls = driver.calls.filter((call) => call.name === 'scroll')
    expect(scrolls).toHaveLength(2)
    expect(scrolls[0]!.args).toMatchObject({
      element_token: 's00000001:3',
      delivery_mode: 'background',
    })
    expect(scrolls[1]!.args).toMatchObject({
      pid: 4242,
      window_id: 1001,
      x: 800,
      y: 500,
      direction: 'down',
      amount: 3,
      by: 'line',
      delivery_mode: 'background',
    })
    expect(scrolls[1]!.args['element_token']).toBeUndefined()
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'confirmed' })
  })
})

describe('CuaBackend 键盘 / 输入', () => {
  it('type_text：literal=true、delay_ms 封顶 200、background 成功', async () => {
    const { backend, driver } = makeBackend()
    await backend.ensureReady()
    const outcome = await backend.typeText({
      text: '中文✓',
      submit: false,
      delayMs: 999,
      target: WIN,
    })
    const call = driver.calls.find((entry) => entry.name === 'type_text')!
    expect(call.args).toMatchObject({
      session: SESSION,
      pid: 4242,
      window_id: 1001,
      text: '中文✓',
      delay_ms: 200,
      literal: true,
      delivery_mode: 'background',
    })
    expect(outcome).toMatchObject({ delivery: 'background', effect: 'confirmed', chars: 3 })
  })

  it('type+submit：文字前台重试后 Enter 直接 foreground（不混用），只按一次 Enter', async () => {
    const { backend, driver } = makeBackend({
      handler: (name, args) => {
        if (name === 'type_text' && args['delivery_mode'] === 'background') {
          return backgroundUnavailable()
        }
        return ok({ effect: 'confirmed', delivery: { mode: args['delivery_mode'] } })
      },
    })
    await backend.ensureReady()
    const outcome = await backend.typeText({ text: 'hello', submit: true, delayMs: 0, target: WIN })
    expect(driver.calls.map((call) => `${call.name}:${call.args['delivery_mode']}`)).toEqual([
      'type_text:background',
      'type_text:foreground',
      'press_key:foreground',
    ])
    const enter = driver.calls.find((call) => call.name === 'press_key')!
    expect(enter.args).toMatchObject({ key: 'return', delivery_mode: 'foreground' })
    expect(outcome).toMatchObject({ delivery: 'foreground', escalated: true, chars: 5 })
  })

  it('type+submit：文字后台成功，Enter 后台被拒 → 仅 Enter 升级 foreground；delivery=mixed', async () => {
    const { backend, driver } = makeBackend({
      handler: (name, args) => {
        if (name === 'press_key' && args['delivery_mode'] === 'background') {
          return backgroundUnavailable()
        }
        return ok({ effect: 'confirmed', delivery: { mode: args['delivery_mode'] } })
      },
    })
    await backend.ensureReady()
    const outcome = await backend.typeText({ text: 'hi', submit: true, delayMs: 0, target: WIN })
    expect(driver.calls.filter((call) => call.name === 'type_text')).toHaveLength(1)
    const enters = driver.calls.filter((call) => call.name === 'press_key')
    expect(enters.map((call) => call.args['delivery_mode'])).toEqual(['background', 'foreground'])
    expect(outcome).toMatchObject({
      delivery: 'mixed',
      escalated: true,
      effect: 'confirmed',
      chars: 2,
    })
    expect(outcome.note).toContain('混合投递')
  })

  it('type+submit：Enter 前台重试也失败 → 可读错误（已说明文本已输入、不要重发文本）', async () => {
    const { backend, driver, crashes } = makeBackend({
      handler: (name, args) => {
        if (name === 'press_key') return backgroundUnavailable()
        return ok({ effect: 'confirmed', delivery: { mode: args['delivery_mode'] } })
      },
    })
    await backend.ensureReady()
    await expect(
      backend.typeText({ text: 'hello', submit: true, delayMs: 0, target: WIN }),
    ).rejects.toMatchObject({ code: 'E_CU_BG_UNAVAILABLE' })
    expect(driver.calls.filter((call) => call.name === 'type_text')).toHaveLength(1)
    expect(driver.calls.filter((call) => call.name === 'press_key')).toHaveLength(2)
    expect(crashes).toEqual([])
    // 截获文案（类型化断言）
    try {
      await backend.typeText({ text: 'hello', submit: true, delayMs: 0, target: WIN })
    } catch (error) {
      expect(error).toBeInstanceOf(CuaBackendError)
      expect((error as CuaBackendError).message).toContain('文本已输入')
      expect((error as CuaBackendError).message).toContain('不要重复输入文本')
    }
  })

  it('hotkey：组合键走 hotkey（键名归一化）；单键走 press_key', async () => {
    const { backend, driver } = makeBackend()
    await backend.ensureReady()
    await backend.hotkey({ keys: ['control', 'c'], target: WIN })
    const hotkey = driver.calls.find((call) => call.name === 'hotkey')!
    expect(hotkey.args).toMatchObject({
      session: SESSION,
      pid: 4242,
      window_id: 1001,
      keys: ['ctrl', 'c'],
      delivery_mode: 'background',
    })
    await backend.hotkey({ keys: ['enter'], target: WIN })
    const press = driver.calls.find((call) => call.name === 'press_key')!
    expect(press.args).toMatchObject({ key: 'return', delivery_mode: 'background' })
  })
})

describe('CuaBackend 失败关闭 / 超时 / 迟到结果', () => {
  it('超时 → E_CU_HOST_TIMEOUT，拒绝全部待执行调用，onCrash 一次，迟到结果被丢弃', async () => {
    let clicks = 0
    const { backend, driver, crashes } = makeBackend({
      timeoutMs: 25,
      handler: (name) => {
        if (name === 'click') {
          clicks += 1
          return new Promise((resolve) => {
            const timer = setTimeout(() => resolve(ok({ effect: 'confirmed' })), 90)
            timer.unref?.()
          })
        }
        return ok({})
      },
    })
    await backend.ensureReady()
    const results = await Promise.allSettled([
      backend.click(clickRequest()),
      backend.click(clickRequest()),
    ])
    expect(results.every((item) => item.status === 'rejected')).toBe(true)
    for (const item of results) {
      if (item.status === 'rejected') {
        expect(item.reason).toBeInstanceOf(CuaBackendError)
        expect((item.reason as CuaBackendError).code).toBe('E_CU_HOST_TIMEOUT')
      }
    }
    // 第二个 pending 不会到达 driver
    expect(clicks).toBe(1)
    expect(crashes).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(crashes).toHaveLength(1)
    expect(clicks).toBe(1)
    await expect(backend.ensureReady()).rejects.toMatchObject({ code: 'E_CU_HOST_TIMEOUT' })
    await backend.dispose()
    expect(driver.shutdownCalls).toBe(1)
  })

  it('未知异常 → E_CU_HOST_FAILED 失败关闭；InvalidArguments → E_CU_BACKEND_PROTOCOL', async () => {
    const unknown = makeBackend({
      handler: (name) => {
        if (name === 'click') throw new Error('boom')
        return ok({})
      },
    })
    await unknown.backend.ensureReady()
    await expect(unknown.backend.click(clickRequest())).rejects.toMatchObject({
      code: 'E_CU_HOST_FAILED',
      fatal: true,
    })
    expect(unknown.crashes).toHaveLength(1)

    const invalid = makeBackend({
      handler: (name) => {
        if (name === 'click') {
          throw {
            tag: 'InvalidArguments',
            inner: { tool: 'click', reason: 'bad args' },
            message: 'bad args',
          }
        }
        return ok({})
      },
    })
    await invalid.backend.ensureReady()
    await expect(invalid.backend.click(clickRequest())).rejects.toMatchObject({
      code: 'E_CU_BACKEND_PROTOCOL',
      fatal: true,
    })
    expect(invalid.crashes).toHaveLength(1)
  })

  it('结构化业务拒绝（窗口不存在）不结束会话、不触发 onCrash', async () => {
    const { backend, crashes } = makeBackend({
      handler: (name) => {
        if (name === 'click') {
          return refused('window_target_not_found', { hint: 'list windows again' })
        }
        if (name === 'get_cursor_position') return ok({ x: 1, y: 2 })
        return ok({})
      },
    })
    await backend.ensureReady()
    await expect(backend.click(clickRequest())).rejects.toMatchObject({
      code: 'E_CU_WINDOW_NOT_FOUND',
      fatal: false,
    })
    expect(crashes).toEqual([])
    await expect(backend.cursorGet()).resolves.toEqual({ x: 1, y: 2 })
  })

  it('退化路径：dispose 幂等，之后调用被拒绝', async () => {
    const { backend, driver } = makeBackend()
    await backend.ensureReady()
    await backend.dispose()
    await backend.dispose()
    expect(driver.shutdownCalls).toBe(1)
    await expect(backend.cursorGet()).rejects.toMatchObject({ code: 'E_CU_HOST_FAILED' })
  })
})

describe('CuaBackend 指针 / 守卫探针 / 窗口 / UIA', () => {
  it('cursorGet 走 Cua get_cursor_position；mouseMove / hitTest / window* 缺口委托守卫探针', async () => {
    const { backend, driver, guard } = makeBackend()
    await backend.ensureReady()
    await expect(backend.cursorGet()).resolves.toEqual({ x: 1234, y: 567 })
    expect(driver.calls.some((call) => call.name === 'get_cursor_position')).toBe(true)
    await expect(backend.mouseMove({ x: 10, y: 20 }, 160)).resolves.toEqual({ x: 10, y: 20 })
    expect(guard.mouseMove).toHaveBeenCalledWith({ x: 10, y: 20 }, 160)
    await backend.hitTest({ x: 1, y: 2 })
    await backend.windowList()
    await backend.windowActive()
    await backend.windowInfo('1001')
    await backend.windowShow('1001', 'restore')
    await backend.windowClose('1001')
    await backend.systemInfo()
    expect(guard.windowList).toHaveBeenCalled()
    expect(guard.windowActive).toHaveBeenCalled()
    expect(guard.windowInfo).toHaveBeenCalledWith('1001')
    expect(guard.windowShow).toHaveBeenCalledWith('1001', 'restore')
    expect(guard.windowClose).toHaveBeenCalledWith('1001')
  })

  it('uiTree 映射 snake_case elements → path/name/automationId/bounds/center；uiFind 过滤最多 10 个', async () => {
    const { backend, driver } = makeBackend()
    await backend.ensureReady()
    const tree = await backend.uiTree('1001', { maxDepth: 8, maxNodes: 1200 })
    expect(tree.truncated).toBe(false)
    expect(tree.nodes).toHaveLength(2)
    expect(tree.nodes[0]).toMatchObject({
      path: 's00000001:1',
      role: 'Button',
      name: '保存',
      automationId: 'saveBtn',
      bounds: { x: 10, y: 20, width: 80, height: 30 },
      center: { x: 50, y: 35 },
    })
    const stateCall = driver.calls.find((call) => call.name === 'get_window_state')!
    expect(stateCall.args).toMatchObject({
      pid: 4242,
      window_id: 1001,
      tree_format: 'elements',
      include_screenshot: true,
      include_accessibility_tree: true,
      max_depth: 8,
      max_elements: 1200,
      max_image_dimension: 0,
      full_output: true,
    })
    const found = await backend.uiFind('1001', { nameContains: '保存', role: 'button' })
    expect(found.candidates.map((node) => node.path)).toEqual(['s00000001:1'])
    expect(
      (await backend.uiFind('1001', { nameContains: '保存', role: 'edit' })).candidates,
    ).toEqual([])
  })

  it('uiAction invoke：用 element_token 走 click，不额外拉 get_window_state；后台拒绝回退一次', async () => {
    const { backend, driver } = makeBackend({
      handler: (name, args) => {
        if (name === 'click' && args['delivery_mode'] === 'background')
          return backgroundUnavailable()
        return ok({
          effect: 'confirmed',
          delivery: { mode: args['delivery_mode'] ?? 'background' },
        })
      },
    })
    await backend.ensureReady()
    await backend.uiTree('1001', { maxDepth: 8, maxNodes: 1200 })
    const before = driver.calls.length
    const result = await backend.uiAction('1001', { path: 's00000001:1', action: 'invoke' })
    const newCalls = driver.calls.slice(before)
    expect(newCalls.map((call) => call.name)).toEqual(['click', 'click'])
    expect(newCalls[0]!.args).toMatchObject({
      pid: 4242,
      window_id: 1001,
      element_token: 's00000001:1',
      delivery_mode: 'background',
    })
    expect(newCalls[1]!.args['delivery_mode']).toBe('foreground')
    expect(result.node?.path).toBe('s00000001:1')
    expect(result.outcome).toMatchObject({
      delivery: 'foreground',
      escalated: true,
      effect: 'confirmed',
    })
    expect(result.outcome?.note).toContain('已回退前台')
  })

  it('uiAction set_value / expand 走等价路径；未声明 action 显式 E_CU_BACKEND_UNSUPPORTED', async () => {
    const { backend, driver } = makeBackend()
    await backend.ensureReady()
    await backend.uiTree('1001', { maxDepth: 8, maxNodes: 1200 })

    const valueResult = await backend.uiAction('1001', {
      path: 's00000001:2',
      action: 'set_value',
      value: '新名称',
    })
    const setValue = driver.calls.find((call) => call.name === 'set_value')!
    expect(setValue.args).toMatchObject({
      element_token: 's00000001:2',
      value: '新名称',
      delivery_mode: 'background',
    })
    expect(valueResult.outcome?.effect).toBe('confirmed')

    const expandResult = await backend.uiAction('1001', {
      path: 's00000001:1',
      action: 'expand',
    })
    const expandClick = driver.calls.filter((call) => call.name === 'click').at(-1)!
    expect(expandClick.args).toMatchObject({
      element_token: 's00000001:1',
      action: 'expand',
      delivery_mode: 'background',
    })
    expect(expandResult.outcome?.effect).toBe('confirmed')

    const callCount = driver.calls.length
    await expect(
      backend.uiAction('1001', { path: 's00000001:1', action: 'collapse' }),
    ).rejects.toMatchObject({ code: 'E_CU_BACKEND_UNSUPPORTED', fatal: false })
    expect(driver.calls.length).toBe(callCount)
  })

  it('windowActivate：bring_to_front（pid + window_id）并回读真实前台；失败回 E_CU_ACTIVATE_FAILED', async () => {
    const { backend, driver, guard } = makeBackend()
    await backend.ensureReady()
    await expect(backend.windowActivate('1001')).resolves.toEqual({ activated: true })
    const bring = driver.calls.find((call) => call.name === 'bring_to_front')!
    expect(bring.args).toMatchObject({ session: SESSION, pid: 4242, window_id: 1001 })
    expect(driver.calls.some((call) => call.name === 'window_activate')).toBe(false)

    guard.active = { ...WIN, windowId: '9999', pid: 9999, title: '别的窗口' }
    const failed = await backend.windowActivate('1001')
    expect(failed.activated).toBe(false)
    expect(failed.message).toContain('前台')

    const refusedBackend = makeBackend({
      handler: (name) => {
        if (name === 'bring_to_front') return refused('foreground_unavailable')
        return ok({})
      },
    })
    await refusedBackend.backend.ensureReady()
    await expect(refusedBackend.backend.windowActivate('1001')).rejects.toMatchObject({
      code: 'E_CU_ACTIVATE_FAILED',
    })
  })

  it('windowMove：set_window_frame 物理坐标 + 守卫回读更新后的 bounds', async () => {
    const { backend, driver, guard } = makeBackend({
      handler: (name, args) => {
        if (name === 'set_window_frame') {
          guard.windows[0] = {
            ...WIN,
            bounds: {
              x: Number(args['x']),
              y: Number(args['y']),
              width: Number(args['width']),
              height: Number(args['height']),
            },
          }
          return ok({ effect: 'confirmed' })
        }
        return ok({})
      },
    })
    await backend.ensureReady()
    const updated = await backend.windowMove({
      windowId: '1001',
      x: 10,
      y: 20,
      width: 800,
      height: 600,
    })
    const call = driver.calls.find((entry) => entry.name === 'set_window_frame')!
    expect(call.args).toMatchObject({
      session: SESSION,
      pid: 4242,
      window_id: 1001,
      x: 10,
      y: 20,
      width: 800,
      height: 600,
    })
    expect(updated.bounds).toEqual({ x: 10, y: 20, width: 800, height: 600 })
  })

  it('windowMove：按 Cua window_bounds 与探针 bounds 的内缩差换算（DWM 透明边框 ~9px）', async () => {
    const { backend, driver, guard } = makeBackend()
    await backend.ensureReady()
    driver.handler = async (name, args) => {
      if (name === 'get_window_state') {
        // 实测差值：探针 (100,200,1600×1000) vs Cua (109,200,1582×991)
        return ok({
          screenshot_width: 1581,
          screenshot_height: 990,
          window_bounds: { x: 109, y: 200, width: 1582, height: 991 },
        })
      }
      if (name === 'set_window_frame') {
        guard.windows[0] = {
          ...WIN,
          bounds: {
            x: Number(args['x']) - 9,
            y: Number(args['y']),
            width: Number(args['width']) + 18,
            height: Number(args['height']) + 9,
          },
        }
        return ok({ effect: 'confirmed' })
      }
      return ok({ effect: 'confirmed' })
    }
    const updated = await backend.windowMove({
      windowId: '1001',
      x: 200,
      y: 300,
      width: 800,
      height: 600,
    })
    const call = driver.calls.find((entry) => entry.name === 'set_window_frame')!
    expect(call.args).toMatchObject({ x: 209, y: 300, width: 782, height: 591 })
    expect(updated.bounds).toEqual({ x: 200, y: 300, width: 800, height: 600 })
  })

  it('appLaunch：Cua launch_app 后用守卫 window_list 找新窗口（5s 逻辑可注入缩短）', async () => {
    const newWindow: BackendWindowInfo = {
      ...WIN,
      windowId: '2002',
      pid: 4242,
      title: '新窗口',
      foreground: false,
    }
    let launched = false
    const guard = makeGuard()
    const originalWindowList = guard.windowList
    const originalList = originalWindowList.getMockImplementation()
    guard.windowList.mockImplementation(async () =>
      launched ? [...((await originalList?.()) ?? [WIN]), newWindow] : [WIN],
    )
    const { backend, driver } = makeBackend({
      guard,
      launchWindowWaitMs: 100,
      handler: (name) => {
        if (name === 'launch_app') {
          launched = true
          return ok({ pid: 4242, name: 'testapp', windows: [] })
        }
        return ok({})
      },
    })
    await backend.ensureReady()
    const result = await backend.appLaunch('C:\\Apps\\TestApp.exe', ['--new'])
    const call = driver.calls.find((entry) => entry.name === 'launch_app')!
    expect(call.args).toMatchObject({
      session: SESSION,
      path: 'C:\\Apps\\TestApp.exe',
      additional_arguments: ['--new'],
    })
    expect(result.pid).toBe(4242)
    expect(result.process).toBe('TestApp.exe')
    expect(result.window?.windowId).toBe('2002')
  })

  it('diagnose 同时报告探针 PowerShell/UIA 与 Cua 握手结果（任一不就绪 → ready=false）', async () => {
    const { backend, guard } = makeBackend()
    const health = await backend.diagnose()
    expect(health).toMatchObject({ kind: 'cua', ready: true, version: '0.76.2', uia: true })
    expect(health.details?.['powershell']).toBe('7.6.11')

    const brokenGuard = makeGuard()
    brokenGuard.systemInfo.mockImplementation(async () => {
      throw new Error('pwsh missing')
    })
    const broken = makeBackend({ guard: brokenGuard })
    const brokenHealth = await broken.backend.diagnose()
    expect(brokenHealth.ready).toBe(false)
    // 仍报告 Cua 版本，但 error 说明探针不可用
    expect(brokenHealth.details?.['probeError']).toContain('pwsh missing')
  })
})
