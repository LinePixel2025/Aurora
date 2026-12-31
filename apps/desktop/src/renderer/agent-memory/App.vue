<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import type { AgentMemoryEntry, AgentMemoryAction, AgentMemorySnapshot } from '@aurora/shared'
import { BookOpen, Search } from '@aurora/shared/browser'
import { useSettingsStore } from '../shared/stores.js'
import { useWindowDrag } from '../shared/composables/useWindowDrag.js'
import AppButton from '../shared/components/AppButton.vue'
import WindowCaption from '../shared/components/WindowCaption.vue'
import ZoomBadge from '../shared/components/ZoomBadge.vue'
import LiquidGlassLens from '../shared/components/LiquidGlassLens.vue'

const settings = useSettingsStore()
const { dragClass, noDragClass } = useWindowDrag('agent-memory')
const snapshot = shallowRef<AgentMemorySnapshot>()
const busy = ref(false)
const organizing = ref(false)
const error = ref('')
const status = ref('')
const query = ref('')
const selected = ref<string | null>(null)
const editing = ref('')
const deleting = ref('')
const draft = ref('')
const rows = computed(() => snapshot.value?.entries ?? [])
function projectName(id?: string) {
  return id ? (settings.settings?.projects.list.find((p) => p.id === id)?.name ?? id) : '全局'
}
const scopes = computed(() => {
  const counts = new Map<string, number>([['', 0]])
  for (const item of rows.value) {
    const id = item.projectId ?? ''
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return Array.from(counts, ([id, count]) => ({ id, count, name: projectName(id) }))
})
const visible = computed(() => {
  const key = query.value.trim().toLowerCase()
  return rows.value.filter(
    (row) =>
      (selected.value === null || (row.projectId ?? '') === selected.value) &&
      [row.text, projectName(row.projectId), ...(row.keywords ?? [])]
        .join(' ')
        .toLowerCase()
        .includes(key),
  )
})
function reset() {
  editing.value = ''
  deleting.value = ''
  draft.value = ''
  error.value = ''
  status.value = ''
}
function filter(id: string | null) {
  selected.value = id
  reset()
}
function edit(row: AgentMemoryEntry) {
  reset()
  editing.value = row.id
  draft.value = row.text
}
function confirmDelete(id: string) {
  reset()
  deleting.value = id
}
async function sync(action?: AgentMemoryAction) {
  if (busy.value) return
  busy.value = true
  organizing.value = !!action && 'organizeNow' in action
  if (organizing.value) status.value = ''
  error.value = ''
  try {
    const reply = await window.aurora.awareness.agentMemory(action)
    if (!reply.ok) {
      error.value = reply.message
      return
    }
    const previous = rows.value.length
    snapshot.value = reply.value
    if (action) {
      reset()
      if ('organizeNow' in action) {
        const removed = Math.max(0, previous - rows.value.length)
        status.value = removed
          ? '已总结并更新索引，合并后减少 ' + removed + ' 条'
          : '已总结记忆并更新索引'
      } else status.value = 'editId' in action ? '已保存更改' : '已删除记忆'
    }
    if (selected.value !== null && !scopes.value.some((scope) => scope.id === selected.value))
      selected.value = null
  } finally {
    busy.value = false
    organizing.value = false
  }
}
function refresh() {
  if (!editing.value && !deleting.value) void sync()
}
onMounted(() => {
  refresh()
  window.addEventListener('focus', refresh)
})
onUnmounted(() => window.removeEventListener('focus', refresh))
</script>
<template>
  <div class="review-window anim-window">
    <ZoomBadge />
    <header class="glass-bar" :class="dragClass">
      <BookOpen :size="17" /><strong>Agent 记忆</strong>
      <AppButton
        :class="noDragClass"
        size="sm"
        variant="ghost"
        :disabled="busy || !!editing"
        @click="sync()"
        >刷新</AppButton
      >
      <WindowCaption window="agent-memory" />
    </header>
    <div class="workspace">
      <aside class="glass-shell rail-surface">
        <label
          ><Search :size="15" /><input
            v-model="query"
            :disabled="!!editing || busy"
            placeholder="搜索记忆或项目"
            aria-label="搜索记忆或项目"
        /></label>
        <nav>
          <LiquidGlassLens v-if="settings.settings?.appearance.liquidGlass" />
          <button
            :aria-pressed="selected === null"
            :disabled="!!editing || busy"
            @click="filter(null)"
          >
            全部记忆 · {{ rows.length }}
          </button>
        </nav>
        <small>记忆范围</small>
        <div class="rows">
          <button
            v-for="scope in scopes"
            :key="scope.id"
            class="item"
            :aria-pressed="selected === scope.id"
            :disabled="!!editing || busy"
            @click="filter(scope.id)"
          >
            <span :title="scope.name">{{ scope.name }}</span><small>{{ scope.count }}</small>
          </button>
        </div>
        <small>本机存储 · 永不过期</small>
      </aside>
      <main>
        <div class="toolbar">
          <div>
            <small>{{
              snapshot?.enabled ? '每 ' + snapshot.organizeDays + ' 天自动整理' : '自动整理已停用'
            }}</small>
            <h2>{{ selected === null ? '全部记忆' : projectName(selected) }}</h2>
          </div>
          <AppButton
            size="sm"
            :disabled="busy || !!editing || !rows.length"
            @click="sync({ organizeNow: true })"
            >{{ organizing ? '主模型整理中…' : '立即整理全部' }}</AppButton
          >
        </div>
        <small
          >{{
            snapshot?.organizedAt
              ? '上次整理 ' + new Date(snapshot.organizedAt).toLocaleString()
              : '尚未整理'
          }}
          · 当前 {{ visible.length }} 条 · 主模型分范围整理，可能计费</small
        >
        <p v-if="error" role="alert">{{ error }}</p>
        <p v-if="status" role="status">{{ status }}</p>
        <article v-for="row in visible" :key="row.id" class="glass-surface memory-entry">
          <div class="toolbar">
            <small
              >{{ projectName(row.projectId) }} · {{ new Date(row.at).toLocaleDateString() }}</small
            >
            <div v-if="editing !== row.id && deleting !== row.id" class="actions">
              <AppButton size="sm" variant="ghost" :disabled="busy || !!editing" @click="edit(row)"
                >编辑</AppButton
              >
              <AppButton
                size="sm"
                variant="ghost"
                :disabled="busy || !!editing"
                @click="confirmDelete(row.id)"
                >删除</AppButton
              >
            </div>
          </div>
          <template v-if="editing === row.id">
            <textarea
              v-model="draft"
              :disabled="busy"
              aria-label="编辑记忆"
              maxlength="200"
              rows="4"
              @keydown.esc="reset"
            />
            <div class="actions">
              <small>{{ draft.length }} / 200</small>
              <AppButton size="sm" :disabled="busy" @click="reset">取消</AppButton>
              <AppButton
                size="sm"
                variant="primary"
                :disabled="busy || !draft.trim()"
                @click="sync({ editId: row.id, text: draft })"
                >保存</AppButton
              >
            </div>
          </template>
          <template v-else>
            <p class="reason">{{ row.text }}</p>
            <div v-if="deleting === row.id" class="actions">
              <small>删除后无法恢复</small>
              <AppButton size="sm" :disabled="busy" @click="reset">取消</AppButton>
              <AppButton size="sm" :disabled="busy" @click="sync({ deleteId: row.id })"
                >确认删除</AppButton
              >
            </div>
          </template>
        </article>
        <div v-if="!visible.length && !busy" class="empty">
          <BookOpen :size="30" />
          <h2>{{ query ? '没有匹配的记忆' : '尚无记忆' }}</h2>
          <p>
            {{
              query ? '试试其他关键词。' : '在设置中开启自动整理后，任务完成时会提炼可复用的经验。'
            }}
          </p>
        </div>
      </main>
    </div>
  </div>
</template>
<style scoped src="../shared/memory-window.css"></style>
<style scoped>
.item {
  grid-template-columns: minmax(0, 1fr) auto;
}
.toolbar,
.actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.toolbar {
  justify-content: space-between;
}
.toolbar h2 {
  margin: 6px 0;
}
.actions {
  justify-content: flex-end;
  margin-left: auto;
}
.actions small {
  margin-right: auto;
}
.reason + .actions {
  margin-top: 12px;
}
textarea {
  margin: 12px 0 8px;
  resize: vertical;
  width: 100%;
  box-sizing: border-box;
  background: var(--glass-input);
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  color: inherit;
  line-height: 1.7;
  padding: 12px;
  font: inherit;
}
[role='alert'] {
  color: var(--status-error);
}
[role='status'] {
  color: var(--aurora-blue);
}
</style>
