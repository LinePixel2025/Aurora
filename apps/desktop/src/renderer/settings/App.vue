<script setup lang="ts">
/**
 * 设置窗口（docs/07 §2.5、docs/08 §5/§6）：单窗口分栏多页。
 *
 * 2026-11 信息架构（Agent 独立栏目）：左栏四组 —— 本机（通用 / 会话管理 / 模式 / 提醒）/
 * 智能（AI 模型 / 语音 / Computer Use / 文件自感知）/ **Agent**（电脑操控 / 内置浏览器 /
 * 子代理 / 技能 / MCP 服务器）/ 系统（Aurora Center / 插件 / 系统 / 关于 Aurora）。共 17 页。
 * 原「Agent 设置」单页的五个可折叠区组各拆成一页，字段锚点与保存语义不变。
 *
 * 合并去向：TtsPage → voice（与 STT 同页）；AdvancedPage 的勿扰时段 → general。
 * 旧深链经 `LEGACY_PAGE_ALIASES` 单向映射：`?page=tts → voice`、
 * `?page=agent → agent-tools`、`?page=skills → agent-skills`、`?page=mcp → agent-mcp`。
 *
 * 侧栏 17 项在默认窗口高度下放不下，因此 `nav` 是独立滚动区；切页时内容区回到顶部，
 * 深链或导航定位后把当前条目滚入可视范围（不改变窗口几何）。
 *
 * 本窗无系统标题栏（`frame: false`），拖动能力由 `useWindowDrag('settings')` 统一提供
 * （docs/07 §1）：窗口顶部一条完整的 52px 标题带，滚动内容始终不会盖住它。
 * Windows 式窗口按钮（WindowCaption）挂在**窗口右上角**（`position: fixed`，2026-10 起
 * 从品牌行右移出——Windows 通用布局是三键贴窗口右上缘，不在侧栏里）；
 * 「关闭」= 隐藏窗口，`Esc` 等效；不退出应用，退出只走托盘菜单。
 * 侧栏导航条目为图标 + 单行文字（旧两行说明文案已删，docs/07 §2.5）。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, type Component } from 'vue'
import AppToast from '../shared/components/AppToast.vue'
import GeneralPage from './pages/GeneralPage.vue'
import SessionsPage from './pages/SessionsPage.vue'
import ModesPage from './pages/ModesPage.vue'
import NotificationsPage from './pages/NotificationsPage.vue'
import LlmPage from './pages/LlmPage.vue'
import VoicePage from './pages/VoicePage.vue'
import AgentToolsPage from './pages/AgentToolsPage.vue'
import AgentBrowserPage from './pages/AgentBrowserPage.vue'
import AgentSubagentsPage from './pages/AgentSubagentsPage.vue'
import AgentSkillsPage from './pages/AgentSkillsPage.vue'
import AgentMcpPage from './pages/AgentMcpPage.vue'
import CenterPage from './pages/CenterPage.vue'
import AdvancedPage from './pages/AdvancedPage.vue'
import ManualMemoryPage from './pages/ManualMemoryPage.vue'
import FileAwarenessPage from './pages/FileAwarenessPage.vue'
import PluginsPage from './pages/PluginsPage.vue'
import ComputerUsePage from './pages/ComputerUsePage.vue'
import AboutPage from './pages/AboutPage.vue'
import WindowCaption from '../shared/components/WindowCaption.vue'
import ZoomBadge from '../shared/components/ZoomBadge.vue'
import { useWindowDrag } from '../shared/composables/useWindowDrag.js'
import { usePerceptionStore, useSettingsStore, useWindowStore } from '../shared/stores.js'
import {
  Archive,
  AudioLines,
  Bell,
  Blocks,
  Bot,
  Cpu,
  Globe,
  House,
  Info,
  LayoutGrid,
  BookOpen,
  FolderSearch,
  MousePointer2,
  MonitorSmartphone,
  Puzzle,
  Search,
  SettingsGear,
  Terminal,
  Wrench,
} from '@aurora/shared/browser'

type PageId =
  | 'general'
  | 'sessions'
  | 'modes'
  | 'notifications'
  | 'llm'
  | 'voice'
  | 'agent-tools'
  | 'agent-browser'
  | 'agent-subagents'
  | 'agent-skills'
  | 'agent-mcp'
  | 'computer-use'
  | 'awareness'
  | 'manual-memory'
  | 'center'
  | 'plugins'
  | 'advanced'
  | 'about'

interface NavItem {
  id: PageId
  label: string
  /** 侧栏图标（lucide 组件；尺寸与描边由模板统一给，docs/07 §5） */
  icon: Component
}

/** 扁平清单同时是「页面 id → 标签 / 图标」的查表数据（深链校验也用它） */
const nav: NavItem[] = [
  { id: 'general', label: '通用', icon: House },
  { id: 'sessions', label: '会话管理', icon: Archive },
  { id: 'modes', label: '模式', icon: LayoutGrid },
  { id: 'notifications', label: '提醒', icon: Bell },
  { id: 'llm', label: 'AI 模型', icon: Cpu },
  { id: 'voice', label: '语音', icon: AudioLines },
  // Agent 独立栏目（2026-11）：原「Agent 设置」单页的五个区组各拆成一页
  { id: 'agent-tools', label: '电脑操控', icon: Terminal },
  { id: 'agent-browser', label: '内置浏览器', icon: Globe },
  { id: 'agent-subagents', label: '子代理', icon: Bot },
  { id: 'agent-skills', label: '技能', icon: Puzzle },
  { id: 'agent-mcp', label: 'MCP 服务器', icon: Wrench },
  { id: 'computer-use', label: 'Computer Use', icon: MousePointer2 },
  { id: 'awareness', label: '智慧感知', icon: FolderSearch },
  { id: 'manual-memory', label: '记忆', icon: BookOpen },
  { id: 'center', label: 'Aurora Center', icon: MonitorSmartphone },
  { id: 'plugins', label: '插件', icon: Blocks },
  { id: 'advanced', label: '系统', icon: SettingsGear },
  { id: 'about', label: '关于 Aurora', icon: Info },
]

/**
 * 侧栏分组（2026-11 四组）：本机（行为与界面）/ 智能（AI 能力）/ Agent（Agent 能力面）/
 * 系统（连接、扩展与运维）。
 *
 * 2026-10-31 曾收敛为三组 12 项；2026-11 把「Agent 设置」从「智能」里提出来独立成组，
 * 五个设置项各占一条。条目顺序即截图 / 探针读取的 DOM 顺序，改顺序要同步 docs/07。
 */
const navGroups: Array<{ title: string; ids: PageId[] }> = [
  { title: '本机', ids: ['general', 'sessions', 'modes', 'notifications'] },
  { title: '智能', ids: ['llm', 'voice', 'computer-use', 'awareness', 'manual-memory'] },
  {
    title: 'Agent',
    ids: ['agent-tools', 'agent-browser', 'agent-subagents', 'agent-skills', 'agent-mcp'],
  },
  { title: '系统', ids: ['center', 'plugins', 'advanced', 'about'] },
]

/** 分组渲染用：分组标题 + 该组条目（条目与 `nav` 是同一批对象，避免两处维护文案） */
const query = ref('')
const search = ref<HTMLInputElement>()
const pageScrolled = ref(false)
const navScrolled = ref(false)
const currentTitle = computed(() => nav.find((item) => item.id === active.value)?.label)
const topics: Record<PageId, [string, string]> = {
  general: [
    '#858a97',
    '启动 开机 管理员 快捷键 外观 主题 深色 暗色 亮色 强调色 个性化 毛玻璃 液态玻璃 实验性 任务 标签页 终端 子代理 归档 提示条 游戏模式 勿扰时段 透明度 系统感知',
  ],
  sessions: ['#3486ed', '项目 归档 删除 历史'],
  modes: ['#9864dd', '教室 课堂 课表 科目 分类 工作'],
  notifications: ['#f34c50', '通知 流光 声音 提示音 智慧 课前 勿扰时段 自动化'],
  llm: ['#5365e8', '服务商 api key 密钥 默认模型 图片 生成 openai'],
  voice: ['#ea547e', '朗读 语音输入 tts stt'],
  'computer-use': ['#3379d9', '鼠标 键盘 截图 虚拟光标 授权'],
  awareness: ['#ea9b21', '知识库 记忆 监控目录 文件分析 自感知 后台 活动'],
  'manual-memory': ['#42a18b', 'Markdown MEMORY.md 偏好 上下文'],
  'agent-tools': ['#525765', '命令 工具 循环 工作目录 备份 快照'],
  'agent-browser': ['#198ce9', '网页 标签 内网 浏览器'],
  'agent-subagents': ['#9162db', '多代理 任务 权限'],
  'agent-skills': ['#28ab7b', 'skill'],
  'agent-mcp': ['#707886', '外部工具 服务'],
  center: ['#268fd1', '远程 连接 账号 登录 网络'],
  plugins: ['#ec8840', '扩展 市场 安装'],
  advanced: ['#7c8492', '代理 日志 权限 安全 重置 导出'],
  about: ['#2887ee', '更新 版本 许可'],
}
const grouped = computed(() =>
  navGroups
    .map((group) => ({
      title: group.title,
      items: group.ids
        .map((id) => nav.find((item) => item.id === id))
        .filter((item): item is NavItem => item !== undefined)
        .filter((item) => {
          const text = [item.label, item.id, topics[item.id][1], group.title]
            .join(' ')
            .toLowerCase()
          return query.value
            .trim()
            .toLowerCase()
            .split(/\s+/)
            .every((word) => text.includes(word))
        }),
    }))
    .filter((group) => group.items.length),
)

/** 页面 id → 组件：`<component :is>` 渲染当前页，配合 `<Transition name="page">` 做切换动画 */
const pages: Record<PageId, Component> = {
  general: GeneralPage,
  sessions: SessionsPage,
  modes: ModesPage,
  notifications: NotificationsPage,
  llm: LlmPage,
  voice: VoicePage,
  'agent-tools': AgentToolsPage,
  'agent-browser': AgentBrowserPage,
  'agent-subagents': AgentSubagentsPage,
  'agent-skills': AgentSkillsPage,
  'agent-mcp': AgentMcpPage,
  'computer-use': ComputerUsePage,
  awareness: FileAwarenessPage,
  'manual-memory': ManualMemoryPage,
  center: CenterPage,
  plugins: PluginsPage,
  advanced: AdvancedPage,
  about: AboutPage,
}

/**
 * 旧深链兼容映射：老链接落到拆分 / 合并后的新页。
 * 只做单向映射；新 id 直接生效，不在表里的值回落「通用」。
 * `agent` / `skills` / `mcp` 是 2026-11 Agent 栏目拆分前的页面 id。
 */
const LEGACY_PAGE_ALIASES: Record<string, PageId> = {
  tts: 'voice',
  agent: 'agent-tools',
  skills: 'agent-skills',
  mcp: 'agent-mcp',
}

/**
 * 初始页面：支持 `?page=<id>` 深链（截图核对工具按页出图，docs/07 §5）。
 * 正常启动不带 query，回落到「通用」；未知值同样回落，避免白屏。
 */
function initialPage(): PageId {
  const requested = new URLSearchParams(window.location.search).get('page')
  if (requested !== null) {
    const aliased = LEGACY_PAGE_ALIASES[requested]
    if (aliased !== undefined) return aliased
    if (nav.some((item) => item.id === requested)) return requested as PageId
  }
  return 'general'
}

const active = ref<PageId>(initialPage())
const settingsStore = useSettingsStore()
const windowStore = useWindowStore()
const perception = usePerceptionStore()
/** 侧栏导航滚动区 / 内容滚动区：切页复位与当前项滚入视口都要用（见 `select()`） */
const navRef = ref<HTMLElement | null>(null)
const contentRef = ref<HTMLElement | null>(null)
/** 本窗可拖（docs/07 §1 / §2.5）：拖动区见模板里的 `.titlebar-drag`（含品牌锁up）；
 *  WindowCaption 的按钮自带 no-drag（组件内部显式挂类），这里不再需要 noDragClass */
const { dragClass } = useWindowDrag('settings')

const needsOnboarding = computed(() => settingsStore.needsOnboarding)

/**
 * 把当前 nav 条目滚入侧栏可视区（`block: 'nearest'` 只动最近的滚动祖先 `nav`）。
 * 16 项在默认窗口中放不下，深链直开靠后的页面（如 `?page=agent-mcp`）时不处理就会
 * 看不见当前项。
 */
function revealActive(): void {
  const current = navRef.value?.querySelector<HTMLElement>('.nav-item.active')
  current?.scrollIntoView({ block: 'nearest' })
}

async function closeSettings(): Promise<void> {
  await windowStore.hide('settings')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.defaultPrevented) return
  if (event.ctrlKey && event.key.toLowerCase() === 'f') {
    event.preventDefault()
    search.value?.focus()
    search.value?.select()
  } else if (event.key === 'Escape') {
    if (query.value || document.activeElement === search.value) {
      event.preventDefault()
      query.value = ''
      search.value?.blur()
      void nextTick(revealActive)
    } else void closeSettings()
  }
}

onMounted(() => {
  void perception.refresh()
  window.addEventListener('keydown', onKeydown)
  // 首帧后再滚：深链页面在挂载时才知道哪个条目是 active
  void nextTick(revealActive)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
})

/**
 * 切页：先换当前页，再在下一帧把内容区滚回顶部（否则从长页切到短页会停在上一页的
 * 滚动位置），并让当前导航条目保持可见。页面本身仍由 `<component :key>` 重新挂载。
 */
function select(id: PageId): void {
  query.value = ''
  search.value?.blur()
  pageScrolled.value = false
  active.value = id
  void nextTick(() => {
    contentRef.value?.scrollTo({ top: 0 })
    revealActive()
  })
}
function openFirst(event: KeyboardEvent) {
  const first = grouped.value[0]?.items[0]
  if (!event.isComposing && first) select(first.id)
}
</script>

<template>
  <div class="settings anim-window">
    <ZoomBadge />
    <div class="titlebar-drag" :class="dragClass">
      <div class="titlebar-brand" data-field="settings.titlebar-brand">
        <span class="brand-mark aurora-mark" aria-hidden="true" />
        <strong>Aurora 设置</strong>
      </div>
      <h1 class="page-title">{{ currentTitle }}</h1>
      <WindowCaption window="settings" class="window-caption" />
    </div>
    <aside class="sidebar glass-shell rail-surface anim-shell-left">
      <label class="search-box">
        <Search :size="14" aria-hidden="true" />
        <input
          ref="search"
          v-model="query"
          type="search"
          placeholder="搜索设置"
          aria-label="搜索设置"
          @keydown.enter="openFirst"
        />
      </label>
      <div class="nav-scroll">
        <nav
          ref="navRef"
          aria-label="设置"
          @scroll.passive="navScrolled = (navRef?.scrollTop ?? 0) > 0"
        >
          <p v-if="!grouped.length" class="no-match">未找到相关设置</p>
          <template v-for="group in grouped" :key="group.title">
            <p class="nav-group">{{ group.title }}</p>
            <button
              v-for="item in group.items"
              :key="item.id"
              type="button"
              class="nav-item"
              :class="{ active: active === item.id }"
              :data-page="item.id"
              :aria-current="active === item.id ? 'page' : undefined"
              @click="select(item.id)"
            >
              <span class="tile" :style="{ '--tile': topics[item.id][0] }">
                <component :is="item.icon" :size="14" :stroke-width="2" aria-hidden="true" />
              </span>
              <span class="label">{{ item.label }}</span>
              <span
                v-if="item.id === 'llm' && needsOnboarding"
                class="notice"
                title="请配置模型以启用 AI 功能"
                aria-label="尚未配置模型"
                >!</span
              >
            </button>
          </template>
        </nav>
        <div class="fade" :class="{ visible: navScrolled }" aria-hidden="true" />
      </div>
    </aside>

    <main
      ref="contentRef"
      class="content"
      @scroll.passive="pageScrolled = (contentRef?.scrollTop ?? 0) > 0"
    >
      <AppToast v-if="!settingsStore.cryptoAvailable" tone="warn" class="banner">
        当前系统未提供安全存储：API Key 只在本次运行的内存中有效。
      </AppToast>

      <!-- 页切换动画（theme.css `page` 预设）：out-in 保证同一时刻只有一页参与布局，不产生双页跳动 -->
      <!--
        这里刻意不用 `name="page" mode="out-in"`：设置页切换必须等旧页 transitionend 才挂新页，
        透明原生窗口一旦漏事件，Aurora Center 等页面会整块不挂载。新页直接挂载，只用一次性
        `.anim-pane` 做入场；页面可用性不依赖旧页动画收尾。
      -->
      <KeepAlive include="ManualMemoryPage"
        ><component :is="pages[active]" :key="active" class="anim-pane"
      /></KeepAlive>
    </main>
    <div class="fade content-fade" :class="{ visible: pageScrolled }" aria-hidden="true" />
  </div>
</template>

<style scoped>
.settings {
  --rail: clamp(186px, 22vw, 224px);
  --inset: clamp(18px, 3vw, 36px);
  --pane: color-mix(in srgb, var(--glass-content) 94%, var(--text-primary));
  display: grid;
  grid-template-columns: var(--rail) minmax(0, 1fr);
  grid-template-rows: 52px minmax(0, 1fr);
  height: 100vh;
  background: var(--pane);
}
.titlebar-drag {
  grid-column: 1/-1;
  display: flex;
  align-items: center;
  z-index: 30;
}
.titlebar-brand,
.sidebar {
  background: var(--glass-bar);
  border-right: 1px solid var(--border-subtle);
}
.titlebar-brand {
  flex: none;
  width: var(--rail);
  height: 100%;
  display: flex;
  align-items: center;
  padding-left: 18px;
  gap: 8px;
  font-size: 15px;
}
.brand-mark {
  width: 21px;
  height: 21px;
}
.page-title {
  flex: 1;
  margin: 0;
  padding-left: max(var(--inset), calc((100vw - var(--rail) - 780px) / 2));
  font-size: 20px;
  letter-spacing: -0.02em;
  font-weight: 650;
}
.window-caption {
  align-self: flex-start;
  display: flex;
}
.sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 10px;
}
.search-box {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 12px;
  border-radius: 9px;
  padding: 0 9px;
  height: 31px;
  flex: none;
  background: var(--fill-2);
  color: var(--text-secondary);
}
.search-box:focus-within {
  box-shadow: 0 0 0 2px var(--accent-ring);
}
.search-box input {
  border: 0;
  outline: none;
  padding: 0;
  min-width: 0;
  flex: 1;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
}
.nav-scroll {
  position: relative;
  flex: 1;
  min-height: 0;
}
nav {
  overflow-y: auto;
  height: 100%;
  padding: 0 10px 16px;
  scrollbar-width: none;
}
.nav-group,
.no-match {
  font-size: 12px;
  font-weight: 550;
  color: var(--text-muted);
  margin: 12px 8px 4px;
}
nav > :first-child {
  margin-top: 2px;
}
.nav-item {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 9px;
  height: 33px;
  padding: 0 8px;
  border-radius: 8px;
  color: var(--text-primary);
  scroll-margin-top: 26px;
}
.nav-item:hover {
  background: var(--fill-2);
}
.nav-item.active {
  background: var(--aurora-blue);
  color: white;
  font-weight: 550;
}
.nav-item:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
.tile {
  display: grid;
  place-items: center;
  width: 21px;
  height: 21px;
  border-radius: 6px;
  color: white;
  background: linear-gradient(color-mix(in srgb, var(--tile) 78%, white), var(--tile) 85%);
  box-shadow:
    inset 0 0 0 1px #00000009,
    0 1px 2px #0001;
}
.nav-item.active .tile {
  background: #ffffff26;
  box-shadow: none;
}
.label {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
  font-size: 13px;
}
.notice {
  margin-left: auto;
  width: 16px;
  border-radius: 50%;
  line-height: 16px;
  background: #dc591d;
  color: white;
  font-size: 11px;
  font-weight: 700;
}
.content,
.content-fade {
  grid-column: 2;
  grid-row: 2;
}
.content {
  overflow-y: auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 6px var(--inset) 36px;
  gap: 12px;
  scroll-padding-top: 34px;
  scrollbar-width: thin;
}
.fade {
  height: 26px;
  background: linear-gradient(to bottom, var(--glass-bar), transparent);
  mask-image: linear-gradient(black, transparent);
  pointer-events: none;
  opacity: 0;
  transition: opacity 140ms ease;
}
.nav-scroll .fade {
  position: absolute;
  inset: 0 0 auto;
}
.content-fade {
  align-self: start;
  height: 36px;
  z-index: 2;
  background: linear-gradient(to bottom, var(--pane), transparent);
  mask-image: linear-gradient(black 4%, #000a 42%, transparent);
}
.fade.visible {
  opacity: 1;
}
</style>
