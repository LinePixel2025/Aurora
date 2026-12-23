<script setup lang="ts">
/**
 * 项目 / 文件夹选择弹窗（docs/12 §10「项目工作区与文件夹选择」）。
 *
 * 浏览器不能弹被控电脑的系统目录框，所以右侧内嵌 `project.browse` 目录浏览器：
 * 只列子目录、可切盘符 / 返回上级 / 路径直达 / 新建子文件夹；点「选择此文件夹」
 * 经 `project.add` 追加到客户端 `projects.list` 后回传所选项目。
 */
import { computed, ref, watch } from 'vue'
import type { CenterDirectoryListing, CenterProjectOption } from '@aurora/shared'
import { ArrowUp, Check, FolderOpen, Plus, RotateCw, X } from '@aurora/shared/browser'
import type { ClientEntry } from '../../state'
import {
  addProjectDirectory,
  browseClientFolders,
  listProjects,
  makeClientFolder,
} from '../../state'

const props = defineProps<{
  open: boolean
  entry: ClientEntry | null
  /** 空态选择「新建会话的项目」时允许点「不绑定项目」；会话内改绑同样允许 */
  allowUnbound?: boolean
  busy?: boolean
}>()

const emit = defineEmits<{
  close: []
  pick: [project: CenterProjectOption | null]
}>()

const projects = computed<CenterProjectOption[]>(() => props.entry?.projects ?? [])
const canBrowse = computed(() => props.entry?.status?.center.projectManagement === true)
const listing = ref<CenterDirectoryListing | null>(null)
const browsing = ref(false)
const browserError = ref('')
const actionError = ref('')
const actionBusy = ref(false)
const pathInput = ref('')
const filterText = ref('')
const newFolderOpen = ref(false)
const newFolderName = ref('')
const newProjectName = ref('')

const clientId = computed(() => props.entry?.client.clientId ?? '')

const filteredEntries = computed(() => {
  const query = filterText.value.trim().toLowerCase()
  const all = listing.value?.entries ?? []
  if (query === '') return all
  return all.filter((item) => item.name.toLowerCase().includes(query))
})

const currentRegistered = computed<CenterProjectOption | undefined>(() => {
  const currentPath = listing.value?.path
  if (!currentPath) return undefined
  return projects.value.find((item) => item.root !== undefined && samePath(item.root, currentPath))
})

function samePath(a: string, b: string): boolean {
  const norm = (value: string): string => value.replace(/[\\/]+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

function errorText(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason)
  if (raw.startsWith('E_UNSUPPORTED')) {
    return '这台客户端版本过旧，不支持远程选择文件夹。请升级 Aurora 客户端后重试。'
  }
  if (raw.startsWith('E_NOT_FOUND')) return '该文件夹不存在，请检查路径后重试。'
  if (raw.startsWith('E_NOT_DIRECTORY')) return '该路径不是文件夹。'
  if (raw.startsWith('E_FORBIDDEN_PATH')) return '系统拒绝访问该目录，请换一个目录。'
  if (raw.startsWith('E_REMOTE_DISABLED')) return '这台设备未允许远程会话，请在客户端设置中开启。'
  if (raw.startsWith('E_INVALID_ARGUMENT')) return '路径或文件夹名称不合法。'
  return raw
}

async function openBrowser(path?: string): Promise<void> {
  if (!canBrowse.value || clientId.value === '') return
  browsing.value = true
  browserError.value = ''
  try {
    const next = await browseClientFolders(clientId.value, path)
    listing.value = next
    pathInput.value = next.path
    filterText.value = ''
  } catch (error) {
    browserError.value = errorText(error)
  } finally {
    browsing.value = false
  }
}

watch(
  () => [props.open, clientId.value] as const,
  ([isOpen]) => {
    if (!isOpen) return
    listing.value = null
    browserError.value = ''
    actionError.value = ''
    newFolderOpen.value = false
    newFolderName.value = ''
    newProjectName.value = ''
    void listProjects(clientId.value).catch(() => undefined)
    void openBrowser()
  },
)

async function goTo(path: string): Promise<void> {
  await openBrowser(path)
}

function submitPath(): void {
  const value = pathInput.value.trim()
  if (value !== '') void openBrowser(value)
}

async function pickRegistered(project: CenterProjectOption): Promise<void> {
  if (props.busy || actionBusy.value) return
  emit('pick', project)
}

/** 选择当前目录：已登记直接选中；未登记先 project.add 再选中 */
async function chooseCurrentFolder(): Promise<void> {
  const currentPath = listing.value?.path
  if (!currentPath || actionBusy.value || props.busy) return
  if (currentRegistered.value !== undefined) {
    emit('pick', currentRegistered.value)
    return
  }
  actionBusy.value = true
  actionError.value = ''
  try {
    const added = await addProjectDirectory(clientId.value, { root: currentPath })
    emit('pick', added)
  } catch (error) {
    actionError.value = errorText(error)
  } finally {
    actionBusy.value = false
  }
}

async function createFolderProject(): Promise<void> {
  const parent = listing.value?.path
  const folderName = newFolderName.value.trim()
  if (!parent || folderName === '' || actionBusy.value) {
    if (folderName === '') actionError.value = '请填写新文件夹名称。'
    return
  }
  actionBusy.value = true
  actionError.value = ''
  try {
    const made = await makeClientFolder(clientId.value, parent, folderName)
    const added = await addProjectDirectory(clientId.value, {
      root: made.path,
      ...(newProjectName.value.trim() === '' ? {} : { name: newProjectName.value.trim() }),
    })
    newFolderOpen.value = false
    newFolderName.value = ''
    newProjectName.value = ''
    await openBrowser(made.path)
    emit('pick', added)
  } catch (error) {
    actionError.value = errorText(error)
  } finally {
    actionBusy.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div
        v-if="open && entry"
        class="picker-scrim"
        data-panel="project-picker"
        @click.self="emit('close')"
      >
        <section
          class="picker-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="选择项目或文件夹"
          @keydown.esc="emit('close')"
        >
          <header class="picker-head">
            <div class="picker-head-copy">
              <span class="ed-eyebrow">Workspace</span>
              <h2 class="picker-title ed-serif">选择项目或文件夹</h2>
              <p class="picker-sub">
                浏览的是 {{ entry.client.name }} 上的文件夹；绑定后决定本会话的工作目录与
                AGENTS.md。
              </p>
            </div>
            <button
              type="button"
              class="icon-btn"
              aria-label="关闭"
              data-action="project-picker.close"
              @click="emit('close')"
            >
              <X :size="16" :stroke-width="1.8" aria-hidden="true" />
            </button>
          </header>

          <div class="picker-body">
            <aside class="project-pane">
              <div class="pane-label ed-eyebrow">已登记项目 · {{ projects.length }}</div>
              <div class="project-list">
                <button
                  v-if="allowUnbound !== false"
                  type="button"
                  class="project-item"
                  :class="{ selected: false }"
                  data-action="project-picker.unbound"
                  :disabled="busy || actionBusy"
                  @click="emit('pick', null)"
                >
                  <FolderOpen :size="15" :stroke-width="1.6" aria-hidden="true" />
                  <span class="project-item-main">
                    <strong>不绑定项目</strong>
                    <small>使用客户端默认工作目录</small>
                  </span>
                </button>
                <button
                  v-for="project in projects"
                  :key="project.id"
                  type="button"
                  class="project-item"
                  :data-project-id="project.id"
                  data-action="project-picker.project"
                  :disabled="busy || actionBusy"
                  @click="pickRegistered(project)"
                >
                  <FolderOpen :size="15" :stroke-width="1.6" aria-hidden="true" />
                  <span class="project-item-main">
                    <strong>{{ project.name }}</strong>
                    <small :title="project.root">{{ project.root || project.id }}</small>
                  </span>
                  <span class="project-use">选用</span>
                </button>
                <p v-if="projects.length === 0" class="empty-note">
                  还没有登记项目。在右侧浏览客户端文件夹，选好目录即可一键添加。
                </p>
              </div>
            </aside>

            <div class="browser-pane">
              <template v-if="canBrowse">
                <div class="browser-toolbar">
                  <button
                    type="button"
                    class="tool-btn"
                    :disabled="!listing?.parent || browsing"
                    title="上一级目录"
                    aria-label="上一级目录"
                    data-action="project-picker.up"
                    @click="listing?.parent && goTo(listing.parent)"
                  >
                    <ArrowUp :size="14" :stroke-width="1.8" aria-hidden="true" />
                  </button>
                  <input
                    v-model="pathInput"
                    class="path-input"
                    type="text"
                    placeholder="输入客户端绝对路径，如 D:\Projects"
                    data-field="project-picker.path"
                    @keydown.enter.prevent="submitPath"
                  />
                  <button
                    type="button"
                    class="tool-btn"
                    :disabled="browsing"
                    title="刷新目录"
                    aria-label="刷新目录"
                    @click="openBrowser(listing?.path || undefined)"
                  >
                    <RotateCw :size="13" :stroke-width="1.8" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    class="tool-btn go-btn"
                    :disabled="browsing || pathInput.trim() === ''"
                    data-action="project-picker.go"
                    @click="submitPath"
                  >
                    前往
                  </button>
                </div>

                <div v-if="listing?.drives?.length" class="drive-row">
                  <FolderOpen :size="13" :stroke-width="1.7" aria-hidden="true" />
                  <button
                    v-for="drive in listing.drives"
                    :key="drive"
                    type="button"
                    class="drive-chip"
                    :class="{ active: listing.path === drive }"
                    data-field="project-picker.drive"
                    @click="goTo(drive)"
                  >
                    {{ drive }}
                  </button>
                </div>

                <div class="dir-filter-row">
                  <input
                    v-model="filterText"
                    class="filter-input"
                    type="search"
                    placeholder="筛选当前目录下的子文件夹…"
                  />
                  <button
                    type="button"
                    class="tool-btn new-folder-toggle"
                    :class="{ active: newFolderOpen }"
                    data-action="project-picker.toggle-mkdir"
                    @click="newFolderOpen = !newFolderOpen"
                  >
                    <Plus :size="13" :stroke-width="1.8" aria-hidden="true" />
                    新建文件夹
                  </button>
                </div>

                <div v-if="newFolderOpen" class="mkdir-box" data-field="project-picker.mkdir-box">
                  <div class="mkdir-fields">
                    <input
                      v-model="newFolderName"
                      class="filter-input"
                      type="text"
                      placeholder="文件夹名（在上方当前目录内创建）"
                      data-field="project-picker.mkdir-name"
                      @keydown.enter.prevent="createFolderProject"
                    />
                    <input
                      v-model="newProjectName"
                      class="filter-input"
                      type="text"
                      placeholder="项目名（选填，默认同文件夹名）"
                      data-field="project-picker.mkdir-project-name"
                      @keydown.enter.prevent="createFolderProject"
                    />
                  </div>
                  <div class="mkdir-actions">
                    <span class="mkdir-hint">会先在客户端磁盘建文件夹，再登记为项目并选用。</span>
                    <button
                      type="button"
                      class="btn-small primary"
                      :disabled="actionBusy || newFolderName.trim() === ''"
                      data-action="project-picker.mkdir-submit"
                      @click="createFolderProject"
                    >
                      {{ actionBusy ? '处理中…' : '创建并使用' }}
                    </button>
                  </div>
                </div>

                <div class="dir-list" data-field="project-picker.dir-list">
                  <p v-if="browsing" class="empty-note">正在读取客户端目录…</p>
                  <p v-else-if="browserError !== ''" class="err" data-field="project-picker.error">
                    {{ browserError }}
                  </p>
                  <template v-else>
                    <button
                      v-for="item in filteredEntries"
                      :key="item.path"
                      type="button"
                      class="dir-row"
                      :data-dir-path="item.path"
                      data-action="project-picker.enter-dir"
                      @click="goTo(item.path)"
                    >
                      <FolderOpen :size="14" :stroke-width="1.7" aria-hidden="true" />
                      <span class="dir-name">{{ item.name }}</span>
                      <span class="dir-enter">打开</span>
                    </button>
                    <p v-if="filteredEntries.length === 0" class="empty-note">
                      {{
                        (listing?.entries.length ?? 0) === 0
                          ? '当前目录下没有子文件夹，可直接选择当前文件夹。'
                          : '没有匹配的子文件夹。'
                      }}
                    </p>
                  </template>
                </div>

                <p
                  v-if="actionError !== ''"
                  class="err action-error"
                  data-field="project-picker.action-error"
                >
                  {{ actionError }}
                </p>

                <footer class="browser-foot">
                  <span class="current-path" :title="listing?.path">
                    {{
                      currentRegistered
                        ? `已登记：${currentRegistered.name}`
                        : listing?.path || '请选择文件夹'
                    }}
                  </span>
                  <button
                    type="button"
                    class="btn-primary"
                    :disabled="!listing?.path || browsing || actionBusy || busy"
                    data-action="project-picker.choose-current"
                    @click="chooseCurrentFolder"
                  >
                    <Check :size="14" :stroke-width="2" aria-hidden="true" />
                    {{
                      actionBusy
                        ? '正在添加…'
                        : currentRegistered
                          ? '使用已登记文件夹'
                          : '添加并选择此文件夹'
                    }}
                  </button>
                </footer>
              </template>

              <div v-else class="legacy-note">
                <p class="legacy-title ed-serif">该客户端暂不支持远程目录浏览</p>
                <p class="empty-note">
                  可从左侧直接选择已登记项目；升级 Aurora
                  桌面客户端后，即可在这里浏览它的磁盘文件夹并新建项目。
                </p>
              </div>
            </div>
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.picker-scrim {
  position: fixed;
  inset: 0;
  z-index: calc(var(--z-flyout) + 20);
  display: grid;
  place-items: center;
  padding: var(--space-4);
  background: var(--overlay-scrim);
}

.picker-dialog {
  display: flex;
  flex-direction: column;
  width: min(880px, 100%);
  max-height: min(680px, calc(100vh - 48px));
  border: 1px solid var(--ed-rule-strong);
  border-radius: 2px;
  background: var(--ed-paper);
  color: var(--text-primary);
  box-shadow: var(--shadow-3);
}

.picker-head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  border-bottom: 1px solid var(--ed-rule-strong);
}

.picker-head-copy {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.picker-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.picker-sub {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.6;
}

.icon-btn {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  margin-left: auto;
  border: 1px solid transparent;
  border-radius: 2px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.icon-btn:hover {
  border-color: var(--ed-rule);
  color: var(--text-primary);
}

.picker-body {
  display: grid;
  grid-template-columns: 270px minmax(0, 1fr);
  min-height: 0;
  flex: 1 1 auto;
}

.project-pane {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-height: 0;
  padding: var(--space-4);
  border-right: 1px solid var(--ed-rule);
}

.pane-label {
  font-size: 9.5px;
  letter-spacing: 0.16em;
}

.project-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  min-height: 0;
}

.project-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  padding: 9px 10px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: var(--ed-paper-raised);
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--transition-fast);
}

.project-item:hover:not(:disabled) {
  border-color: var(--center-signal);
  color: var(--text-primary);
}

.project-item:disabled {
  opacity: 0.6;
  cursor: default;
}

.project-item-main {
  display: grid;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.project-item-main strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-size: 12.5px;
  font-weight: 600;
}

.project-item-main small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
}

.project-use {
  flex: 0 0 auto;
  color: var(--accent-text);
  font-size: 10.5px;
  opacity: 0;
}

.project-item:hover .project-use {
  opacity: 1;
}

.browser-pane {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
  min-height: 0;
  padding: var(--space-4);
}

.browser-toolbar {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}

.tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex: 0 0 auto;
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: var(--ed-paper-raised);
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
}

.tool-btn:hover:not(:disabled),
.tool-btn.active {
  border-color: var(--ed-rule-strong);
  color: var(--text-primary);
}

.tool-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.go-btn {
  color: var(--accent-text);
}

.path-input,
.filter-input {
  min-width: 0;
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: var(--ed-paper-raised);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: 12px;
}

.path-input {
  flex: 1 1 auto;
}

.filter-input {
  flex: 1 1 auto;
  font-family: inherit;
  font-size: var(--text-xs);
}

.path-input:focus,
.filter-input:focus {
  outline: none;
  border-color: var(--center-signal);
}

.drive-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--text-muted);
}

.drive-chip {
  min-height: 26px;
  padding: 0 9px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: transparent;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 11px;
  cursor: pointer;
}

.drive-chip.active {
  border-color: var(--center-signal);
  color: var(--accent-text);
}

.dir-filter-row {
  display: flex;
  gap: var(--space-2);
}

.new-folder-toggle {
  white-space: nowrap;
}

.mkdir-box {
  display: grid;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px dashed var(--ed-rule-strong);
  background: var(--center-card);
}

.mkdir-fields {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
}

.mkdir-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.mkdir-hint {
  color: var(--text-muted);
  font-size: 11px;
}

.dir-list {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 180px;
  max-height: 300px;
  overflow-y: auto;
  border: 1px solid var(--ed-rule);
  background: var(--ed-paper-raised);
}

.dir-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 34px;
  padding: 0 10px;
  border: none;
  border-bottom: 1px solid var(--ed-rule);
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
}

.dir-row:hover {
  background: var(--fill-2);
  color: var(--text-primary);
}

.dir-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
}

.dir-enter {
  color: var(--text-muted);
  font-size: 10.5px;
}

.empty-note {
  margin: 0;
  padding: var(--space-3);
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.7;
}

.err {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  color: var(--error-text);
  font-size: var(--text-xs);
  line-height: 1.6;
}

.action-error {
  border-left: 2px solid var(--status-error);
}

.browser-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding-top: var(--space-2);
  border-top: 1px solid var(--ed-rule);
}

.current-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
}

.btn-primary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--center-signal);
  border-radius: 2px;
  background: var(--center-signal);
  color: var(--center-signal-ink);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.btn-primary:hover:not(:disabled) {
  background: var(--center-signal-hover);
}

.btn-primary:disabled {
  opacity: 0.55;
  cursor: default;
}

.btn-small.primary {
  min-height: 32px;
  padding: 0 12px;
  border-color: var(--center-signal);
  background: var(--center-signal);
  color: var(--center-signal-ink);
}

.btn-small:disabled {
  opacity: 0.55;
}

.legacy-note {
  display: grid;
  gap: var(--space-2);
  align-content: center;
  flex: 1;
  padding: var(--space-5);
}

.legacy-title {
  margin: 0;
  font-size: 16px;
}

@media (max-width: 720px) {
  .picker-body {
    grid-template-columns: minmax(0, 1fr);
    overflow-y: auto;
  }

  .project-pane {
    max-height: 190px;
    border-right: none;
    border-bottom: 1px solid var(--ed-rule);
  }

  .browser-pane {
    min-height: 420px;
  }

  .mkdir-fields {
    grid-template-columns: minmax(0, 1fr);
  }

  .browser-foot {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
