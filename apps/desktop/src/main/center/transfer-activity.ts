/**
 * 本机文件传输**活动登记表**（docs/12 §5）。
 *
 * 三条传输路径（局域网直传 / Center 中转接收 / 上传到 Center）此前各报各的进度，
 * 进度只活在各自函数的局部变量里 —— 没有任何跨模块的「在途传输」视图，
 * 于是插件既无从查询进度，也无处取消。
 *
 * 本模块把三条路径收敛到**同一份口径**：
 * - 路径层只依赖窄接口 `TransferActivityPort`（便于单测替身）；
 * - 登记表持有 `abort` 回调，`cancel()` 触发它 → 路径层各自中断；
 * - 终态条目保留 60 秒再清理，让插件 / UI 能看到「已完成」这一瞬。
 *
 * 本文件不 import Electron，可直接被 vitest 加载。
 */

export type TransferDirection = 'upload' | 'download'
export type TransferTransport = 'relay' | 'lan'
export type TransferActivityState = 'active' | 'done' | 'failed' | 'cancelled'

/** 传输活动快照（对外唯一口径）。 */
export interface TransferActivitySnapshot {
  id: string
  direction: TransferDirection
  transport: TransferTransport
  name: string
  totalBytes: number
  receivedBytes: number
  bytesPerSecond: number
  startedAt: string
  state: TransferActivityState
  /** 失败原因（仅 `failed` 时有） */
  error?: string
  /** 终态完成时间（仅终态有） */
  completedAt?: string
  /** 落盘 / 源文件路径 */
  path?: string
  /** Center 文件索引 id */
  fileId?: string
}

/**
 * 路径层看到的窄接口。
 *
 * `begin` 的 `abort` 由路径层提供（LAN 是 `req.destroy()`，中转 / 上传是
 * `AbortController.abort()`）—— 登记表只负责「叫停」，怎么停由路径层说了算。
 */
export interface TransferActivityPort {
  begin(input: {
    direction: TransferDirection
    transport: TransferTransport
    name: string
    totalBytes: number
    abort?: () => void
  }): string
  update(id: string, patch: { receivedBytes: number; bytesPerSecond: number }): void
  finish(id: string, result: { ok: boolean; error?: string; path?: string; fileId?: string }): void
  cancel(id: string): boolean
}

/** 同时在途的传输上限（防失控常量，与 `PLUGIN_MAX_RUNNING` 同类，不做成设置项）。 */
export const TRANSFER_ACTIVITY_MAX_ACTIVE = 16
/** 终态条目上限：超过后按完成时间淘汰最旧的。 */
export const TRANSFER_ACTIVITY_MAX_TERMINAL = 32
/** 终态条目保留时长：让插件 / UI 能看到「已完成」这一瞬。 */
export const TRANSFER_ACTIVITY_TERMINAL_TTL_MS = 60_000

export class TransferActivityError extends Error {
  constructor(
    message: string,
    public readonly code: 'E_TOO_MANY_ACTIVE',
  ) {
    super(message)
  }
}

/**
 * 传输端口的**结构化**失败（宿主 → 插件管理器）。
 *
 * 插件管理器靠 `code` 区分「调用方给错了参数」与「宿主这会儿做不到」，
 * 而不是靠 message 里的字符串（本地化文案会变，字符串匹配迟早失效）。
 */
export class TransferPortError extends Error {
  constructor(
    message: string,
    public readonly code: 'E_NOT_CONFIGURED' | 'E_INVALID_ARGUMENT' | 'E_NOT_READY',
  ) {
    super(message)
  }
}

interface Entry extends TransferActivitySnapshot {
  abort?: () => void
  terminalAt?: number
}

export class TransferActivityRegistry implements TransferActivityPort {
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<(snapshot: TransferActivitySnapshot) => void>()
  private readonly now: () => number
  private timer: NodeJS.Timeout | undefined

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now())
    this.timer = setInterval(() => {
      this.prune()
    }, 15_000)
    this.timer.unref?.()
  }

  /** 登记一条在途传输，返回它的 id。 */
  begin(input: {
    direction: TransferDirection
    transport: TransferTransport
    name: string
    totalBytes: number
    abort?: () => void
  }): string {
    this.prune()
    if (this.activeCount() >= TRANSFER_ACTIVITY_MAX_ACTIVE) {
      throw new TransferActivityError('同时进行的文件传输过多，请稍后重试', 'E_TOO_MANY_ACTIVE')
    }
    const id = `ta-${this.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const entry: Entry = {
      id,
      direction: input.direction,
      transport: input.transport,
      name: input.name,
      totalBytes: Math.max(0, input.totalBytes),
      receivedBytes: 0,
      bytesPerSecond: 0,
      startedAt: new Date(this.now()).toISOString(),
      state: 'active',
      ...(input.abort === undefined ? {} : { abort: input.abort }),
    }
    this.entries.set(id, entry)
    this.emit(entry)
    return id
  }

  /** 上报进度（节流由调用方负责，沿用 200ms 口径）。 */
  update(id: string, patch: { receivedBytes: number; bytesPerSecond: number }): void {
    const entry = this.entries.get(id)
    if (entry === undefined || entry.state !== 'active') return
    entry.receivedBytes = Math.max(0, patch.receivedBytes)
    entry.bytesPerSecond = Math.max(0, patch.bytesPerSecond)
    this.emit(entry)
  }

  /**
   * 结算一条传输。
   *
   * **已经终态的条目不会被覆盖** —— `cancel()` 先把状态落成 `cancelled`，
   * 路径层随后上报的失败不能把它改写成 `failed`（用户看到「已取消」，
   * 而不是「文件接收失败」）。
   */
  finish(
    id: string,
    result: { ok: boolean; error?: string; path?: string; fileId?: string },
  ): void {
    const entry = this.entries.get(id)
    if (entry === undefined || entry.state !== 'active') return
    entry.state = result.ok ? 'done' : 'failed'
    entry.terminalAt = this.now()
    entry.completedAt = new Date(this.now()).toISOString()
    if (result.error !== undefined && result.error !== '') entry.error = result.error
    if (result.path !== undefined && result.path !== '') entry.path = result.path
    if (result.fileId !== undefined && result.fileId !== '') entry.fileId = result.fileId
    this.evictTerminalOverflow()
    this.emit(entry)
  }

  /**
   * 取消一条在途传输。
   *
   * 未知 / 已终态的 id 返回 false（幂等）：插件重复点「取消」不该报错。
   */
  cancel(id: string): boolean {
    const entry = this.entries.get(id)
    if (entry === undefined || entry.state !== 'active') return false
    entry.state = 'cancelled'
    entry.terminalAt = this.now()
    entry.completedAt = new Date(this.now()).toISOString()
    entry.error = '已取消'
    this.evictTerminalOverflow()
    this.emit(entry)
    try {
      entry.abort?.()
    } catch {
      // 中断失败不该影响状态：路径层会在自己的 finally 里收尾
    }
    return true
  }

  /** 全部条目快照（在途 + 终态），按开始时间倒序。 */
  list(): TransferActivitySnapshot[] {
    this.prune()
    return this.sortedEntries().map((entry) => this.toSnapshot(entry))
  }

  /** 只看在途条目。 */
  active(): TransferActivitySnapshot[] {
    this.prune()
    return this.sortedEntries()
      .filter((entry) => entry.state === 'active')
      .map((entry) => this.toSnapshot(entry))
  }

  /** 订阅变化（begin / update / finish / cancel 时触发）。 */
  onChange(listener: (snapshot: TransferActivitySnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 释放定时器（退出 / 单测收尾）。 */
  dispose(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.listeners.clear()
  }

  private activeCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.state === 'active') count += 1
    }
    return count
  }

  private sortedEntries(): Entry[] {
    return [...this.entries.values()].sort((left, right) =>
      right.startedAt.localeCompare(left.startedAt),
    )
  }

  /**
   * 条目 → 对外快照。
   *
   * **逐字段构造**而不是 `structuredClone(entry)`：条目里挂着 `abort` 回调
   * （函数不可结构化克隆），克隆整个条目会直接抛 DataCloneError。
   */
  private toSnapshot(entry: Entry): TransferActivitySnapshot {
    return {
      id: entry.id,
      direction: entry.direction,
      transport: entry.transport,
      name: entry.name,
      totalBytes: entry.totalBytes,
      receivedBytes: entry.receivedBytes,
      bytesPerSecond: entry.bytesPerSecond,
      startedAt: entry.startedAt,
      state: entry.state,
      ...(entry.error === undefined ? {} : { error: entry.error }),
      ...(entry.completedAt === undefined ? {} : { completedAt: entry.completedAt }),
      ...(entry.path === undefined ? {} : { path: entry.path }),
      ...(entry.fileId === undefined ? {} : { fileId: entry.fileId }),
    }
  }

  private emit(entry: Entry): void {
    const snapshot = this.toSnapshot(entry)
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // 订阅者自己的问题不该打断传输
      }
    }
  }

  /** 清理过期终态条目（只删已过保留期的终态，在途永不清理）。 */
  private prune(): void {
    const now = this.now()
    for (const [id, entry] of this.entries) {
      if (entry.state === 'active') continue
      if (entry.terminalAt === undefined) continue
      if (now - entry.terminalAt >= TRANSFER_ACTIVITY_TERMINAL_TTL_MS) this.entries.delete(id)
    }
  }

  /** 终态条目超上限时按完成时间淘汰最旧的。 */
  private evictTerminalOverflow(): void {
    const terminal = [...this.entries.values()]
      .filter((entry) => entry.state !== 'active')
      .sort((left, right) => (left.terminalAt ?? 0) - (right.terminalAt ?? 0))
    while (terminal.length > TRANSFER_ACTIVITY_MAX_TERMINAL) {
      const oldest = terminal.shift()
      if (oldest === undefined) break
      this.entries.delete(oldest.id)
    }
  }
}
