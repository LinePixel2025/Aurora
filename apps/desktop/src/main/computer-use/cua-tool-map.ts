/**
 * Cua Driver 0.76.2 的纯映射逻辑（v49，docs/06 §28.1）。
 *
 * 这里不 import electron、不 import `@trycua/cua-driver`（只用结构类型），也不发任何调用：
 * 坐标桥、滚轮拆分、键名映射、握手校验、结果分类与错误码表全部是可单测的纯函数。
 */

// ── 握手常量 ────────────────────────────────────────────────────────────────

export const CUA_DRIVER_VERSION = '0.76.2'
export const CUA_CONTRACT_VERSION = '0.9.0'

/**
 * CuaBackend 会调用 / 依赖的工具及其 schema 必需字段（0.76.2 的 `listToolsJson()`）。
 * 版本 / 工具 / 字段不符 → 握手失败（E_CU_HOST_START_FAILED），不带着半套契约运行。
 */
export const CUA_REQUIRED_TOOL_PROPERTIES: Readonly<Record<string, readonly string[]>> = {
  click: [
    'session',
    'pid',
    'window_id',
    'x',
    'y',
    'button',
    'count',
    'modifier',
    'element_token',
    'delivery_mode',
  ],
  drag: [
    'session',
    'pid',
    'window_id',
    'from_x',
    'from_y',
    'to_x',
    'to_y',
    'button',
    'duration_ms',
    'modifier',
    'delivery_mode',
  ],
  scroll: ['session', 'pid', 'window_id', 'x', 'y', 'direction', 'amount', 'by', 'delivery_mode'],
  type_text: ['session', 'pid', 'window_id', 'text', 'delay_ms', 'delivery_mode', 'literal'],
  hotkey: ['session', 'pid', 'window_id', 'keys', 'delivery_mode', 'element_token'],
  press_key: ['session', 'pid', 'window_id', 'key', 'modifiers', 'delivery_mode'],
  get_window_state: [
    'session',
    'pid',
    'window_id',
    'tree_format',
    'include_screenshot',
    'include_accessibility_tree',
    'max_image_dimension',
    'max_elements',
    'max_depth',
    'full_output',
  ],
  set_value: ['session', 'element_token', 'value', 'delivery_mode'],
  bring_to_front: ['session', 'pid', 'window_id'],
  set_window_frame: ['session', 'pid', 'window_id', 'x', 'y', 'width', 'height'],
  launch_app: ['session', 'path', 'additional_arguments'],
  get_cursor_position: ['session'],
  set_agent_cursor_enabled: ['session', 'enabled'],
}

export const CUA_REQUIRED_TOOLS = Object.keys(CUA_REQUIRED_TOOL_PROPERTIES)

export interface CuaHandshakeMetadata {
  driverVersion?: unknown
  contractVersion?: unknown
  embedded?: unknown
  [key: string]: unknown
}

export interface CuaHandshakeValidation {
  ok: boolean
  issues: string[]
  toolNames: string[]
  toolCount: number
}

interface ToolCatalogEntry {
  name?: unknown
  inputSchema?: { properties?: Record<string, unknown> }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = asString(value)
    if (text !== undefined && text !== '') return text
  }
  return undefined
}

/**
 * 校验 0.76.2 的握手结果：版本、embedded 同进程形态、必要工具及关键 schema 字段。
 * `toolsJson` 直接是 `listToolsJson()` 的原文（错误 JSON / 缺 tools 数组都算失败）。
 */
export function validateCuaHandshake(
  metadata: CuaHandshakeMetadata | undefined,
  toolsJson: string,
): CuaHandshakeValidation {
  const issues: string[] = []
  if (metadata === undefined) {
    issues.push('缺少 driver metadata')
  } else {
    if (metadata.driverVersion !== CUA_DRIVER_VERSION) {
      issues.push(
        `driverVersion 不是 ${CUA_DRIVER_VERSION}（实际 ${String(metadata.driverVersion)}）`,
      )
    }
    if (metadata.contractVersion !== CUA_CONTRACT_VERSION) {
      issues.push(
        `contractVersion 不是 ${CUA_CONTRACT_VERSION}（实际 ${String(metadata.contractVersion)}）`,
      )
    }
    if (metadata.embedded !== true) {
      issues.push('驱动不是 embedded 同进程 runtime')
    }
  }

  let toolNames: string[] = []
  const tools: ToolCatalogEntry[] = []
  try {
    const parsed = JSON.parse(toolsJson) as unknown
    const list = Array.isArray(parsed)
      ? parsed
      : (asRecord(parsed)?.['tools'] as unknown | undefined)
    if (!Array.isArray(list)) {
      issues.push('工具清单缺少 tools 数组')
    } else {
      for (const item of list) {
        const record = asRecord(item)
        if (record === undefined) continue
        tools.push(record as ToolCatalogEntry)
        const name = asString(record['name'])
        if (name !== undefined) toolNames.push(name)
      }
    }
  } catch {
    issues.push('工具清单不是合法 JSON')
  }
  toolNames = [...new Set(toolNames)]

  const byName = new Map<string, ToolCatalogEntry>()
  for (const tool of tools) {
    const name = asString(tool.name)
    if (name !== undefined) byName.set(name, tool)
  }
  for (const [name, properties] of Object.entries(CUA_REQUIRED_TOOL_PROPERTIES)) {
    const tool = byName.get(name)
    if (tool === undefined) {
      issues.push(`缺少必要工具 ${name}`)
      continue
    }
    const schemaProperties = tool.inputSchema?.properties
    if (schemaProperties === undefined || schemaProperties === null) {
      issues.push(`工具 ${name} 缺少 inputSchema.properties`)
      continue
    }
    const missing = properties.filter(
      (property) => !Object.prototype.hasOwnProperty.call(schemaProperties, property),
    )
    if (missing.length > 0) issues.push(`工具 ${name} 缺少字段 ${missing.join(', ')}`)
  }

  return { ok: issues.length === 0, issues, toolNames, toolCount: toolNames.length }
}

// ── 坐标桥 ──────────────────────────────────────────────────────────────────

export interface CuaPoint {
  x: number
  y: number
}

export interface CuaRect {
  x: number
  y: number
  width: number
  height: number
}

export interface CuaSnapshotGeometry {
  width: number
  height: number
  /**
   * Cua 自己报告的窗口矩形（物理屏幕坐标）。实测 PowerShell GetWindowRect 与 Cua 的
   * window_bounds 在 DWM 透明边框上可差 ~9px，坐标桥必须用 Cua 的矩形作原点 / 基准。
   */
  windowBounds?: CuaRect
}

/**
 * 物理屏幕像素 → Cua 的窗口本地截图像素。
 *
 * - 窗口本地 = physical − window.bounds 原点（阶段 1 实测窗口截图 px = 物理 px）；
 * - 若 `get_window_state` 报告了 `window_bounds`，以它（而不是 PowerShell 探针的
 *   GetWindowRect，DWM 边框下实测可差 ~9px）为原点 / 基准；
 * - 若原生截图尺寸与窗口 bounds 不完全一致（0.76.2 在 Windows 边框下实测
 *   2558×1526 vs bounds 2560×1528，或 1363×1012 vs 1365×1014），按比例缩放到
 *   截图坐标空间再下传；
 * - 取整到整数像素（与既有回执 ±2px 口径一致）。
 */
export function toCuaWindowPoint(
  point: CuaPoint,
  bounds: CuaRect,
  snapshot?: CuaSnapshotGeometry,
): CuaPoint {
  const base = snapshot?.windowBounds ?? bounds
  const localX = point.x - base.x
  const localY = point.y - base.y
  const scaleX =
    snapshot !== undefined && snapshot.width > 0 && base.width > 0 ? snapshot.width / base.width : 1
  const scaleY =
    snapshot !== undefined && snapshot.height > 0 && base.height > 0
      ? snapshot.height / base.height
      : 1
  return { x: Math.round(localX * scaleX), y: Math.round(localY * scaleY) }
}

// ── 快照元素表（element_token 复用）─────────────────────────────────────────

export interface CuaSnapshotElement {
  token: string
  role?: string
  label?: string
  actions: string[]
  /** 窗口本地截图像素矩形（与 toCuaWindowPoint 同一坐标空间） */
  frame?: CuaRect
}

function asCuaRect(record: Record<string, unknown> | undefined): CuaRect | undefined {
  if (record === undefined) return undefined
  const x = asNumber(record['x'])
  const y = asNumber(record['y'])
  const width = asNumber(record['w'] ?? record['width'])
  const height = asNumber(record['h'] ?? record['height'])
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined
  }
  return { x, y, width, height }
}

/**
 * 解析 get_window_state 的 structured.elements 为快照元素表。
 * 优先用 screenshot_frame（窗口本地截图像素，与坐标桥同一空间）；缺失时用物理屏幕 frame
 * 按 window_bounds → 截图尺寸 换算，换算基准缺失则跳过该元素的 frame（无法安全命中）。
 */
export function parseCuaSnapshotElements(
  structured: Record<string, unknown> | undefined,
  geometry?: CuaSnapshotGeometry,
): CuaSnapshotElement[] {
  const rawElements = structured === undefined ? undefined : structured['elements']
  if (!Array.isArray(rawElements)) return []
  const out: CuaSnapshotElement[] = []
  for (const raw of rawElements) {
    const record = asRecord(raw)
    if (record === undefined) continue
    const token = asString(record['element_token'] ?? record['elementToken'])
    if (token === undefined || token === '') continue
    const actions = Array.isArray(record['actions'])
      ? record['actions'].filter((item): item is string => typeof item === 'string')
      : []
    let frame = asCuaRect(asRecord(record['screenshot_frame'] ?? record['screenshotFrame']))
    if (frame === undefined && geometry !== undefined) {
      const physical = asCuaRect(asRecord(record['frame']))
      const base = geometry.windowBounds
      if (physical !== undefined && base !== undefined && base.width > 0 && base.height > 0) {
        const scaleX = geometry.width / base.width
        const scaleY = geometry.height / base.height
        frame = {
          x: Math.round((physical.x - base.x) * scaleX),
          y: Math.round((physical.y - base.y) * scaleY),
          width: Math.round(physical.width * scaleX),
          height: Math.round(physical.height * scaleY),
        }
      }
    }
    const role = asString(record['role'])
    const label = asString(record['label'] ?? record['name'])
    out.push({
      token,
      ...(role === undefined ? {} : { role }),
      ...(label === undefined ? {} : { label }),
      actions,
      ...(frame === undefined ? {} : { frame }),
    })
  }
  return out
}

/**
 * 在快照元素表中按窗口本地截图点找带指定动作的最深（面积最小）元素 token。
 * 点必须落在元素的 frame 内；同一面积时取后出现（更深）的节点。
 */
export function findCuaElementToken(
  elements: readonly CuaSnapshotElement[],
  point: CuaPoint,
  action: string,
): string | undefined {
  let best: { token: string; area: number; index: number } | undefined
  elements.forEach((element, index) => {
    if (!element.actions.includes(action)) return
    const frame = element.frame
    if (frame === undefined) return
    if (frame.width <= 0 || frame.height <= 0) return
    if (point.x < frame.x || point.y < frame.y) return
    if (point.x > frame.x + frame.width || point.y > frame.y + frame.height) return
    const area = frame.width * frame.height
    if (best === undefined || area < best.area || (area === best.area && index > best.index)) {
      best = { token: element.token, area, index }
    }
  })
  return best?.token
}

// ── 滚轮拆分 ────────────────────────────────────────────────────────────────

export type CuaScrollDirection = 'up' | 'down' | 'left' | 'right'

export interface CuaScrollStep {
  direction: CuaScrollDirection
  amount: number
}

/** 0.76.2 `scroll.amount` 的 schema 上限；更大的行数拆成多次同方向调用。 */
export const CUA_SCROLL_MAX_AMOUNT = 50

/**
 * Aurora 滚动（dx/dy 行数，正 dy 向上、正 dx 向右）→ Cua scroll 步骤。
 * 先竖后横；每步 amount ≤ 50；与既有一致：任一后段失败不重放已成功的段（由后端顺序执行）。
 */
export function splitCuaScroll(dx: number, dy: number): CuaScrollStep[] {
  const steps: CuaScrollStep[] = []
  const pushChunks = (
    value: number,
    positive: CuaScrollDirection,
    negative: CuaScrollDirection,
  ): void => {
    if (!Number.isFinite(value) || value === 0) return
    let remaining = Math.abs(Math.round(value))
    const direction = value > 0 ? positive : negative
    while (remaining > 0) {
      const amount = Math.min(CUA_SCROLL_MAX_AMOUNT, remaining)
      steps.push({ direction, amount })
      remaining -= amount
    }
  }
  pushChunks(dy, 'up', 'down')
  pushChunks(dx, 'right', 'left')
  return steps
}

// ── 键名 / 修饰键映射 ───────────────────────────────────────────────────────

const KEY_ALIAS: Readonly<Record<string, string>> = {
  control: 'ctrl',
  ctrl: 'ctrl',
  enter: 'return',
  return: 'return',
  esc: 'escape',
  escape: 'escape',
  page_up: 'pageup',
  pageup: 'pageup',
  page_down: 'pagedown',
  pagedown: 'pagedown',
  ' ': 'space',
  spacebar: 'space',
  del: 'delete',
  ins: 'insert',
  win: 'win',
  windows: 'win',
  meta: 'win',
  option: 'alt',
}

/** Aurora 键名 → Cua 0.76.2 键名（enter/return → return，esc → escape，control → ctrl…）。 */
export function normalizeCuaKey(key: string): string {
  const lower = key.trim().toLowerCase()
  if (lower === '') return ''
  const alias = KEY_ALIAS[lower]
  if (alias !== undefined) return alias
  return lower
}

export function normalizeCuaKeys(keys: readonly string[]): string[] {
  return keys.map((key) => normalizeCuaKey(key)).filter((key) => key !== '')
}

/**
 * 点击 / 拖拽 / 滚轮 / hotkey 的修饰键：Aurora 用 ctrl/alt/shift/win，
 * Cua modifier 数组用 ctrl/alt/shift/win（option → alt，control → ctrl）。
 */
export function normalizeCuaModifiers(modifiers: readonly string[] | undefined): string[] {
  if (modifiers === undefined) return []
  return normalizeCuaKeys(modifiers)
}

/** 单键动作走 press_key；组合键（≥2）走 hotkey。 */
export function isSingleKeyHotkey(keys: readonly string[]): boolean {
  return normalizeCuaKeys(keys).length <= 1
}

// ── 结果分类 ────────────────────────────────────────────────────────────────

export type CuaEffect =
  'confirmed' | 'partial' | 'unverifiable' | 'suspected_noop' | 'refused' | 'unknown'

export type CuaDeliveryMode = 'background' | 'foreground' | 'unknown'

export interface CuaToolResultLike {
  text?: string
  images?: unknown[]
  structuredJson?: string
  rawJson?: string
  isError?: boolean
  errorCode?: string
  action?: unknown
  degraded?: boolean
}

export interface CuaOutcomeSummary {
  /** 工具回执是错误（isError / refused / 抛出的结构错误） */
  failed: boolean
  effect: CuaEffect
  errorCode?: string
  hint?: string
  message?: string
  escalationTarget?: string
  foregroundRecommended: boolean
  deliveryMode?: CuaDeliveryMode
  tag?: string
  /** 来自抛出的异常（不是结构化 ToolResult 业务拒绝） */
  fromThrow?: boolean
  structured?: Record<string, unknown>
}

export function parseStructuredJson(json: string | undefined): Record<string, unknown> | undefined {
  if (json === undefined || json === '') return undefined
  try {
    return asRecord(JSON.parse(json))
  } catch {
    return undefined
  }
}

export function normalizeCuaEffect(value: unknown): CuaEffect {
  if (typeof value === 'number') {
    switch (value) {
      case 0:
        return 'confirmed'
      case 1:
        return 'partial'
      case 2:
        return 'unverifiable'
      case 3:
        return 'suspected_noop'
      case 4:
        return 'refused'
      default:
        return 'unknown'
    }
  }
  if (typeof value === 'string') {
    const normalized = value
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_')
    switch (normalized) {
      case 'confirmed':
        return 'confirmed'
      case 'partial':
        return 'partial'
      case 'unverifiable':
        return 'unverifiable'
      case 'suspected_noop':
      case 'suspectednoop':
      case 'suspected_no_op':
        return 'suspected_noop'
      case 'refused':
        return 'refused'
      default:
        return 'unknown'
    }
  }
  return 'unknown'
}

export function normalizeEscalationTarget(value: unknown): string | undefined {
  if (typeof value === 'number') {
    switch (value) {
      case 0:
        return 'pixel'
      case 1:
        return 'foreground'
      case 2:
        return 'page'
      case 3:
        return 'session'
      default:
        return undefined
    }
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    return normalized === '' ? undefined : normalized
  }
  return undefined
}

export function normalizeDeliveryMode(value: unknown): CuaDeliveryMode | undefined {
  if (typeof value === 'number') {
    if (value === 0) return 'background'
    if (value === 1) return 'foreground'
    return undefined
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'background') return 'background'
    if (normalized === 'foreground') return 'foreground'
  }
  return undefined
}

/**
 * 把一个 `callTool` 回执（成功或业务拒绝）归一化为摘要。
 * 同时兼容 ToolResult.action（typed，数值 enum）与 structuredJson（callTool 线上为 snake_case）。
 */
export function summarizeCuaResult(result: CuaToolResultLike): CuaOutcomeSummary {
  const structured = parseStructuredJson(result.structuredJson)
  const resultAction = asRecord(result.action)
  const actionError = asRecord(resultAction?.['error'])
  const structuredError = asRecord(structured?.['error'])
  const structuredEscalation = asRecord(structured?.['escalation'])
  const actionEscalation = asRecord(resultAction?.['escalation'])
  const rawEffect = structured?.['effect'] ?? resultAction?.['effect']
  const effect = normalizeCuaEffect(rawEffect)
  const errorCode = firstString(
    result.errorCode,
    structured?.['error_code'],
    structured?.['errorCode'],
    structured?.['code'],
    structuredError?.['code'],
    resultAction?.['errorCode'],
    actionError?.['code'],
  )
  const hint = firstString(
    structured?.['hint'],
    structuredError?.['hint'],
    resultAction?.['hint'],
    actionError?.['hint'],
  )
  const escalationTarget = normalizeEscalationTarget(
    structuredEscalation?.['target'] ??
      structuredEscalation?.['recommended'] ??
      actionEscalation?.['target'],
  )
  const foregroundRecommended =
    normalizeEscalationTarget(
      structuredEscalation?.['recommended'] ??
        actionEscalation?.['recommended'] ??
        structuredEscalation?.['target'] ??
        actionEscalation?.['target'],
    ) === 'foreground'
  const deliveryRaw =
    asRecord(structured?.['delivery'])?.['mode'] ?? asRecord(resultAction?.['delivery'])?.['mode']
  const deliveryMode = normalizeDeliveryMode(deliveryRaw)
  const message = firstString(result.text, structured?.['message'])
  const failed = result.isError === true || effect === 'refused'
  return {
    failed,
    effect,
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(hint === undefined ? {} : { hint }),
    ...(message === undefined ? {} : { message }),
    ...(escalationTarget === undefined ? {} : { escalationTarget }),
    foregroundRecommended,
    ...(deliveryMode === undefined ? {} : { deliveryMode }),
    ...(structured === undefined ? {} : { structured }),
  }
}

/**
 * 把抛出的驱动错误（`DriverError.*` 或普通 Error）归一化为摘要。
 * `DriverError` 是带 `tag` / `inner` 的 UniFFI 错误对象，这里用鸭子类型避免值导入原生模块。
 */
export function summarizeCuaThrown(error: unknown): CuaOutcomeSummary {
  const record = asRecord(error)
  const tag = asString(record?.['tag'])
  const inner = asRecord(record?.['inner'])
  const message =
    asString(inner?.['message']) ??
    (error instanceof Error ? error.message : String(error ?? '未知错误'))
  const errorCode = firstString(inner?.['errorCode'], inner?.['error_code'], inner?.['code'])
  return {
    failed: true,
    effect: 'refused',
    fromThrow: true,
    foregroundRecommended: false,
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(message === '' ? {} : { message }),
    ...(tag === undefined ? {} : { tag }),
  }
}

// ── 错误码映射表（docs/06 §28.1）────────────────────────────────────────────

export type CuaFailureKind =
  | 'background_unavailable'
  | 'input_blocked'
  | 'no_view'
  | 'view_stale'
  | 'window_not_found'
  | 'protocol'
  | 'host_failed'
  | 'unsupported'

export interface CuaFailureMapping {
  auroraCode: string
  kind: CuaFailureKind
  /** 握手 / 传输 / 超时 / 非法参数等：必须失败关闭并结束会话 */
  fatal: boolean
  /** 结构化「后台不可用且未发送输入」：只允许同动作显式重试一次 foreground */
  retryForeground: boolean
  /** 坐标动作前缺窗口快照：后端内部补一次 get_window_state 后重试 */
  needsSnapshot: boolean
  /** 只失败本次动作，会话继续 */
  retryable: boolean
  /** 给模型的可读错误（含 Aurora 码后缀） */
  message: string
}

export interface CuaFailureInput {
  errorCode?: string
  hint?: string
  message?: string
  effect?: CuaEffect
  escalationTarget?: string
  foregroundRecommended?: boolean
  tag?: string
  isError?: boolean
  fromThrow?: boolean
  tool?: string
  foregroundAttempted?: boolean
}

function clip(text: string | undefined, max: number): string {
  if (text === undefined) return ''
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`
}

const FATAL_TAGS = new Set([
  'Configuration',
  'Transport',
  'Protocol',
  'Shutdown',
  'RuntimeAlreadyExists',
  'Worker',
  'Remote',
  'ActionInterrupted',
])

/**
 * 纯函数：Cua 信号 → Aurora 错误分类 + 给模型的下一步（docs/06 §28.1 的错误映射表）。
 * 文本末尾统一带 `（E_CU_*）` 后缀；不改任何 IPC 字段。
 */
export function mapCuaFailure(input: CuaFailureInput): CuaFailureMapping {
  const code = (input.errorCode ?? '').trim().toLowerCase()
  const tag = input.tag ?? ''
  const text = `${code} ${input.message ?? ''}`.toLowerCase()
  const hintText = clip(input.hint, 180)
  const effect = input.effect ?? (input.isError === true ? 'refused' : 'unknown')
  const target = normalizeEscalationTarget(input.escalationTarget) ?? ''

  // 1. 驱动异常（失败关闭）
  if (tag === 'InvalidArguments' || /invalid_arguments|invalidarguments|invalid_json/.test(code)) {
    return {
      auroraCode: 'E_CU_BACKEND_PROTOCOL',
      kind: 'protocol',
      fatal: true,
      retryForeground: false,
      needsSnapshot: false,
      retryable: false,
      message:
        '驱动拒绝了调用（可能版本不匹配）；Computer Use 会话已结束，请在设置切回 PowerShell 或重新 computer_start。（E_CU_BACKEND_PROTOCOL）',
    }
  }
  if (FATAL_TAGS.has(tag) || /invalid json|非法 json/.test(text)) {
    return {
      auroraCode: 'E_CU_HOST_FAILED',
      kind: 'host_failed',
      fatal: true,
      retryForeground: false,
      needsSnapshot: false,
      retryable: false,
      message:
        'Cua 驱动不可用，Computer Use 会话已结束；可重新 computer_start，或在设置切回 PowerShell。（E_CU_HOST_FAILED）',
    }
  }

  // 2. 结构化业务拒绝（只失败本次动作）
  if (
    /foreground_unavailable|foreground_locked|input_blocked|uipi|access_denied|elevated|permission_denied|secure_desktop|input_failed/.test(
      text,
    )
  ) {
    return {
      auroraCode: 'E_CU_INPUT_BLOCKED',
      kind: 'input_blocked',
      fatal: false,
      retryForeground: false,
      needsSnapshot: false,
      retryable: true,
      message:
        '未执行（目标被遮挡、受保护或被系统拦截，如管理员窗口）；不要重复同一动作，请重新截图确认可见，或让用户把窗口置前 / 手动处理。（E_CU_INPUT_BLOCKED）',
    }
  }

  const backgroundRefusal =
    /background_unavailable/.test(text) ||
    (effect === 'refused' && (target === 'foreground' || input.foregroundRecommended === true))
  if (backgroundRefusal && !/foreground_unavailable/.test(text)) {
    if (input.foregroundAttempted === true) {
      return {
        auroraCode: 'E_CU_BG_UNAVAILABLE',
        kind: 'background_unavailable',
        fatal: false,
        retryForeground: false,
        needsSnapshot: false,
        retryable: true,
        message:
          '后台与前台投递都不可用，动作未执行；请重新截图确认目标未被遮挡，或改用 computer_ui / 请用户处理。（E_CU_BG_UNAVAILABLE）',
      }
    }
    return {
      auroraCode: 'E_CU_BG_UNAVAILABLE',
      kind: 'background_unavailable',
      fatal: false,
      retryForeground: true,
      needsSnapshot: false,
      retryable: true,
      message: '后台投递不可用，将显式回退前台重试一次。',
    }
  }

  // 窗口不存在必须先于 stale（Cua 的原文是 "closed, stale, or invalid"）。
  if (
    /window_target_not_found|window_not_found|window_closed|no_window_with_window_id|no window with window_id|closed, stale, or invalid|window.*(?:does not exist|no longer exists|has been closed)/.test(
      text,
    )
  ) {
    return {
      auroraCode: 'E_CU_WINDOW_NOT_FOUND',
      kind: 'window_not_found',
      fatal: false,
      retryForeground: false,
      needsSnapshot: false,
      retryable: true,
      message:
        '窗口已不存在或已关闭，请重新 computer_window list / active 并 computer_screenshot。（E_CU_WINDOW_NOT_FOUND）',
    }
  }

  if (
    /screenshot_context_missing|window_never_read|no screenshot of window|has not been read|window never read/.test(
      text,
    )
  ) {
    return {
      auroraCode: 'E_CU_NO_VIEW',
      kind: 'no_view',
      fatal: false,
      retryForeground: false,
      needsSnapshot: true,
      retryable: true,
      message: '请先重新 computer_screenshot 建立坐标空间。（E_CU_NO_VIEW）',
    }
  }

  if (
    /stale_snapshot|stale_revision|snapshot.*(?:expired|stale|invalid)|(?:expired|stale|invalid).*snapshot|element_token|token.*(?:expired|invalid|unknown|not.?found|stale)|(?:expired|stale|unknown).*token|unknown[ _]element|element.*not[ _]found|element.*expired/.test(
      text,
    )
  ) {
    return {
      auroraCode: 'E_CU_VIEW_STALE',
      kind: 'view_stale',
      fatal: false,
      retryForeground: false,
      needsSnapshot: false,
      retryable: true,
      message:
        '界面已变化，旧控件 path 失效；请重新 computer_ui tree / find 或 computer_screenshot。（E_CU_VIEW_STALE）',
    }
  }

  if (tag === 'InvalidArguments' || /invalid arguments/.test(text)) {
    return {
      auroraCode: 'E_CU_BACKEND_PROTOCOL',
      kind: 'protocol',
      fatal: true,
      retryForeground: false,
      needsSnapshot: false,
      retryable: false,
      message:
        '驱动拒绝了调用（可能版本不匹配）；Computer Use 会话已结束，请在设置切回 PowerShell 或重新 computer_start。（E_CU_BACKEND_PROTOCOL）',
    }
  }

  const nonForegroundEscalation = target !== '' && target !== 'foreground'
  if (input.fromThrow !== true && tag === '' && (input.isError === true || effect === 'refused')) {
    // 结构化业务拒绝但未识别：不结束会话、不自动重试；把 hint 改写进可读错误。
    return {
      auroraCode: 'E_CU_BACKEND_UNSUPPORTED',
      kind: 'unsupported',
      fatal: false,
      retryForeground: false,
      needsSnapshot: false,
      retryable: true,
      message:
        `Cua 驱动拒绝了该动作${code === '' ? '' : `（${clip(code, 80)}）`}；` +
        (nonForegroundEscalation ? `驱动建议换途径（${clip(target, 40)}）。` : '') +
        (hintText === '' ? '' : ` 驱动提示：${hintText}。`) +
        '请重新截图确认目标，或换一种方式 / 切回 PowerShell。（E_CU_BACKEND_UNSUPPORTED）',
    }
  }

  if (nonForegroundEscalation || /unsupported|not_supported/.test(code)) {
    return {
      auroraCode: 'E_CU_BACKEND_UNSUPPORTED',
      kind: 'unsupported',
      fatal: false,
      retryForeground: false,
      needsSnapshot: false,
      retryable: true,
      message:
        `当前 Cua 后端不支持这个动作或组合；请换一种方式（重新截图 / computer_ui / 去掉修饰键），或切回 PowerShell。` +
        (hintText === '' ? '' : ` 驱动提示：${hintText}。`) +
        '（E_CU_BACKEND_UNSUPPORTED）',
    }
  }

  // 3. 未识别异常：失败关闭
  return {
    auroraCode: 'E_CU_HOST_FAILED',
    kind: 'host_failed',
    fatal: true,
    retryForeground: false,
    needsSnapshot: false,
    retryable: false,
    message:
      'Cua 驱动不可用，Computer Use 会话已结束；可重新 computer_start，或在设置切回 PowerShell。' +
      (hintText === '' ? '' : ` 驱动提示：${hintText}。`) +
      '（E_CU_HOST_FAILED）',
  }
}

// ── 回执文案 ────────────────────────────────────────────────────────────────

/** 合并多个子步骤的 effect（滚轮拆段 / type+submit）：取最需要模型验收的那一个。 */
export function combineCuaEffects(effects: readonly CuaEffect[]): CuaEffect {
  if (effects.length === 0) return 'confirmed'
  const rank: Record<CuaEffect, number> = {
    confirmed: 0,
    suspected_noop: 1,
    unverifiable: 2,
    partial: 3,
    refused: 4,
    unknown: 2,
  }
  let worst: CuaEffect = 'confirmed'
  for (const effect of effects) {
    if (rank[effect] > rank[worst]) worst = effect
  }
  return worst
}

/**
 * 给模型的结果补充说明（不含坐标 / 输入内容 / 截图）。
 * `delivery` 是实际投递模式；`escalated` 表示发生过一次后台→前台显式升级。
 */
export function describeCuaOutcomeNote(input: {
  effect: CuaEffect
  delivery: 'background' | 'foreground' | 'mixed'
  escalated?: boolean
  hint?: string
}): string {
  const effect = input.effect === 'unknown' ? 'unverifiable' : input.effect
  const deliveryText =
    input.delivery === 'background'
      ? '后台投递'
      : input.delivery === 'mixed'
        ? input.escalated === true
          ? '前后台混合投递（剩余步骤已回退前台，真实指针会短暂移动并复原）'
          : '前后台混合投递'
        : input.escalated === true
          ? '后台投递不可用，已回退前台：真实指针会短暂移动并复原'
          : '前台投递（真实指针会移动）'
  const hint = clip(input.hint, 180)
  const suffix = hint === '' ? '' : ` 驱动提示：${hint}。`
  switch (effect) {
    case 'confirmed':
      return `已执行（${deliveryText}）；请截图验收。${suffix}`
    case 'partial':
      return `动作仅部分生效（${deliveryText}）；请先 computer_screenshot 验收当前界面，不要直接重试同一动作。${suffix}`
    case 'suspected_noop':
      return `动作已发送，但驱动怀疑未生效（${deliveryText}）；请先 computer_screenshot 验收当前界面，不要重复同一动作。${suffix}`
    case 'unverifiable':
    case 'refused':
    default:
      return `动作已发送，但驱动无法确认生效（${deliveryText}）；请先 computer_screenshot 验收当前界面，不要重复同一动作。${suffix}`
  }
}
