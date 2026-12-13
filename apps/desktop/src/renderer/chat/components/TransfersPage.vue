<script setup lang="ts">
/**
 * 文件传输页（docs/12 §5）：本机成功上传到 Center、以及从 Center 接收的文件账本。
 *
 * 主区独立 view，不切换会话。左侧按方向筛选 / 搜索，右侧固定详情；窄主区下详情
 * 自动落到列表下方。文件操作只把记录 id 交给主进程，渲染层不直接打开任意路径。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { CenterFileTransferDirection, CenterFileTransferRecord } from '@aurora/shared'
import AppButton from '../../shared/components/AppButton.vue'
import AppTooltip from '../../shared/components/AppTooltip.vue'
import {
  ArrowDown,
  ArrowDownUp,
  ArrowLeft,
  ArrowUp,
  Copy,
  ExternalLink,
  FileDown,
  FileText,
  FolderOpen,
  Info,
  RotateCw,
  Search,
  TriangleAlert,
} from '@aurora/shared/browser'

const emit = defineEmits<{
  (event: 'back'): void
}>()

type DirectionFilter = 'all' | CenterFileTransferDirection

const records = ref<CenterFileTransferRecord[]>([])
const activeDirection = ref<DirectionFilter>('all')
const query = ref('')
const selectedId = ref('')
const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
let offChanged: (() => void) | null = null
let noticeTimer: number | null = null

const filtered = computed(() => {
  const needle = query.value.trim().toLocaleLowerCase('zh-CN')
  return records.value.filter((record) => {
    if (activeDirection.value !== 'all' && record.direction !== activeDirection.value) return false
    if (needle === '') return true
    return [record.name, record.fileId ?? '', record.note ?? ''].some((value) =>
      value.toLocaleLowerCase('zh-CN').includes(needle),
    )
  })
})

const selected = computed(
  () =>
    filtered.value.find((record) => record.id === selectedId.value) ?? filtered.value[0] ?? null,
)

const counts = computed(() => {
  let uploaded = 0
  let downloaded = 0
  for (const record of records.value) {
    if (record.direction === 'upload') uploaded += 1
    else downloaded += 1
  }
  return { all: records.value.length, uploaded, downloaded }
})

const totalSize = computed(() => records.value.reduce((sum, record) => sum + record.size, 0))

onMounted(() => {
  void refresh()
  offChanged = window.aurora.center.onTransfersChanged((record) => {
    // null = 账本被清空（插件 ctx.transfer.clear()）：没有可高亮的记录
    selectedId.value = record?.id ?? ''
    void refresh()
  })
})

onUnmounted(() => {
  offChanged?.()
  if (noticeTimer !== null) window.clearTimeout(noticeTimer)
})

async function refresh(): Promise<void> {
  loading.value = true
  error.value = null
  const result = await window.aurora.center.transfers()
  if (result.ok) {
    records.value = result.value.items
  } else {
    error.value = result.message
  }
  loading.value = false
}

function flash(message: string): void {
  notice.value = message
  if (noticeTimer !== null) window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => {
    notice.value = null
    noticeTimer = null
  }, 3200)
}

async function openSelected(mode: 'default' | 'reveal'): Promise<void> {
  const record = selected.value
  if (record === null) return
  error.value = null
  const result = await window.aurora.center.openTransfer({ id: record.id, mode })
  if (!result.ok) {
    error.value = result.message
    return
  }
  flash(mode === 'reveal' ? '已在资源管理器中定位' : '已打开文件')
}

async function copyFileId(): Promise<void> {
  const fileId = selected.value?.fileId
  if (fileId === undefined || fileId === '') return
  try {
    await navigator.clipboard.writeText(fileId)
    flash('已复制 file ID')
  } catch {
    error.value = '复制失败，请手动选择文本'
  }
}

function selectDirection(direction: DirectionFilter): void {
  activeDirection.value = direction
  selectedId.value = ''
}

function directionLabel(record: CenterFileTransferRecord): string {
  if (record.direction === 'upload') return '发送到 Center'
  return record.transport === 'lan' ? '局域网接收' : 'Center 接收'
}

function transportLabel(record: CenterFileTransferRecord): string {
  if (record.direction === 'upload') return 'Center 上传'
  return record.transport === 'lan' ? '局域网直传' : 'Center 中转'
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits)} ${units[unit]}`
}

function formatTime(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return value
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

function relativeTime(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return value
  const diff = date.getTime() - Date.now()
  const abs = Math.abs(diff)
  if (abs < 60_000) return diff <= 0 ? '刚刚' : '稍后'
  const formatter = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' })
  if (abs < 3_600_000) return formatter.format(Math.round(diff / 60_000), 'minute')
  if (abs < 86_400_000) return formatter.format(Math.round(diff / 3_600_000), 'hour')
  return formatter.format(Math.round(diff / 86_400_000), 'day')
}
</script>

<template>
  <section class="transfer-page" data-field="chat.transfers-page">
    <header class="page-head">
      <ArrowDownUp :size="16" :stroke-width="1.7" aria-hidden="true" class="head-icon" />
      <h2 class="page-title">文件传输</h2>
      <AppTooltip text="这里只记录成功发送到 Center 或从 Center 接收的文件；文件正文不会写入历史。">
        <button type="button" class="hint-dot" aria-label="文件传输说明">
          <Info :size="13" :stroke-width="1.8" aria-hidden="true" />
        </button>
      </AppTooltip>
      <span class="grow" />
      <button
        type="button"
        class="icon-btn press"
        title="刷新传输记录"
        aria-label="刷新传输记录"
        @click="refresh"
      >
        <RotateCw :size="14" :stroke-width="1.7" aria-hidden="true" />
      </button>
      <AppTooltip text="返回对话" placement="bottom">
        <button
          type="button"
          class="icon-btn press"
          data-action="transfers-back"
          aria-label="返回对话"
          @click="emit('back')"
        >
          <ArrowLeft :size="15" :stroke-width="1.7" aria-hidden="true" />
        </button>
      </AppTooltip>
    </header>

    <p v-if="error !== null" class="feedback error" role="alert">
      <TriangleAlert :size="13" :stroke-width="1.8" aria-hidden="true" />
      {{ error }}
    </p>
    <p v-if="notice !== null" class="feedback ok">{{ notice }}</p>

    <div class="workspace">
      <section class="ledger">
        <div class="ledger-toolbar">
          <div class="segments" role="group" aria-label="传输方向">
            <button
              type="button"
              class="segment press"
              data-filter="all"
              :class="{ active: activeDirection === 'all' }"
              :aria-pressed="activeDirection === 'all'"
              @click="selectDirection('all')"
            >
              全部 <span>{{ counts.all }}</span>
            </button>
            <button
              type="button"
              class="segment press"
              data-filter="download"
              :class="{ active: activeDirection === 'download' }"
              :aria-pressed="activeDirection === 'download'"
              @click="selectDirection('download')"
            >
              <ArrowDown :size="12" :stroke-width="1.8" aria-hidden="true" />
              接收 <span>{{ counts.downloaded }}</span>
            </button>
            <button
              type="button"
              class="segment press"
              data-filter="upload"
              :class="{ active: activeDirection === 'upload' }"
              :aria-pressed="activeDirection === 'upload'"
              @click="selectDirection('upload')"
            >
              <ArrowUp :size="12" :stroke-width="1.8" aria-hidden="true" />
              发送 <span>{{ counts.uploaded }}</span>
            </button>
          </div>
          <label class="search">
            <Search :size="13" :stroke-width="1.8" aria-hidden="true" />
            <input v-model="query" type="search" placeholder="搜索文件名或 file ID" />
          </label>
        </div>

        <div class="ledger-summary">
          <span>共 {{ filtered.length }} 个文件</span>
          <span>{{ formatSize(totalSize) }} · 成功传输</span>
        </div>

        <div class="transfer-list" data-field="chat.transfers-list" role="listbox">
          <p v-if="loading && records.length === 0" class="tiny muted empty-hint">加载中…</p>
          <div v-else-if="filtered.length === 0" class="empty-state">
            <FileDown :size="26" :stroke-width="1.4" aria-hidden="true" class="empty-icon" />
            <strong>{{ records.length === 0 ? '还没有文件传输记录' : '没有匹配的文件' }}</strong>
            <p class="tiny muted">
              {{
                records.length === 0
                  ? '经 center_send_file 发送到 Center，或从 Center 网页发送到本机后，会在这里出现。'
                  : '换一个关键词，或切回「全部」继续查看。'
              }}
            </p>
          </div>

          <button
            v-for="record in filtered"
            :key="record.id"
            type="button"
            class="transfer-row press"
            data-field="chat.transfer-item"
            :data-direction="record.direction"
            :data-transport="record.transport"
            :aria-selected="selected?.id === record.id"
            role="option"
            @click="selectedId = record.id"
          >
            <span class="direction-icon" :class="record.direction" aria-hidden="true">
              <component
                :is="record.direction === 'upload' ? ArrowUp : ArrowDown"
                :size="15"
                :stroke-width="1.9"
              />
            </span>
            <span class="file-main">
              <strong class="file-name">{{ record.name }}</strong>
              <span class="file-meta">
                {{ directionLabel(record) }} · {{ formatSize(record.size) }} ·
                {{ relativeTime(record.completedAt) }}
              </span>
            </span>
            <span class="transport-chip" :class="record.transport">
              {{ transportLabel(record) }}
            </span>
          </button>
        </div>
      </section>

      <aside v-if="selected !== null" class="detail" data-field="chat.transfer-detail">
        <div class="detail-kicker">
          <FileText :size="13" :stroke-width="1.7" aria-hidden="true" />
          文件详情
        </div>
        <div class="file-mark" :class="selected.direction">
          <component
            :is="selected.direction === 'upload' ? ArrowUp : ArrowDown"
            :size="24"
            :stroke-width="1.7"
            aria-hidden="true"
          />
        </div>
        <h3 class="detail-name">{{ selected.name }}</h3>
        <p class="detail-direction">{{ directionLabel(selected) }}</p>

        <dl class="facts">
          <div>
            <dt>传输通道</dt>
            <dd>{{ transportLabel(selected) }}</dd>
          </div>
          <div>
            <dt>完成时间</dt>
            <dd>{{ formatTime(selected.completedAt) }}</dd>
          </div>
          <div>
            <dt>文件大小</dt>
            <dd>{{ formatSize(selected.size) }}</dd>
          </div>
          <div v-if="selected.fileId">
            <dt>Center file ID</dt>
            <dd class="file-id">
              <span>{{ selected.fileId }}</span>
              <button
                type="button"
                class="inline-copy press"
                title="复制 file ID"
                aria-label="复制 file ID"
                @click="copyFileId"
              >
                <Copy :size="12" :stroke-width="1.8" aria-hidden="true" />
              </button>
            </dd>
          </div>
          <div v-if="selected.note">
            <dt>备注</dt>
            <dd>{{ selected.note }}</dd>
          </div>
          <div>
            <dt>本机路径</dt>
            <dd class="path">{{ selected.path ?? '未记录' }}</dd>
          </div>
        </dl>

        <div class="detail-actions">
          <AppButton
            size="sm"
            variant="primary"
            :disabled="selected.path === undefined"
            @click="openSelected('default')"
          >
            <ExternalLink :size="13" :stroke-width="1.8" aria-hidden="true" />
            打开文件
          </AppButton>
          <AppButton
            size="sm"
            variant="secondary"
            :disabled="selected.path === undefined"
            @click="openSelected('reveal')"
          >
            <FolderOpen :size="13" :stroke-width="1.8" aria-hidden="true" />
            定位
          </AppButton>
        </div>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.transfer-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  height: 100%;
  min-height: 0;
  padding: var(--space-4);
  overflow: hidden;
}

.page-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text-secondary);
}

.head-icon {
  flex: 0 0 auto;
}

.page-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  letter-spacing: var(--tracking-display);
  color: var(--text-primary);
}

.hint-dot {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  color: var(--text-muted);
}

.hint-dot:hover {
  background: var(--fill-3);
  color: var(--text-primary);
}

.grow {
  flex: 1;
}

.feedback {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
}

.feedback.error {
  background: color-mix(in srgb, var(--error-text) 12%, transparent);
  color: var(--error-text);
}

.feedback.ok {
  background: color-mix(in srgb, var(--ok-text) 12%, transparent);
  color: var(--ok-text);
}

.workspace {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(260px, 0.42fr);
  gap: var(--space-3);
}

.ledger {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--glass-surface);
}

.ledger-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
}

.segments {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-sm);
  background: var(--fill-2);
}

.segment {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}

.segment span {
  color: var(--text-muted);
  font-variant-numeric: var(--num-tabular);
}

.segment.active {
  background: var(--bg-overlay);
  color: var(--text-primary);
  box-shadow: var(--shadow-1);
}

.search {
  flex: 1 1 160px;
  min-width: 140px;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 32px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  background: var(--fill-1);
}

.search:focus-within {
  border-color: var(--focus-ring);
}

.search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
}

.ledger-summary {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  color: var(--text-muted);
  font-size: var(--text-xs);
  border-bottom: 1px solid var(--border-subtle);
}

.transfer-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-2);
}

.transfer-row {
  width: 100%;
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-2);
  padding: 10px;
  border-radius: var(--radius-sm);
  text-align: left;
  transition:
    background var(--transition-fast),
    box-shadow var(--transition-fast);
}

.transfer-row + .transfer-row {
  margin-top: 2px;
}

.transfer-row:hover {
  background: var(--fill-1);
}

.transfer-row[aria-selected='true'] {
  background: var(--fill-2);
  box-shadow: inset 3px 0 0 var(--aurora-blue);
}

.direction-icon {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
}

.direction-icon.upload {
  background: color-mix(in srgb, var(--aurora-blue) 14%, transparent);
  color: var(--aurora-blue);
}

.direction-icon.download {
  background: color-mix(in srgb, var(--ok-text) 14%, transparent);
  color: var(--ok-text);
}

.file-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-size: var(--text-sm);
}

.file-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.transport-chip {
  flex: 0 0 auto;
  padding: 2px 7px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill);
  color: var(--text-muted);
  font-size: 11px;
}

.transport-chip.lan {
  color: var(--ok-text);
  border-color: color-mix(in srgb, var(--ok-text) 35%, transparent);
}

.empty-hint {
  padding: var(--space-3);
}

.empty-state {
  min-height: 220px;
  display: grid;
  place-items: center;
  align-content: center;
  gap: var(--space-2);
  padding: var(--space-5);
  text-align: center;
}

.empty-icon {
  color: var(--text-muted);
}

.empty-state p {
  max-width: 360px;
  margin: 0;
  line-height: 1.65;
}

.detail {
  min-width: 0;
  overflow-y: auto;
  padding: var(--space-4);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background:
    linear-gradient(
      160deg,
      color-mix(in srgb, var(--aurora-blue) 7%, transparent),
      transparent 42%
    ),
    var(--glass-surface);
}

.detail-kicker {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text-muted);
  font-size: var(--text-xs);
  letter-spacing: var(--tracking-eyebrow);
  text-transform: uppercase;
}

.file-mark {
  display: grid;
  place-items: center;
  width: 52px;
  height: 52px;
  margin-top: var(--space-4);
  border-radius: 16px;
}

.file-mark.upload {
  background: color-mix(in srgb, var(--aurora-blue) 14%, transparent);
  color: var(--aurora-blue);
}

.file-mark.download {
  background: color-mix(in srgb, var(--ok-text) 14%, transparent);
  color: var(--ok-text);
}

.detail-name {
  margin: var(--space-3) 0 4px;
  font-family: var(--font-display);
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.detail-direction {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.facts {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: var(--space-4) 0;
}

.facts > div {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: var(--space-2);
  align-items: start;
}

.facts dt {
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.facts dd {
  margin: 0;
  min-width: 0;
  color: var(--text-primary);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}

.file-id {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-family: var(--font-mono);
}

.file-id span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.inline-copy {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  border-radius: var(--radius-xs);
  color: var(--text-muted);
}

.inline-copy:hover {
  background: var(--fill-3);
  color: var(--text-primary);
}

.path {
  font-family: var(--font-mono);
  line-height: 1.55;
  color: var(--text-secondary);
}

.detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--border-subtle);
}

@media (max-width: 1120px) {
  .transfer-page {
    overflow-y: auto;
  }

  .workspace {
    grid-template-columns: minmax(0, 1fr);
  }

  .ledger {
    min-height: 420px;
  }

  .detail {
    overflow: visible;
  }
}
</style>
