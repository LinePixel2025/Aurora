// Sample the rounded rectangle in CSS pixels, independent of the texture resolution.
export function rimGeometry(width: number, height: number, corner: number) {
  const ratio = Math.min(0.5, 512 / Math.max(width, height))
  const radius = Math.min(width / 2, height / 2, Math.max(0, corner))
  const depth = Math.min(20, radius, width / 4, height / 4)
  return {
    width,
    height,
    radius,
    depth,
    // feDisplacementMap uses signed half-scale. Bound the ray inside small controls.
    scale: Math.min(depth * 3.8, Math.min(width, height) * 0.8),
    cols: Math.max(1, Math.ceil(width * ratio)),
    rows: Math.max(1, Math.ceil(height * ratio)),
  }
}

export function fillRim(data: Uint8ClampedArray, geometry: ReturnType<typeof rimGeometry>) {
  const { width, height, radius, depth, cols, rows } = geometry
  // Neutral displacement and opaque alpha on little-endian Windows.
  new Uint32Array(data.buffer, data.byteOffset, cols * rows).fill(0xff008080)
  if (!depth) return
  for (let y = 0; y < rows; y++) {
    const py = ((y + 0.5) * height) / rows
    const dy = Math.max(radius - py, 0) - Math.max(radius + py - height, 0)
    const side = Math.ceil((radius * cols) / width)
    for (let x = 0; x < cols; x++) {
      if (!dy && x === side && side * 2 < cols) x = cols - side
      const px = ((x + 0.5) * width) / cols
      const dx = Math.max(radius - px, 0) - Math.max(radius + px - width, 0)
      const length = Math.sqrt(dx * dx + dy * dy)
      if (!length || length <= radius - depth) continue
      const t = Math.max(0, (radius - length) / depth)
      // Steep at grazing incidence, with zero displacement and slope at the inner seam.
      const gain = (127 * (1 - t) ** 2 * (1 - 0.6 * t)) / length
      const i = (y * cols + x) * 4
      data[i] = 128 + dx * gain
      data[i + 1] = 128 + dy * gain
    }
  }
}

const cache = new Map<string, string>()
export function rimTexture(geometry: ReturnType<typeof rimGeometry>) {
  const { width, height, radius, cols, rows } = geometry
  const key = [width, height, radius].join(':')
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const canvas = document.createElement('canvas')
  canvas.width = cols
  canvas.height = rows
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  const pixels = ctx.createImageData(cols, rows)
  fillRim(pixels.data, geometry)
  ctx.putImageData(pixels, 0, 0)
  const url = canvas.toDataURL()
  if (cache.size >= 8) cache.delete(cache.keys().next().value!)
  cache.set(key, url)
  return url
}
