<script setup lang="ts">
/** 管理端 Release 发布（docs/09 §10）。 */
import { onMounted, ref } from 'vue'
import type { CenterReleaseInfo } from '@aurora/shared'
import { api } from '../lib/api'
import { formatTime } from '../lib/format'

const current = ref<CenterReleaseInfo | null>(null)
const files = ref<File[]>([])
const releaseNotes = ref('')
const loading = ref(true)
const uploading = ref(false)
const publishing = ref(false)
const error = ref('')
const message = ref('')

async function load(): Promise<void> {
  loading.value = true
  try {
    current.value = (await api.admin.release()).current
    releaseNotes.value = current.value?.releaseNotes ?? ''
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加载失败'
  } finally {
    loading.value = false
  }
}

function pick(event: Event): void {
  files.value = [...((event.target as HTMLInputElement).files ?? [])]
}

async function uploadAndPublish(): Promise<void> {
  if (files.value.length === 0) return
  uploading.value = true
  error.value = ''
  message.value = ''
  try {
    for (const file of files.value) await api.admin.uploadRelease(file)
    publishing.value = true
    current.value = (await api.admin.publishRelease(releaseNotes.value)).current
    releaseNotes.value = current.value.releaseNotes ?? ''
    files.value = []
    message.value = `已发布 v${current.value.version}`
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '发布失败'
  } finally {
    uploading.value = false
    publishing.value = false
  }
}

onMounted(() => void load())
</script>

<template>
  <section class="ui-card release-admin" data-panel="release-admin">
    <header class="release-head">
      <div class="release-masthead">
        <span class="release-no ed-folio" aria-hidden="true">02</span>
        <div class="release-head-copy">
          <h2>客户端更新</h2>
          <p>上传安装包、blockmap 与 latest.yml 后校验并原子发布。</p>
        </div>
      </div>
      <button class="ui-btn ui-btn--ghost" type="button" @click="load">刷新</button>
    </header>

    <div class="release-block">
      <span class="release-block-label">当前版本</span>
      <p v-if="loading" class="release-loading">加载中…</p>
      <div v-else-if="current" class="release-current">
        <p class="release-version-line">
          <strong class="release-version">v{{ current.version }}</strong>
          <span class="release-time">{{ formatTime(current.publishedAt) }}</span>
        </p>
        <ul class="release-files">
          <li v-for="file in current.files" :key="file.name">
            <span class="release-file-name">{{ file.name }}</span>
            <span class="release-file-size">{{ (file.size / 1024 / 1024).toFixed(1) }} MB</span>
          </li>
        </ul>
      </div>
      <p v-else class="release-empty">还没有发布任何更新。</p>
    </div>

    <div class="release-block">
      <span class="release-block-label">上传与校验</span>
      <div class="release-upload">
        <input type="file" multiple accept=".exe,.blockmap,.yml" @change="pick" />
        <button
          class="ui-btn ui-btn--primary"
          type="button"
          :disabled="files.length === 0 || uploading || publishing"
          @click="uploadAndPublish"
        >
          {{ uploading ? '上传中…' : publishing ? '校验发布中…' : '上传并发布' }}
        </button>
      </div>
      <p class="release-hint">必须是同一版本的安装包、对应 blockmap 和 latest.yml。</p>
    </div>

    <div class="release-block">
      <label class="release-block-label" for="release-notes"
        >更新说明（Markdown，随本次发布保存）</label
      >
      <textarea
        id="release-notes"
        v-model="releaseNotes"
        class="release-notes"
        data-field="release-notes"
        rows="6"
        placeholder="发布时一并保存；留空发布同版本会清空已有说明"
      />
      <p class="release-hint">客户端更新弹窗与官网下载区从这里读取说明；同版本重传留空会清空。</p>
    </div>

    <div class="release-block">
      <span class="release-block-label">发布状态</span>
      <p v-if="error" class="ui-error">{{ error }}</p>
      <p v-else-if="message" class="release-ok">{{ message }}</p>
      <p v-else class="release-idle">等待上传，尚未开始发布。</p>
    </div>
  </section>
</template>

<style scoped>
.release-admin {
  display: grid;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-4) var(--space-3);
}

/* ── 刊头：编号 + 衬线标题 ── */

.release-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--space-3);
  padding-bottom: var(--space-3);
  border-bottom: 1px solid var(--ed-rule);
}

.release-masthead {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--space-3);
  align-items: start;
  min-width: 0;
}

.release-no {
  color: var(--center-signal);
  font-size: clamp(24px, 2.4vw, 34px);
  letter-spacing: 0;
  line-height: 0.95;
}

.release-head-copy {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.release-head h2 {
  margin: 0;
  font-family: var(--font-display);
  font-size: clamp(20px, 1.9vw, 25px);
  font-weight: 600;
  letter-spacing: -0.01em;
}

.release-head p {
  margin: 0;
  max-width: var(--ed-measure);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.7;
}

/* ── 三段式：当前版本 / 上传与校验 / 发布状态，细线分节 ── */

.release-block {
  display: grid;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--ed-rule-strong);
}

.release-block:first-of-type {
  border-top: 0;
  padding-top: 0;
}

.release-block-label {
  color: var(--text-muted);
  font-family: var(--font-display);
  font-size: var(--text-xs);
  font-style: italic;
  letter-spacing: 0.04em;
}

.release-current {
  display: grid;
  gap: var(--space-2);
}

.release-version-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-3);
  margin: 0;
}

.release-version {
  font-family: var(--font-display);
  font-size: clamp(24px, 2.4vw, 32px);
  font-variant-numeric: var(--num-tabular);
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1;
}

.release-time {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-variant-numeric: var(--num-tabular);
}

.release-files {
  display: grid;
  gap: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}

.release-files li {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-3);
  padding: 6px 0;
  border-top: 1px solid var(--ed-rule);
  font-size: var(--text-xs);
}

.release-file-name {
  min-width: 0;
  overflow: hidden;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.release-file-size {
  flex: none;
  color: var(--text-muted);
  font-variant-numeric: var(--num-tabular);
}

.release-notes {
  width: 100%;
  min-height: 132px;
  resize: vertical;
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 2px;
  background: var(--bg-base);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--text-xs);
  line-height: 1.65;
}

.release-notes:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}

.release-upload {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: 12px;
  border: 1px dashed var(--ed-rule-strong);
}

.release-upload input[type='file'] {
  flex: 1 1 260px;
  min-width: 0;
  color: var(--text-secondary);
  font-size: var(--text-xs);
}

.release-upload input[type='file']::file-selector-button {
  margin-right: var(--space-2);
  padding: 4px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 2px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
}

.release-ok {
  margin: 0;
  color: var(--ok-text);
  font-size: var(--text-sm);
}

.release-loading,
.release-empty,
.release-idle,
.release-hint {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.6;
}

/* ── 基础件（与 AdminView 同一份配方；圆角 / 字重由 #app 覆盖） ── */

.ui-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  height: var(--control-h-sm);
  padding: 0 var(--space-3);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: var(--text-sm);
  line-height: var(--leading-tight);
  white-space: nowrap;
  cursor: pointer;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast),
    opacity var(--transition-fast),
    transform var(--dur-press) var(--ease-standard);
}

.ui-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.ui-btn--primary {
  background: var(--aurora-blue);
  color: var(--on-accent);
}

.ui-btn--primary:hover:not(:disabled) {
  filter: brightness(1.08);
}

.ui-btn--ghost {
  border-color: var(--border-subtle);
}

.ui-btn--ghost:hover:not(:disabled) {
  background: var(--fill-2);
}

.ui-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-xs);
  background: var(--error-fill);
  color: var(--error-text);
  font-size: var(--text-sm);
}

@media (max-width: 760px) {
  .release-admin {
    padding: var(--space-3);
  }

  .release-masthead {
    grid-template-columns: 1fr;
    gap: var(--space-1);
  }

  .release-no {
    font-size: 24px;
  }

  .release-head {
    flex-direction: column;
  }

  .release-upload .ui-btn {
    flex: 1 1 auto;
    min-height: var(--hit-target);
  }
}
</style>
