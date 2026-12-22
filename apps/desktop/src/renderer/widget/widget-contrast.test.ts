import { describe, expect, it } from 'vitest'
import { inkForRegion, inkStyle, pageInkCss } from '../shared/glass-contrast'

const pixels = (...levels: number[]) => new Uint8ClampedArray(levels.flatMap((v) => [v, v, v, 255]))

describe('widget contrast', () => {
  it.each([false, true])(
    'adapts to adverse brightness without reversing the ink (dark %s)',
    (dark) => {
      const adverse = dark ? 255 : 0
      expect(inkForRegion(pixels(adverse), dark, 'normal')).toBe('strong')
      expect(inkForRegion(pixels(255 - adverse), dark, 'strong')).toBe('normal')
      expect(inkForRegion(pixels(130), dark, 'medium')).toBe('medium')
      expect(inkStyle('normal', dark)['--text-muted']).not.toBe(
        inkStyle('strong', dark)['--text-muted'],
      )
      const css = pageInkCss('strong', dark)
      expect(css).toContain('--muted:')
      expect(css).not.toMatch(/background|filter|opacity/)
    },
  )
  it('rejects single-pixel outliers, adapts to mixed scenes, and respects transparency', () => {
    expect(inkForRegion(pixels(0, 0, 0, 0, 0, 0, 0, 255), true, 'normal')).toBe('normal')
    expect(inkForRegion(pixels(0, 0, 0, 255, 255), true, 'normal')).toBe('strong')
    expect(inkForRegion(new Uint8ClampedArray(24), false, 'normal')).toBe('medium')
  })
  it('keeps the previous level inside both hysteresis bands', () => {
    expect(inkForRegion(pixels(160), true, 'strong')).toBe('strong')
    expect(inkForRegion(pixels(160), true, 'medium')).toBe('medium')
    expect(inkForRegion(pixels(80), true, 'normal')).toBe('normal')
    expect(inkForRegion(pixels(80), true, 'medium')).toBe('medium')
  })
})
