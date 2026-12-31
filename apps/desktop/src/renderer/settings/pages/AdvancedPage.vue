<script setup lang="ts">
import PreferenceHelp from '../components/PreferenceHelp.vue'
/**
 * 高级设置页（docs/08 §6，BetaV2 六页 IA）：网络（代理）、日志、安全（权限档位）、
 * 危险操作（打开目录 / 导出脱敏配置 / 重置）。
 *
 * 勿扰时段（`advanced.quietHours`）已迁往「通用」页（与提示条静默时段同区，spec §9），
 * 本页不再提供入口；字段本身仍在 Schema 里，其它写入路径不受影响。
 *
 * 「重置全部设置」必须二次确认：第一次点击只是把按钮就地变成「确认重置？」，
 * 再点一次才真的执行（原先走原生 `window.confirm`，在无边框窗口里观感割裂且不可测）。
 *
 * 安全区组的「敏感工具确认」复选框已在 v13 换成**三档权限**（只读 / 变更前确认 / 完全权限）：
 * - 锚点从 `advanced.confirmSensitiveTools` 改为 `agent.permissionMode` ——
 *   **旧锚点已随两档口径一起废弃**（档位字段才是这一行的语义；把旧锚点挂到说明文本上会让
 *   探针以为旧开关还在，属于误导），改探针请一起改；
 * - 写盘走**镜像规则**：`agent.permissionMode` 与老开关 `advanced.confirmSensitiveTools`
 *   同时写（`auto` ⇒ 老开关 `false`，其余 ⇒ `true`）。只写一个会出现「界面选变更前确认、
 *   实际生效 auto」这类错位（老开关优先级见 packages/shared/src/config/permission.ts）；
 * - 控件用原生下拉（与同页「日志级别」同一套 SettingField 样式），选完即存 ——
 *   对话窗 composer 的「完全权限」另有二次确认摩擦，设置页沿用原复选框的单击即存口径。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { PermissionMode } from '@aurora/shared'
import { resolvePermissionMode } from '@aurora/shared/browser'
import PreferenceButton from '../components/PreferenceButton.vue'
import AppToast from '../../shared/components/AppToast.vue'
import PreferenceRow from '../components/PreferenceRow.vue'
import TaskDiagnostics from '../components/TaskDiagnostics.vue'
import { useSettingsStore } from '../../shared/stores.js'

const settingsStore = useSettingsStore()
const error = ref<string | null>(null)
const message = ref<string | null>(null)
const exported = ref('')
/** 重置的二次确认态：true 时按钮文案变为「确认重置？」 */
const confirmingReset = ref(false)

const advanced = computed(() => settingsStore.settings?.advanced ?? null)

type IsolationState = 'ready-idle' | 'ready-active' | 'unavailable-active' | 'unavailable-idle'
const isolationState = ref<IsolationState>('unavailable-idle')
const isolationText = ref('当前为原权限档（不是沙箱）；命令隔离驱动未就绪。')

async function refreshIsolationStatus(): Promise<void> {
  const result = await window.aurora.app.getInfo()
  const info = result.ok ? result.value.commandIsolation : undefined
  const driverReady = info?.available === true
  const restricted = info?.restricted === true
  if (restricted && driverReady) {
    isolationState.value = 'ready-active'
    isolationText.value = '隔离命令在私有副本执行；宿主写盘与外部工具仍禁用。'
  } else if (restricted) {
    isolationState.value = 'unavailable-active'
    isolationText.value = '命令隔离驱动不可用，受限命令保持拒绝，不回落本机。'
  } else if (driverReady) {
    isolationState.value = 'ready-idle'
    isolationText.value = '命令隔离驱动可用；当前仍为现有权限档，未自动启用隔离。'
  } else {
    isolationState.value = 'unavailable-idle'
    isolationText.value = '当前为原权限档（不是沙箱）；命令隔离驱动未就绪。'
  }
}

let isolationTimer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void refreshIsolationStatus()
  isolationTimer = setInterval(() => void refreshIsolationStatus(), 2000)
})
onUnmounted(() => {
  if (isolationTimer !== undefined) clearInterval(isolationTimer)
})

/** 三档下拉的选项（顺序固定：由严到宽；出厂默认是「完全权限」，排在最后） */
const PERMISSION_MODES: ReadonlyArray<{ value: PermissionMode; label: string }> = [
  { value: 'readonly', label: '只读' },
  { value: 'confirm', label: '变更前确认' },
  { value: 'auto', label: '完全权限' },
]

/**
 * 当前**生效**档位：走 `resolvePermissionMode`，老配置里只有 `confirmSensitiveTools: false`
 * 的情况会被承接成 `auto`（否则下拉会显示成「变更前确认」，与主进程实际行为不符）。
 * 配置未水合时按更保守的 `confirm` 显示。
 */
const permissionMode = computed<PermissionMode>(() => {
  const settings = settingsStore.settings
  if (settings === null) return 'confirm'
  return resolvePermissionMode(settings)
})

async function save(patch: Partial<NonNullable<typeof advanced.value>>): Promise<void> {
  const current = advanced.value
  if (!current) return
  const ok = await settingsStore.update({ advanced: { ...current, ...patch } })
  if (!ok) error.value = settingsStore.error
  else {
    message.value = '已保存'
    error.value = null
  }
}

/**
 * 保存权限档位：**镜像规则** —— 两个字段同时写。
 * `settings:update` 只有顶层浅合并语义，因此 `agent` / `advanced` 两组都整组展开，
 * 别把 `agent.tools` / `advanced.readonlyPrefixes` 这类兄弟键写丢。
 */
async function savePermissionMode(mode: PermissionMode): Promise<void> {
  const settings = settingsStore.settings
  if (settings === null) return
  const ok = await settingsStore.update({
    agent: { ...settings.agent, permissionMode: mode },
    advanced: { ...settings.advanced, confirmSensitiveTools: mode !== 'auto' },
  })
  if (!ok) error.value = settingsStore.error
  else {
    message.value = '已保存'
    error.value = null
  }
}

async function openLogs(): Promise<void> {
  // 走专用通道（与托盘「打开日志目录」同一实现）
  const result = await window.aurora.app.openLogs()
  if (result.ok) message.value = `日志目录：${result.value}`
  else error.value = result.message
}

async function openConfig(): Promise<void> {
  const result = await window.aurora.app.openPath({ kind: 'config' })
  if (result.ok) message.value = `配置目录：${result.value}`
  else error.value = result.message
}

async function exportRedacted(): Promise<void> {
  const result = await window.aurora.settings.exportRedacted()
  if (result.ok) {
    exported.value = JSON.stringify(result.value, null, 2)
    message.value = '已生成脱敏配置（凭据以 *** 代替）'
  } else {
    error.value = result.message
  }
}

/** 第一次点击只进入确认态，第二次点击才真正重置 */
function onResetClick(): void {
  if (!confirmingReset.value) {
    confirmingReset.value = true
    message.value = null
    error.value = null
    return
  }
  void resetAll()
}

async function resetAll(): Promise<void> {
  confirmingReset.value = false
  const ok = await settingsStore.reset()
  if (ok) message.value = '配置已重置为默认值'
  else error.value = settingsStore.error
}
</script>

<template>
  <section class="page">
    <AppToast v-if="error" tone="error">{{ error }}</AppToast>
    <AppToast v-if="message" tone="ok">{{ message }}</AppToast>

    <section class="section-card">
      <h2 class="section-title">网络</h2>

      <PreferenceRow data-field="advanced.proxy" label="网络代理" hint="用于模型与 MCP，留空直连">
        <input
          class="input"
          type="text"
          spellcheck="false"
          :value="advanced?.proxy ?? ''"
          @change="save({ proxy: ($event.target as HTMLInputElement).value })"
        />
      </PreferenceRow>
    </section>

    <section class="section-card">
      <h2 class="section-title">
        日志<PreferenceHelp label="日志" text="日志自动脱敏，保留 7 天。" />
      </h2>

      <PreferenceRow data-field="advanced.logLevel" label="日志级别">
        <select
          :value="advanced?.logLevel ?? 'info'"
          @change="save({ logLevel: ($event.target as HTMLSelectElement).value as never })"
        >
          <option value="debug">debug</option>
          <option value="info">info</option>
          <option value="warn">warn</option>
          <option value="error">error</option>
        </select>
      </PreferenceRow>

      <div class="row">
        <PreferenceButton size="sm" @click="openLogs">打开日志目录</PreferenceButton>
      </div>
      <PreferenceRow
        data-field="advanced.trace.enabled"
        label="任务诊断"
        hint="仅在本机记录运行数据，保留七个日文件"
      >
        <input
          type="checkbox"
          :checked="advanced?.trace.enabled"
          @change="save({ trace: { enabled: ($event.target as HTMLInputElement).checked } })"
        />
      </PreferenceRow>
      <TaskDiagnostics />
    </section>

    <section class="section-card">
      <h2 class="section-title">安全</h2>
      <p class="section-desc" data-field="command.isolation" :data-isolation-state="isolationState">
        {{ isolationText }}
      </p>

      <!--
        三档权限（v13）：data-field 用档位字段名 `agent.permissionMode`。
        两档时代的 `advanced.confirmSensitiveTools` 锚点已随口径一起废弃（见文件头注释）。
      -->
      <PreferenceRow
        data-field="agent.permissionMode"
        label="权限档位"
        hint="仅你可更改；完全权限可直接操作本机"
      >
        <select
          :value="permissionMode"
          @change="savePermissionMode(($event.target as HTMLSelectElement).value as PermissionMode)"
        >
          <option v-for="item in PERMISSION_MODES" :key="item.value" :value="item.value">
            {{ item.label }}
          </option>
        </select>
      </PreferenceRow>
    </section>

    <section class="section-card">
      <h2 class="section-title">危险操作</h2>
      <p class="section-desc">重置会恢复默认值并清除已保存凭据，不可撤销；导出均做脱敏处理。</p>

      <div class="row wrap">
        <PreferenceButton size="sm" @click="openConfig">打开配置目录</PreferenceButton>
        <PreferenceButton size="sm" variant="ghost" @click="exportRedacted"
          >导出脱敏配置</PreferenceButton
        >
      </div>

      <pre v-if="exported" class="export mono">{{ exported }}</pre>

      <div class="row wrap">
        <PreferenceButton variant="danger" @click="onResetClick">
          {{ confirmingReset ? '确认重置？' : '重置为默认配置' }}
        </PreferenceButton>
        <PreferenceButton
          v-if="confirmingReset"
          size="sm"
          variant="ghost"
          @click="confirmingReset = false"
        >
          取消
        </PreferenceButton>
        <span v-if="confirmingReset" class="tiny muted">再点一次「确认重置？」才会执行</span>
      </div>
    </section>

    <p class="tiny muted">
      API Key 与 MCP 环境变量经系统安全存储加密后仅存本机；日志与导出配置一律脱敏。
    </p>
  </section>
</template>

<style scoped>
/* 区组圆角 / 投影统一由 settings.css 提供；这里只保留「最后一张卡是危险操作」的描边。 */
.page > .section-card:last-of-type {
  border-color: var(--danger-border);
}

.page > .section-card :is(input[type='number'], .mono) {
  font-variant-numeric: var(--num-tabular);
}

.wrap {
  flex-wrap: wrap;
}

.export {
  max-height: 260px;
  overflow: auto;
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--fill-1);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
}
</style>
