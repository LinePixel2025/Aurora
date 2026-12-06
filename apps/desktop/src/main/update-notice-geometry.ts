/**
 * 更新说明窗口的几何（docs/07 §2.2.4）—— 纯函数，可脱离 Electron 单测。
 *
 * 窗口**关闭即销毁**、不写几何持久化；每次打开都按光标所在显示器的 workArea 现算居中。
 */

export interface UpdateNoticeRect {
  x: number
  y: number
  width: number
  height: number
}

export const UPDATE_NOTICE_WINDOW = {
  width: 760,
  height: 640,
  minWidth: 520,
  minHeight: 420,
  /** 距工作区边缘的最小留白（屏幕比默认尺寸小时收缩） */
  edgeMargin: 40,
} as const

/**
 * 居中于工作区；屏幕比默认尺寸小时按 `edgeMargin` 收缩，但不小于最小尺寸
 * （极端小屏上宁可略出界，也不把说明区压到无法阅读）。
 */
export function updateNoticeBounds(workArea: UpdateNoticeRect): UpdateNoticeRect {
  const { width, height, minWidth, minHeight, edgeMargin } = UPDATE_NOTICE_WINDOW
  const maxWidth = Math.max(minWidth, workArea.width - edgeMargin * 2)
  const maxHeight = Math.max(minHeight, workArea.height - edgeMargin * 2)
  const finalWidth = Math.min(width, maxWidth)
  const finalHeight = Math.min(height, maxHeight)
  return {
    x: workArea.x + Math.round((workArea.width - finalWidth) / 2),
    y: workArea.y + Math.round((workArea.height - finalHeight) / 2),
    width: finalWidth,
    height: finalHeight,
  }
}
