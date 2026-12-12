<script setup lang="ts">
/**
 * 文件管理页（#/files）：客户端经 center_send_file 上传的暂存文件（24h 自动过期）。
 * 纯 REST：列表 / 删除（属主过滤后端已做）；下载走 `?token=` 直链（<a> 无法带鉴权头）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { FileEntryInfo } from '@aurora/shared'
import { ApiError, api, fileUrl } from '../lib/api'
import { formatBytes, formatRemaining, formatTime, remainingMs } from '../lib/format'
import { sendFile, showNotice, state } from '../state'
import { transferFile, type TransferPhase } from '../lib/file-transfer'
import { transferMode } from '../lib/transfer-mode'
import TransferModePicker from '../components/TransferModePicker.vue'

const files = ref<FileEntryInfo[]>([])
const loading = ref(true)
const error = ref('')
const removingId = ref('')

/** 客户端 id → 展示名（快照里没有的回落 id 本身） */
function clientName(clientId: string): string {
  return state.clients.get(clientId)?.client.name ?? clientId
}

/** 剩余有效期 < 24h 才显示倒计时文案；秒级心跳驱动 */
const now = ref(Date.now())
const heartbeat = window.setInterval(() => {
  now.value = Date.now()
}, 1000)
onBeforeUnmount(() => window.clearInterval(heartbeat))

function expiresIn(file: FileEntryInfo): string {
  const remaining = remainingMs(file.expiresAt, now.value)
  return `剩 ${formatRemaining(remaining)}`
}

const anyExpiringSoon = computed(() =>
  files.value.some((file) => {
    const remaining = remainingMs(file.expiresAt, now.value)
    return remaining > 0 && remaining < 24 * 3600 * 1000
  }),
)

/** 当前账号的中转额度（普通 500 MB / 管理员 1 GB，docs/12 §15.8）；拿不到时不显示数字 */
const transferLimits = ref<{ relayMaxBytes: number } | null>(null)

const transferHint = computed(() => {
  if (transferMode.value === 'lan') return '局域网直传 · 不限大小（需与设备同网段）'
  const limit = transferLimits.value?.relayMaxBytes
  return limit === undefined
    ? 'Center 中转 · 按账号限额'
    : `Center 中转 · 上限 ${formatBytes(limit)}`
})

async function loadTransferLimits(): Promise<void> {
  try {
    transferLimits.value = await api.transferLimits()
  } catch {
    // 额度只是提示：拿不到也不挡上传，服务器仍会按角色判定并回 413
    transferLimits.value = null
  }
}

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    files.value = (await api.files()).files
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载文件列表失败'
  } finally {
    loading.value = false
  }
}

async function remove(file: FileEntryInfo): Promise<void> {
  if (!window.confirm(`删除文件「${file.name}」？删除后不可恢复。`)) return
  removingId.value = file.fileId
  error.value = ''
  try {
    await api.deleteFile(file.fileId)
    files.value = files.value.filter((item) => item.fileId !== file.fileId)
  } catch (err) {
    // 已被过期清理 / 已删除：从列表摘掉即可，其余错误如实展示
    if (err instanceof ApiError && err.status === 404) {
      files.value = files.value.filter((item) => item.fileId !== file.fileId)
    } else {
      error.value = err instanceof Error ? err.message : '删除失败'
    }
  } finally {
    removingId.value = ''
  }
}

onMounted(() => {
  void load()
  void loadTransferLimits()
})

/* ── 把暂存文件推给客户端（docs/12 §5，本轮）────────────────────────
 * 目标设备选一个就行（不逐行选）：文件页的用途是「把某份暂存文件发回某台设备」，
 * 逐行挂一个设备下拉会让表格挤成一片。离线 / 未允许文件传输的设备不在候选里。 */
const targetClientId = ref('')
const sendingFileId = ref('')
const fileInput = ref<HTMLInputElement>()
const uploading = ref(false)
const transferStatus = ref('')

function updateTransfer(phase: TransferPhase, percent: number): void {
  const labels = {
    detecting: transferMode.value === 'lan' ? '正在申请局域网直传…' : '正在校验中转额度…',
    lan: '局域网直传',
    relay: 'Center 中转上传中…',
    saving: '正在保存到客户端…',
  }
  transferStatus.value =
    phase === 'lan' || phase === 'relay' ? `${labels[phase]} ${percent}%` : labels[phase]
}

async function uploadSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const selected = Array.from(input.files ?? [])
  input.value = ''
  const target = targetClientId.value
  if (!target || selected.length === 0 || uploading.value) return
  uploading.value = true
  error.value = ''
  try {
    for (const file of selected) {
      const result = await transferFile(file, target, transferMode.value, updateTransfer)
      transferStatus.value = `已通过${result.channel === 'lan' ? '局域网直传' : 'Center 中转'}发送 ${file.name}${result.path ? `，保存到 ${result.path}` : ''}`
      showNotice(transferStatus.value)
    }
    await load()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '文件发送失败'
    transferStatus.value = ''
  } finally {
    uploading.value = false
  }
}

const sendTargets = computed(() =>
  [...state.clients.values()].filter(
    (entry) => entry.client.online && entry.status?.center.allowFileTransfer !== false,
  ),
)

/** 来源标注（本轮）：客户端上传 vs 网页上传（网页上传是「发给某个客户端」的中间态） */
function sourceLabel(file: FileEntryInfo): string {
  return file.source === 'web' ? '来自网页' : '客户端'
}

async function sendTo(file: FileEntryInfo): Promise<void> {
  const target = targetClientId.value
  if (target === '' || sendingFileId.value !== '') return
  sendingFileId.value = file.fileId
  error.value = ''
  try {
    await sendFile(target, file.fileId)
  } catch (err) {
    const message = err instanceof Error ? err.message : '发送失败'
    error.value = message
    showNotice(`发送文件失败：${message}`)
  } finally {
    sendingFileId.value = ''
  }
}
</script>

<template>
  <section class="page files-page" data-panel="files-page">
    <header class="files-head">
      <div class="files-head-text">
        <p class="ed-eyebrow">Aurora Center · 档案账本</p>
        <h1 class="page-title">文件</h1>
        <p class="page-sub">
          客户端通过 Agent 发送的文件暂存在 Center，24 小时后自动删除。<span
            v-if="anyExpiringSoon"
            class="files-hint"
          >
            剩余不足 24 小时的文件会显示倒计时。</span
          >
        </p>
      </div>
      <div class="files-head-tools">
        <span v-if="!loading" class="files-count ed-folio">{{ files.length }} 份暂存</span>
        <button class="ui-btn ui-btn--ghost" type="button" @click="load">刷新</button>
      </div>
    </header>

    <!-- 投递栏（本轮）：行内「发送到客户端」用它；没有可发设备时整条隐藏 -->
    <div v-if="sendTargets.length > 0" class="files-dispatch">
      <label class="files-dispatch-label ed-serif" for="files-target-select">发送到设备</label>
      <select
        id="files-target-select"
        v-model="targetClientId"
        :disabled="uploading"
        class="files-dispatch-select"
        data-field="files.target-client"
      >
        <option value="">选择一个在线设备…</option>
        <option
          v-for="item in sendTargets"
          :key="item.client.clientId"
          :value="item.client.clientId"
        >
          {{ item.client.name }}
        </option>
      </select>
      <TransferModePicker />
      <input ref="fileInput" type="file" multiple hidden @change="uploadSelected" />
      <button
        class="ui-btn ui-btn--ghost"
        type="button"
        data-action="files.upload"
        :disabled="!targetClientId || uploading"
        @click="fileInput?.click()"
      >
        {{ uploading ? '发送中…' : '选择文件发送' }}
      </button>
      <span class="files-dispatch-note" data-field="files.transfer-hint">{{ transferHint }}</span>
    </div>

    <p v-if="transferStatus" role="status" class="files-transfer-status">{{ transferStatus }}</p>

    <p v-if="error" class="ui-error">{{ error }}</p>

    <div v-if="loading" class="files-loading" aria-busy="true">
      <span class="ui-spinner spin" aria-hidden="true"></span>
    </div>

    <div v-else-if="files.length === 0" class="files-empty">
      <p class="files-empty-text">
        暂无文件——在远程会话里让 Agent 调用 center_send_file 发送文件后，会出现在这里。
      </p>
    </div>

    <div v-else class="files-ledger">
      <div class="files-ledger-head">
        <h2 class="files-ledger-title">暂存文件</h2>
        <span class="ed-eyebrow">Staged files</span>
      </div>
      <div class="files-scroll">
        <table class="ui-table ui-table--cards" data-panel="files-table">
          <thead>
            <tr>
              <th>名称</th>
              <th>来源</th>
              <th>来源客户端</th>
              <th class="files-end">大小</th>
              <th>备注</th>
              <th>上传时间</th>
              <th>过期</th>
              <th class="files-end">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="file in files" :key="file.fileId" data-field="files.row">
              <td class="files-name" data-label="名称">{{ file.name }}</td>
              <td class="files-dim" data-field="files.source" data-label="来源">
                <span class="files-badge">{{ sourceLabel(file) }}</span>
              </td>
              <td class="files-dim" data-label="来源客户端">{{ clientName(file.clientId) }}</td>
              <td class="files-dim files-num" data-label="大小">{{ formatBytes(file.size) }}</td>
              <td class="files-dim files-note" data-label="备注">{{ file.note || '—' }}</td>
              <td class="files-dim files-num" data-label="上传时间">
                {{ formatTime(file.uploadedAt) }}
              </td>
              <td data-label="过期">
                <span class="files-dim files-num">{{ formatTime(file.expiresAt) }}</span>
                <span v-if="remainingMs(file.expiresAt, now) < 24 * 3600 * 1000" class="countdown">
                  {{ expiresIn(file) }}
                </span>
              </td>
              <td data-label="操作">
                <div class="files-actions">
                  <a
                    class="ui-btn ui-btn--ghost"
                    :href="fileUrl(file.fileId)"
                    :download="file.name"
                  >
                    下载
                  </a>
                  <button
                    v-if="sendTargets.length > 0"
                    class="ui-btn ui-btn--ghost"
                    type="button"
                    data-action="files.send-to-client"
                    :disabled="targetClientId === '' || sendingFileId !== ''"
                    :title="
                      targetClientId === ''
                        ? '先在上方选择目标设备'
                        : '把这份暂存文件经 Center 中转发到该设备的下载目录'
                    "
                    @click="sendTo(file)"
                  >
                    {{ sendingFileId === file.fileId ? '发送中…' : '发送到客户端' }}
                  </button>
                  <button
                    class="ui-btn ui-btn--danger"
                    type="button"
                    data-action="files.delete"
                    :disabled="removingId === file.fileId"
                    @click="remove(file)"
                  >
                    {{ removingId === file.fileId ? '删除中…' : '删除' }}
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>

<style scoped>
.files-transfer-status {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.files-page {
  display: grid;
  gap: var(--space-4);
}

/* ── 刊物页眉：栏目条 + 衬线标题 + 存量 folio ── */

.files-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
  padding-bottom: 14px;
  border-bottom: 2px solid var(--ed-ink);
}

.files-head-text {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.files-head-text .page-title,
.files-head-text .page-sub,
.files-head-text .ed-eyebrow {
  margin: 0;
}

.files-head-tools {
  display: inline-flex;
  align-items: center;
  gap: var(--space-3);
  padding-bottom: 2px;
}

.files-count {
  color: var(--text-muted);
  font-size: 12px;
  letter-spacing: 0.06em;
}

.files-hint {
  color: var(--accent-text);
}

/* ── 投递栏：虚线细框，方角选择器 ── */

.files-dispatch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-3);
  padding: 12px 14px;
  border: 1px dashed var(--ed-rule-strong);
}

.files-dispatch-label {
  color: var(--text-secondary);
  font-size: 12px;
  font-style: italic;
  letter-spacing: 0.04em;
}

.files-dispatch-select {
  min-height: var(--control-h-sm);
  min-width: 200px;
  padding: 0 var(--space-2);
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}

.files-dispatch-select:focus {
  border-color: var(--center-signal);
  outline: none;
  box-shadow: 0 0 0 3px var(--accent-ring);
}

.files-dispatch-note {
  margin-left: auto;
  color: var(--text-muted);
  font-size: 11px;
}

.files-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 200px;
}

/* ── 空态：虚线账页 ── */

.files-empty {
  display: grid;
  place-items: center;
  padding: var(--space-8) var(--space-4);
  border: 1px dashed var(--ed-rule-strong);
}

.files-empty-text {
  margin: 0;
  max-width: var(--ed-measure);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.8;
  text-align: center;
}

/* ── 文件账本：细线账页 + 衬线列头 ── */

.files-ledger {
  padding: var(--space-3) var(--space-4) var(--space-2);
  border: 1px solid var(--ed-rule);
  border-top: 2px solid var(--ed-ink);
  background: var(--ed-paper-raised);
}

.files-ledger-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-1) var(--space-3);
  padding-bottom: 10px;
  margin-bottom: var(--space-2);
  border-bottom: 1px solid var(--ed-rule-strong);
}

.files-ledger-title {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.files-scroll {
  overflow-x: auto;
}

.files-name {
  min-width: 180px;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 13.5px;
  font-weight: 600;
  word-break: break-all;
}

.files-dim {
  color: var(--text-secondary);
}

.files-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border: 1px solid var(--ed-rule-strong);
  color: var(--text-secondary);
  font-size: 10.5px;
  letter-spacing: 0.08em;
  white-space: nowrap;
}

.files-num {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-variant-numeric: var(--num-tabular);
  white-space: nowrap;
}

.files-note {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 过期倒计时：朱砂小字，等宽数字防跳动 */
.countdown {
  display: block;
  margin-top: 2px;
  color: var(--accent-text);
  font-size: 11px;
  font-variant-numeric: var(--num-tabular);
}

.files-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-1);
  white-space: nowrap;
}

.files-end {
  text-align: right;
}

/* ───────── 基础件（本页自持，样式单源在 @aurora/shared/browser/theme.css 的令牌） ───────── */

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
  letter-spacing: 0.04em;
  line-height: var(--leading-tight);
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast),
    opacity var(--transition-fast),
    transform var(--dur-press) var(--ease-standard);
}

.ui-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.ui-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.ui-btn--ghost {
  border-color: var(--ed-rule);
}

.ui-btn--ghost:hover:not(:disabled) {
  background: var(--center-card-hover);
  border-color: var(--ed-rule-strong);
}

.ui-btn--danger {
  color: var(--text-secondary);
}

.ui-btn--danger:hover:not(:disabled) {
  background: var(--danger-fill);
  color: var(--danger-text);
}

.ui-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--error-fill);
  color: var(--error-text);
  font-size: var(--text-sm);
}

.ui-spinner {
  width: 20px;
  height: 20px;
  border: 2px solid var(--fill-3);
  border-top-color: var(--center-signal);
  border-radius: 50%;
}

/* 账本列：全局 `#app .ui-table` 只管字级与分隔线，间距 / 对齐在本页补齐 */
.ui-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.ui-table th {
  padding: 8px 12px;
  font-size: 11px;
  letter-spacing: 0.08em;
  text-align: left;
  white-space: nowrap;
}

.ui-table td {
  padding: 11px 12px;
  vertical-align: middle;
}

.ui-table th:first-child,
.ui-table td:first-child {
  padding-left: 0;
}

.ui-table th:last-child,
.ui-table td:last-child {
  padding-right: 0;
}

/* 金额 / 操作列右对齐：表头规则带元素选择器，这里补同权重以上的显式声明 */
.ui-table th.files-end,
.ui-table td.files-end {
  text-align: right;
}

@media (max-width: 720px) {
  .files-head {
    align-items: stretch;
  }

  .files-head-tools {
    justify-content: space-between;
  }

  .ui-btn {
    min-height: var(--hit-target);
  }

  .files-dispatch {
    padding: 12px;
  }

  .files-dispatch-select {
    flex: 1 1 200px;
  }

  .files-dispatch-note {
    flex: 1 1 100%;
    margin-left: 0;
  }

  .files-ledger {
    padding: var(--space-2) var(--space-3);
  }
}
</style>
