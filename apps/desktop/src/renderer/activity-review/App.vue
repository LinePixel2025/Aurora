<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import type { ActivityReview, ChatMessageDto, ChatSessionSummary } from '@aurora/shared'
import { BookOpen, Search } from '@aurora/shared/browser'
import LiquidGlassLens from '../shared/components/LiquidGlassLens.vue'
import { useSettingsStore } from '../shared/stores.js'
import WindowCaption from '../shared/components/WindowCaption.vue'
import ZoomBadge from '../shared/components/ZoomBadge.vue'
import AppButton from '../shared/components/AppButton.vue'
import { useWindowDrag } from '../shared/composables/useWindowDrag.js'
const { dragClass, noDragClass } = useWindowDrag('activity-review')
const settings = useSettingsStore()
const liquid = computed(() => settings.settings?.appearance.liquidGlass)
const api = window.aurora.awareness
const outcomes = { silent: '保持安静', shown: '已提醒', discarded: '未投递', error: '判断失败' }
const reviews = shallowRef<ActivityReview[]>([])
const files = shallowRef<ChatSessionSummary[]>([])
const names = shallowRef(new Map<string, string>())
const messages = shallowRef<ChatMessageDto[]>([])
const selected = ref('')
const tab = ref<'activity' | 'files'>('activity')
const busy = ref(false)
const reviewing = ref(false)
const error = ref('')
const query = ref('')
const review = computed(() => reviews.value.find((item) => String(item.at) === selected.value))
const suggestion = computed(() => {
  try {
    const data = JSON.parse(review.value?.response ?? '')
    return typeof data?.suggestion === 'string' ? data.suggestion : ''
  } catch {
    return ''
  }
})
const file = computed(() => files.value.find((item) => item.id === selected.value))
const list = computed(() => {
  const rows =
    tab.value === 'activity'
      ? reviews.value.map((row) => ({
          id: String(row.at),
          title: row.memory || row.reason,
          at: row.at,
          label: outcomes[row.outcome],
        }))
      : files.value.map((item) => ({
          id: item.id,
          title: names.value.get(item.id) || item.title,
          at: Date.parse(item.updatedAt),
          label: item.running ? '分析中' : item.messageCount + ' 条消息',
        }))
  return rows.filter((row) =>
    (row.title + row.label).toLowerCase().includes(query.value.trim().toLowerCase()),
  )
})
function time(at: number | string) {
  return new Date(at).toLocaleString('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}
function pretty(value: string) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2)
  } catch {
    return value
  }
}
let token = 0
async function select(id: string) {
  const turn = ++token
  selected.value = id
  messages.value = []
  busy.value = false
  if (tab.value !== 'files' || !id) return
  busy.value = true
  const result = await window.aurora.chat.history({ sessionId: id, limit: 20 })
  if (turn !== token) return
  busy.value = false
  if (result.ok) messages.value = result.value
  else error.value = result.message
}
function change(next: 'activity' | 'files') {
  tab.value = next
  query.value = ''
  void select(list.value[0]?.id ?? '')
}
let first = true
async function refresh() {
  const [a, f, n] = await Promise.all([api.activity(), api.sessions(), api.notes({ limit: 500 })])
  error.value = ''
  if (a.ok) {
    reviews.value = a.value.reviews
    reviewing.value = a.value.reviewing
  } else error.value = a.message
  if (f.ok) files.value = f.value
  else error.value = f.message
  if (n.ok)
    names.value = new Map(
      n.value
        .filter((item) => item.ext !== 'activity')
        .map((item) => [
          'awareness-' + item.id,
          item.sourcePath.split(/[\\/]/).pop() || item.title,
        ]),
    )
  if (first && !reviews.value.length && files.value.length) tab.value = 'files'
  first = false
  await select(file.value || review.value ? selected.value : (list.value[0]?.id ?? ''))
}
let timer: ReturnType<typeof setInterval>
onMounted(() => {
  void refresh()
  window.addEventListener('focus', refresh)
  timer = setInterval(async () => {
    if (document.hidden) return
    const result = await api.activity()
    if (result.ok) {
      reviews.value = result.value.reviews
      reviewing.value = result.value.reviewing
      if (tab.value === 'activity' && !review.value) void select(list.value[0]?.id ?? '')
    }
  }, 4000)
})
onUnmounted(() => {
  clearInterval(timer)
  window.removeEventListener('focus', refresh)
})
</script>
<template>
  <div class="review-window anim-window">
    <ZoomBadge />
    <header class="glass-bar" :class="dragClass">
      <BookOpen :size="17" /><strong>后台对话</strong>
      <AppButton :class="noDragClass" size="sm" variant="ghost" @click="refresh">刷新</AppButton>
      <WindowCaption window="activity-review" />
    </header>
    <div class="workspace">
      <aside class="glass-shell rail-surface">
        <nav>
          <LiquidGlassLens v-if="liquid" />
          <button :aria-pressed="tab === 'activity'" @click="change('activity')">
            活动判断 {{ reviews.length }}</button
          ><button :aria-pressed="tab === 'files'" @click="change('files')">
            文件分析 {{ files.length }}
          </button>
        </nav>
        <label
          ><Search :size="15" /><input v-model="query" placeholder="搜索记录" aria-label="搜索记录"
        /></label>
        <div class="rows">
          <button
            v-for="row in list"
            :key="row.id"
            class="item"
            :aria-pressed="selected === row.id"
            @click="select(row.id)"
          >
            <small>{{ time(row.at) }} · {{ row.label }}</small
            ><span>{{ row.title }}</span>
          </button>
          <p v-if="!list.length">{{ query ? '没有匹配的记录' : '暂无记录' }}</p>
        </div>
        <small>{{
          tab === 'files'
            ? '最近 30 个会话 · 每个展示最新 20 条'
            : '近 30 分钟 · 最多保留 10 次判断'
        }}</small>
      </aside>
      <main :key="selected">
        <p v-if="error" role="alert">{{ error }}</p>
        <p v-if="reviewing && tab === 'activity'">正在判断当前活动…</p>
        <template v-if="review">
          <small>{{ time(review.at) }} · {{ review.model }}</small>
          <h2>{{ outcomes[review.outcome] }}</h2>
          <article v-if="suggestion" class="glass-surface reply">
            <strong>轻声建议</strong>
            <p class="reason">{{ suggestion }}</p>
          </article>
          <p class="reason">{{ review.reason }}</p>
          <p v-if="review.memory" class="saved">已记住「{{ review.memory }}」</p>
          <details class="glass-surface">
            <summary>判断请求</summary>
            <pre>{{ review.request }}</pre>
          </details>
          <details v-for="step in review.steps" :key="step.request" class="glass-surface">
            <summary>{{ step.request }}</summary>
            <pre>{{ pretty(step.result) }}</pre>
          </details>
          <details class="glass-surface" :open="review.outcome === 'error'">
            <summary>原始回复</summary>
            <pre>{{ pretty(review.response) || '未收到完整回复' }}</pre>
          </details>
        </template>
        <template v-else-if="file">
          <small>{{ time(file.updatedAt) }} · 可能包含文档原文</small>
          <h2>{{ names.get(file.id) || file.title }}</h2>
          <p v-if="!messages.length">{{ busy ? '正在读取…' : '暂无消息' }}</p>
          <article
            v-for="msg in messages"
            :key="msg.id"
            class="glass-surface"
            :class="{ reply: msg.role === 'assistant' }"
          >
            <strong>{{
              msg.role === 'user' ? '分析请求' : msg.role === 'assistant' ? '模型回复' : '系统'
            }}</strong>
            <small> · {{ time(msg.createdAt) }}</small>
            <pre>{{ pretty(msg.content) }}</pre>
          </article>
        </template>
        <div v-else class="empty">
          <BookOpen :size="32" />
          <h2>{{ tab === 'activity' ? '暂无活动判断' : '暂无文件分析对话' }}</h2>
          <p>
            {{
              tab === 'activity'
                ? '开启轻声建议后，达到切换次数时会在这里显示判断。'
                : '分析文件后，可在这里核对请求与模型回复。'
            }}
          </p>
        </div>
      </main>
    </div>
  </div>
</template>
<style scoped src="../shared/memory-window.css"></style>
