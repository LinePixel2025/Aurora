<script setup lang="ts">
/**
 * 流光提醒窗口的入口（docs/07 §2.2.3）。
 *
 * 一个入口、两个窗口：`?layer=glow` 画屏幕顶端的流光带（整屏透明、鼠标穿透），
 * `?layer=card` 画置顶卡片（紧凑、可点）。主进程把**同一条** `banner:show` 载荷推给两者，
 * 各自只取自己关心的部分 —— 光带层只要"有人来了"，卡片层要标题 / 正文 / 时长。
 *
 * 两个窗口都不走 `bootstrapApp`：浮层只跑一次 `settings:get` + 订阅（见 settings.ts）。
 *
 * 时间线（**必须与 BannerCard.vue / GlowBand.vue 的动画时长一致**）：
 * - 入场：卡片由 `<Transition>` 播「从流光里落下」；
 * - 分页：卡片量完页数后 `@pages` 回来，这里用共享公式
 *   `bannerEffectiveDurationMs`（与主进程 backstop 同一份）重排总时长与每页节奏；
 * - 退场：到 `effective - 320ms` 把载荷置空（播 leave）+ 光带淡出，
 *   `effective` 时再回执关窗。页面计时**只有这一份**，卡片只按 `page` prop 渲染。
 *
 * 预览：`?preview=1` 固定短示例；`?preview=pages` 长文示例（截图断言分页 / 页码点）。
 */
import { onMounted, onUnmounted, ref } from 'vue'
import type { BannerShowPayload } from '@aurora/shared'
import { bannerEffectiveDurationMs, bannerPageHoldMs } from '@aurora/shared/browser'
import BannerCard from './BannerCard.vue'
import GlowBand from './GlowBand.vue'
import { ttsMaxChars, ttsReady } from './settings.js'

const params = new URLSearchParams(window.location.search)
const layer: 'glow' | 'card' = params.get('layer') === 'glow' ? 'glow' : 'card'
/** 截图核对用：固定渲染示例卡片，不自动关闭（`AURORA_CAPTURE_ONLY='banner'`） */
const preview = params.has('preview')
const previewPages = params.get('preview') === 'pages'
const previewProgress = params.get('preview') === 'progress'

/** 示例内容：与真实卡片走**同一套**渲染与探针（截图证明的是这张卡，而不是另一段静态 HTML） */
const PREVIEW_PAYLOAD: BannerShowPayload = {
  id: 'banner-preview',
  title: '文件已整理完成',
  body: '《高数错题整理.docx》已归档到「数学 / 错题本」，共处理 3 个文件。',
  speak: false,
  sound: false,
  volume: 0.6,
  durationMs: 60_000,
  level: 'success',
  size: 'standard',
}

/** 长文示例：句数刻意超过两页，截图断言页码点与翻页后的正文变化 */
const PREVIEW_PAGES_PAYLOAD: BannerShowPayload = {
  id: 'banner-preview-pages',
  title: '本次更新带来了这些变化',
  body:
    '流光提醒的显示层完成重构：标题会逐字浮现，正文会逐词上浮，翻页时还有一道光泽扫过。' +
    '长文本不再被截断，而是按句自动分成多页轮播，页码点可以随时手动切换。' +
    '卡片背景保持实色以保证可读性，柔光、高光与描边全部来自伪元素层。' +
    '更新说明弹窗也会在发现新版本时自动出现，每个版本只弹一次。' +
    '稍后提醒或忽略此版本都能从托盘再次打开，忽略后该版本不再自动弹出。',
  speak: false,
  sound: false,
  volume: 0.6,
  durationMs: 60_000,
  level: 'info',
  size: 'standard',
}

/** 进度卡示例（2026-12）：固定 62%，截图断言进度条 / 百分比 / 状态行 */
const PREVIEW_PROGRESS_PAYLOAD: BannerShowPayload = {
  id: 'banner-preview-progress',
  kind: 'progress',
  title: '正在接收文件',
  body: '课件合集.zip',
  progress: 62,
  detail: 'Center 中转 · 3.4 MB/s · 12.6 MB / 20.3 MB',
  speak: false,
  sound: false,
  volume: 0.6,
  durationMs: 0,
  level: 'info',
  size: 'standard',
}

const previewPayload = previewPages
  ? PREVIEW_PAGES_PAYLOAD
  : previewProgress
    ? PREVIEW_PROGRESS_PAYLOAD
    : PREVIEW_PAYLOAD

const payload = ref<BannerShowPayload | null>(preview ? previewPayload : null)
/** 光带层是否点亮（退场时先关掉，让光带跟着淡出） */
const visible = ref(preview)
/** 当前展示的 id：载荷退场后仍要用它回执（迟到 / 重复回执由主进程按 id 丢弃） */
const currentId = ref(preview ? previewPayload.id : '')
/** 当前页 / 页数：卡片量完经 `pages` 事件回填，App 是唯一的计时方 */
const pageIndex = ref(0)
const pageCount = ref(1)
let offShow: (() => void) | null = null
let fadeTimer: number | null = null
let dismissTimer: number | null = null
let pageTimer: number | null = null
/** 退场动画是否已开始（决定回执要不要再等一个动画时长） */
let leaving = false
/** 本条展示的起点与生效总时长（分页后会被重排；与主进程 backstop 同一公式） */
let presentedAt = 0
let effectiveMs = 0

/** 退场动画时长：与 BannerCard 的 leave / GlowBand 的淡出一致 */
const LEAVE_MS = 320

function clearTimers(): void {
  if (fadeTimer !== null) {
    window.clearTimeout(fadeTimer)
    fadeTimer = null
  }
  if (dismissTimer !== null) {
    window.clearTimeout(dismissTimer)
    dismissTimer = null
  }
}

function clearPageTimer(): void {
  if (pageTimer !== null) {
    window.clearTimeout(pageTimer)
    pageTimer = null
  }
}

/** 开始退场：拿掉载荷（卡片播 leave）+ 熄灭光带。重复调用无副作用。 */
function startLeave(): void {
  if (leaving) return
  leaving = true
  clearPageTimer()
  payload.value = null
  visible.value = false
}

/** 按「从展示起点算起的剩余时间」重排淡出 / 回执（分页延长后也走这里）。 */
function scheduleTimeline(totalMs: number): void {
  clearTimers()
  if (payload.value?.kind === 'progress') return
  effectiveMs = totalMs
  const elapsed = preview ? 0 : performance.now() - presentedAt
  const remaining = Math.max(0, totalMs - elapsed)
  fadeTimer = window.setTimeout(
    () => {
      fadeTimer = null
      startLeave()
    },
    Math.max(0, remaining - LEAVE_MS),
  )
  dismissTimer = window.setTimeout(() => {
    dismissTimer = null
    void dismiss()
  }, remaining)
}

/** 自动翻页：每页停留按共享公式均摊；剩余时间不足就不翻（不延长总时长）。 */
function startPageTicker(): void {
  clearPageTimer()
  if (preview || pageCount.value <= 1) return
  const hold = bannerPageHoldMs(effectiveMs, pageCount.value)
  const remaining = effectiveMs - (performance.now() - presentedAt)
  if (remaining <= LEAVE_MS + 400) return
  pageTimer = window.setTimeout(advancePage, Math.max(400, Math.min(hold, remaining - LEAVE_MS)))
}

function advancePage(): void {
  pageTimer = null
  if (leaving) return
  if (pageIndex.value >= pageCount.value - 1) return
  pageIndex.value += 1
  const hold = bannerPageHoldMs(effectiveMs, pageCount.value)
  const remaining = effectiveMs - (performance.now() - presentedAt)
  if (pageIndex.value < pageCount.value - 1 && remaining > LEAVE_MS + 400) {
    pageTimer = window.setTimeout(advancePage, Math.max(400, Math.min(hold, remaining - LEAVE_MS)))
  }
}

/** 卡片量完页数：>1 页时用共享公式延长总时长并启动自动翻页。 */
function onPages(count: number): void {
  pageCount.value = Math.max(1, count)
  pageIndex.value = 0
  if (preview) return
  const current = payload.value
  if (current === null || current.kind === 'progress' || pageCount.value <= 1) return
  const effective = bannerEffectiveDurationMs(current.durationMs, pageCount.value)
  scheduleTimeline(effective)
  startPageTicker()
}

/** 用户点页码点：翻页不延长总时长，按剩余时间重排后续自动翻页。 */
function onPageRequest(index: number): void {
  const clamped = Math.min(pageCount.value - 1, Math.max(0, index))
  if (clamped === pageIndex.value) return
  pageIndex.value = clamped
  if (preview) return
  clearPageTimer()
  const remaining = effectiveMs - (performance.now() - presentedAt)
  if (clamped < pageCount.value - 1 && remaining > LEAVE_MS + 500) {
    const hold = bannerPageHoldMs(effectiveMs, pageCount.value)
    pageTimer = window.setTimeout(advancePage, Math.max(400, Math.min(hold, remaining - LEAVE_MS)))
  }
}

/** 收到一条提醒：重置计时并重新播入场动画（排队时上一条已由主进程收掉） */
function present(next: BannerShowPayload): void {
  clearTimers()
  clearPageTimer()
  leaving = false
  currentId.value = next.id
  payload.value = next
  visible.value = true
  pageIndex.value = 0
  pageCount.value = 1
  presentedAt = performance.now()
  if (preview) return
  if (next.kind === 'progress') return
  scheduleTimeline(next.durationMs)
}

/**
 * 关闭（用户点卡片 / 关闭按钮，或到时）：先让卡片播完退场动画，再回主进程。
 *
 * 只有**卡片层**发回执（光带层也订阅了同一条推送，两边都回执会让主进程收到两条，
 * 第二条因 id 不匹配被忽略 —— 不致命但没必要）。主进程另有兜底定时器，
 * 所以就算这里卡住，卡片也不会永远挂在屏幕上。
 */
async function dismiss(): Promise<void> {
  clearTimers()
  clearPageTimer()
  const id = currentId.value
  currentId.value = ''
  // 退场还没开始（用户点了关闭）= 需要等一个动画时长；已经开始（到时自动关）= 立刻回执
  const waitForAnimation = !leaving
  startLeave()
  if (layer !== 'card' || id === '' || preview) return
  const send = (): void => {
    void window.aurora.banner.dismiss(id).catch(() => {
      // 主进程已退出 / 通道不可用：不需要补救，窗口会随进程一起消失
    })
  }
  if (waitForAnimation) window.setTimeout(send, LEAVE_MS)
  else send()
}

/**
 * 点击带 `sessionId` 的提醒卡片（2026-11-07，docs/07 §2.2.3 / §4）：
 * 先播退场，再让主进程校验「当前 id + 这条的 sessionId」后打开主界面并切会话。
 *
 * 主进程收到后会自己 dismiss（隐藏两扇窗），这里**不再发 dismiss 回执**：
 * 迟到的回执按 id 不匹配被忽略，多发一次只是白跑一趟 IPC。
 */
async function activate(): Promise<void> {
  const id = currentId.value
  clearTimers()
  clearPageTimer()
  currentId.value = ''
  startLeave()
  if (layer !== 'card' || id === '' || preview) return
  try {
    await window.aurora.banner.activate(id)
  } catch {
    // 主进程已退出 / 通道不可用：窗口会随进程一起消失，不需要补救
  }
}

onMounted(() => {
  offShow = window.aurora.banner.onShow((next) => present(next))
})

onUnmounted(() => {
  offShow?.()
  offShow = null
  clearTimers()
  clearPageTimer()
})
</script>

<template>
  <GlowBand
    v-if="layer === 'glow'"
    :active="visible"
    :mode="payload?.kind === 'progress' ? 'progress' : 'notification'"
    :progress="payload?.progress"
  />
  <BannerCard
    v-else
    :payload="payload"
    :tts-ready="ttsReady"
    :tts-max-chars="ttsMaxChars"
    :muted="preview"
    :page="pageIndex"
    :static="preview"
    @close="dismiss"
    @activate="activate"
    @pages="onPages"
    @page-request="onPageRequest"
  />
</template>

<style scoped>
/*
 * 两个窗口的页面底色都必须透明（原生窗口是 transparent: true）。
 * `overflow: hidden` 是硬要求：卡片按「窗口 = 卡片 + 24px」精确摆位，
 * 一旦出现滚动条（默认 `#app` 高度 100% + 内容超出一像素就会出），
 * 视口会比窗口少 8px —— 卡片右边 / 底部就会多留一条挡点击的透明带。
 */
:global(html),
:global(body) {
  margin: 0;
  padding: 0;
  height: 100%;
  overflow: hidden;
  background: transparent;
  background-image: none;
}
</style>
