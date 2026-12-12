/**
 * 流光提醒（Banner Notification）的主进程侧逻辑（docs/07 §2.2.3、§4）。
 *
 * 定位：**独立于**系统通知（`NotificationService` / Electron `Notification`）与
 * ClassIsland 提醒的第三条提醒通道 —— 屏幕顶端出现流光，提醒内容以置顶卡片浮现。
 * 三个来源（Agent 工具 `notify_banner` / 插件 `ctx.banner` / `ask_user`）都汇聚到
 * 本服务的 `show()`，因此**排队、去重、降级只有一份实现**。
 *
 * 与 `NotificationService` 的两处刻意差异：
 * 1. **一次只显示一条**（有队列）：流光提醒占据屏幕顶端且带语音播报，同时弹两条会互相打断；
 * 2. **展示载体是注入的两个窗口**（流光浮层 + 卡片窗），本文件因此**不得 import electron**，
 *    可以在 vitest 里直接构造、直接断言队列与去重（与 `tts.ts` / `awareness-glow.ts` 同款）。
 *
 * 失败口径：`show()` 永不抛错，一律折成 `{ ok, reason }` 回报 —— 提醒只是锦上添花，
 * 不能因为窗口没建起来把 Agent 的工具循环或插件调用带崩。
 */
import {
  bannerEffectiveDurationMs,
  clampBannerPageCount,
  type BannerCardSize,
  type BannerLevel,
  type BannerRequest,
  type BannerProgressRequest,
  type BannerShowPayload,
  type Logger,
} from '@aurora/shared'
import type { SmartGateVerdict } from './smart-reminder.js'

/**
 * 提醒来源：只用于日志与排障，不参与任何权限判定。
 *
 * `system` = Aurora 自己发起的提醒（分类完成 / 课前提醒 / 引导 / `notify_user` 等，
 * 即按「默认提醒方式」投递的那一类）；其余三条是显式请求流光提醒的来源。
 */
export type BannerSource = 'agent' | 'plugin' | 'ask' | 'system' | 'smoke'

/** `show()` 的回报：`ok: false` 是业务结果（去重 / 队列满 / 载体失败），不是异常。 */
export interface BannerShowOutcome {
  ok: boolean
  reason?: string
  /** 本次生成的展示 id（`ok: true` 时才有） */
  id?: string
  /** true = 前一条还在显示，本次进了队列 */
  queued?: boolean
}

export interface BannerShowOptions {
  source?: BannerSource
  /** 仅宿主的智慧提醒汇总可绕过抑制闸；不向 Agent / 插件请求开放。 */
  bypassSmartGate?: boolean
}

interface PendingBanner {
  payload: BannerShowPayload
  options: BannerShowOptions
}

interface ActiveProgress {
  payload: BannerShowPayload
  ownerId?: string
  updatedAt: number
}

export interface BannerServiceOptions {
  logger: Logger
  /** 所有来源共用的智慧提醒闸；抑制时已入汇总队列，不建窗、不播声音。 */
  smartGate?: (request: { title: string; body: string }) => SmartGateVerdict
  /** 注入的展示载体（`WindowManager.showBanner`）：返回 false 表示窗口没能显示出来 */
  present: (payload: BannerShowPayload) => boolean
  /** 注入的隐藏载体（`WindowManager.hideBanner`）：必须幂等 */
  hide: () => void
  /**
   * 请求级缺省值的**唯一来源**（live getter，每次 `show()` 现读）。
   *
   * `speak` 已经由装配层合成过「用户开关 + TTS 是否配置」两层判据；本服务只负责
   * 「请求级只能再关、不能越过总闸」这条语义。缺省（未注入）时按
   * `{ sound: true, speak: false, volume: 1, durationMs: 6000 }` 处理，便于单测直接构造。
   */
  preferences?: () => BannerPreferences
  now?: () => number
  /** 去重窗口（缺省 3s，与 `NotificationService` 同口径） */
  dedupeWindowMs?: number
  /** 队列上限（防失控常量，不做成配置项）：超出的**新**请求被拒并说明原因 */
  maxQueue?: number
  defaultDurationMs?: number
  minDurationMs?: number
  maxDurationMs?: number
}

/** 用户设置解算后的提醒细节（`notifications.*`，v38；v40 增加档位） */
export interface BannerPreferences {
  /** 提示音总闸 */
  sound: boolean
  /** 朗读总闸（装配层已叠加「TTS 是否配置」） */
  speak: boolean
  /** 音量 0–1 */
  volume: number
  /** 每次停留时长（毫秒） */
  durationMs: number
  /** 卡片档位（v40；缺省按 standard 处理，与出厂默认一致） */
  size?: BannerCardSize
}

/** 单条提醒的时长区间：太短看不清，太长会赖在屏幕上 */
const DURATION = { default: 6000, min: 2000, max: 30_000 } as const
/** 标题 / 正文上限：与插件 `ctx.notify` 的截断口径保持一致（超出裁掉并记 debug） */
export const BANNER_TITLE_MAX = 120
export const BANNER_BODY_MAX = 800
/** 队列上限：同时排 8 条已经足够，再多说明调用方在刷屏 */
const MAX_QUEUE = 8
/**
 * 展示载体自己失败时的兜底：正常路径由渲染层在 `durationMs` 到点时发 `banner:dismiss`，
 * 但窗口渲染进程崩掉 / 页面脚本异常时回执不会来 —— 这里晚一步强制收尾，避免卡片永远挂在屏幕上。
 */
const BACKSTOP_GRACE_MS = 1500

/**
 * 未注入 `preferences` 时的保守缺省（单测 / 别的装配方）：提示音开、**不朗读**、满音量、6 秒。
 * 「不朗读」是刻意的保守项：朗读要花 TTS 额度且会出声，缺省不开。
 */
const FALLBACK_PREFERENCES: BannerPreferences = {
  sound: true,
  speak: false,
  volume: 1,
  durationMs: 6000,
}

/**
 * 流光提醒服务（纯逻辑，不 import electron）。
 *
 * 状态机只有两态：`current`（正在显示）与 `queue`（排队）。`show()` 要么占住 `current`，
 * 要么进队列；`dismiss(id)` 只认**当前那一条的 id** —— 迟到的 / 重复的回执一律返回
 * `dismissed: false`，否则「上一张卡片晚到的超时回执」会把刚弹出来的新卡片关掉。
 */
export class BannerService {
  private readonly logger: Logger
  private readonly smartGate: BannerServiceOptions['smartGate']
  private readonly present: (payload: BannerShowPayload) => boolean
  private readonly hide: () => void
  private readonly preferences: () => BannerPreferences
  private readonly now: () => number
  private readonly dedupeWindowMs: number
  private readonly maxQueue: number
  private readonly defaultDurationMs: number
  private readonly minDurationMs: number
  private readonly maxDurationMs: number

  /** 去重表：key → 上次展示时刻 */
  private readonly recent = new Map<string, number>()
  private current: BannerShowPayload | undefined
  private readonly queue: PendingBanner[] = []
  private readonly progress = new Map<string, ActiveProgress>()
  /** 兜底收尾定时器（只在有 `current` 时存在） */
  private backstop: ReturnType<typeof setTimeout> | undefined
  /** 当前这条已上报的分页数（渲染层量完回报；0 = 未分页） */
  private reportedPages = 0
  private sequence = 0
  private shown = 0
  private disposed = false

  constructor(options: BannerServiceOptions) {
    this.logger = options.logger
    this.smartGate = options.smartGate
    this.present = options.present
    this.hide = options.hide
    this.preferences = options.preferences ?? (() => FALLBACK_PREFERENCES)
    this.now = options.now ?? (() => Date.now())
    this.dedupeWindowMs = options.dedupeWindowMs ?? 3_000
    this.maxQueue = Math.max(1, options.maxQueue ?? MAX_QUEUE)
    this.defaultDurationMs = options.defaultDurationMs ?? DURATION.default
    this.minDurationMs = options.minDurationMs ?? DURATION.min
    this.maxDurationMs = options.maxDurationMs ?? DURATION.max
  }

  /**
   * 请求展示一条流光提醒。
   *
   * 返回值只表示「**被接受**」（已显示或已排队），不表示用户看完了；
   * 需要知道是否真的显示出来，看 `ok` 与 `queued` 两个字段。
   */
  show(request: BannerRequest, options: BannerShowOptions = {}): BannerShowOutcome {
    if (this.disposed) return { ok: false, reason: '流光提醒服务已停止' }

    const title = clampText(request.title, BANNER_TITLE_MAX) || 'Aurora 提醒'
    // 正文允许空串（R2：缺正文时仍能显示标题），但纯空白按空处理 —— 卡片不留空第二行
    const body = clampText(request.body, BANNER_BODY_MAX)

    const key = request.dedupeKey ?? `${title}\u0000${body}`
    const now = this.now()
    const last = this.recent.get(key)
    if (last !== undefined && now - last < this.dedupeWindowMs) {
      this.logger.debug('流光提醒已去重', { source: options.source ?? 'unknown', title })
      return { ok: false, reason: '短时间内重复的提醒已合并（未重复显示）' }
    }
    this.recent.set(key, now)
    this.pruneRecent(now)

    if (options.bypassSmartGate !== true && this.isSuppressed({ title, body })) {
      return { ok: false, reason: '智慧提醒免打扰期内，本条已入队，结束后统一汇总（未展示）' }
    }

    // 提醒细节来自用户设置（live getter）：请求级只能**再关**，不能越过总闸。
    // `sound` / `speak` 是总闸：`&&` 让「设置里关掉」永远优先于请求里的 `true`。
    const prefs = this.safePreferences()
    const durationMs = clampNumber(
      request.durationMs ?? prefs.durationMs ?? this.defaultDurationMs,
      this.minDurationMs,
      this.maxDurationMs,
    )
    const payload: BannerShowPayload = {
      id: `banner-${now.toString(36)}-${(this.sequence += 1)}`,
      title,
      body,
      speak: prefs.speak && (request.speak ?? true),
      sound: prefs.sound && (request.sound ?? true),
      volume: clampUnit(prefs.volume),
      durationMs,
      level: normalizeLevel(request.level),
      // 档位随载荷下发（渲染层挂 data-size 做档位专属字号 / 行数）；旧装配方缺省按标准档
      size: prefs.size ?? 'standard',
      // 「任务完成」这类提醒带会话 id：卡片可点，主进程点击时按当前这条的 sessionId 跳会话
      ...(request.sessionId === undefined || request.sessionId.trim() === ''
        ? {}
        : { sessionId: request.sessionId.trim() }),
    }

    if (this.current !== undefined) {
      if (this.queue.length >= this.maxQueue) {
        this.logger.warn('流光提醒队列已满，丢弃新请求', {
          source: options.source ?? 'unknown',
          title,
          queue: this.queue.length,
        })
        return { ok: false, reason: `提醒队列已满（${this.maxQueue} 条），本条未显示` }
      }
      if (this.current.kind === 'progress') {
        // 普通提醒优先于进度卡：先收起，队列清空后由 presentProgress 恢复
        this.current = undefined
        try {
          this.hide()
        } catch {
          // 收起失败不影响下面正常展示
        }
      } else {
        this.queue.push({ payload, options: { ...options } })
        this.logger.info('流光提醒已排队', {
          source: options.source ?? 'unknown',
          title,
          pending: this.queue.length,
        })
        return { ok: true, id: payload.id, queued: true }
      }
    }

    this.display(payload, options.source)
    return { ok: true, id: payload.id, queued: false }
  }

  startProgress(
    request: BannerProgressRequest,
    options: { source?: 'plugin' | 'system'; ownerId?: string } = {},
  ): string | undefined {
    if (this.disposed || this.progress.size >= 20) return undefined
    const title = clampText(request.title, BANNER_TITLE_MAX) || '正在处理'
    const body = clampText(request.body ?? '', BANNER_BODY_MAX)
    const now = this.now()
    const id = `banner-progress-${now.toString(36)}-${(this.sequence += 1)}`
    const prefs = this.safePreferences()
    const payload: BannerShowPayload = {
      id,
      kind: 'progress',
      title,
      body,
      progress: normalizeProgress(request.progress),
      detail: clampText(request.detail ?? '', 160),
      speak: false,
      sound: false,
      volume: clampUnit(prefs.volume),
      durationMs: 0,
      level: 'info',
      size: prefs.size ?? 'standard',
    }
    this.progress.set(id, {
      payload,
      updatedAt: now,
      ...(options.ownerId === undefined ? {} : { ownerId: options.ownerId }),
    })
    // 抑制期间只记账不建窗：调用方仍拿到句柄，后续更新在闸门放行后可恢复显示。
    if (this.current === undefined) this.presentProgress()
    this.logger.info('流光进度卡', { source: options.source ?? 'system', id, title })
    return id
  }

  updateProgress(id: string, request: Partial<BannerProgressRequest>, ownerId?: string): boolean {
    const entry = this.progress.get(id)
    if (entry === undefined || (ownerId !== undefined && entry.ownerId !== ownerId)) return false
    const title =
      request.title === undefined ? entry.payload.title : clampText(request.title, BANNER_TITLE_MAX)
    const body =
      request.body === undefined ? entry.payload.body : clampText(request.body, BANNER_BODY_MAX)
    if (this.isSuppressed({ title, body })) {
      if (this.current?.id === id) {
        this.current = undefined
        try {
          this.hide()
        } catch {
          // 智慧提醒抑制时进度卡保持隐藏
        }
        this.startNext()
      }
      return true
    }
    entry.payload = {
      ...entry.payload,
      title,
      body,
      progress:
        request.progress === undefined
          ? entry.payload.progress
          : normalizeProgress(request.progress),
      detail: request.detail === undefined ? entry.payload.detail : clampText(request.detail, 160),
    }
    entry.updatedAt = this.now()
    if (this.current?.id === id) {
      this.current = entry.payload
      if (!this.present(entry.payload)) {
        this.current = undefined
        return false
      }
    } else if (this.current === undefined) {
      this.presentProgress()
    }
    return true
  }

  finishProgress(id: string, ownerId?: string): boolean {
    const entry = this.progress.get(id)
    if (entry === undefined || (ownerId !== undefined && entry.ownerId !== ownerId)) return false
    this.progress.delete(id)
    if (this.current?.id === id) this.finishCurrent()
    return true
  }

  finishProgressOwner(ownerId: string): void {
    for (const [id, entry] of this.progress) {
      if (entry.ownerId === ownerId) this.finishProgress(id, ownerId)
    }
  }

  /**
   * 渲染层回执：关闭 **id 对应的那一条**（用户点关闭 / 超时 / 播完）。
   *
   * `id` 不匹配 = 迟到或重复的回执，只回报当前队列长度，绝不动正在显示的新卡片。
   */
  dismiss(id: string): { dismissed: boolean; pending: number } {
    const current = this.current
    if (this.progress.has(id)) {
      this.progress.delete(id)
      if (current?.id === id) this.finishCurrent()
      return { dismissed: true, pending: this.queue.length }
    }
    if (current === undefined || current.id !== id) {
      this.logger.debug('忽略迟到的流光提醒回执', { id, current: current?.id ?? '' })
      return { dismissed: false, pending: this.queue.length }
    }
    this.finishCurrent()
    return { dismissed: true, pending: this.queue.length }
  }

  /** 运行态读数（自测 / 诊断用；不含原生窗口信息，那部分由 `WindowManager` 提供）。 */
  diagnostics(): { visible: boolean; pending: number; shownCount: number } {
    return {
      visible: this.current !== undefined,
      pending: this.queue.length,
      shownCount: this.shown,
    }
  }

  /** 正在显示的 id（没有则为空串）：渲染层 / 自测排障用。 */
  currentId(): string {
    return this.current?.id ?? ''
  }

  /**
   * 正在显示那条要跳回的会话 id（没有 / 不带会话时为空串）。
   *
   * `banner:activate` 的**唯一会话来源**：渲染层回执只带展示 id，不能自己指定要切哪个会话。
   */
  currentSessionId(): string {
    return this.current?.sessionId ?? ''
  }

  /**
   * 渲染层量完分页后的页数回报（2026-12，docs/07 §2.2.3）。
   *
   * 只认当前 id（迟到 / 旧卡片的上报按幂等口径丢弃）；>1 页时按共享公式
   * `bannerEffectiveDurationMs` 延长兜底定时器 —— 渲染层排队计时用的是同一公式，
   * 两端不漂移。只延长、不缩短（用户设置时长是下限）。
   */
  reportPages(id: string, pages: number): boolean {
    const current = this.current
    if (current === undefined || current.id !== id) {
      this.logger.debug('忽略迟到的流光提醒分页上报', { id, current: current?.id ?? '' })
      return false
    }
    if (!Number.isFinite(pages)) return false
    const pageCount = clampBannerPageCount(pages)
    if (pageCount <= 1) return false
    if (pageCount === this.reportedPages) return true
    this.reportedPages = pageCount
    const effective = bannerEffectiveDurationMs(current.durationMs, pageCount, this.maxDurationMs)
    if (effective <= current.durationMs) return true
    this.armBackstop(current, effective)
    this.logger.debug('流光提醒按分页延长兜底', {
      id,
      pages: pageCount,
      durationMs: current.durationMs,
      effectiveMs: effective,
    })
    return true
  }

  /** 应用退出：清掉定时器与队列，不再尝试操作已经销毁的窗口。 */
  dispose(): void {
    this.disposed = true
    this.clearBackstop()
    this.current = undefined
    this.queue.length = 0
    this.progress.clear()
  }

  // ───────────────────────── 内部 ─────────────────────────

  /**
   * 读取用户设置（live getter）。抛错时按**保守缺省**处理：
   * 提示音开、朗读关、音量 1、6 秒 —— 不能因为读配置失败就不弹提醒。
   */
  private safePreferences(): BannerPreferences {
    try {
      return this.preferences()
    } catch (error) {
      this.logger.debug('读取提醒设置失败，按缺省处理', { error: String(error) })
      return FALLBACK_PREFERENCES
    }
  }

  private display(payload: BannerShowPayload, source: BannerSource | undefined): void {
    this.current = payload
    let shown = false
    try {
      shown = this.present(payload)
    } catch (error) {
      this.logger.warn('流光提醒展示失败（不影响主流程）', {
        source: source ?? 'unknown',
        title: payload.title,
        error: String(error),
      })
    }
    if (!shown) {
      // 载体失败（窗口没建出来）：跳过这一条，直接让队首补上，而不是把队列卡死在这里
      this.current = undefined
      this.startNext()
      return
    }
    this.shown += 1
    this.reportedPages = 0
    this.armBackstop(payload)
    // 正文可能含用户输入（提问的卡片内容也在内），日志只留标题与长度
    this.logger.info('流光提醒', {
      source: source ?? 'unknown',
      id: payload.id,
      title: payload.title,
      bodyChars: payload.body.length,
      speak: payload.speak,
      sound: payload.sound,
      durationMs: payload.durationMs,
    })
  }

  private armBackstop(payload: BannerShowPayload, durationMs = payload.durationMs): void {
    this.clearBackstop()
    this.backstop = setTimeout(() => {
      this.backstop = undefined
      if (this.current?.id !== payload.id) return
      this.logger.debug('流光提醒超时未收到回执，强制收尾', { id: payload.id })
      this.finishCurrent()
    }, durationMs + BACKSTOP_GRACE_MS)
    // 定时器不该拖住进程退出（主进程里 `unref` 存在；浏览器环境没有它）
    this.backstop.unref?.()
  }

  private clearBackstop(): void {
    if (this.backstop === undefined) return
    clearTimeout(this.backstop)
    this.backstop = undefined
  }

  /** 收掉当前这条（隐藏窗口）并推进队列 */
  private finishCurrent(): void {
    this.current = undefined
    this.clearBackstop()
    try {
      this.hide()
    } catch (error) {
      this.logger.debug('隐藏流光提醒窗口失败', { error: String(error) })
    }
    this.startNext()
  }

  /** 抑制失败沿用通知服务的降级口径，不让提醒异常影响调用方。 */
  private isSuppressed(request: { title: string; body: string }): boolean {
    try {
      return this.smartGate?.(request) === 'suppress'
    } catch (error) {
      this.logger.warn('智慧提醒抑制闸失败，按不抑制处理', { error: String(error) })
      return false
    }
  }

  private startNext(): void {
    // 排队期间可能刚进入免打扰：展示前重查，避免旧队列继续弹卡 / 播声音。
    while (this.queue.length > 0) {
      const next = this.queue.shift()!
      if (next.options.bypassSmartGate !== true && this.isSuppressed(next.payload)) continue
      this.display(next.payload, next.options.source)
      return
    }
    this.presentProgress()
  }

  private presentProgress(): void {
    if (this.current !== undefined || this.progress.size === 0) return
    const candidates = [...this.progress.values()].sort(
      (left, right) => right.updatedAt - left.updatedAt,
    )
    const next = candidates.find((entry) => !this.isSuppressed(entry.payload))
    if (next === undefined) return
    this.current = next.payload
    try {
      if (!this.present(next.payload)) this.current = undefined
      else this.shown += 1
    } catch (error) {
      this.current = undefined
      this.logger.warn('流光进度卡展示失败', { error: String(error) })
    }
  }

  private pruneRecent(now: number): void {
    if (this.recent.size < 100) return
    for (const [key, at] of this.recent) {
      if (now - at > this.dedupeWindowMs) this.recent.delete(key)
    }
  }
}

/** 去首尾空白 + 折叠换行，再按上限截断（标题里的换行会把单行标题撑成两行） */
function clampText(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 音量归一到 0–1（非法值按 0 处理：静音比突然满音量安全） */
function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function normalizeLevel(level: BannerLevel | undefined): BannerLevel {
  return level === 'success' || level === 'warning' || level === 'error' ? level : 'info'
}

function normalizeProgress(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return Math.min(100, Math.max(0, Math.round(value)))
}
