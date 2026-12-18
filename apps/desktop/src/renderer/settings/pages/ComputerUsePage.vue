<script setup lang="ts">
import PreferenceHelp from '../components/PreferenceHelp.vue'
import PreferenceSwitch from '../components/PreferenceSwitch.vue'
/**
 * Computer Use 设置页（v39，docs/06 §28、docs/08 §1）。
 *
 * 整组在 `SETTINGS_READONLY_PREFIXES`：只能由用户在这里开启 / 放宽，AI 的 `set_setting`
 * 改不动。真正的会话授权在对话窗输入框（每会话一次性），本页只管默认配置。
 */
import { computed, ref } from 'vue'
import { MousePointer2 } from '@aurora/shared/browser'
import type { ComputerUseSettings } from '@aurora/shared/browser'
import {
  DEFAULT_TOOLCHAIN_CONFIG,
  resolveModelParams,
  resolvePermissionMode,
} from '@aurora/shared/browser'
import AppToast from '../../shared/components/AppToast.vue'
import PreferenceRow from '../components/PreferenceRow.vue'
import { useSettingsStore } from '../../shared/stores.js'

type ToastTone = 'info' | 'warn' | 'error' | 'ok'

const settingsStore = useSettingsStore()
const toast = ref<{ tone: ToastTone; text: string } | null>(null)

const config = computed<ComputerUseSettings>(
  () => settingsStore.settings?.computerUse ?? DEFAULT_TOOLCHAIN_CONFIG.computerUse,
)

const vision = computed(() => {
  const settings = settingsStore.settings
  if (settings === null) return false
  const provider = settings.llm.providers[settings.llm.active]
  return provider === undefined ? false : resolveModelParams(provider).vision === true
})

const permissionMode = computed(() =>
  settingsStore.settings === null ? 'confirm' : resolvePermissionMode(settingsStore.settings),
)

const readiness = computed(() => {
  if (!config.value.enabled) return '未启用'
  if (!vision.value) return '当前模型不支持图片输入'
  if (permissionMode.value === 'readonly') return '只读档下不可用'
  return '可用（在对话输入框输入 /computer 授权后使用）'
})

async function save(patch: Partial<ComputerUseSettings>): Promise<boolean> {
  const current = settingsStore.settings?.computerUse
  if (!current) return false
  const ok = await settingsStore.update({ computerUse: { ...current, ...patch } })
  toast.value = ok
    ? { tone: 'ok', text: '已保存' }
    : { tone: 'error', text: settingsStore.error ?? '保存失败' }
  return ok
}

function numberValue(event: Event, min: number, max: number, fallback: number): number {
  const value = Number((event.target as HTMLInputElement).value)
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function appList(event: Event): string[] {
  return (event.target as HTMLTextAreaElement).value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(0, 100)
}

function onAppsChange(field: 'allowedApps' | 'deniedApps', event: Event): void {
  void save({ [field]: appList(event) } as Partial<ComputerUseSettings>)
}
</script>

<template>
  <section class="page page-computer-use">
    <AppToast v-if="toast" :tone="toast.tone">{{ toast.text }}</AppToast>

    <section class="group section-card">
      <div class="group-head static">
        <MousePointer2 :size="15" :stroke-width="1.6" aria-hidden="true" />
        <span class="section-title"
          >总开关与前提<PreferenceHelp
            label="总开关与前提"
            text="仅支持 Windows，需使用多模态模型。"
        /></span>
        <span class="group-summary tiny muted grow">{{ readiness }}</span>
      </div>
      <div class="group-body">
        <p class="section-desc">授权后，Agent 可截屏并操作鼠标、键盘和窗口。</p>

        <PreferenceRow
          data-field="computer-use.enabled"
          label="启用 Computer Use"
          inline-hint
          hint="开启后需在每个会话输入 /computer 授权"
        >
          <PreferenceSwitch
            :checked="config.enabled"
            @change="save({ enabled: ($event.target as HTMLInputElement).checked })"
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="computer-use.backend"
          label="驱动后端"
          inline-hint
          hint="切换将结束当前操作会话"
        >
          <select
            class="input"
            :value="config.backend"
            @change="
              save({
                backend: ($event.target as HTMLSelectElement)
                  .value as ComputerUseSettings['backend'],
              })
            "
          >
            <option value="powershell">PowerShell（默认）</option>
            <option value="cua">Cua Driver SDK（实验）</option>
          </select>
        </PreferenceRow>

        <p v-if="!vision" class="hint warn">
          当前模型未开启图片输入。请到「AI
          模型」页为当前模型勾选「支持图片输入」，否则工具不会注册。
        </p>
        <p v-if="permissionMode === 'readonly'" class="hint warn">
          当前是只读档，Computer Use 不可用；切到「变更前确认」或「完全权限」后再试。
        </p>
      </div>
    </section>

    <section class="group section-card">
      <div class="group-head static">
        <span class="section-title">视觉与实时提示</span>
      </div>
      <div class="group-body">
        <PreferenceRow
          data-field="computer-use.showVirtualCursor"
          label="虚拟光标"
          hint="保留系统指针，单独显示 Agent 的移动轨迹"
        >
          <PreferenceSwitch
            :checked="config.showVirtualCursor"
            @change="save({ showVirtualCursor: ($event.target as HTMLInputElement).checked })"
          />
        </PreferenceRow>

        <PreferenceRow data-field="computer-use.glow" label="屏幕流光" hint="操作时在屏幕顶部显示">
          <PreferenceSwitch
            :checked="config.glow"
            @change="save({ glow: ($event.target as HTMLInputElement).checked })"
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="computer-use.showHud"
          label="操作过程面板"
          hint="显示当前操作与下一步，隐藏坐标和输入内容"
        >
          <PreferenceSwitch
            :checked="config.showHud"
            @change="save({ showHud: ($event.target as HTMLInputElement).checked })"
          />
        </PreferenceRow>
      </div>
    </section>

    <section class="group section-card">
      <div class="group-head static">
        <span class="section-title">操作节奏</span>
      </div>
      <div class="group-body">
        <PreferenceRow
          data-field="computer-use.moveDurationMs"
          label="鼠标移动时长"
          unit="毫秒"
          hint="0～1000 毫秒，设为 0 时瞬移"
        >
          <input
            class="input input-num"
            type="number"
            min="0"
            max="1000"
            step="10"
            :value="config.moveDurationMs"
            @change="
              save({
                moveDurationMs: numberValue($event, 0, 1000, config.moveDurationMs),
              })
            "
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="computer-use.typingDelayMs"
          label="输入间隔"
          unit="毫秒"
          hint="每个字符间隔 0～200 毫秒"
        >
          <input
            class="input input-num"
            type="number"
            min="0"
            max="200"
            step="1"
            :value="config.typingDelayMs"
            @change="
              save({
                typingDelayMs: numberValue($event, 0, 200, config.typingDelayMs),
              })
            "
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="computer-use.screenshotMaxWidth"
          label="截图最长边"
          unit="像素"
          hint="640～2560 像素，降低分辨率可减少用量"
        >
          <input
            class="input input-num"
            type="number"
            min="640"
            max="2560"
            step="80"
            :value="config.screenshotMaxWidth"
            @change="
              save({
                screenshotMaxWidth: numberValue($event, 640, 2560, config.screenshotMaxWidth),
              })
            "
          />
        </PreferenceRow>
      </div>
    </section>

    <section class="group section-card">
      <div class="group-head static">
        <span class="section-title">安全与限额</span>
      </div>
      <div class="group-body">
        <PreferenceRow
          data-field="computer-use.maxActions"
          label="单会话动作上限"
          unit="步"
          hint="10～2000 步，达到上限自动停止"
        >
          <input
            class="input input-num"
            type="number"
            min="10"
            max="2000"
            step="10"
            :value="config.maxActions"
            @change="save({ maxActions: numberValue($event, 10, 2000, config.maxActions) })"
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="computer-use.idleStopMinutes"
          label="闲置自动结束"
          unit="分钟"
          hint="连续 1～60 分钟无操作时结束"
        >
          <input
            class="input input-num"
            type="number"
            min="1"
            max="60"
            step="1"
            :value="config.idleStopMinutes"
            @change="
              save({
                idleStopMinutes: numberValue($event, 1, 60, config.idleStopMinutes),
              })
            "
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="computer-use.allowedApps"
          label="允许的应用"
          inline-hint
          hint="每行一个程序名，留空允许所有未被禁止的程序"
        >
          <textarea
            class="input app-list"
            rows="4"
            spellcheck="false"
            placeholder="notepad.exe&#10;chrome.exe"
            :value="config.allowedApps.join('\n')"
            @change="onAppsChange('allowedApps', $event)"
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="computer-use.deniedApps"
          label="禁止的应用"
          inline-hint
          hint="一行一个；优先于允许名单，受保护应用始终不可操作"
        >
          <textarea
            class="input app-list"
            rows="4"
            spellcheck="false"
            placeholder="bitwarden.exe&#10;keepass.exe"
            :value="config.deniedApps.join('\n')"
            @change="onAppsChange('deniedApps', $event)"
          />
        </PreferenceRow>

        <p class="section-desc">
          终端、任务管理器、UAC / 锁屏与 Aurora
          自身始终不可操作；用户手动移动鼠标或键盘不会中断任务。
        </p>
      </div>
    </section>

    <section class="group section-card">
      <div class="group-head static">
        <span class="section-title">使用方式</span>
      </div>
      <div class="group-body">
        <p class="section-desc">
          在对话输入框输入 /computer 授权（也可写 /computer
          任务），再描述任务。同一时间只允许一个会话；停止可用对话状态条、托盘或
          <code class="mono">Ctrl+Alt+Shift+Esc</code>。
        </p>
        <p class="section-desc">
          截图会作为模型输入发送，可能包含屏幕上的密码、私信等内容；请在任务开始前关闭敏感窗口。
        </p>
      </div>
    </section>
  </section>
</template>

<style scoped>
.app-list {
  min-height: 88px;
  resize: vertical;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
}

.hint {
  margin: 0;
  font-size: var(--text-sm);
}

.hint.warn {
  color: var(--status-unread);
}
</style>
