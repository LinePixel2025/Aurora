<script setup lang="ts">
/**
 * 控制台（docs/12 §10）：`设备列表 | 会话流 | 控制面板` 三栏。
 *
 * 编辑刊物口径：三栏 = 「设备账本 | 文章正文 | 编者按」—— 顶栏是刊头（衬线设备名 +
 * 细线），主列是正文（860px 中轴），右栏是可收起的面板。
 *
 * - 主区独占全高，内容列 860px 中轴（与桌面端同一阅读动线）；右侧面板可收起（存 localStorage）；
 * - 待办栏（确认卡 + 提问卡）常驻主区顶部 —— 本地会话来源的卡片没有会话视图，只能在这里处理；
 * - 吸底跟随复用共享的 `useStickToBottom`（语义与桌面端逐字一致：意图只由真实输入发起、
 *   250ms 窗口按之后的读数重判、非跟随时显示「回到最新」）；
 * - ≤720px 单栏：设备列表与控制面板收进覆盖式抽屉，点开会话自动收起。
 */
import { computed, ref, watch } from 'vue'
import {
  activeSession,
  clientsSorted,
  openRemoteSession,
  selectedEntry,
  selectClient,
  sessionViewTick,
  showNotice,
  startSession,
  state,
} from '../state'
import { transferFile } from '../lib/file-transfer'
import { transferMode } from '../lib/transfer-mode'
import { PanelRight, Paperclip, Plus, useStickToBottom } from '@aurora/shared/browser'
import ClientRail from '../components/console/ClientRail.vue'
import MessageStream from '../components/console/MessageStream.vue'
import Composer from '../components/console/Composer.vue'
import SessionPanel from '../components/console/SessionPanel.vue'
import PendingBar from '../components/console/PendingBar.vue'
import UsageStrip from '../components/console/UsageStrip.vue'
import FileStrip from '../components/console/FileStrip.vue'
import TransferModePicker from '../components/TransferModePicker.vue'

const PANEL_KEY = 'aurora-center-panel-collapsed'

const contentRef = ref<HTMLElement | null>(null)
const { following, stick } = useStickToBottom(() => contentRef.value)

const panelCollapsed = ref(window.localStorage.getItem(PANEL_KEY) === '1')
const drawer = ref<'none' | 'rail' | 'panel'>('none')
const creating = ref(false)
const createError = ref('')

watch(panelCollapsed, (collapsed) => {
  window.localStorage.setItem(PANEL_KEY, collapsed ? '1' : '0')
})

/* 打开会话（含新建）后收起移动端抽屉：手机上主区才是主角 */
watch(sessionViewTick, () => {
  drawer.value = 'none'
})

const entry = computed(() => selectedEntry.value)
const session = computed(() => activeSession.value)

const remoteDisabled = computed(() => entry.value?.status?.center.allowRemoteSession === false)
const offline = computed(() => entry.value !== null && !entry.value.client.online)

const emptyHint = computed(() => {
  if (entry.value === null) {
    return '左侧还没有设备。在客户端的设置页开启 Aurora Center 并登录后，它会出现在这里。'
  }
  if (offline.value) return '这台设备已离线。它重新上线后（客户端会自动重连）就能继续操作。'
  if (remoteDisabled.value) {
    return '这台设备没有允许「远程会话」。请在客户端的设置页打开 Aurora Center 的对应开关。'
  }
  return ''
})

async function create(): Promise<void> {
  const target = entry.value
  if (target === null || creating.value) return
  creating.value = true
  createError.value = ''
  try {
    await startSession(target.client.clientId)
  } catch (error) {
    createError.value = error instanceof Error ? error.message : String(error)
  } finally {
    creating.value = false
  }
}

function onSelect(clientId: string): void {
  selectClient(clientId)
  drawer.value = 'none'
}

/** 设备列表点「新建会话」：先切到该设备再建（列表项与当前选中项可能不是同一台） */
async function createFor(clientId: string): Promise<void> {
  if (state.selectedClientId !== clientId) selectClient(clientId)
  await create()
}

/**
 * 「回到最新」走平滑滚动，但尊重系统「减少动态效果」：命中的用户是**主动**关掉动画的，
 * 平滑滚动的时间轴对他们同样属于"多余的动态"（与桌面端 `MessageList.jumpToLatest` 同款）。
 */
function jumpToLatest(): void {
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  stick(reduceMotion ? 'auto' : 'smooth')
}

function openSession(sessionId: string): void {
  const clientId = entry.value?.client.clientId
  if (clientId === undefined) return
  openRemoteSession(clientId, sessionId)
}

const sessionList = computed(() => entry.value?.remoteSessions ?? [])

/* ── 发送文件给客户端（docs/12 §5，本轮）─────────────────────────────
 * 门控口径同语音：客户端没有允许文件传输（`center.allowFileTransfer`）时
 * **连按钮都不渲染**（不是 disabled）—— 能力位来自 `ClientStatus.center`。 */
const fileInput = ref<HTMLInputElement | null>(null)
const sendingFile = ref(false)
const canSendFile = computed(
  () =>
    entry.value !== null &&
    entry.value.client.online &&
    entry.value.status?.center.allowFileTransfer === true,
)

function pickFile(): void {
  fileInput.value?.click()
}

async function onFilePicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = '' // 同一个文件连发两次也要触发 change
  const target = entry.value
  if (!file || target === null || sendingFile.value) return
  sendingFile.value = true
  try {
    const result = await transferFile(
      file,
      target.client.clientId,
      transferMode.value,
      () => undefined,
    )
    const channel = result.channel === 'lan' ? '局域网直传' : 'Center 中转'
    showNotice(
      `已通过${channel}发送 ${file.name}` +
        (result.path === undefined ? '' : `，保存到 ${result.path}`),
    )
  } catch (error) {
    showNotice(`发送文件失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    sendingFile.value = false
  }
}
</script>

<template>
  <div class="console" data-panel="console">
    <aside
      class="rail-drawer glass-shell rail-surface anim-shell-left"
      data-field="rail-container"
      :class="{ 'drawer-open': drawer === 'rail' }"
    >
      <ClientRail
        :entries="clientsSorted"
        :selected-id="state.selectedClientId"
        @select="onSelect"
        @create="createFor"
      />
    </aside>
    <Transition name="fade">
      <div v-if="drawer !== 'none'" class="scrim" @click="drawer = 'none'" />
    </Transition>

    <section class="main">
      <div class="main-head">
        <button
          type="button"
          class="head-btn rail-toggle"
          data-action="console.open-rail"
          @click="drawer = drawer === 'rail' ? 'none' : 'rail'"
        >
          设备
        </button>
        <div class="masthead">
          <span class="ed-eyebrow masthead-kicker">Aurora / Console</span>
          <div class="masthead-line">
            <span class="main-title ed-serif">{{ entry?.client.name ?? '未选择设备' }}</span>
            <span v-if="entry" class="main-sub">
              {{ entry.client.online ? '在线' : '离线' }} ·
              {{ entry.status?.mode ?? entry.client.mode }}
            </span>
          </div>
        </div>
        <span class="grow" />
        <TransferModePicker v-if="canSendFile" field="console.transfer-mode" compact />
        <button
          v-if="canSendFile"
          type="button"
          class="head-btn"
          data-action="console.send-file"
          :disabled="sendingFile"
          title="按所选方式发送本机文件到该客户端（保存到它的下载目录）"
          @click="pickFile"
        >
          <Paperclip :size="13" :stroke-width="1.8" aria-hidden="true" />
          {{ sendingFile ? '发送中…' : '发送文件' }}
        </button>
        <input
          ref="fileInput"
          type="file"
          class="hidden-file-input"
          data-field="console.send-file-input"
          @change="onFilePicked"
        />
        <button
          v-if="session"
          type="button"
          class="head-btn"
          data-action="console.jump-latest"
          @click="jumpToLatest()"
        >
          回到最新
        </button>
        <button
          type="button"
          class="head-btn panel-toggle"
          data-action="console.toggle-panel"
          :title="panelCollapsed ? '展开控制面板' : '收起控制面板'"
          @click="panelCollapsed = !panelCollapsed"
        >
          <PanelRight :size="14" :stroke-width="1.8" aria-hidden="true" />
        </button>
      </div>

      <div class="stack">
        <PendingBar />

        <!-- data-session-id：给验证 harness 一个"当前会话是哪一个"的稳定读数
             （新建会话的 id 由服务器分配，网页这边只能从 DOM 上取） -->
        <div class="thread" :data-session-id="session?.sessionId ?? ''">
          <div ref="contentRef" class="thread-inner">
            <template v-if="session && entry">
              <UsageStrip :entry="entry" :session="session" />
              <FileStrip :entry="entry" />
              <MessageStream
                :session="session"
                :entry="entry"
                :following="following"
                @jump-latest="jumpToLatest()"
              />
            </template>

            <div v-else class="centered-note thread-empty">
              <span class="ed-eyebrow">No session</span>
              <template v-if="emptyHint === '' && entry !== null">
                <p class="thread-empty-line">这台设备还没有打开的会话。</p>
                <button
                  type="button"
                  class="btn-primary"
                  :disabled="creating"
                  data-action="console.new-session"
                  @click="create()"
                >
                  <Plus :size="14" :stroke-width="1.8" aria-hidden="true" />
                  {{ creating ? '正在创建…' : '新建远程会话' }}
                </button>
                <p v-if="createError" class="err">{{ createError }}</p>
                <ul v-if="sessionList.length > 0" class="session-choices">
                  <li v-for="item in sessionList.slice(0, 6)" :key="item.sessionId">
                    <button
                      type="button"
                      class="session-choice"
                      data-action="console.open-session"
                      @click="openSession(item.sessionId)"
                    >
                      {{ item.title || item.sessionId }}
                    </button>
                  </li>
                </ul>
              </template>
              <p v-else class="thread-empty-line">{{ emptyHint }}</p>
            </div>
          </div>
        </div>

        <Composer v-if="session && entry" :session="session" :entry="entry" />
      </div>
    </section>

    <aside
      class="panel-drawer glass-shell rail-surface rail-surface-end anim-shell-right"
      data-field="panel-container"
      :class="{ collapsed: panelCollapsed, 'drawer-open': drawer === 'panel' }"
    >
      <SessionPanel :entry="entry" :session="session" />
    </aside>

    <nav class="mobile-tabs">
      <button
        type="button"
        class="head-btn"
        data-action="console.open-rail-mobile"
        @click="drawer = drawer === 'rail' ? 'none' : 'rail'"
      >
        设备
      </button>
      <button
        type="button"
        class="head-btn"
        data-action="console.open-panel-mobile"
        @click="drawer = drawer === 'panel' ? 'none' : 'panel'"
      >
        控制面板
      </button>
    </nav>
  </div>
</template>

<style scoped>
.console {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  /* 背景交给壳层氛围层（App.vue ::before），不透明会把玻璃要磨的光斑盖住 */
  background: transparent;
}

.rail-drawer {
  width: 280px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

/*
 * 刊头：衬线设备名 + 极细朱砂强调线。不铺玻璃 —— 壳层顶栏已经是玻璃，
 * 这里再叠一层只会把纸面噪点磨掉，观感变成两层半透明。
 */
.main-head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 10px var(--space-4);
  border-bottom: 1px solid var(--ed-rule-strong);
  min-height: 56px;
}

.masthead {
  display: grid;
  gap: 3px;
  min-width: 0;
}

.masthead-kicker {
  font-size: 9px;
  letter-spacing: 0.24em;
}

.masthead-line {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}

.main-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.2;
}

.main-sub {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.02em;
}

.grow {
  flex: 1 1 auto;
}

/* 刊头按钮：细线小字，悬停才出边框（不去抢正文的注意力） */
.head-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  min-height: var(--control-h-sm);
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 2px;
  background: transparent;
  color: var(--text-muted);
  font-size: 11.5px;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    border-color var(--transition-fast),
    background-color var(--transition-fast),
    color var(--transition-fast);
}

.head-btn:hover {
  border-color: var(--ed-rule-strong);
  background: var(--center-card);
  color: var(--text-primary);
}

.head-btn:disabled {
  color: var(--text-muted);
  cursor: default;
}

.rail-toggle {
  display: none;
}

/*
 * 「发送文件」用的隐藏 file input（本轮 docs/12 §5）：`display: none` 的元素
 * 仍然可以被 `.click()` 程序化触发，因此不必用「视觉隐藏但占位」那套写法。
 */
.hidden-file-input {
  display: none;
}

.stack {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0 var(--space-5);
  gap: var(--space-2);
}

/* 会话流的滚动容器（吸底状态机从内容根向上找到的它） */
.thread {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
}

.thread-inner {
  max-width: 860px;
  margin: 0 auto;
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

.thread-inner > * {
  min-width: 0;
}

/* 空态：像空白扉页 —— 眉题 + 一句说明 + 朱砂主按钮 */
.thread-empty {
  gap: var(--space-2);
  padding: var(--space-8) var(--space-4);
}

.thread-empty-line {
  margin: 0;
  max-width: 46ch;
  color: var(--text-muted);
  font-size: var(--text-sm);
  line-height: 1.85;
}

.session-choices {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  justify-content: center;
  margin: var(--space-3) 0 0;
  padding: 0;
  list-style: none;
}

.session-choice {
  min-height: var(--control-h-xs);
  padding: 0 10px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11.5px;
  cursor: pointer;
  transition:
    border-color var(--transition-fast),
    color var(--transition-fast);
}

.session-choice:hover {
  border-color: var(--center-signal);
  color: var(--text-primary);
}

.btn-primary {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: var(--hit-target);
  padding: 0 var(--space-4);
  border: 1px solid var(--center-signal);
  border-radius: 2px;
  background: var(--center-signal);
  color: var(--center-signal-ink);
  font-size: 12.5px;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    background-color var(--transition-fast),
    border-color var(--transition-fast);
}

.btn-primary:hover {
  background: var(--center-signal-hover);
  border-color: var(--center-signal-hover);
}

.btn-primary:disabled {
  opacity: 0.6;
  cursor: default;
}

.err {
  color: var(--danger-text);
  font-size: var(--text-xs);
}

.panel-drawer {
  width: 320px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  /* 展开 / 收起是**布局级**过渡（宽度参与主区排版），提前提一层合成提示省掉首帧的抖动；
     只给这一处（及窄屏那两枚抽屉）——全站铺 `will-change` 会白占显存。 */
  transition:
    width var(--dur-base) var(--ease-spring),
    opacity var(--transition-fast);
}

.panel-drawer.collapsed {
  width: 0;
  opacity: 0;
  border-color: transparent;
}

.mobile-tabs,
.scrim {
  display: none;
}

@media (max-width: 960px) {
  .panel-drawer {
    width: 280px;
  }
}

@media (max-width: 720px) {
  /*
   * 窄屏刊头换行：中转 / 局域网两档 + 发送文件是一排固定宽度的动作，
   * 挤在刊头同一行会把设备名压成 "AURORA / CON…"（2026-12 实测）。
   * 给刊头一个 160px 的 flex-basis，动作行整体落到下一行；模式仍可切换。
   */
  .main-head {
    flex-wrap: wrap;
    row-gap: 6px;
  }

  .masthead {
    flex: 1 1 160px;
  }

  .grow {
    display: none;
  }

  .console {
    grid-template-columns: minmax(0, 1fr);
    /* 两行：主区吃掉剩余高度、底部标签栏按内容高（不写这一行，grid 的默认 stretch 会把
       标签栏拉成半屏高的巨型胶囊 —— harness 的 tabsHeight 读数实测 245px） */
    grid-template-rows: minmax(0, 1fr) auto;
    position: relative;
  }

  .rail-drawer,
  .panel-drawer {
    position: absolute;
    top: 0;
    bottom: 0;
    z-index: var(--z-flyout);
    width: min(84vw, 320px);
    box-shadow: var(--shadow-3);
    /* 移动端抽屉浮在消息流上（身后只有半透明 scrim），半透明 `--fill-1` 会把底下
       内容透出来 —— 换成它的不透明等价物 `--bg-raised`（桌面观感 = bg-base + fill-1 叠加） */
    /* 移动端抽屉覆盖消息流，必须保持不透明；玻璃只保留边框与阴影层次。 */
    background-color: var(--bg-raised);
    opacity: 0;
    pointer-events: none;
    /* 窄屏两枚抽屉走的是 transform + opacity（合成器属性），覆盖掉桌面那份 `width` 提示 */
    will-change: transform, opacity;
    transition:
      transform var(--dur-base) var(--ease-spring),
      opacity var(--transition-fast);
    /* 移动端抽屉的关闭态本身依赖 opacity / transform；共享入场动画使用
       animation-fill-mode: both，终帧会持续覆盖这两个属性，导致抽屉视觉上一直打开。 */
    animation: none;
  }

  .rail-drawer {
    left: 0;
    transform: translateX(-8px);
  }

  .panel-drawer {
    right: 0;
    transform: translateX(8px);
    width: min(84vw, 320px);
  }

  .rail-drawer.drawer-open,
  .panel-drawer.drawer-open {
    opacity: 1;
    pointer-events: auto;
    transform: translateX(0);
  }

  .scrim {
    display: block;
    position: absolute;
    inset: 0;
    z-index: var(--z-sticky);
    background: var(--overlay-scrim);
  }

  .stack {
    padding: 0 var(--space-3);
  }

  .rail-toggle {
    display: inline-flex;
    min-height: var(--hit-target);
  }

  .panel-toggle {
    display: none;
  }

  .mobile-tabs {
    display: flex;
    gap: var(--space-2);
    padding: 6px var(--space-3) calc(6px + env(safe-area-inset-bottom, 0));
    border-top: 1px solid var(--ed-rule-strong);
  }

  .mobile-tabs .head-btn {
    flex: 1 1 0;
    justify-content: center;
    border-color: var(--ed-rule);
    min-height: var(--hit-target);
  }
}
</style>
