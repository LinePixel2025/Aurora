<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { rimGeometry, rimTexture } from '../liquid-rim'
import { observeLensContrast } from '../lens-contrast'

const filterId = `liquid-lens-${useId()}`
const surface = ref<HTMLElement>()
const light = ref<HTMLElement>()
const map = ref('')
const scale = ref(0)
const motion = matchMedia('(prefers-reduced-motion: no-preference)')
let frame = 0
let resize: ReturnType<typeof setTimeout> | undefined
let observer: ResizeObserver | undefined
let stopContrast: (() => void) | undefined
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
  illuminate(event.clientX, event.clientY)
}

function illuminate(clientX: number, clientY: number) {
  if (!motion.matches || !map.value) return
  x = clientX
  y = clientY
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    const el = light.value
    if (!el || !map.value) return
    const rect = el.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const px = Math.max(0, Math.min(x - rect.left, rect.width))
    const py = Math.max(0, Math.min(y - rect.top, rect.height))
    el.style.setProperty('--spot-x', Math.round(px) + 'px')
    el.style.setProperty('--spot-y', Math.round(py) + 'px')
    el.style.setProperty('--u', (px / rect.width).toFixed(3))
    el.style.setProperty('--v', (py / rect.height).toFixed(3))
    surface.value?.classList.add('lit')
  })
}

defineExpose({ illuminate, reset })

onMounted(() => {
  const el = surface.value
  if (!el) return
  host = el.parentElement
  observer = new ResizeObserver(([entry]) => {
    clearTimeout(resize)
    if (!entry || entry.contentRect.width < 1 || entry.contentRect.height < 1) {
      reset()
      map.value = ''
      stopContrast?.()
      stopContrast = undefined
      host?.removeEventListener('pointermove', follow)
      return
    }
    const { width, height } = entry.contentRect
    if (host && !host.classList.contains('widget-card')) stopContrast ??= observeLensContrast(host)
    const style = getComputedStyle(el)
    const corner = style.borderTopLeftRadius
    const radius = corner.endsWith('%')
      ? (Math.min(width, height) * parseFloat(corner)) / 100
      : parseFloat(corner)
    const geometry = rimGeometry(Math.round(width), Math.round(height), radius || 0)
    const update = () => {
      scale.value = geometry.scale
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
  stopContrast?.()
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
    <span class="tint" />
    <span ref="light" class="light">
      <span class="caustic">
        <span class="horizontal" />
        <span class="vertical" />
      </span>
    </span>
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
.tint,
.light,
.caustic {
  position: absolute;
  inset: 0;
  border-radius: inherit;
}
/* One rounded falloff preserves the curved ray field through the corners. */
.tint {
  --fill: rgb(from var(--bg-overlay) r g b / 1);
  inset: min(16px, 24%);
  box-shadow: 0 0 9px 11px var(--fill);
  opacity: var(--liquid-glass-tint);
}
/* Overlap the shadow's antialiased cutout at fractional display scaling. */
.tint::before {
  content: '';
  position: absolute;
  inset: -1px;
  border-radius: inherit;
  background: var(--fill);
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
  content: '';
  background: linear-gradient(
    135deg,
    #fff,
    #fffb 7%,
    #fff2 23%,
    transparent 43%,
    #bce4ff52 66%,
    #ffffffe0 94%,
    #fff3
  );
}
.caustic {
  overflow: hidden;
  padding: 3px;
}
.light {
  opacity: 0;
}
@media (prefers-reduced-motion: no-preference) {
  .light {
    transition: opacity 280ms ease;
  }
  .lens.lit .light {
    opacity: 1;
    transition-duration: 120ms;
  }
  .horizontal::before,
  .horizontal::after,
  .vertical::before,
  .vertical::after,
  .light::after {
    content: '';
    position: absolute;
    background: radial-gradient(ellipse, white 14%, #cef6fff2 29%, #7bbcff80 48%, transparent 71%);
    transition:
      transform 110ms ease-out,
      opacity 150ms ease;
  }
  .horizontal::before,
  .horizontal::after {
    left: 0;
    width: clamp(100px, 58%, 340px);
    height: 10px;
    transform: translateX(calc(var(--spot-x, 50%) - 50%));
  }
  .horizontal::before {
    top: -5px;
    opacity: calc(1 - var(--v, 0.5) * 0.84);
  }
  .horizontal::after {
    bottom: -5px;
    opacity: calc(0.16 + var(--v, 0.5) * 0.84);
  }
  .vertical::before,
  .vertical::after {
    top: 0;
    width: 10px;
    height: clamp(80px, 58%, 260px);
    transform: translateY(calc(var(--spot-y, 50%) - 50%));
  }
  .vertical::before {
    left: -5px;
    opacity: calc(1 - var(--u, 0.5) * 0.84);
  }
  .vertical::after {
    right: -5px;
    opacity: calc(0.16 + var(--u, 0.5) * 0.84);
  }
  .light::after {
    top: 0;
    left: 0;
    width: 300px;
    height: 160px;
    border-radius: 50%;
    background:
      radial-gradient(ellipse at 45% 42%, #ffffff20, transparent 36%),
      radial-gradient(ellipse, var(--liquid-glass-glint), transparent 70%);
    transform: translate(calc(var(--spot-x, 0px) - 50%), calc(var(--spot-y, 0px) - 50%));
  }
}
</style>
