import { describe, expect, it } from 'vitest'
import { UPDATE_NOTICE_WINDOW, updateNoticeBounds } from './update-notice-geometry.js'

describe('updateNoticeBounds', () => {
  it('常规工作区内按默认尺寸居中', () => {
    expect(updateNoticeBounds({ x: 0, y: 0, width: 1920, height: 1040 })).toEqual({
      x: 580,
      y: 200,
      width: 760,
      height: 640,
    })
  })

  it('工作区带偏移（副屏 / 任务栏在左）时仍居中', () => {
    const bounds = updateNoticeBounds({ x: 100, y: 50, width: 1600, height: 900 })
    expect(bounds).toEqual({ x: 100 + 420, y: 50 + 130, width: 760, height: 640 })
  })

  it('小屏按留白收缩，且不低于最小尺寸', () => {
    expect(updateNoticeBounds({ x: 0, y: 0, width: 800, height: 560 })).toEqual({
      x: 40,
      y: 40,
      width: 720,
      height: 480,
    })
    const tiny = updateNoticeBounds({ x: 0, y: 0, width: 500, height: 400 })
    expect(tiny.width).toBe(UPDATE_NOTICE_WINDOW.minWidth)
    expect(tiny.height).toBe(UPDATE_NOTICE_WINDOW.minHeight)
  })
})
