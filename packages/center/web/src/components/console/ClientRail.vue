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
import { computed } from 'vue'
import { motion } from 'motion-v'
import type { ClientEntry } from '../../state'
import { formatTime, modeLabel, platformLabel } from '../../lib/format'

const props = defineProps<{ entries: ClientEntry[]; selectedId: string }>()

const emit = defineEmits<{
  (event: 'select', clientId: string): void
  (event: 'create', clientId: string): void
}>()

const onlineCount = computed(() => props.entries.filter((entry) => entry.client.online).length)
const countLabel = computed(() => `${props.entries.length} 台 · ${onlineCount.value} 在线`)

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
            v-if="entry.status?.center.allowRemoteSession === true"
            type="button"
            class="rail-new"
            data-action="rail.new-session"
            :title="`在 ${entry.client.name} 上新建远程会话`"
            @click="emit('create', entry.client.clientId)"
          >
            新建会话
          </button>
          <span v-else class="rail-blocked">该设备未允许远程会话</span>
        </div>
      </motion.li>
    </ul>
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
  flex: 1 1 auto;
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

/* 窄屏（抽屉态）：设备列表保持竖排，卡片占满抽屉宽度，纵向滚动挑选 */
@media (max-width: 720px) {
  .rail {
    flex: 0 0 auto;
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
