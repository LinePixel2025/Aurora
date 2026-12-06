<script setup lang="ts">
/**
 * 功能索引 / 命令面板（Ctrl/⌘+K 或 ? 打开）：把工作台全部页面与能力入口收在一处，
 * 补足「功能都在但入口分散」的可发现性问题。全部动效走 motion-v。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { AnimatePresence, motion } from 'motion-v'
import {
  Blocks,
  FolderOpen,
  Gauge,
  MonitorSmartphone,
  Puzzle,
  Search,
  Sparkles,
} from '@aurora/shared/browser'
import { currentUser } from '../state'
import { navigate, type RouteName } from '../router'
import { preloadRoute } from '../lib/route-loaders'

interface PaletteItem {
  name: RouteName
  label: string
  desc: string
  icon: unknown
  admin?: boolean
}

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ 'update:open': [value: boolean] }>()

const ITEMS: PaletteItem[] = [
  { name: 'console', label: '控制台', desc: '远程会话、工具轨迹、待办与提问卡', icon: Sparkles },
  { name: 'usage', label: '用量', desc: 'Token 总量、每日折线与最近请求', icon: Gauge },
  { name: 'automations', label: '自动化', desc: '触发器、操作组件与运行历史', icon: Blocks },
  { name: 'files', label: '文件', desc: '设备间文件暂存、回传与过期', icon: FolderOpen },
  { name: 'marketplace', label: '插件市场', desc: '浏览、下载与安装插件', icon: Puzzle },
  {
    name: 'admin',
    label: '管理',
    desc: '用户、客户端、官方模型与更新发布',
    icon: MonitorSmartphone,
    admin: true,
  },
  {
    name: 'pluginsAdmin',
    label: '插件管理',
    desc: '上传、发布与版本维护',
    icon: Puzzle,
    admin: true,
  },
]

const query = ref('')
const cursor = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)

const available = computed(() =>
  ITEMS.filter((item) => item.admin !== true || currentUser.value?.role === 'admin'),
)

const filtered = computed(() => {
  const needle = query.value.trim().toLowerCase()
  if (needle === '') return available.value
  return available.value.filter(
    (item) => item.label.toLowerCase().includes(needle) || item.desc.toLowerCase().includes(needle),
  )
})

watch(
  () => props.open,
  (open) => {
    if (!open) return
    query.value = ''
    cursor.value = 0
    void nextTick(() => inputRef.value?.focus())
  },
)

watch(filtered, (items) => {
  if (cursor.value >= items.length) cursor.value = 0
})

function close(): void {
  emit('update:open', false)
}

function go(name: RouteName): void {
  preloadRoute(name)
  close()
  navigate(name)
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    cursor.value = filtered.value.length === 0 ? 0 : (cursor.value + 1) % filtered.value.length
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    cursor.value =
      filtered.value.length === 0
        ? 0
        : (cursor.value - 1 + filtered.value.length) % filtered.value.length
    return
  }
  if (event.key === 'Enter') {
    const item = filtered.value[cursor.value]
    if (item !== undefined) {
      event.preventDefault()
      go(item.name)
    }
  }
}
</script>

<template>
  <AnimatePresence>
    <motion.div
      v-if="open"
      class="palette-scrim"
      data-panel="command-palette"
      :initial="{ opacity: 0 }"
      :animate="{ opacity: 1 }"
      :exit="{ opacity: 0 }"
      :transition="{ duration: 0.18 }"
      @click.self="close"
    >
      <motion.section
        class="palette"
        role="dialog"
        aria-modal="true"
        aria-label="功能索引"
        :initial="{ opacity: 0, y: 18, scale: 0.98 }"
        :animate="{ opacity: 1, y: 0, scale: 1 }"
        :exit="{ opacity: 0, y: 10, scale: 0.99 }"
        :transition="{ type: 'spring', stiffness: 380, damping: 32 }"
      >
        <header class="palette-head">
          <span class="ed-eyebrow">Aurora / Index</span>
          <span class="palette-hint">Esc 关闭</span>
        </header>

        <label class="palette-search">
          <Search :size="16" :stroke-width="1.8" aria-hidden="true" />
          <input
            ref="inputRef"
            v-model="query"
            type="text"
            spellcheck="false"
            placeholder="搜索页面或功能…"
            aria-label="搜索页面或功能"
            data-field="palette.query"
            @keydown="onKeydown"
          />
          <kbd>↵</kbd>
        </label>

        <ul class="palette-list">
          <li v-for="(item, index) in filtered" :key="item.name">
            <button
              type="button"
              class="palette-item"
              :class="{ active: index === cursor }"
              :data-action="`palette.${item.name}`"
              @mouseenter="cursor = index"
              @click="go(item.name)"
            >
              <component :is="item.icon" :size="17" :stroke-width="1.7" aria-hidden="true" />
              <span class="palette-copy">
                <strong>{{ item.label }}</strong>
                <small>{{ item.desc }}</small>
              </span>
              <span class="ed-folio palette-num">{{ String(index + 1).padStart(2, '0') }}</span>
            </button>
          </li>
          <li v-if="filtered.length === 0" class="palette-empty">没有匹配的页面或功能。</li>
        </ul>

        <footer class="palette-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>↵</kbd> 打开</span>
          <span><kbd>Esc</kbd> 关闭</span>
          <span class="palette-shortcut"><kbd>Ctrl</kbd> + <kbd>K</kbd> 随时唤出</span>
        </footer>
      </motion.section>
    </motion.div>
  </AnimatePresence>
</template>

<style scoped>
.palette-scrim {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: grid;
  place-items: start center;
  padding: clamp(48px, 12vh, 140px) 16px 32px;
  background: var(--overlay-scrim);
  backdrop-filter: blur(6px);
}

.palette {
  width: min(620px, 100%);
  border: 1px solid var(--ed-rule-strong);
  border-radius: 4px;
  background: var(--bg-raised);
  box-shadow: var(--shadow-3);
  overflow: hidden;
}

.palette-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: 14px 18px 10px;
  border-bottom: 1px solid var(--ed-rule);
}

.palette-hint {
  color: var(--text-muted);
  font-size: 11px;
}

.palette-search {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--ed-rule);
  color: var(--text-muted);
}

.palette-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font-size: 15px;
  outline: none;
}

.palette-search input::placeholder {
  color: var(--text-muted);
}

.palette-list {
  max-height: 46vh;
  margin: 0;
  padding: 6px;
  list-style: none;
  overflow: auto;
}

.palette-item {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
}

.palette-item.active {
  background: var(--ed-accent-soft);
  color: var(--text-primary);
}

.palette-copy {
  display: grid;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

.palette-copy strong {
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.palette-copy small {
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.5;
}

.palette-num {
  color: var(--text-muted);
  font-size: 12px;
}

.palette-empty {
  padding: 28px 12px;
  color: var(--text-muted);
  font-size: 12.5px;
  text-align: center;
}

.palette-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  padding: 10px 18px;
  border-top: 1px solid var(--ed-rule);
  color: var(--text-muted);
  font-size: 11px;
}

.palette-shortcut {
  margin-left: auto;
}

kbd {
  display: inline-block;
  padding: 1px 5px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  font-family: var(--font-mono);
  font-size: 10px;
}
</style>
