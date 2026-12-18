/**
 * 自动更新（docs/04 §P6、docs/09）。
 *
 * 设计：把 electron-updater 收敛到一个**可注入的端口**后面，
 * `UpdateService` 只做状态机与错误降级，因此可以在 Node 里完整单测
 * （真实 autoUpdater 依赖已打包环境，无法在单测里驱动）。
 *
 * 更新源：Aurora Center 公开更新接口（`/api/updates`）；客户端不再回退 GitHub。
 * 自动更新开关只控制启动后的静默检查，下载与安装始终由用户逐次确认。
 */
import type { Logger, UpdateState, UpdateStatus } from '@aurora/shared'
import { createNoopLogger } from '@aurora/shared'

/** 与 electron-updater 的行为面解耦后的最小端口 */
export interface UpdateCheckResult {
  version: string
  /** 已归一的新版本更新说明（Markdown，2026-12）；无说明时缺省 */
  releaseNotes?: string
  /** 新版本发布日期（ISO） */
  releaseDate?: string
}

export interface UpdaterPort {
  /**
   * 检查更新。返回可用版本号与可选的更新说明；返回 null 表示已是最新。
   * 失败必须抛出（含网络错误 / 清单缺失）。
   */
  checkForUpdates(): Promise<UpdateCheckResult | null>
  /** 下载已发现的更新（不安装） */
  downloadUpdate(): Promise<void>
  /** 退出并安装 */
  quitAndInstall(): void
  /** 当前是否可自动更新（未打包 / 平台不支持时为 false） */
  isSupported(): boolean
  /** 更新源描述，用于设置页展示 */
  describeFeed(): string | undefined
  /** 前往 Aurora Center 的网页地址（可选） */
  describeReleaseUrl?(): string | undefined
  onDownloadProgress(
    listener: (progress: { percent: number; transferred: number; total: number }) => void,
  ): () => void
}

export const AUTO_CHECK_DELAY_MS = 20_000

/**
 * 更新源只有一种：调试环境覆盖优先，否则用当前 Aurora Center 的公开更新地址。
 * 不再返回 GitHub 回退源；空串由调用方按配置错误处理。
 */
export function resolveUpdateFeed(overrideFeed: string, centerFeed: string): string {
  const override = overrideFeed.trim()
  return override !== '' ? override : centerFeed.trim()
}

/** `/api/updates/current` 返回的当前发布记录（只取客户端需要的字段）。 */
export interface CenterReleaseMetadata {
  version: string
  releaseNotes?: string
  publishedAt?: string
}

/** 解析并归一 Center 当前发布记录；形状非法时返回 undefined。 */
export function parseCenterReleaseMetadata(raw: unknown): CenterReleaseMetadata | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const current = (raw as { current?: unknown }).current
  if (typeof current !== 'object' || current === null) return undefined
  const record = current as Record<string, unknown>
  const version = typeof record['version'] === 'string' ? record['version'].trim() : ''
  if (version === '') return undefined
  const notesRaw = record['releaseNotes']
  const releaseNotes =
    typeof notesRaw === 'string'
      ? normalizeReleaseNotes(notesRaw.replace(/\r\n?/g, '\n'), version)
      : undefined
  const publishedRaw = record['publishedAt']
  const publishedAt =
    typeof publishedRaw === 'string' && publishedRaw.trim() !== '' ? publishedRaw.trim() : undefined
  return {
    version,
    ...(releaseNotes === undefined ? {} : { releaseNotes }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
  }
}

export interface UpdateServiceOptions {
  port: UpdaterPort
  /** 当前运行版本（app.getVersion()） */
  currentVersion: string
  logger?: Logger
  /** 启动后延迟多久自动检查一次；<= 0 表示不自动检查 */
  autoCheckDelayMs?: number
  /** 自动更新开关初始值（默认开启，保持旧行为） */
  autoCheckEnabled?: boolean
  /** 定时器注入（测试用） */
  setTimeoutImpl?: typeof setTimeout
  clearTimeoutImpl?: typeof clearTimeout
}

export class UpdateService {
  private readonly port: UpdaterPort
  private readonly logger: Logger
  private readonly autoCheckDelayMs: number
  private readonly setTimeoutImpl: typeof setTimeout
  private readonly clearTimeoutImpl: typeof clearTimeout
  private readonly listeners = new Set<(state: UpdateState) => void>()
  private readonly detachProgress: () => void
  private state: UpdateState
  private timer: ReturnType<typeof setTimeout> | undefined
  private busy = false
  /** 本次启动是否已经触发过自动检查（失败也算，避免开关反复切换时重试风暴） */
  private autoCheckAttempted = false

  constructor(options: UpdateServiceOptions) {
    this.port = options.port
    this.logger = options.logger ?? createNoopLogger()
    this.autoCheckDelayMs = options.autoCheckDelayMs ?? AUTO_CHECK_DELAY_MS
    this.setTimeoutImpl = options.setTimeoutImpl ?? setTimeout
    this.clearTimeoutImpl = options.clearTimeoutImpl ?? clearTimeout

    const enabled = this.port.isSupported()
    this.state = {
      status: enabled ? 'idle' : 'disabled',
      currentVersion: options.currentVersion,
      enabled,
      autoCheckEnabled: options.autoCheckEnabled ?? true,
      ...(this.port.describeFeed() === undefined ? {} : { feed: this.port.describeFeed() }),
    }

    this.detachProgress = this.port.onDownloadProgress((progress) => {
      if (this.state.status !== 'downloading') return
      this.patch({
        progressPercent: clampPercent(progress.percent),
        transferred: progress.transferred,
        total: progress.total,
      })
    })
  }

  getState(): UpdateState {
    const feed = this.port.describeFeed()
    const releaseUrl = this.port.describeReleaseUrl?.()
    return {
      ...this.state,
      ...(feed === undefined ? {} : { feed }),
      ...(releaseUrl === undefined ? {} : { releaseUrl }),
    }
  }

  onStateChanged(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 启动后延迟自动检查（不阻塞启动；已是最新则静默）。受自动更新开关控制。 */
  scheduleAutoCheck(): void {
    if (!this.state.enabled || this.autoCheckDelayMs <= 0 || !this.state.autoCheckEnabled) {
      this.logger.info('自动检查更新未启用', {
        enabled: this.state.enabled,
        autoCheckEnabled: this.state.autoCheckEnabled,
        delayMs: this.autoCheckDelayMs,
      })
      return
    }
    if (this.timer !== undefined || this.autoCheckAttempted) return
    this.timer = this.setTimeoutImpl(() => {
      this.timer = undefined
      // 回调触发前再确认一次开关，关闭后不再发请求
      if (!this.state.autoCheckEnabled) return
      this.autoCheckAttempted = true
      void this.check({ silent: true })
    }, this.autoCheckDelayMs)
    this.timer.unref?.()
    this.logger.info('已安排自动检查更新', { delayMs: this.autoCheckDelayMs })
  }

  /**
   * 运行期切换自动更新开关（内存状态；持久化与广播由装配层负责/触发）。
   * 关闭只取消尚未触发的启动检查，不中止在途检查与下载；开启时仅当本次启动还没
   * 触发过自动检查才重新安排。
   */
  setAutoCheckEnabled(enabled: boolean): UpdateState {
    if (this.state.autoCheckEnabled === enabled) return this.getState()
    this.patch({ autoCheckEnabled: enabled })
    if (!enabled) {
      if (this.timer !== undefined) {
        this.clearTimeoutImpl(this.timer)
        this.timer = undefined
      }
      this.logger.info('自动检查更新已关闭')
    } else {
      this.scheduleAutoCheck()
      this.logger.info('自动检查更新已开启')
    }
    return this.getState()
  }

  dispose(): void {
    if (this.timer !== undefined) this.clearTimeoutImpl(this.timer)
    this.timer = undefined
    this.detachProgress()
    this.listeners.clear()
  }

  async check(options: { silent?: boolean } = {}): Promise<UpdateState> {
    if (!this.state.enabled) return this.getState()
    if (this.busy) return this.getState()

    this.busy = true
    this.patch({ status: 'checking', error: undefined })
    this.logger.info('开始检查更新', { silent: options.silent === true })
    try {
      const result = await this.port.checkForUpdates()
      if (result === null) {
        this.patch({
          status: 'up-to-date',
          availableVersion: undefined,
          releaseNotes: undefined,
          releaseDate: undefined,
          progressPercent: undefined,
          checkedAt: new Date().toISOString(),
        })
        this.logger.info('已是最新版本', { version: this.state.currentVersion })
      } else {
        this.patch({
          status: 'available',
          availableVersion: result.version,
          releaseNotes: result.releaseNotes,
          releaseDate: result.releaseDate,
          progressPercent: undefined,
          checkedAt: new Date().toISOString(),
        })
        this.logger.info('发现新版本', {
          current: this.state.currentVersion,
          next: result.version,
          notesChars: result.releaseNotes?.length ?? 0,
        })
      }
    } catch (error) {
      this.fail(error, options.silent === true)
    } finally {
      this.busy = false
    }
    return this.getState()
  }

  async download(): Promise<UpdateState> {
    if (!this.state.enabled) return this.getState()
    if (this.state.status !== 'available' && this.state.status !== 'error') return this.getState()
    if (this.state.availableVersion === undefined) return this.getState()
    if (this.busy) return this.getState()

    this.busy = true
    this.patch({ status: 'downloading', progressPercent: 0, error: undefined })
    try {
      await this.port.downloadUpdate()
      this.patch({ status: 'downloaded', progressPercent: 100 })
      this.logger.info('更新已下载', { version: this.state.availableVersion })
    } catch (error) {
      this.fail(error)
    } finally {
      this.busy = false
    }
    return this.getState()
  }

  /** 退出并安装；调用后进程由 electron-updater 结束。 */
  install(): boolean {
    if (this.state.status !== 'downloaded') return false
    this.logger.info('安装更新并重启', { version: this.state.availableVersion })
    this.port.quitAndInstall()
    return true
  }

  private fail(error: unknown, silent = false): void {
    const message = describeUpdateError(error)
    this.patch({ status: 'error', error: message })
    const log = silent ? this.logger.warn : this.logger.error
    log.call(this.logger, '更新失败', { error: message })
  }

  private patch(next: Partial<UpdateState>): void {
    this.state = { ...this.state, ...next }
    // undefined 表示「清空该字段」（如转为 up-to-date 时的 availableVersion / 说明），
    // 展开时键还在、值是 undefined，这里统一删掉，getState / 广播才是干净快照。
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) delete (this.state as unknown as Record<string, unknown>)[key]
    }
    const snapshot = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        this.logger.warn('更新状态监听器抛错', { error: String(error) })
      }
    }
  }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

/** 更新说明上限：防止异常大的 Release 正文把 IPC / 渲染拖慢 */
export const RELEASE_NOTES_MAX = 20_000

/**
 * 归一 electron-updater 的 `releaseNotes`（docs/09 §5）：
 * - string：直接使用（GitHub provider 的 Release 正文）；
 * - 数组 `{ version, note }[]`：优先取匹配本次版本的一条，否则取最后一条；
 * - 其它 / 空白：undefined（说明窗回落「在浏览器查看发布页」）。
 */
export function normalizeReleaseNotes(notes: unknown, version: string): string | undefined {
  let text = ''
  if (typeof notes === 'string') {
    text = notes
  } else if (Array.isArray(notes)) {
    const entries = notes.filter(
      (entry): entry is { version?: unknown; note?: unknown } =>
        typeof entry === 'object' && entry !== null,
    )
    const match = entries.find((entry) => entry.version === version) ?? entries[entries.length - 1]
    text = typeof match?.note === 'string' ? match.note : ''
  }
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  if (trimmed.length <= RELEASE_NOTES_MAX) return trimmed
  return `${trimmed.slice(0, RELEASE_NOTES_MAX)}\n\n（更新说明过长，已截断）`
}

/** 把 electron-updater 的错误转成用户能理解的一句话 */
export function describeUpdateError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH/i.test(raw)) {
    return '检查更新失败：无法连接 Aurora Center，请检查网络或代理后重试'
  }
  if (/404|Cannot find|no such file|latest\.yml/i.test(raw)) {
    return '检查更新失败：Aurora Center 尚无可用发行版（latest.yml 缺失）'
  }
  if (/sha512|checksum/i.test(raw)) {
    return '更新包校验失败：下载内容与清单不一致，请重试或手动下载安装包'
  }
  return `检查更新失败：${raw}`
}

export type { UpdateStatus }
