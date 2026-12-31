<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Play, Sparkles, X } from '@aurora/shared/browser/icons'
import QuietHintAurora from './QuietHintAurora.vue'
import { quietHintParticles } from './settings.js'

/**
 * 轻声建议的独立展示层（docs/07「智慧感知与手动记忆」）：
 * 右上角专属弥散极光 → 循环小光点从右上角不断浮现渐隐 → 毛玻璃卡片隐现 →
 * 悬停时「执行 / 关闭」柔和弹出。
 *
 * 原生窗口默认 setIgnoreMouseEvents(true, { forward: true })：
 * 只有指针坐标进入卡片矩形时才调用 setHintInteractive(true) 接管点击，离开立即恢复穿透。
 */
const PREVIEW_TEXT = '要为《电路课程.pptx》补一页总结或演讲备注吗？'
const params = new URLSearchParams(window.location.search)
const preview = params.get('preview') === '1'
const pinnedHover = params.get('hover') === '1'
/** 与离场动效同一档；主进程在 680ms 后隐藏原生窗，卡片先走完淡出。 */
const EXIT_ANIMATION_MS = 610

const text = ref<string | null>(preview || pinnedHover ? PREVIEW_TEXT : null)
const leaving = ref(false)
const hovered = ref(pinnedHover)
const auroraActive = ref(preview || pinnedHover)
const busy = ref(false)
const errorText = ref('')
const revealKey = ref(0)
const cardEl = ref<HTMLElement | null>(null)

const characters = computed(() => Array.from(text.value ?? ''))

function fract(value: number): number {
  return value - Math.floor(value)
}

/**
 * 循环小光点：纯白极小的光核（1.8–3.4px、无阴影 / 无亮边），
 * 从右上角附近错开起点不断浮现，沿一条微弯的短路径向左下方飘散并在途中渐隐。
 * 每颗的相位用互质阶梯错开（负延迟 = 已经在循环中），任意时刻只看到稀疏几颗，
 * 不会一次性挤成一团，也不会停留过久（每轮 3.8–5.8s，其中前 58% 移动渐隐、其余静默）。
 */
const driftParticles = Array.from({ length: 12 }, (_, i) => {
  const u1 = fract(i * 0.6180339887 + 0.17)
  const u2 = fract(i * 0.7548776662 + 0.31)
  const u3 = fract(i * 0.569840291 + 0.53)
  const u4 = fract(i * 0.682327804 + 0.07)
  const u5 = fract(i * 0.717 + 0.23)
  const u6 = fract(i * 0.487 + 0.61)
  const x0 = 386 + u1 * 38
  const y0 = 3 + u2 * 14
  const dx = -(48 + u3 * 118)
  const dy = 8 + u4 * 56
  const rise = (0.36 + u5 * 0.14) * dx
  const fall = (0.34 + u6 * 0.18) * dy
  const size = 1.8 + u5 * 1.6
  const duration = 3.8 + u6 * 2.0
  const delay = -(fract(i * 0.414 + 0.09) * duration)
  return {
    '--x0': `${x0.toFixed(1)}px`,
    '--y0': `${y0.toFixed(1)}px`,
    '--xs': `${(x0 + rise * 0.42).toFixed(1)}px`,
    '--ys': `${(y0 + fall * 0.3).toFixed(1)}px`,
    '--xm': `${(x0 + rise).toFixed(1)}px`,
    '--ym': `${(y0 + fall).toFixed(1)}px`,
    '--x1': `${(x0 + dx).toFixed(1)}px`,
    '--y1': `${(y0 + dy).toFixed(1)}px`,
    '--size': `${size.toFixed(1)}px`,
    animationDuration: `${duration.toFixed(2)}s`,
    animationDelay: `${delay.toFixed(2)}s`,
  }
})

let interactiveState = false
let offHint: (() => void) | undefined
let exitTimer: ReturnType<typeof setTimeout> | undefined
let hoverTimer: ReturnType<typeof setTimeout> | undefined
let auroraFrame = 0

function applyInteractive(next: boolean): void {
  if (interactiveState === next) return
  interactiveState = next
  void window.aurora.awareness.setHintInteractive(next).catch(() => {})
}

function presentText(next: string): void {
  clearTimeout(exitTimer)
  text.value = next
  leaving.value = false
  hovered.value = false
  errorText.value = ''
  revealKey.value += 1
  applyInteractive(false)
  // 先撤下 active 再在下一帧点亮，让极光铺开过渡与粒子相位每次都会重播。
  auroraActive.value = false
  cancelAnimationFrame(auroraFrame)
  auroraFrame = requestAnimationFrame(() => {
    if (text.value !== null && !leaving.value) auroraActive.value = true
  })
}

function onPointerMove(event: PointerEvent): void {
  // preview=1 只供截图核对：忽略系统真实鼠标事件，避免物理光标污染静置态或抢走合成悬停
  if (pinnedHover || (preview && event.isTrusted)) return
  if (!text.value || leaving.value || !cardEl.value) {
    hovered.value = false
    applyInteractive(false)
    return
  }
  const box = cardEl.value.getBoundingClientRect()
  const inside =
    event.clientX >= box.left &&
    event.clientX <= box.right &&
    event.clientY >= box.top &&
    event.clientY <= box.bottom
  hovered.value = inside
  applyInteractive(inside)
}

function onPointerLeaveWindow(): void {
  if (preview || pinnedHover) return
  hovered.value = false
  applyInteractive(false)
}

function startLeave(): void {
  clearTimeout(exitTimer)
  clearTimeout(hoverTimer)
  cancelAnimationFrame(auroraFrame)
  hovered.value = false
  auroraActive.value = false
  leaving.value = true
  applyInteractive(false)
  exitTimer = setTimeout(() => {
    text.value = null
    leaving.value = false
  }, EXIT_ANIMATION_MS)
}

async function closeHint(): Promise<void> {
  const result = await window.aurora.awareness.dismissHint()
  if (!result.ok) startLeave()
}

async function executeHint(): Promise<void> {
  const current = text.value
  if (!current || busy.value || leaving.value) return
  busy.value = true
  errorText.value = ''
  try {
    const result = await window.aurora.awareness.prepareDraft(current)
    if (result.ok) {
      await closeHint()
    } else {
      errorText.value = result.message
    }
  } finally {
    busy.value = false
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && text.value) void closeHint()
}

onMounted(() => {
  offHint = window.aurora.awareness.onHint((next) => {
    if (typeof next === 'string' && next.trim() !== '') {
      presentText(next)
      return
    }
    startLeave()
  })
  window.addEventListener('pointermove', onPointerMove, { passive: true })
  window.addEventListener('pointerleave', onPointerLeaveWindow)
  window.addEventListener('keydown', onKeydown)
  if (pinnedHover) {
    // 等截图侧 showInactive() 生效后再切原生可交互；固定悬停避免系统真实光标补发事件把 hover 冲掉。
    hoverTimer = setTimeout(() => {
      hovered.value = true
      applyInteractive(true)
    }, 80)
  }
})

onUnmounted(() => {
  offHint?.()
  clearTimeout(exitTimer)
  clearTimeout(hoverTimer)
  cancelAnimationFrame(auroraFrame)
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerleave', onPointerLeaveWindow)
  window.removeEventListener('keydown', onKeydown)
  applyInteractive(false)
})
</script>

<template>
  <div
    class="qh-root"
    :class="{
      'is-hovered': hovered,
      'is-leaving': leaving,
      'is-preview': preview,
    }"
    data-field="quiet-hint.root"
  >
    <QuietHintAurora :active="auroraActive" :leaving="leaving" />

    <div
      v-if="quietHintParticles"
      :key="'particles-' + revealKey"
      class="qh-particle-field"
      :class="{ 'is-leaving': leaving }"
      data-field="quiet-hint.particles"
      aria-hidden="true"
    >
      <i
        v-for="(particle, index) in driftParticles"
        :key="'drift-' + index"
        class="qh-particle"
        :style="particle"
      />
    </div>

    <section
      v-if="text"
      :key="revealKey"
      ref="cardEl"
      class="quiet-hint-card"
      data-field="quiet-hint.card"
      aria-live="polite"
    >
      <div class="qh-surface" data-field="quiet-hint.surface" aria-hidden="true" />

      <div class="qh-content">
        <div class="qh-head">
          <Sparkles :size="13" :stroke-width="1.9" aria-hidden="true" />
          <span>轻声建议</span>
          <i class="qh-head-pulse" aria-hidden="true" />
        </div>
        <p class="qh-text" data-field="quiet-hint.text">
          <span
            v-for="(char, index) in characters"
            :key="index"
            class="qh-char"
            :style="{ '--i': index }"
            >{{ char }}</span
          >
        </p>
        <p v-if="errorText" class="qh-error" role="alert">{{ errorText }}</p>

        <div class="qh-actions" data-field="quiet-hint.actions">
          <button
            type="button"
            class="qh-btn qh-btn--execute"
            data-field="quiet-hint.execute"
            title="带入主对话确认后执行"
            :disabled="busy"
            @click="executeHint"
          >
            <Play :size="12" :stroke-width="2.2" fill="currentColor" aria-hidden="true" />
            <span>{{ busy ? '正在打开…' : '执行' }}</span>
          </button>
          <button
            type="button"
            class="qh-btn qh-btn--close"
            data-field="quiet-hint.close"
            title="关闭建议"
            @click="closeHint"
          >
            <X :size="12" :stroke-width="2.2" aria-hidden="true" />
            <span>关闭</span>
          </button>
        </div>
      </div>
    </section>
  </div>
</template>

<style>
html,
body,
#app {
  margin: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent !important;
}

.qh-root {
  --qh-rose: #ff6b9d;
  --qh-violet: #bc82f3;
  --qh-cyan: #56d8ff;
  position: fixed;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  user-select: none;
  font-family: var(--font-ui);
  color: var(--text-primary);
}

/* ── 白色小光点：极小、无亮边，从右上角不断浮现又渐隐（循环，不挤成一坨） ── */
.qh-particle-field {
  position: absolute;
  inset: 0;
  z-index: 4;
  pointer-events: none;
  transition: opacity 520ms var(--ease-smooth);
}

.qh-particle-field.is-leaving {
  opacity: 0;
}

.qh-particle {
  position: absolute;
  left: 0;
  top: 0;
  width: var(--size);
  height: var(--size);
  border-radius: 50%;
  opacity: 0;
  box-shadow: none;
  will-change: transform, opacity;
  background: radial-gradient(
    circle,
    rgb(255 255 255 / 92%) 0%,
    rgb(255 255 255 / 50%) 36%,
    rgb(255 255 255 / 0%) 78%
  );
  animation-name: qh-particle-drift;
  animation-timing-function: cubic-bezier(0.24, 0.58, 0.38, 1);
  animation-iteration-count: infinite;
  animation-fill-mode: none;
}

@keyframes qh-particle-drift {
  0% {
    opacity: 0;
    transform: translate3d(var(--x0), var(--y0), 0) scale(0.5);
  }
  12% {
    opacity: 0.9;
    transform: translate3d(var(--xs), var(--ys), 0) scale(1);
  }
  32% {
    opacity: 0.52;
    transform: translate3d(var(--xm), var(--ym), 0) scale(0.94);
  }
  58% {
    opacity: 0;
    transform: translate3d(var(--x1), var(--y1), 0) scale(0.74);
  }
  100% {
    opacity: 0;
    transform: translate3d(var(--x1), var(--y1), 0) scale(0.7);
  }
}

/* ── 毛玻璃卡片：主题令牌 + 够实的玻璃底，若隐若现但文字清晰 ─────── */
.quiet-hint-card {
  position: absolute;
  top: 30px;
  right: 20px;
  z-index: 3;
  box-sizing: border-box;
  width: 384px;
  max-width: calc(100vw - 28px);
  border-radius: 20px;
  border: 1px solid color-mix(in srgb, var(--glass-border) 78%, transparent);
  background: transparent;
  box-shadow:
    var(--shadow-2),
    0 0 30px -12px color-mix(in srgb, var(--aurora-blue) 28%, transparent);
  color: var(--text-primary);
  overflow: hidden;
  transform-origin: 86% 0%;
  transition:
    border-color 240ms var(--ease-standard),
    box-shadow 320ms var(--ease-standard);
  animation: qh-emerge 760ms cubic-bezier(0.22, 1.12, 0.36, 1) 80ms backwards;
}

.quiet-hint-card::after {
  content: '';
  position: absolute;
  left: 20px;
  right: 20px;
  top: -1px;
  z-index: 2;
  height: 1px;
  pointer-events: none;
  background: linear-gradient(
    90deg,
    transparent,
    color-mix(in srgb, var(--qh-rose) 34%, transparent) 22%,
    color-mix(in srgb, var(--aurora-blue) 44%, transparent) 50%,
    color-mix(in srgb, var(--qh-cyan) 36%, transparent) 78%,
    transparent
  );
  opacity: 0.62;
}

.qh-surface {
  position: absolute;
  inset: 0;
  z-index: 0;
  border-radius: inherit;
  pointer-events: none;
  background-color: color-mix(in srgb, var(--glass-fallback) 78%, transparent);
  background-image:
    radial-gradient(
      130% 120% at 86% -10%,
      color-mix(in srgb, var(--aurora-blue) 12%, transparent),
      transparent 56%
    ),
    linear-gradient(180deg, color-mix(in srgb, var(--bg-overlay) 16%, transparent), transparent 48%);
  backdrop-filter: blur(36px) saturate(185%);
  -webkit-backdrop-filter: blur(36px) saturate(185%);
  box-shadow:
    inset 0 1px 0 var(--glass-highlight),
    inset 0 -1px 0 color-mix(in srgb, var(--text-primary) 5%, transparent);
}

/* 关闭毛玻璃 / 系统要求不透明时回到实色面板，仍保持卡片材质层次 */
:root[data-glass='off'] .qh-surface,
:root[data-glass='off'] .quiet-hint-card .qh-surface {
  background-color: var(--bg-raised);
  background-image: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

@media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
  .qh-surface {
    background-color: var(--bg-raised);
    background-image: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
}

.qh-content {
  position: relative;
  z-index: 1;
  padding: 15px 18px 16px;
}

.qh-root.is-hovered .quiet-hint-card {
  border-color: color-mix(in srgb, var(--aurora-blue) 32%, var(--glass-border));
  box-shadow:
    var(--shadow-3),
    0 0 32px -12px color-mix(in srgb, var(--aurora-blue) 34%, transparent);
}

@keyframes qh-emerge {
  0% {
    opacity: 0;
    filter: blur(10px);
    transform: translate3d(22px, -14px, 0) scale(0.94);
  }
  58% {
    opacity: 0.94;
    filter: blur(1px);
    transform: translate3d(-2px, 1px, 0) scale(1.008);
  }
  100% {
    opacity: 1;
    filter: blur(0);
    transform: none;
  }
}

.qh-head {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: color-mix(in srgb, var(--aurora-blue) 34%, var(--text-primary));
  animation: qh-soft-in 520ms var(--ease-standard) 220ms both;
}

.qh-head svg {
  color: var(--aurora-blue);
}

.qh-head-pulse {
  width: 5px;
  height: 5px;
  margin-left: auto;
  border-radius: 50%;
  background: color-mix(in srgb, var(--aurora-blue) 82%, #ffffff);
  animation: qh-node-breathe 3.6s ease-in-out infinite;
}

.qh-text {
  margin: 8px 0 0;
  font-size: 14px;
  line-height: 1.68;
  letter-spacing: 0.012em;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.qh-char {
  display: inline-block;
  white-space: pre;
  animation: qh-char-in 480ms var(--ease-spring) both;
  animation-delay: calc(170ms + var(--i) * 11ms);
}

@keyframes qh-char-in {
  from {
    opacity: 0;
    filter: blur(4px);
    transform: translate3d(0, 4px, 0);
  }
  to {
    opacity: 1;
    filter: blur(0);
    transform: translate3d(0, 0, 0);
  }
}

@keyframes qh-soft-in {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes qh-node-breathe {
  0%,
  100% {
    opacity: 0.5;
    transform: scale(0.9);
  }
  50% {
    opacity: 0.95;
    transform: scale(1.18);
  }
}

.qh-error {
  margin: 8px 0 0;
  font-size: 11px;
  line-height: 1.45;
  color: var(--status-error);
}

/* ── 悬停操作：错峰柔和弹出 ─────────────── */
.qh-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  max-height: 0;
  margin-top: 0;
  opacity: 0;
  overflow: hidden;
  transform: translateY(-4px);
  pointer-events: none;
  transition:
    max-height 300ms var(--ease-smooth),
    opacity 200ms var(--ease-standard),
    transform 300ms var(--ease-spring),
    margin-top 300ms var(--ease-smooth);
}

.is-hovered .qh-actions {
  max-height: 46px;
  margin-top: 12px;
  opacity: 1;
  transform: translateY(0);
  pointer-events: auto;
}

.qh-btn {
  position: relative;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid transparent;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.03em;
  cursor: pointer;
  opacity: 0;
  filter: blur(2px);
  transform: translate3d(0, 8px, 0) scale(0.88);
  transition:
    opacity 200ms var(--ease-standard),
    transform 380ms cubic-bezier(0.22, 1.18, 0.36, 1),
    filter 220ms var(--ease-standard),
    box-shadow 200ms var(--ease-standard),
    background-color 200ms var(--ease-standard);
}

.is-hovered .qh-btn {
  opacity: 1;
  filter: blur(0);
  transform: translate3d(0, 0, 0) scale(1);
}

.is-hovered .qh-btn--execute {
  transition-delay: 20ms, 20ms, 20ms, 0s, 0s;
}

.is-hovered .qh-btn--close {
  transition-delay: 70ms, 70ms, 70ms, 0s, 0s;
}

.qh-btn:active {
  transform: scale(0.96) !important;
}

.qh-btn:focus-visible {
  outline: 2px solid var(--accent-ring);
  outline-offset: 2px;
}

.qh-btn:disabled {
  opacity: 0.65;
  cursor: wait;
}

.qh-btn--execute {
  color: var(--on-accent);
  background: var(--aurora-blue);
  box-shadow:
    0 5px 16px -6px color-mix(in srgb, var(--aurora-blue) 56%, transparent),
    inset 0 1px 0 rgba(255, 255, 255, 0.3);
}

.qh-btn--execute::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: linear-gradient(
    110deg,
    transparent 22%,
    rgba(255, 255, 255, 0.4) 48%,
    transparent 74%
  );
  transform: translateX(-130%);
}

.is-hovered .qh-btn--execute::before {
  animation: qh-btn-sheen 1100ms var(--ease-smooth) 260ms both;
}

.qh-btn--execute:hover:not(:disabled) {
  transform: translateY(-1px) scale(1.025) !important;
  box-shadow:
    0 8px 22px -7px color-mix(in srgb, var(--aurora-blue) 68%, transparent),
    inset 0 1px 0 rgba(255, 255, 255, 0.38);
}

.qh-btn--close {
  color: var(--text-primary);
  background: var(--glass-surface-strong);
  border-color: color-mix(in srgb, var(--text-secondary) 24%, transparent);
}

.is-hovered .qh-btn--close:hover {
  color: var(--text-primary);
  background: var(--fill-3);
  transform: translateY(-1px) scale(1.025);
}

@keyframes qh-btn-sheen {
  from {
    transform: translateX(-130%);
  }
  to {
    transform: translateX(130%);
  }
}

/* ── 离场：随极光与粒子一起柔和消散（不硬切） ───────────────── */
.is-leaving .quiet-hint-card {
  animation: qh-card-leave 560ms var(--ease-smooth) both;
  pointer-events: none;
}

@keyframes qh-card-leave {
  from {
    opacity: 1;
    filter: blur(0);
    transform: none;
  }
  to {
    opacity: 0;
    filter: blur(6px);
    transform: translate3d(14px, -8px, 0) scale(0.975);
  }
}

@media (prefers-reduced-motion: reduce) {
  .quiet-hint-card,
  .qh-head,
  .qh-char,
  .qh-head-pulse,
  .qh-btn--execute::before {
    animation: none !important;
  }

  .quiet-hint-card,
  .qh-head,
  .qh-char {
    opacity: 1 !important;
    filter: none !important;
    transform: none !important;
  }

  .qh-actions,
  .qh-btn {
    transition: none !important;
  }

  .is-hovered .qh-actions {
    opacity: 1 !important;
    transform: none !important;
  }

  .is-hovered .qh-btn {
    opacity: 1 !important;
    filter: none !important;
    transform: none !important;
  }

  .qh-particle-field {
    display: none !important;
  }
}
</style>
