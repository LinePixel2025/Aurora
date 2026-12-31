<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import '@aurora/shared/browser/markdown/md.css'
import { renderMarkdown } from '@aurora/shared/browser'
import { useWindowStore } from '../../shared/stores.js'
import type { AgentMemorySnapshot, AgentMemoryAction, ManualMemory } from '@aurora/shared'
import PreferenceButton from '../components/PreferenceButton.vue'
import PreferenceRow from '../components/PreferenceRow.vue'
import PreferenceSwitch from '../components/PreferenceSwitch.vue'
const windows = useWindowStore()
const agent = ref<AgentMemorySnapshot>()
const agentError = ref('')
function updateDays(event: Event) {
  const input = event.target as HTMLInputElement
  const value = input.valueAsNumber
  if (!Number.isInteger(value) || value < 1 || value > 365) {
    input.value = String(agent.value?.organizeDays ?? 15)
    agentError.value = '请输入 1 至 365 的整数'
    return
  }
  void refreshAgent({ organizeDays: value })
}
async function refreshAgent(action?: AgentMemoryAction) {
  const reply = await window.aurora.awareness.agentMemory(action)
  if (!reply.ok) {
    agentError.value = reply.message
    return
  }
  agentError.value = ''
  agent.value = reply.value
}
const reloadAgent = () => void refreshAgent()
onMounted(() => {
  reloadAgent()
  window.addEventListener('focus', reloadAgent)
})
onUnmounted(() => window.removeEventListener('focus', reloadAgent))
const saved = ref<ManualMemory>()
const markdown = ref('')
const enabled = ref(false)
const preview = ref(false)
const busy = ref(false)
const error = ref('')
const dirty = computed(
  () =>
    saved.value &&
    (saved.value.markdown !== markdown.value || saved.value.enabled !== enabled.value),
)
const html = computed(() => renderMarkdown(markdown.value))
function restore() {
  markdown.value = saved.value?.markdown ?? ''
  enabled.value = saved.value?.enabled ?? false
  error.value = ''
}
async function sync(save = false) {
  busy.value = true
  try {
    const result = save
      ? await window.aurora.awareness.saveMemory({
          enabled: enabled.value,
          markdown: markdown.value,
        })
      : await window.aurora.awareness.memory()
    if (!result.ok) {
      error.value = result.message
      return
    }
    saved.value = result.value
    restore()
  } finally {
    busy.value = false
  }
}
onMounted(() => void sync())
</script>
<template>
  <section class="manual-memory">
    <section class="section-card">
      <div class="memory-row">
        <h2 class="section-title">Agent 记忆</h2>
        <PreferenceButton
          size="sm"
          data-field="agent-memory.open"
          @click="windows.show('agent-memory')"
          >管理记忆</PreferenceButton
        >
      </div>
      <PreferenceRow
        label="任务完成后自动整理"
        inline-hint
        hint="用会话模型提炼全局偏好与项目经验，可能产生费用"
      >
        <PreferenceSwitch
          :disabled="!agent"
          :checked="agent?.enabled ?? false"
          @change="refreshAgent({ enabled: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>
      <PreferenceRow
        label="定时整理周期"
        inline-hint
        hint="主模型分别总结全局和各项目记忆，合并相关内容并更新索引，可能计费"
        unit="天"
      >
        <input
          type="number"
          class="input"
          min="1"
          max="365"
          aria-label="定时整理周期"
          :disabled="!agent"
          :value="agent?.organizeDays ?? 15"
          @change="updateDays"
        />
      </PreferenceRow>
      <p class="section-desc">明文保存在本机，永不过期，停用后停止自动整理和加载。</p>
      <small v-if="agent" class="muted"
        >共 {{ agent.entries.length }} 条 ·
        {{
          agent.organizedAt
            ? '上次整理 ' + new Date(agent.organizedAt).toLocaleString()
            : '尚未整理'
        }}</small
      >
      <p v-if="agentError" role="alert">{{ agentError }}</p>
    </section>
    <section class="section-card">
      <PreferenceRow
        inline-hint
        label="自动加载手动记忆"
        hint="记忆随普通对话发送给当前模型，开启轻声建议后也会发送给后台模型"
      >
        <PreferenceSwitch
          :disabled="busy || !saved"
          :checked="enabled"
          @change="enabled = ($event.target as HTMLInputElement).checked"
        />
      </PreferenceRow>
    </section>
    <section class="section-card">
      <div class="memory-row">
        <h2 class="section-title">MEMORY.md</h2>
        <PreferenceButton size="sm" @click="preview = !preview">{{
          preview ? '继续编辑' : '预览'
        }}</PreferenceButton>
      </div>
      <p class="section-desc">仅保存你手写的 Markdown，明文存放在本机，请勿填写密码或密钥。</p>
      <textarea
        v-if="!preview"
        v-model="markdown"
        class="memory-editor"
        aria-label="手动记忆 Markdown"
        :disabled="busy || !saved"
        maxlength="8000"
        spellcheck="false"
        :placeholder="'## 工作偏好\n- 用中文回答，先给结论。\n\n## 项目约定\n- 使用 pnpm 运行测试。'"
        @keydown.ctrl.enter.prevent="dirty && !busy && sync(true)"
      />
      <!-- eslint-disable-next-line vue/no-v-html -- Markdown passes through the shared sanitizer. -->
      <article v-else-if="markdown.trim()" class="md memory-editor" @click.prevent v-html="html" />
      <p v-else class="memory-editor muted">还没有可预览的记忆。</p>
      <div class="memory-row">
        <span class="tiny muted" role="status"
          >{{ markdown.length }} / 8000 ·
          {{
            dirty
              ? markdown.trim()
                ? '尚未保存'
                : '保存将清空记忆'
              : saved
                ? saved.enabled
                  ? '已保存 · 自动加载'
                  : '已保存 · 已停用'
                : '读取中'
          }}</span
        >
        <div class="row">
          <PreferenceButton variant="ghost" :disabled="!dirty || busy" @click="restore"
            >撤销更改</PreferenceButton
          >
          <PreferenceButton variant="primary" :disabled="!dirty || busy" @click="sync(true)"
            >保存记忆</PreferenceButton
          >
        </div>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
    </section>
  </section>
</template>
<style scoped>
input[type='number'] {
  width: 88px;
}
.manual-memory {
  display: grid;
  gap: var(--space-4);
  max-width: 880px;
}
.memory-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.memory-editor {
  display: block;
  width: 100%;
  height: clamp(220px, 40vh, 480px);
  overflow: auto;
  resize: vertical;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-overlay);
  color: inherit;
  box-sizing: border-box;
  margin: 12px 0;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
textarea.memory-editor {
  font-family: Consolas, monospace;
  font-size: 14px;
}
</style>
