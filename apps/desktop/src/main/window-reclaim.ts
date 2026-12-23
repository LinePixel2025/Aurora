/**
 * 长期隐藏窗口的回收评估（纯函数，供 WindowManager 调用与单测）。
 *
 * 回收目标：释放隐藏已久的 `chat` / `settings` 渲染进程与其持有的大体积 JS heap / DOM。
 * 判据宁严勿宽：只要还有用户现场（草稿、确认卡、终端、浏览器标签、对话框、流式回复）就不回收。
 */

export type ReclaimWindowName = 'chat' | 'settings'

export interface ReclaimProbeResult {
  ok: boolean
  /** 窗口内探针给出的「当前位置」标记（设置页 page id / 对话 sessionId）。 */
  locationToken?: string
  /** 是否还有不可丢弃的用户现场或进行中的工作。 */
  busy?: boolean
}

/** 隐藏多久后开始评估回收。 */
export const WINDOW_RECLAIM_DELAY_MS = 30_000
/** 不满足回收条件时多久后重新评估。 */
export const WINDOW_RECLAIM_RETRY_MS = 120_000

/**
 * 设置窗探针：读当前激活的侧栏页 id；检查未提交编辑现场。
 * 设置表单大多数即改即存，这里重点保护「对话框 / 二次确认 / 展开中的编辑器 / 正在输入的草稿」。
 */
export function settingsReclaimProbeSource(): string {
  return `(() => {
    const activeNav = document.querySelector('.nav-item.active');
    const page = activeNav ? (activeNav.getAttribute('data-page') || '').trim() : '';
    const urlPage = new URLSearchParams(location.search).get('page') || '';
    const locationToken = page || urlPage || 'general';
    const dialogs = document.querySelectorAll('[role="dialog"], .dialog-overlay, .modal-scrim, .confirm-bar');
    const busy = dialogs.length > 0 || document.querySelectorAll('[data-unsaved="true"]').length > 0 ||
      Array.from(document.querySelectorAll('textarea, input[type="text"], input[type="password"], input[type="search"]')).some((el) => document.activeElement === el && el.value.trim() !== '');
    return { ok: true, locationToken, busy };
  })()`
}

/**
 * 对话窗探针：只暴露布尔忙闲汇总与当前会话 id，不向外传草稿正文 / 页面内容。
 */
export function chatReclaimProbeSource(): string {
  return `(() => {
    const state = window.__auroraReclaimState;
    if (!state || typeof state.snapshot !== 'function') return { ok: false, busy: true };
    try { return { ok: true, ...state.snapshot() }; } catch { return { ok: false, busy: true }; }
  })()`
}

export interface ReclaimDecisionInput {
  name: ReclaimWindowName
  visible: boolean
  loading: boolean
  quitting: boolean
  probe: ReclaimProbeResult | undefined
  hiddenMs: number
}

export function shouldReclaimWindow(input: ReclaimDecisionInput): boolean {
  return (
    (input.name === 'chat' || input.name === 'settings') &&
    !input.visible &&
    !input.loading &&
    !input.quitting &&
    input.hiddenMs >= WINDOW_RECLAIM_DELAY_MS &&
    input.probe !== undefined &&
    input.probe.ok === true &&
    input.probe.busy === false &&
    typeof input.probe.locationToken === 'string' &&
    input.probe.locationToken.length > 0 &&
    input.probe.locationToken.length <= 80
  )
}
