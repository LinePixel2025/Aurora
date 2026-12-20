<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

const surface = ref<HTMLElement>()
const map = ref('')
let observer: ResizeObserver | undefined

// Encode the inward normal of a rounded rectangle in R/G. Only the rim bends light.
function displacement(width: number, height: number): string {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  const pixels = ctx.createImageData(width, height)
  const radius = Math.min(20, width / 2, height / 2)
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
    if (width >= 1 && height >= 1) map.value = displacement(Math.round(width), Math.round(height))
  })
  if (surface.value) observer.observe(surface.value)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div ref="surface" class="lens" aria-hidden="true" :class="{ ready: map }">
    <svg width="100%" height="100%" style="position: absolute">
      <defs>
        <filter
          id="composer-lens"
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
  display: none;
  position: absolute;
  inset: -1px;
  z-index: -1;
  pointer-events: none;
  border-radius: inherit;
  background:
    linear-gradient(155deg, rgb(255 255 255 / 13%), transparent 45%, rgb(255 255 255 / 5%)),
    color-mix(in srgb, var(--bg-overlay) 62%, transparent);
  box-shadow:
    inset 0 1px 1px rgb(255 255 255 / 68%),
    inset 0 -1px 2px rgb(255 255 255 / 25%);
  backdrop-filter: blur(10px);
}
.lens.ready {
  backdrop-filter: blur(2.5px) url('#composer-lens') saturate(145%);
}
@media (prefers-reduced-transparency: no-preference) and (prefers-contrast: no-preference) and (forced-colors: none) {
  .lens {
    display: block;
  }
}
</style>
