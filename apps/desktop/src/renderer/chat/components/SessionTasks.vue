<script setup lang="ts">
/**
 * 右栏「任务」标签页（docs/07 §2.3）：Codex 式活动 + 归档视图。
 *
 * 上方列出暂停项与运行中的工具任务；工具结算后自动从运行区消失，归档到下方「已归档」。
 * 点击任一任务可在原位展开详情，终端任务显示命令、工作目录、Shell 与输出摘要。
 * 数据只从当前会话消息里的 AgentToolCall 投影，核对操作经主进程验证。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AgentJob, ProcessSummaryView, TaskSidebarPreferences } from '@aurora/shared'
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
  /** 当前会话 id（阶段 06 T06.6：读取/停止归属于本会话的 Agent 持久后台进程）。 */
  sessionId?: string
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

/** 待核对（docs/06 §4.1.1，阶段 03）：先看上次操作是否生效，不能直接续跑 */
const review = ref<{
  id: string
  steps: Array<{ key: string; round: number; tool: string }>
  error?: string
}>()
const reviewing = ref(false)
async function reconcile(job: AgentJob, outcome?: 'applied' | 'not-started', stepKey?: string) {
  if (reviewing.value) return
  reviewing.value = true
  try {
    const result = await window.aurora.chat.reconcileJob({
      sessionId: job.sessionId,
      jobId: job.id,
      ...(outcome ? { outcome } : {}),
      ...(stepKey ? { stepKey } : {}),
    })
    review.value = result.ok
      ? { id: job.id, steps: result.value }
      : { id: job.id, steps: [], error: result.message }
  } catch {
    review.value = { id: job.id, steps: [], error: '读取失败，请重试' }
  } finally {
    reviewing.value = false
  }
}
function needsReconcile(job: AgentJob): boolean {
  return job.pendingReason === 'needs-reconcile'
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

// ── 阶段 06 T06.6：Agent 持久后台进程（仅内部受限开关 + 隔离驱动就绪时主进程有记录）──
const backgroundProcesses = ref<ProcessSummaryView[]>([])
let offProcessChanged: (() => void) | undefined
let processRefreshSeq = 0

async function refreshProcesses(): Promise<void> {
  const sessionId = props.sessionId
  if (!sessionId) {
    backgroundProcesses.value = []
    return
  }
  const seq = ++processRefreshSeq
  try {
    const result = await window.aurora.process.list({ sessionId })
    if (seq !== processRefreshSeq) return
    backgroundProcesses.value = result.ok ? result.value : []
  } catch {
    backgroundProcesses.value = []
  }
}

async function stopBackgroundProcess(handle: string): Promise<void> {
  if (!props.sessionId) return
  try {
    await window.aurora.process.stop({ sessionId: props.sessionId, handle })
  } finally {
    await refreshProcesses()
  }
}

function processStateLabel(p: ProcessSummaryView): string {
  if (p.state === 'starting') return '启动中'
  if (p.state === 'running') return '运行中'
  if (p.state === 'stopping') return '停止中'
  if (p.state === 'stopped') return '已停止'
  if (p.state === 'exited') return '已退出'
  if (p.state === 'failed') return '失败'
  return '已丢失'
}

function processReadinessLabel(p: ProcessSummaryView): string {
  if (p.readiness === 'ready') return '已就绪'
  if (p.readiness === 'timeout') return '就绪超时'
  if (p.readiness === 'exited-before-ready') return '就绪前退出'
  if (p.readiness === 'pending') return '就绪探测中'
  return '未做就绪探针'
}

function isProcessActive(p: ProcessSummaryView): boolean {
  return p.state === 'starting' || p.state === 'running' || p.state === 'stopping'
}

onMounted(() => {
  void refreshProcesses()
  offProcessChanged = window.aurora.process.onChanged((payload) => {
    if (payload.sessionId === props.sessionId) void refreshProcesses()
  })
})

watch(
  () => props.sessionId,
  () => {
    void refreshProcesses()
  },
)

onBeforeUnmount(() => {
  offProcessChanged?.()
  offProcessChanged = undefined
})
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
      <!-- 阶段 06 T06.6：Agent 持久后台进程，运行状态与就绪状态分开显示 -->
      <section
        v-if="backgroundProcesses.length > 0"
        class="task-section"
        data-field="chat.bg-processes"
      >
        <h3 class="task-section-title">
          <span>后台进程</span>
          <span class="task-section-count">{{ backgroundProcesses.length }}</span>
        </h3>
        <ul class="task-list">
          <li
            v-for="p in backgroundProcesses"
            :key="p.handle"
            class="bg-process"
            data-field="chat.bg-process"
            :data-state="p.state"
            :data-readiness="p.readiness"
            :data-handle="p.handle"
          >
            <div class="bg-process-head">
              <span class="bg-process-command" :title="p.commandSummary">
                {{ p.commandSummary }}
              </span>
              <span class="bg-process-state">
                {{ processStateLabel(p) }} · {{ processReadinessLabel(p) }}
              </span>
            </div>
            <p class="bg-process-output">{{ p.lastOutput || '（暂无输出）' }}</p>
            <div v-if="isProcessActive(p)" class="task-actions">
              <button
                type="button"
                class="task-action"
                data-field="chat.bg-process-stop"
                :disabled="p.state === 'stopping'"
                @click="stopBackgroundProcess(p.handle)"
              >
                停止
              </button>
            </div>
          </li>
        </ul>
      </section>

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
              <span class="task-paused-note">{{ needsReconcile(job) ? '需核对' : '已暂停' }}</span>
            </div>
            <p v-if="needsReconcile(job)" class="task-paused-hint">
              请先检查实际结果，无法判断时保留暂停。
            </p>
            <template v-if="needsReconcile(job) && review?.id === job.id">
              <p v-if="review.error" class="task-paused-hint">{{ review.error }}</p>
              <div v-for="(step, index) in review.steps" :key="step.key" class="task-paused-hint">
                第 {{ step.round + 1 }} 轮 · {{ index + 1 }} · {{ step.tool }}
                <div class="task-actions">
                  <button
                    class="task-action"
                    :disabled="reviewing"
                    @click="reconcile(job, 'applied', step.key)"
                  >
                    已生效
                  </button>
                  <button
                    class="task-action"
                    :disabled="reviewing"
                    @click="reconcile(job, 'not-started', step.key)"
                  >
                    未执行
                  </button>
                </div>
              </div>
              <button
                v-if="!review.error && !review.steps.length"
                class="task-action"
                :disabled="reviewing"
                @click="reconcile(job, 'applied')"
              >
                无未决操作，解除暂停限制
              </button>
            </template>
            <p
              v-if="job.pendingReason === 'verification'"
              class="task-verification"
              data-field="chat.task-verification"
            >
              {{ job.error || '验收未通过，已暂停' }}
            </p>
            <div class="task-actions">
              <button
                v-if="needsReconcile(job)"
                class="task-action primary"
                data-field="chat.task-reconcile"
                :disabled="reviewing"
                @click="reconcile(job)"
              >
                核对操作
              </button>
              <button
                v-if="!needsReconcile(job)"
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

.task-paused-hint {
  margin: 5px 0 0 23px;
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.4;
}

.task-verification {
  margin: 0 8px 4px;
  font-size: 12px;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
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

.bg-process {
  padding: 7px 8px 8px;
  border-radius: var(--radius-sm);
  background: var(--fill-2);
}

.bg-process + .bg-process {
  margin-top: 4px;
}

.bg-process-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.bg-process-command {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-primary);
  font-size: var(--text-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bg-process-state {
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-variant-numeric: var(--num-tabular);
}

.bg-process-output {
  margin: 4px 0 0;
  overflow: hidden;
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.5;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .task-spinner {
    animation: none;
  }
}
</style>
