import { inkForRegion, inkStyle, type Ink } from './glass-contrast'

// Resolve translucent CSS colors in a tiny scratch surface, without capturing
// the window or uploading message content. Keep the foreground out of the sample.
export function observeLensContrast(host: HTMLElement) {
  const thread = host.closest('.main')?.querySelector('.thread')
  if (!thread) return
  const scheme = matchMedia('(prefers-color-scheme: dark)')
  const canvas = document.createElement('canvas')
  canvas.width = 6
  canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return
  let level: Ink = 'medium'
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = -Infinity
  const paint = () => {
    timer = undefined
    if (!host.isConnected || document.hidden) return
    const rect = host.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    last = performance.now()
    const dark = scheme.matches
    ctx.fillStyle = dark ? '#202124' : '#fff'
    ctx.fillRect(0, 0, 6, 1)
    const styles = new Map<Element, CSSStyleDeclaration>()
    let complex = false
    for (let i = 0; i < 6; i++) {
      const x = rect.left + rect.width * (((i % 3) + 0.5) / 3)
      const y = rect.top + rect.height * (i < 3 ? 0.3 : 0.7)
      const stack = document.elementsFromPoint(x, y)
      for (const node of stack.reverse()) {
        if (!thread.contains(node) || host.contains(node)) continue
        if (node.matches('img,video,canvas,pre,table')) complex = true
        const style = styles.get(node) ?? getComputedStyle(node)
        styles.set(node, style)
        ctx.fillStyle = style.backgroundColor
        ctx.fillRect(i, 0, 1, 1)
      }
    }
    level = complex ? 'strong' : inkForRegion(ctx.getImageData(0, 0, 6, 1).data, dark, level)
    const key = (dark ? 'dark-' : 'light-') + level
    if (host.dataset.lensInk === key) return
    host.dataset.lensInk = key
    for (const [name, value] of Object.entries(inkStyle(level, dark))) {
      host.style.setProperty(name, value)
    }
  }
  const schedule = () => {
    if (timer === undefined) timer = setTimeout(paint, Math.max(0, last + 300 - performance.now()))
  }
  const layout = new ResizeObserver(schedule)
  layout.observe(host)
  layout.observe(thread)
  thread.addEventListener('scroll', schedule, { passive: true })
  thread.addEventListener('load', schedule, true)
  scheme.addEventListener('change', schedule)
  document.addEventListener('visibilitychange', schedule)
  schedule()
  return () => {
    clearTimeout(timer)
    layout.disconnect()
    thread.removeEventListener('scroll', schedule)
    thread.removeEventListener('load', schedule, true)
    scheme.removeEventListener('change', schedule)
    document.removeEventListener('visibilitychange', schedule)
    delete host.dataset.lensInk
    for (const name of Object.keys(inkStyle(level, scheme.matches))) host.style.removeProperty(name)
  }
}
