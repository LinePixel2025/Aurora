<script setup lang="ts">
/**
 * 控制台左栏：接入的客户端（设备）账本。
 *
 * 编辑刊物口径：一位设备 = 账本里的一条记录（编号 + 在线点 + 名称 + 模式 / 平台，
 * 次行最近活跃时间，末行能力位标注）。选中条用朱砂左侧细线 + 浅底，像被圈出的条目。
 *
 * 每台设备的能力位照抄 `client.status` 快照里的原始值 —— 桌面端「麦克风 / 朗读按钮
 * 不出现」这类问题在网页端第一眼就能看出是哪一位没到位；状态快照未到时整行显示
 * 「等待状态…」，而不是把能力位当成 false 静默隐藏。
 */
import { computed, ref } from 'vue'
import { motion } from 'motion-v'
import type { CenterProjectOption } from '@aurora/shared'
import { FolderOpen, Plus } from '@aurora/shared/browser'
import type { ClientEntry } from '../../state'
import { formatTime, modeLabel, platformLabel } from '../../lib/format'

const props = defineProps<{
  entries: ClientEntry[]
  selectedId: string
  activeSessionId?: string
}>()

const emit = defineEmits<{
  (event: 'select', clientId: string): void
  (event: 'create', clientId: string, projectId: string): void
  (event: 'openSession', clientId: string, sessionId: string): void
  (event: 'addProject', clientId: string): void
}>()

const onlineCount = computed(() => props.entries.filter((entry) => entry.client.online).length)
const countLabel = computed(() => `${props.entries.length} 台 · ${onlineCount.value} 在线`)

const selectedEntry = computed(
  () => props.entries.find((entry) => entry.client.clientId === props.selectedId) ?? null,
)
const selectedProjects = computed<CenterProjectOption[]>(() => selectedEntry.value?.projects ?? [])
const sessions = computed(() => selectedEntry.value?.remoteSessions ?? [])

function projectSessions(projectId: string) {
  return sessions.value.filter((item) => (item.projectId ?? '') === projectId).slice(0, 5)
}

const unboundSessions = computed(() => projectSessions(''))
const showWorkspace = computed(() => {
  const entry = selectedEntry.value
  return entry !== null && entry.client.online && entry.status?.center.allowRemoteSession === true
})

const collapsedProjects = ref(new Set<string>())
function toggleProject(projectId: string): void {
  const next = new Set(collapsedProjects.value)
  if (next.has(projectId)) next.delete(projectId)
  else next.add(projectId)
  collapsedProjects.value = next
}

/** 账本编号（01 / 02 …）；前 8 条错峰入场，再多就不叠延迟 */
function folio(index: number): string {
  return String(index + 1).padStart(2, '0')
}

function stagger(index: number): number {
  return index < 8 ? index * 0.04 : 0
}
</script>

<template>
  <aside class="rail" data-panel="rail" aria-label="客户端设备">
    <header class="rail-head">
      <div class="rail-head-copy">
        <span class="ed-eyebrow rail-eyebrow">Device ledger</span>
        <span class="rail-title ed-serif">设备账本</span>
      </div>
      <span class="rail-count">{{ countLabel }}</span>
    </header>

    <div v-if="entries.length === 0" class="rail-empty">
      <p class="rail-empty-title ed-serif">还没有客户端接入</p>
      <p class="rail-empty-note">
        在 Aurora 桌面端的设置里登录 Center 账号并开启 Center，设备就会出现在这里。
      </p>
    </div>

    <ul v-else class="rail-list">
      <motion.li
        v-for="(entry, index) in entries"
        :key="entry.client.clientId"
        class="rail-item"
        :initial="{ opacity: 1, y: 6 }"
        :animate="{ opacity: 1, y: 0 }"
        :transition="{ duration: 0.3, delay: stagger(index), ease: [0.16, 0.84, 0.3, 1] }"
      >
        <button
          type="button"
          class="rail-row hover-fill"
          :class="{ active: entry.client.clientId === selectedId }"
          data-field="rail.client-row"
          :data-client-id="entry.client.clientId"
          @click="emit('select', entry.client.clientId)"
        >
          <span class="rail-line">
            <span class="rail-folio ed-folio">{{ folio(index) }}</span>
            <i
              class="rail-dot"
              :class="{ on: entry.client.online }"
              data-field="rail.online-dot"
              aria-hidden="true"
            />
            <span class="rail-name">{{ entry.client.name }}</span>
            <span class="rail-chip">{{ modeLabel(entry.client.mode) }}</span>
            <span class="rail-chip">{{ platformLabel(entry.client.platform) }}</span>
          </span>
          <span class="rail-meta">最近活跃 {{ formatTime(entry.client.lastSeenAt) }}</span>
          <span class="rail-caps">
            <span v-if="entry.status === null" class="rail-cap" data-field="rail.no-status">
              等待状态…
            </span>
            <template v-else>
              <span
                v-if="entry.status?.voice?.stt === true"
                class="rail-cap"
                data-field="rail.voice-stt"
              >
                语音输入
              </span>
              <span
                v-if="entry.status?.voice?.tts === true"
                class="rail-cap"
                data-field="rail.voice-tts"
              >
                朗读
              </span>
              <span
                v-if="entry.status?.center.allowRemoteSession === true"
                class="rail-cap"
                data-field="rail.remote-session"
              >
                允许远程会话
              </span>
            </template>
          </span>
        </button>

        <!-- 新建会话只对选中的设备出现：它是"选中项的操作"，不占未选中行的版面 -->
        <div v-if="entry.client.clientId === selectedId" class="rail-actions">
          <button
            type="button"
            class="rail-new"
            data-action="rail.new-session"
            :title="`在 ${entry.client.name} 上新建未绑定项目的会话`"
            @click="emit('create', entry.client.clientId, '')"
          >
            <Plus :size="12" :stroke-width="1.8" aria-hidden="true" />
            新建会话
          </button>
        </div>
      </motion.li>
    </ul>

    <!-- 选中设备的对话工作区：项目分组 + 各组会话 + 添加项目 -->
    <section v-if="showWorkspace && selectedEntry" class="workspace" data-field="rail.workspace">
      <div class="workspace-head">
        <span class="workspace-title ed-eyebrow">Projects · 对话项目</span>
        <button
          type="button"
          class="workspace-add"
          data-action="rail.add-project"
          title="选择客户端文件夹并添加项目"
          @click="emit('addProject', selectedEntry.client.clientId)"
        >
          <FolderOpen :size="13" :stroke-width="1.8" aria-hidden="true" />
          <span>添加项目</span>
        </button>
      </div>

      <div class="workspace-scroll">
        <div
          v-for="project in selectedProjects"
          :key="project.id"
          class="project-group"
          data-field="rail.project-group"
          :data-project-id="project.id"
        >
          <div class="project-head">
            <button
              type="button"
              class="project-toggle"
              :title="project.root || project.name"
              @click="toggleProject(project.id)"
            >
              <FolderOpen :size="13" :stroke-width="1.8" aria-hidden="true" />
              <span class="project-label">{{ project.name }}</span>
              <span class="project-count">{{ projectSessions(project.id).length }}</span>
            </button>
            <button
              type="button"
              class="project-plus"
              :data-project-plus="project.id"
              data-action="rail.project-new"
              title="在此项目下新建会话"
              @click="emit('create', selectedEntry.client.clientId, project.id)"
            >
              <Plus :size="13" :stroke-width="1.9" aria-hidden="true" />
            </button>
          </div>
          <ul v-if="!collapsedProjects.has(project.id)" class="project-sessions">
            <li v-for="item in projectSessions(project.id)" :key="item.sessionId">
              <button
                type="button"
                class="session-link"
                :class="{ active: item.sessionId === activeSessionId }"
                data-field="rail.session-item"
                :data-session-id="item.sessionId"
                @click="emit('openSession', selectedEntry.client.clientId, item.sessionId)"
              >
                {{ item.title || '远程会话' }}
              </button>
            </li>
            <li v-if="projectSessions(project.id).length === 0" class="group-empty">
              <button
                type="button"
                class="group-start"
                @click="emit('create', selectedEntry.client.clientId, project.id)"
              >
                在此项目开始第一段对话
              </button>
            </li>
          </ul>
        </div>

        <div v-if="selectedProjects.length === 0" class="workspace-empty">
          还没有项目。添加客户端上的一个文件夹，就能围绕它组织对话。
        </div>

        <div class="project-group unbound-group" data-field="rail.unbound-group">
          <div class="project-head">
            <span class="project-toggle">
              <span class="project-label">未绑定项目</span>
              <span class="project-count">{{ unboundSessions.length }}</span>
            </span>
            <button
              type="button"
              class="project-plus"
              data-action="rail.unbound-new"
              title="新建未绑定项目的会话"
              @click="emit('create', selectedEntry.client.clientId, '')"
            >
              <Plus :size="13" :stroke-width="1.9" aria-hidden="true" />
            </button>
          </div>
          <ul v-if="unboundSessions.length > 0" class="project-sessions">
            <li v-for="item in unboundSessions" :key="item.sessionId">
              <button
                type="button"
                class="session-link"
                :class="{ active: item.sessionId === activeSessionId }"
                data-field="rail.session-item"
                :data-session-id="item.sessionId"
                @click="emit('openSession', selectedEntry.client.clientId, item.sessionId)"
              >
                {{ item.title || '远程会话' }}
              </button>
            </li>
          </ul>
        </div>
      </div>
    </section>
  </aside>
</template>

<style scoped>
.rail {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
  min-height: 0;
  padding: var(--space-4) var(--space-2) var(--space-2);
  /* 列表要拿到受限高度才能在自身内滚动 */
  flex: 1 1 auto;
}

.rail-head {
  display: flex;
  align-items: flex-end;
  gap: var(--space-2);
  padding: 0 var(--space-2) var(--space-2);
  border-bottom: 1px solid var(--ed-rule-strong);
}

.rail-head-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.rail-eyebrow {
  font-size: 9px;
  letter-spacing: 0.24em;
}

.rail-title {
  color: var(--text-primary);
  font-size: 17px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.15;
}

.rail-count {
  margin-left: auto;
  padding-bottom: 2px;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
  font-variant-numeric: var(--num-tabular);
  white-space: nowrap;
}

.rail-empty {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-4) var(--space-3);
  text-align: center;
}

.rail-empty-title {
  margin: 0;
  color: var(--text-secondary);
  font-size: 15px;
  font-weight: 600;
}

.rail-empty-note {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.8;
}

.rail-list {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
  flex: 0 1 auto;
  max-height: 46%;
  overflow-y: auto;
  min-height: 0;
}

.rail-item {
  contain: layout paint style;
  display: flex;
  flex-direction: column;
}

/* 条目之间只留一条细线（末条不画），像账本的横格 */
.rail-item:not(:last-child) {
  border-bottom: 1px solid var(--ed-rule);
}

/*
 * 行的 hover 底色走共享 `.hover-fill`（与桌面端侧栏同款）：只留颜色过渡在本组件。
 * `.active` 用复合选择器提高特异性压过 `.hover-fill:hover` —— 选中行悬停时
 * 不该退成 hover 那一档。
 */
.rail-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  min-height: 44px;
  padding: 10px var(--space-2);
  text-align: left;
  color: var(--text-secondary);
  transition:
    color var(--transition-fast),
    background-color var(--transition-fast);
}

.rail-row.hover-fill.active {
  background: var(--center-active);
  box-shadow: inset 2px 0 0 var(--center-signal);
  color: var(--text-primary);
}

.rail-line {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}

.rail-folio {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-size: 10px;
}

.rail-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--status-idle);
}

/* 在线 = 呼吸（共享 `aurora-breathe`）；离线保持静态灰点 —— 它在等下一次上线，不是"活着" */
.rail-dot.on {
  background: var(--status-ok);
  animation: aurora-breathe var(--dur-breathe) var(--ease-standard) infinite;
}

.rail-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: var(--weight-medium);
  color: var(--text-primary);
}

/* 模式 / 平台：账本页边的速记，方框细线而不是彩色胶囊 */
.rail-chip {
  flex: 0 0 auto;
  padding: 0 5px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  color: var(--text-muted);
  font-size: 10px;
  line-height: 1.7;
  letter-spacing: 0.02em;
}

.rail-meta {
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
  font-variant-numeric: var(--num-tabular);
}

.rail-caps {
  display: flex;
  flex-wrap: wrap;
  gap: 4px var(--space-2);
}

/* 能力位：朱砂小点 + 说明，像条目下的脚注标注 */
.rail-cap {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-muted);
  font-size: 10px;
  letter-spacing: 0.02em;
}

.rail-cap::before {
  content: '';
  flex: 0 0 auto;
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: var(--center-signal);
}

/* 操作行只随选中项渲染，底色与选中行连成一片 */
.rail-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 36px;
  padding: 0 var(--space-2) 10px;
  background: var(--center-active);
  box-shadow: inset 2px 0 0 var(--center-signal);
}

.rail-new {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid var(--center-signal);
  border-radius: 2px;
  background: transparent;
  color: var(--accent-text);
  font-size: 11.5px;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    background-color var(--transition-fast),
    color var(--transition-fast),
    border-color var(--transition-fast);
}

.rail-new:hover {
  background: var(--center-signal);
  border-color: var(--center-signal);
  color: var(--center-signal-ink);
}

.rail-blocked {
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.workspace {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  padding-top: var(--space-2);
  border-top: 1px solid var(--ed-rule-strong);
}

.workspace-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: 0 var(--space-2) var(--space-2);
}

.workspace-title {
  font-size: 9px;
  letter-spacing: 0.16em;
}

.workspace-add {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 8px;
  border: 1px solid var(--ed-rule-strong);
  border-radius: 2px;
  background: var(--ed-paper-raised);
  color: var(--accent-text);
  font-size: 11px;
  cursor: pointer;
}

.workspace-add:hover {
  border-color: var(--center-signal);
}

.workspace-scroll {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}

.project-group {
  border-radius: 2px;
}

.project-head {
  display: flex;
  align-items: center;
  gap: 2px;
}

.project-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 32px;
  padding: 0 var(--space-2);
  border: none;
  background: transparent;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.project-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
}

.project-count {
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
}

.project-plus {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  margin-right: 4px;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.project-plus:hover {
  background: var(--fill-2);
  color: var(--center-signal);
}

.project-sessions {
  margin: 0 0 4px 20px;
  padding: 0 0 0 8px;
  border-left: 1px solid var(--ed-rule);
  list-style: none;
}

.session-link {
  display: block;
  width: 100%;
  min-height: 28px;
  padding: 3px 8px;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11.5px;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.session-link:hover {
  background: var(--fill-2);
  color: var(--text-primary);
}

.session-link.active {
  background: var(--center-active);
  color: var(--accent-text);
  font-weight: 600;
}

.group-empty {
  padding: 0 8px 4px;
}

.group-start {
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 10.5px;
  text-align: left;
  cursor: pointer;
}

.group-start:hover {
  color: var(--accent-text);
}

.workspace-empty {
  padding: var(--space-2);
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.7;
}

/* 窄屏（抽屉态）：设备列表保持竖排，卡片占满抽屉宽度，纵向滚动挑选 */
@media (max-width: 720px) {
  .rail {
    flex: 1 1 auto;
    height: 100%;
    min-width: 0;
  }

  .rail-item {
    width: 100%;
  }

  .rail-new {
    min-height: var(--hit-target);
  }
}
</style>
