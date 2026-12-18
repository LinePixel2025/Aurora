/**
 * Computer Use 后端选择 / 生命周期装配层（v49，docs/06 §28.1）。
 *
 * - 默认 `powershell`：直接使用常驻 PowerShell 后端，不加载 Cua 模块；
 * - `cua`：会话开始时创建一个新的 `CuaBackend`（其 `ensureReady` 会先等上一次 Cua runtime
 *   清理完毕），会话结束即 `endSession + dispose`，下一次会话重新创建实例（SDK shutdown
 *   后不可复用）；
 * - 本类实现 `ComputerUseBackend` 并委托给当前 active 后端，`port.ts` 只持有这个稳定代理。
 *
 * 不 import electron、不 import 原生 SDK：便于单测 / 保持最小依赖。
 */
import type {
  BackendActionOutcome,
  BackendClickRequest,
  BackendDragRequest,
  BackendHealth,
  BackendHotkeyRequest,
  BackendPoint,
  BackendScrollRequest,
  BackendTypeRequest,
  BackendUiActionRequest,
  BackendUiActionResult,
  BackendUiFindFilter,
  BackendUiNode,
  BackendUiTreeOptions,
  BackendWindowInfo,
  ComputerUseBackend,
  ComputerUseBackendKind,
} from './backend.js'
import type { LaunchHostResult } from './launch.js'

export interface ComputerUseBackendProviderOptions {
  powershell: ComputerUseBackend
  /** 工厂：传入 beforeReady（等待上一 Cua runtime 清理） */
  createCua: (beforeReady: () => Promise<void>) => ComputerUseBackend
  logger: {
    info(message: string, detail?: Record<string, unknown>): void
    warn(message: string, detail?: Record<string, unknown>): void
    debug(message: string, detail?: Record<string, unknown>): void
  }
}

export class ComputerUseBackendProvider implements ComputerUseBackend {
  private readonly options: ComputerUseBackendProviderOptions
  private active: ComputerUseBackend
  private cua: ComputerUseBackend | undefined
  private cuaCleanup: Promise<void> = Promise.resolve()
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(options: ComputerUseBackendProviderOptions) {
    this.options = options
    this.active = options.powershell
  }

  get kind(): ComputerUseBackendKind {
    return this.active.kind
  }

  get available(): boolean {
    return this.active.available
  }

  /** 当前 active 后端（只读诊断 / 日志用） */
  get activeBackend(): ComputerUseBackend {
    return this.active
  }

  private detail(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error)
    return text.length <= 200 ? text : `${text.slice(0, 199)}…`
  }

  private scheduleRetire(cua: ComputerUseBackend): void {
    this.cuaCleanup = this.cuaCleanup.then(async () => {
      try {
        await cua.endSession()
      } catch (error) {
        this.options.logger.warn('Cua 会话结束清理失败', { error: this.detail(error) })
      }
      try {
        await cua.dispose()
      } catch (error) {
        this.options.logger.warn('Cua runtime 释放失败', { error: this.detail(error) })
      }
    })
  }

  /**
   * 会话开始时按配置选择并锁定后端。
   * - `powershell`：不触碰 Cua；
   * - `cua`：复用仍在线的 Cua 实例，或新建一个（ensureReady 等待上一轮清理）。
   */
  select(kind: ComputerUseBackendKind): ComputerUseBackend {
    if (this.disposed) {
      throw new Error('Computer Use 后端装配层已释放')
    }
    if (kind === 'powershell') {
      this.active = this.options.powershell
      return this.active
    }
    if (this.cua === undefined) {
      this.cua = this.options.createCua(() => this.cuaCleanup)
    }
    this.active = this.cua
    return this.active
  }

  /**
   * 同步结束当前会话的后端生命周期（service.onStopped 调用）：
   * Cua 实例退役为异步清理（endSession → dispose），下一次 select 会创建新实例并等待清理；
   * PowerShell 后端常驻，不杀宿主。
   */
  finishSession(): void {
    const cua = this.cua
    if (cua === undefined) {
      this.active = this.options.powershell
      return
    }
    this.cua = undefined
    this.active = this.options.powershell
    this.scheduleRetire(cua)
  }

  /** 等待 Cua 清理链（单测 / 诊断用） */
  async waitForCuaCleanup(): Promise<void> {
    await this.cuaCleanup
  }

  ensureReady(): Promise<BackendHealth> {
    return this.active.ensureReady()
  }

  async diagnose(): Promise<BackendHealth> {
    const backend = this.active
    const health = await backend.diagnose()
    if (backend.kind === 'cua' && !health.ready && this.cua === backend) {
      // 失败关闭后的 Cua 实例不可复用：退役它，下一次会话 / 诊断重新创建。
      this.cua = undefined
      this.active = this.options.powershell
      this.scheduleRetire(backend)
    }
    return health
  }

  async endSession(): Promise<void> {
    await this.active.endSession()
  }

  async dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposed = true
    const cua = this.cua
    this.cua = undefined
    this.active = this.options.powershell
    if (cua !== undefined) this.scheduleRetire(cua)
    this.disposePromise = (async () => {
      await this.cuaCleanup
      try {
        await this.options.powershell.dispose()
      } catch (error) {
        this.options.logger.warn('PowerShell 后端释放失败', { error: this.detail(error) })
      }
    })()
    return this.disposePromise
  }

  clearSession(): void {
    this.active.clearSession?.()
  }

  cursorGet(): Promise<BackendPoint> {
    return this.active.cursorGet()
  }

  mouseMove(point: BackendPoint, durationMs: number): Promise<BackendPoint> {
    return this.active.mouseMove(point, durationMs)
  }

  click(request: BackendClickRequest): Promise<BackendActionOutcome> {
    return this.active.click(request)
  }

  drag(request: BackendDragRequest): Promise<BackendActionOutcome> {
    return this.active.drag(request)
  }

  scroll(request: BackendScrollRequest): Promise<BackendActionOutcome> {
    return this.active.scroll(request)
  }

  typeText(request: BackendTypeRequest): Promise<BackendActionOutcome & { chars: number }> {
    return this.active.typeText(request)
  }

  hotkey(request: BackendHotkeyRequest): Promise<BackendActionOutcome> {
    return this.active.hotkey(request)
  }

  hitTest(point: BackendPoint): Promise<BackendWindowInfo | undefined> {
    return this.active.hitTest(point)
  }

  windowList(): Promise<BackendWindowInfo[]> {
    return this.active.windowList()
  }

  windowActive(): Promise<BackendWindowInfo | null> {
    return this.active.windowActive()
  }

  windowInfo(windowId: string): Promise<BackendWindowInfo | undefined> {
    return this.active.windowInfo(windowId)
  }

  windowActivate(windowId: string): Promise<{ activated: boolean; message?: string }> {
    return this.active.windowActivate(windowId)
  }

  windowMove(request: {
    windowId: string
    x: number
    y: number
    width: number
    height: number
  }): Promise<BackendWindowInfo> {
    return this.active.windowMove(request)
  }

  windowShow(
    windowId: string,
    state: 'minimize' | 'maximize' | 'restore',
  ): Promise<BackendWindowInfo> {
    return this.active.windowShow(windowId, state)
  }

  windowClose(windowId: string): Promise<void> {
    return this.active.windowClose(windowId)
  }

  appLaunch(command: string, args: string[]): Promise<LaunchHostResult> {
    return this.active.appLaunch(command, args)
  }

  uiTree(
    windowId: string,
    options: BackendUiTreeOptions,
  ): Promise<{ nodes: BackendUiNode[]; truncated: boolean }> {
    return this.active.uiTree(windowId, options)
  }

  uiFind(windowId: string, filter: BackendUiFindFilter): Promise<{ candidates: BackendUiNode[] }> {
    return this.active.uiFind(windowId, filter)
  }

  uiAction(windowId: string, request: BackendUiActionRequest): Promise<BackendUiActionResult> {
    return this.active.uiAction(windowId, request)
  }
}
