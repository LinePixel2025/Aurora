/**
 * Computer Use 驱动后端抽象（v49，docs/06 §28.1）。
 *
 * 纯类型 + 纯常量：不 import electron、不 import input-host（PowerShell 实现由
 * `powershell-backend.ts` 包装；Cua 实现在 `cua-backend.ts`）。
 *
 * 不可变边界：
 * - 授权 / 策略 / 坐标协议 / 浮层仍由 `service.ts` / `port.ts` / `policy.ts` 拥有；
 * - backend 只做「一次已被 Aurora 校验过的动作」的执行与回执；
 * - PowerShell 后端的回执不填 `effect` / `note`（保持既有模型文案逐字不变）。
 */
import type { LaunchHostResult } from './launch.js'

export type ComputerUseBackendKind = 'powershell' | 'cua'

export interface BackendWindowInfo {
  windowId: string
  title: string
  className: string
  pid: number
  exe: string
  bounds: { x: number; y: number; width: number; height: number }
  visible: boolean
  minimized: boolean
  maximized: boolean
  foreground: boolean
}

export type BackendDelivery = 'foreground' | 'background' | 'mixed'

export type BackendEffect = 'confirmed' | 'partial' | 'unverifiable' | 'suspected_noop' | 'refused'

export interface BackendActionOutcome {
  /** 实际使用的投递模式；PowerShell 恒为 'foreground' */
  delivery: BackendDelivery
  /** Cua 独有；PowerShell 不填，保持既有文案 */
  effect?: BackendEffect
  /** 已经发生过一次后台 → 前台显式升级 */
  escalated?: boolean
  /** 给模型 / 用户的一句补充说明（不含坐标、输入内容、截图） */
  note?: string
  hint?: string
}

export interface BackendPoint {
  x: number
  y: number
}

export interface BackendHealth {
  kind: ComputerUseBackendKind
  ready: boolean
  /** PowerShell 版本或 Cua driverVersion */
  version?: string
  uia?: boolean
  details?: Record<string, string | number | boolean>
}

export interface BackendClickRequest {
  /** 物理屏幕像素（Aurora 已按 ScreenView 从图片像素换算） */
  point: BackendPoint
  /** 命中测试后的目标窗口（pid / windowId / bounds 来自 probe） */
  target: BackendWindowInfo
  button: 'left' | 'right' | 'middle'
  count: number
  modifiers?: string[]
}

export interface BackendDragRequest {
  from: BackendPoint
  to: BackendPoint
  target: BackendWindowInfo
  button: 'left' | 'right' | 'middle'
  durationMs: number
  modifiers?: string[]
}

export interface BackendScrollRequest {
  at: BackendPoint
  target: BackendWindowInfo
  dx: number
  dy: number
  modifiers?: string[]
  /**
   * PowerShell 后端的既有行为：显式给了坐标时才先把真实指针移到 `at`；
   * 不给坐标（滚轮在当前指针处）不产生额外 `mouse_move`。Cua 后端不需要。
   */
  positionPointer?: boolean
}

export interface BackendTypeRequest {
  text: string
  submit: boolean
  delayMs: number
  target: BackendWindowInfo
}

export interface BackendHotkeyRequest {
  keys: string[]
  target: BackendWindowInfo
}

export interface BackendUiNode {
  /** 对模型展示的 path：Cua 为 element_token；PowerShell 为现有 path */
  path: string
  role?: string
  name?: string
  automationId?: string
  bounds?: { x: number; y: number; width: number; height: number }
  center?: { x: number; y: number }
  [key: string]: unknown
}

export interface BackendUiActionRequest {
  path: string
  action: string
  value?: string
}

export interface BackendUiTreeOptions {
  maxDepth: number
  maxNodes: number
}

export interface BackendUiFindFilter {
  nameContains: string
  role: string
}

export interface BackendUiActionResult {
  node?: BackendUiNode
  /** Cua 独有的投递回执（PowerShell 不填 → 文案逐字不变） */
  outcome?: BackendActionOutcome
}

export interface ComputerUseBackend {
  readonly kind: ComputerUseBackendKind
  readonly available: boolean

  // 健康 / 生命周期
  ensureReady(): Promise<BackendHealth>
  diagnose(): Promise<BackendHealth>
  /** 会话结束（Cua: endSession；PowerShell: 宿主持久化，空实现） */
  endSession(): Promise<void>
  /** 应用退出：PowerShell host.stop()；Cua endSession + shutdown + uniffiDestroy */
  dispose(): Promise<void>
  /** 会话级坐标空间清理（清 Cua 快照缓存；PowerShell 无状态） */
  clearSession?(): void

  // 指针 / 输入（唯一真正「可替换的执行引擎」）
  cursorGet(): Promise<BackendPoint>
  mouseMove(point: BackendPoint, durationMs: number): Promise<BackendPoint>
  click(request: BackendClickRequest): Promise<BackendActionOutcome>
  drag(request: BackendDragRequest): Promise<BackendActionOutcome>
  scroll(request: BackendScrollRequest): Promise<BackendActionOutcome>
  typeText(request: BackendTypeRequest): Promise<BackendActionOutcome & { chars: number }>
  hotkey(request: BackendHotkeyRequest): Promise<BackendActionOutcome>

  // 守卫读 + 窗口 / 启动 / UIA（Cua 有等价工具的由 Cua 做，缺口由守卫探针做；见 docs/06 §28.1）
  hitTest(point: BackendPoint): Promise<BackendWindowInfo | undefined>
  windowList(): Promise<BackendWindowInfo[]>
  windowActive(): Promise<BackendWindowInfo | null>
  windowInfo(windowId: string): Promise<BackendWindowInfo | undefined>
  windowActivate(windowId: string): Promise<{ activated: boolean; message?: string }>
  windowMove(request: {
    windowId: string
    x: number
    y: number
    width: number
    height: number
  }): Promise<BackendWindowInfo>
  windowShow(
    windowId: string,
    state: 'minimize' | 'maximize' | 'restore',
  ): Promise<BackendWindowInfo>
  windowClose(windowId: string): Promise<void>
  appLaunch(command: string, args: string[]): Promise<LaunchHostResult>

  uiTree(
    windowId: string,
    options: BackendUiTreeOptions,
  ): Promise<{ nodes: BackendUiNode[]; truncated: boolean }>
  uiFind(windowId: string, filter: BackendUiFindFilter): Promise<{ candidates: BackendUiNode[] }>
  uiAction(windowId: string, request: BackendUiActionRequest): Promise<BackendUiActionResult>
}

/** 守卫探针（CuaBackend 组合用；PowerShell 模式下由同一宿主实现）。 */
export interface ComputerUseGuardProbe {
  systemInfo(): Promise<{ powershell: string; uia: boolean }>
  hitTest(point: BackendPoint): Promise<BackendWindowInfo | undefined>
  windowList(): Promise<BackendWindowInfo[]>
  windowActive(): Promise<BackendWindowInfo | null>
  windowInfo(windowId: string): Promise<BackendWindowInfo | undefined>
  windowShow(
    windowId: string,
    state: 'minimize' | 'maximize' | 'restore',
  ): Promise<BackendWindowInfo>
  windowClose(windowId: string): Promise<void>
  mouseMove(point: BackendPoint, durationMs: number): Promise<BackendPoint>
  cursorGet(): Promise<BackendPoint>
  releaseAll(): Promise<void>
}

/** 两个物理点之间的欧氏距离（指针落点回执校验用）。 */
export function backendPointDistance(left: BackendPoint, right: BackendPoint): number {
  return Math.hypot(left.x - right.x, left.y - right.y)
}

/** 把后端回执的补充说明拼在既有结果文案末尾；PowerShell 回执没有 note → 原样返回。 */
export function appendBackendOutcome(base: string, outcome: BackendActionOutcome): string {
  const extra = [outcome.note, outcome.hint].filter(
    (item): item is string => item !== undefined && item.trim() !== '',
  )
  return extra.length === 0 ? base : `${base}${extra.join(' ')}`
}

/** Cua 回合的结果是否带有后端独有字段（用于让默认 PowerShell 文案保持逐字不变）。 */
export function isDetailedBackendOutcome(outcome: BackendActionOutcome): boolean {
  return (
    outcome.effect !== undefined ||
    outcome.escalated !== undefined ||
    outcome.note !== undefined ||
    outcome.hint !== undefined
  )
}
