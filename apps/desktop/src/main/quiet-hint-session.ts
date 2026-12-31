/**
 * 轻声建议的显示会话（docs/07「智慧感知与手动记忆」）—— 不 import Electron，便于假时钟单测。
 *
 * 生命周期：show(text) → 保留 120s（悬停暂停、移开重计）→ clear() 推送 null 播离场 →
 * 680ms 后 hide()（极光、粒子与卡片各自渐隐完再收窗，不再戛然而止）。
 * 新建议在离场未结束时到达会取消旧离场定时器，避免「新卡片刚出现就被旧定时器藏掉」。
 */
export const QUIET_HINT_DURATION_MS = 120_000
export const QUIET_HINT_EXIT_MS = 680
export const QUIET_HINT_PREVIEW_TEXT = '要为《电路课程.pptx》补一页总结或演讲备注吗？'

export interface QuietHintSessionPort {
  /** 显示窗口并把文本推给渲染层（幂等更新位置与置顶）。 */
  present(text: string): void
  /** 通知渲染层进入离场态（文本为 null）。 */
  clear(): void
  /** 离场结束后隐藏原生窗口（不销毁，供下次复用）。 */
  hide(): void
  /** 切换原生鼠标穿透：true = 卡片可交互，false = 整窗穿透（forward: true）。 */
  setInteractive(active: boolean): void
}

function unref(timer: ReturnType<typeof setTimeout>): void {
  ;(timer as { unref?: () => void }).unref?.()
}

export class QuietHintSession {
  private expiryTimer: ReturnType<typeof setTimeout> | undefined
  private exitTimer: ReturnType<typeof setTimeout> | undefined
  private activeText: string | undefined
  private hovered = false
  private disposed = false

  constructor(
    private readonly port: QuietHintSessionPort,
    private durationMs = QUIET_HINT_DURATION_MS,
    private readonly exitMs = QUIET_HINT_EXIT_MS,
  ) {}

  /** 预览示例建议（设置页「预览效果」）：不要求后台建议开关已开启。 */
  preview(): boolean {
    return this.show(QUIET_HINT_PREVIEW_TEXT)
  }

  /** 热更新停留时长：正在展示且未悬停时立即按新时长重排过期计时。 */
  setDurationMs(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 1_000) return
    this.durationMs = durationMs
    if (this.activeText !== undefined && !this.hovered) this.scheduleExpiry()
  }

  show(text: string): boolean {
    if (this.disposed || typeof text !== 'string' || !text.trim() || text.length > 300) return false
    this.clearExpiry()
    this.clearExit()
    this.activeText = text
    this.hovered = false
    this.port.setInteractive(false)
    this.port.present(text)
    this.scheduleExpiry()
    return true
  }

  /** 渲染层请求关闭（关闭按钮）或外部撤销（清空 / 暂停 / 勿扰关闭）时走优雅离场。 */
  dismiss(): boolean {
    if (this.disposed) return false
    const hadActive = this.activeText !== undefined
    this.beginExit()
    return hadActive
  }

  /** 卡片区域鼠标交互状态：接管原生点击，同时暂停自动过期计时。 */
  setInteractive(active: boolean): boolean {
    if (this.disposed) return false
    if (this.activeText === undefined) {
      this.port.setInteractive(false)
      return false
    }
    this.port.setInteractive(active)
    const nextHovered = active
    if (nextHovered !== this.hovered) {
      this.hovered = nextHovered
      this.clearExpiry()
      if (!this.hovered) this.scheduleExpiry()
    }
    return true
  }

  dispose(): void {
    this.disposed = true
    this.activeText = undefined
    this.clearExpiry()
    this.clearExit()
  }

  private beginExit(): void {
    this.activeText = undefined
    this.hovered = false
    this.clearExpiry()
    this.port.setInteractive(false)
    this.port.clear()
    if (this.exitTimer !== undefined) clearTimeout(this.exitTimer)
    this.exitTimer = setTimeout(() => {
      this.exitTimer = undefined
      if (!this.disposed && this.activeText === undefined) this.port.hide()
    }, this.exitMs)
    unref(this.exitTimer)
  }

  private scheduleExpiry(): void {
    this.clearExpiry()
    if (this.disposed || this.activeText === undefined) return
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined
      this.beginExit()
    }, this.durationMs)
    unref(this.expiryTimer)
  }

  private clearExpiry(): void {
    if (this.expiryTimer !== undefined) clearTimeout(this.expiryTimer)
    this.expiryTimer = undefined
  }

  private clearExit(): void {
    if (this.exitTimer !== undefined) clearTimeout(this.exitTimer)
    this.exitTimer = undefined
  }
}
