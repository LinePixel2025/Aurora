<script setup lang="ts">
/**
 * 流光提醒的**卡片层**（docs/07 §2.2.3）。
 *
 * 视觉口径（2026-12「极光玻璃」重构）：卡片自身仍是 `--bg-overlay` 实色填充
 * （探针断言 `background-image === none`）—— 语义柔光 / 顶部高光 / 细渐变描边
 * 全部由 `::before` / `::after` 与子元素承担；左侧语义色条与标题徽章表达档位。
 *
 * 文字动效：标题按 token 逐字浮现（CJK 逐字、拉丁逐词）、正文每页逐词上浮；
 * 翻页用方向感滑移 + 一次性光泽扫过。`static`（截图预览）下全部停在终态。
 *
 * 自动翻页：卡内隐藏量测元素按句子试排切页（`pagination.ts`），页数经 `pages` 事件
 * 交给 `App.vue` —— **计时只有 App 一份**（总时长与主进程 backstop 共用公式），
 * 本组件只按 `page` prop 渲染当前页。
 *
 * 高度由内容决定（`height: auto` + 多页时正文视口固定高），量出来立刻回报主进程；
 * 主进程把窗口调成「卡片 + 24px 外边距」。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { BannerShowPayload } from '@aurora/shared'
import {
  CircleCheck,
  CircleX,
  Info,
  TriangleAlert,
  tokenizeBannerBody,
  tokenizeBannerTitle,
} from '@aurora/shared/browser'
import { useTts } from '../shared/composables/useTts.js'
import { playBannerSound, stopBannerSound } from '../shared/banner-sound.js'
import { paginateBannerText } from './pagination.js'

const props = defineProps<{
  payload: BannerShowPayload | null
  ttsReady: boolean
  /** 单次朗读总字数上限（v43：分块前截断，与对话窗同一份 tts.maxChars） */
  ttsMaxChars: number
  /** 截图核对 / 预览：不播音、不朗读；文字动画停在终态 */
  muted: boolean
  /** 当前页（App 的时间线驱动；缺省 0） */
  page?: number
  /** 预览模式：token 动画停在终态，保证截图确定性 */
  static?: boolean
}>()

const emit = defineEmits<{
  close: []
  activate: []
  /** 分页结果（页数）；App 用共享公式重排停留时长 */
  pages: [count: number]
  /** 用户点击页码点请求翻页；计时仍由 App 管 */
  pageRequest: [index: number]
}>()

const tts = useTts()
const cardEl = ref<HTMLElement | null>(null)
const bodyViewportEl = ref<HTMLElement | null>(null)
const measureEl = ref<HTMLElement | null>(null)
let observer: ResizeObserver | null = null
let reportedHeight = -1
let reportedPages = -1

const pages = ref<string[]>([])
const pageDirection = ref<'next' | 'prev'>('next')
const sheenSeq = ref(0)

const pageCount = computed(() => Math.max(1, pages.value.length))
const pageIndex = computed(() => {
  const max = pageCount.value - 1
  return Math.min(max, Math.max(0, props.page ?? 0))
})
const multiPage = computed(() => props.payload?.kind !== 'progress' && pageCount.value > 1)
const pageText = computed(() => pages.value[pageIndex.value] ?? '')
const titleTokens = computed(() =>
  props.payload === null ? [] : tokenizeBannerTitle(props.payload.title),
)
const bodyTokens = computed(() => tokenizeBannerBody(pageText.value))
const levelIcon = computed(() => {
  switch (props.payload?.level) {
    case 'success':
      return CircleCheck
    case 'warning':
      return TriangleAlert
    case 'error':
      return CircleX
    default:
      return Info
  }
})

/** 多页时正文视口固定高（换页不再触发窗口 resize）；单页保持 auto。 */
const bodyViewportStyle = computed(() =>
  multiPage.value
    ? { height: 'calc(var(--banner-body-lines) * 1.45 * var(--banner-body-size))' }
    : undefined,
)

const pageTransitionName = computed(() => `banner-page-${pageDirection.value}`)

/** 进度卡：百分比文案（主进程已取整，这里再兜一层，避免小数进 UI） */
const progressPercent = computed(() => {
  const value = props.payload?.progress
  if (value === undefined) return ''
  return String(Math.min(100, Math.max(0, Math.round(value))))
})

/** 进度卡：填充宽度（填充与前沿光晕共用同一份，保证两者右端始终对齐） */
const progressFillStyle = computed(() => {
  const value = props.payload?.progress
  if (value === undefined) return undefined
  return { width: `${Math.min(100, Math.max(0, value))}%` }
})

/**
 * 进度上涨时让百分比重挂一次短促高光（限频 800ms：高频更新下只闪一下，不会抖）。
 * 预览 / 截图模式不触发。
 */
const percentBump = ref(0)
let lastBumpAt = 0

watch(
  () => props.payload?.progress,
  (next, previous) => {
    if (props.static) return
    if (next === undefined || previous === undefined || next <= previous) return
    const now = performance.now()
    if (now - lastBumpAt < 800) return
    lastBumpAt = now
    percentBump.value += 1
  },
)

function tokenDelay(index: number, base: number): Record<string, string> | undefined {
  if (props.static) return undefined
  return { animationDelay: `${base + index * 18}ms` }
}

/**
 * 这张卡是否可点开会话（2026-11-07，docs/07 §2.2.3 / §4）：只有带 `sessionId` 的提醒
 * （目前是「任务完成」）才是按钮；其它提醒保持旧行为（点卡片 = 关闭）。
 */
const activatable = computed(() => props.payload !== null && (props.payload.sessionId ?? '') !== '')

function onCardClick(): void {
  if (!activatable.value) {
    emit('close')
    return
  }
  emit('activate')
}

function onCardKeydown(event: KeyboardEvent): void {
  if (!activatable.value) return
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  emit('activate')
}

function onDotClick(index: number): void {
  if (index === pageIndex.value) return
  emit('pageRequest', index)
}

function cardLabel(): string | undefined {
  if (!activatable.value) return undefined
  return `${props.payload?.title ?? ''}，点击打开会话`
}

/**
 * 把卡片真实高度回报主进程（幂等：0.5px 内且页数未变直接跳过，避免和窗口 resize 来回抖）。
 * 用 `offsetHeight` 而不是 `getBoundingClientRect()`：后者把入场动画的 `transform: scale`
 * 算进去，量到的是「动画中的高度」。
 */
function reportHeight(): void {
  const element = cardEl.value
  if (element === null) return
  const height = element.offsetHeight
  if (height <= 0) return
  const pageTotal = pageCount.value
  if (Math.abs(height - reportedHeight) < 0.5 && pageTotal === reportedPages) return
  reportedHeight = height
  reportedPages = pageTotal
  void window.aurora.banner.measure({ id: props.payload?.id ?? '', height, pages: pageTotal })
}

function linesOf(size: BannerShowPayload['size']): number {
  return size === 'compact' ? 2 : size === 'large' ? 4 : 3
}

function waitForFonts(): Promise<void> {
  const fonts = (document as Document & { fonts?: { ready: Promise<unknown> } }).fonts
  if (fonts === undefined) return Promise.resolve()
  let timer: number | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = window.setTimeout(resolve, 300)
  })
  return Promise.race([fonts.ready.then(() => undefined), timeout]).finally(() => {
    if (timer !== undefined) window.clearTimeout(timer)
  })
}

let paginateSeq = 0

/** 分页量测：隐藏元素与正文同宽 / 同字号，逐句试排（docs/07 §2.2.3）。 */
async function paginate(): Promise<void> {
  const next = props.payload
  if (next === null) {
    pages.value = []
    return
  }
  const token = (paginateSeq += 1)
  await waitForFonts()
  await nextTick()
  if (token !== paginateSeq || props.payload?.id !== next.id) return
  const viewport = bodyViewportEl.value
  const measurer = measureEl.value
  if (viewport === null || measurer === null) return
  const width = viewport.clientWidth
  if (width <= 0) return
  measurer.style.width = `${width}px`
  const style = window.getComputedStyle(measurer)
  const lineHeight = Number.parseFloat(style.lineHeight) || 0
  if (lineHeight <= 0) return
  const maxHeight = lineHeight * linesOf(next.size) + 0.5
  const result = paginateBannerText({ text: next.body, measurer, maxHeight })
  if (token !== paginateSeq || props.payload?.id !== next.id) return
  pages.value = result.pages.length > 0 ? result.pages : ['']
  emit('pages', pages.value.length)
  void nextTick(() => requestAnimationFrame(reportHeight))
}

watch(pageIndex, (nextIndex, previousIndex) => {
  pageDirection.value = nextIndex >= previousIndex ? 'next' : 'prev'
  sheenSeq.value += 1
})

watch(
  () => props.payload,
  (next) => {
    tts.stop()
    // 自定义音效可能比卡片停留时长长：换条 / 清空时先停掉上一条的（与 tts.stop 同一时机）
    stopBannerSound()
    pages.value = []
    if (next === null) return
    reportedHeight = -1
    reportedPages = -1
    // 内容换了 → 高度可能变了：等 DOM 更新再量（ResizeObserver 只在尺寸真的变化时才回调）
    void nextTick(() => requestAnimationFrame(reportHeight))
    void paginate()
    if (props.muted) return
    // 自定义优先、失败回落默认合成音（v42，docs/07 §2.2.3 R4）；音量与朗读共用
    if (next.sound) void playBannerSound(next.volume)
    // 语音也按同一个音量设置播（用户调的是「提醒有多大声」，不是「音效多大声」）
    tts.volume.value = next.volume
    if (next.speak && props.ttsReady) {
      // 朗读「标题 + 正文」：正文为空时只读标题，避免念出一个孤零零的句号
      const text = next.body === '' ? next.title : `${next.title}。${next.body}`
      void tts.speak(text, next.id, { maxChars: props.ttsMaxChars })
    }
  },
)

onMounted(() => {
  observer = new ResizeObserver(() => reportHeight())
  if (cardEl.value !== null) observer.observe(cardEl.value)
  reportHeight()
  void paginate()
})

onUnmounted(() => {
  observer?.disconnect()
  observer = null
  tts.stop()
  stopBannerSound()
})
</script>

<template>
  <div class="banner-card-root" :class="{ 'banner-card-root--static': static }">
    <!--
      入场：从流光里落下（位移 + 轻微放大 + 淡入，春季曲线收尾）。
      退场：向上缩回并淡出 —— 窗口在动画结束后才被主进程隐藏（见 App.vue 的时间线）。
    -->
    <Transition name="banner-card">
      <article
        v-if="payload !== null"
        :key="payload.id"
        ref="cardEl"
        class="banner-card"
        :class="[`banner-card--${payload.level}`, { 'banner-card--activatable': activatable }]"
        :data-size="payload.size ?? 'standard'"
        :role="activatable ? 'button' : 'alert'"
        :tabindex="activatable ? 0 : undefined"
        :aria-label="cardLabel()"
        data-field="banner.card"
        @click="onCardClick"
        @keydown="onCardKeydown"
      >
        <span class="banner-card-accent" aria-hidden="true" />
        <div class="banner-card-main">
          <span class="banner-card-badge" aria-hidden="true">
            <component :is="levelIcon" :size="18" :stroke-width="2" />
          </span>
          <div class="banner-card-text">
            <h1 class="banner-card-title" data-field="banner.title">
              <span
                v-for="(token, index) in titleTokens"
                :key="`title-${index}`"
                class="banner-token banner-token--title"
                :style="tokenDelay(index, 0)"
                >{{ token }}</span
              >
            </h1>
            <template v-if="payload.kind !== 'progress' && payload.body !== ''">
              <div
                ref="bodyViewportEl"
                class="banner-card-body-viewport"
                :class="{ 'is-paged': multiPage }"
                :style="bodyViewportStyle"
              >
                <Transition :name="pageTransitionName" mode="out-in">
                  <p :key="pageIndex" class="banner-card-body" data-field="banner.body">
                    <span
                      v-for="(token, index) in bodyTokens"
                      :key="`body-${pageIndex}-${index}`"
                      class="banner-token banner-token--body"
                      :style="tokenDelay(index, 60)"
                      >{{ token }}</span
                    >
                  </p>
                </Transition>
              </div>
              <div v-if="multiPage" class="banner-card-pager" data-field="banner.pager">
                <button
                  v-for="index in pageCount"
                  :key="`dot-${index}`"
                  type="button"
                  class="banner-card-page-dot"
                  :class="{ 'is-active': index - 1 === pageIndex }"
                  :aria-label="`第 ${index} 页`"
                  data-field="banner.pageDot"
                  @click.stop="onDotClick(index - 1)"
                />
              </div>
            </template>
            <div
              v-if="payload.kind === 'progress'"
              class="banner-progress"
              :class="{ 'is-indeterminate': payload.progress === undefined }"
              data-field="banner.progress"
            >
              <div class="banner-progress-head">
                <span
                  v-if="payload.body"
                  class="banner-progress-status"
                  data-field="banner.progress-status"
                  >{{ payload.body }}</span
                >
                <span
                  v-if="payload.progress !== undefined"
                  :key="`percent-${percentBump}`"
                  class="banner-progress-percent"
                  data-field="banner.progress-percent"
                  ><span class="banner-progress-percent-num">{{ progressPercent }}</span
                  ><span class="banner-progress-percent-unit">%</span></span
                >
              </div>
              <div class="banner-progress-bar">
                <div
                  class="banner-progress-track"
                  role="progressbar"
                  :aria-valuenow="payload.progress"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  :aria-label="payload.title"
                >
                  <span
                    class="banner-progress-fill"
                    :class="{ 'is-indeterminate': payload.progress === undefined }"
                    :style="progressFillStyle"
                  />
                </div>
                <span
                  v-if="payload.progress !== undefined"
                  class="banner-progress-halo"
                  :style="progressFillStyle"
                  aria-hidden="true"
                />
              </div>
              <div v-if="payload.detail" class="banner-progress-foot">
                <span class="banner-progress-detail" data-field="banner.progress-detail">{{
                  payload.detail
                }}</span>
              </div>
            </div>
          </div>
        </div>
        <button
          class="banner-card-close"
          type="button"
          aria-label="关闭提醒"
          data-field="banner.close"
          @click.stop="emit('close')"
        >
          <span aria-hidden="true">×</span>
        </button>
        <span
          v-if="multiPage && !static"
          :key="`sheen-${sheenSeq}`"
          class="banner-card-sheen"
          aria-hidden="true"
        />
        <!-- 隐藏量测元素：与正文同字号 / 行高，仅用来试排分页 -->
        <p ref="measureEl" class="banner-card-body banner-card-measure" aria-hidden="true"></p>
      </article>
    </Transition>
  </div>
</template>

<style scoped>
.banner-card-root {
  position: fixed;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  /*
   * 字号随卡片宽度流体放大（大屏 / 教室投影后排可读）：根节点就是**容器查询锚点**，
   * 它的宽度 = 窗口宽 = 卡片 + 24px 外边距，所以卡片里的 `cqw` 永远跟主进程给的宽度同源，
   * 不用 `100vw`（会踩「滚动条让视口比窗口少几像素」的老坑），也不需要主进程再写一套字号。
   */
  container-type: inline-size;
}

.banner-card {
  /* 卡片内的尺寸尺度统一从这里派生：全部跟窗口宽度联动；
   * 字号上下限与正文行数按档位在下方 [data-size] 里覆写（标准档 = 历史值）。 */
  --banner-pad: clamp(14px, 2cqw, 22px);
  --banner-gap: clamp(10px, 1.4cqw, 16px);
  --banner-close: clamp(30px, 3.6cqw, 40px);
  --banner-accent: clamp(3px, 0.5cqw, 5px);
  --banner-title-size: clamp(19px, 3.3cqw, 34px);
  --banner-body-size: clamp(16px, 2.8cqw, 28px);
  --banner-body-lines: 3;
  --banner-level-color: var(--aurora-blue);
  /* 12px 外边距留给阴影：主进程据此把窗口调成「卡片 + 24px」，多出来的区域才会挡住点击 */
  position: relative;
  isolation: isolate;
  box-sizing: border-box;
  display: flex;
  gap: var(--banner-gap);
  align-items: stretch;
  width: calc(100% - 24px);
  margin: 12px;
  /* 右侧给关闭按钮留位（pad + 按钮 + 4px 余量）：卡片放大后文字不会压到按钮 */
  padding: var(--banner-pad) calc(var(--banner-pad) + var(--banner-close) + 4px) var(--banner-pad)
    var(--banner-pad);
  border: 1px solid color-mix(in srgb, var(--border-subtle) 72%, transparent);
  border-radius: var(--radius-lg);
  background: var(--bg-overlay);
  box-shadow: var(--shadow-2);
  color: var(--text-primary);
  pointer-events: auto;
  cursor: default;
  transform-origin: 50% 0;
  will-change: transform, opacity;
}

/*
 * 进度卡（2026-12 重做）：三层结构 —— 头行（状态 + 百分比数字）/ 轨道 / 脚注（传输细节）。
 * 特效全部落在伪元素与轨道外的光晕上：填充内部一条斜向流光反复扫过，前沿有一枚呼吸
 * 光晕跟着宽度一起走；不确定进度改走极光光谱条往返扫动。
 */
.banner-progress {
  /* 不确定进度用的极光光谱（与光带层同色相，变量名各自独立，避免跨窗口误命中） */
  --banner-progress-rose: #ff6b9d;
  --banner-progress-violet: #bc82f3;
  --banner-progress-cyan: #56d8ff;
  --banner-progress-amber: #ffb347;
  display: grid;
  gap: clamp(6px, 0.9cqw, 10px);
  margin-top: clamp(4px, 0.6cqw, 8px);
}

.banner-progress-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.banner-progress-status {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--banner-body-size);
  font-weight: 500;
  line-height: 1.3;
  color: var(--text-primary);
}

/* 百分比：等宽数字 + 小号单位；进度上涨时整块重挂一次短促高光 */
.banner-progress-percent {
  flex: none;
  display: inline-flex;
  align-items: baseline;
  gap: 2px;
  font-size: clamp(18px, 3cqw, 32px);
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  color: var(--banner-level-color);
  transform-origin: 100% 70%;
  animation: banner-progress-bump 460ms var(--ease-spring) both;
}

.banner-progress-percent-unit {
  font-size: 0.56em;
  font-weight: 600;
  letter-spacing: 0;
  opacity: 0.8;
}

.banner-progress-bar {
  position: relative;
}

.banner-progress-track {
  position: relative;
  height: clamp(8px, 1.25cqw, 12px);
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-primary) 11%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--text-primary) 8%, transparent);
}

.banner-progress-fill {
  position: relative;
  display: block;
  height: 100%;
  overflow: hidden;
  border-radius: inherit;
  background: linear-gradient(
    90deg,
    color-mix(in srgb, var(--banner-level-color) 55%, transparent) 0%,
    var(--banner-level-color) 58%,
    color-mix(in srgb, var(--banner-level-color) 72%, #ffffff) 100%
  );
  transition: width 420ms var(--ease-standard);
  animation: banner-progress-grow 640ms var(--ease-spring) both;
}

/* 斜向流光：在填充内部反复扫过（裁切由填充自身的 overflow:hidden 负责） */
.banner-progress-fill::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 64%;
  background: linear-gradient(100deg, transparent 0%, rgb(255 255 255 / 44%) 50%, transparent 100%);
  transform: translate3d(-130%, 0, 0);
  animation: banner-progress-shimmer 1.9s var(--ease-standard) infinite;
}

/* 前沿高光：让进度头部看起来是「亮的」 */
.banner-progress-fill::after {
  content: '';
  position: absolute;
  inset: 0;
  background: radial-gradient(circle at 100% 50%, rgb(255 255 255 / 52%), transparent 56%);
}

/* 前沿光晕：与填充同宽、同过渡，右端一枚呼吸光斑落在轨道之外 */
.banner-progress-halo {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  pointer-events: none;
  transition: width 420ms var(--ease-standard);
}

.banner-progress-halo::after {
  content: '';
  position: absolute;
  top: 50%;
  right: 0;
  /* 横向椭圆：光顺着轨道铺开，而不是一颗悬在轨道外的圆点 */
  width: clamp(32px, 5cqw, 56px);
  height: clamp(12px, 1.9cqw, 20px);
  border-radius: 50%;
  background: radial-gradient(
    ellipse at 50% 50%,
    color-mix(in srgb, var(--banner-level-color) 74%, #ffffff) 0%,
    color-mix(in srgb, var(--banner-level-color) 68%, transparent) 36%,
    transparent 70%
  );
  filter: blur(8px);
  /* 静态 / 截图下的静止档位（动画运行时由关键帧接管） */
  opacity: 0.62;
  transform: translate(50%, -50%);
  animation: banner-progress-halo 1.8s ease-in-out infinite;
}

.banner-progress-foot {
  display: flex;
  min-width: 0;
}

.banner-progress-detail {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: clamp(11px, 1.5cqw, 15px);
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
  color: var(--text-secondary);
}

/* 不确定进度：极光光谱条往返扫动（色相同时沿条流转） */
.banner-progress-fill.is-indeterminate {
  width: 38%;
  background: linear-gradient(
    90deg,
    var(--banner-progress-rose),
    var(--banner-progress-violet),
    var(--aurora-blue),
    var(--banner-progress-cyan),
    var(--banner-progress-amber)
  );
  background-size: 200% 100%;
  animation:
    banner-progress-sweep 1.4s ease-in-out infinite alternate,
    banner-progress-spectrum 3.2s linear infinite;
}

@keyframes banner-progress-grow {
  from {
    transform: scaleX(0);
  }
  to {
    transform: none;
  }
}

@keyframes banner-progress-shimmer {
  from {
    transform: translate3d(-130%, 0, 0);
  }
  to {
    transform: translate3d(270%, 0, 0);
  }
}

@keyframes banner-progress-halo {
  0%,
  100% {
    opacity: 0.38;
    transform: translate(50%, -50%) scale(0.9);
  }
  50% {
    opacity: 0.88;
    transform: translate(50%, -50%) scale(1.14);
  }
}

@keyframes banner-progress-bump {
  from {
    transform: translate3d(0, 4px, 0) scale(1.08);
    filter: brightness(1.45);
  }
  to {
    transform: none;
    filter: none;
  }
}

@keyframes banner-progress-sweep {
  from {
    transform: translateX(0);
  }
  to {
    transform: translateX(165%);
  }
}

@keyframes banner-progress-spectrum {
  from {
    background-position: 0% 0;
  }
  to {
    background-position: 200% 0;
  }
}

/* 截图预览：动效停在终态（否则可能截到半透明的中间帧） */
.banner-card-root--static .banner-progress-percent,
.banner-card-root--static .banner-progress-fill,
.banner-card-root--static .banner-progress-fill::before,
.banner-card-root--static .banner-progress-halo::after {
  animation: none;
}

@media (prefers-reduced-motion: reduce) {
  .banner-progress-fill,
  .banner-progress-halo {
    transition: none;
  }

  .banner-progress-percent,
  .banner-progress-fill,
  .banner-progress-fill::before,
  .banner-progress-halo::after {
    animation: none;
  }
}
/*
 * 极光玻璃层次（全部落在伪元素上）：
 * ::before = 语义色柔光 + 顶部高光；::after = 1px 细渐变描边（mask 挖空中心）。
 * 卡片自身的 background-image 仍是 none —— 截图探针的 solidBackground 口径不变。
 */
.banner-card::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  pointer-events: none;
  z-index: 0;
  background:
    radial-gradient(
      130% 90% at 10% -20%,
      color-mix(in srgb, var(--banner-level-color) 16%, transparent),
      transparent 58%
    ),
    linear-gradient(180deg, rgba(255, 255, 255, 0.055), transparent 46%);
}

.banner-card::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  padding: 1px;
  pointer-events: none;
  z-index: 0;
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--banner-level-color) 55%, transparent),
    transparent 38%,
    transparent 68%,
    color-mix(in srgb, var(--banner-level-color) 22%, transparent)
  );
  -webkit-mask:
    linear-gradient(#000 0 0) content-box,
    linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask-composite: exclude;
}

/* 带 sessionId 的提醒整卡可点（跳会话）：其余提醒保持 default + 点卡片关闭 */
.banner-card--activatable {
  cursor: pointer;
}

.banner-card--activatable:hover {
  border-color: var(--border-strong);
}

.banner-card--activatable:focus-visible {
  outline: 2px solid var(--accent-ring);
  outline-offset: 2px;
}

/* ─── 入场：从流光里落下 ─── */
.banner-card-enter-from {
  opacity: 0;
  transform: translate3d(0, -26px, 0) scale(0.93);
}

.banner-card-enter-active {
  transition:
    opacity 280ms var(--ease-standard),
    transform 540ms var(--ease-spring);
}

.banner-card-enter-to {
  opacity: 1;
  transform: none;
}

/* ─── 退场：缩回流光并淡出（时长与 App.vue 的 LEAVE_MS 一致） ─── */
.banner-card-leave-from {
  opacity: 1;
  transform: none;
}

.banner-card-leave-active {
  transition:
    opacity 320ms var(--ease-standard),
    transform 320ms var(--ease-standard);
}

.banner-card-leave-to {
  opacity: 0;
  transform: translate3d(0, -14px, 0) scale(0.97);
}

/*
 * v40 起三档差异拉开（docs/07 §2.2.3 表格是同一份数字）：
 * 紧凑 = 细窄条（小字号、紧内边距、正文至多 2 行）；宽大 = 加高加大字（投影后排可读）。
 * `cqw` 的流体联动保留 —— 档位只改 clamp 的上下限与档内节奏，宽度仍由主进程按显示器比例给。
 */
.banner-card[data-size='compact'] {
  --banner-pad: clamp(10px, 1.8cqw, 16px);
  --banner-title-size: clamp(14px, 3.2cqw, 19px);
  --banner-body-size: clamp(12.5px, 2.7cqw, 16px);
  --banner-body-lines: 2;
}

.banner-card[data-size='large'] {
  --banner-pad: clamp(18px, 2.4cqw, 30px);
  --banner-title-size: clamp(24px, 3.4cqw, 44px);
  --banner-body-size: clamp(20px, 2.9cqw, 36px);
  --banner-body-lines: 4;
}

/* 语义色条：只表达档位，不做渐变 */
.banner-card-accent {
  position: relative;
  z-index: 1;
  flex: none;
  width: var(--banner-accent);
  border-radius: 2px;
  background: var(--banner-level-color);
}

.banner-card--success {
  --banner-level-color: var(--status-ok);
}

.banner-card--warning {
  --banner-level-color: var(--status-unread);
}

.banner-card--error {
  --banner-level-color: var(--status-error);
}

.banner-card-main {
  position: relative;
  z-index: 1;
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  gap: var(--banner-gap);
  align-items: flex-start;
}

.banner-card-badge {
  flex: none;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: clamp(2px, 0.5cqw, 6px);
  color: var(--banner-level-color);
}

.banner-card-badge :deep(svg) {
  width: var(--banner-title-size);
  height: var(--banner-title-size);
}

.banner-card-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: clamp(5px, 0.8cqw, 9px);
}

/* 文字 token：inline-block 才能做上浮（空白随 token 保留） */
.banner-token {
  display: inline-block;
  white-space: pre;
}

.banner-token--title {
  animation: banner-token-rise 520ms var(--ease-spring) both;
}

.banner-token--body {
  animation: banner-token-float 380ms var(--ease-standard) both;
}

@keyframes banner-token-rise {
  from {
    opacity: 0;
    transform: translate3d(0, 7px, 0);
    filter: blur(3px);
  }
  to {
    opacity: 1;
    transform: none;
    filter: blur(0);
  }
}

@keyframes banner-token-float {
  from {
    opacity: 0;
    transform: translate3d(0, 5px, 0);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

.banner-card-title {
  margin: 0;
  font-size: var(--banner-title-size);
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: 0.1px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.banner-card-body-viewport {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.banner-card-body {
  margin: 0;
  font-size: var(--banner-body-size);
  line-height: 1.45;
  /* 投影 / 大屏上看的是对比度：正文用主文本色，层次靠字号而不是靠"更灰" */
  color: var(--text-primary);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: var(--banner-body-lines);
  overflow: hidden;
  overflow-wrap: anywhere;
}

/* 隐藏量测元素：display:block 让 line-clamp 失效，scrollHeight 才是整段高度 */
.banner-card-measure {
  display: block;
  position: absolute;
  top: 0;
  left: -10000px;
  height: auto;
  max-height: none;
  visibility: hidden;
  pointer-events: none;
  overflow: visible;
}

/* ─── 翻页：方向感滑移（下一页自下而上、页码点回退反向） ─── */
.banner-page-next-enter-from,
.banner-page-prev-enter-from {
  opacity: 0;
}

.banner-page-next-enter-from {
  transform: translate3d(0, 16px, 0);
}

.banner-page-prev-enter-from {
  transform: translate3d(0, -16px, 0);
}

.banner-page-next-enter-active,
.banner-page-prev-enter-active {
  transition:
    opacity 260ms var(--ease-standard),
    transform 360ms var(--ease-spring);
}

.banner-page-next-leave-active,
.banner-page-prev-leave-active {
  transition:
    opacity 180ms var(--ease-standard),
    transform 220ms var(--ease-standard);
}

.banner-page-next-leave-to {
  opacity: 0;
  transform: translate3d(0, -14px, 0);
}

.banner-page-prev-leave-to {
  opacity: 0;
  transform: translate3d(0, 14px, 0);
}

/* 一次性光泽扫过：每次翻页由 key 重挂载重新播放 */
.banner-card-sheen {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  pointer-events: none;
  z-index: 2;
  background: linear-gradient(
    105deg,
    transparent 32%,
    rgba(255, 255, 255, 0.13) 45%,
    transparent 58%
  );
  transform: translateX(-120%);
  animation: banner-card-sheen 720ms var(--ease-standard);
}

@keyframes banner-card-sheen {
  from {
    transform: translateX(-120%);
  }
  to {
    transform: translateX(120%);
  }
}

/* 页码点：可点击回退 / 前进；当前页拉长成胶囊 */
.banner-card-pager {
  display: flex;
  align-items: center;
  gap: clamp(6px, 0.9cqw, 9px);
  padding-top: clamp(1px, 0.3cqw, 3px);
}

.banner-card-page-dot {
  position: relative;
  width: clamp(6px, 0.8cqw, 8px);
  height: clamp(6px, 0.8cqw, 8px);
  padding: 0;
  border: none;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--text-secondary) 36%, transparent);
  cursor: pointer;
  transition:
    width 180ms var(--ease-standard),
    background-color 180ms var(--ease-standard);
}

/* 扩大点击热区（视觉仍是小圆点） */
.banner-card-page-dot::after {
  content: '';
  position: absolute;
  inset: -6px;
}

.banner-card-page-dot.is-active {
  width: clamp(16px, 2.2cqw, 24px);
  background: var(--banner-level-color);
}

.banner-card-page-dot:focus-visible {
  outline: 2px solid var(--accent-ring);
  outline-offset: 2px;
}

.banner-card-close {
  position: absolute;
  z-index: 3;
  /* 锚定卡片自身（`.banner-card` 是 relative），内缩量与内边距联动 */
  top: calc(var(--banner-pad) - 4px);
  right: calc(var(--banner-pad) - 4px);
  display: flex;
  align-items: center;
  justify-content: center;
  width: var(--banner-close);
  height: var(--banner-close);
  padding: 0;
  border: none;
  border-radius: 50%;
  background: color-mix(in srgb, var(--text-secondary) 16%, transparent);
  color: var(--text-secondary);
  font-size: calc(var(--banner-close) * 0.6);
  line-height: 1;
  cursor: pointer;
  transition:
    background-color 160ms var(--ease-standard),
    color 160ms var(--ease-standard);
}

.banner-card-close:hover {
  background: color-mix(in srgb, var(--text-secondary) 28%, transparent);
  color: var(--text-primary);
}

.banner-card-close:focus-visible {
  outline: 2px solid var(--accent-ring);
  outline-offset: 2px;
}

/* 截图预览：token 动画停在终态（否则可能截到半透明的中间帧） */
.banner-card-root--static .banner-token {
  animation: none;
}

.banner-card-root--static .banner-card-sheen {
  display: none;
}

@media (prefers-reduced-motion: reduce) {
  .banner-card-enter-active,
  .banner-card-leave-active {
    transition: opacity 120ms linear;
  }

  .banner-card-enter-from {
    transform: none;
  }

  .banner-card-leave-to {
    transform: none;
  }

  .banner-token,
  .banner-card-sheen {
    animation: none;
  }

  .banner-page-next-enter-active,
  .banner-page-prev-enter-active,
  .banner-page-next-leave-active,
  .banner-page-prev-leave-active {
    transition: opacity 120ms linear;
  }

  .banner-page-next-enter-from,
  .banner-page-prev-enter-from,
  .banner-page-next-leave-to,
  .banner-page-prev-leave-to {
    transform: none;
  }
}
</style>
