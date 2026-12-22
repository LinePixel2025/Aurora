<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { rimGeometry, rimTexture } from '../liquid-rim'

const filterId = `liquid-lens-${useId()}`
const surface = ref<HTMLElement>()
const map = ref('')
const scale = ref(0)
const motion = matchMedia('(prefers-reduced-motion: no-preference)')
let frame = 0
let resize: ReturnType<typeof setTimeout> | undefined
let observer: ResizeObserver | undefined
let host: HTMLElement | null = null
let x = 0
let y = 0

function reset() {
  cancelAnimationFrame(frame)
  frame = 0
  surface.value?.classList.remove('lit')
}

function follow(event: PointerEvent) {
  if (!motion.matches || !map.value || event.pointerType === 'touch') return
  if ((event.target as Element).closest('.composer-popup') !== host?.closest('.composer-popup')) {
    reset()
    return
  }
  x = event.clientX
  y = event.clientY
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    const el = surface.value
    if (!el) return
    const rect = el.getBoundingClientRect()
    el.style.setProperty('--spot-x', (x - rect.left).toFixed(0) + 'px')
    el.style.setProperty('--spot-y', (y - rect.top).toFixed(0) + 'px')
    el.classList.add('lit')
  })
}

onMounted(() => {
  const el = surface.value
  if (!el) return
  host = el.parentElement
  observer = new ResizeObserver(([entry]) => {
    clearTimeout(resize)
    if (!entry || entry.contentRect.width < 1 || entry.contentRect.height < 1) {
      reset()
      map.value = ''
      host?.removeEventListener('pointermove', follow)
      return
    }
    const { width, height } = entry.contentRect
    const style = getComputedStyle(el)
    const corner = style.borderTopLeftRadius
    const radius = corner.endsWith('%')
      ? (Math.min(width, height) * parseFloat(corner)) / 100
      : parseFloat(corner)
    const geometry = rimGeometry(Math.round(width), Math.round(height), radius || 0)
    const update = () => {
      scale.value = geometry.depth * 2.2
      map.value = rimTexture(geometry)
    }
    if (map.value) resize = setTimeout(update, 80)
    else update()
    host?.addEventListener('pointermove', follow, { passive: true })
  })
  observer.observe(el)
  host?.addEventListener('pointerleave', reset)
  motion.addEventListener('change', reset)
})
onBeforeUnmount(() => {
  reset()
  clearTimeout(resize)
  observer?.disconnect()
  host?.removeEventListener('pointermove', follow)
  host?.removeEventListener('pointerleave', reset)
  motion.removeEventListener('change', reset)
})
</script>

<template>
  <div
    ref="surface"
    class="lens"
    aria-hidden="true"
    :class="{ ready: map }"
    :style="{ '--lens-filter': `url(#${filterId})` }"
  >
    <span class="caustic" />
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
            :scale="scale"
            xChannelSelector="R"
            yChannelSelector="G"
          />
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
  overflow: hidden;
  border-radius: inherit;
  background: var(--liquid-glass-background);
  box-shadow: var(--liquid-glass-rim);
  backdrop-filter: blur(var(--liquid-glass-fallback-blur));
}
.lens.ready {
  backdrop-filter: blur(var(--liquid-glass-blur)) var(--lens-filter)
    saturate(var(--liquid-glass-saturation));
}
/* Cut out the middle so the bright contour never covers text. */
.lens::before,
.lens::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
}
.lens::before,
.caustic {
  padding: 1px;
  mask:
    linear-gradient(#fff 0 0) content-box,
    linear-gradient(#fff 0 0);
  mask-composite: exclude;
}
.lens::before {
  background: linear-gradient(
    135deg,
    #fffe,
    #fff2 21%,
    transparent 43%,
    #bce4ff52 66%,
    #ffffffe0 94%,
    #fff3
  );
}
.caustic {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  overflow: hidden;
  padding: 2px;
}
.lens::after {
  opacity: 0;
}
@media (prefers-reduced-motion: no-preference) {
  .caustic::before,
  .lens::after {
    content: '';
    position: absolute;
    inset: auto;
    top: 0;
    left: 0;
    width: 300px;
    height: 160px;
    border-radius: 50%;
    background:
      radial-gradient(ellipse at 45% 42%, #ffffff30, transparent 36%),
      radial-gradient(ellipse, var(--liquid-glass-glint), transparent 70%);
    transform: translate(calc(var(--spot-x, 0px) - 50%), calc(var(--spot-y, 0px) - 50%));
    transition:
      opacity 240ms ease,
      transform 110ms ease-out;
  }
  .caustic::before {
    opacity: 0;
    background: radial-gradient(ellipse, white 20%, #abefffaa 44%, #9d9eff55 58%, transparent 71%);
  }
  .lens.lit .caustic::before,
  .lens.lit::after {
    opacity: 1;
  }
}
</style>
