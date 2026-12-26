<script setup lang="ts">
/**
 * 右栏「任务」标签页（docs/07 §2.3）：Codex 式活动 + 归档视图。
 *
 * 上方列出暂停项与运行中的工具任务；工具结算后自动从运行区消失，归档到下方「已归档」。
 * 点击任一任务可在原位展开详情，终端任务显示命令、工作目录、Shell 与输出摘要。
 * 数据只从当前会话消息里的 AgentToolCall 投影，不另建任务账本或新 IPC。
 */
import { computed, ref } from 'vue'
import type { AgentJob, TaskSidebarPreferences } from '@aurora/shared'
import type { ChatMessage } from '../../shared/composables/chatRuntime.js'
import {
  ChevronRight,
  CircleCheck,
  CirclePlay,
  CircleX,
  LoaderCircle,
  toolIconOf,
} from '@aurora/shared/browser'
import {
  pausedSidebarTasks,
  projectSessionTasks,
  type SidebarTask,
} from '../../shared/sessionTasks.js'

const props = defineProps<{
  messages: readonly ChatMessage[]
  jobs: readonly AgentJob[]
  streaming: boolean
  preferences?: TaskSidebarPreferences
}>()

const emit = defineEmits<{
  (event: 'resume', id: string): void
  (event: 'cancel', id: string): void
}>()

const projection = computed(() =>
  projectSessionTasks(props.messages, props.streaming, props.preferences),
)
const running = computed(() => projection.value.running)
const archived = computed(() => projection.value.archived)
const paused = computed(() => pausedSidebarTasks(props.jobs))
const selected = ref<string | null>(null)

function taskKey(task: SidebarTask): string {
  return `tool:${task.id}`
}

function toggle(key: string): void {
  selected.value = selected.value === key ? null : key
}

function stateLabel(state: SidebarTask['state']): string {
  if (state === 'running') return '执行中'
  if (state === 'success') return '已完成'
  return '失败'
}

function jobTitle(job: AgentJob): string {
  const text = job.text.trim().replace(/\s+/g, ' ')
  return text || '暂停的任务'
}

function recordOf(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return {}
  return input as Record<string, unknown>
}

function prettyValue(value: unknown): string {
  if (value === undefined || value === null) return '（无）'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function commandOf(task: SidebarTask): string {
  const record = recordOf(task.call.input)
  const command = record['command'] ?? record['cmd']
  return typeof command === 'string' && command.trim() !== ''
    ? command
    : prettyValue(task.call.input)
}

function inputText(task: SidebarTask, key: 'cwd' | 'shell'): string {
  const value = recordOf(task.call.input)[key]
  return typeof value === 'string' ? value.trim() : ''
}

function outputOf(task: SidebarTask): string {
  const summary = task.call.outputSummary?.trim()
  if (summary !== undefined && summary !== '') return summary
  return stateLabel(task.state)
}
</script>

<template>
  <section class="task-panel" data-field="chat.tasks" aria-label="任务">
    <header class="task-panel-head">
      <strong>任务</strong>
      <span class="task-panel-summary">
        {{ running.length + paused.length }} 进行中 · {{ archived.length }} 已归档
      </span>
    </header>

    <div class="task-panel-scroll">
      <section
        v-if="running.length > 0 || paused.length > 0"
        class="task-section"
        data-field="chat.tasks-active"
      >
        <h3 class="task-section-title">进行中</h3>
        <ul class="task-list">
          <li v-for="job in paused" :key="job.id" class="task-paused" data-field="chat.task-paused">
            <div class="task-paused-head">
              <CirclePlay
                class="task-icon task-paused-icon"
                :size="14"
                :stroke-width="1.65"
                aria-hidden="true"
              />
              <span class="task-title" :title="job.text">{{ jobTitle(job) }}</span>
              <span class="task-paused-note">已暂停</span>
            </div>
            <div class="task-actions">
              <button
                type="button"
                class="task-action primary"
                data-field="chat.task-resume"
                @click="emit('resume', job.id)"
              >
                继续
              </button>
              <button
                type="button"
                class="task-action"
                data-field="chat.task-cancel"
                @click="emit('cancel', job.id)"
              >
                取消
              </button>
            </div>
          </li>

          <li v-for="task in running" :key="task.id" class="task-entry">
            <button
              type="button"
              class="task-row"
              data-field="chat.task-item"
              :data-kind="task.kind"
              data-state="running"
              :aria-expanded="selected === taskKey(task)"
              @click="toggle(taskKey(task))"
            >
              <component
                :is="toolIconOf(task.toolName)"
                class="task-icon"
                :size="14"
                :stroke-width="1.65"
                aria-hidden="true"
              />
              <span class="task-title" :title="task.title">{{ task.title }}</span>
              <LoaderCircle
                class="task-spinner"
                :size="13"
                :stroke-width="1.8"
                aria-label="执行中"
              />
              <ChevronRight
                class="task-chevron"
                :class="{ open: selected === taskKey(task) }"
                :size="13"
                :stroke-width="1.8"
                aria-hidden="true"
              />
            </button>
            <div
              v-if="selected === taskKey(task)"
              class="task-detail"
              data-field="chat.task-detail"
            >
              <template v-if="task.kind === 'terminal'">
                <span class="task-detail-label">命令</span>
                <pre class="task-detail-code">{{ commandOf(task) }}</pre>
                <dl
                  v-if="inputText(task, 'cwd') || inputText(task, 'shell')"
                  class="task-detail-meta"
                >
                  <template v-if="inputText(task, 'cwd')">
                    <dt>目录</dt>
                    <dd :title="inputText(task, 'cwd')">{{ inputText(task, 'cwd') }}</dd>
                  </template>
                  <template v-if="inputText(task, 'shell')">
                    <dt>Shell</dt>
                    <dd>{{ inputText(task, 'shell') }}</dd>
                  </template>
                </dl>
                <span class="task-detail-label">输出</span>
                <pre class="task-detail-output">{{ outputOf(task) }}</pre>
              </template>
              <template v-else>
                <span class="task-detail-label">参数</span>
                <pre class="task-detail-code">{{ prettyValue(task.call.input) }}</pre>
                <span class="task-detail-label">结果</span>
                <pre class="task-detail-output">{{ outputOf(task) }}</pre>
              </template>
            </div>
          </li>
        </ul>
      </section>

      <section
        v-if="archived.length > 0"
        class="task-section task-section-archived"
        data-field="chat.tasks-archived"
      >
        <h3 class="task-section-title">
          <span>已归档</span>
          <span class="task-section-count">{{ archived.length }}</span>
        </h3>
        <ul class="task-list">
          <li v-for="task in archived" :key="task.id" class="task-entry">
            <button
              type="button"
              class="task-row task-row-archived"
              data-field="chat.task-item"
              :data-kind="task.kind"
              :data-state="task.state"
              :aria-expanded="selected === taskKey(task)"
              @click="toggle(taskKey(task))"
            >
              <component
                :is="toolIconOf(task.toolName)"
                class="task-icon"
                :size="14"
                :stroke-width="1.65"
                aria-hidden="true"
              />
              <span class="task-title" :title="task.title">{{ task.title }}</span>
              <CircleCheck
                v-if="task.state === 'success'"
                class="task-ok"
                :size="13"
                :stroke-width="1.8"
                aria-label="已完成"
              />
              <CircleX v-else class="task-fail" :size="13" :stroke-width="1.8" aria-label="失败" />
              <ChevronRight
                class="task-chevron"
                :class="{ open: selected === taskKey(task) }"
                :size="13"
                :stroke-width="1.8"
                aria-hidden="true"
              />
            </button>
            <div
              v-if="selected === taskKey(task)"
              class="task-detail"
              data-field="chat.task-detail"
            >
              <template v-if="task.kind === 'terminal'">
                <span class="task-detail-label">命令</span>
                <pre class="task-detail-code">{{ commandOf(task) }}</pre>
                <dl
                  v-if="inputText(task, 'cwd') || inputText(task, 'shell')"
                  class="task-detail-meta"
                >
                  <template v-if="inputText(task, 'cwd')">
                    <dt>目录</dt>
                    <dd :title="inputText(task, 'cwd')">{{ inputText(task, 'cwd') }}</dd>
                  </template>
                  <template v-if="inputText(task, 'shell')">
                    <dt>Shell</dt>
                    <dd>{{ inputText(task, 'shell') }}</dd>
                  </template>
                </dl>
                <span class="task-detail-label">输出</span>
                <pre class="task-detail-output">{{ outputOf(task) }}</pre>
              </template>
              <template v-else>
                <span class="task-detail-label">参数</span>
                <pre class="task-detail-code">{{ prettyValue(task.call.input) }}</pre>
                <span class="task-detail-label">结果</span>
                <pre class="task-detail-output">{{ outputOf(task) }}</pre>
              </template>
            </div>
          </li>
        </ul>
      </section>

      <p v-if="running.length + paused.length + archived.length === 0" class="task-empty">
        <template v-if="projection.hidden > 0">
          有 {{ projection.hidden }} 条任务被当前设置隐藏，可在「设置 → 通用」调整。
        </template>
        <template v-else> 暂无任务。调用终端、子代理、浏览器或其它工具后会显示在这里。 </template>
      </p>
    </div>
  </section>
</template>

<style scoped>
.task-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--fill-1);
}

.task-panel-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  padding: 12px 12px 8px;
  border-bottom: 1px solid var(--border-subtle);
}

.task-panel-head strong {
  color: var(--text-primary);
  font-size: var(--text-sm);
}

.task-panel-summary {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-variant-numeric: var(--num-tabular);
}

.task-panel-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px;
}

.task-section + .task-section {
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
}

.task-section-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 4px;
  padding: 0 6px;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
}

.task-section-count {
  font-variant-numeric: var(--num-tabular);
}

.task-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.task-entry {
  min-width: 0;
}

.task-row {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) 14px 14px;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 32px;
  padding: 4px 6px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  transition:
    background var(--transition-fast),
    color var(--transition-fast);
}

.task-row:hover,
.task-row[aria-expanded='true'] {
  background: var(--fill-2);
  color: var(--text-primary);
}

.task-row-archived {
  color: var(--text-muted);
}

.task-icon {
  color: var(--text-muted);
}

.task-title {
  min-width: 0;
  overflow: hidden;
  font-size: var(--text-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-spinner {
  color: var(--aurora-blue);
  animation: task-spin 0.9s linear infinite;
}

.task-ok {
  color: var(--status-ok);
}

.task-fail {
  color: var(--error-text);
}

.task-chevron {
  color: var(--text-muted);
  transition: transform var(--transition-fast);
}

.task-chevron.open {
  transform: rotate(90deg);
}

.task-paused {
  padding: 7px 8px 8px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--warning-text) 7%, transparent);
}

.task-paused-head {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) auto;
  align-items: center;
  gap: 7px;
}

.task-paused-icon {
  color: var(--warning-text);
}

.task-paused-note {
  color: var(--warning-text);
  font-size: var(--text-xs);
}

.task-actions {
  display: flex;
  gap: 4px;
  margin: 6px 0 0 23px;
}

.task-action {
  min-height: 24px;
  padding: 2px 8px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
}

.task-action:hover {
  background: var(--fill-3);
  color: var(--text-primary);
}

.task-action.primary {
  background: color-mix(in srgb, var(--aurora-blue) 14%, transparent);
  color: var(--accent-text);
}

.task-action.primary:hover {
  background: color-mix(in srgb, var(--aurora-blue) 22%, transparent);
}

.task-detail {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 2px 0 8px 21px;
  padding: 9px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--fill-2);
}

.task-detail-label {
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.task-detail-code,
.task-detail-output {
  max-height: 180px;
  margin: 0;
  overflow: auto;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.task-detail-meta {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 3px 8px;
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.task-detail-meta dt {
  color: var(--text-muted);
}

.task-detail-meta dd {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  color: var(--text-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-empty {
  margin: 0;
  padding: 18px 12px;
  color: var(--text-muted);
  font-size: var(--text-sm);
  line-height: 1.6;
  text-align: center;
}

@keyframes task-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .task-spinner {
    animation: none;
  }
}
</style>
