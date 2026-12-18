/**
 * 可选的 Cua Driver 后端（v49，docs/06 §28.1）——默认不启用，只有
 * `computerUse.backend === 'cua'` 的会话才会动态加载 `@trycua/cua-driver`（0.76.2）。
 *
 * 边界（与 docs/06 §28.1 对称）：
 * - 授权 / 策略 / 坐标协议 / 浮层由 `service.ts` / `port.ts` 拥有；本文件只执行已校验动作；
 * - `@trycua/cua-driver` 走动态 `import()`（主进程产物是 CJS，不能顶层 require ESM）并
 *   `CuaDriver.create({ embedded: true })` 同进程运行；不启动 daemon / 子进程；
 * - 缺工具 / 缺策略字段的 op 固定交给注入的 `ComputerUseGuardProbe`（静态分工）；
 *   Cua 的运行时拒绝绝不偷偷换给 PowerShell 执行；
 * - 失败关闭：握手 / 超时 / 未知异常 → 标记实例失效、拒绝后续调用、`onCrash` 只调用一次；
 *   迟到结果由 epoch 丢弃。
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  BackendActionOutcome,
  BackendClickRequest,
  BackendDragRequest,
  BackendEffect,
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
  ComputerUseGuardProbe,
} from './backend.js'
import {
  CUA_CONTRACT_VERSION,
  CUA_DRIVER_VERSION,
  combineCuaEffects,
  describeCuaOutcomeNote,
  findCuaElementToken,
  isSingleKeyHotkey,
  mapCuaFailure,
  normalizeCuaKeys,
  normalizeCuaModifiers,
  parseCuaSnapshotElements,
  splitCuaScroll,
  summarizeCuaResult,
  summarizeCuaThrown,
  toCuaWindowPoint,
  validateCuaHandshake,
  type CuaEffect,
  type CuaFailureMapping,
  type CuaHandshakeMetadata,
  type CuaOutcomeSummary,
  type CuaSnapshotElement,
  type CuaSnapshotGeometry,
  type CuaToolResultLike,
} from './cua-tool-map.js'
import { LAUNCH_WINDOW_WAIT_MS, type LaunchHostResult } from './launch.js'
import { normalizeExeName } from './policy.js'

// ── 最小结构类型（避免值导入原生模块；测试可注入 fake）────────────────────

export interface CuaDriverClient {
  metadata(): Promise<CuaHandshakeMetadata>
  listToolsJson(): Promise<string>
  startSession(input: { session?: string }): Promise<unknown>
  endSession(input: { session: string }): Promise<unknown>
  setAgentCursorEnabled(input: { session: string; enabled: boolean }): Promise<CuaToolResultLike>
  callTool(
    name: string,
    argumentsJson: string,
    options?: { signal: AbortSignal },
  ): Promise<CuaToolResultLike>
  shutdown(): Promise<void>
  uniffiDestroy?(): void
}

export interface CuaDriverModuleLike {
  CuaDriver: {
    create(options?: { embedded?: boolean; claudeCodeCompatibility?: boolean }): CuaDriverClient
  }
}

export interface CuaBackendOptions {
  guard: ComputerUseGuardProbe
  logger: {
    info(message: string, detail?: Record<string, unknown>): void
    warn(message: string, detail?: Record<string, unknown>): void
    debug(message: string, detail?: Record<string, unknown>): void
  }
  onCrash?: (reason: string) => void
  /** 测试注入；缺省为动态 import('@trycua/cua-driver') */
  loadDriver?: () => Promise<CuaDriverModuleLike>
  timeoutMs?: number
  teardownTimeoutMs?: number
  /** 公开 session label；缺省每次实例随机生成（不含用户 / 路径信息） */
  sessionLabel?: string
  /** 下一次 ensureReady 之前等待（装配层用来串行上一次 Cua runtime 的清理） */
  beforeReady?: () => Promise<void>
  /** launch_app 之后等待新窗口的上限（测试可缩短）；缺省 LAUNCH_WINDOW_WAIT_MS */
  launchWindowWaitMs?: number
  /** bring_to_front 成功后校验真实前台的等待（测试可设 0） */
  activateVerifyDelayMs?: number
  now?: () => number
  available?: boolean
}

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_TEARDOWN_TIMEOUT_MS = 3_000
const LAUNCH_POLL_INTERVAL_MS = 150
const ACTIVATE_VERIFY_DELAY_MS = 120

export class CuaBackendError extends Error {
  readonly code: string
  readonly fatal: boolean

  constructor(code: string, message: string, fatal = false) {
    super(message)
    this.name = 'CuaBackendError'
    this.code = code
    this.fatal = fatal
  }
}

class CuaTimeoutError extends Error {
  readonly label: string
  readonly ms: number

  constructor(label: string, ms: number) {
    super(`Cua 调用 ${label} 超时（${ms}ms）`)
    this.name = 'CuaTimeoutError'
    this.label = label
    this.ms = ms
  }
}

class CuaHandshakeIssue extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CuaHandshakeIssue'
  }
}

interface CuaCallEvaluation {
  result?: CuaToolResultLike
  summary: CuaOutcomeSummary
  mapping?: CuaFailureMapping
}

interface SingleInputResult {
  summary: CuaOutcomeSummary
  delivery: 'background' | 'foreground'
  /** 本次调用内部发生了后台 → 前台显式重试 */
  retriedForeground: boolean
}

function asRecordLocal(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asStringLocal(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumberLocal(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function errorDetail(error: unknown, max = 160): string {
  let text = error instanceof Error ? error.message : String(error ?? '未知错误')
  text = text.replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function parseHwnd(windowId: string): number {
  const value = Number(windowId.trim())
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CuaBackendError(
      'E_CU_WINDOW_NOT_FOUND',
      '窗口 id 无效；请重新 computer_window list / active。（E_CU_WINDOW_NOT_FOUND）',
    )
  }
  return value
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function toBackendEffect(effect: CuaEffect): BackendEffect {
  switch (effect) {
    case 'confirmed':
    case 'partial':
    case 'suspected_noop':
      return effect
    case 'unverifiable':
    case 'unknown':
    default:
      return 'unverifiable'
  }
}

function shortCommandName(command: string): string {
  const parts = command
    .trim()
    .replace(/^"+|"+$/g, '')
    .split(/[\\/]/)
  return parts[parts.length - 1] ?? command
}

/**
 * 可选的 Cua Driver 后端实现（同进程 SDK，路径 A）。
 */
export class CuaBackend implements ComputerUseBackend {
  readonly kind = 'cua' as const
  private readonly options: CuaBackendOptions
  private readonly sessionLabelValue: string
  private readonly timeoutMs: number
  private readonly teardownTimeoutMs: number

  private driver: CuaDriverClient | undefined
  private sessionActive = false
  private readyHealth: BackendHealth | undefined
  private starting: Promise<BackendHealth> | undefined
  private invalidated: CuaBackendError | undefined
  private closing = false
  private disposed = false
  private crashReported = false
  /** 代数：失效 / 处置时递增；迟到结果按 epoch 丢弃 */
  private epoch = 0
  private queue: Promise<void> = Promise.resolve()
  /** 本 Cua session 内已有原生分辨率窗口快照的 windowKey → 截图几何 */
  private readonly snapshots = new Map<string, CuaSnapshotGeometry>()
  /** 最近一次 get_window_state 的元素表（windowKey → token / 局部 frame / actions） */
  private readonly snapshotElements = new Map<string, CuaSnapshotElement[]>()
  /** 最近 uiTree / uiFind 返回的 token → 节点（uiAction 用来校验 actions / 回显） */
  private readonly uiNodes = new Map<string, BackendUiNode>()
  private teardownPromise: Promise<void> | undefined

  constructor(options: CuaBackendOptions) {
    this.options = options
    this.sessionLabelValue = options.sessionLabel ?? `aurora-cu-${randomUUID()}`
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.teardownTimeoutMs = options.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS
  }

  get available(): boolean {
    return this.options.available ?? process.platform === 'win32'
  }

  /** 仅供日志 / 单测：当前公开 session label */
  get sessionLabel(): string {
    return this.sessionLabelValue
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private get currentEpoch(): number {
    return this.epoch
  }

  // ── 队列 / 失效关闭 ──────────────────────────────────────────────────────

  private assertUsable(): void {
    if (this.invalidated !== undefined) throw this.invalidated
    if (this.closing || this.disposed) {
      throw new CuaBackendError(
        'E_CU_HOST_FAILED',
        'Cua 驱动会话已结束；可重新 computer_start，或在设置切回 PowerShell。（E_CU_HOST_FAILED）',
      )
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      this.assertUsable()
      return await task()
    })
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 清理 / dispose 用：即使实例已失效也排队执行（仍与在途任务串行）。 */
  private enqueueTeardown<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private fatalize(error: CuaBackendError): CuaBackendError {
    if (this.invalidated !== undefined) return this.invalidated
    this.epoch += 1
    this.invalidated = error
    this.readyHealth = undefined
    this.snapshots.clear()
    this.snapshotElements.clear()
    this.uiNodes.clear()
    this.options.logger.warn('Cua 驱动失效，失败关闭', { code: error.code })
    if (!this.crashReported) {
      this.crashReported = true
      void this.scheduleCleanup()
      try {
        this.options.onCrash?.(`${error.code}: ${error.message}`)
      } catch (crashError) {
        this.options.logger.warn('Cua 失效回调抛出', { error: errorDetail(crashError) })
      }
    }
    return error
  }

  private fatalizeTimeout(label: string): CuaBackendError {
    this.options.logger.warn('Cua 驱动调用超时', { label, timeoutMs: this.timeoutMs })
    return this.fatalize(
      new CuaBackendError(
        'E_CU_HOST_TIMEOUT',
        '驱动响应超时，会话已结束；请重新 computer_start。（E_CU_HOST_TIMEOUT）',
        true,
      ),
    )
  }

  private mappingError(mapping: CuaFailureMapping, prefix = ''): CuaBackendError {
    const message = prefix === '' ? mapping.message : `${prefix}${mapping.message}`
    const error = new CuaBackendError(mapping.auroraCode, message, mapping.fatal)
    return mapping.fatal ? this.fatalize(error) : error
  }

  private scheduleCleanup(): Promise<void> {
    if (this.teardownPromise !== undefined) return this.teardownPromise
    this.teardownPromise = this.enqueueTeardown(async () => {
      this.epoch += 1
      const driver = this.driver
      const wasActive = this.sessionActive
      this.sessionActive = false
      this.readyHealth = undefined
      this.snapshots.clear()
      this.snapshotElements.clear()
      this.uiNodes.clear()
      if (driver === undefined) return
      if (wasActive) {
        try {
          await this.withTimeout(
            Promise.resolve(driver.endSession({ session: this.sessionLabelValue })),
            'end_session',
            this.teardownTimeoutMs,
          )
        } catch (error) {
          this.options.logger.warn('Cua end_session 清理失败', { error: errorDetail(error) })
        }
      }
      let destroySafe = false
      try {
        await this.withTimeout(
          Promise.resolve(driver.shutdown()),
          'shutdown',
          this.teardownTimeoutMs,
        )
        destroySafe = true
      } catch (error) {
        if (!(error instanceof CuaTimeoutError)) destroySafe = true
        this.options.logger.warn('Cua shutdown 清理失败', { error: errorDetail(error) })
      }
      if (destroySafe) {
        try {
          driver.uniffiDestroy?.()
        } catch (error) {
          this.options.logger.warn('Cua uniffiDestroy 失败', { error: errorDetail(error) })
        }
      }
      if (this.driver === driver) this.driver = undefined
    })
    return this.teardownPromise
  }

  private withTimeout<T>(
    promise: Promise<T>,
    label: string,
    timeoutMs: number = this.timeoutMs,
    controller?: AbortController,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        try {
          controller?.abort()
        } catch {
          // 中止失败不掩盖超时本身
        }
        reject(new CuaTimeoutError(label, timeoutMs))
      }, timeoutMs)
      promise.then(
        (value) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(value)
        },
        (error: unknown) => {
          if (done) return
          done = true
          clearTimeout(timer)
          // 保留原始错误对象：DriverError 的 tag / inner 是 UniFFI 对象属性，重新包装会丢。
          reject(error)
        },
      )
    })
  }

  // ── 握手 / 生命周期 ──────────────────────────────────────────────────────

  private async loadDriverModule(): Promise<CuaDriverModuleLike> {
    if (this.options.loadDriver !== undefined) return this.options.loadDriver()
    // V13 打包实测：从 app.asar 逻辑路径 import 时 import.meta.url 仍是 app.asar/...，
    // Cua 原生 runtime 用它拼 DLL 的绝对路径 → OS 无法 dlopen asar 内路径（os error 126）。
    // 因此打包态优先从 app.asar.unpacked 的真实路径动态 import（该路径由 electron-builder
    // 的 asarUnpack 保证存在）；开发态 / 非 Electron 环境仍走普通包名解析。
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    if (typeof resourcesPath === 'string' && resourcesPath !== '') {
      const unpackedEntry = join(
        resourcesPath,
        'app.asar.unpacked',
        'node_modules',
        '@trycua',
        'cua-driver',
        'dist',
        'index.js',
      )
      if (existsSync(unpackedEntry)) {
        const imported = (await import(
          pathToFileURL(unpackedEntry).href
        )) as unknown as CuaDriverModuleLike
        return imported
      }
    }
    // 主进程产物是 CJS：动态 import ESM 才能加载 @trycua/cua-driver；默认 powershell 永不执行到这里。
    const imported = (await import('@trycua/cua-driver')) as unknown as CuaDriverModuleLike
    return imported
  }

  ensureReady(): Promise<BackendHealth> {
    if (
      this.readyHealth !== undefined &&
      this.sessionActive &&
      this.driver !== undefined &&
      this.invalidated === undefined &&
      !this.closing
    ) {
      return Promise.resolve(this.readyHealth)
    }
    if (this.starting !== undefined) return this.starting
    this.starting = this.enqueue(() => this.startInternal()).finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private async startInternal(): Promise<BackendHealth> {
    try {
      if (this.driver === undefined) {
        if (this.options.beforeReady !== undefined) await this.options.beforeReady()
        const module = await this.loadDriverModule()
        const created = module.CuaDriver.create({ embedded: true })
        if (created === undefined || created === null) {
          throw new CuaHandshakeIssue('CuaDriver.create 未返回 runtime')
        }
        this.driver = created
      }
      const driver = this.driver
      const metadata = await this.withTimeout(driver.metadata(), 'metadata')
      const toolsJson = await this.withTimeout(driver.listToolsJson(), 'listToolsJson')
      const validation = validateCuaHandshake(metadata, toolsJson)
      if (!validation.ok) {
        throw new CuaHandshakeIssue(validation.issues.slice(0, 3).join('；'))
      }
      if (!this.sessionActive) {
        await this.withTimeout(
          Promise.resolve(driver.startSession({ session: this.sessionLabelValue })),
          'start_session',
        )
        this.sessionActive = true
      }
      // 显式关闭 Cua 自己的 agent cursor overlay（每次 startSession 之后、任何动作之前）。
      const cursorDisabled = await this.withTimeout(
        Promise.resolve(
          driver.setAgentCursorEnabled({ session: this.sessionLabelValue, enabled: false }),
        ),
        'set_agent_cursor_enabled',
      )
      const cursorSummary = summarizeCuaResult(cursorDisabled)
      if (cursorSummary.failed) {
        throw new CuaHandshakeIssue(
          `关闭 Cua overlay 失败（${cursorSummary.errorCode ?? 'unknown'}）`,
        )
      }
      this.snapshots.clear()
      this.snapshotElements.clear()
      this.uiNodes.clear()
      this.readyHealth = {
        kind: 'cua',
        ready: true,
        version: CUA_DRIVER_VERSION,
        details: {
          contractVersion: CUA_CONTRACT_VERSION,
          embedded: true,
          tools: validation.toolCount,
        },
      }
      this.options.logger.info('Cua 驱动已就绪', {
        driverVersion: CUA_DRIVER_VERSION,
        contractVersion: CUA_CONTRACT_VERSION,
        embedded: true,
        tools: validation.toolCount,
      })
      return this.readyHealth
    } catch (error) {
      throw this.handleStartFailure(error)
    }
  }

  private handleStartFailure(error: unknown): CuaBackendError {
    if (this.invalidated !== undefined) return this.invalidated
    if (error instanceof CuaTimeoutError) return this.fatalizeTimeout(error.label)
    if (error instanceof CuaBackendError) {
      return error.fatal ? this.fatalize(error) : error
    }
    const detail = errorDetail(error)
    return this.fatalize(
      new CuaBackendError(
        'E_CU_HOST_START_FAILED',
        `Cua 驱动后端启动失败（${detail}）；会话不可用，可在设置切回 PowerShell。（E_CU_HOST_START_FAILED）`,
        true,
      ),
    )
  }

  async diagnose(): Promise<BackendHealth> {
    let probe: { powershell: string; uia: boolean } | undefined
    let probeError: string | undefined
    try {
      probe = await this.options.guard.systemInfo()
    } catch (error) {
      probeError = errorDetail(error)
    }
    const probeDetails: Record<string, string | number | boolean> = {
      ...(probe === undefined ? {} : { powershell: probe.powershell }),
      ...(probeError === undefined ? {} : { probeError }),
      ...(probe === undefined ? {} : { uia: probe.uia }),
    }
    try {
      const health = await this.ensureReady()
      return {
        kind: 'cua',
        ready: probe !== undefined && health.ready,
        ...(health.version === undefined ? {} : { version: health.version }),
        ...(probe === undefined ? {} : { uia: probe.uia }),
        details: {
          ...probeDetails,
          ...(health.details ?? {}),
          ...(probe === undefined ? { error: probeError ?? '探测 PowerShell / UIA 失败' } : {}),
        },
      }
    } catch (error) {
      const detail = errorDetail(error, 240)
      return {
        kind: 'cua',
        ready: false,
        ...(probe === undefined ? {} : { uia: probe.uia }),
        details: {
          ...probeDetails,
          error: detail,
        },
      }
    }
  }

  async endSession(): Promise<void> {
    if (this.disposed && this.teardownPromise !== undefined) {
      await this.teardownPromise
      return
    }
    if (this.driver === undefined && !this.sessionActive) {
      this.readyHealth = undefined
      this.snapshots.clear()
      this.snapshotElements.clear()
      this.uiNodes.clear()
      return
    }
    await this.enqueueTeardown(async () => {
      const driver = this.driver
      const wasActive = this.sessionActive
      this.sessionActive = false
      this.readyHealth = undefined
      this.snapshots.clear()
      this.snapshotElements.clear()
      this.uiNodes.clear()
      if (driver !== undefined && wasActive) {
        try {
          await this.withTimeout(
            Promise.resolve(driver.endSession({ session: this.sessionLabelValue })),
            'end_session',
            this.teardownTimeoutMs,
          )
        } catch (error) {
          this.options.logger.warn('Cua end_session 失败', { error: errorDetail(error) })
        }
      }
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.closing = true
    await this.scheduleCleanup()
    this.disposed = true
  }

  clearSession(): void {
    this.snapshots.clear()
    this.snapshotElements.clear()
    this.uiNodes.clear()
  }

  // ── 工具调用基础设施 ─────────────────────────────────────────────────────

  private requireDriver(): CuaDriverClient {
    const driver = this.driver
    if (driver === undefined) {
      throw new CuaBackendError(
        'E_CU_HOST_FAILED',
        'Cua 驱动尚未就绪，Computer Use 会话已结束；可重新 computer_start，或在设置切回 PowerShell。（E_CU_HOST_FAILED）',
        true,
      )
    }
    return driver
  }

  private async callToolRaw(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<CuaToolResultLike> {
    const driver = this.requireDriver()
    const startEpoch = this.currentEpoch
    const controller = new AbortController()
    const result = await this.withTimeout(
      driver.callTool(tool, JSON.stringify(args), { signal: controller.signal }),
      tool,
      this.timeoutMs,
      controller,
    )
    if (this.currentEpoch !== startEpoch) {
      // 代数已变：迟到结果直接丢弃（不再更新任何状态 / 缓存）
      throw (
        this.invalidated ??
        new CuaBackendError(
          'E_CU_HOST_FAILED',
          'Cua 驱动会话已结束；可重新 computer_start，或在设置切回 PowerShell。（E_CU_HOST_FAILED）',
          true,
        )
      )
    }
    return result
  }

  private async callToolForEvaluation(
    tool: string,
    args: Record<string, unknown>,
    foregroundAttempted: boolean,
  ): Promise<CuaCallEvaluation> {
    let result: CuaToolResultLike
    try {
      result = await this.callToolRaw(tool, args)
    } catch (error) {
      if (error instanceof CuaTimeoutError) throw this.fatalizeTimeout(error.label)
      if (error instanceof CuaBackendError) throw error
      const summary = summarizeCuaThrown(error)
      const mapping = mapCuaFailure({ ...summary, tool, foregroundAttempted })
      return { summary, mapping }
    }
    const summary = summarizeCuaResult(result)
    const mapping = summary.failed
      ? mapCuaFailure({ ...summary, tool, foregroundAttempted })
      : undefined
    return { result, summary, mapping }
  }

  private finalizeOutcome(
    summary: CuaOutcomeSummary,
    delivery: 'background' | 'foreground' | 'mixed',
    escalated: boolean,
  ): BackendActionOutcome {
    const effect = toBackendEffect(summary.effect)
    return {
      delivery,
      effect,
      ...(escalated ? { escalated: true } : {}),
      note: describeCuaOutcomeNote({
        effect,
        delivery,
        escalated,
        ...(summary.hint === undefined ? {} : { hint: summary.hint }),
      }),
    }
  }

  /** 单次工具调用（无坐标快照前置）：background → 仅结构化未发送拒绝时显式 foreground 一次。 */
  private async runSingleInput(
    tool: string,
    buildArgs: (delivery: 'background' | 'foreground') => Record<string, unknown>,
    options: { startForeground?: boolean } = {},
  ): Promise<SingleInputResult> {
    const startForeground = options.startForeground === true
    const firstDelivery: 'background' | 'foreground' = startForeground ? 'foreground' : 'background'
    const first = await this.callToolForEvaluation(tool, buildArgs(firstDelivery), startForeground)
    if (first.mapping === undefined) {
      return { summary: first.summary, delivery: firstDelivery, retriedForeground: false }
    }
    if (first.mapping.retryForeground && !startForeground) {
      const retry = await this.callToolForEvaluation(tool, buildArgs('foreground'), true)
      if (retry.mapping === undefined) {
        return { summary: retry.summary, delivery: 'foreground', retriedForeground: true }
      }
      throw this.mappingError(retry.mapping)
    }
    throw this.mappingError(first.mapping)
  }

  private geometryFromStructured(
    structured: Record<string, unknown>,
    target: BackendWindowInfo,
    fallback?: CuaSnapshotGeometry,
  ): CuaSnapshotGeometry {
    const cuaBoundsRaw = asRecordLocal(structured['window_bounds'] ?? structured['windowBounds'])
    const cuaBoundsX = cuaBoundsRaw === undefined ? undefined : asNumberLocal(cuaBoundsRaw['x'])
    const cuaBoundsY = cuaBoundsRaw === undefined ? undefined : asNumberLocal(cuaBoundsRaw['y'])
    const cuaBoundsW =
      cuaBoundsRaw === undefined
        ? undefined
        : asNumberLocal(cuaBoundsRaw['width'] ?? cuaBoundsRaw['w'])
    const cuaBoundsH =
      cuaBoundsRaw === undefined
        ? undefined
        : asNumberLocal(cuaBoundsRaw['height'] ?? cuaBoundsRaw['h'])
    const cuaWindowBounds =
      cuaBoundsX !== undefined &&
      cuaBoundsY !== undefined &&
      cuaBoundsW !== undefined &&
      cuaBoundsH !== undefined
        ? { x: cuaBoundsX, y: cuaBoundsY, width: cuaBoundsW, height: cuaBoundsH }
        : undefined
    const width =
      asNumberLocal(structured['screenshot_width'] ?? structured['screenshotWidth']) ??
      fallback?.width ??
      cuaWindowBounds?.width ??
      target.bounds.width
    const height =
      asNumberLocal(structured['screenshot_height'] ?? structured['screenshotHeight']) ??
      fallback?.height ??
      cuaWindowBounds?.height ??
      target.bounds.height
    const windowBounds = cuaWindowBounds ?? fallback?.windowBounds
    return {
      width,
      height,
      ...(windowBounds === undefined ? {} : { windowBounds }),
    }
  }

  private async ensureWindowSnapshot(
    target: BackendWindowInfo,
    force = false,
  ): Promise<CuaSnapshotGeometry> {
    const key = target.windowId.trim().toLowerCase()
    const cached = this.snapshots.get(key)
    if (cached !== undefined && !force) return cached
    const hwnd = parseHwnd(target.windowId)
    const evaluation = await this.callToolForEvaluation(
      'get_window_state',
      {
        session: this.sessionLabelValue,
        pid: target.pid,
        window_id: hwnd,
        tree_format: 'elements',
        include_screenshot: true,
        include_accessibility_tree: true,
        max_image_dimension: 0,
        full_output: true,
      },
      false,
    )
    if (evaluation.mapping !== undefined) throw this.mappingError(evaluation.mapping)
    const structured = evaluation.summary.structured ?? {}
    const geometry = this.geometryFromStructured(structured, target, this.snapshots.get(key))
    // 图像只在后端内部用于满足 Cua 的 screenshot-context 前置；丢弃，不进模型 / 不写盘。
    // 元素 token 与本次 snapshot_id 绑定：快照刷新后旧 token 失效，同步清空 uiNodes。
    this.snapshots.set(key, geometry)
    this.snapshotElements.set(key, parseCuaSnapshotElements(structured, geometry))
    this.uiNodes.clear()
    return geometry
  }

  /**
   * 坐标类动作的公共重试逻辑：
   * - 缺少同会话窗口快照 → 内部补一次原生分辨率 get_window_state（丢弃图）后重试；
   * - 结构化「未发送」的后台拒绝 → 只对同一动作显式重试一次 foreground；
   * - 其他拒绝按映射表抛可读错误；fatal → 失败关闭。
   */
  private async attemptCoordinateTool(params: {
    tool: string
    target: BackendWindowInfo
    /** 首次调用是否直接用 foreground（scroll 已升级后的后续步骤 / Chromium 拖拽特例） */
    startForeground: boolean
    /** 逻辑动作此前是否已因后台拒绝升级过（只影响回执文案的 escalated 标记） */
    escalatedBefore?: boolean
    geometry?: CuaSnapshotGeometry
    /** 内部复用的 element_token 失效（view_stale）时通知调用方清掉过期元素表 */
    onTokenStale?: () => void
    buildArgs: (
      delivery: 'background' | 'foreground',
      geometry: CuaSnapshotGeometry,
      context: { allowToken: boolean },
    ) => Record<string, unknown>
  }): Promise<{
    summary: CuaOutcomeSummary
    delivery: 'background' | 'foreground'
    escalated: boolean
    geometry: CuaSnapshotGeometry
  }> {
    let geometry = params.geometry ?? (await this.ensureWindowSnapshot(params.target))
    let delivery: 'background' | 'foreground' = params.startForeground ? 'foreground' : 'background'
    let escalated = params.escalatedBefore === true
    let snapshotRetried = false
    // 内部复用的 token 不是模型给的 path：界面变化使其失效（view_stale）时不能把
    // E_CU_VIEW_STALE 抛给模型，按阶段 5 设计回退原坐标路径重试一次（同投递模式）。
    let allowToken = true
    let tokenStaleReported = false
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const args = params.buildArgs(delivery, geometry, { allowToken })
      const usedToken = typeof args['element_token'] === 'string'
      const evaluation = await this.callToolForEvaluation(
        params.tool,
        args,
        delivery === 'foreground',
      )
      if (evaluation.mapping === undefined) {
        return { summary: evaluation.summary, delivery, escalated, geometry }
      }
      if (evaluation.mapping.kind === 'view_stale' && usedToken) {
        allowToken = false
        if (!tokenStaleReported) {
          tokenStaleReported = true
          params.onTokenStale?.()
        }
        continue
      }
      if (evaluation.mapping.needsSnapshot && !snapshotRetried) {
        snapshotRetried = true
        geometry = await this.ensureWindowSnapshot(params.target, true)
        continue
      }
      if (evaluation.mapping.retryForeground && delivery === 'background') {
        delivery = 'foreground'
        escalated = true
        continue
      }
      throw this.mappingError(evaluation.mapping)
    }
    throw this.mappingError(
      mapCuaFailure({ errorCode: 'cua_retry_budget_exhausted', effect: 'refused', isError: true }),
    )
  }

  // ── 指针 / 输入 ──────────────────────────────────────────────────────────

  async cursorGet(): Promise<BackendPoint> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const evaluation = await this.callToolForEvaluation(
        'get_cursor_position',
        { session: this.sessionLabelValue },
        false,
      )
      if (evaluation.mapping !== undefined) throw this.mappingError(evaluation.mapping)
      const structured = evaluation.summary.structured
      const x = asNumberLocal(structured?.['x'])
      const y = asNumberLocal(structured?.['y'])
      if (x !== undefined && y !== undefined) return { x, y }
      const match = /\((-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\)/.exec(
        evaluation.result?.text ?? '',
      )
      if (match !== null) {
        const parsedX = Number(match[1])
        const parsedY = Number(match[2])
        if (Number.isFinite(parsedX) && Number.isFinite(parsedY)) {
          return { x: parsedX, y: parsedY }
        }
      }
      throw this.fatalize(
        new CuaBackendError(
          'E_CU_BACKEND_PROTOCOL',
          'Cua 驱动返回了无法识别的光标位置格式；Computer Use 会话已结束，请重新 computer_start。（E_CU_BACKEND_PROTOCOL）',
          true,
        ),
      )
    })
  }

  async mouseMove(point: BackendPoint, durationMs: number): Promise<BackendPoint> {
    return this.options.guard.mouseMove(point, durationMs)
  }

  async click(request: BackendClickRequest): Promise<BackendActionOutcome> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const target = request.target
      const hwnd = parseHwnd(target.windowId)
      const modifiers = normalizeCuaModifiers(request.modifiers)
      const canUseInvokeToken =
        request.button === 'left' && request.count === 1 && modifiers.length === 0
      const key = target.windowId.trim().toLowerCase()
      const result = await this.attemptCoordinateTool({
        tool: 'click',
        target,
        startForeground: false,
        onTokenStale: () => {
          this.snapshotElements.delete(key)
        },
        buildArgs: (delivery, geometry, context) => {
          const local = toCuaWindowPoint(request.point, target.bounds, geometry)
          if (delivery === 'background' && context.allowToken && canUseInvokeToken) {
            const token = findCuaElementToken(this.snapshotElements.get(key) ?? [], local, 'invoke')
            if (token !== undefined) {
              return {
                session: this.sessionLabelValue,
                element_token: token,
                delivery_mode: delivery,
              }
            }
          }
          return {
            session: this.sessionLabelValue,
            pid: target.pid,
            window_id: hwnd,
            x: local.x,
            y: local.y,
            button: request.button,
            count: request.count,
            ...(modifiers.length === 0 ? {} : { modifier: modifiers }),
            delivery_mode: delivery,
          }
        },
      })
      return this.finalizeOutcome(result.summary, result.delivery, result.escalated)
    })
  }

  async drag(request: BackendDragRequest): Promise<BackendActionOutcome> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const target = request.target
      const hwnd = parseHwnd(target.windowId)
      const modifiers = normalizeCuaModifiers(request.modifiers)
      // V7 实测：Cua 的 background drag 在 Chromium / Electron（Chrome_WidgetWin_1）上
      // 要么返回 background_occluded，要么返回 unverifiable 但页面没有收到 mousedown
      // （posted 事件被 Chromium 丢弃）。这里仅对已知无法后台拖拽的 Chromium/Electron 窗口
      // **直接**用 foreground（不是对 unverifiable 的隐式重试，也不重放已发送输入），
      // 其它窗口仍默认 background；不改为 PowerShell 回退。
      const chromiumLike = /chrome_widgetwin|chromium|electron/i.test(target.className ?? '')
      const result = await this.attemptCoordinateTool({
        tool: 'drag',
        target,
        startForeground: chromiumLike,
        escalatedBefore: false,
        buildArgs: (delivery, geometry) => {
          const from = toCuaWindowPoint(request.from, target.bounds, geometry)
          const to = toCuaWindowPoint(request.to, target.bounds, geometry)
          return {
            session: this.sessionLabelValue,
            pid: target.pid,
            window_id: hwnd,
            from_x: from.x,
            from_y: from.y,
            to_x: to.x,
            to_y: to.y,
            button: request.button,
            duration_ms: Math.max(0, Math.min(10_000, Math.round(request.durationMs))),
            ...(modifiers.length === 0 ? {} : { modifier: modifiers }),
            delivery_mode: delivery,
          }
        },
      })
      return this.finalizeOutcome(result.summary, result.delivery, result.escalated)
    })
  }

  async scroll(request: BackendScrollRequest): Promise<BackendActionOutcome> {
    if ((request.modifiers?.length ?? 0) > 0) {
      throw new CuaBackendError(
        'E_CU_BACKEND_UNSUPPORTED',
        '当前 Cua 后端不支持带修饰键的滚动；请去掉修饰键，或切回 PowerShell。（E_CU_BACKEND_UNSUPPORTED）',
      )
    }
    const steps = splitCuaScroll(request.dx, request.dy)
    if (steps.length === 0) return { delivery: 'background', effect: 'confirmed' }
    await this.ensureReady()
    return this.enqueue(async () => {
      const target = request.target
      const hwnd = parseHwnd(target.windowId)
      const key = target.windowId.trim().toLowerCase()
      // 实测（阶段 5）：Cua 0.76.2 的 UIA element_token scroll 在 Chromium / Electron 列表上
      // 会“成功回执但隔次 no-op”（连续 10 次仅 5 次真正移动，等待 1.5s 仍不变）；目前只验证了
      // WinForms10 类目标（20/20 逐次生效）。因此只对已验证的 WinForms10 类尝试 token，
      // Chromium/Electron 与其它未验证类都保留坐标路径（后台拒绝 → 显式前台重试一次）。
      const tokenScrollSupported = /^WindowsForms10\./i.test(target.className ?? '')
      let geometry: CuaSnapshotGeometry | undefined
      let escalated = false
      let usedBackground = false
      let usedForeground = false
      const effects: CuaEffect[] = []
      let hint: string | undefined
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index]!
        try {
          const result = await this.attemptCoordinateTool({
            tool: 'scroll',
            target,
            startForeground: escalated,
            escalatedBefore: escalated,
            ...(geometry === undefined ? {} : { geometry }),
            onTokenStale: () => {
              this.snapshotElements.delete(key)
            },
            buildArgs: (delivery, snapshotGeometry, context) => {
              const local = toCuaWindowPoint(request.at, target.bounds, snapshotGeometry)
              if (delivery === 'background' && context.allowToken && tokenScrollSupported) {
                const token = findCuaElementToken(
                  this.snapshotElements.get(key) ?? [],
                  local,
                  'scroll',
                )
                if (token !== undefined) {
                  return {
                    session: this.sessionLabelValue,
                    element_token: token,
                    direction: step.direction,
                    amount: step.amount,
                    by: 'line',
                    delivery_mode: delivery,
                  }
                }
              }
              return {
                session: this.sessionLabelValue,
                pid: target.pid,
                window_id: hwnd,
                x: local.x,
                y: local.y,
                direction: step.direction,
                amount: step.amount,
                by: 'line',
                delivery_mode: delivery,
              }
            },
          })
          geometry = result.geometry
          escalated = result.escalated
          if (result.delivery === 'background') usedBackground = true
          else usedForeground = true
          effects.push(result.summary.effect)
          if (hint === undefined && result.summary.hint !== undefined) hint = result.summary.hint
        } catch (error) {
          if (index > 0 && error instanceof CuaBackendError) {
            throw new CuaBackendError(
              error.code,
              `滚轮分步执行中，前 ${index} 段已发送；第 ${index + 1} 段失败：${error.message}`,
              error.fatal,
            )
          }
          throw error
        }
      }
      const delivery: 'background' | 'foreground' | 'mixed' =
        usedBackground && usedForeground ? 'mixed' : usedForeground ? 'foreground' : 'background'
      const effect = combineCuaEffects(effects)
      const note = describeCuaOutcomeNote({
        effect,
        delivery,
        escalated,
        ...(hint === undefined ? {} : { hint }),
      })
      return {
        delivery,
        effect: toBackendEffect(effect),
        ...(escalated ? { escalated: true as const } : {}),
        note,
      }
    })
  }

  async typeText(request: BackendTypeRequest): Promise<BackendActionOutcome & { chars: number }> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const target = request.target
      const hwnd = parseHwnd(target.windowId)
      const pid = target.pid
      const text = request.text
      const delay = Math.max(0, Math.min(200, Math.round(request.delayMs)))
      const chars = text.length
      if (chars === 0 && !request.submit) {
        return { delivery: 'background', effect: 'confirmed', chars: 0 }
      }
      let escalated = false
      let usedBackground = false
      let usedForeground = false
      const effects: CuaEffect[] = []
      let hint: string | undefined
      let textDelivery: 'background' | 'foreground' | undefined
      if (chars > 0) {
        const result = await this.runSingleInput('type_text', (delivery) => ({
          session: this.sessionLabelValue,
          pid,
          window_id: hwnd,
          text,
          delay_ms: delay,
          literal: true,
          delivery_mode: delivery,
        }))
        textDelivery = result.delivery
        if (result.delivery === 'background') usedBackground = true
        else usedForeground = true
        if (result.retriedForeground) escalated = true
        effects.push(result.summary.effect)
        if (result.summary.hint !== undefined) hint = result.summary.hint
      }
      if (request.submit) {
        const startForeground = escalated || textDelivery === 'foreground'
        try {
          const enter = await this.runSingleInput(
            'press_key',
            (delivery) => ({
              session: this.sessionLabelValue,
              pid,
              window_id: hwnd,
              key: 'return',
              delivery_mode: delivery,
            }),
            { startForeground },
          )
          if (enter.delivery === 'background') usedBackground = true
          else usedForeground = true
          if (enter.retriedForeground) escalated = true
          if (startForeground && usedBackground) escalated = true
          effects.push(enter.summary.effect)
          if (hint === undefined && enter.summary.hint !== undefined) hint = enter.summary.hint
        } catch (error) {
          if (error instanceof CuaBackendError) {
            const textState =
              textDelivery === undefined
                ? ''
                : `文本已输入（${textDelivery === 'foreground' ? '前台投递' : '后台投递'}），但按下 Enter 失败：`
            const wrapped = new CuaBackendError(
              error.code,
              `${textState}${error.message} 不要重复输入文本，请先 computer_screenshot 验收。`,
              error.fatal,
            )
            throw wrapped
          }
          throw error
        }
      }
      const delivery: 'background' | 'foreground' | 'mixed' =
        usedBackground && usedForeground ? 'mixed' : usedForeground ? 'foreground' : 'background'
      if (delivery === 'foreground' && textDelivery === 'background') escalated = true
      const effect = combineCuaEffects(effects)
      const note = describeCuaOutcomeNote({
        effect,
        delivery,
        escalated,
        ...(hint === undefined ? {} : { hint }),
      })
      return {
        delivery,
        effect: toBackendEffect(effect),
        ...(escalated ? { escalated: true as const } : {}),
        note,
        chars,
      }
    })
  }

  async hotkey(request: BackendHotkeyRequest): Promise<BackendActionOutcome> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const target = request.target
      const hwnd = parseHwnd(target.windowId)
      const normalized = normalizeCuaKeys(request.keys)
      if (normalized.length === 0) {
        throw new CuaBackendError(
          'E_CU_BACKEND_UNSUPPORTED',
          '按键列表为空或无法识别；请传入有效键名，或切回 PowerShell。（E_CU_BACKEND_UNSUPPORTED）',
        )
      }
      if (isSingleKeyHotkey(request.keys)) {
        const result = await this.runSingleInput('press_key', (delivery) => ({
          session: this.sessionLabelValue,
          pid: target.pid,
          window_id: hwnd,
          key: normalized[0],
          delivery_mode: delivery,
        }))
        return this.finalizeOutcome(result.summary, result.delivery, result.retriedForeground)
      }
      const result = await this.runSingleInput('hotkey', (delivery) => ({
        session: this.sessionLabelValue,
        pid: target.pid,
        window_id: hwnd,
        keys: normalized,
        delivery_mode: delivery,
      }))
      return this.finalizeOutcome(result.summary, result.delivery, result.retriedForeground)
    })
  }

  // ── 守卫探针（静态缺口，非运行时降级）──────────────────────────────────

  hitTest(point: BackendPoint): Promise<BackendWindowInfo | undefined> {
    return this.options.guard.hitTest(point)
  }

  windowList(): Promise<BackendWindowInfo[]> {
    return this.options.guard.windowList()
  }

  windowActive(): Promise<BackendWindowInfo | null> {
    return this.options.guard.windowActive()
  }

  windowInfo(windowId: string): Promise<BackendWindowInfo | undefined> {
    return this.options.guard.windowInfo(windowId)
  }

  windowShow(
    windowId: string,
    state: 'minimize' | 'maximize' | 'restore',
  ): Promise<BackendWindowInfo> {
    return this.options.guard.windowShow(windowId, state)
  }

  windowClose(windowId: string): Promise<void> {
    return this.options.guard.windowClose(windowId)
  }

  async systemInfo(): Promise<{ powershell: string; uia: boolean }> {
    return this.options.guard.systemInfo()
  }

  async releaseAll(): Promise<void> {
    await this.options.guard.releaseAll()
  }

  // ── Cua 承担的窗口 / 启动 / UIA ─────────────────────────────────────────

  async windowActivate(windowId: string): Promise<{ activated: boolean; message?: string }> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const info = await this.options.guard.windowInfo(windowId)
      if (info === undefined) {
        throw new CuaBackendError(
          'E_CU_WINDOW_NOT_FOUND',
          '窗口已不存在或已关闭，请重新 computer_window list / active 并 computer_screenshot。（E_CU_WINDOW_NOT_FOUND）',
        )
      }
      let hwnd: number
      try {
        hwnd = parseHwnd(windowId)
      } catch {
        throw new CuaBackendError(
          'E_CU_WINDOW_NOT_FOUND',
          '窗口 id 无效；请重新 computer_window list / active。（E_CU_WINDOW_NOT_FOUND）',
        )
      }
      const evaluation = await this.callToolForEvaluation(
        'bring_to_front',
        { session: this.sessionLabelValue, pid: info.pid, window_id: hwnd },
        false,
      )
      if (evaluation.mapping !== undefined) {
        if (evaluation.mapping.fatal) throw this.mappingError(evaluation.mapping)
        throw new CuaBackendError(
          'E_CU_ACTIVATE_FAILED',
          `Cua 驱动未能激活窗口：${evaluation.mapping.message}（E_CU_ACTIVATE_FAILED）`,
        )
      }
      // 回读真实前台（V7）：bring_to_front 返回成功但前台可能尚未切换 / 被前台锁拒绝。
      const verifyDelay = this.options.activateVerifyDelayMs ?? ACTIVATE_VERIFY_DELAY_MS
      let active = await this.options.guard.windowActive().catch(() => null)
      if (active === null || active.windowId !== info.windowId) {
        if (verifyDelay > 0) await sleep(verifyDelay)
        active = await this.options.guard.windowActive().catch(() => null)
      }
      if (active === null || active.windowId !== info.windowId) {
        return {
          activated: false,
          message: 'Cua 驱动返回成功，但前台窗口没有切换到目标（可能被前台锁拒绝）',
        }
      }
      return { activated: true }
    })
  }

  async windowMove(request: {
    windowId: string
    x: number
    y: number
    width: number
    height: number
  }): Promise<BackendWindowInfo> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const info = await this.options.guard.windowInfo(request.windowId)
      if (info === undefined) {
        throw new CuaBackendError(
          'E_CU_WINDOW_NOT_FOUND',
          '窗口已不存在或已关闭，请重新 computer_window list / active 并 computer_screenshot。（E_CU_WINDOW_NOT_FOUND）',
        )
      }
      const hwnd = parseHwnd(request.windowId)
      // V7 实测：PowerShell GetWindowRect 含 DWM 透明边框（左/右各 ~9px、下 ~9px），
      // Cua 的 window_bounds / set_window_frame 用不含透明边框的窗口矩形。模型与端口看到的是
      // 探针 bounds，因此先按当前窗口的两套矩形求内缩量，再把目标探针矩形换算到 Cua 空间。
      let cuaRequest = {
        x: Math.round(request.x),
        y: Math.round(request.y),
        width: Math.max(1, Math.round(request.width)),
        height: Math.max(1, Math.round(request.height)),
      }
      try {
        const geometry = await this.ensureWindowSnapshot(info)
        const cuaBounds = geometry.windowBounds
        if (cuaBounds !== undefined) {
          const left = cuaBounds.x - info.bounds.x
          const top = cuaBounds.y - info.bounds.y
          const right = info.bounds.x + info.bounds.width - (cuaBounds.x + cuaBounds.width)
          const bottom = info.bounds.y + info.bounds.height - (cuaBounds.y + cuaBounds.height)
          cuaRequest = {
            x: Math.round(request.x + left),
            y: Math.round(request.y + top),
            width: Math.max(1, Math.round(request.width - left - right)),
            height: Math.max(1, Math.round(request.height - top - bottom)),
          }
        }
      } catch {
        // 拿不到 Cua window_bounds 时退回直接把坐标交给 set_window_frame（旧行为）
      }
      const evaluation = await this.callToolForEvaluation(
        'set_window_frame',
        {
          session: this.sessionLabelValue,
          pid: info.pid,
          window_id: hwnd,
          ...cuaRequest,
        },
        false,
      )
      if (evaluation.mapping !== undefined) throw this.mappingError(evaluation.mapping)
      // 窗口已移动 / 缩放：旧的窗口本地坐标与内部快照几何作废（下次坐标动作重新取快照）。
      this.snapshots.delete(request.windowId.trim().toLowerCase())
      const updated = await this.options.guard.windowInfo(request.windowId)
      if (updated === undefined) {
        throw new CuaBackendError(
          'E_CU_WINDOW_NOT_FOUND',
          '窗口在调整位置 / 尺寸后已不存在；请重新 computer_window list / active。（E_CU_WINDOW_NOT_FOUND）',
        )
      }
      return updated
    })
  }

  async appLaunch(command: string, args: string[]): Promise<LaunchHostResult> {
    await this.ensureReady()
    return this.enqueue(async () => {
      let before: Set<string>
      try {
        before = new Set((await this.options.guard.windowList()).map((item) => item.windowId))
      } catch {
        before = new Set()
      }
      const evaluation = await this.callToolForEvaluation(
        'launch_app',
        {
          session: this.sessionLabelValue,
          path: command,
          additional_arguments: args,
        },
        false,
      )
      if (evaluation.mapping !== undefined) throw this.mappingError(evaluation.mapping)
      const structured = evaluation.summary.structured ?? {}
      const pidRaw = structured['pid'] ?? structured['process_id']
      const pid =
        typeof pidRaw === 'number'
          ? pidRaw
          : typeof pidRaw === 'string' && /^\d+$/.test(pidRaw)
            ? Number(pidRaw)
            : 0
      const processName = shortCommandName(command)
      const expectedExe = normalizeExeName(command)
      const waitMs = this.options.launchWindowWaitMs ?? LAUNCH_WINDOW_WAIT_MS
      const deadline = this.now() + waitMs
      const findCandidate = (
        windows: readonly BackendWindowInfo[],
      ): BackendWindowInfo | undefined =>
        windows.find((item) => {
          if (before.has(item.windowId)) return false
          if (!item.visible || item.title.trim() === '') return false
          if (item.bounds.width <= 1 || item.bounds.height <= 1) return false
          const sameProcess = pid > 0 && item.pid === pid
          const sameExe = expectedExe !== '' && normalizeExeName(item.exe) === expectedExe
          return sameProcess || sameExe
        })
      while (true) {
        let windows: BackendWindowInfo[] = []
        try {
          windows = await this.options.guard.windowList()
        } catch {
          windows = []
        }
        const candidate = findCandidate(windows)
        if (candidate !== undefined) {
          return { pid, process: processName, window: candidate }
        }
        if (this.now() >= deadline) break
        await sleep(Math.min(LAUNCH_POLL_INTERVAL_MS, Math.max(0, deadline - this.now())))
      }
      return { pid, process: processName, window: null }
    })
  }

  private mapCuaElement(element: Record<string, unknown>): BackendUiNode | undefined {
    const token = asStringLocal(element['element_token'] ?? element['elementToken'])
    if (token === undefined || token === '') return undefined
    const frame = asRecordLocal(element['frame'])
    const fx = frame === undefined ? undefined : asNumberLocal(frame['x'])
    const fy = frame === undefined ? undefined : asNumberLocal(frame['y'])
    const fw = frame === undefined ? undefined : asNumberLocal(frame['w'] ?? frame['width'])
    const fh = frame === undefined ? undefined : asNumberLocal(frame['h'] ?? frame['height'])
    const hasFrame = fx !== undefined && fy !== undefined && fw !== undefined && fh !== undefined
    const bounds = hasFrame ? { x: fx, y: fy, width: fw, height: fh } : undefined
    const center = hasFrame ? { x: fx + fw / 2, y: fy + fh / 2 } : undefined
    const actions = Array.isArray(element['actions'])
      ? element['actions'].filter((item): item is string => typeof item === 'string')
      : undefined
    const node: BackendUiNode = {
      path: token,
      role: asStringLocal(element['role']) ?? '',
      name: asStringLocal(element['label'] ?? element['name']) ?? '',
      automationId: asStringLocal(element['automation_id'] ?? element['automationId']) ?? '',
      value: asStringLocal(element['value']) ?? '',
      ...(bounds === undefined ? {} : { bounds }),
      ...(center === undefined ? {} : { center }),
      ...(actions === undefined ? {} : { actions }),
      ...(element['enabled'] === undefined ? {} : { enabled: element['enabled'] !== false }),
      ...(element['selected'] === undefined ? {} : { selected: element['selected'] === true }),
    }
    return node
  }

  private async readWindowElements(
    info: BackendWindowInfo,
    maxDepth: number,
    maxElements: number,
  ): Promise<{ nodes: BackendUiNode[]; truncated: boolean }> {
    const hwnd = parseHwnd(info.windowId)
    const evaluation = await this.callToolForEvaluation(
      'get_window_state',
      {
        session: this.sessionLabelValue,
        pid: info.pid,
        window_id: hwnd,
        tree_format: 'elements',
        // 与坐标快照同口径：带截图（discarded）拿 screenshot_frame / 截图几何，且让最新
        // snapshot 保持有截图上下文——否则紧接着的坐标点击会触发补快照并让刚返回的 token 失效。
        include_screenshot: true,
        include_accessibility_tree: true,
        max_depth: maxDepth,
        max_elements: maxElements,
        max_image_dimension: 0,
        full_output: true,
      },
      false,
    )
    if (evaluation.mapping !== undefined) throw this.mappingError(evaluation.mapping)
    const structured = evaluation.summary.structured ?? {}
    const key = info.windowId.trim().toLowerCase()
    const geometry = this.geometryFromStructured(structured, info, this.snapshots.get(key))
    // uiTree / uiFind 会生成新的 snapshot_id：几何 / 元素表 / uiNodes 必须同步换成新 token。
    this.snapshots.set(key, geometry)
    this.snapshotElements.set(key, parseCuaSnapshotElements(structured, geometry))
    this.uiNodes.clear()
    const rawElements = Array.isArray(structured['elements']) ? structured['elements'] : []
    const nodes: BackendUiNode[] = []
    for (const raw of rawElements) {
      const record = asRecordLocal(raw)
      if (record === undefined) continue
      const node = this.mapCuaElement(record)
      if (node === undefined) continue
      nodes.push(node)
      this.uiNodes.set(node.path, node)
    }
    // 0.76.2 在走查预算边界可能出现 elements_complete=false 但 truncated=false / 节点齐全；
    // 按设计「truncated 透传」只认驱动明确给出的 truncated 标志。
    const truncated = structured['truncated'] === true
    return { nodes, truncated }
  }

  async uiTree(
    windowId: string,
    options: BackendUiTreeOptions,
  ): Promise<{ nodes: BackendUiNode[]; truncated: boolean }> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const info = await this.options.guard.windowInfo(windowId)
      if (info === undefined) {
        throw new CuaBackendError(
          'E_CU_WINDOW_NOT_FOUND',
          '窗口已不存在或已关闭，请重新 computer_window list / active。（E_CU_WINDOW_NOT_FOUND）',
        )
      }
      return this.readWindowElements(info, options.maxDepth, options.maxNodes)
    })
  }

  async uiFind(
    windowId: string,
    filter: BackendUiFindFilter,
  ): Promise<{ candidates: BackendUiNode[] }> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const info = await this.options.guard.windowInfo(windowId)
      if (info === undefined) {
        throw new CuaBackendError(
          'E_CU_WINDOW_NOT_FOUND',
          '窗口已不存在或已关闭，请重新 computer_window list / active。（E_CU_WINDOW_NOT_FOUND）',
        )
      }
      const tree = await this.readWindowElements(info, 25, 2500)
      const needle = filter.nameContains.trim().toLowerCase()
      const roleFilter = filter.role.trim().toLowerCase()
      const scored: Array<{ node: BackendUiNode; score: number; index: number }> = []
      tree.nodes.forEach((node, index) => {
        const role = (node.role ?? '').toLowerCase()
        if (roleFilter !== '' && role !== roleFilter) return
        if (needle === '') return
        const name = (node.name ?? '').toLowerCase()
        const automationId = (node.automationId ?? '').toLowerCase()
        const value = String(node['value'] ?? '').toLowerCase()
        const haystack = `${name} ${automationId} ${value}`
        if (!haystack.includes(needle)) return
        let score = 1
        if (name === needle) score = 4
        else if (name.includes(needle)) score = 3
        else if (automationId.includes(needle)) score = 2
        scored.push({ node, score, index })
      })
      scored.sort((left, right) => right.score - left.score || left.index - right.index)
      return { candidates: scored.slice(0, 10).map((item) => item.node) }
    })
  }

  private unsupportedUiAction(action: string): CuaBackendError {
    return new CuaBackendError(
      'E_CU_BACKEND_UNSUPPORTED',
      `当前 Cua 后端不支持控件动作 ${action}（元素未声明该能力，或不属于等价路径）；请重新 computer_ui tree / find 后改用 invoke / set_value，或切回 PowerShell。（E_CU_BACKEND_UNSUPPORTED）`,
    )
  }

  async uiAction(
    windowId: string,
    request: BackendUiActionRequest,
  ): Promise<BackendUiActionResult> {
    await this.ensureReady()
    return this.enqueue(async () => {
      const info = await this.options.guard.windowInfo(windowId)
      if (info === undefined) {
        throw new CuaBackendError(
          'E_CU_WINDOW_NOT_FOUND',
          '窗口已不存在或已关闭，请重新 computer_window list / active。（E_CU_WINDOW_NOT_FOUND）',
        )
      }
      const hwnd = parseHwnd(windowId)
      const token = request.path
      const cached = this.uiNodes.get(token)
      const action = request.action
      if (action === 'invoke') {
        const result = await this.runSingleInput('click', (delivery) => ({
          session: this.sessionLabelValue,
          pid: info.pid,
          window_id: hwnd,
          element_token: token,
          delivery_mode: delivery,
        }))
        return {
          ...(cached === undefined ? {} : { node: cached }),
          outcome: this.finalizeOutcome(result.summary, result.delivery, result.retriedForeground),
        }
      }
      if (action === 'set_value') {
        const result = await this.runSingleInput('set_value', (delivery) => ({
          session: this.sessionLabelValue,
          pid: info.pid,
          window_id: hwnd,
          element_token: token,
          value: request.value ?? '',
          delivery_mode: delivery,
        }))
        const node = cached === undefined ? undefined : { ...cached, value: request.value ?? '' }
        return {
          ...(node === undefined ? {} : { node }),
          outcome: this.finalizeOutcome(result.summary, result.delivery, result.retriedForeground),
        }
      }
      if (
        action === 'expand' ||
        action === 'collapse' ||
        action === 'select' ||
        action === 'focus'
      ) {
        const declared =
          cached !== undefined && Array.isArray(cached['actions'])
            ? (cached['actions'] as unknown[]).filter(
                (item): item is string => typeof item === 'string',
              )
            : []
        const declaredLower = declared.map((item) => item.toLowerCase())
        if (!declaredLower.includes(action)) throw this.unsupportedUiAction(action)
        const result = await this.runSingleInput('click', (delivery) => ({
          session: this.sessionLabelValue,
          pid: info.pid,
          window_id: hwnd,
          element_token: token,
          action,
          delivery_mode: delivery,
        }))
        return {
          ...(cached === undefined ? {} : { node: cached }),
          outcome: this.finalizeOutcome(result.summary, result.delivery, result.retriedForeground),
        }
      }
      throw this.unsupportedUiAction(action)
    })
  }
}
