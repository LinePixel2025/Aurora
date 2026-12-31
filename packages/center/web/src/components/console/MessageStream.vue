<script setup lang="ts">
/**
 * 会话消息流（docs/07 §2.3 的消息区 + docs/12 §10）。
 *
 * 与桌面端的对齐点（逐条落地）：
 * - 用户消息右对齐胶囊气泡、助手消息左对齐纯文本块（代码块自带卡片）；
 * - 助手消息的「思考 + 工具行」收进**轨迹容器**，阅读顺序固定 思考 → 工具行 → 正文；
 * - 流式只在末尾加光标（父级 `::after`，不对每条 delta 重放进场动画）；
 * - 自动折叠状态机与桌面同款：收尾（streaming 边沿）折叠过程、用户点开就保持点开；
 * - Markdown 走共享渲染器（`@aurora/shared/browser`），按消息缓存、代码块复制走容器
 *   事件委托（`v-html` 的节点绑不了事件）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ChatDisplayImage } from '@aurora/shared'
import type { ChatItem, ClientEntry, SessionState } from '../../state'
import { showNotice, synthesizeSpeech } from '../../state'
import {
  ICON_CHECK,
  ICON_COPY,
  createChartHydrator,
  groupAgentTurns,
  renderMarkdown,
  runTtsPipeline,
  selectFinalAssistant,
  splitTtsText,
  type ChartHydrator,
} from '@aurora/shared/browser'
import { Volume2 } from '@aurora/shared/browser'
import AgentTrace from './AgentTrace.vue'
import AgentToolRow from './AgentToolRow.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import JobCard from './JobCard.vue'
import SubagentCard from './SubagentCard.vue'
import AskCard from './AskCard.vue'
import DisplayImageGallery from './DisplayImageGallery.vue'

const props = defineProps<{
  session: SessionState
  entry: ClientEntry
  /** 是否处于吸底跟随态（父级由 useStickToBottom 提供，用于「回到底部」胶囊） */
  following: boolean
}>()

const emit = defineEmits<{ jumpLatest: [] }>()

/**
 * 流内提问卡的秒级心跳（本轮）：倒计时只在**未结算**的卡上显示，但没有心跳就永远是
 * 打开那一刻的读数。一张心跳服务本会话里所有提问卡（与待办栏同款做法）。
 */
const now = ref(Date.now())
let askTimer: number | undefined
onMounted(() => {
  askTimer = window.setInterval(() => {
    now.value = Date.now()
  }, 1000)
})
onBeforeUnmount(() => {
  if (askTimer !== undefined) window.clearInterval(askTimer)
})

/** 卡片自己结算后无需额外处理：state 已更新（流内条目原地切成只读），这里只做一次滚动跟随 */
function onAskResolved(): void {
  emit('jumpLatest')
}

/**
 * 轨迹展开状态：用户主动点开的**保持点开**；收尾时折叠（历史条目默认折叠）。
 *
 * ⚠️ 两个集合必须放进 `ref` 里 —— 普通 `new Set()` **不是响应式**的，`add` / `delete`
 * 不会触发重渲染：点轨迹头时状态变了、界面不动（用户报的「无法展开 Agent 折叠起来的对话」
 * 就是这个）。`ref` 会把对象值包成 reactive，集合的 `has/add/delete` 都会被追踪；
 * 渲染函数里读的是 `.value.has(...)`，所以依赖建立得起来。
 */
const userOpened = ref(new Set<string>())
const folded = ref(new Set<string>())
const seen = new Set<string>()

function traceOpen(item: ChatItem): boolean {
  const group = groupForFinal(item)
  if (group === undefined) return userOpened.value.has(item.id) || !folded.value.has(item.id)
  if (
    userOpened.value.has(group.key) ||
    group.messages.some((message) => userOpened.value.has(message.id))
  ) {
    return true
  }
  return false
}

function toggleTrace(item: ChatItem): void {
  const group = groupForFinal(item)
  if (group !== undefined) {
    if (traceOpen(item)) {
      userOpened.value.delete(group.key)
      for (const message of group.messages) userOpened.value.delete(message.id)
      folded.value.add(group.key)
    } else {
      userOpened.value.add(group.key)
      folded.value.delete(group.key)
    }
    return
  }
  if (traceOpen(item)) {
    userOpened.value.delete(item.id)
    folded.value.add(item.id)
  } else {
    userOpened.value.add(item.id)
    folded.value.delete(item.id)
  }
}

/** 一条助手消息的图片区：聚合成功工具行里的无路径元数据，按 id 去重。 */
function displayImagesOf(item: ChatItem): ChatDisplayImage[] {
  const images: ChatDisplayImage[] = []
  const seen = new Set<string>()
  for (const tool of item.tools) {
    if (tool.state !== 'success' || tool.displayImages === undefined) continue
    for (const image of tool.displayImages) {
      if (seen.has(image.id)) continue
      seen.add(image.id)
      images.push(image)
    }
  }
  return images
}

interface AssistantTurnGroup {
  key: string
  requestId?: string
  messages: ChatItem[]
  final: ChatItem
  startedAt?: number
  endedAt?: number
  isLast: boolean
}

function latestTurnGroupable(): boolean {
  if (props.session.pending) return false
  let lastUserIndex = -1
  for (let index = props.session.items.length - 1; index >= 0; index -= 1) {
    if (props.session.items[index]?.kind === 'user') {
      lastUserIndex = index
      break
    }
  }
  const tail = props.session.items.slice(lastUserIndex + 1)
  if (tail.some((item) => item.kind === 'error')) return false
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const item = tail[index]
    if (item?.kind === 'job') return item.job?.status === 'done'
  }
  return true
}

const assistantTurnGroups = computed<AssistantTurnGroup[]>(() => {
  const candidates: Array<{
    key: string
    requestId?: string
    messages: ChatItem[]
    startedAt?: number
    endedAt?: number
  }> = []
  let previousUser: ChatItem | undefined

  for (const row of groupAgentTurns(props.session.items)) {
    if (row.kind === 'message') {
      if (row.message.kind === 'user') previousUser = row.message
      continue
    }
    const requestId = row.requestId
    const userMatches =
      previousUser !== undefined &&
      ((requestId === undefined && previousUser.requestId === undefined) ||
        (requestId !== undefined && previousUser.requestId === requestId))
    const first = row.messages[0]
    candidates.push({
      key: row.key,
      ...(requestId === undefined ? {} : { requestId }),
      messages: [...row.messages],
      ...(userMatches
        ? { startedAt: previousUser?.createdAt }
        : { startedAt: first?.startedAt ?? first?.createdAt }),
      endedAt:
        row.messages[row.messages.length - 1]?.endedAt ??
        row.messages[row.messages.length - 1]?.startedAt ??
        row.messages[row.messages.length - 1]?.createdAt,
    })
  }

  const groups: AssistantTurnGroup[] = []
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]
    if (candidate === undefined) continue
    if (props.session.pending && index === candidates.length - 1) continue
    const final = selectFinalAssistant(candidate.messages)
    if (final === undefined) continue
    groups.push({
      ...candidate,
      final,
      endedAt: final.endedAt ?? final.startedAt ?? final.createdAt,
      isLast: index === candidates.length - 1,
    })
  }
  return groups
})

const groupedFinalById = computed<Map<string, AssistantTurnGroup>>(() => {
  const grouped = new Map<string, AssistantTurnGroup>()
  for (const group of assistantTurnGroups.value) {
    if (group.isLast && !latestTurnGroupable()) continue
    grouped.set(group.final.id, group)
  }
  return grouped
})

const groupedWorkIds = computed<Set<string>>(() => {
  const ids = new Set<string>()
  for (const group of groupedFinalById.value.values()) {
    for (const item of group.messages) {
      if (item.id !== group.final.id) ids.add(item.id)
    }
  }
  return ids
})

function groupForFinal(item: ChatItem): AssistantTurnGroup | undefined {
  return groupedFinalById.value.get(item.id)
}

function isGroupedWorkItem(item: ChatItem): boolean {
  return groupedWorkIds.value.has(item.id)
}

function traceMessagesOf(item: ChatItem): ChatItem[] {
  return groupForFinal(item)?.messages ?? [item]
}

function traceFinalIdOf(item: ChatItem): string | undefined {
  return groupForFinal(item)?.final.id
}

function isWorkText(detail: ChatItem, finalItem: ChatItem): boolean {
  const finalId = traceFinalIdOf(finalItem)
  return finalId !== undefined && detail.id !== finalId && detail.content !== ''
}

function traceStepsOf(item: ChatItem): number {
  const messages = traceMessagesOf(item)
  const calls = new Set<string>()
  for (const message of messages) {
    for (const tool of message.tools) calls.add(tool.id)
  }
  return calls.size
}

function traceFailedOf(item: ChatItem): number {
  return traceMessagesOf(item).reduce((total, message) => total + failedCount(message), 0)
}

function traceSpanOf(item: ChatItem): { startedAt?: number; endedAt?: number } {
  const group = groupForFinal(item)
  if (group === undefined) return { startedAt: item.startedAt, endedAt: item.endedAt }
  return { startedAt: group.startedAt, endedAt: group.endedAt }
}

function displayImagesForItem(item: ChatItem): ChatDisplayImage[] {
  const group = groupForFinal(item)
  if (group === undefined) return displayImagesOf(item)
  const images: ChatDisplayImage[] = []
  const seen = new Set<string>()
  for (const message of group.messages) {
    for (const image of displayImagesOf(message)) {
      if (seen.has(image.id)) continue
      seen.add(image.id)
      images.push(image)
    }
  }
  return images
}

/* 收尾折叠：助手消息从流式转为已收尾时收起过程；用户点开过的保持点开。
   历史回放条目（streaming 恒为 false）第一次被看到时就归入折叠。

   ⚠️ 判据必须是 `streaming` 的**边沿**，所以这里 watch 一个由它派生的签名字符串：
   事件聚合是**原地**改 `item.streaming`（不换数组、不换条目对象），watch 数组引用
   在 done 事件上根本不会触发 —— 实测症状是「答完了轨迹还大开着」（harness 的
   trace-collapsed 场景）。用 computed 读 `streaming` 才会建立真正的依赖。 */
const foldSignature = computed(() =>
  props.session.items
    .filter((item) => item.kind === 'assistant')
    .map((item) => `${item.id}:${item.streaming === true ? '1' : '0'}`)
    .join('|'),
)

function applyFoldState(): void {
  for (const item of props.session.items) {
    if (item.kind !== 'assistant') continue
    if (!seen.has(item.id)) {
      seen.add(item.id)
      if (item.streaming !== true) folded.value.add(item.id)
      continue
    }
    if (item.streaming === true) folded.value.delete(item.id)
    else folded.value.add(item.id)
  }
}

watch(foldSignature, applyFoldState, { immediate: true })

/**
 * 第二条折叠入口：**本轮收尾**（`session.pending` 由 true → false）时再折一次。
 *
 * 为什么需要它：上面那条看的是"每条消息 streaming 的边沿"，而事件是分帧到达的 ——
 * 增量极密时 watcher 可能只在"已经是 false"的那一刻被调度到，"流式期间观察到 true"
 * 这个边沿压根没出现过，收尾就不折叠（harness 里用一次性灌四条事件的场景实测到）。
 * `session.pending` 的收尾边沿与本轮消息条数无关，一定发生，用它兜住。
 * 用户手动点开过的消息不受影响（`traceOpen` 里 userOpened 优先）。
 */
watch(
  () => props.session.pending,
  (pending) => {
    if (pending) return
    for (const item of props.session.items) {
      if (item.kind !== 'assistant' || item.streaming === true) continue
      seen.add(item.id)
      folded.value.add(item.id)
    }
  },
)

/* ── Markdown：按消息缓存（内容变了才重新解析）；图表由共享水合器接管 ── */
const contentCache = new WeakMap<ChatItem, { content: string; html: string }>()
const reasoningCache = new WeakMap<ChatItem, { content: string; html: string }>()

function htmlOf(item: ChatItem, field: 'content' | 'reasoning'): string {
  const source = field === 'content' ? item.content : (item.reasoning ?? '')
  if (source === '') return ''
  const cached = field === 'content' ? contentCache.get(item) : reasoningCache.get(item)
  if (cached !== undefined && cached.content === source) return cached.html
  const html = renderMarkdown(source)
  const value = { content: source, html }
  if (field === 'content') contentCache.set(item, value)
  else reasoningCache.set(item, value)
  return html
}

/* ── 代码块复制：容器事件委托（v-html 节点绑不了事件） ── */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 非安全上下文 / 权限被拒：走 execCommand 回落
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

function onContentClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const button = target?.closest('.code-copy')
  if (!(button instanceof HTMLElement)) return
  const code = button.parentElement?.querySelector('code')?.textContent ?? ''
  void copyText(code).then((ok) => {
    if (!ok) {
      showNotice('复制失败：当前环境不允许访问剪贴板')
      return
    }
    const label = button.querySelector('.code-copy-label')
    const svg = button.querySelector('svg')
    const original = label?.textContent ?? '复制'
    button.classList.add('copied')
    if (label) label.textContent = '已复制'
    if (svg) svg.outerHTML = ICON_CHECK
    window.setTimeout(() => {
      button.classList.remove('copied')
      if (label) label.textContent = original
      const check = button.querySelector('svg')
      if (check) check.outerHTML = ICON_COPY
    }, 1400)
  })
}

/* ── 图表水合（KaTeX / mermaid / echarts，共享渲染器懒加载） ── */
const streamEl = ref<HTMLElement | null>(null)
let hydrator: ChartHydrator | null = null

function currentTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

watch(
  streamEl,
  (el) => {
    hydrator?.dispose()
    hydrator = el === null ? null : createChartHydrator(el, { theme: currentTheme })
  },
  { flush: 'post' },
)

onBeforeUnmount(() => {
  hydrator?.dispose()
  releaseAudio()
})

/* ── 朗读（TTS 中转，docs/12 §6.4）：按客户端语音能力位门控 ── */
const ttsReady = computed(() => props.entry.status?.voice?.tts === true)
const speakingId = ref('')
const synthesizingId = ref('')
let audio: HTMLAudioElement | null = null
let audioUrl = ''
/** 朗读换代令牌：停止 / 换消息让在途中转回包作废（与桌面 useTts 同款） */
let ttsToken = 0
/** 在途播放的结算器：stop 时以「正常结束」resolve play Promise，管线随后见取消即返回 */
let settlePlayback: ((error?: Error) => void) | null = null

function releaseAudio(): void {
  const settle = settlePlayback
  settlePlayback = null
  audio?.pause()
  audio = null
  if (audioUrl !== '') {
    URL.revokeObjectURL(audioUrl)
    audioUrl = ''
  }
  settle?.()
}

function stopSpeak(): void {
  ttsToken += 1
  releaseAudio()
  speakingId.value = ''
  synthesizingId.value = ''
}

/**
 * 分块边播边取（桌面 v43 / docs/06 §13.8，与桌面共用同一份纯管线）：
 * 清洗 + 分块后**每块一条 `tts.synthesize` 中转命令**，首块合成完即开播、
 * 播放期间预取下一块。命令形状不变（hub / connector 零改动）。
 * 总量上限按默认 2000：网页端读不到客户端的 `tts.maxChars`，
 * 客户端主进程对每条请求还有同名截断兜底。
 */
async function speak(item: ChatItem): Promise<void> {
  if (speakingId.value === item.id || synthesizingId.value === item.id) {
    stopSpeak()
    return
  }
  stopSpeak()
  const current = ++ttsToken
  const chunks = splitTtsText(item.content, { maxChars: 2000 })
  if (chunks.length === 0) return
  synthesizingId.value = item.id
  const clientId = props.entry.client.clientId
  try {
    await runTtsPipeline(
      chunks,
      {
        synthesize: async (text) => {
          const { audioBase64, mimeType } = await synthesizeSpeech(clientId, text)
          if (audioBase64 === '') throw new Error('客户端没有回传音频数据')
          return { audioBase64, mimeType }
        },
        play: (chunk, onStarted) =>
          new Promise<void>((resolve, reject) => {
            const binary = atob(chunk.audioBase64)
            const bytes = new Uint8Array(binary.length)
            for (let index = 0; index < binary.length; index += 1) {
              bytes[index] = binary.charCodeAt(index)
            }
            audioUrl = URL.createObjectURL(new Blob([bytes], { type: chunk.mimeType }))
            const element = new Audio(audioUrl)
            audio = element
            let settled = false
            const settle = (error?: Error): void => {
              if (settled) return
              settled = true
              if (settlePlayback === settle) settlePlayback = null
              element.onended = null
              element.onerror = null
              releaseAudio()
              if (error !== undefined) reject(error)
              else resolve()
            }
            settlePlayback = settle
            element.onended = () => settle()
            element.onerror = () => settle(new Error('朗读播放失败（浏览器可能阻止了自动播放）'))
            element.play().then(
              () => {
                if (!settled) onStarted?.()
              },
              (cause: unknown) =>
                settle(
                  cause instanceof Error
                    ? cause
                    : new Error('朗读播放失败（浏览器可能阻止了自动播放）'),
                ),
            )
          }),
        stop: releaseAudio,
      },
      () => current !== ttsToken,
      {
        onFirstPlay: () => {
          if (current !== ttsToken) return
          synthesizingId.value = ''
          speakingId.value = item.id
        },
      },
    )
  } catch (error) {
    if (current !== ttsToken) return
    stopSpeak()
    showNotice(`朗读失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    if (current === ttsToken) {
      speakingId.value = ''
      synthesizingId.value = ''
    }
  }
}

/* ── 展示辅助 ── */
const failedCount = (item: ChatItem): number =>
  item.tools.filter((tool) => tool.state === 'error').length

const showLoading = computed(() => {
  const hasStreamingAssistant = props.session.items.some(
    (item) => item.kind === 'assistant' && item.streaming === true,
  )
  return props.session.pending && !hasStreamingAssistant
})

/**
 * 「整表替换」窗口（切会话 / 历史回放）：这一段里**关掉**进出场动画。
 *
 * `<TransitionGroup name="rise">` 的 leave 只改 opacity / transform，被换掉的条目在
 * `--dur-base` 内仍然占位，而新条目同时进场 —— 列表高度瞬时接近翻倍、滚动条跟着跳两次。
 * 整表替换本来就是「内容整体换掉」，不该有「一条条浮现」的语义；流式追加**不换**数组引用，
 * 因此逐条进场只在真正新增时发生（与桌面端 `MessageList` 的 `swapping` 同款策略）。
 *
 * 关的是**一段短窗口**（80ms）而不是只关一帧：历史回放是一串事件分几拍落地的
 * （用户消息 / 助手消息 / 工具行各自一个 patch），只关一帧的话从第二拍起又放动画，
 * 于是旧条目还在离开、新条目已经开始浮起。
 */
const swapping = ref(false)
let swapTimer: number | undefined

function markSwapping(): void {
  swapping.value = true
  if (swapTimer !== undefined) window.clearTimeout(swapTimer)
  swapTimer = window.setTimeout(() => {
    swapping.value = false
    swapTimer = undefined
  }, 80)
}

watch(() => props.session.items, markSwapping)
watch(() => props.session.sessionId, markSwapping)

onBeforeUnmount(() => {
  if (swapTimer !== undefined) window.clearTimeout(swapTimer)
})
</script>

<template>
  <div
    ref="streamEl"
    class="stream"
    data-field="chat.messages"
    aria-live="polite"
    @click="onContentClick"
  >
    <p v-if="session.items.length === 0 && !session.pending" class="empty">
      这个远程会话还是空的。在下面输入一句话，Agent 会在客户端上执行并把过程实时回传到这里。
    </p>

    <!--
      条目进场：`rise`（共享预设）+ `:css="!swapping"`（整表替换的那一段关掉动画，见脚本注释）。
      `tag="div"` 的包装元素自己扛下原来的列布局 —— 包装元素是 `TransitionGroup` 必须的，
      不把 `.stream` 的 flex/间距挪一份到这里，所有条目就会挤成无间距的一摞。
    -->
    <TransitionGroup
      name="rise"
      tag="div"
      class="stream-items"
      :css="!swapping && session.items.length < 120"
    >
      <template v-for="item in session.items" :key="item.id">
        <template v-if="!isGroupedWorkItem(item)">
          <!-- 用户消息：刊物里的「读者来信」块 —— 右对齐细线方卡 + 眉题 -->
          <div v-if="item.kind === 'user'" class="row r-user" data-field="chat.user-message">
            <span class="letter-kicker ed-eyebrow">读者来信</span>
            <div class="bubble">{{ item.content }}</div>
          </div>

          <!-- 错误条 -->
          <div v-else-if="item.kind === 'error'" class="row r-error" data-field="chat.error">
            <div class="error-box">
              <strong>出错了</strong>
              <span>{{ item.content }}</span>
              <span v-if="item.code" class="code">{{ item.code }}</span>
            </div>
          </div>

          <!-- 提问卡（本轮，docs/12 §5）：跟消息一起排；结算后原地变成只读卡（留痕） -->
          <AskCard
            v-else-if="item.kind === 'ask' && item.ask"
            :ask="item.ask"
            :client-id="session.clientId"
            :session-id="session.sessionId"
            :remaining-ms="item.ask.expiresAt - now"
            @resolved="onAskResolved"
          />

          <!-- 任务清单卡（暂停任务在对端声明能力时可远程续跑；否则只给回桌面的提示） -->
          <JobCard
            v-else-if="item.kind === 'job' && item.job"
            :job="item.job"
            :client-id="session.clientId"
            :session-id="session.sessionId"
            :session="session"
            :status="entry.status"
            :online="entry.client.online"
            :session-running="session.pending"
          />

          <!-- 子代理卡（没有配套工具行时的回落渲染） -->
          <SubagentCard
            v-else-if="item.kind === 'subagent' && item.subagent"
            :snapshot="item.subagent"
          />

          <!-- 助手消息：轨迹容器（思考 → 工具行） + 正文 -->
          <div v-else-if="item.kind === 'assistant'" class="row r-assistant">
            <div class="assistant-body">
              <AgentTrace
                v-if="
                  traceMessagesOf(item).some(
                    (message) => message.tools.length > 0 || (message.reasoning ?? '') !== '',
                  )
                "
                :steps="traceStepsOf(item)"
                :failed="traceFailedOf(item)"
                :running="item.streaming === true && groupForFinal(item) === undefined"
                :started-at="traceSpanOf(item).startedAt"
                :ended-at="traceSpanOf(item).endedAt"
                :open="traceOpen(item)"
                @toggle="toggleTrace(item)"
              >
                <template v-for="detail in traceMessagesOf(item)" :key="detail.id">
                  <ThinkingBlock
                    v-if="(detail.reasoning ?? '') !== ''"
                    :reasoning="detail.reasoning ?? ''"
                    :streaming="detail.streaming === true"
                    :last-at="detail.reasoningAt"
                  />
                  <!-- 工具行在一轮里逐个出现，走 `tool` 预设分行错峰（见本文件样式末尾） -->
                  <TransitionGroup
                    v-if="detail.tools.length > 0"
                    name="tool"
                    tag="div"
                    class="tools"
                    :css="!swapping"
                  >
                    <AgentToolRow v-for="tool in detail.tools" :key="tool.id" :tool="tool" />
                  </TransitionGroup>
                  <!-- 工作期间的中间正文也属于过程；最终结论只在外层渲染一次。 -->
                  <!-- eslint-disable vue/no-v-html -->
                  <div
                    v-if="isWorkText(detail, item)"
                    class="md work-message"
                    v-html="htmlOf(detail, 'content')"
                  />
                  <!-- eslint-enable vue/no-v-html -->
                </template>
              </AgentTrace>

              <!-- Markdown 的唯一出口：渲染器 `html:false` 先转义再套白名单标记，链接 scheme
                 走 validateLink（javascript: 拒绝）—— 与桌面端同一条安全基线 -->
              <!-- eslint-disable-next-line vue/no-v-html -->
              <div class="md" data-field="chat.markdown" v-html="htmlOf(item, 'content')" />
              <DisplayImageGallery
                v-if="
                  displayImagesForItem(item).length > 0 &&
                  (!item.streaming || groupForFinal(item) !== undefined)
                "
                :images="displayImagesForItem(item)"
                :client-id="session.clientId"
                :session-id="session.sessionId"
              />

              <div class="msg-foot">
                <span v-if="item.streaming" class="streaming-caret" aria-hidden="true" />
                <button
                  v-else-if="ttsReady && item.content.trim() !== ''"
                  type="button"
                  class="speak-btn"
                  :class="{ active: speakingId === item.id }"
                  :data-action="speakingId === item.id ? 'stop-speak' : 'speak-message'"
                  @click="speak(item)"
                >
                  <Volume2 :size="13" :stroke-width="1.7" aria-hidden="true" />
                  {{
                    synthesizingId === item.id
                      ? '合成中…'
                      : speakingId === item.id
                        ? '停止'
                        : '朗读'
                  }}
                </button>
              </div>
            </div>
          </div>
        </template>
      </template>
    </TransitionGroup>

    <div v-if="showLoading" class="pending-row" data-field="chat.pending">
      <!-- 三点等待用共享的 `aurora-typing-bounce`（与桌面端同一枚关键帧），
           比转圈更贴合「模型正在吐字」的语义；错峰的延迟写成令牌的倍数，
           `prefers-reduced-motion` 压时长时跟着一起缩。 -->
      <span class="typing" aria-hidden="true"><i /><i /><i /></span>
      正在生成…
    </div>

    <!-- 「回到最新」只做淡入淡出：位置由 sticky 决定，位移会溢出到消息之上 -->
    <Transition name="fade">
      <button
        v-if="!following && session.items.length > 0"
        type="button"
        class="jump-latest glass-panel"
        data-action="chat.jump-latest"
        @click="emit('jumpLatest')"
      >
        回到最新
      </button>
    </Transition>
  </div>
</template>

<style scoped>
.stream {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4) 0 var(--space-6);
}

/*
 * `TransitionGroup` 的包装元素：条目自己的列布局（原来挂在 `.stream` 上的那份）
 * 必须跟着挪进来 —— 包装元素是块级元素，不留这一份的话所有条目会失去间距。
 */
.stream-items {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.stream-items > * {
  contain: layout paint style;
}

.empty {
  margin: var(--space-6) auto;
  max-width: var(--ed-measure);
  color: var(--text-muted);
  font-size: var(--text-sm);
  line-height: 1.9;
  text-align: center;
}

.row {
  display: flex;
  gap: var(--space-2);
  align-items: flex-start;
}

/* 读者来信：右对齐、眉题在上，卡片是细线方框（半径 14px 保住「气泡」的圆润手感） */
.r-user {
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.letter-kicker {
  color: var(--text-muted);
  font-size: 9.5px;
  letter-spacing: 0.24em;
}

.r-user .bubble {
  max-width: 78%;
  padding: 10px 14px;
  border: 1px solid var(--ed-rule-strong);
  border-radius: 14px;
  background: var(--ed-paper-raised);
  color: var(--text-primary);
  font-size: 14.5px;
  line-height: 1.8;
  white-space: pre-wrap;
  word-break: break-word;
}

.r-error .error-box {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border: 1px solid var(--danger-border);
  border-radius: 2px;
  background: var(--error-fill);
  color: var(--error-text);
  font-size: var(--text-sm);
}

.r-error .code {
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

/* 正文：宽行距的刊物排版（中文 1.85 倍行高 + 略大的字号更好读） */
.assistant-body {
  min-width: 0;
  flex: 1 1 auto;
  font-size: 14.5px;
  line-height: 1.85;
  color: var(--text-primary);
  word-break: break-word;
}

/*
 * Markdown 正文细线化（`v-html` 的节点在 scoped 外，只能 `:deep`）：
 * 标题走衬线、引用块做朱砂细线引文、代码块 / 表格收窄圆角与细线。
 */
.md :deep(.md-h) {
  font-family: var(--font-display);
  letter-spacing: -0.01em;
}

.md :deep(.md-quote) {
  margin: var(--space-2) 0;
  padding: 2px 14px;
  border-left: 2px solid var(--center-signal);
  color: var(--text-secondary);
  font-family: var(--font-display);
  font-style: italic;
}

.md :deep(.md-code) {
  border-radius: 3px;
  border-color: var(--ed-rule);
}

.md :deep(.md-hr) {
  border-top: 1px solid var(--ed-rule-strong);
}

.md :deep(.md-table) {
  font-size: 12.5px;
}

.md :deep(.md-table th) {
  font-family: var(--font-display);
  font-style: italic;
  font-weight: 500;
  letter-spacing: 0.03em;
}

.md :deep(.md-link) {
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}

/*
 * 请求级折叠展开后的中间正文：沿用轨迹左缘时间线的缩进与节点语言。
 * 最终结论位于折叠体之外，始终可见。
 */
.work-message {
  position: relative;
  padding: 4px 0 var(--space-2) 20px;
  color: var(--text-secondary);
}

.work-message::before {
  content: '';
  position: absolute;
  left: 4px;
  top: 10.5px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ed-rule-strong);
  box-shadow: 0 0 0 3px var(--ed-paper);
}

.work-message > :first-child {
  margin-top: 0;
}

.work-message > :last-child {
  margin-bottom: 0;
}

.msg-foot {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 20px;
  margin-top: 10px;
}

/* 流式光标：朱砂细条（形状来自共享 `.streaming-caret`，这里只换颜色） */
.streaming-caret {
  background: var(--center-signal);
}

.speak-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  padding: 0 9px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: transparent;
  color: var(--text-muted);
  font-size: 10.5px;
  letter-spacing: 0.06em;
  cursor: pointer;
  transition:
    background var(--transition-fast),
    color var(--transition-fast),
    border-color var(--transition-fast);
}

.speak-btn:hover {
  border-color: var(--ed-rule-strong);
  color: var(--text-secondary);
}

.speak-btn.active {
  border-color: var(--center-signal);
  color: var(--accent-text);
}

.pending-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text-muted);
  font-size: var(--text-sm);
}

/* 三点等待：形状与节奏与桌面端 `.typing` 逐字一致（同一份 `aurora-typing-bounce`） */
.typing {
  display: inline-flex;
  gap: 4px;
}

.typing i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--center-signal);
  animation: aurora-typing-bounce var(--dur-bounce) infinite ease-in-out;
}

/* 延迟写成 `--dur-bounce` 的倍数：reduced-motion 把时长压到 1ms 时错峰也一并消失 */
.typing i:nth-child(2) {
  animation-delay: calc(var(--dur-bounce) * 0.15);
}

.typing i:nth-child(3) {
  animation-delay: calc(var(--dur-bounce) * 0.3);
}

.jump-latest {
  position: sticky;
  bottom: var(--space-2);
  align-self: center;
  min-height: var(--control-h-sm);
  padding: 0 var(--space-3);
  border: 1px solid var(--ed-rule-strong);
  border-radius: var(--radius-pill);
  background: var(--ed-paper-raised);
  color: var(--text-secondary);
  font-size: 11.5px;
  letter-spacing: 0.04em;
  cursor: pointer;
  box-shadow: var(--shadow-2);
  transition:
    background var(--transition-fast),
    color var(--transition-fast),
    border-color var(--transition-fast);
}

.jump-latest:hover {
  border-color: var(--center-signal);
  color: var(--text-primary);
}

/* ── 工具行进场（TransitionGroup name="tool"）──
   同一轮里工具行是逐个出现的：轻微上浮 + 淡入，比条目自身的 `rise` 更短更轻
   （一轮可能连着长出好几行，动作太重整个消息区会像在跳）。
   theme.css 没有 `tool-*` 预设，按桌面端 `MessageList.vue` 的定义在本地 scoped 里补一份。 */
.tool-enter-active {
  transition:
    opacity var(--dur-base) var(--ease-standard),
    transform var(--dur-base) var(--ease-spring);
}

.tool-leave-active {
  transition:
    opacity var(--dur-fast) var(--ease-standard),
    transform var(--dur-fast) var(--ease-standard);
}

.tool-enter-from {
  opacity: 0;
  transform: translateY(6px) scale(0.985);
}

.tool-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

/*
 * 同一批行错开 40ms 出现（第 2 / 3 / 4 行起）。
 * 必须挂在 enter / leave 的 active 类下：`transition-delay` 是**常驻生效**的，
 * 只写 `.tool-card:nth-child(2)` 会让这一行此后任何过渡都晚 40ms 起步（误伤别的动效）。
 * 选择器按子组件根节点（`.tool-card`）匹配：scoped 的 `[data-v]` 与子组件根上的父 scope id
 * 会同时命中，用法与桌面端那份一致。
 */
.tools > .tool-card:nth-child(2).tool-enter-active,
.tools > .tool-card:nth-child(2).tool-leave-active {
  transition-delay: 40ms;
}

.tools > .tool-card:nth-child(3).tool-enter-active,
.tools > .tool-card:nth-child(3).tool-leave-active {
  transition-delay: 80ms;
}

.tools > .tool-card:nth-child(n + 4).tool-enter-active,
.tools > .tool-card:nth-child(n + 4).tool-leave-active {
  transition-delay: 120ms;
}
</style>
