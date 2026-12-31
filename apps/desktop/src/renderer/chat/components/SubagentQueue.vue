<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ChildTaskInput, ChildTasksRequest, ChildTasksView } from '@aurora/shared'

const props = defineProps<{ sessionId: string; readOnly?: boolean }>()
const emit = defineEmits<{ (event: 'presence', present: boolean): void }>()
const queue = ref<ChildTasksView>()
const error = ref('')
const pending = ref(false)
const editing = ref(false)
const note = ref('')
let lastNote: { id: string; text: string } | undefined
let revision = 0
let refreshPending: string | undefined
let timer: ReturnType<typeof setInterval> | undefined

interface Draft {
  id: string
  prompt: string
  depends: string
  agent: string
}
const row = (index: number): Draft => ({ id: `t${index}`, prompt: '', depends: '', agent: '' })
let nextId = 2
const drafts = ref<Draft[]>([row(1)])
const canCreate = computed(
  () =>
    !queue.value?.tasks.some(
      ({ status }) => status !== 'completed' && status !== 'cancelled' && status !== 'failed',
    ),
)
const hasReady = computed(
  () => queue.value?.tasks.some(({ status }) => status === 'ready') === true,
)
const statuses: Record<ChildTasksView['tasks'][number]['status'], string> = {
  waiting: '等待依赖',
  ready: '待运行',
  running: '运行中',
  'needs-review': '待核对',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}
const accessNames = { read: '只读', write: '可读写', execute: '可执行' } as const
watch(
  () => (queue.value?.tasks.length ?? 0) > 0,
  (present) => emit('presence', present),
  { immediate: true },
)

async function submit(request: ChildTasksRequest): Promise<boolean> {
  const action = request.action !== 'list'
  const version = action ? ++revision : revision
  if (action) {
    pending.value = true
    error.value = ''
  }
  try {
    const result = await window.aurora.chat.childTasks(request)
    if (version !== revision || request.sessionId !== props.sessionId) return false
    if (!result.ok) {
      if (action) error.value = result.message
      return false
    }
    queue.value = result.value
    return true
  } catch {
    if (action && version === revision) error.value = '子任务请求失败，请重试。'
    return false
  } finally {
    if (action && version === revision) pending.value = false
  }
}

function refresh(): void {
  const sessionId = props.sessionId
  if (pending.value || refreshPending === sessionId || !sessionId) return
  refreshPending = sessionId
  void submit({ action: 'list', sessionId }).finally(() => {
    if (refreshPending === sessionId) refreshPending = undefined
  })
}

function toggleEditor(): void {
  editing.value = !editing.value
}

function addRow(): void {
  drafts.value.push(row(nextId++))
}

function removeRow(index: number): void {
  drafts.value.splice(index, 1)
}

async function create(): Promise<void> {
  const tasks: ChildTaskInput[] = drafts.value.map(({ id, prompt, depends, agent }) => ({
    id,
    label: prompt.trim().slice(0, 70),
    prompt,
    dependencies: depends.split(/[,，\s]+/).filter(Boolean),
    ...(agent.trim() ? { agent: agent.trim() } : {}),
  }))
  if (await submit({ action: 'create', sessionId: props.sessionId, tasks })) editing.value = false
}

function operate(action: 'run' | 'stop'): void {
  if (queue.value?.jobId)
    void submit({ action, sessionId: props.sessionId, jobId: queue.value.jobId })
}

function review(action: 'accept' | 'reconcile', taskId: string): void {
  if (queue.value?.jobId)
    void submit({ action, sessionId: props.sessionId, jobId: queue.value.jobId, taskId })
}

async function addNote(): Promise<void> {
  const jobId = queue.value?.jobId
  const text = note.value.trim()
  if (!jobId || !text) return
  if (lastNote?.text !== text) lastNote = { id: crypto.randomUUID(), text }
  if (
    await submit({
      action: 'note',
      sessionId: props.sessionId,
      jobId,
      messageId: lastNote.id,
      text,
    })
  ) {
    note.value = ''
    lastNote = undefined
  }
}

watch(
  () => props.sessionId,
  () => {
    revision++
    queue.value = undefined
    error.value = ''
    pending.value = false
    editing.value = false
    note.value = ''
    lastNote = undefined
    drafts.value = [row(1)]
    nextId = 2
    refresh()
  },
)
onMounted(() => {
  refresh()
  timer = setInterval(() => {
    if (queue.value?.enabled || queue.value?.tasks.length) refresh()
  }, 1200)
})
onBeforeUnmount(() => {
  revision++
  clearInterval(timer)
})
</script>

<template>
  <section
    v-if="queue && (queue.tasks.length || (!readOnly && queue.enabled))"
    class="queue"
    data-field="chat.child-tasks"
  >
    <header class="queue-header">
      <strong>受控子任务</strong>
      <template v-if="!readOnly && queue.enabled">
        <button
          v-if="canCreate"
          :disabled="pending || queue.busy"
          type="button"
          @click="toggleEditor"
        >
          {{ editing ? '收起' : '新建任务' }}
        </button>
        <button
          v-if="hasReady"
          :disabled="pending || queue.busy"
          type="button"
          @click="operate('run')"
        >
          运行就绪任务
        </button>
      </template>
      <button
        v-if="!readOnly && (queue.busy || hasReady)"
        :disabled="pending"
        type="button"
        @click="operate('stop')"
      >
        停止
      </button>
    </header>
    <form v-if="editing && !readOnly" class="queue-editor" @submit.prevent="create">
      <p>在独立工作区固定检验基线后创建任务。</p>
      <fieldset v-for="(draft, index) in drafts" :key="index">
        <label>编号<input v-model.trim="draft.id" required maxlength="48" /></label>
        <label>依赖编号<input v-model.trim="draft.depends" placeholder="逗号分隔，可留空" /></label>
        <label
          >子代理<input v-model.trim="draft.agent" maxlength="120" placeholder="名称或 ID，可留空"
        /></label>
        <label class="prompt"
          >任务指令<textarea v-model.trim="draft.prompt" required maxlength="8000" rows="2" />
        </label>
        <button v-if="drafts.length > 1" type="button" @click="removeRow(index)">移除</button>
      </fieldset>
      <div class="queue-header">
        <button type="button" :disabled="drafts.length >= 32" @click="addRow">添加子任务</button>
        <button type="submit" :disabled="pending || queue.busy">创建任务</button>
      </div>
    </form>
    <div v-for="task in queue.tasks" :key="task.id" class="queue-row">
      <div class="queue-header">
        <strong>{{ task.label }}</strong>
        <span :data-task-state="task.status">{{ statuses[task.status] }}</span>
      </div>
      <small v-if="task.dependencies.length">依赖 {{ task.dependencies.join('、') }}</small>
      <small v-if="task.access && task.model"
        >{{ accessNames[task.access] }} · {{ task.model.model
        }}<template v-if="task.modelFallback"> · 已回退</template></small
      >
      <details v-if="task.report">
        <summary>子任务报告</summary>
        <p>{{ task.report }}</p>
      </details>
      <div v-if="task.status === 'needs-review' && !readOnly && queue.enabled" class="queue-header">
        <button
          v-if="task.report"
          :disabled="pending || queue.busy"
          type="button"
          @click="review('accept', task.id)"
        >
          核验并采纳
        </button>
        <button
          :disabled="pending || queue.busy"
          type="button"
          @click="review('reconcile', task.id)"
        >
          {{ task.report ? '结束核验' : '确认已核对' }}
        </button>
        <small v-if="!task.report">检查工作区是否留下改动。</small>
      </div>
    </div>
    <ul v-if="queue.constraints.length">
      <li v-for="(text, index) in queue.constraints" :key="index">{{ text }}</li>
    </ul>
    <form
      v-if="queue.jobId && !readOnly && queue.enabled && hasReady"
      class="queue-header"
      @submit.prevent="addNote"
    >
      <input
        v-model.trim="note"
        maxlength="1000"
        aria-label="后续任务约束"
        placeholder="后续任务约束"
      />
      <button type="submit" :disabled="pending || queue.busy || !note">追加约束</button>
    </form>
    <p v-if="error || queue.notice" role="status">{{ error || queue.notice }}</p>
  </section>
</template>

<style scoped>
.queue {
  display: grid;
  gap: 10px;
  margin: 0 0 12px;
  padding: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--fill-1);
}
.queue-header {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.queue-header > strong {
  margin-inline-end: auto;
}
.queue-row,
.queue-editor {
  display: grid;
  gap: 6px;
  padding-block-start: 8px;
  border-top: 1px solid var(--border-subtle);
}
.queue-row p {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.queue p,
.queue ul {
  margin: 0;
  font-size: 0.85em;
}
.queue fieldset {
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}
.queue label {
  display: grid;
  gap: 2px;
  font-size: 0.85em;
}
.queue .prompt {
  flex: 1 0 100%;
}
.queue input,
.queue button,
.queue textarea {
  min-width: 0;
  padding: 4px 7px;
  font: inherit;
  color: inherit;
  background: var(--fill-2);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
}

.queue-header [data-task-state] {
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.queue-header [data-task-state]::before {
  display: inline-block;
  content: '';
  width: 6px;
  height: 6px;
  margin-right: 5px;
  border-radius: 50%;
  background: var(--status-idle);
  vertical-align: 1px;
}
.queue-header [data-task-state='needs-review']::before {
  background: var(--status-unread);
}
.queue-header [data-task-state='completed']::before {
  background: var(--status-ok);
}
.queue button:not(:disabled) {
  cursor: pointer;
}
.queue button:disabled {
  opacity: 0.55;
}
</style>
