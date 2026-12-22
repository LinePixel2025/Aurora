import { describe, expect, it } from 'vitest'
import { fillRim, rimGeometry } from './liquid-rim'

describe('liquid glass displacement', () => {
  it.each([
    [800, 120, 20],
    [42, 42, 999],
    [1, 1, 1],
    [120, 46, 0],
    [4096, 2000, 24],
  ])('bounds the texture for %i x %i', (w, h, r) => {
    const shape = rimGeometry(w, h, r)
    const { cols, rows } = shape
    expect(Math.max(cols, rows)).toBeLessThanOrEqual(512)
    const bytes = new Uint8ClampedArray(cols * rows * 4)
    fillRim(bytes, shape)
    const sample = (x: number, y: number) => [
      ...bytes.slice((y * cols + x) * 4, (y * cols + x) * 4 + 4),
    ]
    const x = Math.floor(cols / 2)
    const y = Math.floor(rows / 2)
    expect(sample(x, y)).toEqual([128, 128, 0, 255])
    if (w > 1 && r) {
      expect(sample(0, y)[0]).toBeGreaterThan(128)
      expect(sample(cols - 1, y)[0]).toBeLessThan(128)
      expect(sample(x, 0)[1]).toBeGreaterThan(128)
      expect(sample(x, rows - 1)[1]).toBeLessThan(128)
      expect(sample(0, 0)[0]).toBeGreaterThan(128)
      expect(sample(0, 0)[1]).toBeGreaterThan(128)
    }
  })
})
