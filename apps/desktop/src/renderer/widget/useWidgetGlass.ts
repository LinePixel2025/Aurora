import { computed, onBeforeUnmount, ref, shallowRef, watch, watchEffect } from 'vue'
import type { PluginWidgetMaterialEvent } from '@aurora/shared'
import { applyAppearance, type AppearanceInput } from '../shared/appearance.js'
import { inkForRegion, inkStyle, pageInkCss, type Ink } from '../shared/glass-contrast.js'
import { widgetFrames } from './widget-frames.js'

export function useWidgetGlass(pluginId: string, widgetId: string) {
  const media = matchMedia(
    '(prefers-reduced-transparency: no-preference) and (prefers-contrast: no-preference) and (forced-colors: none)',
  )
  const allowed = ref(media.matches)
  const enabled = ref(false)
  const rect = shallowRef<PluginWidgetMaterialEvent['wallpaper']>()
  const live = computed(() => rect.value === 'live' || rect.value?.live === true)
  const liquid = computed(() => enabled.value && allowed.value)
  const backdrop = ref<HTMLElement>()
  const texture = shallowRef<HTMLImageElement>()
  const header = ref<HTMLElement>()
  const scheme = matchMedia('(prefers-color-scheme: dark)')
  const dark = ref(scheme.matches)
  const headInk = ref<Ink>('medium')
  const bodyInk = ref<Ink>('medium')
  const headStyle = computed(() => (liquid.value ? inkStyle(headInk.value, dark.value) : undefined))
  const bodyStyle = computed(() => (liquid.value ? inkStyle(bodyInk.value, dark.value) : undefined))
  const pageStyle = computed(() =>
    liquid.value ? pageInkCss(bodyInk.value, dark.value) : undefined,
  )
  // Share the browser's decoded image between painting and the luminance probe.
  const wallpaper = computed(() => {
    const r = rect.value
    if (!liquid.value || !r || r === 'live' || !texture.value) return
    return {
      left: r.x + 'px',
      top: r.y + 'px',
      width: r.width + 'px',
      height: r.height + 'px',
    }
  })
  watchEffect(
    () => {
      const el = backdrop.value
      if (!el) return
      const img = texture.value
      if (!img || !wallpaper.value) {
        el.replaceChildren()
        return
      }
      Object.assign(img.style, wallpaper.value)
      img.hidden = Boolean(tiles.value)
      if (el.firstChild !== img) el.replaceChildren(img)
    },
    { flush: 'post' },
  )
  const tiles = computed(() => {
    const r = rect.value
    if (!r || r === 'live' || !r.repeat || !texture.value) return
    return {
      backgroundImage: 'url("' + texture.value.src + '")',
      backgroundPosition: r.x + 'px ' + r.y + 'px',
      backgroundSize: r.width + 'px ' + r.height + 'px',
    }
  })
  let ctx: CanvasRenderingContext2D | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = -Infinity
  function sample() {
    timer = undefined
    const img = texture.value
    const r = rect.value
    if (!liquid.value || !img?.complete || !img.naturalWidth || !r || r === 'live') return
    if (!ctx) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 24
      ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return
    }
    last = performance.now()
    const sx = 24 / window.innerWidth
    const sy = 24 / window.innerHeight
    ctx.resetTransform()
    ctx.clearRect(0, 0, 24, 24)
    if (r.repeat) {
      const pattern = ctx.createPattern(img, 'repeat')
      if (!pattern) return
      pattern.setTransform(
        new DOMMatrix()
          .translate(r.x * sx, r.y * sy)
          .scale((r.width * sx) / img.naturalWidth, (r.height * sy) / img.naturalHeight),
      )
      ctx.fillStyle = pattern
      ctx.fillRect(0, 0, 24, 24)
    } else {
      ctx.drawImage(img, r.x * sx, r.y * sy, r.width * sx, r.height * sy)
    }
    const data = ctx.getImageData(0, 0, 24, 24).data
    const split =
      Math.min(
        23,
        Math.max(1, Math.round((header.value?.getBoundingClientRect().bottom ?? 40) * sy)),
      ) *
      24 *
      4
    headInk.value = inkForRegion(data.subarray(0, split), dark.value, headInk.value)
    bodyInk.value = inkForRegion(data.subarray(split), dark.value, bodyInk.value)
  }
  function queueSample() {
    if (!wallpaper.value || document.hidden || timer !== undefined) return
    timer = setTimeout(sample, Math.max(0, last + 400 - performance.now()))
  }
  watch(wallpaper, (value) => {
    if (value) queueSample()
    else {
      clearTimeout(timer)
      timer = undefined
      ctx = null
      headInk.value = bodyInk.value = 'medium'
    }
  })
  const themeChanged = () => {
    dark.value = scheme.matches
    queueSample()
  }
  scheme.addEventListener('change', themeChanged)
  window.addEventListener('resize', queueSample)
  document.addEventListener('visibilitychange', queueSample)

  function sync(appearance: AppearanceInput) {
    applyAppearance(appearance)
    enabled.value = appearance.liquidGlass === true
    if (!enabled.value) submit(null)
  }
  const changed = () => {
    allowed.value = media.matches
  }
  media.addEventListener('change', changed)
  let stale = false
  const offSettings = window.aurora.settings.onChanged((settings) => {
    stale = true
    sync(settings.appearance)
  })
  const submit = widgetFrames(
    async (src) => {
      const img = new Image()
      img.alt = ''
      img.className = 'widget-refraction'
      img.src = src
      await img.decode()
      return img
    },
    (next, img) => {
      if (!next || next === 'live') texture.value = undefined
      else if (img) texture.value = img
      const prev = rect.value
      if (
        prev &&
        prev !== 'live' &&
        next &&
        next !== 'live' &&
        prev.x === next.x &&
        prev.y === next.y &&
        prev.width === next.width &&
        prev.height === next.height &&
        prev.live === next.live &&
        prev.repeat === next.repeat
      )
        return
      if (next && next !== 'live') {
        const { jpeg: _image, ...geometry } = next
        rect.value = geometry
      } else rect.value = next
    },
  )
  const offMaterial = window.aurora.plugins.onWidgetMaterial((event) => {
    if (event.pluginId === pluginId && event.widgetId === widgetId) submit(event.wallpaper)
  })
  void window.aurora.settings
    .get()
    .then((result) => {
      if (!stale && result.ok) sync(result.value.appearance)
    })
    .catch(() => {})

  onBeforeUnmount(() => {
    stale = true
    offMaterial()
    submit(null)
    offSettings()
    media.removeEventListener('change', changed)
    scheme.removeEventListener('change', themeChanged)
    window.removeEventListener('resize', queueSample)
    document.removeEventListener('visibilitychange', queueSample)
    clearTimeout(timer)
  })
  return {
    liquid,
    backdrop,
    live,
    tiles,
    header,
    headStyle,
    bodyStyle,
    pageStyle,
  }
}
