<script setup lang="ts">
/**
 * 轻声提醒的专属极光（docs/07「智慧感知与手动记忆」）。
 *
 * 不复用流光提醒的顶部 `GlowBand`：那是横贯整屏的光带，放进 432×220 的轻声窗会被窗口
 * 边缘生硬裁断。这里改为只属于右上角的一团弥散极光 —— 三层低饱和光谱光场：
 * 柔雾（wash）/ 流带（ribbon）/ 微光丝（crest）。每层都是「中心有色、四周归零」的
 * 径向或端点透明的渐变，并再叠高斯模糊，所以碰到窗口边缘前已经渐隐为全透明。
 * 类名与关键帧统一 `qh-aurora-*`，刻意不与 `banner-glow-*` / `awareness-glow-*`
 * 重名（截图探针按 animationName 断言，重名会互相误命中）。
 */
defineProps<{
  active: boolean
  leaving: boolean
}>()
</script>

<template>
  <div
    class="qh-aurora"
    :class="{ 'is-active': active, 'is-leaving': leaving }"
    data-field="quiet-hint.aurora"
    aria-hidden="true"
  >
    <span class="qh-aurora-wash" />
    <span class="qh-aurora-ribbon" />
    <span class="qh-aurora-crest" />
  </div>
</template>

<style scoped>
.qh-aurora {
  --qh-aurora-violet: #bc82f3;
  --qh-aurora-cyan: #56d8ff;
  --qh-aurora-rose: #ff6b9d;
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: 0;
  transform: translate3d(10px, -6px, 0) scale(0.96);
  transform-origin: 82% 22%;
  transition:
    opacity 780ms var(--ease-smooth),
    transform 1000ms var(--ease-spring);
  will-change: opacity, transform;
  /* 四边在窗口边缘前渐隐到全透明：光场不会被 432×220 的窗口矩形硬切。
     上沿只压最顶端几像素，右上角（光点起点）保留一层冷色底光，光点才看得见又不突兀。 */
  -webkit-mask-image:
    linear-gradient(to bottom, transparent 0%, #000 10%, #000 66%, transparent 96%),
    linear-gradient(to right, transparent 0%, #000 14%, #000 82%, transparent 100%);
  mask-image:
    linear-gradient(to bottom, transparent 0%, #000 10%, #000 66%, transparent 96%),
    linear-gradient(to right, transparent 0%, #000 14%, #000 82%, transparent 100%);
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

.qh-aurora.is-active {
  opacity: 1;
  transform: none;
}

.qh-aurora.is-leaving {
  opacity: 0;
  transform: translate3d(8px, -5px, 0) scale(1.025);
  transition:
    opacity 600ms var(--ease-smooth),
    transform 660ms var(--ease-smooth);
}

/* ── 柔雾：宽幅弥散光场，从卡片四周漫出；右上角（光点浮现处）也有冷色底光，
      四周在窗口边缘前归零，不会被 432×220 的窗口矩形硬切 ── */
.qh-aurora-wash {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(
      228px 150px at 292px 126px,
      color-mix(in srgb, var(--aurora-blue) 46%, transparent) 0%,
      transparent 68%
    ),
    radial-gradient(
      176px 118px at 196px 140px,
      color-mix(in srgb, var(--qh-aurora-violet) 42%, transparent) 0%,
      transparent 68%
    ),
    radial-gradient(
      164px 108px at 374px 110px,
      color-mix(in srgb, var(--qh-aurora-cyan) 40%, transparent) 0%,
      transparent 68%
    ),
    radial-gradient(
      136px 78px at 384px 26px,
      color-mix(in srgb, var(--aurora-blue) 38%, transparent) 0%,
      transparent 66%
    ),
    radial-gradient(
      108px 62px at 330px 20px,
      color-mix(in srgb, var(--qh-aurora-violet) 26%, transparent) 0%,
      transparent 68%
    ),
    radial-gradient(
      124px 84px at 232px 58px,
      color-mix(in srgb, var(--qh-aurora-rose) 22%, transparent) 0%,
      transparent 68%
    );
  filter: blur(18px);
  opacity: 0.58;
  animation: qh-aurora-breathe 14s ease-in-out -3.5s infinite;
}

/* ── 流带：沿着卡片上沿斜向漂移的光谱帘幕，两端透明、整体旋转并大幅模糊 ── */
.qh-aurora-ribbon {
  position: absolute;
  top: 22px;
  right: 26px;
  width: 260px;
  height: 58px;
  border-radius: 999px;
  background: linear-gradient(
    100deg,
    transparent 4%,
    color-mix(in srgb, var(--qh-aurora-rose) 34%, transparent) 20%,
    color-mix(in srgb, var(--qh-aurora-violet) 44%, transparent) 36%,
    color-mix(in srgb, var(--aurora-blue) 46%, transparent) 50%,
    color-mix(in srgb, var(--qh-aurora-cyan) 42%, transparent) 64%,
    color-mix(in srgb, var(--qh-aurora-violet) 22%, transparent) 80%,
    transparent 96%
  );
  background-size: 220% 100%;
  background-repeat: no-repeat;
  filter: blur(18px);
  opacity: 0.34;
  transform: rotate(-8deg);
  animation: qh-aurora-flow 19s ease-in-out -5s infinite alternate;
  will-change: transform, opacity, background-position;
}

/* ── 微光丝：一束很淡的高光，像极光褶皱，呼吸最轻最快 ── */
.qh-aurora-crest {
  position: absolute;
  top: 16px;
  right: 34px;
  width: 196px;
  height: 26px;
  border-radius: 999px;
  background:
    linear-gradient(90deg, transparent 40%, rgb(255 255 255 / 16%) 50%, transparent 58%),
    linear-gradient(
      90deg,
      transparent 2%,
      color-mix(in srgb, var(--qh-aurora-cyan) 38%, transparent) 26%,
      color-mix(in srgb, var(--aurora-blue) 44%, transparent) 48%,
      color-mix(in srgb, var(--qh-aurora-violet) 34%, transparent) 70%,
      transparent 98%
    );
  filter: blur(11px);
  opacity: 0.2;
  transform: rotate(-6deg);
  animation: qh-aurora-crest 11s ease-in-out -4s infinite alternate;
  will-change: transform, opacity;
}

@keyframes qh-aurora-breathe {
  0%,
  100% {
    opacity: 0.4;
    transform: translate3d(-4px, 2px, 0) scale(0.98, 0.99);
  }
  50% {
    opacity: 0.66;
    transform: translate3d(4px, -3px, 0) scale(1.035, 1.05);
  }
}

@keyframes qh-aurora-flow {
  0% {
    background-position: 0% 50%;
    opacity: 0.24;
    transform: rotate(-8deg) translate3d(-6px, 3px, 0) scale(0.97, 0.96);
  }
  50% {
    opacity: 0.46;
  }
  100% {
    background-position: 100% 50%;
    opacity: 0.34;
    transform: rotate(-6deg) translate3d(6px, -2px, 0) scale(1.03, 1.06);
  }
}

@keyframes qh-aurora-crest {
  0% {
    opacity: 0.1;
    transform: rotate(-6deg) translate3d(4px, 0, 0) scaleX(0.94);
  }
  50% {
    opacity: 0.32;
    transform: rotate(-5deg) translate3d(-4px, 1px, 0) scaleX(1.02);
  }
  100% {
    opacity: 0.16;
    transform: rotate(-6deg) translate3d(-8px, -1px, 0) scaleX(0.98);
  }
}

@media (prefers-reduced-motion: reduce) {
  .qh-aurora,
  .qh-aurora.is-leaving {
    transition: none;
    transform: none;
  }

  .qh-aurora-wash,
  .qh-aurora-ribbon,
  .qh-aurora-crest {
    animation: none;
  }

  .qh-aurora-wash {
    opacity: 0.5;
  }

  .qh-aurora-ribbon {
    opacity: 0.32;
    transform: rotate(-8deg);
  }

  .qh-aurora-crest {
    opacity: 0.2;
    transform: rotate(-6deg);
  }
}
</style>
