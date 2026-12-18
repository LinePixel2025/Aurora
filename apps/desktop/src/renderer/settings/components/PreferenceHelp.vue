<script setup lang="ts">
import { onBeforeUnmount, ref, useId } from 'vue'

defineProps<{ text: string; label: string }>()
const id = useId()
const anchor = ref<HTMLElement>()
const bubble = ref<HTMLElement>()
const shown = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined

function close() {
  clearTimeout(timer)
  shown.value = false
  if (bubble.value?.matches(':popover-open')) bubble.value.hidePopover()
  window.removeEventListener('scroll', close, true)
  window.removeEventListener('resize', close)
  window.removeEventListener('keydown', escape, true)
}

function escape(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopImmediatePropagation()
  close()
}

function show() {
  clearTimeout(timer)
  const target = anchor.value
  const tip = bubble.value
  if (!target || !tip) return
  if (!shown.value) {
    tip.showPopover()
    shown.value = true
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', escape, true)
  }
  const rect = target.getBoundingClientRect()
  const offset = 8
  const control = target.closest('.pref-row')?.querySelector('.pref-value')
  const right = rect.right + offset
  const sideTop = rect.top + (rect.height - tip.offsetHeight) / 2
  if (
    control &&
    right + tip.offsetWidth + offset <= control.getBoundingClientRect().left &&
    sideTop >= offset &&
    sideTop + tip.offsetHeight <= window.innerHeight - offset
  ) {
    tip.style.left = right + 'px'
    tip.style.top = sideTop + 'px'
    return
  }
  const left = rect.left + (rect.width - tip.offsetWidth) / 2
  const below = rect.bottom + offset
  const top =
    below + tip.offsetHeight <= window.innerHeight - offset
      ? below
      : rect.top - tip.offsetHeight - offset
  tip.style.left =
    Math.max(offset, Math.min(left, window.innerWidth - tip.offsetWidth - offset)) + 'px'
  tip.style.top = Math.max(offset, top) + 'px'
}

function leave() {
  clearTimeout(timer)
  timer = setTimeout(close, 120)
}

onBeforeUnmount(close)
</script>

<template>
  <span
    ref="anchor"
    role="button"
    class="pref-help"
    tabindex="0"
    :aria-label="label + '说明'"
    :aria-describedby="id"
    :aria-expanded="shown"
    @mouseenter="show"
    @mouseleave="leave"
    @focus="show"
    @blur="close"
    @click.stop.prevent="show"
    @keydown.space.stop.prevent="show"
    @keydown.enter.stop.prevent="show"
    >?</span
  >
  <span
    :id="id"
    ref="bubble"
    popover="manual"
    role="tooltip"
    class="pref-tooltip"
    @mouseenter="show"
    @mouseleave="leave"
    @click.stop.prevent
    >{{ text }}</span
  >
</template>

<style scoped>
.pref-help {
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  flex: none;
  margin-inline-start: 6px;
  vertical-align: middle;
  border-radius: 50%;
  border: 1px solid color-mix(in srgb, var(--text-secondary) 52%, transparent);
  color: var(--text-secondary);
  font: 600 11px/1 system-ui;
  cursor: help;
  user-select: none;
}
.pref-help:is(:focus-visible, :hover, [aria-expanded='true']) {
  color: var(--aurora-blue);
  background: var(--pref-tint);
  border-color: currentColor;
}
.pref-tooltip {
  position: fixed;
  inset: auto;
  margin: 0;
  width: max-content;
  max-width: min(270px, calc(100vw - 16px));
  padding: 9px 12px;
  font: 400 13px/1.55 var(--font-sans, system-ui);
  letter-spacing: normal;
  text-align: left;
  white-space: normal;
  overflow-wrap: anywhere;
  color: var(--text-primary);
  border: 1px solid var(--border-subtle);
  border-radius: 11px;
  background: var(--bg-raised);
  box-shadow:
    0 5px 22px #0002,
    0 1px 4px #0001;
  cursor: default;
}
</style>
