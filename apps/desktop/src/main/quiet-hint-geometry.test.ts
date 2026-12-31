import { describe, expect, it } from 'vitest'
import { QUIET_HINT_WINDOW, quietHintBounds } from './quiet-hint-geometry.js'

describe('quiet-hint-geometry', () => {
  it('负坐标副屏贴 workArea 右上角且不使用任务栏区域', () => {
    const workArea = { x: -2560, y: 0, width: 2560, height: 1040 }
    expect(quietHintBounds(workArea)).toEqual({
      x: -2560 + 2560 - QUIET_HINT_WINDOW.width,
      y: 0,
      width: QUIET_HINT_WINDOW.width,
      height: QUIET_HINT_WINDOW.height,
    })
  })

  it('小工作区按可用尺寸收缩且不越过右缘', () => {
    const workArea = { x: 100, y: 24, width: 300, height: 180 }
    const bounds = quietHintBounds(workArea)
    expect(bounds.width).toBe(300)
    expect(bounds.height).toBe(180)
    expect(bounds.x + bounds.width).toBe(400)
    expect(bounds.y).toBe(24)
  })
})
