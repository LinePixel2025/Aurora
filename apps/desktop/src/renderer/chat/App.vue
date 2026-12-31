<script setup lang="ts">
/**
 * Aurora 主界面（BetaV2，Design/betav2-spec.md §2/§3）：1120×720 的三栏布局。
 *
 * 左栏（SessionNav）：品牌 / 新对话 / 固定项「快速对话」（切到 quick 会话）/
 * 会话列表 →「已归档 · N」分组（2026-09 新增，归档从这里进出）/ 模式徽章 + 右栏开关 + 设置。
 * 主区：头部（侧栏开关 + 会话标题 + 已归档提示条 + 清空 + Windows 式窗口按钮）→ MessageList →
 * composer（模型 / 思考等级下拉已移入 composer 工具行，对齐主流 Agent Desktop）。
 * 右栏（ContextPanel）：模式感知上下文 + 当前会话的任务清单卡。
 *
 * 旧口径（点击「快速对话」固定项切换主区会话）已废弃：快速对话在侧栏面板内完成，
 * 主区只承载普通会话。标题栏「收起」文字按钮由 WindowCaption 的「关闭」取代（隐藏语义不变）。
 *
 * 保留的既有能力：敏感工具确认卡片与 `proactive.onSensitiveTool` 订阅、TTS 自动朗读
 * （streaming false 边沿）与朗读按钮、附件拖拽 / 粘贴图片 + 卡内缩略图条、模型 / 思考等级写 provider
 * （`stripSecretFields` 剔除 apiKeyEnc/apiKeySet 后经 `settingsStore.update` 落盘）、
 * 收起 = 隐藏窗口（不 abort 正在进行的流式回复）。
 *
 * BetaV2 新增：思考过程展示（useChat 聚合 reasoning，MessageList 折叠块，受
 * `general.chat.showThinking` 门控）；麦克风语音输入（stt 门控口径同 TTS——未配置时
 * **连按钮都不渲染**，MediaRecorder webm → base64 → `stt:transcribe`）。
 *
 * 2026-09 动画轮新增：主区可在「对话流 / 子代理页面」之间切换（`view` ref，
 * docs/07 §2.3；子代理页不属于任何会话，切过去不动 chat 的会话状态）。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  AskUserRequest,
  BrowserAgentOpenEvent,
  BrowserAgentStatusEvent,
  ChatAttachmentPreview,
  LlmProviderConfig,
  PermissionMode,
  PluginPanelInfo,
  SensitiveToolRequest,
  SkillSummary,
} from '@aurora/shared'
import {
  DEFAULT_REASONING_EFFORT,
  PASTED_IMAGE_MAX_BYTES,
  resolveModelParams,
  resolvePermissionMode,
  type ReasoningEffort,
} from '@aurora/shared/browser'
import AppButton from '../shared/components/AppButton.vue'
import AppToast from '../shared/components/AppToast.vue'
import AskUserCard from '../shared/components/AskUserCard.vue'
import LiquidGlassLens from '../shared/components/LiquidGlassLens.vue'
import MessageList from '../shared/components/MessageList.vue'
import ModelPickerSelect from '../shared/components/ModelPickerSelect.vue'
import SensitiveToolCard from '../shared/components/SensitiveToolCard.vue'
import StatusDot from '../shared/components/StatusDot.vue'
import ThinkingLevelSelect from '../shared/components/ThinkingLevelSelect.vue'
import WindowCaption from '../shared/components/WindowCaption.vue'
import ZoomBadge from '../shared/components/ZoomBadge.vue'
import ComposerAttachments from './components/ComposerAttachments.vue'
import ComposerContextBar from './components/ComposerContextBar.vue'
import ComposerPermissionSelect from './components/ComposerPermissionSelect.vue'
import ComputerUseStatusBar from './components/ComputerUseStatusBar.vue'
import SlashCommandMenu from './components/SlashCommandMenu.vue'
import ContextPanel from './components/ContextPanel.vue'
import SessionTasks from './components/SessionTasks.vue'
import PlanPanel from './components/PlanPanel.vue'
import FilePreviewPanel from './components/FilePreviewPanel.vue'
import TerminalPanel from './components/TerminalPanel.vue'
import BrowserPanel, { type BrowserTarget } from './components/BrowserPanel.vue'
import CtxTabStrip from './components/CtxTabStrip.vue'
import CtxQuickAccess from './components/CtxQuickAccess.vue'
import PluginPanel from '../plugins/PluginPanel.vue'
import PluginPageFrame from '../plugins/PluginPageFrame.vue'
import SessionNav from './components/SessionNav.vue'
import SubagentPage from './components/SubagentPage.vue'
import SubagentPanel from './components/SubagentPanel.vue'
import AutomationPage from './components/AutomationPage.vue'
import TransfersPage from './components/TransfersPage.vue'
import { useChat } from '../shared/composables/useChat.js'
import { useTts } from '../shared/composables/useTts.js'
import { useWindowDrag } from '../shared/composables/useWindowDrag.js'
import {
  buildModelPickerState,
  type ModelPickerChoice,
  type ModelPickerSourceId,
} from '../shared/composables/modelPickerCore.js'
import { useCenterOfficialCatalog } from '../shared/composables/useCenterOfficialCatalog.js'
import { useCtxTabs } from './composables/useCtxTabs.js'
import {
  CTX_TABS_MAX,
  type CtxTab,
  type CtxTabKind,
  type PluginTabInfo,
} from './composables/ctxTabsCore.js'
// Agent 内置浏览器（v35，docs/06 §27）：标签 ↔ 会话映射与兼容 UA
import {
  agentSessionOfTab,
  agentTabIdOfSession,
  assignAgentTab,
  releaseAgentSession,
  releaseAgentTab,
  type AgentTabMap,
} from './composables/agentBrowserTabs.js'
import { compatUserAgent } from './composables/compatUserAgent.js'
import { appendProject, pickProjectEntry } from '../shared/projects.js'
import { useModeStore, useSettingsStore, useWindowStore } from '../shared/stores.js'
import { usePluginsStore } from '../shared/plugins-store.js'
import { isTtsConfigured } from '../shared/tts-config.js'
import { parseTodoWriteInput, type TodoRow } from '../shared/agentTodo.js'
import { filterSlashItems, planTaskOf, slashQueryOf, type SlashItem } from './slashCommands.js'
import {
  ArrowUp,
  CircleCheck,
  ClipboardList,
  Mic,
  PanelLeft,
  Trash2,
  TriangleAlert,
  X,
} from '@aurora/shared/browser'
import type { ComputerUseEvent, ComputerUseStatus } from '@aurora/shared'

const chat = useChat('chat', 'main')
// 隐藏窗口被回收重建时通过 URL `?session=<id>` 恢复原会话；普通启动不带 query 时保持默认 main。
const initialRestoreSessionId = (() => {
  const requested = new URLSearchParams(window.location.search).get('session')?.trim() ?? ''
  return /^[A-Za-z0-9_-]{1,64}$/.test(requested) ? requested : null
})()
if (initialRestoreSessionId !== null) {
  chat.sessionId.value = initialRestoreSessionId
}
const { catalog: centerCatalog } = useCenterOfficialCatalog()
const {
  sessionId,
  messages,
  sessions,
  planState,
  planVersion,
  setPlanMode,
  approvePlan,
  streaming,
  error: chatError,
  statusTone,
  reasoningTargetId,
  lastSettledRequestId,
  lastSettledAt,
  latestTurnGroupable,
  turnChangesForSession,
  subagentRuns,
  usage,
  jobs,
  pendingNotice,
  sessionStates,
  backgroundRunningCount,
  backgroundUnreadCount,
  backgroundSessionTitles,
  send: sendMessage,
  abort,
  compactContext,
  clear,
  hydrate,
  loadSessions,
  refreshJobs,
  resumeJob,
  cancelJob,
  switchSession: rawSwitchSession,
  newSession,
  setArchived,
} = chat
const windowStore = useWindowStore()
const settingsStore = useSettingsStore()
const modeStore = useModeStore()
const pluginsStore = usePluginsStore()
// 拖动统一走显式清单：主窗口头部 / 左栏品牌行可拖，按钮区显式 no-drag
const { dragClass, noDragClass } = useWindowDrag('chat')

const input = ref('')
let offActivityDraft: (() => void) | undefined
onUnmounted(() => offActivityDraft?.())
/** 左栏显隐（宽度收 0 过渡，内容固定宽被裁剪） */
const navOpen = ref(true)
/** 右栏显隐（同上；默认展开，1120px 宽下三栏并存） */
const contextOpen = ref(true)
// ── 左栏 / 右栏宽度记忆（2026-10-03，docs/07 §2.3） ──

/** 宽度存 localStorage（视图偏好不进 config schema） */
const NAV_WIDTH_KEY = 'aurora.chat.navWidth'
const NAV_WIDTH_DEFAULT = 240
const NAV_WIDTH_MIN = 200
/** 左栏上限（2026-10-03 提高）：420 → 520，且再受「主区下限」约束（见 roomFor） */
const NAV_WIDTH_MAX = 520

/**
 * 主区最小宽度（2026-10-03 用户实测）：两侧栏再宽也要给它留这么多。
 *
 * 起因：右栏上限提到 720 后，在 1120px 的窗口里拖到上限会把对话区挤成一条
 * （量出来 ~175px，消息一列一个字），窗口看着像坏了。现在两侧栏的**实际宽度**
 * 都是 `min(期望宽度, 窗口宽 − 另一侧宽度 − 本值)`，拖到头也只是把主区压到这条线。
 * 窗口最小尺寸 940（window-manager）下 200 + 280 + 460 仍然富余，这条线踩得到。
 */
const MAIN_MIN_WIDTH = 420

/** 视口宽：窗口缩放后要重算两侧的可用上限（宽度记忆是 px，不跟着窗口走） */
const viewportWidth = ref(window.innerWidth)
function onViewportResize(): void {
  viewportWidth.value = window.innerWidth
}

/** 本侧栏还能占多少：扣掉另一侧（收起的当 0）与主区下限 */
function roomFor(other: number): number {
  return Math.max(0, viewportWidth.value - other - MAIN_MIN_WIDTH)
}

const navEl = ref<HTMLElement | null>(null)

/**
 * 读一个宽度记忆值。键不存在时 `getItem` 返回 null，而 `Number(null) === 0` 是有限数 ——
 * 直接 Number() 会走进 clamp 拿到下限（右栏首版就是这个 bug：默认 384 从未生效）。
 */
function loadWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, parsed))
  } catch {
    return fallback
  }
}

function saveWidth(key: string, value: number): void {
  try {
    window.localStorage.setItem(key, String(value))
  } catch {
    /* 存不进去只是丢掉宽度记忆，不影响功能 */
  }
}

/**
 * 读一个宽度记忆值：按**绝对**上下限夹取。窗口相关的收窄不写回这里 ——
 * 存的是用户的**期望宽度**，窗口缩小只是让它暂时显示得更窄（见下方 effective 计算）。
 */
const navWidth = ref(loadWidth(NAV_WIDTH_KEY, NAV_WIDTH_DEFAULT, NAV_WIDTH_MIN, NAV_WIDTH_MAX))

function saveNavWidth(): void {
  saveWidth(NAV_WIDTH_KEY, navWidth.value)
}

function resetNavWidth(): void {
  navWidth.value = NAV_WIDTH_DEFAULT
  saveNavWidth()
}

/**
 * 侧栏拖拽调宽的公共实现（左栏 / 右栏共用，宽度记忆键与夹取范围由调用方给）。
 *
 * pointerdown 后捕获指针并挂 move / up；move 期间给 `document.body` 挂 `col-resizing`
 * （关掉宽度过渡 + 禁止选中文字），松手恢复并落 localStorage。
 * 双击复位由调用方挂在把手上（`.nav-resizer` / `.ctx-resizer` 的 dblclick）。
 *
 * ⚠️ `move.buttons === 0` 必须跳过：capture 的命中区探针会派发**合成 PointerEvent**
 * （坐标常为 0 或窗口边界），若照单全收就会把宽度算成 0 再被 clamp 到下限并写进
 * localStorage —— 2026-10-03 实跑抓到过（快照里右栏莫名 280px）。真实拖动时 buttons 恒为 1。
 * ⚠️ `setPointerCapture` 在合成事件上会抛（没有活动指针）：捕获失败只影响"指针移出把手
 * 仍能收到 move"这一条，事件监听照常挂，因此 try/catch 吞掉而不是提前 return。
 */
function startColumnResize(
  event: PointerEvent,
  options: {
    min: number
    max: number
    /** 由指针 x 坐标算出该时刻的宽度 */
    widthAt: (clientX: number) => number
    apply: (width: number) => void
    save: () => void
  },
): void {
  if (event.button !== 0) return
  event.preventDefault()
  const target = event.currentTarget
  if (!(target instanceof HTMLElement)) return
  try {
    target.setPointerCapture(event.pointerId)
  } catch {
    /* 合成事件无活动指针：照常挂监听 */
  }
  document.body.classList.add('col-resizing')
  const onMove = (move: PointerEvent): void => {
    if (move.buttons === 0) return
    options.apply(Math.min(options.max, Math.max(options.min, options.widthAt(move.clientX))))
  }
  const onUp = (): void => {
    target.removeEventListener('pointermove', onMove)
    target.removeEventListener('pointerup', onUp)
    document.body.classList.remove('col-resizing')
    options.save()
  }
  target.addEventListener('pointermove', onMove)
  target.addEventListener('pointerup', onUp)
}

/**
 * 左栏**实际生效**宽度：期望宽度再受「主区下限 + 另一侧栏」约束。
 *
 * CSS 里写的 `var(--nav-w)` 是内联进去的这个值（不是用户拖出的期望值）—— 栏内的
 * SessionNav 因此天然跟着实际宽度排版，窗口缩小时不会比 aside 还宽。
 */
const navEffWidth = computed(() => {
  const other = contextOpen.value ? ctxWidth.value : 0
  return Math.max(NAV_WIDTH_MIN, Math.min(navWidth.value, roomFor(other)))
})

/** 左栏：左缘贴窗口左缘，宽度 = 指针 x − 左栏左缘 */
function onNavResizeStart(event: PointerEvent): void {
  const left = navEl.value?.getBoundingClientRect().left ?? 0
  startColumnResize(event, {
    min: NAV_WIDTH_MIN,
    max: NAV_WIDTH_MAX,
    widthAt: (clientX) => clientX - left,
    apply: (width) => {
      navWidth.value = width
    },
    save: saveNavWidth,
  })
}

// ── 右栏多标签（浏览器式）与可拖拽调宽（2026-10-03，docs/07 §2.3） ──

/**
 * 标签状态（记账在 `composables/ctxTabsCore.ts`，这里只是接线）：
 * 一个标签 = 一个面板实例，文件 / 终端 / 浏览器可各开多个，「上下文」是单例。
 * 初始四标签「上下文 / 文件 / 终端 / 浏览器」且缺省激活「上下文」—— 旧探针读的 DOM 与
 * `chat.ctx-tab-<kind>` 锚点因此逐字保留（docs/07 §2.3）。
 */
const {
  tabs: ctxTabs,
  activeId: ctxActiveId,
  activate: activateCtxTab,
  openTab: openCtxTab,
  openPlugin: openPluginCtxTab,
  ensureKind: ensureCtxKind,
  closeTab: closeCtxTab,
  setTitle: setCtxTabTitle,
} = useCtxTabs()

/** 右栏当前是否停在「计划」标签（左栏计划入口的激活态） */
const plansOpen = computed(
  () => ctxTabs.value.find((tab) => tab.id === ctxActiveId.value)?.kind === 'plans',
)

/**
 * 已挂载过的标签（**首次激活挂载、之后常驻**，docs/07 §2.3）：文件 / 终端 / 浏览器面板
 * 切走只是 `display:none` —— 网页不重载、xterm 不重建。**上下文面板不走这条**（它维持
 * 原来的 `v-if` 口径：激活才挂载；旧任务面板已移除，这里只剩无本地状态的 ContextPanel）。
 * 用不可变 Set 换引用：`Set` 的增删不是响应式的，改引用才触发模板重算。
 */
const ctxMountedTabs = ref<Set<string>>(new Set())
watch(
  ctxActiveId,
  (id) => {
    const tab = ctxTabs.value.find((item) => item.id === id)
    if (tab === undefined || tab.kind === 'context' || tab.kind === 'tasks') return
    if (ctxMountedTabs.value.has(id)) return
    ctxMountedTabs.value = new Set(ctxMountedTabs.value).add(id)
  },
  { immediate: true },
)

/**
 * 「本次改动文件」卡片 → 右栏文件预览（2026-11-07，docs/07 §2.3）。
 *
 * 每个「文件」标签一份请求（`token` 单调递增：同一路径再点一次也要重新预览）。
 * 必须等一次 `nextTick` 再写请求：标签首次打开时面板是这一帧才挂载的，
 * 提前写进去，面板的 watch 还没建立，点击就"没反应"。
 */
const fileOpenRequests = ref<Record<string, { path: string; token: number }>>({})
let fileOpenToken = 0

/**
 * 右栏「子代理」查看器（v46，docs/07 §2.3）：焦点 = 某一次运行（callId / taskId）。
 *
 * 单例标签：再点另一枚子代理标识只**换焦点**，不会越开越多；关掉后再点会重建。
 * 标题取运行的名字（`Searcher` 这类），未命中快照时回落「子代理」。
 */
const subagentFocus = ref<{ callId: string; taskId: string } | null>(null)

async function openSubagentPanel(run: { callId: string; taskId: string }): Promise<void> {
  contextOpen.value = true
  const tab = ensureCtxKind('subagent')
  if (tab === null) {
    flashProjectNotice('error', `标签已达上限（${CTX_TABS_MAX} 个），先关掉一个`)
    return
  }
  subagentFocus.value = { callId: run.callId, taskId: run.taskId }
  // 与文件预览同款时序：首次打开时面板这一帧才挂载，等它挂好再改标题 / 写焦点。
  await nextTick()
  const hit = subagentRuns.value.find(
    (item) =>
      (run.callId !== '' && item.callId === run.callId) ||
      (run.taskId !== '' && item.taskId === run.taskId),
  )
  const name = hit?.agentName?.trim() ?? ''
  // 标签标题只用子代理名（88px 宽只放得下 4–6 个字，加前缀会把名字本身截掉）
  setCtxTabTitle(tab.id, name)
}

async function openChangedFile(path: string): Promise<void> {
  const target = path.trim()
  if (target === '') return
  contextOpen.value = true
  const tab = ensureCtxKind('files')
  if (tab === null) {
    flashProjectNotice('error', `标签已达上限（${CTX_TABS_MAX} 个），先关掉一个`)
    return
  }
  await nextTick()
  fileOpenToken += 1
  fileOpenRequests.value = {
    ...fileOpenRequests.value,
    [tab.id]: { path: target, token: fileOpenToken },
  }
}

/**
 * 开新标签（「＋」菜单）：到上限时给一条可见提示，而不是静默什么都不发生。
 * 复用窗口左下角那条提示（`chat.project-notice` 通道）—— 它在子代理 / 自动化页照样可见，
 * 语义是「壳层动作的结果」而不是「项目专用」，这里借它的位置不必新造一条 toast。
 */
function onNewCtxTab(kind: CtxTabKind): CtxTab | null {
  const opened = openCtxTab(kind)
  if (opened === null) flashProjectNotice('error', `标签已达上限（${CTX_TABS_MAX} 个），先关掉一个`)
  return opened
}

/**
 * 右栏空态的工具快捷卡片（2026-10-03，docs/07 §2.3）：右栏标签**全关**时它们是重开入口 ——
 * 先把右栏展开（用户可能把它收起过），再走与「＋」菜单同一条开标签链路
 * （含到上限时的可见提示）。开出一个标签后右栏空态卡片区就自动消失。
 */
function openCtxTabFromEmpty(kind: CtxTabKind): void {
  contextOpen.value = true
  onNewCtxTab(kind)
}

/** 打开插件面板标签（`ui.openPanel` / 「＋」菜单共用；同一面板只开一个） */
function openPluginTab(panel: PluginTabInfo): void {
  contextOpen.value = true
  const tab = openPluginCtxTab(panel)
  if (tab === null) flashProjectNotice('error', `标签已达上限（${CTX_TABS_MAX} 个），先关掉一个`)
}

/** 主进程推来的 `plugins:openPanel`：按 store 里的面板元数据补标题与图标 */
function openPluginPanelById(pluginId: string, panelId: string): void {
  const panel = pluginsStore.panels.find(
    (item) => item.pluginId === pluginId && item.id === panelId,
  )
  if (panel === undefined) return
  openPluginTab({
    pluginId,
    panelId,
    title: panel.title,
    icon: panel.icon,
  })
}

/**
 * 插件被停用 / 卸载 / 崩溃后，右栏里属于它的面板标签要跟着消失：
 * 留着只会渲染一个永远失败的请求。
 */
watch(
  () => pluginsStore.panels.map((panel) => `${panel.pluginId}.${panel.id}`),
  (keys) => {
    const available = new Set(keys)
    for (const tab of ctxTabs.value) {
      if (tab.kind !== 'plugin' || tab.plugin === undefined) continue
      if (!available.has(`${tab.plugin.pluginId}.${tab.plugin.panelId}`)) onCloseCtxTab(tab.id)
    }
  },
)

/** 标签 → 当前面板元数据（插件禁用后可能暂时找不到，模板按「不可用」处理） */
function panelOfTab(tab: CtxTab): PluginPanelInfo | undefined {
  const owner = tab.plugin
  if (owner === undefined) return undefined
  return pluginsStore.panels.find(
    (panel) => panel.pluginId === owner.pluginId && panel.id === owner.panelId,
  )
}

/** 关标签：把「已挂载」记录一并清掉（编号会被复用，留着会让新标签一开就挂载） */
function onCloseCtxTab(id: string): void {
  // Agent 控制的标签被用户关掉 = 结束该会话（主进程也会在 guest destroyed 时兜底）
  const agentSessionId = agentSessionOfTab(agentTabSessions.value, id)
  if (agentSessionId !== undefined) {
    agentTabSessions.value = releaseAgentTab(agentTabSessions.value, id)
    forgetAgentSession(agentSessionId)
    const nextRequests = { ...agentRequests.value }
    delete nextRequests[id]
    agentRequests.value = nextRequests
    void window.aurora.browser.agentStop({ sessionId: agentSessionId })
  }
  closeCtxTab(id)
  clearBrowserUserAgent(id)
  if (ctxMountedTabs.value.has(id)) {
    const next = new Set(ctxMountedTabs.value)
    next.delete(id)
    ctxMountedTabs.value = next
  }
}

/**
 * 「把某个地址交给某个标签」的唯一通道（2026-10-03，docs/07 §2.3 / docs/06 §14）：
 * 两个来源共用它 ——
 * ① `show_preview` 工具（主进程推 `preview:show`）：**复用**已有的浏览器标签
 *    （激活中的是浏览器标签就用它，否则用最近激活过的那个），没有才新建；
 * ② 网页自己要求另开标签（`target="_blank"` / `window.open`，主进程推 `browser:openTab`）：
 *    **总是新开一个**浏览器标签（那是站点的原意，别把用户当前页顶掉）。
 * `token` 单调递增 —— 同一地址在同一个标签上再次投递也必须重新导航，
 * 仅靠 url 相等判不出「又来了一次」。
 */
const panelTarget = ref<BrowserTarget | null>(null)
/** 这个目标投给哪个标签（非该标签的浏览器面板收到 null → 停在自己的主页） */
const panelTargetTabId = ref('')
let panelTokenSequence = 0
let offPreviewShow: (() => void) | null = null
let offBrowserOpenTab: (() => void) | null = null
let offAgentOpen: (() => void) | null = null
let offAgentStatus: (() => void) | null = null
let offPluginOpenPanel: (() => void) | null = null

/**
 * Agent 内置浏览器（v35，docs/06 §27）：标签 → 会话的映射与徽章状态。
 *
 * 主进程只认识 `sessionId`，右栏只认识 `tabId`；这份映射是**唯一**的对齐处
 * （纯逻辑在 `composables/agentBrowserTabs.ts`，有单测）。`agentRequests` 把建标签
 * 请求与回执配对 —— 回执必须带 requestId，主进程才能把 webContentsId 交给正确的那次打开。
 */
const agentTabSessions = ref<AgentTabMap>({})
const agentStatusDetail = ref<Record<string, string>>({})
const agentBusy = ref<Record<string, boolean>>({})
const agentRequests = ref<Record<string, string>>({})
/** 窗口的 Chromium 兼容 UA（去掉 Electron / Aurora 标识）：普通标签的缺省值，也是 UA 选择器里的默认项 */
const compatAgentUserAgent = computed(() => compatUserAgent(navigator.userAgent))
const browserUserAgentOverrides = ref<Record<string, string>>({})
const browserUserAgentRevisions = ref<Record<string, number>>({})

function setBrowserUserAgent(tabId: string, value: string): void {
  if (agentSessionOfTabId(tabId) !== null) return
  browserUserAgentOverrides.value = { ...browserUserAgentOverrides.value, [tabId]: value }
  browserUserAgentRevisions.value = {
    ...browserUserAgentRevisions.value,
    [tabId]: (browserUserAgentRevisions.value[tabId] ?? 0) + 1,
  }
  const live = ctxTabs.value.find((tab) => tab.id === tabId)
  if (live !== undefined) ctxMountedTabs.value = new Set(ctxMountedTabs.value).add(tabId)
}

function clearBrowserUserAgent(tabId: string): void {
  const next = { ...browserUserAgentOverrides.value }
  delete next[tabId]
  browserUserAgentOverrides.value = next
}

function hostOfRawUrl(raw: string): string {
  try {
    const parsed = new URL(raw)
    return parsed.hostname === '' ? raw : parsed.hostname
  } catch {
    return raw
  }
}

function agentSessionOfTabId(tabId: string): string | null {
  return agentSessionOfTab(agentTabSessions.value, tabId) ?? null
}

function agentDetailOfTab(tabId: string): string {
  const sessionId = agentSessionOfTabId(tabId)
  if (sessionId === null) return ''
  return agentStatusDetail.value[sessionId] ?? '已就绪'
}

function agentBusyOfTab(tabId: string): boolean {
  const sessionId = agentSessionOfTabId(tabId)
  return sessionId !== null && agentBusy.value[sessionId] === true
}

/**
 * 标签当前 UA：手动选择过就用覆盖值；否则普通标签缺省用 Chromium 兼容 UA，
 * Agent 标签在 `agent.browser.compatUserAgent` 关闭时保持原生 UA（空串 = 面板不设属性，
 * 否则设置开关等于失效 —— 模板不能再拿 `compatAgentUserAgent` 兜底）。
 */
function browserUserAgentForTab(tabId: string): string {
  const override = browserUserAgentOverrides.value[tabId]
  if (override !== undefined) return override
  const sessionId = agentSessionOfTabId(tabId)
  if (sessionId !== null && settingsStore.settings?.agent.browser.compatUserAgent !== true) {
    return ''
  }
  return compatAgentUserAgent.value
}

/** 会话状态（忙 / 已就绪）是两份按 sessionId 的字典，释放时一并清掉，避免长跑进程里累积 */
function forgetAgentSession(sessionId: string): void {
  const nextDetail = { ...agentStatusDetail.value }
  delete nextDetail[sessionId]
  agentStatusDetail.value = nextDetail
  const nextBusy = { ...agentBusy.value }
  delete nextBusy[sessionId]
  agentBusy.value = nextBusy
}

/**
 * 主进程请求新建 / 复用 Agent 专属浏览器标签（`browser:agentOpen`）。
 *
 * 与 `preview:show` 的区别：这条是**控制**通道，必须有回执（webContentsId）；
 * 展示仍走同一个 `panelTarget` → BrowserPanel 管线，不另造第二条打开 URL 的通道。
 * 标签到 12 上限时**明确回错**（主进程据此让工具失败），不静默。
 */
function onAgentOpen(event: BrowserAgentOpenEvent): void {
  contextOpen.value = true
  const existingTabId = agentTabIdOfSession(agentTabSessions.value, event.sessionId)
  let tab: CtxTab | null = null
  if (existingTabId !== undefined) {
    tab = ctxTabs.value.find((item) => item.id === existingTabId) ?? null
  }
  if (tab === null) tab = onNewCtxTab('browser')
  if (tab === null) {
    void window.aurora.browser.agentReport({
      requestId: event.requestId,
      sessionId: event.sessionId,
      error: `标签已达上限（${CTX_TABS_MAX} 个），先关掉一个再让 Agent 打开网页`,
    })
    return
  }
  agentTabSessions.value = assignAgentTab(agentTabSessions.value, tab.id, event.sessionId)
  agentRequests.value = { ...agentRequests.value, [tab.id]: event.requestId }
  agentStatusDetail.value = { ...agentStatusDetail.value, [event.sessionId]: '正在打开页面' }
  agentBusy.value = { ...agentBusy.value, [event.sessionId]: true }
  activateCtxTab(tab.id)
  // 初始标题优先用主进程给的名字（自测夹具 / 工具标题），否则按主机名
  const initialTitle = event.title.trim() === '' ? hostOfRawUrl(event.url) : event.title.trim()
  setCtxTabTitle(tab.id, `Agent · ${initialTitle}`)
  panelTargetTabId.value = tab.id
  // 刻意**不**把 url 投给面板（与 preview:show 的区别）：Agent 标签先停在 about:blank，
  // 由主进程在拿到 webContentsId、装好 console/network 监听后再 loadURL ——
  // 先导航再 attach 会漏掉加载期的日志与失败事件（实测踩过）。
  panelTarget.value = null
}

/**
 * Agent 会话状态（`browser:agentStatus`）：徽章文案 / 忙态 / 截图前激活标签 / 释放。
 *
 * `released` 不清空标签内容 —— 那是用户还看得见的页面，只解除 Agent 控制。
 */
function onAgentStatus(event: BrowserAgentStatusEvent): void {
  if (event.state === 'released') {
    const tabId = agentTabIdOfSession(agentTabSessions.value, event.sessionId)
    agentTabSessions.value = releaseAgentSession(agentTabSessions.value, event.sessionId)
    forgetAgentSession(event.sessionId)
    if (tabId === undefined) return
    const nextRequests = { ...agentRequests.value }
    delete nextRequests[tabId]
    agentRequests.value = nextRequests
    // 撤掉 `Agent · ` 前缀（docs/06 §27：释放后标签回到普通行为）
    const tab = ctxTabs.value.find((item) => item.id === tabId)
    if (tab !== undefined) setCtxTabTitle(tabId, tab.title.replace(/^Agent · /, ''))
    return
  }
  agentStatusDetail.value = { ...agentStatusDetail.value, [event.sessionId]: event.detail }
  agentBusy.value = {
    ...agentBusy.value,
    [event.sessionId]: event.state === 'busy' || event.state === 'opening',
  }
  if (event.focus === true) {
    const tabId = agentTabIdOfSession(agentTabSessions.value, event.sessionId)
    if (tabId !== undefined) {
      contextOpen.value = true
      activateCtxTab(tabId)
    }
  }
}

/** 面板报来 guest 的 webContentsId：回执主进程并配对 requestId */
function onAgentAttach(tabId: string, webContentsId: number): void {
  const sessionId = agentSessionOfTab(agentTabSessions.value, tabId)
  const requestId = agentRequests.value[tabId]
  if (sessionId === undefined || requestId === undefined) return
  void window.aurora.browser
    .agentReport({ requestId, sessionId, tabId, webContentsId })
    .then((result) => {
      if (result.ok) {
        const next = { ...agentRequests.value }
        delete next[tabId]
        agentRequests.value = next
        return
      }
      // 回执失败：标签退回普通状态，别让「Agent 操作中」一直挂着
      agentTabSessions.value = releaseAgentTab(agentTabSessions.value, tabId)
      forgetAgentSession(sessionId)
      flashProjectNotice('error', result.message)
    })
}

/** 用户点面板上的「停止」：结束控制（标签与页面保留），并清掉本地映射 */
function onAgentStop(tabId: string): void {
  const sessionId = agentSessionOfTab(agentTabSessions.value, tabId)
  agentTabSessions.value = releaseAgentTab(agentTabSessions.value, tabId)
  const nextRequests = { ...agentRequests.value }
  delete nextRequests[tabId]
  agentRequests.value = nextRequests
  if (sessionId === undefined) return
  forgetAgentSession(sessionId)
  void window.aurora.browser.agentStop({ sessionId })
}

/** 浏览器标签标题：Agent 标签统一加前缀，用户标签原样（docs/06 §27） */
function onBrowserTabTitle(tabId: string, title: string): void {
  setCtxTabTitle(tabId, agentSessionOfTabId(tabId) === null ? title : `Agent · ${title}`)
}

/**
 * 展示类请求（`show_preview` / `open_path` internal）复用的浏览器标签：
 * **跳过 Agent 受控标签** —— 否则「测完网页再展示成果」会把 Agent 正在测的页面顶掉，
 * 主进程的 console/network 缓冲与所有 ref 都会失效（审查发现的实际缺陷）。
 * 没有可复用标签时新建（与旧口径一致）。
 */
function reusableBrowserTab(): CtxTab | null {
  const free = ctxTabs.value.filter(
    (tab) =>
      tab.kind === 'browser' && agentSessionOfTab(agentTabSessions.value, tab.id) === undefined,
  )
  if (free.length === 0) return onNewCtxTab('browser')
  const active = free.find((tab) => tab.id === ctxActiveId.value)
  return active ?? free[free.length - 1] ?? null
}

/** 右栏宽度（px）：存 localStorage（视图偏好不进 config schema），280–720 夹取 */
const CTX_WIDTH_KEY = 'aurora.chat.ctxWidth'
const CTX_WIDTH_DEFAULT = 384
const CTX_WIDTH_MIN = 280
/**
 * 右栏上限（2026-10-03 提高）：560 → 720。这一条是用户点名要的 —— 预览长文件、
 * 看代码块时 560 上限太窄，内容被挤成一列。实际生效宽度 = `min(期望, 窗口 − 左栏 − 主区下限)`
 * （`ctxEffWidth`）：窗口最大化时能拖到 720，小窗口下自动收窄，**主区不会被挤没**。
 */
const CTX_WIDTH_MAX = 720

const ctxWidth = ref(loadWidth(CTX_WIDTH_KEY, CTX_WIDTH_DEFAULT, CTX_WIDTH_MIN, CTX_WIDTH_MAX))

/** 右栏**实际生效**宽度（读左栏的生效值，避免两侧互相引用成环） */
const ctxEffWidth = computed(() => {
  const other = navOpen.value ? navEffWidth.value : 0
  return Math.max(CTX_WIDTH_MIN, Math.min(ctxWidth.value, roomFor(other)))
})

function saveCtxWidth(): void {
  saveWidth(CTX_WIDTH_KEY, ctxWidth.value)
}

function resetCtxWidth(): void {
  ctxWidth.value = CTX_WIDTH_DEFAULT
  saveCtxWidth()
}

/** 右栏：右缘贴窗口右缘，宽度 = 窗口宽 − 指针 x */
function onCtxResizeStart(event: PointerEvent): void {
  startColumnResize(event, {
    min: CTX_WIDTH_MIN,
    max: CTX_WIDTH_MAX,
    widthAt: (clientX) => window.innerWidth - clientX,
    apply: (width) => {
      ctxWidth.value = width
    },
    save: saveCtxWidth,
  })
}

/** 是否还有请求在跑（窗口回收保护用；右栏活动任务直接读取工具调用状态） */
const jobsRunning = computed(() => jobs.value.some((job) => job.status === 'running'))
/**
 * 主区内容（2026-09 新增，docs/07 §2.3）：对话流 / 子代理页面。
 *
 * 刻意**不做成会话切换** —— 子代理页不属于任何 `sessionId`，切过去不该动 chat 的
 * 会话状态（否则会触发水合、清空正在看的消息）。它只替换 `.thread` 区域，
 * 输入区与右栏保持原样，随时可以切回来继续问。
 */
const view = ref<'chat' | 'subagents' | 'automations' | 'transfers'>('chat')
/** 子代理页副标题：当前会话在列表里的标题（列表尚未加载时退化为固定文案） */
const currentSessionTitle = computed(
  () => sessions.value.find((item) => item.id === sessionId.value)?.title ?? '当前会话',
)
/** 是否还有子代理在跑（左栏角标用 running 色 + 子代理页概览） */
const subagentRunning = computed(() => subagentRuns.value.some((run) => run.status === 'running'))

/**
 * 后台会话汇总文案（2026-11-07，docs/07 §2.3）：左栏可收起，后台仍在跑的会话不能因此消失。
 * 有进行中的优先报「进行中」，否则报「有新结果」；没有后台活动时整枚药丸不渲染。
 */
const backgroundLabel = computed<string>(() => {
  if (backgroundRunningCount.value > 0) return `${backgroundRunningCount.value} 个会话进行中`
  if (backgroundUnreadCount.value > 0) return `${backgroundUnreadCount.value} 个会话有新结果`
  return ''
})

/** 药丸的悬浮说明：列出有状态会话的标题（最多 5 个，其余给数量） */
const backgroundTitle = computed<string>(() => {
  const titles = backgroundSessionTitles.value
  if (titles.length === 0) return ''
  const head = titles.slice(0, 5).join('、')
  return titles.length > 5 ? `${head} 等 ${titles.length} 个会话` : head
})

/** 会话标题（给跨会话卡片标来源；列表里找不到时退回 id） */
function sessionTitleOf(id: string): string {
  const title = sessions.value.find((item) => item.id === id)?.title?.trim() ?? ''
  return title === '' ? id : title
}

/**
 * 待确认的敏感工具调用（2026-11-07 起是**数组**，见 docs/06 §4.3）。
 *
 * 主进程 `ProactiveScheduler.pending` 允许多条并发：多会话并行时两个会话可以各弹一张。
 * 此前是单槽位 ref，后到的会覆盖先到的，先到的那张只能等 60s 超时按拒绝 —— 用户再也
 * 看不到它。现在按 `confirmId` 并存、逐张结算（与 `askUserRequests` 同一条口径）。
 */
const sensitiveRequests = ref<SensitiveToolRequest[]>([])
let offSensitiveTool: (() => void) | null = null
/**
 * Agent 提问卡片（`ask_user`，docs/06 §21）的当前请求列表（本轮改为**按会话并存**）。
 *
 * 此前是单槽位 ref：跨会话并发提问时后到的会**覆盖**先到的那张，用户再也看不到它
 * （内核那侧仍挂着等回执，只能等超时）—— Center 网页端早已用数组解决同一问题，
 * 这里补齐。渲染时全部列出（不按当前会话过滤）：漏掉一张卡就等于让一个问题没人回答。
 */
const askUserRequests = ref<AskUserRequest[]>([])
let offAskUserRequest: (() => void) | null = null

/** 拖拽中的附件绝对路径（发送后清空） */
const attachments = ref<string[]>([])
/** 是否正有文件悬停在窗口上（用于描边提示） */
const dragging = ref(false)

/**
 * 会话列表给左栏用：quick 由侧栏面板承载，不再出现在普通会话列表里。
 *
 * 另按 docs/12 §5 的口径过滤远程可见性：`center-` 前缀会话被 Center 标记
 * `centerVisible === false` 时不进左栏（缺省 / 本地会话不受影响）。**只过滤展示**——
 * 隐藏的远程会话仍可被网页端远程输入与 `chat:remoteActivate` 激活（激活后当前会话
 * 恰是它也不强制切走，只是列表里看不到）。
 *
 * `auto-` 前缀会话（自动化触发，docs/13 §7）同样**只过滤展示**：它们从
 * 「自动化 → 历史」进入（每次触发一个专属会话），混进左栏只会稀释会话列表。
 */
const sessionItems = computed(() =>
  sessions.value.filter(
    (item) =>
      item.id !== 'quick' &&
      !item.id.startsWith('auto-') &&
      item.archived !== true &&
      !(item.id.startsWith('center-') && item.centerVisible === false),
  ),
)

/**
 * 已登记的项目 id 集合：判定「会话的绑定是否还有效」用。
 *
 * 绑定项已被删除的会话（**孤儿绑定**）在解析链上按未绑定回落（docs/06 §5.1），
 * 展示层必须同口径 —— 否则这类会话既进不了任何项目分组（项目没了）、
 * 又被 Agent 分组按 `projectId === undefined` 挡掉，会从左栏**整条消失**，
 * 用户看得见的历史会话「凭空不见了」。
 */
const knownProjectIds = computed(
  () => new Set((settingsStore.settings?.projects.list ?? []).map((project) => project.id)),
)

/**
 * 会话三分的三个分区（docs/06 §4 会话空间 / docs/07 §2.3，2026-09-30）：
 * 判定优先级是 **projectId > space**（绑定了**有效**项目的会话是项目对话，space 不参与）；
 * 未标记 space 的会话一律归 Agent对话（主进程 `spaceOf` 同一条归一口径）。
 */
const workSessions = computed(() =>
  sessionItems.value.filter(
    (item) =>
      (item.projectId === undefined || !knownProjectIds.value.has(item.projectId)) &&
      item.space === 'work',
  ),
)

const agentSessions = computed(() =>
  sessionItems.value.filter(
    (item) =>
      (item.projectId === undefined || !knownProjectIds.value.has(item.projectId)) &&
      item.space !== 'work',
  ),
)

/**
 * 项目对话：按 `projects.list` 顺序的子分组。**空项目也要渲染** —— 组头 `+` 是
 * 「在这个项目里新建对话」的唯一入口，按「有会话才显示」过滤会让空项目无法创建第一条会话。
 * 项目名取自设置 store（ContextPanel 的当前项目卡同源，没有第二份配置读取）。
 */
const projectGroups = computed(() => {
  const list = settingsStore.settings?.projects.list ?? []
  return list.map((project) => ({
    id: project.id,
    name: project.name,
    sessions: sessionItems.value.filter((item) => item.projectId === project.id),
  }))
})

/**
 * 当前会话绑定的项目名（右栏「文件」tab 的标题用，2026-10-03，docs/07 §2.3）：
 * 未绑定 / 绑定项已被删除（孤儿绑定在解析链上按未绑定回落）都返回 undefined ——
 * 展示口径必须与 `boundaryRoot` 的回落一致，否则标题会写着一个实际不生效的项目名。
 */
const currentProjectName = computed(() => {
  const projectId = sessions.value.find((item) => item.id === sessionId.value)?.projectId
  if (projectId === undefined || !knownProjectIds.value.has(projectId)) return undefined
  return settingsStore.settings?.projects.list.find((project) => project.id === projectId)?.name
})

/**
 * 已归档会话（左栏「已归档 · N」分组的数据源，docs/07 §2.3）。
 *
 * 归档判定严格按 `archived === true`：`false`（显式取消归档过）与 `undefined`（从未归档的
 * v1 老文件）都算「不在归档分组」，语义等价。排序沿用 `chat:sessions` 给的 updatedAt 倒序，
 * 渲染层不重排（主进程是唯一的排序口径）。
 */
const archivedSessionItems = computed(() =>
  sessions.value.filter((item) => item.id !== 'quick' && item.archived === true),
)

/**
 * 当前打开的会话是否处于归档态——主区头部「已归档」提示条的唯一门控。
 *
 * 快速会话（`quick`）不在 `chat:sessions` 里，这里自然为 false，符合 docs/07 §2.3
 * 「quick / settings 两个伪会话不参与归档」的口径。
 */
const currentArchived = computed(
  () => sessions.value.find((item) => item.id === sessionId.value)?.archived === true,
)

/**
 * 当前会话的任务清单（右栏「任务清单」卡的数据源，docs/07 §2.3）。
 *
 * 口径 = 消息流里**最后一次** `todo_write` 的入参（整表替换语义：最后一次提交就是当前状态）；
 * 倒序找第一条能解析出条目的调用。没有清单 / 解析失败时返回空数组（右栏卡不渲染）。
 * 流式期间 todo_write 的 input 随 running 事件先到，清单随之实时更新。
 */
const currentTodos = computed<TodoRow[]>(() => {
  for (let index = messages.value.length - 1; index >= 0; index -= 1) {
    const calls = messages.value[index]?.toolCalls ?? []
    for (let callIndex = calls.length - 1; callIndex >= 0; callIndex -= 1) {
      const call = calls[callIndex]
      if (call === undefined || call.name !== 'todo_write' || call.state === 'error') continue
      // 空清单（[]）是合法的「清空任务」提交：作为最终状态返回，右栏卡随之消失；
      // 只有畸形入参（null）才继续前溯上一份清单
      const rows = parseTodoWriteInput(call.input)
      if (rows !== null) return rows
    }
  }
  return []
})

/** 标题栏里的当前会话名：快速会话固定名，其余用主进程摘要（空标题 =「新会话」） */
const currentTitle = computed(() => {
  if (view.value === 'transfers') return '文件传输'
  if (sessionId.value === 'quick') return '快速对话'
  const current = sessions.value.find((item) => item.id === sessionId.value)
  return sessionTitle(current?.title ?? '')
})

/**
 * 右栏两张项目卡（会话项目绑定 / 当前项目）已于 2026-09-30 下线（用户判定为无用）：
 * 项目信息在左栏「项目对话」分区已完整可见（按项目名分组），绑定入口收敛为
 * 组头 `+`（新建即绑定）。绑定状态本身仍是 `chat:setSessionProject` 的产物，
 * 只是不再有主界面下拉入口 —— 改绑请删除重绑或经 Center 远程命令。
 */

onMounted(() => {
  offActivityDraft = window.aurora.awareness.onDraft((text) => {
    input.value = input.value.trim() ? input.value + '\n\n' + text : text
  })
  offSensitiveTool = window.aurora.proactive.onSensitiveTool((request) => {
    if (sensitiveRequests.value.some((item) => item.confirmId === request.confirmId)) return
    sensitiveRequests.value = [...sensitiveRequests.value, request]
  })
  offAskUserRequest = window.aurora.askUser.onRequest((request) => {
    if (askUserRequests.value.some((item) => item.requestId === request.requestId)) return
    askUserRequests.value = [...askUserRequests.value, request]
  })
  // Agent 展示（`show_preview` 工具，docs/06 §14）：投给浏览器标签并加载目标
  offPreviewShow = window.aurora.preview.onShow((event) => {
    if (event.sessionId !== sessionId.value) return
    contextOpen.value = true
    // 复用口径（2026-10-03 二次修订）：激活中的是浏览器标签就用它，否则用最近激活过的那个，
    // 都没有才新建 —— 但**跳过 Agent 受控标签**（见 reusableBrowserTab 的注释）。
    const tab = reusableBrowserTab()
    if (tab === null) return
    // 必须显式激活：`onNewCtxTab` 会激活，但复用一个**非激活**标签时不会；
    // 未激活的浏览器面板是 `v-show` 隐藏且可能尚未挂载（webview 不存在），
    // 预览看起来"什么都没发生"（capture 的 chat-preview-tool 实测）。
    activateCtxTab(tab.id)
    panelTargetTabId.value = tab.id
    panelTarget.value = {
      url: event.url,
      display: event.display,
      title: event.title,
      token: (panelTokenSequence += 1),
    }
  })
  // 站点自开标签（`target="_blank"` / `window.open`，docs/07 §2.3）：**总是新开**一个浏览器标签
  // —— 站点本来要的是「新窗口」，别把用户正在看的页顶掉（旧口径正是同窗导航）。
  offBrowserOpenTab = window.aurora.browser.onOpenTab((event) => {
    contextOpen.value = true
    // 走与「＋」菜单同一条入口（到上限时同样给一条可见提示，而不是静默什么也不发生）
    const tab = onNewCtxTab('browser')
    if (tab === null) return
    panelTargetTabId.value = tab.id
    panelTarget.value = {
      url: event.url,
      display: event.url,
      title: '',
      token: (panelTokenSequence += 1),
    }
  })
  // Agent 内置浏览器（v35，docs/06 §27）：建标签请求 + 会话状态（徽章 / 激活 / 释放）
  offAgentOpen = window.aurora.browser.onAgentOpen((event) => {
    onAgentOpen(event)
  })
  offAgentStatus = window.aurora.browser.onAgentStatus((event) => {
    onAgentStatus(event)
  })
  // 插件请求打开右栏面板（`ctx.ui.openPanel`，docs/14 §2.3）
  offPluginOpenPanel = window.aurora.plugins.onOpenPanel((event) => {
    openPluginPanelById(event.pluginId, event.panelId)
  })
  // Computer Use（v39）：状态条 / 操作过程面板的实时状态与动作推送
  offComputerUseEvent = window.aurora.computerUse.onEvent(onComputerUseEvent)
  void refreshComputerUseStatus()
  document.addEventListener('pointerdown', onComposerPointerDown)
  document.addEventListener('keydown', onDocumentEscape)
  // 窗口缩放 → 重算两侧栏的生效宽度（宽度记忆是 px，主区下限靠 viewportWidth 兜）
  window.addEventListener('resize', onViewportResize)
  // 水合当前会话（main）→ 会话列表：左栏立刻有内容
  void hydrate().then(() => loadSessions())
  // 任务（Job）列表与消息同样在挂载时水合：重启后暂停的长任务必须立刻可见（docs/06 §4.1）
  void refreshJobs()
  // 斜杠命令的 Skill 候选（`/` 浮层的技能分组）：失败只是没有技能项，不影响输入
  void window.aurora.skills.list().then((result) => {
    if (!result.ok) return
    slashSkills.value = result.value
  })
  // 主进程隐藏窗口回收探针：只返回「当前会话 id + 是否允许释放窗口」，绝不外传草稿 / 页面内容。
  window.__auroraReclaimState = {
    snapshot() {
      const attachedTabs = ctxTabs.value.filter((tab) => ctxMountedTabs.value.has(tab.id))
      const hasTerminalOrBrowser = attachedTabs.some(
        (tab) => tab.kind === 'terminal' || tab.kind === 'browser',
      )
      const hasOtherAttached = attachedTabs.some(
        (tab) => tab.kind !== 'context' && tab.kind !== 'plans',
      )
      const busy =
        streaming.value ||
        backgroundRunningCount.value > 0 ||
        sensitiveRequests.value.length > 0 ||
        askUserRequests.value.length > 0 ||
        jobsRunning.value ||
        subagentRunning.value ||
        input.value.trim() !== '' ||
        attachments.value.length > 0 ||
        recording.value ||
        sttBusy.value ||
        tts.speaking.value !== null ||
        tts.loading.value !== null ||
        computerUseStatus.value?.active === true ||
        Object.values(agentBusy.value).some(Boolean) ||
        hasTerminalOrBrowser ||
        hasOtherAttached ||
        document.querySelector('[role="dialog"]') !== null
      return { locationToken: sessionId.value, busy }
    },
  }
})

onUnmounted(() => {
  delete window.__auroraReclaimState
  offSensitiveTool?.()
  offSensitiveTool = null
  offAskUserRequest?.()
  offAskUserRequest = null
  offPreviewShow?.()
  offPreviewShow = null
  offBrowserOpenTab?.()
  offBrowserOpenTab = null
  offAgentOpen?.()
  offAgentOpen = null
  offAgentStatus?.()
  offAgentStatus = null
  offPluginOpenPanel?.()
  offPluginOpenPanel = null
  offComputerUseEvent?.()
  offComputerUseEvent = null
  document.removeEventListener('pointerdown', onComposerPointerDown)
  document.removeEventListener('keydown', onDocumentEscape)
  window.removeEventListener('resize', onViewportResize)
  disposeRecording()
})

/** 敏感确认收尾：回执已由卡片自己发出，这里只把**那一张**收起（同 confirmId 才生效） */
function resolveSensitive(confirmId: string): void {
  sensitiveRequests.value = sensitiveRequests.value.filter((item) => item.confirmId !== confirmId)
}

/** 提问卡片的收尾：回执已由卡片自己发出，这里只把**那一张**收起（超时 / 跳过 / 已结算都走它） */
function resolveAskUser(requestId: string): void {
  askUserRequests.value = askUserRequests.value.filter((item) => item.requestId !== requestId)
}

const guide = computed(() => {
  const mode = modeStore.current
  if (!mode || mode.guideCompleted) return null
  return mode
})

/** 会话标题：空会话显示为「新会话」，与主进程的摘要保持一致 */
function sessionTitle(title: string): string {
  return title.trim() === '' ? '新会话' : title
}

// ───────────────────────── 会话切换（所有入口统一副作用） ─────────────────────────

/**
 * 切换会话：停掉朗读与录音（切走后它们已经不属于当前视口），
 * 并复位自动朗读去重标记。侧栏点选、快速对话都走这里。
 */
async function switchSession(id: string): Promise<void> {
  tts.stop()
  lastReadId = null
  disposeRecording()
  await rawSwitchSession(id)
}

/**
 * 左栏「新对话」：同样是切会话，带上同一组副作用。
 * 固定创建 **Agent 会话**（docs/07 §2.3，2026-09-30）—— 项目 / 工作目录对话
 * 从各分区组头的 `+` 进入（startProjectSession / startWorkSession）。
 */
async function startNewSession(): Promise<void> {
  tts.stop()
  lastReadId = null
  disposeRecording()
  await newSession({ space: 'agent' })
}

/** 项目分组头 `+`：新建会话并绑定到该项目（主进程校验项目存在性） */
async function startProjectSession(projectId: string): Promise<void> {
  tts.stop()
  lastReadId = null
  disposeRecording()
  await newSession({ projectId })
}

/** 工作目录对话分组头 `+`：新建 space:'work' 的会话（Work 模式专属入口） */
async function startWorkSession(): Promise<void> {
  tts.stop()
  lastReadId = null
  disposeRecording()
  await newSession({ space: 'work' })
}

/**
 * 左栏动作 / 计划模式等**短回执**（2026-10-01；v0.8.1 改为主区顶部居中通知）。
 *
 * **独立于 `chatError` / `pickerHint`**：那两个都渲染在 composer 里，而 composer 只在
 * `view === 'chat'` 时挂载 —— 左栏的「添加项目」在子代理 / 自动化页照样能点，
 * 提示就必须在任何视图下都看得见（否则又回到"点了什么都不发生"）。
 * 成功 2.6 秒自散；失败留 6 秒（够读完，又不会变成常驻噪声；下次再点会先清掉）。
 *
 * v0.8.1：位置从窗口左下角移到**主区顶部居中**。旧位置会压住左栏底部的模式徽章 / 设置齿轮，
 * 且旧实现用近乎透明的 `--glass-surface`，左栏文字透上来像「字体重叠」。现在实底 + 阴影 +
 * 可关闭，并带一条按剩余时间收缩的进度条。
 */
const PROJECT_NOTICE_OK_MS = 2_600
const PROJECT_NOTICE_ERR_MS = 6_000

const projectNotice = ref<{
  tone: 'ok' | 'error'
  text: string
  durationMs: number
} | null>(null)
let projectNoticeTimer: number | null = null

function clearProjectNotice(): void {
  if (projectNoticeTimer !== null) {
    window.clearTimeout(projectNoticeTimer)
    projectNoticeTimer = null
  }
  projectNotice.value = null
}

function flashProjectNotice(tone: 'ok' | 'error', text: string): void {
  const durationMs = tone === 'ok' ? PROJECT_NOTICE_OK_MS : PROJECT_NOTICE_ERR_MS
  projectNotice.value = { tone, text, durationMs }
  if (projectNoticeTimer !== null) window.clearTimeout(projectNoticeTimer)
  projectNoticeTimer = window.setTimeout(() => {
    projectNotice.value = null
    projectNoticeTimer = null
  }, durationMs)
}

/** 用户点 ×：立刻收掉（不等自动计时） */
function dismissProjectNotice(): void {
  clearProjectNotice()
}

/**
 * 项目对话区标题行的「添加项目」（2026-09-30，docs/07 §2.3）：
 * 弹目录选择框 → 加入 `projects.list`（`appendProject` 是唯一口径，
 * 与设置页同一条链路、同一份 id / 命名规则）。
 *
 * **v25 起项目只登记、不「生效」**：全局 `projects.current` 已退役，项目改由会话绑定 ——
 * 新项目要用于对话，在左栏该项目的分组头 `+` 新建会话（`chat:setSessionProject`）即可。
 *
 * 失败不再静默（2026-10-01）：选择框出错 / 配置被拒都经 `projectNotice` 报出来 ——
 * 旧实现把「取消」与「出错」压成同一个 `null` 直接返回，用户点完什么都看不到。
 */
async function addProject(): Promise<void> {
  clearProjectNotice()
  if (!settingsStore.settings) return
  const picked = await pickProjectEntry()
  if (picked.kind === 'canceled') return
  if (picked.kind === 'error') {
    flashProjectNotice('error', `添加项目失败：${picked.message}`)
    return
  }
  // 选择框是模态的、可能停留很久：**重读**最新 projects 再合并 —— 用弹框前的旧快照提交
  // 会把期间在设置页做的重命名 / 删除整棵覆盖掉。
  const latest = settingsStore.settings?.projects
  if (!latest) return
  const ok = await settingsStore.update({ projects: appendProject(latest, picked.entry) })
  if (!ok) {
    flashProjectNotice('error', settingsStore.error ?? '添加项目失败')
    return
  }
  // 项目分组由 settings store 现算（`projectGroups`），update 成功后左栏自动多出一组
  flashProjectNotice('ok', `已添加项目「${picked.entry.name}」`)
}

/** Agent对话分组头 `+`：与顶部「新对话」同效（都显式标 agent 空间） */
async function startAgentSession(): Promise<void> {
  await startNewSession()
}

/**
 * 左栏点选会话（含「快速对话」固定项）：切会话并把主区切回对话流 ——
 * 用户点会话的意图是「看这段对话」，若还停在子代理页会显得点了没反应。
 */
async function selectSession(id: string): Promise<void> {
  view.value = 'chat'
  await switchSession(id)
}

// ───────────────────────── 任务（Job）：续跑 / 取消（docs/06 §4.1） ─────────────────────────

/**
 * 「任务」面板的两个动作：一律转发给 `useChat`（IPC 调用 + 重拉列表都在那里）。
 *
 * 组件层刻意**不做乐观改写**（点了就先把状态改成 running）：任务状态由主进程说了算，
 * 本地先改会让「点了继续但其实没跑起来」看不出来 —— 与归档 / 取消归档同一口径。
 */
function onResumeJob(id: string): void {
  void resumeJob(id)
}

function onCancelJob(id: string): void {
  void cancelJob(id)
}

// ────────────── 头部的两个 provider 控件：模型 / 思考等级（docs/06 §3） ──────────────

/**
 * 这一组控件有两个数据面（docs/06 §3，本轮起）：
 *
 * 1. **会话级模型**（模型菜单）：写的是**本会话**
 *    `meta.llm = { providerId, model }`（`chat:setSessionModel`）。会话数据不是配置，
 *    不进 `config.json`；旧会话没有覆盖时只展示全局推导值，首次主动选择才固化；
 * 2. **全局默认**（「思考等级」下拉，以及设置页「AI 模型」卡）：写配置
 *    `llm.providers.<生效 provider>.modelParams.<生效模型>.reasoningEffort`（v23 起随模型绑定）。
 *
 * 「生效」由 `buildModelPickerState()` 统一解析：会话覆盖 > 全局 `llm.active`
 * （指向 `center-llm` 时才是 Center 官方，否则本机）；覆盖里的 provider 已被删除 /
 * model 为空 → 静默回落全局档。
 * 保存成功后 `settings:changed` 会把新配置推回 store，会话覆盖由 `loadSessions()` 刷新。
 * 每次发送时主进程都会重解析，因此写完**下一次发送**立即生效。
 */
const activeProviderId = computed(() => settingsStore.settings?.llm.active ?? '')

/** 本会话的模型覆盖（`meta.llm`）；会话不在列表里 / 未覆盖 → `undefined`（跟随全局） */
const sessionModelOverride = computed(() => {
  const summary = sessions.value.find((item) => item.id === sessionId.value)
  return summary?.llm
})

/** 模型菜单的唯一状态。没有会话覆盖时只展示全局推导值，不写盘。 */
const modelPicker = computed(() => {
  const settings = settingsStore.settings
  if (!settings) return null
  return buildModelPickerState(
    settings,
    sessionModelOverride.value,
    centerCatalog.value?.services.llm !== undefined,
  )
})

/** 会话**生效**模型（会话覆盖 > Center 官方 > 本机全局）—— 各控件与发送链共用这一份 */
const effectiveModel = computed(() => {
  const choice = modelPicker.value?.choice
  return choice === undefined || choice === null
    ? null
    : { ...choice, overridden: modelPicker.value?.overridden === true }
})

/** 生效 provider（覆盖里的那个 / 全局激活的）；没有可用 provider 时为 `null` */
const effectiveProvider = computed<LlmProviderConfig | null>(() => {
  const settings = settingsStore.settings
  const effective = effectiveModel.value
  if (!settings || effective === null) return null
  return settings.llm.providers[effective.providerId] ?? null
})

const effectiveModelLabel = computed(() => {
  const effective = effectiveModel.value
  return effective === null ? '' : `${effective.providerId} · ${effective.model}`
})

/** Center 官方参数由管理员目录维护，本地思考等级下拉只读展示。 */
const centerModelReadOnly = computed(
  () => modelPicker.value?.centerReadOnly === true || modelPicker.value?.sourceId === 'center',
)

/**
 * **生效模型**的生成参数（v23，docs/08 §1）：思考等级 / 上下文窗口都在
 * `llm.providers.<生效 provider>.modelParams.<生效模型>` 下，随模型绑定 —— 换个模型就是另一套值。
 * 取值走 shared 的**唯一**入口 `resolveModelParams`（键未命中 / 字段缺失时按字段回落默认，
 * 消费端绝不拿到 `undefined`）。没有可用 provider / 生效模型为空时为 `null`。
 */
const currentModelParams = computed(() => {
  const provider = effectiveProvider.value
  const effective = effectiveModel.value
  if (provider === null || effective === null || effective.model === '') return null
  return resolveModelParams(provider, effective.model)
})

/** 当前生效模型的思考等级；没有可用 provider 时为 `null`（此时控件禁用而不是隐藏） */
const effort = computed<ReasoningEffort | null>(
  () => currentModelParams.value?.reasoningEffort ?? null,
)

/** 思考下拉显示值：无 provider 时用默认等级占位——禁用态也要让用户看得见这个控件 */
const effortValue = computed<ReasoningEffort>(() => effort.value ?? DEFAULT_REASONING_EFFORT)

/** 无 provider 时两个下拉共用的 tooltip / 提示文案（与设置页口径一致：指向修复路径） */
const missingProviderTitle = '先在「设置 → AI 模型」里配置并选中一个模型'

/** 模型下拉的 tooltip（Chromium 不给禁用态的原生控件弹 title） */
const modelTitle = computed(() =>
  effectiveProvider.value === null
    ? missingProviderTitle
    : '本会话使用的模型；切换来源或模型会写入本会话覆盖，对下一次请求生效',
)

/** 思考下拉的 tooltip：无 provider → 指向修复路径；有 provider → 说明这个参数的含义 */
const effortTitle = computed(() =>
  effectiveProvider.value === null
    ? missingProviderTitle
    : centerModelReadOnly.value
      ? 'Center 官方模型的思考等级由管理员目录配置，本机只读展示'
      : '思考等级（越高越深入，但更慢更贵）；auto 不下发该参数，兼容性最好',
)

/**
 * 去掉只在渲染层存在的两个字段，其余字段原样透传（将来给 provider 加业务字段不会被漏掉）。
 *
 * 为什么必须去掉：渲染层拿到的 `apiKeyEnc` 按设计永远是空串（主进程 `redactSettings()` 脱敏），
 * 而主进程 `applyPatch()` 对每个出现在 patch 里的 provider 做 `{ ...已有, ...patch }` 逐字段合并——
 * 把空串带回去就等于"把磁盘上的密文覆盖成空"，现象是「用起来没事、重启后 API Key 没了」。
 */
function stripSecretFields(provider: LlmProviderConfig): LlmProviderConfig {
  const {
    apiKeyEnc: _cipher,
    apiKeySet: _keySet,
    ...rest
  } = provider as LlmProviderConfig & { apiKeySet?: boolean }
  return rest as LlmProviderConfig
}

/**
 * 更新某个 provider 的若干字段——「思考等级」下拉的写入路径（写的是**全局配置**）。
 *
 * patch 必须**原样回传 `llm.active` 与全部 `providers`**（`settings:update` 只有顶层浅合并，
 * 分组级局部更新缺一条就丢配置），但每一个 provider 都要先过 `stripSecretFields()`。
 * deepClone 由 `settingsStore.update()` 统一处理（Proxy 不可结构化克隆）。
 * `providerId` 缺省 = 全局激活的那个；传生效 provider 是为了让会话覆盖了模型时，
 * 等级写进**那个模型**名下的参数表。
 */
async function updateActiveProvider(
  patch: Partial<LlmProviderConfig>,
  providerId?: string,
): Promise<boolean> {
  const settings = settingsStore.settings
  const id = providerId ?? activeProviderId.value
  if (!settings || id === '') return false
  const provider = settings.llm.providers[id]
  if (!provider) return false
  const providers: Record<string, LlmProviderConfig> = {}
  for (const [itemId, item] of Object.entries(settings.llm.providers)) {
    providers[itemId] = stripSecretFields(item)
  }
  providers[id] = { ...stripSecretFields(provider), ...patch }
  const ok = await settingsStore.update({
    llm: { active: settings.llm.active, providers },
  })
  if (!ok) {
    chatError.value = settingsStore.error
    return false
  }
  return true
}

/**
 * 写入**生效模型**的思考等级（`auto` 由主进程装配层映射成「不下发」）；只在值真的变了时写。
 *
 * 等级是**模型级**的（v23）：写的是 `providers.<生效 provider>.modelParams[<生效模型>]`，
 * 而且**整份替换**该键的对象（不是原地改一个字段）—— `modelParams` 的三个子字段里
 * 只写它会让另外两项被静默重置成默认值 —— 三项一起写。
 * 生效模型为空串时不写（没有「生效模型」可归属，与迁移的「model 为空不造条目」同口径）。
 */
async function setEffort(next: ReasoningEffort): Promise<void> {
  if (centerModelReadOnly.value) return
  const provider = effectiveProvider.value
  const effective = effectiveModel.value
  if (provider === null || effective === null) return
  const modelId = effective.model
  if (modelId === '' || resolveModelParams(provider, modelId).reasoningEffort === next) return
  await updateActiveProvider(
    {
      modelParams: {
        ...provider.modelParams,
        [modelId]: { ...resolveModelParams(provider, modelId), reasoningEffort: next },
      },
    },
    effective.providerId,
  )
}

/**
 * 写入**本会话**的模型覆盖（`chat:setSessionModel`，docs/06 §3）。
 *
 * 值没变就直接返回：一次无谓的写盘会让会话文件多刷一次 updatedAt。
 * 落盘成功后重拉会话列表，`sessionModelOverride` 随之更新（覆盖是会话数据，不经 settings 推送）。
 */
async function persistModelChoice(next: ModelPickerChoice): Promise<void> {
  const result = await window.aurora.chat.setSessionModel({
    sessionId: sessionId.value,
    providerId: next.providerId,
    model: next.model,
  })
  if (!result.ok) {
    chatError.value = result.message
    return
  }
  await loadSessions()
}

async function setModel(next: ModelPickerChoice): Promise<void> {
  const effective = effectiveModel.value
  if (effective === null) return
  const unchanged =
    effective.providerId === next.providerId &&
    effective.model === next.model &&
    effective.overridden
  if (unchanged) return
  await persistModelChoice(next)
}

async function setModelSource(next: ModelPickerSourceId): Promise<void> {
  const state = modelPicker.value
  if (state === null || state.sourceId === next) return
  const source = state.sources.find((item) => item.id === next)
  if (source === undefined) return
  await persistModelChoice(source.defaultChoice)
}

// ───────────────────────── 语音朗读（TTS，docs/06 §13） ─────────────────────────

const tts = useTts()

/**
 * 当前是否「可朗读」——朗读按钮出不出现的**唯一**口径（docs/06 §13）。
 * 四个条件缺一不可：总开关打开、`tts.active` 指向一个存在的 provider、
 * 且该 provider 的 `baseUrl` / `model` / `voice` 都填了。没配置时按钮**根本不渲染**。
 *
 * 判据本身在 `shared/tts-config.ts`：流光提醒的语音播报用的是**同一份**，
 * 别在这里再摊开一次（两处判据必然漂移成「按钮出现但点了没反应」）。
 */
const ttsReady = computed<boolean>(() => isTtsConfigured(settingsStore.settings?.tts))

/** 是否展示思考过程（MessageList 思考折叠块的唯一门控；配置缺失时默认开） */
const showThinking = computed<boolean>(
  () => settingsStore.settings?.general.chat.showThinking ?? true,
)

/**
 * 已自动朗读过的消息 id。
 * 自动朗读只在「本轮从 streaming=true 变为 false」的边沿触发；记 id 去重防重复朗读。
 */
let lastReadId: string | null = null

/**
 * 进入当前流式态的那个会话（2026-11-07）。
 *
 * 多会话并行后 `streaming` 是**当前会话**的投影：从流式中的 A 切到空闲 B 会让它 true→false，
 * 但这不是「A 答完了」—— 直接朗读会把 B 的旧回复读出来。下降沿必须校验「收尾的就是当前
 * 会话」：切到另一个流式会话时由 `sessionId` 的 watch 把归属改成新会话。
 */
let streamingSessionId: string | null = null

watch(sessionId, (id) => {
  if (streaming.value) streamingSessionId = id
})

watch(
  () => streaming.value,
  (now, before) => {
    if (!before && now) {
      streamingSessionId = sessionId.value
      return
    }
    if (!before || now) return
    // 收尾的不是当前会话（切会话造成的下降沿）：不朗读
    if (streamingSessionId !== sessionId.value) {
      streamingSessionId = null
      return
    }
    streamingSessionId = null
    if (!ttsReady.value || settingsStore.settings?.tts.autoRead !== true) return
    const message = chat.lastAssistant.value
    if (message === null || message.id === lastReadId) return
    const text = message.content.trim()
    if (text === '') return
    lastReadId = message.id
    void tts.speak(text, message.id, { maxChars: settingsStore.settings?.tts.maxChars })
  },
)

/** 朗读失败提示：独立 toast，4 秒后自动收起（与输入区提示刻意分开） */
const ttsErrorToast = ref<string | null>(null)
const centerRuntimeNotice = ref<string | null>(null)
let centerRuntimeNoticeTimer: number | null = null
const offCenterRuntimeNotice = window.aurora.center.onRuntimeNotice((notice) => {
  centerRuntimeNotice.value = notice.message
  if (centerRuntimeNoticeTimer !== null) window.clearTimeout(centerRuntimeNoticeTimer)
  centerRuntimeNoticeTimer = window.setTimeout(() => {
    centerRuntimeNotice.value = null
    centerRuntimeNoticeTimer = null
  }, 6000)
})
onUnmounted(() => {
  offCenterRuntimeNotice()
  if (centerRuntimeNoticeTimer !== null) window.clearTimeout(centerRuntimeNoticeTimer)
  // 顶部通知的自动消散计时器（v0.8.1）：窗口卸载时收掉，别让回调打到已卸载的组件
  if (projectNoticeTimer !== null) window.clearTimeout(projectNoticeTimer)
  projectNoticeTimer = null
})
let ttsErrorTimer: number | null = null

watch(
  () => tts.error.value,
  (message) => {
    if (message === null) return
    ttsErrorToast.value = message
    tts.error.value = null
    if (ttsErrorTimer !== null) window.clearTimeout(ttsErrorTimer)
    ttsErrorTimer = window.setTimeout(() => {
      ttsErrorToast.value = null
      ttsErrorTimer = null
    }, 4000)
  },
)

/** 朗读按钮：合成并播放；同一条再点一次由 MessageList 转成 `stopSpeak`。 */
function speakMessage(text: string, id: string): void {
  void tts.speak(text, id, { maxChars: settingsStore.settings?.tts.maxChars })
}

// ───────────────────── 语音输入（STT，BetaV2；门控口径同 TTS） ─────────────────────

/**
 * 麦克风按钮出不出现的**唯一**口径（docs/07 §2.3）：`stt.enabled` 且 `stt.active` 指向一个
 * **存在**的 provider，且该 provider 的 `baseUrl` / `model` 齐全。门槛与 `ttsReady` 同款
 * ——**不查 API Key**（本地 whisper 类无需密钥的部署同样渲染按钮；转写失败由状态提示兜底）。
 * 未满足时按钮**根本不渲染**（不是 disabled）——点一个必然失败的入口不如不给。
 */
const sttReady = computed<boolean>(() => {
  const settings = settingsStore.settings
  if (!settings) return false
  const { enabled, active, providers } = settings.stt
  if (!enabled || active === '') return false
  const provider = providers[active]
  if (provider === undefined) return false
  return provider.baseUrl.trim() !== '' && provider.model.trim() !== ''
})

const recording = ref(false)
/** 转写请求在途（按钮显示忙碌态，避免重复触发） */
const sttBusy = ref(false)
let mediaStream: MediaStream | null = null
let recorder: MediaRecorder | null = null
let recordChunks: Blob[] = []

/** MediaRecorder 的容器：优先 webm（主进程按 mime 拼 multipart），浏览器不支持再回落 */
function pickRecorderMime(): string | undefined {
  const candidates = ['audio/webm', 'audio/webm;codecs=opus', 'audio/mp4']
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime
  }
  return undefined
}

async function startRecording(): Promise<void> {
  if (sttBusy.value) return
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch {
    chatError.value = '无法开始录音：请检查麦克风连接，并允许 Aurora 使用麦克风'
    return
  }
  const mimeType = pickRecorderMime()
  try {
    recorder = new MediaRecorder(mediaStream, mimeType === undefined ? undefined : { mimeType })
  } catch (cause) {
    releaseStream()
    chatError.value = `无法开始录音：${cause instanceof Error ? cause.message : String(cause)}`
    return
  }
  recordChunks = []
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) recordChunks.push(event.data)
  }
  recorder.onstop = () => {
    void finishRecording()
  }
  recorder.start()
  recording.value = true
}

/** 停止录音并进入转写（`recorder.stop()` 会冲刷数据，onstop 里接续） */
function stopRecording(): void {
  if (recorder !== null && recorder.state !== 'inactive') recorder.stop()
  recording.value = false
  releaseStream()
}

/** 录音 Blob → base64 → `stt:transcribe` → 文本追加进输入框；失败走 AppToast 通道 */
async function finishRecording(): Promise<void> {
  const chunks = recordChunks
  recordChunks = []
  const mime = recorder?.mimeType ?? 'audio/webm'
  recorder = null
  if (chunks.length === 0) return
  sttBusy.value = true
  try {
    const blob = new Blob(chunks, { type: mime })
    const audioBase64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()))
    const result = await window.aurora.stt.transcribe({ audioBase64, mime })
    if (!result.ok) {
      chatError.value = `语音识别失败：${result.message}`
      return
    }
    const text = result.value.text.trim()
    if (text === '') return
    input.value = input.value.trim() === '' ? text : `${input.value.trimEnd()} ${text}`
  } catch (cause) {
    chatError.value = `语音识别失败：${cause instanceof Error ? cause.message : String(cause)}`
  } finally {
    sttBusy.value = false
  }
}

/** 停掉媒体轨道；三条路径（正常停止 / 失败 / 卸载）都收敛到这里 */
function releaseStream(): void {
  for (const track of mediaStream?.getTracks() ?? []) track.stop()
  mediaStream = null
}

/**
 * 彻底丢弃录音（组件卸载 / 切会话）：不再触发转写，只释放资源。
 * 与 `stopRecording()` 的差别是**不**冲刷数据——离开视口后的转写没有意义。
 */
function disposeRecording(): void {
  if (recorder !== null && recorder.state !== 'inactive') {
    recorder.onstop = null
    recorder.stop()
  }
  recorder = null
  recordChunks = []
  recording.value = false
  releaseStream()
}

/** base64（分块编码，避免长录音撑爆函数调用栈） */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

function toggleRecording(): void {
  if (recording.value) {
    stopRecording()
    return
  }
  void startRecording()
}

// ───────────────────── 附件（拖拽 / 粘贴图片，docs/07 §2.3） ─────────────────────

/** 单条消息最多 5 个附件（主进程发送链同一个口径：超出的不静默截断） */
const MAX_ATTACHMENTS = 5

/** 粘贴可接受的图片 mime（与主进程 pasted-image 的扩展名白名单同口径） */
const PASTED_IMAGE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
])

/**
 * 追加附件（去重 + 上限）。拖拽与粘贴共用**唯一**入口：各写一份就会漂移成
 * 「拖拽能超过 5 个、粘贴不能」这种两套口径。
 */
function addAttachments(paths: string[]): void {
  const next = new Set(attachments.value)
  for (const path of paths) {
    if (path === '' || next.has(path)) continue
    if (next.size >= MAX_ATTACHMENTS) break
    next.add(path)
  }
  attachments.value = [...next]
}

/**
 * 取拖入文件路径。
 * 路径解析必须走 preload（`webUtils.getPathForFile`）：Electron 32 起 `File.path` 已移除。
 * 拿不到路径的条目（如从浏览器拖来的虚拟文件）直接跳过，不假装已附加。
 */
function onDrop(event: DragEvent): void {
  dragging.value = false
  const files = event.dataTransfer?.files
  if (files === undefined || files.length === 0) return
  const paths: string[] = []
  for (const file of Array.from(files)) {
    const path = window.aurora.chat.filePath(file)
    if (path !== '') paths.push(path)
  }
  if (paths.length === 0) {
    chatError.value = '无法读取拖入文件的本地路径（仅支持从资源管理器拖入的文件）'
    return
  }
  const room = Math.max(0, MAX_ATTACHMENTS - attachments.value.length)
  if (room === 0) {
    chatError.value = `最多附带 ${MAX_ATTACHMENTS} 个文件，先移除几个再拖入`
    return
  }
  if (paths.length > room) chatError.value = `最多附带 ${MAX_ATTACHMENTS} 个文件`
  addAttachments(paths.slice(0, room))
}

function removeAttachment(path: string): void {
  attachments.value = attachments.value.filter((item) => item !== path)
}

/**
 * 附件缩略图（v22 多模态输入，docs/07 §2.3）：图片附件在缩略图卡上显示一张小图
 * （2026-10-18 起 56×56，画在输入卡内的附件条里），非图片 / 超限 / 读失败时只是没有
 * `dataUrl`，卡片退回占位图标（**不显示裂图**）。
 *
 * 一次性读盘（`chat:readAttachment`，上限 `PREVIEW_MAX_BYTES`）而不是丢个 `file://` 给渲染层：
 * 渲染进程没有 fs 能力，这条通道也是它唯一的读图途径。
 */
const attachmentPreviews = ref<Record<string, ChatAttachmentPreview>>({})

async function loadAttachmentPreview(path: string): Promise<void> {
  if (attachmentPreviews.value[path] !== undefined) return
  const result = await window.aurora.chat.readAttachment({ path })
  if (!result.ok) return
  attachmentPreviews.value = { ...attachmentPreviews.value, [path]: result.value }
}

watch(attachments, (paths) => {
  for (const path of paths) void loadAttachmentPreview(path)
  // 已被移除的附件不再保留预览：那条记录里可能带着几 MB 的 data URL，攒着是纯浪费。
  // 同一个文件再拖进来会重新拉一次（走的是同一条只读通道）。
  const kept: Record<string, ChatAttachmentPreview> = {}
  for (const [path, preview] of Object.entries(attachmentPreviews.value)) {
    if (paths.includes(path)) kept[path] = preview
  }
  attachmentPreviews.value = kept
})

/**
 * 剪贴板里取图片 `File`。
 *
 * **只认图片**：粘贴纯文字 / 富文本时必须保留浏览器默认行为（由 textarea 自己落字），
 * 所以「没有图片时不 preventDefault」是这条链的第一条硬规则 —— 否则一贴文字就被吞掉。
 */
function pastedImagesOf(data: DataTransfer | null): File[] {
  if (data === null) return []
  const files: File[] = []
  for (const item of Array.from(data.items)) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file !== null) files.push(file)
  }
  return files
}

/**
 * 把一张粘贴图暂存成本地附件（`chat:stageImage`）。
 *
 * 渲染进程只能拿到 `File`（没有本地路径），而附件链按路径工作：主进程把字节写进
 * `<userData>/pasted/` 并顺手缩一张 96px 预览。**预览先塞进缓存** —— 粘贴的图常超过
 * `PREVIEW_MAX_BYTES`，靠 `chat:readAttachment` 那条通道本来就拿不到缩略图。
 */
async function stagePastedImage(file: File): Promise<string> {
  const result = await window.aurora.chat.stageImage({
    mimeType: file.type,
    ...(file.name === '' ? {} : { name: file.name }),
    data: await file.arrayBuffer(),
  })
  if (!result.ok) {
    chatError.value = `粘贴图片失败：${result.message}`
    return ''
  }
  const staged = result.value
  if (staged.previewDataUrl !== undefined) {
    attachmentPreviews.value = {
      ...attachmentPreviews.value,
      [staged.path]: {
        path: staged.path,
        name: staged.name,
        image: true,
        dataUrl: staged.previewDataUrl,
      },
    }
  }
  return staged.path
}

/**
 * 把焦点还给输入框（只在焦点已经掉到 `body` 时）。
 *
 * 不能无条件 `focus()`：`chat:stageImage` 是异步的，这期间用户可能已经点到了别的按钮，
 * 硬抢焦点会让那次点击的后续操作落空。
 */
function keepComposerFocus(): void {
  const el = textareaEl.value
  if (el === null) return
  const active = document.activeElement
  if (active === null || active === document.body || active === el) el.focus()
}

/**
 * 粘贴图片进附件条（2026-10-18，docs/07 §2.3）。
 *
 * 三条硬口径：
 * ① **只处理图片**：没有图片时直接返回、不 `preventDefault`（文字粘贴保持原生行为）；
 * ② **渲染层先拦一道上限**（5 张 / 8 MiB / 支持的 mime），主进程还会再校验一次 ——
 *    渲染层拿到的大小与 mime 不可信，而用户不该为一次超限等一个 IPC 往返才看到原因；
 * ③ **焦点留在输入框**：粘贴是输入动作，收完附件后光标必须还在原处（否则接着打字会发现字没进去）。
 */
async function onPaste(event: ClipboardEvent): Promise<void> {
  const files = pastedImagesOf(event.clipboardData)
  if (files.length === 0) return
  event.preventDefault()
  const room = Math.max(0, MAX_ATTACHMENTS - attachments.value.length)
  if (room === 0) {
    chatError.value = `最多附带 ${MAX_ATTACHMENTS} 个文件，先移除几个再粘贴`
    return
  }
  if (files.length > room) chatError.value = `最多附带 ${MAX_ATTACHMENTS} 个文件`
  for (const file of files.slice(0, room)) {
    const fileName = file.name === '' ? '剪贴板图片' : file.name
    if (!PASTED_IMAGE_MIME.has(file.type)) {
      chatError.value = `不支持的图片格式：${fileName}（支持 PNG / JPEG / WebP / GIF / BMP）`
      continue
    }
    if (file.size > PASTED_IMAGE_MAX_BYTES) {
      chatError.value = `图片过大：${fileName}（上限 8 MiB）`
      continue
    }
    // 有本地路径的来源（部分平台的剪贴板文件 / 资源管理器拖拽）直接用，省一次落盘
    const path = window.aurora.chat.filePath(file)
    if (path !== '') {
      addAttachments([path])
      continue
    }
    const staged = await stagePastedImage(file)
    if (staged !== '') addAttachments([staged])
  }
  keepComposerFocus()
}

/** `/computer` 注入的显式指令前缀：授权之外，还要求模型优先使用 Computer Use。 */
const COMPUTER_USE_PROMPT = '请使用 Computer Use 工具操作电脑，完成：'

/**
 * 识别 `/computer` 命令前缀（可带任务）。
 *
 * 斜杠菜单选中走 `applySlash`；用户直接敲 Enter 时也必须识别 —— 否则半截命令会被当成
 * 普通文本发给模型。返回 `null` 表示不是这条命令，空串表示只授权、不带任务。
 */
function computerUseTaskOf(text: string): string | null {
  const prefix = '/computer'
  if (!text.startsWith(prefix)) return null
  const rest = text.slice(prefix.length)
  if (rest !== '' && !/^\s/.test(rest)) return null
  return rest.trim()
}

// ── 计划模式（/plan，docs/06 §29） ──

/** 计划卡动作进行中（批准 IPC 在途）：禁用卡片按钮，防重复批准 */
const planBusy = ref(false)
/** 从计划卡「在侧边栏查看」点进来时要定位的计划文件 id */
const planFocusId = ref<string | null>(null)

const planPending = computed(
  () => planState.value.active && planState.value.record?.status === 'pending',
)

/** 进入计划模式；失败提示原因并保留当前输入（调用方负责决定是否继续发送） */
async function enterPlanMode(): Promise<boolean> {
  if (planState.value.active) return true
  const result = await setPlanMode(true)
  if (!result.ok) {
    flashProjectNotice('error', result.message ?? '进入计划模式失败')
    return false
  }
  flashProjectNotice('ok', '已进入计划模式：只读调研，计划批准后才会执行')
  return true
}

/** 退出计划模式（计划正文 / md 文件都保留，不执行） */
async function exitPlanMode(): Promise<boolean> {
  const result = await setPlanMode(false)
  if (!result.ok) {
    flashProjectNotice('error', result.message ?? '退出计划模式失败')
    return false
  }
  planFocusId.value = null
  flashProjectNotice('ok', '已退出计划模式，计划正文仍保留在会话与「计划」面板中')
  return true
}

async function onPlanApprove(callId: string): Promise<void> {
  if (planBusy.value) return
  planBusy.value = true
  try {
    const result = await approvePlan(callId)
    if (!result.ok) {
      flashProjectNotice('error', result.message ?? '批准计划失败')
      return
    }
    flashProjectNotice('ok', '已批准计划，正在开始执行')
  } finally {
    planBusy.value = false
  }
}

/** 继续完善：不退出计划模式，把反馈入口交给用户输入框 */
function onPlanRevise(): void {
  input.value = '请调整计划：'
  void nextTick(() => {
    const el = textareaEl.value
    if (el === null) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    autoGrow()
  })
}

function onPlanExit(): void {
  void exitPlanMode()
}

/** 打开右栏「计划」面板；`focusPlanId` 用于从计划卡定位到具体文件 */
function openPlansPanel(focusPlanId: string | null = null): void {
  contextOpen.value = true
  const tab = ensureCtxKind('plans')
  if (tab === null) {
    flashProjectNotice('error', `标签已达上限（${CTX_TABS_MAX} 个），先关掉一个`)
    return
  }
  planFocusId.value = focusPlanId
}

function onPlanOpen(callId: string): void {
  openPlansPanel(callId)
}

async function send(): Promise<void> {
  let text = input.value.trim()
  // `/plan` 与 `/computer` 同一套前缀改写：命令不进模型上下文，任务正文才发送。
  const planTask = planTaskOf(text)
  if (planTask !== null) {
    if (planTask === 'off') {
      if (await exitPlanMode()) {
        input.value = ''
        void nextTick(autoGrow)
      }
      return
    }
    if (!(await enterPlanMode())) return
    if (planTask === '') {
      input.value = ''
      void nextTick(() => {
        textareaEl.value?.focus()
        autoGrow()
      })
      return
    }
    text = planTask
  }
  const computerUseTask = computerUseTaskOf(text)
  if (computerUseTask !== null) {
    // 授权与任务一次完成；失败时保留输入内容，用户改完原因可以直接重发。
    if (!(await startComputerUse())) return
    if (computerUseTask === '') {
      input.value = ''
      void nextTick(autoGrow)
      focusComposerWithComputerUsePrompt()
      return
    }
    // 显式指令跟着任务一起发：/computer 不只是一次授权，而是「要求用 Computer Use 做这件事」。
    text = `${COMPUTER_USE_PROMPT}${computerUseTask}`
  }
  if (text === '' && attachments.value.length === 0) return
  // 发送是「这一句结束了」的动作：输入区四个浮层一并收起（别让菜单悬在刚清空的输入框上）
  openFlyout.value = null
  // 流式期间再发一条 = **排队**（docs/06 §5.3）：内核会在下一个轮次边界把它插进正在跑的请求。
  // 早先这里是「敲 Enter 没反应，只闪一句提示」，用户只剩等或把进度全丢掉两个选择。
  const files = attachments.value
  input.value = ''
  attachments.value = []
  const outcome = await sendMessage(text, files)
  // 队列已满被拒（`queued: false`）：这句没有出路，原样还给输入框 —— 静默吞掉用户打好的字
  // 比回绝更糟（内核同时广播的 E_QUEUE_FULL 事件按 activeRequest 过滤，到不了这个窗口）
  if (outcome === 'rejected') {
    input.value = text
    attachments.value = files
    void nextTick(autoGrow)
  }
  // 新会话此时才有标题，刷新列表让左栏显示出来
  void loadSessions()
}

/**
 * 停止当前回复，并把排队中的那几句收回输入框（docs/06 §5.3）。
 *
 * 内核在 abort 时同时清空了会话队列，所以这些话既不会被注入也不会补发 ——
 * 界面上必须给它们一个去处，「我说的话去哪儿了」不该靠用户自己回忆。
 */
async function onStop(): Promise<void> {
  const drafts = await abort()
  if (drafts.length === 0) return
  const texts = [input.value.trim(), ...drafts.map((draft) => draft.text)].filter(
    (part) => part !== '',
  )
  input.value = texts.join('\n')
  attachments.value = [...attachments.value, ...drafts.flatMap((draft) => draft.attachments)]
  void nextTick(autoGrow)
}

/**
 * 打断并发送：立刻停掉正在跑的回复，把这句话（连同之前排队的）作为**新一轮**直接发出。
 *
 * 与「排队」的区别是时机：模型要等下一个轮次边界才看见插话，而这条不给它继续跑的机会。
 * 排队的几句一并带出去，不给用户留"说了两遍"的困惑。
 */
async function onInterruptSend(): Promise<void> {
  const drafts = await abort()
  const text = input.value.trim()
  const files = [...attachments.value, ...drafts.flatMap((draft) => draft.attachments)]
  const merged = [...drafts.map((draft) => draft.text), text]
    .filter((part) => part !== '')
    .join('\n')
  input.value = ''
  attachments.value = []
  if (merged.trim() === '' && files.length === 0) return
  openFlyout.value = null
  await sendMessage(merged, files)
  void loadSessions()
}

// ──────────────── 输入区重做（2026-09：对齐主流 Agent Desktop，docs/07 §2.3） ────────────────

/**
 * textarea 自动增高：先在 `auto` 下读 `scrollHeight` 再钉成固定高度。
 *
 * 为什么不用 CSS 的 `field-sizing: content`（Chromium 123+ 支持）：本项目 Electron 的
 * 目标版本尚不稳定支持它，且需要与 `max-height` 配合才能正确出现滚动条 ——
 * 一个 watch + 两行赋值更可控，也让「发送后回落到一行高」有确定的执行点。
 */
const textareaEl = ref<HTMLTextAreaElement | null>(null)
/** 输入框最大高度（px）：超过就内部滚动，避免输入区把消息区挤没 */
const COMPOSER_MAX_HEIGHT = 200

function autoGrow(): void {
  const el = textareaEl.value
  if (el === null) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT)}px`
}

/** `input` 的任何变化（含 v-model 回写、发送后清空、语音转写追加）都要重算高度 */
watch(input, () => {
  void nextTick(autoGrow)
})

// ── 权限档位（三档 v13：`agent.permissionMode` + 老开关 `advanced.confirmSensitiveTools`） ──

/**
 * 当前**生效**档位（含老开关承接的情况）：
 * `readonly` 优先；否则 `advanced.confirmSensitiveTools === false` → `auto`；再否则 `confirm`。
 *
 * 刻意走 `resolvePermissionMode` 而不是直接读 `agent.permissionMode`：老配置里只有
 * `confirmSensitiveTools: false`，直接读会显示成「变更前确认」，而实际生效的是 auto ——
 * 界面显示的档位必须与主进程注册工具 / 弹确认卡时用的那一档一致。
 * 配置还没水合时按 `confirm` 显示：那只是水合前的一帧占位（出厂默认已是 `auto`），
 * 取更保守的一侧 —— 宁可先让用户看到「会确认」，也不先显示成已放权。
 */
const permissionMode = computed<PermissionMode>(() => {
  const settings = settingsStore.settings
  if (settings === null) return 'confirm'
  return resolvePermissionMode(settings)
})

/**
 * 写入权限档位（**镜像规则**：两个字段同时写，避免两处 UI / 两条解析路径各说各话）。
 *
 * - `agent.permissionMode` 是 v13 的档位字段本身；
 * - `advanced.confirmSensitiveTools` 是老开关，保留是因为老配置与其它消费方仍读它：
 *   `auto` ⇒ `false`（它是 auto 的历史表达），`readonly` / `confirm` ⇒ `true`。
 *   只写一个会出现最坏的一类错位：「界面选变更前确认、实际按 auto 生效」。
 *
 * 这是**只有用户界面能走**的路径：两个字段都在 `SETTINGS_READONLY_PREFIXES` 里，
 * AI 的 `set_setting` 一律拒绝改它们（防自我提权）。`settings:update` 只有顶层浅合并语义，
 * 因此 `agent` / `advanced` 两组都要整组展开，别把兄弟键（`tools` / `readonlyPrefixes` 等）写丢。
 */
async function setPermission(mode: PermissionMode): Promise<void> {
  const settings = settingsStore.settings
  if (settings === null) return
  const ok = await settingsStore.update({
    agent: { ...settings.agent, permissionMode: mode },
    advanced: { ...settings.advanced, confirmSensitiveTools: mode !== 'auto' },
  })
  if (!ok) chatError.value = settingsStore.error
}

// ── Computer Use（v39，docs/06 §28）：用户显式授权后才让 Agent 操作桌面 ──
//
// 入口 = 输入框斜杠命令 `/computer`（2026-10-31）。工具行的「操作电脑」开关与「开始操作」
// 确认步骤都已删除：命令本身就是授权动作，授权后 Agent 第一次调用工具时浮层才出现。

const computerUseStatus = ref<ComputerUseStatus | null>(null)
let offComputerUseEvent: (() => void) | null = null

/** 当前模型是否支持图片输入（Computer Use 的第二道前提）。 */
const computerUseVision = computed(() => {
  const settings = settingsStore.settings
  if (settings === null) return false
  const provider = settings.llm.providers[settings.llm.active]
  return provider === undefined ? false : resolveModelParams(provider).vision === true
})

/** 命令是否可用：全局开启 + 多模态 + 非只读档。不可用时 `/computer` 不进候选。 */
const computerUseEligible = computed(
  () =>
    settingsStore.settings?.computerUse.enabled === true &&
    computerUseVision.value &&
    permissionMode.value !== 'readonly',
)

async function refreshComputerUseStatus(): Promise<void> {
  const result = await window.aurora.computerUse.status()
  if (result.ok) computerUseStatus.value = result.value
}

/** 不可用的原因（`/computer` 的失败提示；可用时返回 null）。 */
function computerUseUnavailableReason(): string | null {
  if (settingsStore.settings?.computerUse.enabled !== true) {
    return 'Computer Use 未启用：请先在设置页打开总开关'
  }
  if (!computerUseVision.value) {
    return '当前模型未开启图片输入：请到「AI 模型」页勾选「支持图片输入」'
  }
  if (permissionMode.value === 'readonly') return '只读档下不能使用 Computer Use'
  return null
}

/**
 * 建立本会话授权；返回是否成功。
 *
 * 失败统一走左上提示条：输入框工具行已经没有入口卡片，错误不能只存在某个浮层里。
 */
async function startComputerUse(): Promise<boolean> {
  const reason = computerUseUnavailableReason()
  if (reason !== null) {
    flashProjectNotice('error', reason)
    return false
  }
  const result = await window.aurora.computerUse.start({ sessionId: sessionId.value })
  if (!result.ok) {
    flashProjectNotice('error', result.message)
    return false
  }
  computerUseStatus.value = result.value
  return true
}

/**
 * 授权成功后要让用户明确「Agent 接下来会操作电脑」。
 *
 * 2026-10-31：`/computer` 不再只是「授权」——它会在输入框里放一句**显式指令**
 * （见 `COMPUTER_USE_PROMPT`），让模型把 Computer Use 当作首选而不是「有权限但不用」。
 */

/** 授权成功后：提示 + 把显式指令预填进输入框并聚焦。 */
function focusComposerWithComputerUsePrompt(): void {
  input.value = COMPUTER_USE_PROMPT
  flashProjectNotice('ok', '已授权操作电脑，请补充要完成的任务')
  void nextTick(() => {
    const el = textareaEl.value
    if (el === null) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    autoGrow()
  })
}

/** 斜杠命令选中：授权并把显式指令放进输入框。 */
async function activateComputerUse(): Promise<void> {
  if (!(await startComputerUse())) return
  focusComposerWithComputerUsePrompt()
}

async function stopComputerUse(): Promise<void> {
  const result = await window.aurora.computerUse.stop({
    sessionId: sessionId.value,
    reason: 'user',
  })
  if (result.ok) computerUseStatus.value = result.value
}

function onComputerUseEvent(event: ComputerUseEvent): void {
  if (event.type === 'started' || event.type === 'ended') {
    void refreshComputerUseStatus()
    return
  }
  if (event.type === 'next') {
    // 「下一步」是模型在动作参数 `next` 里给的一句话计划（v39.1），只用于展示
    const current = computerUseStatus.value
    if (current === null) return
    const text = event.text.trim()
    computerUseStatus.value = { ...current, nextAction: text === '' ? undefined : text }
    return
  }
  if (event.type === 'action') {
    const current = computerUseStatus.value
    if (current === null) return
    const recent = current.recentActions ?? []
    const head = recent[0]
    const nextRecent =
      head !== undefined && head.action === event.action && head.summary === event.summary
        ? [{ ...head, count: head.count + 1 }, ...recent.slice(1)]
        : [{ action: event.action, summary: event.summary, count: 1 }, ...recent].slice(0, 6)
    computerUseStatus.value = {
      ...current,
      actions: event.step,
      maxActions: event.maxSteps,
      lastAction: event.summary,
      lastActionKind: event.action,
      lastActionAt: event.at,
      recentActions: nextRecent,
    }
  }
}

// 切换会话时刷新：授权是会话级的，另一条会话的状态条要显示「另一会话正在操作」
watch(sessionId, () => {
  void refreshComputerUseStatus()
})

// ── 斜杠命令（`/`） ──

/** Skill 清单（`skills:list`，只显示 enabled 的；渲染层不缓存第二份） */
const slashSkills = ref<SkillSummary[]>([])

/**
 * 当前输入是否正处于「命令名」区间（`/xxx`）：判定与过滤都是 `slashCommands.ts` 的纯函数，
 * 组件这层只负责把它接到响应式输入上。
 */
const slashQuery = computed<string | null>(() => slashQueryOf(input.value))

/** Esc 关掉这一轮浮层（输入内容一变就重新打开） */
const slashDismissed = ref(false)
watch(
  () => input.value,
  () => {
    slashDismissed.value = false
  },
)

/** 候选：内置命令在前、技能在后（过滤规则见 `filterSlashItems`） */
const slashItems = computed<SlashItem[]>(() => {
  const query = slashQuery.value
  if (query === null || slashDismissed.value) return []
  const items = filterSlashItems(query, slashSkills.value, streaming.value, pluginsStore.commands)
  // `/computer` 只在满足三层前提时出现：条件不满足时列出来只会点了报错。
  return computerUseEligible.value ? items : items.filter((item) => item.id !== 'command:computer')
})

const slashOpen = computed(() => slashQuery.value !== null && slashItems.value.length > 0)

/**
 * 输入区浮层的归属（docs/07 §2.3「浮层的锚点与层级」）。
 *
 * **五个浮层共用同一套锚点**：斜杠 / 权限 / 模型+来源 / 思考等级 / 上下文详解
 * 都锚在**同一张输入卡**（`.composer-box`）上、共用 `.composer-flyout`（`--z-flyout`），
 * 因此必须**互斥** —— 同时开着两个只会互相遮挡（曾经斜杠浮层压住权限下拉、
 * 上下文详解卡把整条工具行连同发送键盖死）。
 * 斜杠是「输入隐含触发」的，其余四个是「点击显式打开」的，所以这里只存显式的那一个；
 * 斜杠的可见性由 `showSlash` 把它一并算进去，避免两处状态各说各话。
 */
const openFlyout = ref<'permission' | 'model' | 'effort' | 'context' | null>(null)

/** 斜杠浮层是否可见：候选存在，且没有被四个显式浮层挤掉 */
const showSlash = computed(() => slashOpen.value && openFlyout.value === null)

/** 一开始输入 `/`（斜杠浮层冒出来）就让四个显式浮层让位 —— 它们占的是同一块地方 */
watch(slashOpen, (open) => {
  if (open) openFlyout.value = null
})

/**
 * 切会话后收起所有显式浮层：菜单里的「当前模型 / 思考等级」是**本会话**的当场读数，
 * 换了一条会话还悬着就是上一句的残影。收在这里而不是逐个入口各写一遍 ——
 * 左栏点选 / 新对话 / 项目 `+` / 工作 `+` / 远程激活全走 `sessionId` 变化这一条。
 */
watch(sessionId, () => {
  openFlyout.value = null
})

/** 输入卡根节点：斜杠浮层「点击外部关闭」的判定边界（另两个浮层各自管自己的） */
const composerBoxEl = ref<HTMLElement | null>(null)
const liquidGlass = computed(() => settingsStore.settings?.appearance.liquidGlass ?? false)
const composerFooter = ref<HTMLElement | null>(null)
const composerHeight = ref(0)
watch(composerFooter, (footer, _, cleanup) => {
  if (!footer) return
  const observer = new ResizeObserver(() => {
    composerHeight.value = footer.offsetHeight
  })
  observer.observe(footer, { box: 'border-box' })
  cleanup(() => observer.disconnect())
})

/**
 * 点击输入卡外部收起斜杠浮层。
 *
 * 它由输入内容隐含触发、没有「关掉」按钮，所以关闭只能走 `slashDismissed`
 * （与 Esc 同一条通道，输入内容一变即复位重新打开）。
 */
function onComposerPointerDown(event: PointerEvent): void {
  if (!showSlash.value) return
  const target = event.target
  if (target instanceof Node && composerBoxEl.value?.contains(target) === true) return
  slashDismissed.value = true
}

/**
 * Esc 收斜杠浮层 —— 必须挂在 document 上，不能只靠 textarea 的 `onComposerKeydown`。
 *
 * 原因是一个真实可达的状态：输入 `/sys` 让浮层出现 → 点权限钮（`openFlyout` 抢走，浮层隐藏）
 * → 再关掉权限下拉，浮层会**重新出现**，而此刻焦点在权限钮上、不在输入框里，
 * textarea 上的 keydown 收不到 Esc，用户会以为「Esc 坏了」。
 * 判定与 textarea 里那条同源（都写 `slashDismissed`，输入一变即复位），重复触发无副作用。
 */
function onDocumentEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !showSlash.value) return
  slashDismissed.value = true
}

/** 高亮项：`slashItems` 变短时（继续输入）自动收到末项，不会指到数组外 */
const slashIndex = ref(0)
const activeSlashIndex = computed(() =>
  Math.min(slashIndex.value, Math.max(0, slashItems.value.length - 1)),
)
watch(
  () => slashItems.value.length,
  () => {
    slashIndex.value = 0
  },
)

/** 选中一项：命令立即执行，技能补全成 `/技能名 `（焦点留在输入框，光标移到末尾） */
async function runPluginCommand(item: SlashItem): Promise<void> {
  const pluginId = item.pluginId ?? ''
  if (pluginId === '') return
  const result = await window.aurora.plugins.runCommand({ pluginId, name: item.name })
  if (!result.ok) {
    flashProjectNotice('error', result.message)
    return
  }
  if (typeof result.value.summary === 'string' && result.value.summary !== '') {
    flashProjectNotice('ok', result.value.summary)
  }
}

function applySlash(item: SlashItem): void {
  if (item.kind === 'skill' || (item.kind === 'plugin-command' && item.pluginMode === 'prompt')) {
    input.value = `/${item.name} `
    void nextTick(() => {
      const el = textareaEl.value
      if (el === null) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
      autoGrow()
    })
    return
  }
  if (item.kind === 'plugin-command') {
    input.value = ''
    void runPluginCommand(item)
    return
  }
  input.value = ''
  switch (item.name) {
    case 'new':
      void startNewSession()
      break
    case 'clear':
      clear()
      break
    case 'init':
      // 内置命令：照常走发送链，`/init` 三个字符进历史，主进程把指令正文拼进本轮
      // extraContext（docs/06 §6）——模型读项目结构后用 write_file 生成 / 补全 AGENTS.md
      void sendMessage('/init')
      break
    case 'compact':
      void compactContext()
      break
    case 'stop':
      // 与「停止」按钮同一条路径：收回排队的那几句，别让它们只在这次调用里被静默丢掉
      void onStop()
      break
    case 'subagents':
      view.value = 'subagents'
      break
    case 'settings':
      windowStore.show('settings')
      break
    case 'plan':
      void enterPlanMode()
      break
    case 'computer':
      void activateComputerUse()
      break
    default:
      break
  }
}

/**
 * 输入框的唯一键盘入口。
 *
 * 顺序很重要：**浮层打开时 Enter 属于浮层**（确认高亮项），不能同时把半截命令发出去。
 * 其余情况 `Enter` 发送、`Shift + Enter` 换行（`Ctrl + Enter` 与 `Enter` 等价，历史习惯保留）。
 */
function onComposerKeydown(event: KeyboardEvent): void {
  if (showSlash.value) {
    const total = slashItems.value.length
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      slashIndex.value = (activeSlashIndex.value + 1) % total
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      slashIndex.value = (activeSlashIndex.value - 1 + total) % total
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      const item = slashItems.value[activeSlashIndex.value]
      if (item !== undefined) applySlash(item)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      slashDismissed.value = true
      return
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void send()
  }
}

/**
 * 当前生效**模型**的上下文窗口（token，v23 起随模型绑定）；0 = 未知，
 * 上下文条据此只显示用量、不显示比例。
 */
const currentContextWindow = computed<number>(() => currentModelParams.value?.contextWindow ?? 0)

/**
 * 占位文案（2026-09-29 输入框减负轮）：**只留一句**，不再当说明栏用。
 *
 * 旧版把「Enter 发送 / Shift + Enter 换行 / 输入 / 调用命令与技能 / 可直接拖入文件」
 * 整串塞进占位：文字长度超过一行，而 textarea 由 `autoGrow()` 按**内容**的 scrollHeight
 * 钉住高度（空内容 = 一行 = 行高 20.25px + 上下 padding 8px×2 ≈ 36.25px），占位串换行后的第二行会被直接裁掉 ——
 * 用户看到的就是「可直接拖入文」后面断了半句。
 * 现在：键位说明与其它能力（`/` 命令、拖入文件）**一并**只走 textarea 的 `title`
 * 悬浮提示 —— 工具行右侧那枚常驻的键位提示已移除（2026-10-01 UI 细节轮：
 * 常驻键位提示在窄窗下最先让位、实际多数时候看不见，却一直占着弹性槽）。
 */
const placeholder = computed(() =>
  streaming.value
    ? '正在回复中，可继续输入…'
    : planState.value.active
      ? '描述要规划的任务…'
      : '描述任务，或输入 / 查看命令',
)

/** 输入框悬浮提示：占位串里放不下的那部分能力说明（键位说明现在只在这里） */
const composerTitle = computed(() =>
  streaming.value
    ? // Enter 的语义随流式期改成「排队插入」（docs/06 §5.3），提示必须跟着口径走，
      // 否则用户以为敲了没反应、转而点「停止」把进度全丢掉
      '正在回复中：Enter 排队发送（下一个轮次插进当前任务），或用「打断并发送」'
    : // 2026-10-18：粘贴图片已落地，能力说明里必须写上它（不然用户不会去试）
      'Enter 发送，Shift + Enter 换行；输入 / 调用命令与技能；可直接拖入文件或粘贴图片',
)

// ───────────────────────── 模式引导（交互语义不变） ─────────────────────────

async function startGuide(): Promise<void> {
  if (!guide.value) return
  const session = await window.aurora.mode.guideStart(guide.value.id)
  if (session.ok) {
    const step = session.value.step
    if (step) {
      const text = `【${guide.value.displayName} 引导 ${step.index + 1}/${step.total}】${step.question}`
      await chat.send(text)
    }
  }
}

async function markGuideDone(): Promise<void> {
  if (!guide.value) return
  await modeStore.completeGuide(guide.value.id)
}
</script>

<template>
  <div class="app-shell anim-window">
    <!-- ── 左栏：品牌 / 新对话 / 快速对话面板 / 会话列表 / 底部工具 ── -->
    <aside
      ref="navEl"
      class="nav glass-shell rail-surface anim-shell-left"
      :class="{ collapsed: !navOpen }"
      :style="{ '--nav-w': `${navEffWidth}px` }"
    >
      <!--
        拖拽调宽把手（右缘 6px 竖条，cursor: col-resize）：与右栏同一套实现
        （`startColumnResize`），宽度存 localStorage、200–520px 夹取、
        实际渲染宽度再受「主区下限」约束（`navEffWidth`，见上文注释）、双击复位。
        收起态不渲染（width 为 0 时把手没有意义）。
      -->
      <div
        v-if="navOpen"
        class="nav-resizer"
        data-field="chat.nav-resizer"
        title="拖动调宽；双击复位"
        @pointerdown="onNavResizeStart"
        @dblclick="resetNavWidth"
      />
      <!-- 左栏固定项与按活动出现的任务已整体收进 SessionNav。 -->
      <SessionNav
        :project-groups="projectGroups"
        :work-sessions="workSessions"
        :agent-sessions="agentSessions"
        :archived-sessions="archivedSessionItems"
        :active-id="sessionId"
        :session-states="sessionStates"
        :right-open="contextOpen"
        :view="view"
        :subagent-count="subagentRuns.length"
        :subagent-running="subagentRunning"
        :plans-open="plansOpen"
        :plans-pending="planPending"
        @new-session="startNewSession"
        @new-agent-session="startAgentSession"
        @new-project-session="startProjectSession"
        @add-project="addProject"
        @new-work-session="startWorkSession"
        @select="selectSession"
        @archive-session="(id, archived) => void setArchived(id, archived)"
        @notice="(tone, text) => flashProjectNotice(tone, text)"
        @sessions-changed="() => void loadSessions()"
        @open-subagents="view = 'subagents'"
        @open-automations="view = 'automations'"
        @open-transfers="view = 'transfers'"
        @toggle-right-panel="contextOpen = !contextOpen"
        @open-plans="openPlansPanel()"
        @open-settings="windowStore.show('settings')"
      />
    </aside>

    <!-- ── 主区 ── -->
    <main class="main anim-pane" :class="{ 'liquid-glass': liquidGlass }">
      <!--
        顶部居中通知（v0.8.1，docs/07 §2.3）：项目创建 / 计划模式进出 / 计划批准 /
        标签上限 / Computer Use 授权等短回执共用这一条。位置在主区标题栏下方、`<main>`
        内绝对定位 —— 不再压左栏文字；实底 + 阴影保证不与背后的正文混成「字体重叠」。
        容器不接收指针（只有 × 可点），因此不挡正文的选中 / 点击。
      -->
      <Transition name="notice">
        <div
          v-if="projectNotice !== null"
          class="shell-notice"
          :class="`t-${projectNotice.tone}`"
          :style="{ '--notice-ms': `${projectNotice.durationMs}ms` }"
          data-field="chat.project-notice"
          role="status"
          aria-live="polite"
        >
          <span class="notice-icon" aria-hidden="true">
            <component
              :is="projectNotice.tone === 'ok' ? CircleCheck : TriangleAlert"
              :size="15"
              :stroke-width="1.9"
            />
          </span>
          <span class="notice-text">{{ projectNotice.text }}</span>
          <button
            type="button"
            class="notice-close"
            aria-label="关闭提示"
            title="关闭提示"
            @click="dismissProjectNotice"
          >
            <X :size="13" :stroke-width="2" aria-hidden="true" />
          </button>
          <span class="notice-progress" aria-hidden="true" />
        </div>
      </Transition>

      <!--
        双击头部拖动区 = 切换最大化：frame:false 窗口的 drag region 双击由 Windows 原生接管
        （`maximizable: true` 后 WM_NCLBUTTONDBLCLK 语义），页面侧不再挂 dblclick——
        拖动区收不到页面鼠标事件，重复挂只会造成双重切换。最大化期间几何不落盘（persistGeometry 跳过）。
      -->
      <header class="head glass-bar" :class="[dragClass, { 'head--corner': !contextOpen }]">
        <button
          type="button"
          class="icon-btn press"
          :title="navOpen ? '收起侧栏' : '展开侧栏'"
          :aria-expanded="navOpen"
          @click="navOpen = !navOpen"
        >
          <PanelLeft :size="15" :stroke-width="1.5" aria-hidden="true" />
        </button>
        <StatusDot :tone="statusTone" title="AI 状态" />
        <strong class="head-name">{{ currentTitle }}</strong>
        <!--
          后台会话汇总（2026-11-07，docs/07 §2.3）：左栏可收起，后台仍在跑的会话不能因此消失。
          只在存在**非当前会话**的 running / unread 时出现；点击展开左栏，悬浮说明列出会话标题。
          它只是入口，不替代左栏逐行状态点（`chat.session-state`）。
        -->
        <button
          v-if="backgroundLabel !== ''"
          type="button"
          class="background-pill press"
          data-field="chat.background-sessions"
          :title="backgroundTitle"
          @click="navOpen = true"
        >
          {{ backgroundLabel }}
        </button>
        <!--
          已归档提示条（docs/07 §2.3）：归档只是标记——当前会话被归档时**不切走、不清空**，
          对话内容留在原地继续可读，这里只给一条明确的状态 + 一次性撤销入口。
          当前会话不在归档态时不渲染（含 quick / settings 两个伪会话，它们不参与归档）。
        -->
        <span v-if="currentArchived" class="badge archive-banner" data-field="chat.archived-banner">
          已归档
          <button
            type="button"
            class="archive-banner-action press"
            data-action="chat.unarchive-current"
            title="取消归档（对话内容不受影响）"
            @click="void setArchived(sessionId, false)"
          >
            取消归档
          </button>
        </span>
        <span v-if="settingsStore.needsOnboarding" class="badge warn">未配置模型</span>
        <span class="grow" />
        <div class="head-actions" :class="noDragClass">
          <button
            type="button"
            class="icon-btn press"
            title="清空当前消息区（不影响已保存的会话历史）"
            aria-label="清空当前消息区"
            @click="clear"
          >
            <Trash2 :size="15" :stroke-width="1.5" aria-hidden="true" />
          </button>
        </div>
        <!--
          窗口按钮**不再**排在这里：三枚 caption 按钮固定挂在窗口右上角
          （`.window-caption`，app-shell 直属子节点，`position: fixed`）—— 与设置窗同一套
          做法。此前它们排在主区标题栏末尾：右栏一宽，主区标题栏装不下整组按钮，
          按钮就被推出主区、压在右栏的 tab 上（2026-10-03 用户实测）。
          右栏收起时主区右缘就是窗口右缘，标题栏靠 `--caption-w` 让位（`.head--corner`）。
        -->
      </header>

      <!--
        Agent 提问卡片（`ask_user`，docs/06 §21）：与确认卡片同区域、同款交互语言，
        但语义是**协作**（超时按未回答继续、可跳过）。两者可以同时在场：确认问的是
        「要不要执行这个敏感动作」，提问问的是「这件事你想怎么办」，互不替代。
      -->
      <AskUserCard
        v-for="request in askUserRequests"
        :key="request.requestId"
        :request="request"
        :data-session-id="request.sessionId"
        @resolved="resolveAskUser(request.requestId)"
      />

      <!--
        敏感工具确认卡（2026-11-07 起是数组，docs/06 §4.3）：并发会话可以各弹一张，
        逐张显示来源会话、逐张结算（只收起被处理的那一张）。
      -->
      <SensitiveToolCard
        v-for="request in sensitiveRequests"
        :key="request.confirmId"
        :request="request"
        :session-title="sessionTitleOf(request.sessionId)"
        :data-session-id="request.sessionId"
        class="sensitive-host"
        @resolved="resolveSensitive(request.confirmId)"
      />

      <div
        v-if="view === 'chat'"
        class="thread"
        :style="{ '--composer-height': composerHeight + 'px' }"
        :class="{ dragging, streaming }"
        @dragenter.prevent="dragging = true"
        @dragover.prevent
        @dragleave="dragging = false"
        @drop.prevent="onDrop"
      >
        <AppToast v-if="settingsStore.needsOnboarding" tone="warn">
          还没有可用的 AI 模型配置：当前只能返回占位回复。
          <AppButton size="sm" variant="ghost" @click="windowStore.show('settings')"
            >去配置</AppButton
          >
        </AppToast>

        <AppToast v-if="guide" tone="info">
          {{ guide.displayName }} 引导未完成（{{ guide.readinessHint ?? '按步骤完成设置' }}）。
          <AppButton size="sm" variant="ghost" @click="startGuide">开始引导</AppButton>
          <AppButton size="sm" variant="ghost" @click="markGuideDone">标记完成</AppButton>
        </AppToast>

        <p v-if="dragging" class="drop-hint tiny">松开即可把文件内容附带发送</p>

        <!-- 朗读失败：独立 toast，4 秒后自动收起（不长时间驻留） -->
        <AppToast v-if="ttsErrorToast" tone="error">朗读失败：{{ ttsErrorToast }}</AppToast>
        <AppToast v-if="centerRuntimeNotice" tone="warn">{{ centerRuntimeNotice }}</AppToast>

        <MessageList
          :key="sessionId"
          :session-id="sessionId"
          :messages="messages"
          empty-hint="这是 Aurora 主界面：可以问系统状态、让 Aurora 帮忙整理资料，也可以直接把文件拖进来。"
          :tts-available="ttsReady"
          :speaking-id="tts.speaking.value"
          :tts-loading-id="tts.loading.value"
          :streaming="streaming"
          :show-thinking="showThinking"
          :thinking-target-id="reasoningTargetId"
          :settled-request-id="lastSettledRequestId"
          :settled-at="lastSettledAt"
          :latest-turn-groupable="latestTurnGroupable"
          :turn-changes="turnChangesForSession"
          :plan="planState"
          :plan-busy="planBusy"
          :plan-interactive="true"
          :jump-target="liquidGlass ? composerFooter : null"
          @speak="speakMessage"
          @stop-speak="tts.stop"
          @open-file="openChangedFile"
          @open-subagent="openSubagentPanel"
          @plan-approve="onPlanApprove"
          @plan-revise="onPlanRevise"
          @plan-exit="onPlanExit"
          @plan-open="onPlanOpen"
        />
      </div>

      <footer v-if="view === 'chat'" ref="composerFooter" class="composer">
        <div class="composer-inner">
          <!-- Computer Use 实时状态条（v39）：动作 / 步数 / 时长 / 停止 -->
          <ComputerUseStatusBar
            :status="computerUseStatus"
            :session-id="sessionId"
            @stop="stopComputerUse"
          />
          <div ref="composerBoxEl" class="composer-box glass-surface-strong" :class="{ streaming }">
            <LiquidGlassLens v-if="liquidGlass" />
            <!--
              附件条（2026-10-18，docs/07 §2.3）：在**输入卡内部**、textarea 上方。
              此前挂在整张卡片外面 —— 拖进一张图会把消息列顶下一行，缩略图看起来不属于输入框。
              图片 56×56、非图片 chip、单行横向滚动（见 ComposerAttachments.vue）。
            -->
            <ComposerAttachments
              :attachments="attachments"
              :previews="attachmentPreviews"
              @remove="removeAttachment"
            />

            <!--
              斜杠命令浮层（2026-09 输入框重做）：贴在输入卡上方。
              键盘（↑↓ / Enter / Tab / Esc）由下面 textarea 的 onComposerKeydown 统一处理，
              浮层只是键位操作的可视反馈，焦点始终留在输入框里。
              与其余四个显式浮层**互斥**：`showSlash` 已经把「权限 / 模型 / 思考 / 上下文详解正开着」
              排除在外。
            -->
            <SlashCommandMenu
              v-if="showSlash"
              :items="slashItems"
              :active-index="activeSlashIndex"
              @select="applySlash"
              @hover="slashIndex = $event"
            />

            <!--
              输入区：`rows=1` + 自动增高（`autoGrow`）——高度由 JS 按 scrollHeight 钉住，
              因此 CSS 里不保留 `resize`（手动拖动会与自动增高互相打架）。
              `@paste` 只接图片（docs/07 §2.3）：剪贴板里没有图片时**不拦截**，文字粘贴保持原生行为。
            -->
            <textarea
              ref="textareaEl"
              v-model="input"
              class="composer-input"
              rows="1"
              spellcheck="false"
              :placeholder="placeholder"
              :title="composerTitle"
              @keydown="onComposerKeydown"
              @paste="onPaste"
            />

            <div class="composer-bar">
              <!--
                计划模式芯片（docs/06 §29）：只在本会话处于计划模式时出现。
                点整枚 = 退出（/plan off），与输入框里的命令同一条 IPC；不占输入区浮层。
              -->
              <button
                v-if="planState.active"
                type="button"
                class="composer-chip plan-chip press"
                data-field="chat.plan-mode"
                :data-plan-pending="planPending ? '1' : '0'"
                :title="
                  planPending
                    ? '计划待批准：可在对话计划卡或右栏「计划」面板查看（点击退出计划模式）'
                    : '计划模式：只读调研，批准计划后才会执行（点击退出）'
                "
                @click="onPlanExit"
              >
                <ClipboardList :size="12" :stroke-width="1.8" aria-hidden="true" />
                <span>{{ planPending ? '计划待批准' : '计划模式' }}</span>
                <X :size="11" :stroke-width="2" aria-hidden="true" />
              </button>
              <!-- 权限档位（只读 / 变更前确认 / 完全权限）：两档时代写 advanced.confirmSensitiveTools，v13 起镜像写两个字段 -->
              <ComposerPermissionSelect
                :mode="permissionMode"
                :open="openFlyout === 'permission'"
                :disabled="settingsStore.settings === null"
                @change="setPermission"
                @update:open="openFlyout = $event ? 'permission' : null"
              />
              <span class="grow" />
              <!-- 模型 / 思考等级（2026-09 移入 composer 工具行）：data-field 锚点不变，2026-10-18 起自绘浮层 -->
              <ModelPickerSelect
                class="composer-picker"
                :selection="modelPicker?.choice ?? null"
                :sources="modelPicker?.sources ?? []"
                :source-id="modelPicker?.sourceId ?? null"
                :disabled="modelPicker?.choice === null"
                :title="modelTitle"
                :open="openFlyout === 'model'"
                @update:source="setModelSource"
                @update:selection="setModel"
                @update:open="openFlyout = $event ? 'model' : null"
              />
              <ThinkingLevelSelect
                class="composer-picker"
                :model-value="effortValue"
                :disabled="effort === null || centerModelReadOnly"
                :title="effortTitle"
                :open="openFlyout === 'effort'"
                @update:model-value="setEffort"
                @update:open="openFlyout = $event ? 'effort' : null"
              />
              <ComposerContextBar
                :latest="usage.latest"
                :totals="usage.totals"
                :context-window="currentContextWindow"
                :open="openFlyout === 'context'"
                :model="effectiveModelLabel"
                :streaming="streaming"
                @update:open="openFlyout = $event ? 'context' : null"
              />
              <!--
                麦克风（STT）：门控口径同 TTS——未配置可用的 provider 时**不渲染**（不是 disabled）。
                录音态套 `.pulse-ring` 扩散环（theme.css 动效基线）。与发送键同侧，
                对齐主流 Agent Desktop 的「输入动作在右」动线。
              -->
              <button
                v-if="sttReady"
                type="button"
                class="icon-btn mic press"
                data-field="chat.mic"
                :class="{ recording, busy: sttBusy }"
                :title="recording ? '停止录音并转写' : '语音输入'"
                :aria-label="recording ? '停止录音' : '开始语音输入'"
                @click="toggleRecording"
              >
                <span v-if="recording" class="mic-ring pulse-ring" aria-hidden="true" />
                <Mic :size="15" :stroke-width="1.6" aria-hidden="true" />
              </button>
              <!--
                流式期的三个动作（docs/06 §5.3，用户点名要「可以选择排队还是直接停止」）：
                停止 = 中止这次回复，并把排队的几句收回输入框；打断并发送 = 中止 + 立刻作为新一轮发出。
                发送键此时**不再 disabled**：Enter / 点它 = 排进队列，在下一次轮次边界插进正在跑的请求。
              -->
              <template v-if="streaming">
                <AppButton
                  size="sm"
                  data-field="chat.stop"
                  title="停止当前回复；排队的消息会退回输入框"
                  @click="onStop"
                  >停止</AppButton
                >
                <AppButton
                  size="sm"
                  data-field="chat.interrupt"
                  title="停止当前回复并立刻发送这一句"
                  :disabled="input.trim() === '' && attachments.length === 0"
                  @click="onInterruptSend"
                  >打断并发送</AppButton
                >
              </template>
              <span class="send-slot">
                <AppButton
                  class="send"
                  size="sm"
                  variant="primary"
                  :aria-label="streaming ? '排队发送' : '发送'"
                  :title="
                    streaming ? '排队发送（Enter）：下一个轮次插进正在跑的任务' : '发送（Enter）'
                  "
                  :disabled="input.trim() === '' && attachments.length === 0"
                  @click="send"
                >
                  <ArrowUp class="icon" :size="15" :stroke-width="2.2" aria-hidden="true" />
                </AppButton>
              </span>
            </div>
          </div>
        </div>

        <!--
          长任务暂停提示（`done` 的 pendingReason，docs/06 §4.1）：挂在 composer 里而不是
          消息滚动区里 —— 滚动区的浮层会被自动滚底推走，而这条恰恰是「要你点继续」。
          下一次发送 / 清空 / 切会话时由 useChat 复位。
        -->
        <AppToast v-if="pendingNotice" tone="warn">{{ pendingNotice }}</AppToast>
        <AppToast v-if="chatError" tone="error">{{ chatError }}</AppToast>
      </footer>
      <template v-else>
        <!--
          子代理页面（docs/07 §2.3）：替换主区内容，输入区与右栏照旧。
          上面那段 thread + composer 用 v-if 收在 view === 'chat' 分支里。
          两个页面用全局 fade 过渡切换（theme.css 预设），主区不再硬切。
        -->
        <Transition name="fade" mode="out-in">
          <SubagentPage
            v-if="view === 'subagents'"
            key="subagents"
            :runs="subagentRuns"
            :session-id="sessionId"
            :session-title="currentSessionTitle"
            @back="view = 'chat'"
            @open-panel="openSubagentPanel"
          />
          <!--
            自动化页面（docs/13 §11）：与子代理页同构的主区替换内容。
            双 tab（Agent / Normal）+ 编辑器与历史弹窗都在组件内自持。
          -->
          <AutomationPage
            v-else-if="view === 'automations'"
            key="automations"
            @back="view = 'chat'"
          />
          <TransfersPage v-else key="transfers" @back="view = 'chat'" />
        </Transition>
      </template>
    </main>

    <!-- ── 右栏：功能 tab（文件 / 上下文）+ 可拖拽调宽（2026-10-03，docs/07 §2.3） ── -->
    <aside
      class="context glass-shell rail-surface rail-surface-end anim-shell-right"
      :class="{ collapsed: !contextOpen }"
      :style="{ '--ctx-w': `${ctxEffWidth}px` }"
    >
      <!--
        拖拽调宽把手（左缘 6px 竖条，cursor: col-resize）：宽度存 localStorage
        （视图偏好不进 config schema，与 docs/07 的既定原则一致），280–720px 夹取；
        **实际渲染宽度**再受「主区下限」约束（`ctxEffWidth`：窗口 − 左栏 − 420），
        窗口最大化时能拖到 720，小窗口下自动收窄。双击复位默认宽。
        收起态不渲染（width 为 0 时把手没有意义）。
      -->
      <div
        v-if="contextOpen"
        class="ctx-resizer"
        data-field="chat.ctx-resizer"
        title="拖动调宽；双击复位"
        @pointerdown="onCtxResizeStart"
        @dblclick="resetCtxWidth"
      />
      <!--
        标签条（`CtxTabStrip`）：浏览器式多标签 —— 「＋」开新标签、「＋N」折叠溢出、
        滑动窗口保证激活标签可见、右端按 `--caption-w` 给窗口三键让位。锚点口径：
        `chat.ctx-tabs` / `chat.ctx-tab-<id>` / `chat.ctx-tab-close-<id>` /
        `chat.ctx-tab-more` / `chat.ctx-new-tab`（菜单：`chat.ctx-more-menu` /
        `chat.ctx-new-menu` / `chat.ctx-new-<kind>`）。
      -->
      <CtxTabStrip
        class="glass-surface-strong"
        :tabs="ctxTabs"
        :active-id="ctxActiveId"
        :plugin-panels="pluginsStore.panels"
        @activate="activateCtxTab"
        @close="onCloseCtxTab"
        @new-tab="onNewCtxTab"
        @open-plugin="openPluginTab"
      />
      <div class="ctx-panes">
        <!--
          右栏空标签态：标签全关后，重开入口直接留在右栏正文区 ——
          `chat.tool-shortcuts` / `chat.tool-open-<kind>` 仍是原探针锚点。
        -->
        <CtxQuickAccess v-if="ctxTabs.length === 0" @open="openCtxTabFromEmpty" />
        <template v-for="tab in ctxTabs" :key="tab.id">
          <!--
            「上下文」标签只承载模式感知上下文栏（ContextPanel）。**维持 v-if 口径**
            （激活才挂载）：它没有本地状态，切走后无需保留隐藏 DOM。
          -->
          <div
            v-if="tab.kind === 'context' && tab.id === ctxActiveId"
            class="ctx-pane ctx-pane-context"
            :data-tab-kind="tab.kind"
            :data-tab-id="tab.id"
          >
            <ContextPanel :todos="currentTodos" />
          </div>
          <!--
            「任务」标签页：仅激活时挂载（无本地持久状态）。上方运行 / 暂停项，下方归档已完成项；
            点击任务在原位展开详情，不占用独立的右栏外层区域。
          -->
          <div
            v-else-if="tab.kind === 'tasks' && tab.id === ctxActiveId"
            class="ctx-pane ctx-pane-tasks"
            :data-tab-kind="tab.kind"
            :data-tab-id="tab.id"
          >
            <SessionTasks
              :session-id="sessionId"
              :messages="messages"
              :jobs="jobs"
              :streaming="streaming"
              :preferences="settingsStore.settings?.general.chat.taskSidebar"
              @resume="onResumeJob"
              @cancel="onCancelJob"
            />
          </div>
          <!--
            文件 / 终端 / 浏览器标签：**首次激活挂载、之后常驻**（切走只是 display:none）——
            网页不重载、xterm 不重建。所有窗格叠在同一格 grid 里（`.ctx-pane` 的 grid-area），
            隐藏态不占位，因此面板尺寸在激活时一次到位（xterm 的 ResizeObserver 靠它重排）。
          -->
          <div
            v-else-if="tab.kind !== 'context' && ctxMountedTabs.has(tab.id)"
            v-show="tab.id === ctxActiveId"
            class="ctx-pane"
            :data-tab-kind="tab.kind"
            :data-tab-id="tab.id"
          >
            <FilePreviewPanel
              v-if="tab.kind === 'files'"
              :session-id="sessionId"
              :project-name="currentProjectName"
              :open-request="fileOpenRequests[tab.id] ?? null"
              @title="(title) => setCtxTabTitle(tab.id, title)"
            />
            <!-- 终端是单列 flex（组件内部自管布局与滚动），不吃两行网格 -->
            <TerminalPanel
              v-else-if="tab.kind === 'terminal'"
              :session-id="sessionId"
              @title="(title) => setCtxTabTitle(tab.id, title)"
            />
            <!-- 计划面板（docs/06 §29）：当前会话的计划 md 文件列表 + 只读预览 -->
            <PlanPanel
              v-else-if="tab.kind === 'plans'"
              :session-id="sessionId"
              :version="planVersion"
              :focus-plan-id="planFocusId"
              @title="(title) => setCtxTabTitle(tab.id, title)"
            />
            <!--
              子代理查看器（v46，docs/07 §2.3）：单例标签 + 焦点运行。
              数据源与「子代理」页面 / 工具卡同一份（实时事件优先、历史快照补齐），
              因此运行中打开这里能边跑边看，且只读（没有输入 / 干预入口）。
            -->
            <SubagentPanel
              v-else-if="tab.kind === 'subagent'"
              :runs="subagentRuns"
              :session-id="sessionId"
              :focus="subagentFocus"
              @title="(title) => setCtxTabTitle(tab.id, title)"
            />
            <!--
              插件面板（docs/14 §3.4）：声明式 schema 用受控组件渲染；
              页面型走沙箱 webview（`aurora-plugin://` + 专用 preload）。
            -->
            <PluginPanel
              v-else-if="tab.kind === 'plugin' && panelOfTab(tab)?.kind === 'schema' && tab.plugin"
              :plugin-id="tab.plugin.pluginId"
              :panel-id="tab.plugin.panelId"
              :title="tab.title"
              :active="tab.id === ctxActiveId"
            />
            <PluginPageFrame
              v-else-if="
                tab.kind === 'plugin' &&
                panelOfTab(tab)?.kind === 'page' &&
                panelOfTab(tab)?.entry !== undefined &&
                tab.plugin
              "
              :plugin-id="tab.plugin.pluginId"
              :panel-id="tab.plugin.panelId"
              :entry="panelOfTab(tab)?.entry ?? ''"
              :title="tab.title"
            />
            <div v-else-if="tab.kind === 'plugin'" class="plugin-pane-missing">
              插件面板不可用（插件已停用或已卸载）
            </div>
            <BrowserPanel
              v-else
              :key="`${tab.id}:${browserUserAgentRevisions[tab.id] ?? 0}`"
              :target="tab.id === panelTargetTabId ? panelTarget : null"
              :active="tab.id === ctxActiveId"
              :agent-session-id="agentSessionOfTabId(tab.id)"
              :agent-detail="agentDetailOfTab(tab.id)"
              :agent-busy="agentBusyOfTab(tab.id)"
              :user-agent="browserUserAgentForTab(tab.id)"
              :compatibility-user-agent="compatAgentUserAgent"
              @user-agent-change="(value) => setBrowserUserAgent(tab.id, value)"
              @title="(title) => onBrowserTabTitle(tab.id, title)"
              @new-tab="onNewCtxTab('browser')"
              @agent-attach="(payload) => onAgentAttach(tab.id, payload.webContentsId)"
              @agent-stop="onAgentStop(tab.id)"
            />
          </div>
        </template>
      </div>
    </aside>

    <!--
      Windows 式窗口按钮（最小化 / 最大化 / 关闭）：**固定挂在窗口右上角**，不参与主区
      标题栏的流式排布 —— 右栏展开时它就落在右栏 tab 条的右端（tab 条已按 `--caption-w`
      让位，两者不会叠）。与设置窗同款（settings/App.vue 也是 fixed 到右上角）。
      组件内部的按钮自带 `.no-drag`，不破坏标题栏拖动区。
    -->
    <WindowCaption window="chat" class="window-caption" />
    <ZoomBadge />

    <!--
      左栏动作 / 计划模式的结果提示（v0.8.1 起在 `<main>` 内顶部居中渲染，见上面的
      `chat.project-notice`）：这里不再保留旧的「窗口左下角固定 Toast」。
    -->
  </div>
</template>

<style scoped>
/**
 * 三栏 grid（spec §3）：左栏 240px（可调 200–520）· 主区自适应（**下限 420**）· 右栏 384px
 * （可调 280–720）。两侧栏的实际渲染宽度由 `navEffWidth` / `ctxEffWidth` 算好后内联进
 * `--nav-w` / `--ctx-w`（`min(期望, 窗口 − 另一侧 − 420)`）。
 * 折叠用「宽度收 0 + 内容固定宽被裁剪」而不是 v-show：display:none 没有过渡，
 * 而宽度过渡能让侧栏沿 --ease-spring 滑入滑出（prefers-reduced-motion 全局降级）。
 *
 * ⚠️ `grid-template-columns: minmax(0, 1fr)` 不能省（2026-10-03 实测踩过）：隐含的
 * `auto` 列表格轨的下限是**内容的 min-content**，预览一份带长代码行的文件时整栏内容
 * 会横向撑破 aside —— 表现是「文字被窗口右缘切断、目录条上的按钮整排消失」
 * （它们被推到可视区之外，DOM 里还在，所以只查 DOM 的探针全绿）。minmax(0, 1fr) +
 * 面板内的 min-width:0 把内容锁在栏宽内，超出部分由面板自己滚动。
 *
 * `--head-h` / `--caption-w` 是**顶部横带**的两个常量：主区标题栏与右栏 tab 条同高，
 * 窗口按钮固定在这条带的右端（tab 条按 `--caption-w` 让位，两者不叠）。
 */
.app-shell {
  --head-h: 48px;
  /** caption 三键的整组宽度（3 × 44px，见 WindowCaption）：右栏 tab 条按它让位 */
  --caption-w: 132px;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  height: 100vh;
  overflow: hidden;
  background: transparent;
  color: var(--text-primary);
}

/*
 * 顶部居中通知（v0.8.1）：项目创建 / 计划模式进出等短回执。
 * 锚在主区标题栏下方、主区水平居中 —— 不压左栏文字（旧实现固定在窗口左下角会盖住
 * 模式徽章 / 设置齿轮）；实底 `--bg-raised` + 描边 + `--shadow-2` 保证不与背后正文
 * 混成「字体重叠」（旧实现用近透明玻璃底）。
 * `pointer-events: none` 只让关闭按钮可点，正文的选中与点击不被挡住。
 */
.shell-notice {
  position: absolute;
  top: calc(var(--head-h) + var(--space-2));
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--z-toast);
  display: flex;
  align-items: center;
  gap: var(--space-2);
  max-width: min(560px, calc(100% - var(--space-6)));
  padding: 8px 8px 8px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--glass-border);
  background: var(--bg-raised);
  box-shadow: var(--shadow-2);
  color: var(--text-primary);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  overflow: hidden;
  pointer-events: none;
}

.shell-notice.t-ok {
  border-color: color-mix(in srgb, var(--status-ok) 35%, var(--border-subtle));
}

.shell-notice.t-error {
  border-color: color-mix(in srgb, var(--status-error) 45%, var(--border-subtle));
}

.notice-icon {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  color: var(--status-ok);
}

.shell-notice.t-error .notice-icon {
  color: var(--status-error);
}

.notice-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.notice-close {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  color: var(--text-muted);
  pointer-events: auto;
  transition:
    background var(--transition-fast),
    color var(--transition-fast);
}

.notice-close:hover {
  background: var(--fill-2);
  color: var(--text-primary);
}

/* 自动消散进度：时长由内联 `--notice-ms` 给出（成功 2.6s / 失败 6s） */
.notice-progress {
  position: absolute;
  left: 0;
  bottom: 0;
  width: 100%;
  height: 2px;
  background: var(--aurora-gradient);
  transform-origin: left center;
  animation: notice-countdown var(--notice-ms, 3000ms) linear both;
}

@keyframes notice-countdown {
  from {
    transform: scaleX(1);
  }
  to {
    transform: scaleX(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .notice-progress {
    animation: none;
  }
}

/* 进 / 出：轻微下移淡入（不从 0 高度展开 —— 它是浮层，不参与主区排版） */
.notice-enter-active,
.notice-leave-active {
  transition:
    opacity var(--dur-base) var(--ease-standard),
    transform var(--dur-base) var(--ease-standard);
}

.notice-enter-from,
.notice-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(-6px);
}

/* ── 左栏 / 右栏的公共折叠语义 ── */
.nav,
.context {
  overflow: hidden;
  transition:
    width var(--dur-base) var(--ease-spring),
    opacity var(--dur-base) var(--ease-standard),
    border-color var(--dur-base) var(--ease-standard);
}

.nav {
  /**
   * 宽度可拖拽（2026-10-03）：内联 `--nav-w` 已经是**实际生效宽度**（`navEffWidth` =
   * `min(期望值, 窗口 − 右栏 − 主区下限)`），所以栏内所有「跟栏等宽」的子元素
   * （SessionNav 的 `.nav-inner`）读同一个变量即可 —— 一是窗口缩小时不会比 aside 还宽，
   * 二是折叠动画期间内容按固定宽排版、不跟着挤压换行。
   */
  width: var(--nav-w, 240px);
  position: relative;
  /* 左栏固定项已整体收进 SessionNav：单行网格，SessionNav 占满整栏（含底部固定项） */
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  /* 同右栏：锁住横向 —— 长会话标题不许把栏撑破（撑破会连底部固定项一起挤出可视区） */
  grid-template-columns: minmax(0, 1fr);
}

.context {
  /** 宽度可拖拽（2026-10-03）：内联 `--ctx-w` 同样是**实际生效宽度**（`ctxEffWidth`）。
   *  ContextPanel 读同一个变量。 */
  width: var(--ctx-w, 384px);
  position: relative;
  /**
   * 两行网格：tab 条（auto）+ 功能窗格（占满剩余高度）。
   * 列轨用 `minmax(0, 1fr)` 而不是隐含 auto：auto 的下限是内容 min-content，
   * 预览带长行的文件时会把整栏撑宽（按钮被挤出可视区，见 .app-shell 的注释）。
   */
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  grid-template-columns: minmax(0, 1fr);
}

/* 拖拽调宽把手：左右栏各贴自己的内缘（6px 竖条，可命中区比视觉宽），hover / 拖拽中亮起 */
.ctx-resizer {
  position: absolute;
  left: -3px;
  top: 0;
  bottom: 0;
  width: 6px;
  z-index: 5;
  cursor: col-resize;
}

.nav-resizer {
  position: absolute;
  right: -3px;
  top: 0;
  bottom: 0;
  width: 6px;
  z-index: 5;
  cursor: col-resize;
}

.ctx-resizer:hover,
.nav-resizer:hover,
body.col-resizing .ctx-resizer,
body.col-resizing .nav-resizer {
  background: var(--aurora-blue);
  opacity: 0.4;
}

/* 拖拽中关掉宽度过渡（否则每帧都在追 animated width，拖不动也拖不跟手）+ 禁止选中文字 */
body.col-resizing {
  user-select: none;
}

body.col-resizing .context,
body.col-resizing .nav {
  transition: none;
}

/*
 * 功能标签条已整体迁进 `components/CtxTabStrip.vue`（多标签：开 / 关 / ＋N 折叠 /
 * 滑动窗口 / 三键让位都在那里）—— 不要再在本组件里写 `.ctx-tabs` / `.ctx-tab` 样式：
 * scoped 样式对子组件**根元素**同样生效，两处并存会互相覆盖。
 */

/* 窗格容器：所有标签的面板**叠在同一格 grid** 里（`.ctx-pane` 的 grid-area: 1/1） */
.ctx-panes {
  display: grid;
  min-height: 0;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
}

/*
 * 每个标签一个窗格，全部占同一格（1/1）：激活的那个在流内，其余 `display:none`
 * （v-show）—— 隐藏态不占位，因此没有「两个面板并排」的中间态。
 */
.ctx-pane {
  grid-area: 1 / 1;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  grid-template-columns: minmax(0, 1fr);
  min-height: 0;
  min-width: 0;
  /* 面板内容再宽也只在自己内部滚动，绝不撑破右栏 */
  overflow: hidden;
}

/* 文件预览 / 终端 / 浏览器面板是单列 flex（组件内部自管滚动），不吃两行网格 */
.ctx-pane > :deep(.fp),
.ctx-pane > :deep(.tp),
.ctx-pane > :deep(.bp),
.ctx-pane > :deep(.plan-panel),
.ctx-pane > :deep(.task-panel),
.ctx-pane > :deep(.plugin-panel),
.ctx-pane > :deep(.plugin-page),
.ctx-pane > :deep(.plugin-pane-missing) {
  grid-row: 1 / -1;
  min-height: 0;
}

.plugin-pane-missing {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

/* 上下文 tab 现在只承载 ContextPanel，独占窗格全部高度。 */
.ctx-pane-context {
  grid-template-rows: minmax(0, 1fr);
}

.ctx-pane-context > .ctx-inner {
  grid-row: 1;
  min-height: 0;
}

.nav.collapsed,
.context.collapsed {
  width: 0;
  opacity: 0;
  border-color: transparent;
}

/* ── 主区：头部（拖动）/ 消息滚动区 / composer ── */
.main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  height: 100vh;
  /*
   * 主区是透明 body 上最大的阅读面：保留原生 Acrylic 的桌面层次，但加一层低透明度
   * 内容 tint，避免后方窗口文字直接穿过正文。侧栏 / 标题栏仍用各自更厚的玻璃层。
   */
  background-color: var(--glass-content);
  /* 顶部居中通知（`.shell-notice`）以本元素为定位上下文：只在主区内居中、不压左栏 */
  position: relative;
}

.head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  /* 右侧不留内边距：窗口按钮固定贴在窗口右缘（Windows 习惯），由 `.head--corner` 让位 */
  padding: var(--space-2) 0 var(--space-2) var(--space-4);
  min-height: var(--head-h, 48px);
  border-bottom: none;
}

/*
 * 窗口按钮固定挂在窗口右上角：右栏收起时主区右缘就是窗口右缘，标题栏末尾的
 * 「清空」按钮会正好落在 caption 三键底下 —— 这一档补上让位宽度。
 * 右栏展开时按钮落在右栏 tab 条那侧（tab 条自己让位），标题栏不需要留白。
 */
.head--corner {
  padding-right: var(--caption-w, 132px);
}

/*
 * Windows 式窗口按钮整组：`position: fixed` 贴窗口右上角（与设置窗同款），
 * 高度与顶部横带一致（`--head-h`），悬停底色因此与标题栏、tab 条连成一条。
 */
.window-caption {
  position: fixed;
  top: 0;
  right: 0;
  z-index: 30;
  display: flex;
  height: var(--head-h, 48px);
}

.head-name {
  font-family: var(--font-display);
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  letter-spacing: var(--tracking-display);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.head .badge.warn {
  flex: 0 0 auto;
}

/**
 * 已归档提示条（docs/07 §2.3）。
 * 底色刻意不用 `.badge` 的默认 `--fill-1`——头部背景本身就是 `--fill-1`，那样整条看不见；
 * 换成 `--fill-2` + 发丝描边，与「未配置模型」徽章并排时层级一致。
 */
.archive-banner {
  flex: 0 0 auto;
  gap: var(--space-2);
  border: 1px solid var(--border-subtle);
  background: var(--fill-2);
  color: var(--text-secondary);
}

/* 撤销入口：语义强调色（浅色档为深蓝），与左栏归档分组的中性灰刻意区分 */
.archive-banner-action {
  color: var(--accent-text);
  font-weight: var(--weight-medium);
}

.archive-banner-action:hover {
  text-decoration: underline;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}

/* 头部 / composer 共用的圆形图标按钮 */
.icon-btn {
  position: relative;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  transition:
    background var(--transition-fast),
    color var(--transition-fast);
}

.icon-btn:hover {
  background: var(--fill-2);
  color: var(--text-primary);
}

.icon-btn svg {
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* 后台会话汇总药丸（2026-11-07，docs/07 §2.3）：左栏收起时的后台活动入口 */
.background-pill {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  max-width: 180px;
  padding: 2px 9px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--aurora-blue) 14%, transparent);
  color: var(--accent-text);
  font-size: var(--text-xs);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background var(--transition-fast);
}

.background-pill:hover {
  background: color-mix(in srgb, var(--aurora-blue) 22%, transparent);
}

.sensitive-host {
  flex: 0 0 auto;
  margin: var(--space-2) var(--space-4) 0;
}

/* 消息滚动区：useStickToBottom 从 MessageList 向上找到的第一个 overflow-y 容器 */
.thread {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  overflow-y: auto;
  /*
   * 关掉浏览器的**滚动锚定**（2026-09-30 跟丢修复轮）：
   * 它会在内容长高时自行调整 `scrollTop` 来"保持可见内容"，与我们自己的逐帧对齐是两套
   * 互不知情的补偿 —— 两者叠加就是"滚动条偶尔停在半路"的来源之一（锚定的调整发生在
   * 我们读完之后、写之前）。跟随逻辑既然自己每帧对齐到底，就不需要浏览器再补偿一次。
   */
  overflow-anchor: none;
  padding: var(--space-3) var(--space-4);
}

/* 内容列居中（2026-09 重构）：消息与提示不铺满整宽，对齐主流 Agent Desktop 的阅读动线。
   .messages 的 min-height: 100% 不受影响——高度仍由 .thread 决定，只是宽度收进列宽。 */
.thread :deep(.message:is(.r-user, .r-assistant) > .avatar) {
  display: none;
}
.thread :deep(.message.r-assistant > .bubble) {
  max-width: 100%;
}
.thread :deep(.message.r-user:not(.error) > .bubble) {
  background: var(--fill-2);
  padding: 10px 15px;
  border-radius: 18px;
}
.thread :deep(.messages) {
  gap: 22px;
}

.thread > * {
  width: 100%;
  max-width: 860px;
  margin-left: auto;
  margin-right: auto;
}

/* 拖拽悬停反馈：对话区整体描边，避免用户不确定有没有拖对地方 */
.thread.dragging {
  outline: 1px dashed var(--aurora-blue);
  outline-offset: -6px;
  background: color-mix(in srgb, var(--aurora-blue) 8%, transparent);
}

.drop-hint {
  margin: 0;
  text-align: center;
  /* 提示文案属正文：用语义强调色（浅色档为深蓝），直接写品牌蓝在浅色基座上只有 3.14:1 */
  color: var(--accent-text);
}

/**
 * 流式光标：只挂在**最后一条助手消息**正文的末尾。
 * 用父级 `.streaming` + `::after` 实现，不碰 MessageList 的 props，也不会在每条 delta
 * 上重放整段进场动画（`.rise-*` 只在插入新消息时生效）。
 */
/* TransitionGroup inserts temporary siblings while measuring moves. */
.thread.streaming :deep(.message.r-assistant.stream-tail .md > :last-child)::after {
  content: '';
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 2px;
  vertical-align: -0.15em;
  border-radius: 1px;
  background: var(--aurora-blue);
  animation: aurora-caret var(--dur-caret) steps(1, end) infinite;
}

/**
 * 流式正文的「湿润边缘」：最后一行微微淡出，像墨还没干。
 *
 * 为什么不做逐字打字机：正文是 `v-html` 渲染的 markdown，每个 delta 都会整体重设
 * `innerHTML`（Vue 对 v-html 不做 DOM diff）——按节点挂进场动画会在每个 chunk 上重放，
 * 快速流式时整块一直停在半透明；按帧做真正的打字机则要每帧重解析 markdown。
 * 用一层跟随内容增长的遮罩，既有"还在写"的观感，又零额外开销、不误伤已读内容。
 * 流式结束（`.streaming` 摘掉）遮罩一并消失，正文回到全清晰。
 */
.thread.streaming :deep(.message.r-assistant.stream-tail .md) {
  mask-image: linear-gradient(to bottom, #000 calc(100% - 1.4em), rgba(0, 0, 0, 0.45));
}

/* ── 输入区 ── */
.composer {
  position: relative;
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4) var(--space-4);
}

/* 输入卡与消息列同轴心：同一根 860px 中轴线上下贯通 */
.composer-inner {
  width: 100%;
  max-width: 860px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

/* 附件条已经移进 `ComposerAttachments.vue`（卡内、textarea 上方）：chip / 缩略图那套样式
   随之搬进组件，这里不再留第二份 —— 两份同名类正是「父 scope 泄漏到子组件根节点」的温床。 */

/**
 * 输入卡（2026-09-29 输入框减负轮）：内边距与行距都收紧一档，
 * 让「附件条 → 文字 → 工具行 → 上下文条」几段贴得更紧，卡本身不再是页面上最重的一块。
 * `position: relative` 是输入区所有浮层（`.composer-flyout`）唯一的定位祖先 ——
 * 浮层锚在整张卡上，因此永远在卡上方、不会盖住工具行与卡内的附件缩略图（docs/07 §2.3）。
 */
.composer-box {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 9px 9px;
  border-radius: 20px;
  border: 1px solid var(--border-subtle);
  box-shadow: 0 2px 8px rgb(0 0 0 / 5%);
  background-color: var(--glass-input);
  transition:
    border-color var(--transition-base),
    box-shadow var(--transition-base);
}

/* 聚焦时以语义令牌提供紧凑的 1px 边界。 */
.composer-box:focus-within {
  border-color: color-mix(in srgb, var(--text-primary) 38%, transparent);
  box-shadow: 0 2px 12px rgb(0 0 0 / 8%);
}

@media (prefers-reduced-transparency: no-preference) and (prefers-contrast: no-preference) and (forced-colors: none) {
  .liquid-glass .thread {
    animation-name: soften-start, none;
  }
  /*
   * 消息列伸进输入卡下方只服务「内容从透镜背后滑过」这一件事，而流式期间透镜是隐藏的，
   * 此时让滚动区与输入卡重叠只会白白放大每帧重绘面积。
   * 滚到底时两种布局下最后一条消息的位置相同，切换不会让内容跳动。
   */
  .liquid-glass .thread:not(.streaming) {
    margin-bottom: calc(-1 * var(--composer-height));
    padding-bottom: calc(var(--space-3) + var(--composer-height));
    scroll-padding-bottom: var(--composer-height);
  }
  /* The floating lens replaces the bottom overlay from scroll-edges.css. */
  .liquid-glass .thread.streaming {
    animation: none;
    mask-image: none;
  }
  .liquid-glass .thread.streaming::before,
  .liquid-glass .thread::after {
    content: none;
  }
  .liquid-glass .thread > * {
    flex-shrink: 0;
  }
  .liquid-glass .composer {
    pointer-events: none;
  }
  .liquid-glass .composer > * {
    pointer-events: auto;
  }
  .liquid-glass .composer-box,
  .liquid-glass .composer-box :deep(.composer-popup) {
    isolation: isolate;
    background: transparent;
    backdrop-filter: none;
    border-color: var(--liquid-glass-border);
    box-shadow: var(--liquid-glass-shadow);
  }
  .liquid-glass .composer-box:not(.streaming) {
    --liquid-lens-display: block;
    --text-muted: color-mix(in srgb, var(--text-primary) 85%, var(--bg-overlay));
  }
  .liquid-glass .composer-box:not(.streaming) :deep(:is(.picker-model, .thinking-trigger):enabled) {
    text-shadow: 0 1px 3px var(--bg-overlay);
  }
  .liquid-glass .composer-box:not(.streaming) :deep(.composer-popup) {
    --text-secondary: var(--liquid-glass-secondary);
    --text-muted: var(--text-secondary);
    --accent-text: var(--liquid-glass-accent);
  }
  .liquid-glass .composer-box.streaming,
  .liquid-glass .composer-box.streaming :deep(.composer-popup) {
    background: var(--bg-overlay);
  }
  .liquid-glass
    .composer-box:not(.streaming)
    :deep(
      :is(.perm-btn, .picker-model, .thinking-trigger, .ctx-bar):enabled:is(
          :hover,
          [aria-expanded='true']
        )
    ) {
    background-image: var(--liquid-glass-trigger-sheen);
    box-shadow: var(--liquid-glass-trigger-rim);
  }
  .liquid-glass
    .composer-box:not(.streaming)
    :deep(.composer-bar button[aria-expanded='true']:not(.danger)) {
    background-color: var(--fill-2);
  }
  .liquid-glass .composer-box:focus-within {
    border-color: color-mix(in srgb, var(--text-primary) 32%, transparent);
  }
}

/**
 * 输入区（2026-09 输入框重做，2026-09-29 减负轮收紧）。
 *
 * 高度由 `autoGrow()` 按 `scrollHeight` 钉住（1 行起步、最多 200px 后内部滚动），
 * 因此这里**不设 min/max-height 也不留 `resize`** —— 手动拖动会和自动增高互相打架，
 * 结果是「发完消息输入框还是刚才拖出来的高度」。
 * `overflow-y: auto` 是超出上限后的兜底（此时才出现滚动条）。
 *
 * `min-height` 是「空内容 = 一行」的显式声明（一行 = 行高 + 上下 padding）：
 * 占位文案必须能完整放进这一行 —— 放不下就会换行，而换行后的第二行在空内容高度里
 * 会被直接裁掉（2026-09-29 用户实测就是这个：占位串太长，末尾半句消失）。
 */
.composer-input {
  display: block;
  width: 100%;
  height: auto;
  min-height: calc(var(--text-base) * var(--leading-normal) + 2 * var(--space-2));
  max-height: 200px;
  padding: var(--space-2) 7px;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: var(--text-base);
  line-height: var(--leading-normal);
  overflow-y: auto;
  resize: none;
  outline: none;
}

.composer-input::placeholder {
  color: var(--text-muted);
}

/* 工具行（2026-09-29 减负轮）：四枚 28px 芯片 + 弹性槽 + 右侧动作钮，间距收到 4px，
   整行不再是一条「带边框的工具栏」——控件零边框、悬停才出现分层填充。
   `overflow: hidden` 是最后的兜底：任何极端宽度（超窄窗 / 高 DPI）下内容都只会在行内被裁剪，
   绝不溢出输入卡的圆角边框（用户实测「权限文字超出组件边框」的根因就是本行此前既不收缩也不裁剪）。
   **注意**：`overflow: hidden` 只裁到卡片边缘，管不了**同一行内**两个控件互相压 —— 那是各控件
   自己 `min-width` 的职责，见下面 `.composer-picker` 的让位顺序注释与 2026-10-11 那次修订。
   ⚠️ 浮层不会被本行裁剪：它们的定位祖先是 `.composer-box`（`position: relative`），
   绝对定位元素逃出本行的包含块，`overflow: hidden` 管不到它们。
   `container: composer-bar / inline-size`（2026-10-18）：模型 / 思考两枚触发器靠
   `@container composer-bar (max-width: 430px)` 在窄宽隐藏文字标签（权限档位文案不隐藏）。
   容器的 inline-size 由父级决定，不影响本行的 flex 行布局。 */
.composer-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  container: composer-bar / inline-size;
}

/*
 * 让位顺序（2026-10-11 修订，2026-10-18 适配自绘触发器）：模型 → 思考 → 权限。
 * 权重的意义只剩「谁先让」，因为自绘触发器没有原生 `<select>` 那种「固有宽度 = 最宽 option」
 * 的问题：窄宽时两枚触发器直接隐藏文字标签（`@container`），只留图标 + 箭头。
 * 权限芯片 `flex: 0 0 auto` 不参与收缩（档位闸门文案必须完整），发送键同样不收缩。
 */
.composer-picker.model-picker-group {
  flex-shrink: 3;
}

.composer-picker.thinking-level {
  flex-shrink: 2;
}

/*
 * 计划模式芯片（docs/06 §29）：与权限 / 模型芯片同一行，固定不收缩（它是模式指示器，
 * 被压成图标会看不出"现在是只读规划"）。配色沿用认证类提示的 warning 令牌。
 */
.plan-chip {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill);
  background: var(--warning-fill);
  color: var(--warning-text);
  font-family: inherit;
  font-size: var(--text-xs);
  white-space: nowrap;
  cursor: pointer;
}

.plan-chip:hover {
  border-color: var(--warning-text);
}

/* 保存类操作的瞬时提示：出现时挤占的是弹性空隙，不把发送按钮挤出行外 —— 它第一个让位。 */
/* 发送按钮不允许被压缩：它被挤出圆角输入框是这一行最容易破的版 */
.send-slot {
  flex: 0 0 auto;
}

/* 发送按钮为圆形图标钮，与 mic 同高 */
.send-slot :deep(.aurora-button.v-primary) {
  color: var(--bg-base);
  background: var(--text-primary);
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: var(--radius-pill);
}

.icon {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* ── 麦克风（STT）：录音态红描边 + `.pulse-ring` 扩散环（theme.css 动效基线） ── */
.icon-btn.mic {
  width: 32px;
  height: 32px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill);
}

.icon-btn.mic:hover {
  border-color: var(--border-strong);
}

.icon-btn.mic.busy {
  color: var(--text-muted);
}

.icon-btn.mic.recording {
  color: var(--status-error);
  border-color: var(--status-error);
  background: var(--error-fill);
}

.mic-ring {
  position: absolute;
  inset: 0;
  border-radius: var(--radius-pill);
  border: 2px solid var(--status-error);
  pointer-events: none;
}
</style>
