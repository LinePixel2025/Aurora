import { describe, expect, it } from 'vitest'
import {
  CUA_CONTRACT_VERSION,
  CUA_DRIVER_VERSION,
  CUA_REQUIRED_TOOL_PROPERTIES,
  combineCuaEffects,
  describeCuaOutcomeNote,
  findCuaElementToken,
  isSingleKeyHotkey,
  mapCuaFailure,
  normalizeCuaEffect,
  normalizeCuaKey,
  normalizeCuaKeys,
  normalizeCuaModifiers,
  parseCuaSnapshotElements,
  splitCuaScroll,
  summarizeCuaResult,
  summarizeCuaThrown,
  toCuaWindowPoint,
  validateCuaHandshake,
} from './cua-tool-map.js'

function catalogJson(names?: string[]): string {
  const tools = (names ?? Object.keys(CUA_REQUIRED_TOOL_PROPERTIES)).map((name) => ({
    name,
    inputSchema: {
      properties: Object.fromEntries(
        (CUA_REQUIRED_TOOL_PROPERTIES[name] ?? []).map((property) => [property, {}]),
      ),
    },
  }))
  return JSON.stringify({ tools })
}

const goodMetadata = {
  driverVersion: CUA_DRIVER_VERSION,
  contractVersion: CUA_CONTRACT_VERSION,
  embedded: true,
}

describe('Cua 握手校验', () => {
  it('0.76.2 / 0.9.0 / embedded + 必要工具与字段齐全才通过', () => {
    const result = validateCuaHandshake(goodMetadata, catalogJson())
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
    expect(result.toolCount).toBeGreaterThanOrEqual(13)
  })

  it('版本不符 / 非 embedded / 缺工具 / 缺字段 / 非法 JSON 都失败', () => {
    expect(
      validateCuaHandshake({ ...goodMetadata, driverVersion: '0.77.0' }, catalogJson()).ok,
    ).toBe(false)
    expect(
      validateCuaHandshake({ ...goodMetadata, contractVersion: '1.0.0' }, catalogJson()).ok,
    ).toBe(false)
    expect(validateCuaHandshake({ ...goodMetadata, embedded: false }, catalogJson()).ok).toBe(false)
    expect(validateCuaHandshake(undefined, catalogJson()).ok).toBe(false)
    expect(validateCuaHandshake(goodMetadata, '{bad json').ok).toBe(false)
    expect(validateCuaHandshake(goodMetadata, '{}').ok).toBe(false)

    const missingTool = validateCuaHandshake(goodMetadata, catalogJson(['click', 'drag']))
    expect(missingTool.ok).toBe(false)
    expect(missingTool.issues.some((issue) => issue.includes('缺少必要工具'))).toBe(true)

    const tools = JSON.parse(catalogJson()) as {
      tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>
    }
    const click = tools.tools.find((tool) => tool.name === 'click')!
    delete click.inputSchema.properties['delivery_mode']
    const missingProperty = validateCuaHandshake(goodMetadata, JSON.stringify(tools))
    expect(missingProperty.ok).toBe(false)
    expect(missingProperty.issues.some((issue) => issue.includes('delivery_mode'))).toBe(true)
  })
})

describe('坐标桥', () => {
  it('物理像素 → 窗口本地坐标取整（负 origin / 150% DPI 下仍是物理像素）', () => {
    expect(
      toCuaWindowPoint({ x: 1234.4, y: 678.6 }, { x: 100, y: 200, width: 800, height: 600 }),
    ).toEqual({
      x: 1134,
      y: 479,
    })
    expect(
      toCuaWindowPoint({ x: -400, y: 120 }, { x: -560, y: 100, width: 1000, height: 800 }),
    ).toEqual({
      x: 160,
      y: 20,
    })
  })

  it('快照尺寸与 bounds 不一致时按比例缩放（0.76.2 Windows 边框实测）', () => {
    expect(
      toCuaWindowPoint(
        { x: 1280, y: 764 },
        { x: 0, y: 0, width: 2560, height: 1528 },
        { width: 2558, height: 1526 },
      ),
    ).toEqual({ x: 1279, y: 763 })
    expect(
      toCuaWindowPoint(
        { x: 100, y: 100 },
        { x: 0, y: 0, width: 1000, height: 500 },
        { width: 500, height: 250 },
      ),
    ).toEqual({ x: 50, y: 50 })
  })

  it('以 Cua window_bounds 为原点 / 基准（PowerShell GetWindowRect 在 DWM 边框下可差 ~9px）', () => {
    // 实测：probe bounds (330,240,1383×1023) vs Cua window_bounds (339,240,1365×1014)、截图 1363×1012
    expect(
      toCuaWindowPoint(
        { x: 521, y: 366 },
        { x: 330, y: 240, width: 1383, height: 1023 },
        { width: 1363, height: 1012, windowBounds: { x: 339, y: 240, width: 1365, height: 1014 } },
      ),
    ).toEqual({ x: 182, y: 126 })
  })
})

describe('滚轮拆分', () => {
  it('正 dy 向上、正 dx 向右；先竖后横；每步 ≤50', () => {
    expect(splitCuaScroll(0, 3)).toEqual([{ direction: 'up', amount: 3 }])
    expect(splitCuaScroll(0, -3)).toEqual([{ direction: 'down', amount: 3 }])
    expect(splitCuaScroll(2, -1)).toEqual([
      { direction: 'down', amount: 1 },
      { direction: 'right', amount: 2 },
    ])
    expect(splitCuaScroll(-3, 0)).toEqual([{ direction: 'left', amount: 3 }])
    expect(splitCuaScroll(0, 0)).toEqual([])
    expect(splitCuaScroll(51, -120)).toEqual([
      { direction: 'down', amount: 50 },
      { direction: 'down', amount: 50 },
      { direction: 'down', amount: 20 },
      { direction: 'right', amount: 50 },
      { direction: 'right', amount: 1 },
    ])
  })
})

describe('键名映射', () => {
  it('Aurora → Cua 词表（enter→return、esc→escape、control→ctrl…）', () => {
    expect(normalizeCuaKey('Enter')).toBe('return')
    expect(normalizeCuaKey('return')).toBe('return')
    expect(normalizeCuaKey('esc')).toBe('escape')
    expect(normalizeCuaKey('Escape')).toBe('escape')
    expect(normalizeCuaKey('control')).toBe('ctrl')
    expect(normalizeCuaKey('PageUp')).toBe('pageup')
    expect(normalizeCuaKey('F5')).toBe('f5')
    expect(normalizeCuaKeys(['control', 'shift', 'T'])).toEqual(['ctrl', 'shift', 't'])
    expect(normalizeCuaModifiers(['control', 'alt', 'shift'])).toEqual(['ctrl', 'alt', 'shift'])
    expect(normalizeCuaModifiers(undefined)).toEqual([])
    expect(isSingleKeyHotkey(['enter'])).toBe(true)
    expect(isSingleKeyHotkey(['ctrl', 'c'])).toBe(false)
  })
})

describe('结果分类', () => {
  it('structuredJson（snake_case）里的 refused / background_unavailable / escalation', () => {
    const summary = summarizeCuaResult({
      text: 'Background delivery is not available',
      isError: true,
      errorCode: 'background_unavailable',
      structuredJson: JSON.stringify({
        code: 'background_unavailable',
        effect: 'refused',
        event_kind: 'text_input',
        escalation: { recommended: 'foreground', reason: 'route_unavailable' },
        hint: 'retry with foreground',
      }),
    })
    expect(summary.failed).toBe(true)
    expect(summary.effect).toBe('refused')
    expect(summary.errorCode).toBe('background_unavailable')
    expect(summary.escalationTarget).toBe('foreground')
    expect(summary.foregroundRecommended).toBe(true)
    expect(summary.hint).toBe('retry with foreground')
  })

  it('成功回执的 effect / delivery（数值 enum 与字符串均识别）', () => {
    const unverifiable = summarizeCuaResult({
      isError: false,
      structuredJson: JSON.stringify({ effect: 'unverifiable', delivery: { mode: 'background' } }),
    })
    expect(unverifiable.failed).toBe(false)
    expect(unverifiable.effect).toBe('unverifiable')
    expect(unverifiable.deliveryMode).toBe('background')

    const typed = summarizeCuaResult({
      isError: false,
      action: { effect: 0, delivery: { mode: 1 } },
    })
    expect(typed.effect).toBe('confirmed')
    expect(typed.deliveryMode).toBe('foreground')
  })

  it('归一化未知值', () => {
    expect(normalizeCuaEffect('suspected_noop')).toBe('suspected_noop')
    expect(normalizeCuaEffect(4)).toBe('refused')
    expect(normalizeCuaEffect('weird')).toBe('unknown')
    expect(combineCuaEffects(['confirmed', 'unverifiable'])).toBe('unverifiable')
    expect(combineCuaEffects(['confirmed', 'partial'])).toBe('partial')
    expect(combineCuaEffects(['confirmed', 'confirmed'])).toBe('confirmed')
    expect(combineCuaEffects([])).toBe('confirmed')
  })

  it('抛出的 DriverError 鸭子类型归一化（tag / inner.errorCode / message）', () => {
    const summary = summarizeCuaThrown({
      tag: 'Tool',
      inner: { tool: 'click', errorCode: 'background_unavailable', message: 'nope' },
      message: 'nope',
    })
    expect(summary.failed).toBe(true)
    expect(summary.tag).toBe('Tool')
    expect(summary.errorCode).toBe('background_unavailable')
    expect(summary.message).toBe('nope')

    const transport = summarizeCuaThrown({
      tag: 'Transport',
      inner: { reason: 'broken' },
      message: 'broken',
    })
    expect(transport.tag).toBe('Transport')
  })
})

describe('错误码映射表（docs/06 §28.1）', () => {
  const base = { effect: 'refused' as const, isError: true }

  it('background_unavailable：第一次可显式回退 foreground；再失败给 E_CU_BG_UNAVAILABLE', () => {
    const first = mapCuaFailure({
      ...base,
      errorCode: 'background_unavailable',
      escalationTarget: 'foreground',
      foregroundRecommended: true,
    })
    expect(first.retryForeground).toBe(true)
    expect(first.fatal).toBe(false)
    expect(first.kind).toBe('background_unavailable')

    const second = mapCuaFailure({
      ...base,
      errorCode: 'background_unavailable',
      escalationTarget: 'foreground',
      foregroundAttempted: true,
    })
    expect(second.retryForeground).toBe(false)
    expect(second.auroraCode).toBe('E_CU_BG_UNAVAILABLE')
    expect(second.message).toContain('后台与前台投递都不可用')
    expect(second.message).toContain('（E_CU_BG_UNAVAILABLE）')
  })

  it('refused + escalation recommended=foreground 且无 errorCode 也按后台不可用处理', () => {
    const mapped = mapCuaFailure({ ...base, escalationTarget: 'foreground' })
    expect(mapped.retryForeground).toBe(true)
  })

  it('background_occluded（实测 Chromium 拖拽遮挡）同样按未发送的后台拒绝 → 允许显式 foreground 一次', () => {
    const mapped = mapCuaFailure({
      ...base,
      errorCode: 'background_occluded',
      escalationTarget: 'foreground',
      foregroundRecommended: true,
    })
    expect(mapped.kind).toBe('background_unavailable')
    expect(mapped.retryForeground).toBe(true)
    expect(mapped.fatal).toBe(false)
  })

  it('screenshot_context_missing → E_CU_NO_VIEW + needsSnapshot', () => {
    const mapped = mapCuaFailure({ ...base, errorCode: 'screenshot_context_missing' })
    expect(mapped.kind).toBe('no_view')
    expect(mapped.needsSnapshot).toBe(true)
    expect(mapped.message).toContain('（E_CU_NO_VIEW）')
    expect(mapped.fatal).toBe(false)
  })

  it('token / snapshot 过期 → E_CU_VIEW_STALE', () => {
    for (const code of [
      'stale_snapshot',
      'stale_revision',
      'element_token_expired',
      'unknown_element',
    ]) {
      const mapped = mapCuaFailure({ ...base, errorCode: code })
      expect(mapped.kind).toBe('view_stale')
      expect(mapped.message).toContain('（E_CU_VIEW_STALE）')
    }
  })

  it('窗口不存在 → E_CU_WINDOW_NOT_FOUND 且不误判为 stale', () => {
    const mapped = mapCuaFailure({
      ...base,
      errorCode: 'window_target_not_found',
      message: 'window_id 1 is closed, stale, or invalid.',
    })
    expect(mapped.kind).toBe('window_not_found')
    expect(mapped.message).toContain('（E_CU_WINDOW_NOT_FOUND）')
    expect(mapped.fatal).toBe(false)

    const fromMessage = mapCuaFailure({
      ...base,
      message: 'No window with window_id 42 exists. Call list_windows.',
    })
    expect(fromMessage.kind).toBe('window_not_found')
  })

  it('foreground_unavailable / UIPI → E_CU_INPUT_BLOCKED（不重试）', () => {
    for (const code of ['foreground_unavailable', 'uipi_blocked', 'access_denied']) {
      const mapped = mapCuaFailure({ ...base, errorCode: code })
      expect(mapped.kind).toBe('input_blocked')
      expect(mapped.retryForeground).toBe(false)
      expect(mapped.message).toContain('（E_CU_INPUT_BLOCKED）')
    }
  })

  it('非法参数 / 非法 JSON → E_CU_BACKEND_PROTOCOL（失败关闭）', () => {
    const byTag = mapCuaFailure({ ...base, tag: 'InvalidArguments' })
    expect(byTag.auroraCode).toBe('E_CU_BACKEND_PROTOCOL')
    expect(byTag.fatal).toBe(true)
    const byCode = mapCuaFailure({ ...base, errorCode: 'invalid_arguments' })
    expect(byCode.auroraCode).toBe('E_CU_BACKEND_PROTOCOL')
    expect(byCode.fatal).toBe(true)
  })

  it('Shutdown / Transport / Protocol / Worker / RuntimeAlreadyExists / Configuration → E_CU_HOST_FAILED 失败关闭', () => {
    for (const tag of [
      'Shutdown',
      'Transport',
      'Protocol',
      'Worker',
      'RuntimeAlreadyExists',
      'Configuration',
    ]) {
      const mapped = mapCuaFailure({ ...base, tag })
      expect(mapped.auroraCode).toBe('E_CU_HOST_FAILED')
      expect(mapped.fatal).toBe(true)
      expect(mapped.message).toContain('（E_CU_HOST_FAILED）')
    }
  })

  it('不支持的组合 / 非 foreground 的 escalation → E_CU_BACKEND_UNSUPPORTED（不重试、不结束会话）', () => {
    const mapped = mapCuaFailure({
      ...base,
      errorCode: 'something_refused',
      escalationTarget: 'pixel',
      hint: 'use a screenshot',
    })
    expect(mapped.auroraCode).toBe('E_CU_BACKEND_UNSUPPORTED')
    expect(mapped.fatal).toBe(false)
    expect(mapped.retryable).toBe(true)
    expect(mapped.retryForeground).toBe(false)
    expect(mapped.message).toContain('（E_CU_BACKEND_UNSUPPORTED）')
  })

  it('未识别异常 → E_CU_HOST_FAILED（失败关闭）', () => {
    const mapped = mapCuaFailure({ message: 'boom' })
    expect(mapped.auroraCode).toBe('E_CU_HOST_FAILED')
    expect(mapped.fatal).toBe(true)
  })
})

describe('快照元素表与 element_token 命中', () => {
  it('parseCuaSnapshotElements 优先 screenshot_frame；缺失时按 window_bounds + 截图尺寸换算物理 frame', () => {
    const structured = {
      elements: [
        {
          element_token: 's1:1',
          role: 'Button',
          label: '保存',
          actions: ['invoke'],
          screenshot_frame: { x: 10, y: 20, w: 30, h: 40 },
          frame: { x: 110, y: 220, w: 30, h: 40 },
        },
        {
          element_token: 's1:2',
          role: 'List',
          label: '条目',
          actions: ['scroll'],
          frame: { x: 200, y: 300, w: 160, height: 100 },
        },
        { element_token: 's1:3', actions: ['invoke'] },
        { role: 'Button' },
      ],
    }
    const geometry = {
      width: 800,
      height: 500,
      windowBounds: { x: 100, y: 200, width: 1600, height: 1000 },
    }
    const elements = parseCuaSnapshotElements(structured, geometry)
    expect(elements).toHaveLength(3)
    expect(elements[0]).toMatchObject({
      token: 's1:1',
      role: 'Button',
      label: '保存',
      actions: ['invoke'],
      frame: { x: 10, y: 20, width: 30, height: 40 },
    })
    expect(elements[1]?.frame).toEqual({ x: 50, y: 50, width: 80, height: 50 })
    expect(elements[2]?.frame).toBeUndefined()
    expect(parseCuaSnapshotElements(undefined)).toEqual([])
  })

  it('findCuaElementToken 选包含点且带动作的最小面积元素，忽略不匹配动作/点/无 frame', () => {
    const elements = [
      {
        token: 'outer',
        actions: ['invoke', 'scroll'],
        frame: { x: 0, y: 0, width: 200, height: 100 },
      },
      { token: 'inner', actions: ['invoke'], frame: { x: 10, y: 10, width: 40, height: 30 } },
      {
        token: 'scrollOnly',
        actions: ['scroll'],
        frame: { x: 10, y: 10, width: 10, height: 10 },
      },
    ]
    expect(findCuaElementToken(elements, { x: 20, y: 20 }, 'invoke')).toBe('inner')
    expect(findCuaElementToken(elements, { x: 20, y: 20 }, 'scroll')).toBe('scrollOnly')
    expect(findCuaElementToken(elements, { x: 150, y: 80 }, 'invoke')).toBe('outer')
    expect(findCuaElementToken(elements, { x: 500, y: 500 }, 'invoke')).toBeUndefined()
    expect(findCuaElementToken(elements, { x: 20, y: 20 }, 'expand')).toBeUndefined()
  })

  it('findCuaElementToken 同面积取后出现（更深）节点，无 frame 忽略', () => {
    const elements = [
      { token: 'a', actions: ['invoke'], frame: { x: 0, y: 0, width: 20, height: 20 } },
      { token: 'b', actions: ['invoke'], frame: { x: 0, y: 0, width: 20, height: 20 } },
      { token: 'noFrame', actions: ['invoke'] },
    ]
    expect(findCuaElementToken(elements, { x: 5, y: 5 }, 'invoke')).toBe('b')
  })
})

describe('结果文案', () => {
  it('成功 / 回退 / unverifiable 如实说明下一步', () => {
    const background = describeCuaOutcomeNote({ effect: 'confirmed', delivery: 'background' })
    expect(background).toContain('后台投递')
    expect(background).toContain('请截图验收')

    const escalated = describeCuaOutcomeNote({
      effect: 'confirmed',
      delivery: 'foreground',
      escalated: true,
    })
    expect(escalated).toContain('后台投递不可用，已回退前台')
    expect(escalated).toContain('真实指针会短暂移动并复原')

    const unverifiable = describeCuaOutcomeNote({
      effect: 'unverifiable',
      delivery: 'background',
      hint: 'read what changed',
    })
    expect(unverifiable).toContain('无法确认生效')
    expect(unverifiable).toContain('不要重复同一动作')
    expect(unverifiable).not.toContain('已确认')

    const noop = describeCuaOutcomeNote({ effect: 'suspected_noop', delivery: 'background' })
    expect(noop).toContain('怀疑未生效')
    expect(noop).toContain('不要重复同一动作')

    const mixed = describeCuaOutcomeNote({
      effect: 'confirmed',
      delivery: 'mixed',
      escalated: true,
    })
    expect(mixed).toContain('混合投递')
    expect(mixed).toContain('真实指针会短暂移动并复原')
  })
})
