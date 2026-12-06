<script setup lang="ts">
/**
 * 插件管理（#/pluginsAdmin，docs/14 §4）：只对管理员开放。
 *
 * 上传 = 先 staging（校验清单 / 包内路径 / sha256）→ 再显式发布；
 * 同版本不可覆盖，删除某个版本后 latestVersion 自动回落到剩余最高版本。
 */
import { onMounted, ref } from 'vue'
import { ArrowUp, Puzzle, Trash2 } from '@aurora/shared/browser'
import { api, type CenterPluginEntry } from '../lib/api'
import { formatTime } from '../lib/format'

const entries = ref<CenterPluginEntry[]>([])
const loading = ref(true)
const error = ref('')
const notice = ref('')

const fileInput = ref<HTMLInputElement | null>(null)
const selectedFile = ref<File | null>(null)
const changelog = ref('')
const uploading = ref(false)
const staged = ref<{ token: string; plugin: { id: string; name: string; version: string } } | null>(
  null,
)

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const result = await api.admin.plugins()
    entries.value = result.entries
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加载失败'
  } finally {
    loading.value = false
  }
}

function pickFile(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] ?? null
  selectedFile.value = file
  staged.value = null
  notice.value = ''
  error.value = ''
}

async function upload(): Promise<void> {
  if (selectedFile.value === null || uploading.value) return
  uploading.value = true
  error.value = ''
  notice.value = ''
  try {
    const result = await api.admin.uploadPlugin(selectedFile.value)
    staged.value = { token: result.token, plugin: result.plugin }
    notice.value = `已上传 ${result.plugin.name} ${result.plugin.version}，确认后发布`
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '上传失败'
  } finally {
    uploading.value = false
  }
}

async function publish(): Promise<void> {
  if (staged.value === null || uploading.value) return
  uploading.value = true
  error.value = ''
  try {
    const result = await api.admin.publishPlugin(staged.value.token, changelog.value)
    notice.value = `已发布 ${result.entry.name} v${result.entry.latestVersion}`
    staged.value = null
    selectedFile.value = null
    changelog.value = ''
    if (fileInput.value !== null) fileInput.value.value = ''
    await load()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '发布失败'
  } finally {
    uploading.value = false
  }
}

async function removeVersion(entry: CenterPluginEntry, version: string): Promise<void> {
  if (!window.confirm(`撤回 ${entry.name} v${version}？已安装的客户端不受影响。`)) return
  error.value = ''
  try {
    await api.admin.deletePlugin(entry.id, version)
    notice.value = `已撤回 ${entry.id} v${version}`
    await load()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '撤回失败'
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="plugins-admin" data-route="pluginsAdmin" data-panel="plugins-admin">
    <header class="page-head">
      <div class="page-head-copy">
        <span class="ed-eyebrow">Aurora Center / 插件刊</span>
        <h1 class="page-title">插件管理</h1>
        <p class="page-sub">
          上传 .aurora-plugin / .zip 后需确认发布。市场不签名，安装前请确认来源可信。
        </p>
      </div>
      <a class="to-market" href="#/marketplace">查看市场</a>
    </header>

    <p v-if="error" class="banner banner--error">{{ error }}</p>
    <p v-else-if="notice" class="banner banner--ok">{{ notice }}</p>

    <section class="upload-block">
      <header class="block-head">
        <span class="block-no ed-folio" aria-hidden="true">01</span>
        <h2>发布新版本</h2>
      </header>

      <div class="upload-row">
        <input
          ref="fileInput"
          class="file-input"
          type="file"
          accept=".zip,.aurora-plugin"
          @change="pickFile"
        />
        <button
          type="button"
          class="ed-btn"
          :disabled="selectedFile === null || uploading"
          @click="upload"
        >
          <ArrowUp :size="14" :stroke-width="1.8" aria-hidden="true" />
          {{ uploading ? '处理中…' : '上传校验' }}
        </button>
      </div>

      <div v-if="staged !== null" class="staged">
        <p class="staged-line">
          待发布：<strong>{{ staged.plugin.name }}</strong>
          <span class="mono">v{{ staged.plugin.version }}</span>
        </p>
        <textarea
          v-model="changelog"
          class="staged-note"
          rows="3"
          placeholder="更新说明（可选，最多 4000 字）"
        ></textarea>
        <button type="button" class="ed-btn ed-btn--primary" :disabled="uploading" @click="publish">
          确认发布
        </button>
      </div>
    </section>

    <section class="list-block">
      <header class="block-head">
        <span class="block-no ed-folio" aria-hidden="true">02</span>
        <h2>已发布插件</h2>
      </header>

      <p v-if="loading" class="muted">正在读取…</p>
      <p v-else-if="entries.length === 0" class="empty">
        <Puzzle :size="20" :stroke-width="1.5" aria-hidden="true" />
        市场暂无插件。
      </p>

      <article
        v-for="entry in entries"
        :key="entry.id"
        class="plugin-row"
        :data-plugin-id="entry.id"
      >
        <div class="row-head">
          <p class="row-title">
            <strong>{{ entry.name }}</strong>
            <span class="row-id mono">{{ entry.id }}</span>
          </p>
          <p class="row-meta">
            <span>最新 v{{ entry.latestVersion }}</span>
            <span>下载 {{ entry.downloads }}</span>
            <span>更新 {{ formatTime(entry.updatedAt) }}</span>
          </p>
        </div>
        <ul class="version-list">
          <li v-for="version in entry.versions" :key="version.version">
            <span class="version-id">v{{ version.version }}</span>
            <span class="version-size">{{ Math.ceil(version.size / 1024) }} KB</span>
            <span class="checksum mono" :title="version.sha256">
              {{ version.sha256.slice(0, 12) }}…
            </span>
            <button
              type="button"
              class="ed-btn ed-btn--danger version-remove"
              @click="removeVersion(entry, version.version)"
            >
              <Trash2 :size="12" :stroke-width="1.8" aria-hidden="true" />
              撤回
            </button>
          </li>
        </ul>
      </article>
    </section>
  </section>
</template>

<style scoped>
.plugins-admin {
  display: grid;
  gap: var(--space-4);
  width: 100%;
  max-width: 1000px;
  margin: 0 auto;
  padding: clamp(24px, 3vw, 44px) clamp(18px, 3vw, 40px) 64px;
}

/* ── 页头 ── */

.page-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-3);
  padding-bottom: var(--space-4);
  border-bottom: 1px solid var(--ed-rule-strong);
}

.page-head-copy {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.page-head h1 {
  margin: 0;
}

.page-head .page-sub {
  margin: 0;
}

.to-market {
  flex: none;
  color: var(--center-signal);
  font-family: var(--font-display);
  font-size: var(--text-sm);
  font-style: italic;
  text-decoration: none;
  white-space: nowrap;
}

.to-market:hover {
  text-decoration: underline;
}

/* ── 消息条 ── */

.banner {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-left: 2px solid transparent;
  font-size: var(--text-sm);
}

.banner--error {
  border-left-color: var(--error-text);
  background: var(--error-fill);
  color: var(--error-text);
}

.banner--ok {
  border-left-color: var(--ok-text);
  background: var(--ok-fill);
  color: var(--ok-text);
}

/* ── 分节：编号 + 衬线标题 ── */

.block-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--ed-rule);
}

.block-no {
  color: var(--center-signal);
  font-size: 18px;
  letter-spacing: 0;
}

.block-head h2 {
  margin: 0;
  font-family: var(--font-display);
  font-size: var(--text-lg);
  font-weight: 600;
  letter-spacing: -0.005em;
}

.upload-block,
.list-block {
  display: grid;
  gap: var(--space-3);
}

/* ── 投递框：虚线，拖入 / 选择都可 ── */

.upload-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: 14px;
  border: 1px dashed var(--ed-rule-strong);
}

.file-input {
  flex: 1 1 240px;
  min-width: 0;
  color: var(--text-secondary);
  font-size: var(--text-xs);
}

.file-input::file-selector-button {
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

.staged {
  display: grid;
  gap: var(--space-2);
  justify-items: start;
  padding: 14px;
  border: 1px solid var(--ed-rule-strong);
  background: var(--ed-paper-raised);
}

.staged-line {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.staged-line strong {
  color: var(--text-primary);
  font-family: var(--font-display);
  font-weight: 600;
}

.staged-note {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 2px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: var(--text-sm);
  resize: vertical;
}

.staged-note::placeholder {
  color: var(--text-muted);
}

/* ── 账本：每个插件一段，版本行细线分隔 ── */

.plugin-row {
  display: grid;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--ed-rule-strong);
}

.plugin-row:first-of-type {
  border-top: 0;
  padding-top: 0;
}

.row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.row-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2);
  margin: 0;
  min-width: 0;
}

.row-title strong {
  font-family: var(--font-display);
  font-size: var(--text-base);
  font-weight: 600;
}

.row-id {
  overflow: hidden;
  color: var(--text-muted);
  font-size: var(--text-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-variant-numeric: var(--num-tabular);
}

.version-list {
  display: grid;
  gap: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}

.version-list li {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 7px 0;
  border-top: 1px solid var(--ed-rule);
  font-size: var(--text-xs);
}

.version-id {
  min-width: 4.5em;
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-variant-numeric: var(--num-tabular);
}

.version-size {
  color: var(--text-muted);
  font-variant-numeric: var(--num-tabular);
}

.checksum {
  overflow: hidden;
  color: var(--text-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.version-remove {
  margin-left: auto;
}

.mono {
  font-family: var(--font-mono);
}

.muted {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.empty {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

/* ── 方角按钮 ── */

.ed-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  align-self: start;
  padding: 4px 12px;
  border: 1px solid var(--ed-rule-strong);
  border-radius: 2px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-xs);
  letter-spacing: 0.02em;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast);
}

.ed-btn:hover:not(:disabled) {
  border-color: var(--center-signal);
  color: var(--text-primary);
}

.ed-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.ed-btn--primary {
  border-color: var(--center-signal);
  background: var(--center-signal);
  color: var(--center-signal-ink);
}

.ed-btn--primary:hover:not(:disabled) {
  border-color: var(--center-signal-hover);
  background: var(--center-signal-hover);
  color: var(--center-signal-ink);
}

.ed-btn--danger {
  border-color: transparent;
  color: var(--text-muted);
}

.ed-btn--danger:hover:not(:disabled) {
  border-color: var(--danger-border);
  background: var(--danger-fill);
  color: var(--danger-text);
}

@media (max-width: 720px) {
  .page-head {
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-2);
  }

  .ed-btn {
    min-height: var(--hit-target);
  }

  .upload-row .ed-btn {
    flex: 1 1 auto;
  }
}
</style>
