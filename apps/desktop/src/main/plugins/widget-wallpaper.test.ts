import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { spawn } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  parseWallpaper,
  spanWallpaperRect,
  watchWallpaper,
  wallpaperCommand,
  wallpaperRect,
  wallpaperRegion,
} from './widget-wallpaper.js'

class FakeWallpaperChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stdin = new PassThrough()
  killed = false
  kill(): boolean {
    this.killed = true
    return true
  }
}

describe('widget wallpaper', () => {
  const win = { x: -1150, y: 40, width: 360, height: 200 }
  const screen = { x: -1200, y: 0, width: 1200, height: 900 }
  const image = { width: 1920, height: 1080, style: '10', jpeg: '' }
  it('fits the Windows process command line including PowerShell arguments', () => {
    expect(wallpaperCommand.length).toBeLessThan(32000)
  })
  it('keeps an aligned crop during a short drag and shrinks it after closing a second widget', () => {
    expect(wallpaperRegion([])).toBeUndefined()
    const crop = wallpaperRegion([win])!
    expect(crop.x).toBeLessThanOrEqual(win.x - 32)
    expect(crop.width).toBeLessThan(win.width + 192)
    expect(wallpaperRegion([{ ...win, x: win.x + 32 }], crop)).toBe(crop)
    const far = { ...win, x: 260 }
    const both = wallpaperRegion([win, far], crop)!
    expect(both.x + both.width).toBeGreaterThanOrEqual(620)
    expect(wallpaperRegion([win], both)).toEqual(crop)
  })
  it('aligns a cover crop with the display even at negative origins', () => {
    expect(wallpaperRect(image, win, screen, 1.5)).toEqual({
      x: -250,
      y: -40,
      width: 1600,
      height: 900,
      repeat: false,
    })
    expect(wallpaperRect(image, { ...win, x: -1000 }, screen, 1.5).x).toBe(-400)
  })
  it('handles fit, stretch, center and tiled backgrounds', () => {
    const rect = (style: string) => wallpaperRect({ ...image, style }, win, screen, 1.5)
    expect(rect('6')).toMatchObject({ x: -50, y: 72.5, width: 1200, height: 675 })
    expect(rect('2')).toMatchObject({ x: -50, y: -40, width: 1200, height: 900 })
    expect(rect('0')).toMatchObject({ x: -90, y: 50, width: 1280, height: 720 })
    expect(rect('tile')).toMatchObject({ x: -50, y: -40, width: 1280, height: 720, repeat: true })
  })
  it('distinguishes a live desktop from a missing static image', () => {
    expect(parseWallpaper('live')).toBe('live')
    expect(parseWallpaper('clear')).toBeUndefined()
  })
  it('maps physical live frames across monitor origins and DPI changes', () => {
    const frame = parseWallpaper('2560|1600|frame|/9j/|-1920|0')
    if (!frame || frame === 'live') throw new Error('missing live frame')
    expect(wallpaperRect(frame, win, screen, 2)).toEqual({
      live: true,
      x: -385,
      y: -20,
      width: 1280,
      height: 800,
      repeat: false,
    })
    expect(parseWallpaper('2560|1600|frame|/9j/')).toBeUndefined()
    expect(parseWallpaper('2560|1600|frame|/9j/|foo|0')).toBeUndefined()
  })
  it('maps span wallpapers through physical coordinates on mixed-DPI displays', () => {
    const area = { x: 0, y: 0, width: 3840, height: 1080 }
    const span = { width: 3840, height: 1080, style: '22', jpeg: '' }
    expect(spanWallpaperRect(span, { x: 2000, y: 100, width: 600, height: 400 }, area, 1)).toEqual({
      x: -2000,
      y: -100,
      width: 3840,
      height: 1080,
      repeat: false,
    })
    expect(spanWallpaperRect(span, { x: 400, y: 100, width: 600, height: 400 }, area, 2)).toEqual({
      x: -200,
      y: -50,
      width: 1920,
      height: 540,
      repeat: false,
    })
    expect(
      spanWallpaperRect(
        { ...span, height: 2160 },
        { x: 0, y: 0, width: 600, height: 400 },
        area,
        1,
      ),
    ).toMatchObject({ y: -540, width: 3840, height: 2160 })
  })
  it('reports a helper exit separately and ignores a requested stop', async () => {
    const child = new FakeWallpaperChild()
    const spawnFake = (() => child) as unknown as typeof spawn
    const onChange = vi.fn()
    const onClose = vi.fn()
    const observer = watchWallpaper(onChange, onClose, spawnFake)
    child.stdout.write('live\n')
    await new Promise((resolve) => setImmediate(resolve))
    expect(onChange).toHaveBeenCalledWith('live')
    child.emit('close', 1, null)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    observer.stop()
    expect(child.killed).toBe(true)
    child.emit('close', 0, null)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('rejects missing, oversized or malformed thumbnails', () => {
    expect(parseWallpaper('1920|1080|10|/9j/')).toMatchObject({
      width: 1920,
      height: 1080,
      style: '10',
    })
    expect(parseWallpaper('1|2|0|/9j/' + 'A'.repeat(262144))).toBeDefined()
    for (const invalid of [
      '',
      '0|1|10|/9j/',
      '10|1|0|file:',
      '1|2|0|/9j/' + 'A'.repeat(524288),
      '1|2|frame|/9j/' + 'A'.repeat(262144) + '|0|0',
    ]) {
      expect(parseWallpaper(invalid)).toBeUndefined()
    }
  })
})
