import { describe, expect, it } from 'vitest'
import type { LlmImageInput } from '../llm/types.js'
import { ImageLruCache, imageBytes } from './imageCache.js'

function image(size: number): LlmImageInput {
  return { mimeType: 'image/png', dataBase64: 'A'.repeat(size) }
}

describe('ImageLruCache', () => {
  it('evicts the least recently used entry by item count', () => {
    const cache = new ImageLruCache(2, 1_000)
    cache.set('a', image(12))
    cache.set('b', image(12))
    expect(cache.get('a')?.dataBase64).toHaveLength(12)
    cache.set('c', image(12))

    expect(cache.has('b')).toBe(false)
    expect(cache.has('a')).toBe(true)
    expect(cache.has('c')).toBe(true)
    expect(cache.size).toBe(2)
  })

  it('enforces the byte cap and keeps bookkeeping exact', () => {
    const cache = new ImageLruCache(10, 20)
    cache.set('a', image(12))
    cache.set('b', image(12))
    cache.set('c', image(8))

    expect(cache.has('a')).toBe(false)
    expect(cache.bytes).toBe(imageBytes(image(12)) + imageBytes(image(8)))
    expect(cache.bytes).toBeLessThanOrEqual(20)
  })

  it('does not cache an oversized image, leaving the caller able to use its loaded copy', () => {
    const cache = new ImageLruCache(10, 8)
    expect(cache.set('huge', image(12))).toBe(false)
    expect(cache.has('huge')).toBe(false)
    expect(cache.bytes).toBe(0)
  })
})
