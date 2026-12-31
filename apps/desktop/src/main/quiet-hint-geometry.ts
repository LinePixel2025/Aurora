/**
 * 轻声建议右上角浮层的几何（docs/07「智慧感知与手动记忆」）—— 纯函数，可脱离 Electron 单测。
 */
export interface QuietHintRect {
  x: number
  y: number
  width: number
  height: number
}

export const QUIET_HINT_WINDOW = {
  width: 432,
  height: 220,
} as const

/**
 * 对齐目标显示器 workArea 的右上角：不占任务栏、不持久化位置。
 * 极小工作区按可用尺寸收缩，避免窗口矩形溢出屏幕。
 */
export function quietHintBounds(workArea: QuietHintRect): QuietHintRect {
  const width = Math.max(240, Math.min(QUIET_HINT_WINDOW.width, Math.floor(workArea.width)))
  const height = Math.max(120, Math.min(QUIET_HINT_WINDOW.height, Math.floor(workArea.height)))
  return {
    x: Math.round(workArea.x + workArea.width - width),
    y: Math.round(workArea.y),
    width,
    height,
  }
}
