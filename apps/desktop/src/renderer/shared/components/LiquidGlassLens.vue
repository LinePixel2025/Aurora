<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'

const filterId = `liquid-lens-${useId()}`
const surface = ref<HTMLElement>()
const map = ref('')
let observer: ResizeObserver | undefined

// Encode the inward normal of a rounded rectangle in R/G. Only the rim bends light.
function displacement(width: number, height: number, corner: number): string {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  const pixels = ctx.createImageData(width, height)
  const radius = Math.min(corner, width / 2, height / 2)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = Math.max(radius - x - 0.5, 0) - Math.max(radius + x + 0.5 - width, 0)
      const dy = Math.max(radius - y - 0.5, 0) - Math.max(radius + y + 0.5 - height, 0)
      const length = Math.hypot(dx, dy)
      const gain = length ? (127 * (length / radius) ** 2) / length : 0
      const i = 4 * (y * width + x)
      pixels.data[i] = 128 + dx * gain
      pixels.data[i + 1] = 128 + dy * gain
      pixels.data[i + 3] = 255
    }
  }
  ctx.putImageData(pixels, 0, 0)
  return canvas.toDataURL()
}

onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (!entry) return
    const { width, height } = entry.contentRect
    if (width < 1 || height < 1) return
    const corner = parseFloat(getComputedStyle(entry.target).borderTopLeftRadius)
    map.value = displacement(Math.round(width), Math.round(height), corner)
  })
  if (surface.value) observer.observe(surface.value)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div
    ref="surface"
    class="lens"
    aria-hidden="true"
    :class="{ ready: map }"
    :style="{ '--lens-filter': `url(#${filterId})` }"
  >
    <svg width="100%" height="100%" style="position: absolute">
      <defs>
        <filter
          :id="filterId"
          x="0%"
          y="0%"
          width="100%"
          height="100%"
          color-interpolation-filters="sRGB"
        >
          <feImage
            :key="map"
            :href="map || undefined"
            width="100%"
            height="100%"
            preserveAspectRatio="none"
            result="rim"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="rim"
            scale="26"
            xChannelSelector="R"
            yChannelSelector="G"
            result="red"
          />
          <feColorMatrix in="red" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="r" />
          <feDisplacementMap
            in="SourceGraphic"
            in2="rim"
            scale="22"
            xChannelSelector="R"
            yChannelSelector="G"
            result="green"
          />
          <feColorMatrix
            in="green"
            values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0"
            result="g"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="rim"
            scale="18"
            xChannelSelector="R"
            yChannelSelector="G"
            result="blue"
          />
          <feColorMatrix in="blue" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="b" />
          <feBlend in="r" in2="g" mode="screen" result="rg" />
          <feBlend in="rg" in2="b" mode="screen" />
        </filter>
      </defs>
    </svg>
  </div>
</template>

<style scoped>
.lens {
  display: var(--liquid-lens-display, none);
  position: absolute;
  inset: -1px;
  z-index: -1;
  pointer-events: none;
  border-radius: inherit;
  background: var(--liquid-glass-background);
  box-shadow: var(--liquid-glass-rim);
  backdrop-filter: blur(var(--liquid-glass-fallback-blur));
}
.lens.ready {
  backdrop-filter: blur(var(--liquid-glass-blur)) var(--lens-filter)
    saturate(var(--liquid-glass-saturation));
}
</style>
