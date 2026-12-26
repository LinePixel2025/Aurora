<script setup lang="ts">
import AppearancePicker from '../components/AppearancePicker.vue'
import PreferenceSwitch from '../components/PreferenceSwitch.vue'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { HotkeyStatus, TaskSidebarPreferences } from '@aurora/shared'
import PreferenceButton from '../components/PreferenceButton.vue'
import AppToast from '../../shared/components/AppToast.vue'
import PreferenceRow from '../components/PreferenceRow.vue'
import QuietRange from '../components/QuietRange.vue'
import { usePerceptionStore, useSettingsStore, useWindowStore } from '../../shared/stores.js'

const settingsStore = useSettingsStore()
const windowStore = useWindowStore()
const perception = usePerceptionStore()

onUnmounted(() => {
  detachHotkey?.()
  detachHotkey = null
})

const general = computed(() => settingsStore.settings?.general ?? null)
const appearance = computed(() => settingsStore.settings?.appearance)
const error = ref<string | null>(null)
const revision = ref(0)
type General = NonNullable<typeof general.value>
type Patch = Parameters<typeof settingsStore.update>[0]
type TaskKindKey = Exclude<keyof TaskSidebarPreferences, 'archived'>

const TASK_KIND_OPTIONS: readonly { key: TaskKindKey; label: string }[] = [
  { key: 'terminal', label: '终端命令' },
  { key: 'subagent', label: '子代理' },
  { key: 'browser', label: '浏览器与网页' },
  { key: 'mcp', label: 'MCP / 插件' },
  { key: 'computer', label: '电脑操作' },
  { key: 'office', label: 'Office 文档' },
  { key: 'file', label: '文件读写与搜索' },
  { key: 'other', label: '其他工具' },
]

let pending = Promise.resolve()
function commit(build: () => Patch) {
  pending = pending.then(async () => {
    error.value = null
    try {
      if (await settingsStore.update(build())) return
      error.value = settingsStore.error ?? '保存失败，请重试'
    } catch {
      error.value = '保存失败，请重试'
    }
    revision.value++
  })
}

function saveEdge(patch: Partial<General['edgeBar']>) {
  commit(() => ({ general: { edgeBar: { ...general.value!.edgeBar, ...patch } } }))
}

function saveQuiet(quietHours: { start: string; end: string } | null) {
  commit(() => ({ advanced: { ...settingsStore.settings!.advanced, quietHours } }))
}

function saveTaskSidebar(patch: Partial<TaskSidebarPreferences>) {
  commit(() => ({
    general: {
      chat: {
        ...general.value!.chat,
        taskSidebar: { ...general.value!.chat.taskSidebar, ...patch },
      },
    },
  }))
}

function toggleTaskKind(key: TaskKindKey, checked: boolean) {
  saveTaskSidebar({ [key]: checked })
}

function saveHotkey(event: Event) {
  const input = event.target as HTMLInputElement
  input.value = input.value.trim() || 'Alt+Space'
  const hotkey = input.value
  if (hotkey !== general.value?.hotkey) commit(() => ({ general: { hotkey } }))
}

function saveOpacity(event: Event) {
  const input = event.target as HTMLInputElement
  const opacity = input.valueAsNumber
  if (!input.validity.valid || !Number.isFinite(opacity)) {
    input.value = String(general.value?.edgeBar.opacity ?? 0.9)
    error.value = '透明度应为 0.2 至 1，步长为 0.05'
    return
  }
  saveEdge({ opacity })
}

/** 全局快捷键的**真实注册状态**（由主进程回传，非配置里的期望值） */
const hotkeyStatus = ref<HotkeyStatus | null>(null)
let detachHotkey: (() => void) | null = null

onMounted(async () => {
  // 快捷键状态：先取一次当前值，再订阅变化（改绑 / 冲突时会推送）
  const status = await window.aurora.hotkey.status()
  if (status.ok) hotkeyStatus.value = status.value
  detachHotkey = window.aurora.hotkey.onChanged((next) => {
    hotkeyStatus.value = next
  })
})

async function toggleEdgeBar(): Promise<void> {
  await windowStore.toggle('edge-bar')
}
</script>

<template>
  <section v-if="general" :key="revision" class="page general-page">
    <AppToast v-if="error" tone="error" class="save-error">{{ error }}</AppToast>

    <section class="section-card">
      <h2 class="section-title">个性化</h2>

      <AppearancePicker
        :theme="appearance?.theme"
        :accent="appearance?.accent"
        @theme="(theme) => commit(() => ({ appearance: { theme } }))"
        @accent="(accent) => commit(() => ({ appearance: { accent } }))"
      />
      <PreferenceRow data-field="appearance.glass" label="窗口毛玻璃">
        <PreferenceSwitch
          :checked="appearance?.glass"
          @change="commit(() => ({ appearance: { glass: !appearance?.glass } }))"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="appearance.liquidGlass"
        label="液态玻璃（实验性）"
        hint="为输入框和浮层添加折射，为按钮、列表与卡片添加玻璃高光。"
      >
        <PreferenceSwitch
          :checked="appearance?.liquidGlass"
          @change="commit(() => ({ appearance: { liquidGlass: !appearance?.liquidGlass } }))"
        />
      </PreferenceRow>

      <PreferenceRow data-field="appearance.awarenessGlow" label="分析文件时显示流光">
        <PreferenceSwitch
          :checked="appearance?.awarenessGlow"
          @change="commit(() => ({ appearance: { awarenessGlow: !appearance?.awarenessGlow } }))"
        />
      </PreferenceRow>
    </section>

    <section class="section-card">
      <h2 class="section-title">任务标签页</h2>
      <p class="section-desc">选择右栏「任务」标签页中显示的工具任务。</p>

      <div class="task-kind-grid" role="group" aria-label="显示的任务类型">
        <label
          v-for="option in TASK_KIND_OPTIONS"
          :key="option.key"
          class="task-kind-option"
          :class="{ checked: general?.chat.taskSidebar[option.key] !== false }"
        >
          <input
            type="checkbox"
            :data-field="`general.chat.taskSidebar.${option.key}`"
            :checked="general?.chat.taskSidebar[option.key] !== false"
            @change="toggleTaskKind(option.key, ($event.target as HTMLInputElement).checked)"
          />
          <span>{{ option.label }}</span>
        </label>
      </div>

      <PreferenceRow
        data-field="general.chat.taskSidebar.archived"
        label="显示已归档任务"
        inline-hint
        hint="关闭后任务完成即从标签页隐藏"
      >
        <PreferenceSwitch
          :checked="general?.chat.taskSidebar.archived !== false"
          @change="saveTaskSidebar({ archived: general?.chat.taskSidebar.archived === false })"
        />
      </PreferenceRow>
    </section>

    <section class="section-card">
      <h2 class="section-title">启动</h2>

      <PreferenceRow data-field="general.launchAtLogin" label="登录时启动 Aurora">
        <PreferenceSwitch
          :checked="general?.launchAtLogin"
          @change="commit(() => ({ general: { launchAtLogin: !general?.launchAtLogin } }))"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="general.requireAdmin"
        label="以管理员身份运行"
        inline-hint
        hint="重启后生效，启动时可能需要授权"
      >
        <PreferenceSwitch
          :checked="general?.requireAdmin"
          @change="commit(() => ({ general: { requireAdmin: !general?.requireAdmin } }))"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="general.terminal.shell"
        label="手动终端 Shell"
        inline-hint
        hint="仅影响之后新建的终端标签"
      >
        <select
          class="input"
          :value="general.terminal.shell"
          @change="
            commit(() => ({
              general: {
                terminal: {
                  shell: ($event.target as HTMLSelectElement).value as General['terminal']['shell'],
                },
              },
            }))
          "
        >
          <option value="powershell">PowerShell（默认）</option>
          <option value="cmd">命令提示符（CMD）</option>
        </select>
      </PreferenceRow>

      <PreferenceRow data-field="general.hotkey" label="显示或隐藏主窗口">
        <div class="column grow">
          <input
            :value="general.hotkey"
            type="text"
            spellcheck="false"
            placeholder="Alt+Space"
            @change="saveHotkey"
            @keydown.enter="($event.target as HTMLInputElement).blur()"
          />
          <AppToast v-if="hotkeyStatus !== null && !hotkeyStatus.registered" tone="warn">
            {{ hotkeyStatus.message ?? '快捷键注册失败，请换一个组合' }}
          </AppToast>
        </div>
      </PreferenceRow>
    </section>

    <section class="section-card">
      <h2 class="section-title">提示条</h2>

      <PreferenceRow data-field="general.edgeBar.enabled" label="启用提示条">
        <PreferenceSwitch
          :checked="general?.edgeBar.enabled"
          @change="saveEdge({ enabled: !general.edgeBar.enabled })"
        />
        <PreferenceButton size="sm" variant="ghost" @click="toggleEdgeBar"
          >立即显隐</PreferenceButton
        >
      </PreferenceRow>

      <template v-if="general.edgeBar.enabled">
        <PreferenceRow data-field="general.edgeBar.display" label="所在显示器">
          <select
            :value="general.edgeBar.display"
            @change="
              saveEdge({
                display: ($event.target as HTMLSelectElement)
                  .value as General['edgeBar']['display'],
              })
            "
          >
            <option value="primary">主显示器</option>
            <option value="cursor">跟随鼠标</option>
          </select>
        </PreferenceRow>

        <PreferenceRow data-field="general.edgeBar.position" label="屏幕位置">
          <select
            :value="general.edgeBar.position"
            @change="
              saveEdge({
                position: ($event.target as HTMLSelectElement)
                  .value as General['edgeBar']['position'],
              })
            "
          >
            <option value="right">屏幕右缘</option>
            <option value="left">屏幕左缘</option>
          </select>
        </PreferenceRow>

        <PreferenceRow
          data-field="general.edgeBar.opacity"
          label="不透明度"
          hint="0.2 至 1，数值越大越清晰"
        >
          <input
            :value="general.edgeBar.opacity"
            type="number"
            min="0.2"
            max="1"
            step="0.05"
            @change="saveOpacity"
          />
        </PreferenceRow>

        <QuietRange
          field="general.edgeBar.quietHours"
          label="隐藏时段"
          hint="仅隐藏提示条，清除任一时间即可停用"
          :value="general?.edgeBar.quietHours"
          @change="(quietHours) => saveEdge({ quietHours })"
        />
      </template>
    </section>

    <section class="section-card">
      <h2 class="section-title">减少打扰</h2>

      <PreferenceRow
        data-field="general.gameMode.enabled"
        label="自动游戏模式"
        hint="游戏或独占全屏期间隐藏提示条并暂停文件自感知"
      >
        <PreferenceSwitch
          :checked="general?.gameMode.enabled"
          @change="
            commit(() => ({ general: { gameMode: { enabled: !general?.gameMode.enabled } } }))
          "
        />
      </PreferenceRow>
      <QuietRange
        field="advanced.quietHours"
        label="勿扰时段"
        hint="暂停课前提醒和敏感工具确认，清除任一时间即可停用"
        :value="settingsStore.settings?.advanced.quietHours"
        @change="saveQuiet"
      />
    </section>

    <details class="section-card status-details">
      <summary class="section-title">系统感知</summary>

      <PreferenceRow as="div" label="当前感知快照">
        <div class="column grow">
          <AppToast v-if="perception.summary">
            {{ perception.summary.localTime }} {{ perception.summary.weekday }}
            <template v-if="perception.summary.battery">
              · 电量 {{ perception.summary.battery.percent }}%
            </template>
            <template v-if="perception.summary.network">
              · 网络 {{ perception.summary.network.online ? '在线' : '离线' }}
            </template>
          </AppToast>
          <div class="row">
            <PreferenceButton size="sm" @click="perception.refresh">刷新</PreferenceButton>
          </div>
        </div>
      </PreferenceRow>
    </details>
  </section>
</template>

<style scoped>
/* 页面骨架与区组样式由设置窗统一提供（settings.css），页面不再各写一套圆角 / 投影。 */

.task-kind-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 6px;
  margin: 2px 0 10px;
}

.task-kind-option {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 7px 10px;
  border: 1px solid var(--pref-line);
  border-radius: var(--radius-sm);
  background: var(--fill-1);
  color: var(--text-secondary);
  cursor: pointer;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast);
}

.task-kind-option:hover {
  border-color: var(--border-strong);
  color: var(--text-primary);
}

.task-kind-option.checked {
  border-color: color-mix(in srgb, var(--aurora-blue) 32%, var(--pref-line));
  background: color-mix(in srgb, var(--aurora-blue) 8%, var(--fill-1));
  color: var(--text-primary);
}

.task-kind-option input {
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: var(--aurora-blue);
  cursor: pointer;
}

.save-error {
  position: sticky;
  top: 32px;
  z-index: 3;
}
.status-details {
  display: block;
}
summary {
  cursor: pointer;
}
</style>
