<script setup lang="ts">
import { ref } from 'vue'
import type {
  TracePageRequest,
  TracePageView,
  TraceRecordView,
  TraceStatusView,
} from '@aurora/shared'
import PreferenceButton from './PreferenceButton.vue'

const opened = ref(false)
const busy = ref(false)
const page = ref<TracePageView>()
const status = ref<TraceStatusView | ''>('')
const days = ref(7)
const cursors = ref<string[]>([])
const notice = ref('')
let anchor = Date.now()

const states: Record<TraceStatusView, string> = {
  done: '已完成',
  paused: '已暂停',
  aborted: '已取消',
  error: '失败',
}
const categories: Record<NonNullable<TraceRecordView['category']>, string> = {
  permission: '权限',
  environment: '环境',
  model: '模型响应',
  context: '上下文与额度',
  verification: '未通过验收',
  recovery: '需核对操作',
  cancelled: '用户取消',
  unknown: '原因未知',
}

function request(): TracePageRequest {
  const cursor = cursors.value.at(-1)
  return {
    limit: 20,
    from: new Date(anchor - days.value * 86_400_000).toISOString(),
    until: new Date(anchor).toISOString(),
    ...(status.value ? { status: status.value } : {}),
    ...(cursor ? { cursor } : {}),
  }
}

async function load(): Promise<void> {
  busy.value = true
  page.value = undefined
  notice.value = ''
  try {
    const response = await window.aurora.trace.list(request())
    if (response.ok) page.value = response.value
    else notice.value = response.message
  } catch {
    notice.value = '诊断记录读取失败。'
  } finally {
    busy.value = false
  }
}

function first(): void {
  anchor = Date.now()
  cursors.value = []
  void load()
}

function toggle(): void {
  opened.value = !opened.value
  if (opened.value) first()
}

function next(): void {
  if (!page.value?.nextCursor) return
  cursors.value.push(page.value.nextCursor)
  void load()
}

function previous(): void {
  cursors.value.pop()
  void load()
}

async function exportPage(): Promise<void> {
  busy.value = true
  notice.value = ''
  try {
    const response = await window.aurora.trace.exportPage(request())
    if (response.ok && response.value) notice.value = '已保存诊断摘要。'
    else if (!response.ok) notice.value = response.message
  } catch {
    notice.value = '诊断摘要导出失败。'
  } finally {
    busy.value = false
  }
}

const formatTime = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false })
</script>

<template>
  <div class="diagnostics" data-field="advanced.task-diagnostics">
    <PreferenceButton size="sm" :aria-expanded="opened" :disabled="busy" @click="toggle">
      {{ opened ? '收起诊断' : '查看任务诊断' }}
    </PreferenceButton>
    <div v-if="opened" class="diagnostic-list">
      <div class="diagnostic-controls">
        <select v-model="days" aria-label="时间范围" :disabled="busy" @change="first">
          <option :value="1">最近 24 小时</option>
          <option :value="3">最近 3 天</option>
          <option :value="7">最近 7 天</option>
        </select>
        <select v-model="status" aria-label="任务状态" :disabled="busy" @change="first">
          <option value="">全部状态</option>
          <option v-for="(label, state) in states" :key="state" :value="state">{{ label }}</option>
        </select>
        <PreferenceButton size="sm" :disabled="busy" @click="first">刷新</PreferenceButton>
        <PreferenceButton size="sm" :disabled="busy || !page?.records.length" @click="exportPage"
          >导出本页</PreferenceButton
        >
      </div>
      <p v-if="page && !page.enabled" class="tiny muted" data-field="trace.disabled">
        采集已关闭，可查看已有记录。
      </p>
      <p v-if="page?.invalidLines" class="tiny" data-field="trace.invalid-lines">
        损坏记录 {{ page.invalidLines }} 条
      </p>
      <p v-if="page?.skippedFiles" class="tiny muted">
        {{ page.skippedFiles }} 个日志文件未能读取。
      </p>
      <p v-if="page && !page.records.length" class="tiny muted" data-field="trace.empty">
        当前范围没有诊断记录。
      </p>
      <div v-if="cursors.length || page?.nextCursor" class="diagnostic-controls">
        <PreferenceButton
          size="sm"
          data-field="trace.previous"
          :disabled="busy || !cursors.length"
          @click="previous"
          >上一页</PreferenceButton
        >
        <PreferenceButton
          size="sm"
          data-field="trace.next"
          :disabled="busy || !page?.nextCursor"
          @click="next"
          >下一页</PreferenceButton
        >
      </div>
      <details
        v-for="item in page?.records"
        :key="item.id"
        class="diagnostic-record"
        data-field="trace.record"
        :data-trace-version="item.version"
      >
        <summary>
          <strong>{{ item.model === 'unknown' ? '未知模型' : item.model }}</strong>
          <span>{{ states[item.status] }}</span>
          <span v-if="item.category" class="muted">{{ categories[item.category] }}</span>
          <span class="muted">{{ (item.durationMs / 1000).toFixed(2) }} 秒</span>
          <time :datetime="item.endedAt" class="muted">{{ formatTime(item.endedAt) }}</time>
        </summary>
        <dl>
          <div v-if="item.version === 1">
            <dt>记录版本</dt>
            <dd>旧版，缺少任务参数</dd>
          </div>
          <div>
            <dt>轮次</dt>
            <dd>{{ item.rounds }}</dd>
          </div>
          <div>
            <dt>工具失败</dt>
            <dd>{{ item.failedTools }}</dd>
          </div>
          <div>
            <dt>压缩</dt>
            <dd>{{ item.compactions }}</dd>
          </div>
          <div>
            <dt>重试</dt>
            <dd>{{ item.retries }}</dd>
          </div>
          <div v-if="item.contextTokens !== undefined">
            <dt>上下文 Token</dt>
            <dd>{{ item.contextTokens }}</dd>
          </div>
          <div v-if="item.objectiveVersion !== undefined">
            <dt>目标版本</dt>
            <dd>{{ item.objectiveVersion }}</dd>
          </div>
          <div v-if="item.repairs !== undefined">
            <dt>修复次数</dt>
            <dd>{{ item.repairs }}</dd>
          </div>
          <div v-if="item.unresolvedEffects !== undefined">
            <dt>未决操作</dt>
            <dd>{{ item.unresolvedEffects }}</dd>
          </div>
          <div v-if="item.modelWindow !== undefined">
            <dt>模型窗口</dt>
            <dd>{{ item.modelWindow }}</dd>
          </div>
          <div v-if="item.outputLimit !== undefined">
            <dt>输出上限</dt>
            <dd>{{ item.outputLimit }}</dd>
          </div>
          <div v-if="item.modelProfileVersion">
            <dt>参数策略</dt>
            <dd>{{ item.modelProfileVersion }}</dd>
          </div>
          <div v-if="item.modelFallback">
            <dt>模型选择</dt>
            <dd>已回退</dd>
          </div>
          <div v-if="item.parentJobId">
            <dt>父任务</dt>
            <dd>{{ item.parentJobId }}</dd>
          </div>
        </dl>
      </details>
      <p v-if="notice" class="tiny" role="status">{{ notice }}</p>
    </div>
  </div>
</template>

<style scoped>
.diagnostics,
.diagnostic-list {
  display: grid;
  justify-items: start;
  gap: var(--space-2);
}
.diagnostic-list {
  width: 100%;
}
.diagnostic-controls {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
}
.diagnostic-controls select {
  width: auto;
  min-width: min(100%, 8rem);
}
.diagnostic-record {
  width: 100%;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--fill-1);
}
.diagnostic-record summary {
  padding: var(--space-2) var(--space-3);
  cursor: pointer;
}
.diagnostic-record summary > * {
  margin-inline-end: var(--space-2);
  overflow-wrap: anywhere;
}
.diagnostic-record dl {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin: 0;
  padding: 0 var(--space-3) var(--space-3);
}
.diagnostic-record dl > div {
  display: inline-flex;
  gap: var(--space-1);
}
.diagnostic-record dt {
  color: var(--text-secondary);
}
.diagnostic-record dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.diagnostics p {
  margin: 0;
}
</style>
