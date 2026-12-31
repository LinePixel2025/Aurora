<script setup lang="ts">
/**
 * 光谱极光带（流光提醒专用；docs/07 §2.2.3。轻声提醒另用右上角专属 `quiet-hint/QuietHintAurora.vue`）。
 *
 * 只在屏幕**顶端**画一条 Apple Intelligence 风格的光谱流光带（品红 → 紫罗兰 → 强调色 →
 * 青 → 琥珀），每层经 `color-mix(..., transparent)` 压到 ≤36% 不透明度 + 大半径高斯模糊，
 * 呈「液态弥散光」而不是硬边彩带。窗口覆盖整块显示器、中部全透明且鼠标穿透，
 * 所以覆盖全屏不等于挡住全屏。
 *
 * **与自感知流光（`awareness-glow`）刻意不复用类名 / 关键帧名**：两者独立驱动，
 * 共用名字会让截图探针互相误命中（`capture.ts` 按 `animationName` 断言）。
 */
import { computed } from 'vue'

const props = defineProps<{
  active: boolean
  /** 进度语义（2026-12）：`progress` = 顶部流光按进度点亮；缺省按普通提醒处理 */
  mode?: 'notification' | 'progress'
  /** 进度百分比 0–100；缺省 = 不确定进度（整条流光继续流转，不裁切） */
  progress?: number
}>()

const isDeterminate = computed(() => props.mode === 'progress' && props.progress !== undefined)
const isComplete = computed(() => isDeterminate.value && (props.progress ?? 0) >= 100)

/** 填充裁切与前沿光斑共用同一个自定义属性：两者永远指向同一位置 */
const progressStyle = computed(() => {
  if (!isDeterminate.value) return undefined
  const value = Math.min(100, Math.max(0, props.progress ?? 0))
  return { '--banner-glow-progress': `${value}%` }
})
</script>

<template>
  <div
    class="banner-glow"
    :class="{
      'is-active': active,
      'is-determinate': isDeterminate,
      'is-complete': isComplete,
    }"
    data-field="banner.glow"
    aria-hidden="true"
  >
    <span class="banner-glow-edge" data-field="banner.glow.band">
      <span class="banner-glow-bloom" />
      <span class="banner-glow-halo" />
      <span class="banner-glow-line" />
      <span class="banner-glow-shimmer" />
      <span class="banner-glow-sweep" />
      <span v-if="isDeterminate" class="banner-glow-fill" :style="progressStyle" />
      <span v-if="isDeterminate" class="banner-glow-front" :style="progressStyle" />
    </span>
  </div>
</template>

<style scoped>
.banner-glow {
  --banner-rose: #ff6b9d;
  --banner-violet: #bc82f3;
  --banner-cyan: #56d8ff;
  --banner-amber: #ffb347;
  --banner-accent: var(--aurora-blue, #0a84ff);
  --banner-soft: color-mix(in srgb, var(--banner-accent) 42%, #ffffff);
  position: fixed;
  inset: 0;
  overflow: visible;
  pointer-events: none;
  opacity: 0;
  /* 入场：光带从中间向两侧铺开、同时淡入（320ms 与 App.vue 的 LEAVE_MS 同一档） */
  transform: translate3d(0, -6px, 0) scaleX(0.94) scaleY(0.9);
  transform-origin: 50% 0;
  transition:
    opacity 320ms var(--ease-standard),
    transform 560ms var(--ease-spring);
  will-change: opacity, transform;
}

.banner-glow.is-active {
  opacity: 1;
  transform: none;
}

.banner-glow-edge {
  --banner-band: 64px;
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: var(--banner-band);
  pointer-events: none;
}

.banner-glow-edge > span {
  position: absolute;
  top: 0;
  left: -6%;
  width: 112%;
  pointer-events: none;
}

/* ─── Bloom：宽幅弥散光谱底色（大半径模糊 = 液态感） ─── */
.banner-glow-bloom {
  height: 54px;
  background:
    radial-gradient(
      ellipse 32% 90% at 10% 0%,
      color-mix(in srgb, var(--banner-rose) 26%, transparent),
      transparent 72%
    ),
    radial-gradient(
      ellipse 38% 100% at 32% 0%,
      color-mix(in srgb, var(--banner-violet) 30%, transparent),
      transparent 74%
    ),
    radial-gradient(
      ellipse 44% 104% at 52% 0%,
      color-mix(in srgb, var(--banner-accent) 32%, transparent),
      transparent 74%
    ),
    radial-gradient(
      ellipse 36% 96% at 72% 0%,
      color-mix(in srgb, var(--banner-cyan) 28%, transparent),
      transparent 72%
    ),
    radial-gradient(
      ellipse 28% 88% at 90% 0%,
      color-mix(in srgb, var(--banner-amber) 22%, transparent),
      transparent 70%
    );
  filter: blur(26px);
  opacity: 0.62;
  animation: banner-glow-breathe 9s ease-in-out -1.8s infinite;
}

/* ─── Halo：主光谱流带（色相沿顶边流转） ─── */
.banner-glow-halo {
  height: 46px;
  background:
    linear-gradient(
      100deg,
      color-mix(in srgb, var(--banner-rose) 28%, transparent) 0%,
      color-mix(in srgb, var(--banner-violet) 34%, transparent) 14%,
      color-mix(in srgb, var(--banner-accent) 36%, transparent) 30%,
      color-mix(in srgb, var(--banner-cyan) 34%, transparent) 46%,
      color-mix(in srgb, var(--banner-soft) 36%, transparent) 58%,
      color-mix(in srgb, var(--banner-accent) 30%, transparent) 70%,
      color-mix(in srgb, var(--banner-amber) 26%, transparent) 86%,
      color-mix(in srgb, var(--banner-rose) 22%, transparent) 100%
    ),
    repeating-linear-gradient(
      94deg,
      transparent 0 15%,
      rgb(255 255 255 / 5%) 16% 20%,
      transparent 22% 38%
    );
  background-size: 200% 100%;
  background-repeat: repeat-x;
  filter: blur(6px);
  opacity: 0.88;
  -webkit-mask-image: linear-gradient(180deg, #000 0%, #000 60%, transparent 100%);
  mask-image: linear-gradient(180deg, #000 0%, #000 60%, transparent 100%);
  animation: banner-glow-spectrum 16s linear infinite;
}

/* ─── Line：贴着屏幕第 0 像素的高光带（保证顶边没有空隙） ─── */
.banner-glow-line {
  height: 3px;
  background: linear-gradient(
    100deg,
    color-mix(in srgb, var(--banner-rose) 46%, transparent) 0%,
    color-mix(in srgb, var(--banner-violet) 52%, transparent) 20%,
    color-mix(in srgb, var(--banner-soft) 60%, transparent) 38%,
    color-mix(in srgb, var(--banner-cyan) 50%, transparent) 58%,
    color-mix(in srgb, var(--banner-accent) 52%, transparent) 76%,
    color-mix(in srgb, var(--banner-amber) 40%, transparent) 100%
  );
  background-size: 220% 100%;
  filter: blur(1.5px);
  opacity: 0.9;
  animation: banner-glow-spectrum 9.6s linear infinite reverse;
}

/* ─── Shimmer（2026-12）：第二条错速流光层，增加纵深 ─── */
.banner-glow-shimmer {
  height: 30px;
  background: linear-gradient(
    90deg,
    transparent 0%,
    color-mix(in srgb, var(--banner-soft) 18%, transparent) 18%,
    transparent 34%,
    color-mix(in srgb, var(--banner-cyan) 16%, transparent) 58%,
    transparent 76%,
    color-mix(in srgb, var(--banner-violet) 14%, transparent) 92%,
    transparent 100%
  );
  background-size: 140% 100%;
  filter: blur(10px);
  opacity: 0.5;
  animation: banner-glow-drift 12s ease-in-out infinite alternate;
}

/* ─── Sweep（2026-12）：激活时一次性「极光扫开」 ─── */
.banner-glow-sweep {
  height: 10px;
  background: linear-gradient(
    90deg,
    transparent 0%,
    color-mix(in srgb, var(--banner-soft) 30%, transparent) 50%,
    transparent 100%
  );
  transform-origin: 50% 0;
  filter: blur(3px);
  opacity: 0;
}

.banner-glow.is-active .banner-glow-sweep {
  animation: banner-glow-sweep 900ms var(--ease-standard) both;
}

@keyframes banner-glow-breathe {
  0%,
  100% {
    opacity: 0.5;
    transform: translate3d(-1.5%, 0, 0) scaleX(1.02) scaleY(0.96);
  }
  50% {
    opacity: 0.78;
    transform: translate3d(1.5%, 1px, 0) scaleX(0.99) scaleY(1.05);
  }
}

@keyframes banner-glow-spectrum {
  from {
    background-position: 0% 0;
  }
  to {
    background-position: 200% 0;
  }
}

@keyframes banner-glow-drift {
  0% {
    background-position: 0% 0;
    transform: translate3d(-4%, 0, 0);
  }
  100% {
    background-position: 100% 0;
    transform: translate3d(4%, 0, 0);
  }
}

@keyframes banner-glow-sweep {
  0% {
    opacity: 0.55;
    transform: translate3d(0, 0, 0) scaleX(0.2);
  }
  60% {
    opacity: 0.85;
    transform: translate3d(0, 0, 0) scaleX(1);
  }
  100% {
    opacity: 0;
    transform: translate3d(0, 0, 0) scaleX(1);
  }
}

/* ─── 进度语义（2026-12）：整条流光退成微光，按进度点亮前半段 ─── */
.banner-glow.is-determinate .banner-glow-bloom,
.banner-glow.is-determinate .banner-glow-halo,
.banner-glow.is-determinate .banner-glow-line,
.banner-glow.is-determinate .banner-glow-shimmer {
  opacity: 0.2;
  transition: opacity 420ms var(--ease-standard);
}

/* bloom 的呼吸动画会持续改写 opacity，把声明值盖掉 —— 未点亮段要静下来就不能让它再跑 */
.banner-glow.is-determinate .banner-glow-bloom {
  animation: none;
}

/* 已点亮的那一段：同一套光谱，被 clip-path 裁到进度位置 */
.banner-glow-edge > .banner-glow-fill {
  top: 0;
  left: 0;
  width: 100%;
  height: 46px;
  background: linear-gradient(
    100deg,
    color-mix(in srgb, var(--banner-rose) 30%, transparent) 0%,
    color-mix(in srgb, var(--banner-violet) 36%, transparent) 14%,
    color-mix(in srgb, var(--banner-accent) 40%, transparent) 30%,
    color-mix(in srgb, var(--banner-cyan) 36%, transparent) 46%,
    color-mix(in srgb, var(--banner-soft) 40%, transparent) 58%,
    color-mix(in srgb, var(--banner-accent) 34%, transparent) 70%,
    color-mix(in srgb, var(--banner-amber) 30%, transparent) 86%,
    color-mix(in srgb, var(--banner-rose) 26%, transparent) 100%
  );
  background-size: 200% 100%;
  filter: blur(6px);
  clip-path: inset(0 calc(100% - var(--banner-glow-progress, 100%)) 0 0);
  -webkit-mask-image: linear-gradient(180deg, #000 0%, #000 60%, transparent 100%);
  mask-image: linear-gradient(180deg, #000 0%, #000 60%, transparent 100%);
  transition: clip-path 420ms var(--ease-standard);
  animation: banner-glow-spectrum 16s linear infinite;
}

/* 已点亮段贴顶的高光带 */
.banner-glow-edge > .banner-glow-fill::after {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  background: linear-gradient(
    100deg,
    color-mix(in srgb, var(--banner-rose) 48%, transparent) 0%,
    color-mix(in srgb, var(--banner-violet) 54%, transparent) 20%,
    color-mix(in srgb, var(--banner-soft) 64%, transparent) 38%,
    color-mix(in srgb, var(--banner-cyan) 52%, transparent) 58%,
    color-mix(in srgb, var(--banner-accent) 54%, transparent) 76%,
    color-mix(in srgb, var(--banner-amber) 42%, transparent) 100%
  );
  filter: blur(1.5px);
}

/* 前沿光斑：位置与填充裁切共用同一个自定义属性，永远贴着进度前沿 */
.banner-glow-edge > .banner-glow-front {
  top: 0;
  left: var(--banner-glow-progress, 0%);
  width: clamp(140px, 18%, 320px);
  height: 56px;
  transform: translate3d(-50%, 0, 0);
  background: radial-gradient(
    ellipse 50% 92% at 50% 0%,
    color-mix(in srgb, var(--banner-soft) 66%, transparent),
    transparent 72%
  );
  transition: left 420ms var(--ease-standard);
  animation: banner-glow-front 1.8s ease-in-out infinite;
}

/* 到 100%：整条流光向中间收束（一次性），停在更窄更亮的一档 */
.banner-glow.is-complete .banner-glow-edge {
  transform-origin: 50% 0;
  animation: banner-glow-converge 900ms var(--ease-spring) both;
}

@keyframes banner-glow-front {
  0%,
  100% {
    opacity: 0.55;
    filter: blur(10px) brightness(0.95);
  }
  50% {
    opacity: 1;
    filter: blur(10px) brightness(1.25);
  }
}

@keyframes banner-glow-converge {
  0% {
    transform: scaleX(1);
    filter: brightness(1);
  }
  45% {
    transform: scaleX(0.56);
    filter: brightness(1.5);
  }
  100% {
    transform: scaleX(0.72);
    filter: brightness(1.15);
  }
}

@media (prefers-reduced-motion: reduce) {
  .banner-glow {
    transition: none;
    transform: none;
  }

  .banner-glow-bloom,
  .banner-glow-halo,
  .banner-glow-line,
  .banner-glow-shimmer,
  .banner-glow-sweep,
  /* 确定进度下的微光过渡写在更高特异性的选择器上，这里要按同样的选择器盖掉 */
  .banner-glow.is-determinate .banner-glow-bloom,
  .banner-glow.is-determinate .banner-glow-halo,
  .banner-glow.is-determinate .banner-glow-line,
  .banner-glow.is-determinate .banner-glow-shimmer,
  .banner-glow-edge > .banner-glow-fill,
  .banner-glow-edge > .banner-glow-front,
  .banner-glow.is-complete .banner-glow-edge {
    animation: none;
    transition: none;
  }
}
</style>
