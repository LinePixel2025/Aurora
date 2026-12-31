<script setup lang="ts">
import PreferenceHelp from '../components/PreferenceHelp.vue'
import PreferenceSwitch from '../components/PreferenceSwitch.vue'
/**
 * 提醒设置页（v37，v38 / v40 / v42 扩展；2026-10-25 聚合定时提醒与勿扰时段；docs/07 §4、docs/08 §6/§6.1）。
 *
 * Aurora 所有提醒相关配置的集中入口，全部即时生效：
 * 1. **提醒走哪条通道**（`notifications.channel`）—— 系统通知 / 流光提醒 / 两者 / 不打扰；
 * 2. **流光提醒长什么样、多大声、留多久**（`sound` / `customSoundPath`（v42 自定义音效）/
 *    `volume` / `speak` / `size` / `durationMs`）；
 * 3. **智慧提醒**（v40）：免打扰期（手动时段 / ClassRoom 上课期间）不弹提醒，期结束后
 *    汇总成一条投递（`smartEnabled` / `smartWindow` / `smartDuringClass` / `smartSummarize`）；
 *    v44 加「结束后延迟投递」（`smartDelayMinutes`，0 = 立即）；
 * 3.1 **任务完成提醒**（v41）：Agent 正常收敛后提醒「任务完成」，点击跳回会话；
 *    可关掉，也可选「仅主界面不在前台时提醒」（`taskDoneEnabled` / `taskDoneBackgroundOnly`）；
 * 4. **定时提醒**：自动化总开关（`automations.enabled`）+ 课前提醒三件套
 *    （`modes.classroom.preClass*`，与「模式」页 / 主界面自动化页同一字段；
 *    门控按 docs/08 §6.1 —— 非 ClassRoom 模式或课表无节次时控件不进 DOM，换 `data-empty` 说明）；
 * 5. **勿扰时段**（`advanced.quietHours`，与「通用」页同一字段与保存语义）。
 *
 * 语义边界（也写进页面文案）：`sound` / `speak` 是**总闸** —— 关掉之后连请求级
 * `sound: true` / `speak: true` 也不会越过；开着时请求级仍可让某一条静音 / 不读。
 * `channel` 只管 Aurora 自己发起的提醒；`notify_banner` 与插件 `ctx.banner` 是显式请求流光，
 * 但同样受这两个总闸约束（用户关了提示音就是不想被吵）。
 * 智慧提醒与勿扰时段是两件事：勿扰时段静默丢弃（不打也不记），智慧提醒先攒后汇总。
 *
 * 写盘注意：`settings:update` 是**顶层浅合并**，`modes` / `advanced` 必须回传完整子树
 * （丢子树 = 静默丢字段，同主界面自动化页 `BUILTIN_SETTING_KEYS` 的口径）。
 */
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import type {
  ActivitySnapshot,
  BannerCardSize,
  NotificationTestResult,
  ReminderChannel,
} from '@aurora/shared'
import PreferenceButton from '../components/PreferenceButton.vue'
import AppToast from '../../shared/components/AppToast.vue'
import PreferenceRow from '../components/PreferenceRow.vue'
import QuietRange from '../components/QuietRange.vue'
import TimeDial from '../../shared/components/TimeDial.vue'
import { useSettingsStore } from '../../shared/stores.js'
import { playBannerChime } from '../../shared/chime.js'
import {
  loadBannerSound,
  playCustomBannerSound,
  stopBannerSound,
} from '../../shared/banner-sound.js'

const settingsStore = useSettingsStore()
const error = ref<string | null>(null)
const message = ref<string | null>(null)
const testing = ref(false)

/** 选项顺序：从「最传统」到「最安静」，默认项在最前（与出厂值一致） */
const CHANNELS: ReadonlyArray<{
  value: ReminderChannel
  label: string
  description: string
}> = [
  {
    value: 'system',
    label: '系统通知',
    description: '在 Windows 通知中心显示，点击可打开相关文件或文件夹。',
  },
  {
    value: 'banner',
    label: '流光提醒',
    description: '在屏幕顶部显示卡片，点击无法打开文件夹。',
  },
  {
    value: 'both',
    label: '两者都发',
    description: '同时显示两种提醒，点击系统通知可打开文件夹。',
  },
  {
    value: 'off',
    label: '不打扰',
    description: '仅记入日志，可能错过分类失败等提醒。',
  },
]

const SIZES: ReadonlyArray<{ value: BannerCardSize; label: string }> = [
  { value: 'compact', label: '紧凑' },
  { value: 'standard', label: '标准' },
  { value: 'large', label: '宽大' },
]

/** 停留时长的三个常用档（滑杆之外省得一点点拖） */
const DURATIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 4000, label: '4 秒' },
  { value: 6000, label: '6 秒' },
  { value: 10000, label: '10 秒' },
]

const QUIET_HINT_DURATIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 30_000, label: '30 秒' },
  { value: 60_000, label: '1 分钟' },
  { value: 120_000, label: '2 分钟' },
  { value: 300_000, label: '5 分钟' },
]

const notifications = computed(() => settingsStore.settings?.notifications ?? null)
const channel = computed<ReminderChannel>(() => notifications.value?.channel ?? 'system')
const sound = computed(() => notifications.value?.sound ?? true)
const speak = computed(() => notifications.value?.speak ?? true)
const volume = computed(() => notifications.value?.volume ?? 60)
const size = computed<BannerCardSize>(() => notifications.value?.size ?? 'standard')
const durationMs = computed(() => notifications.value?.durationMs ?? 6000)
/** 只有流光通道才吃这些细节：选系统通知时整块置灰（文案仍可见，免得用户找不到） */
const bannerActive = computed(() => channel.value === 'banner' || channel.value === 'both')

/** 自定义音效路径（v42）：空串 = 默认提示音（Win11 风格合成音） */
const customSoundPath = computed(() => notifications.value?.customSoundPath ?? '')
/** 展示用文件名（完整路径放 title，悬停可见）；未配置时显示默认音说明 */
const customSoundLabel = computed(() => {
  const path = customSoundPath.value
  if (path === '') return '默认提示音（Windows 11 风格）'
  return path.split(/[\\/]/).pop() ?? path
})

/**
 * 试听提示音：与流光卡片走**同一条播放链**（`banner-sound.ts`：自定义优先、
 * 否则默认合成音，同一个音量）。区别只在失败口径：卡片侧静默回落，
 * 这里如实报错 —— 用户正在排障，不能让他以为"设置生效了"。
 */
async function previewSound(): Promise<void> {
  error.value = null
  const source = await loadBannerSound()
  if (source.kind === 'error') {
    error.value = source.message
    return
  }
  if (source.kind === 'custom') {
    const played = await playCustomBannerSound(source.data, volume.value / 100)
    if (!played) error.value = '自定义音效播放失败：文件可能已损坏或格式不被支持'
    return
  }
  void playBannerChime(volume.value / 100)
}

/** 选择自定义音效文件：主进程弹选择框（渲染层无文件系统能力），选中即保存 */
async function pickCustomSound(): Promise<void> {
  error.value = null
  try {
    const result = await window.aurora.notifications.pickSound()
    if (!result.ok) {
      error.value = result.message
      return
    }
    if (result.value === null) return // 用户取消
    await save({ customSoundPath: result.value })
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}

/** 恢复默认提示音：清空路径（不是删文件），并停掉可能在播的自定义音效 */
async function resetCustomSound(): Promise<void> {
  stopBannerSound()
  await save({ customSoundPath: '' })
}

async function save(patch: Partial<NonNullable<typeof notifications.value>>): Promise<void> {
  const current = notifications.value
  if (current === null) return
  const ok = await settingsStore.update({ notifications: { ...current, ...patch } })
  if (!ok) {
    error.value = settingsStore.error
    return
  }
  error.value = null
  message.value = '已保存，下一条提醒立即按新设置生效'
}

// ───────────────────────── 轻声提醒（与「智慧感知」页同一 agentSuggestions 开关） ─────────────────────────

const quietHintActivity = shallowRef<ActivitySnapshot | null>(null)
const quietHintSaving = ref(false)
const previewingHint = ref(false)
const quietHintEnabled = computed(() => quietHintActivity.value?.enabled ?? false)
const quietHintDurationMs = computed(() => notifications.value?.quietHintDurationMs ?? 120_000)
const quietHintParticles = computed(() => notifications.value?.quietHintParticles ?? true)
const quietHintModelError = computed(() => quietHintActivity.value?.modelError ?? '')
const quietHintModelLabel = computed(() => {
  const current = settingsStore.settings
  const background = current?.fileAwareness.backgroundModel
  if (background !== undefined && background.providerId.trim() !== '') {
    return `${background.providerId} / ${background.model}`
  }
  return current?.llm.active ? `${current.llm.active}（全局模型）` : '未配置'
})

let quietHintStatusTimer: ReturnType<typeof setInterval> | undefined

async function refreshQuietHintActivity(): Promise<void> {
  try {
    const result = await window.aurora.awareness.activity()
    if (result.ok) quietHintActivity.value = result.value
  } catch {
    // 状态读取失败不阻塞提醒页其它配置
  }
}

async function saveQuietHintEnabled(enabled: boolean): Promise<void> {
  if (quietHintSaving.value) return
  error.value = null
  if (enabled && quietHintModelError.value !== '') {
    error.value = `${quietHintModelError.value}（可在「智慧感知」页设置）`
    return
  }
  quietHintSaving.value = true
  try {
    const result = await window.aurora.awareness.setActivity(enabled)
    if (!result.ok) {
      error.value = result.message
      return
    }
    quietHintActivity.value = result.value
    message.value = enabled ? '轻声提醒已开启（与智慧感知页同步）' : '轻声提醒已关闭'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    quietHintSaving.value = false
  }
}

async function previewQuietHint(): Promise<void> {
  if (previewingHint.value) return
  previewingHint.value = true
  error.value = null
  try {
    const result = await window.aurora.awareness.previewHint()
    if (!result.ok || !result.value) {
      error.value = result.ok ? '轻声提醒预览未能显示' : result.message
      return
    }
    message.value = '已在右上角显示示例轻声提醒（不会改动开关状态）'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    previewingHint.value = false
  }
}

function formatQuietHintDuration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`
}

onMounted(() => {
  void refreshQuietHintActivity()
  quietHintStatusTimer = setInterval(() => {
    if (!document.hidden) void refreshQuietHintActivity()
  }, 5000)
})

onUnmounted(() => {
  if (quietHintStatusTimer !== undefined) clearInterval(quietHintStatusTimer)
})

// ───────────────────────── 定时提醒（自动化总开关 + 课前提醒三件套） ─────────────────────────

const modes = computed(() => settingsStore.settings?.modes ?? null)
const classroom = computed(() => modes.value?.classroom ?? null)
/** 门控与 docs/08 §6.1 一致：非 ClassRoom 模式或课表无节次时控件不进 DOM（换 data-empty 说明） */
const preClassReady = computed(
  () => modes.value?.current === 'classroom' && (classroom.value?.schedule.lessons.length ?? 0) > 0,
)
const preClassEmptyText = computed(() =>
  modes.value?.current === 'classroom'
    ? '先在「模式」页的课程表里添加节次，才能在这里配置课前提醒。'
    : '切换到 ClassRoom 模式并配置课程表后，就能在这里设置课前提醒。',
)
const automationsEnabled = computed(() => settingsStore.settings?.automations.enabled ?? true)

async function saveAutomations(enabled: boolean): Promise<void> {
  const current = settingsStore.settings?.automations
  if (current === undefined) return
  const ok = await settingsStore.update({ automations: { ...current, enabled } })
  if (!ok) {
    error.value = settingsStore.error
    return
  }
  error.value = null
  message.value = '已保存'
}

async function saveClassroom(patch: {
  preClassReminder?: boolean
  preClassLeadMinutes?: number
  preClassOpenFolder?: boolean
}): Promise<void> {
  const currentModes = modes.value
  const currentClassroom = classroom.value
  if (currentModes === null || currentClassroom === null) return
  const ok = await settingsStore.update({
    modes: { ...currentModes, classroom: { ...currentClassroom, ...patch } },
  })
  if (!ok) {
    error.value = settingsStore.error
    return
  }
  error.value = null
  message.value = '已保存，下一次课前提醒立即按新设置生效'
}

// ───────────────────────── 勿扰时段（advanced.quietHours） ─────────────────────────

async function saveQuiet(next: { start: string; end: string } | null): Promise<void> {
  const current = settingsStore.settings?.advanced
  if (!current) return
  const ok = await settingsStore.update({ advanced: { ...current, quietHours: next } })
  if (!ok) {
    error.value = settingsStore.error
    return
  }
  error.value = null
  message.value = '已保存'
}

// ───────────────────────── 智慧提醒（v40：免打扰期 + 延迟汇总） ─────────────────────────

const smartEnabled = computed(() => notifications.value?.smartEnabled ?? false)
const smartDuringClass = computed(() => notifications.value?.smartDuringClass ?? false)
const smartSummarize = computed(() => notifications.value?.smartSummarize ?? true)
const smartDelayMinutes = computed(() => notifications.value?.smartDelayMinutes ?? 0)
const smartWindow = computed(() => notifications.value?.smartWindow ?? null)
const smartStart = computed(() => smartWindow.value?.start ?? '')
const smartEnd = computed(() => smartWindow.value?.end ?? '')
const smartDaily = computed(() => smartWindow.value?.daily ?? false)

// ───────────────────────── 任务完成提醒（v41：开关 + 仅后台） ─────────────────────────

/** 任务完成提醒总开关（`notifications.taskDoneEnabled`，v41） */
const taskDoneEnabled = computed(() => notifications.value?.taskDoneEnabled ?? true)
/** 是否只在主界面不在前台时提醒（`notifications.taskDoneBackgroundOnly`，v41） */
const taskDoneBackgroundOnly = computed(() => notifications.value?.taskDoneBackgroundOnly ?? true)

/** 本地日期键（YYYY-MM-DD），与主进程一次性窗口的 armedDate 同口径 */
function smartTodayKey(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/**
 * 保存语义与勿扰时段同款：留空 = 清空时段；只填开始时结束按「10:00」兜底。
 * 一次性窗口在首次保存时定下 armedDate（当天）；勾「每天重复」后它不再参与判定。
 */
async function saveSmartWindow(which: 'start' | 'end', value: string): Promise<void> {
  const current = notifications.value
  if (current === null) return
  const start = which === 'start' ? value.trim() : (smartWindow.value?.start ?? '')
  const end = which === 'end' ? value.trim() : (smartWindow.value?.end ?? '10:00')
  const next =
    start === '' || end === ''
      ? null
      : {
          start,
          end,
          daily: smartWindow.value?.daily ?? false,
          armedDate: smartWindow.value?.armedDate ?? smartTodayKey(),
        }
  await save({ smartWindow: next })
}

/** 切换「每天重复」：取消勾选时按今天重新武装（之前的一次性窗口视为重新设置） */
async function saveSmartDaily(daily: boolean): Promise<void> {
  const current = notifications.value
  const window = smartWindow.value
  if (current === null || window === null) return
  await save({
    smartWindow: { ...window, daily, ...(daily ? {} : { armedDate: smartTodayKey() }) },
  })
}

/** 「试一下」：走主进程同一条提醒路由，因此验证的是真实生效路径 */
async function testChannel(): Promise<void> {
  testing.value = true
  message.value = null
  error.value = null
  try {
    const result = await window.aurora.notifications.test()
    if (!result.ok) {
      error.value = result.message
      return
    }
    message.value = describeTest(result.value)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    testing.value = false
  }
}

function describeTest(result: NotificationTestResult): string {
  if (result.channel === 'off') return '当前是「不打扰」：没有弹出提醒，只写了日志'
  if (result.suppressed === true) return '智慧提醒免打扰期生效中：这条已入队，期结束后汇总投递'
  if (!result.delivered) return '没有投递成功：系统通知可能被系统设置关闭了'
  if (result.channel === 'banner') return '已通过流光提醒投递'
  if (result.channel === 'both') return '已同时通过系统通知与流光提醒投递'
  return '已通过系统通知投递'
}
</script>

<template>
  <section class="page" data-field="notifications.page">
    <AppToast v-if="error" tone="error">{{ error }}</AppToast>
    <AppToast v-if="message" tone="ok">{{ message }}</AppToast>

    <section class="section-card">
      <div class="channel-heading">
        <h2 class="section-title">默认提醒方式</h2>
        <PreferenceButton
          size="sm"
          :disabled="testing"
          data-field="notifications.test"
          @click="testChannel"
        >
          {{ testing ? '发送中…' : '发送测试提醒' }}
        </PreferenceButton>
      </div>

      <div
        class="pref-segments channels"
        role="group"
        aria-label="默认提醒方式"
        data-field="notifications.channel"
      >
        <button
          v-for="item in CHANNELS"
          :key="item.value"
          type="button"
          :title="item.description"
          :class="{ active: channel === item.value }"
          :aria-pressed="channel === item.value"
          :data-field="`notifications.channel.${item.value}`"
          @click="save({ channel: item.value })"
        >
          {{ item.label }}
        </button>
      </div>

      <p class="section-desc" aria-live="polite" data-field="notifications.channel-description">
        {{ CHANNELS.find((item) => item.value === channel)?.description }}
      </p>
    </section>

    <section
      class="section-card"
      :class="{ dormant: !bannerActive }"
      data-field="notifications.style"
    >
      <h2 class="section-title">
        流光提醒<PreferenceHelp
          label="流光提醒"
          text="单独指定的流光提醒仍会显示，声音设置对所有流光提醒生效。"
        />
      </h2>

      <PreferenceRow data-field="notifications.sound" label="提示音">
        <PreferenceSwitch
          :checked="sound"
          :disabled="!bannerActive"
          @change="save({ sound: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>

      <PreferenceRow
        as="div"
        data-field="notifications.customSoundPath"
        label="自定义音效"
        hint="支持 WAV、MP3、OGG 等格式，最大 2 MB"
      >
        <div class="custom-sound-row">
          <span
            class="custom-sound-name tiny muted"
            data-field="notifications.customSoundName"
            :title="customSoundPath"
          >
            {{ customSoundLabel }}
          </span>
          <PreferenceButton
            size="sm"
            data-field="notifications.pickSound"
            :disabled="!bannerActive || !sound"
            @click="pickCustomSound"
          >
            选择文件…
          </PreferenceButton>
          <PreferenceButton
            v-if="customSoundPath !== ''"
            size="sm"
            data-field="notifications.resetSound"
            :disabled="!bannerActive || !sound"
            @click="resetCustomSound"
          >
            恢复默认
          </PreferenceButton>
        </div>
      </PreferenceRow>

      <PreferenceRow data-field="notifications.volume" label="音量" hint="同时调整提示音和朗读音量">
        <div class="volume-row">
          <input
            class="volume-range"
            type="range"
            min="0"
            max="100"
            step="5"
            :value="volume"
            :disabled="!bannerActive || !sound"
            @change="save({ volume: Number(($event.target as HTMLInputElement).value) })"
          />
          <span class="tiny muted mono volume-value">{{ volume }}%</span>
          <PreferenceButton
            size="sm"
            data-field="notifications.testSound"
            :disabled="!bannerActive || !sound"
            @click="previewSound"
          >
            试听
          </PreferenceButton>
        </div>
      </PreferenceRow>

      <PreferenceRow
        data-field="notifications.speak"
        label="语音朗读"
        hint="朗读标题与正文；未配置 TTS 时自动跳过"
      >
        <PreferenceSwitch
          :checked="speak"
          :disabled="!bannerActive"
          @change="save({ speak: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>

      <PreferenceRow as="div" data-field="notifications.size" label="弹窗大小">
        <div class="pref-segments" role="group" aria-label="弹窗大小">
          <button
            v-for="item in SIZES"
            :key="item.value"
            type="button"
            class="seg-option"
            :class="{ active: size === item.value }"
            :aria-pressed="size === item.value"
            :data-field="`notifications.size.${item.value}`"
            :disabled="!bannerActive"
            @click="save({ size: item.value })"
          >
            {{ item.label }}
          </button>
        </div>
      </PreferenceRow>

      <PreferenceRow
        as="div"
        data-field="notifications.durationMs"
        label="停留时长"
        hint="到点自动淡出；点卡片可随时关闭"
      >
        <div class="duration-row">
          <div class="pref-segments">
            <button
              v-for="item in DURATIONS"
              :key="item.value"
              type="button"
              class="seg-option"
              :class="{ active: durationMs === item.value }"
              :aria-pressed="durationMs === item.value"
              :data-field="`notifications.duration.${item.value}`"
              :disabled="!bannerActive"
              @click="save({ durationMs: item.value })"
            >
              {{ item.label }}
            </button>
          </div>
          <input
            class="duration-range"
            type="range"
            min="2000"
            max="30000"
            step="1000"
            :value="durationMs"
            :disabled="!bannerActive"
            @change="save({ durationMs: Number(($event.target as HTMLInputElement).value) })"
          />
          <span class="tiny muted mono duration-value">{{ Math.round(durationMs / 1000) }} 秒</span>
        </div>
      </PreferenceRow>
    </section>

    <section class="section-card" data-field="notifications.hint">
      <div class="channel-heading">
        <h2 class="section-title">
          轻声提醒<PreferenceHelp
            label="轻声提醒"
            text="独立于默认提醒方式，在屏幕右上角浮出，无提示音。"
          />
        </h2>
        <PreferenceButton
          size="sm"
          variant="ghost"
          :disabled="previewingHint"
          data-field="notifications.quietHint.preview"
          @click="previewQuietHint"
        >
          {{ previewingHint ? '显示中…' : '预览效果' }}
        </PreferenceButton>
      </div>
      <p class="section-desc">
        应用、文件名、未完工作及启用的记忆会发给后台模型，相关行为可能存为记忆。
      </p>

      <PreferenceRow
        data-field="notifications.quietHint.enabled"
        label="开启轻声提醒"
        hint="与智慧感知页同一开关；关闭后不再浮出"
      >
        <PreferenceSwitch
          :checked="quietHintEnabled"
          :disabled="quietHintActivity === null || quietHintSaving"
          @change="saveQuietHintEnabled(($event.target as HTMLInputElement).checked)"
        />
      </PreferenceRow>

      <PreferenceRow
        as="div"
        data-field="notifications.quietHint.durationMs"
        label="停留时长"
        hint="移开鼠标后重新计满，最短 15 秒"
      >
        <div class="duration-row quiet-hint-duration-row">
          <div class="pref-segments" role="group" aria-label="轻声提醒停留时长">
            <button
              v-for="item in QUIET_HINT_DURATIONS"
              :key="item.value"
              type="button"
              class="seg-option"
              :class="{ active: quietHintDurationMs === item.value }"
              :aria-pressed="quietHintDurationMs === item.value"
              :data-field="`notifications.quietHint.duration.${item.value}`"
              @click="save({ quietHintDurationMs: item.value })"
            >
              {{ item.label }}
            </button>
          </div>
          <input
            class="duration-range"
            type="range"
            min="15000"
            max="600000"
            step="15000"
            aria-label="轻声提醒停留时长滑杆"
            :value="quietHintDurationMs"
            @change="
              save({ quietHintDurationMs: Number(($event.target as HTMLInputElement).value) })
            "
          />
          <span class="tiny muted mono duration-value quiet-hint-duration-value">
            {{ formatQuietHintDuration(quietHintDurationMs) }}
          </span>
        </div>
      </PreferenceRow>

      <PreferenceRow
        data-field="notifications.quietHint.particles"
        label="粒子光尘"
        hint="白色小光点从右上角浮现渐隐，关闭可隐藏"
      >
        <PreferenceSwitch
          :checked="quietHintParticles"
          @change="save({ quietHintParticles: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>

      <p v-if="quietHintModelError" class="quiet-hint-note is-warning">
        {{ quietHintModelError }}（可在「智慧感知」页设置）
      </p>
      <p v-else class="quiet-hint-note" data-field="notifications.quietHint.material">
        后台模型 · {{ quietHintModelLabel }} · 应用与文件名会发给模型
      </p>
    </section>

    <section
      class="section-card"
      :class="{ dormant: !smartEnabled }"
      data-field="notifications.smart"
    >
      <h2 class="section-title">
        智慧提醒<PreferenceHelp label="智慧提醒" text="免打扰结束后合并发送期间的提醒。" />
      </h2>

      <PreferenceRow
        data-field="notifications.smartEnabled"
        label="开启智慧提醒"
        hint="关闭后不再汇总提醒"
      >
        <PreferenceSwitch
          :checked="smartEnabled"
          @change="save({ smartEnabled: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="notifications.smartWindow.start"
        label="免打扰时段开始"
        hint="两端都填才生效，支持跨天"
      >
        <TimeDial
          :model-value="smartStart"
          placeholder="09:00"
          :disabled="!smartEnabled"
          aria-label="免打扰时段开始"
          @update:model-value="(value) => saveSmartWindow('start', value ?? '')"
        />
      </PreferenceRow>

      <PreferenceRow data-field="notifications.smartWindow.end" label="免打扰时段结束">
        <TimeDial
          :model-value="smartEnd"
          placeholder="11:30"
          :disabled="!smartEnabled"
          aria-label="免打扰时段结束"
          @update:model-value="(value) => saveSmartWindow('end', value ?? '')"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="notifications.smartWindow.daily"
        label="每天重复"
        hint="关闭时只在今天生效一次，期结束后自动清除"
      >
        <PreferenceSwitch
          :checked="smartDaily"
          :disabled="!smartEnabled"
          @change="saveSmartDaily(($event.target as HTMLInputElement).checked)"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="notifications.smartDuringClass"
        label="上课期间不提醒"
        hint="仅 ClassRoom 模式生效，按课程表判定是否在上课"
      >
        <PreferenceSwitch
          :checked="smartDuringClass"
          :disabled="!smartEnabled"
          @change="save({ smartDuringClass: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="notifications.smartSummarize"
        label="结束后由 Agent 总结"
        hint="关闭或总结失败时，改为逐条列出原文"
      >
        <PreferenceSwitch
          :checked="smartSummarize"
          :disabled="!smartEnabled"
          @change="save({ smartSummarize: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="notifications.smartDelayMinutes"
        label="结束后延迟投递"
        hint="0 = 立即；改延迟按新值重算，再次免打扰重新计时"
      >
        <div class="volume-row">
          <input
            class="volume-range"
            type="range"
            min="0"
            max="120"
            step="5"
            :value="smartDelayMinutes"
            :disabled="!smartEnabled"
            @change="save({ smartDelayMinutes: Number(($event.target as HTMLInputElement).value) })"
          />
          <span class="tiny muted mono volume-value">
            {{ smartDelayMinutes === 0 ? '立即' : smartDelayMinutes + ' 分钟' }}
          </span>
        </div>
      </PreferenceRow>
    </section>

    <section
      class="section-card"
      :class="{ dormant: !taskDoneEnabled }"
      data-field="notifications.taskDone"
    >
      <h2 class="section-title">
        任务完成提醒<PreferenceHelp label="任务完成提醒" text="点击提醒可返回对应会话。" />
      </h2>

      <PreferenceRow
        data-field="notifications.taskDoneEnabled"
        label="任务完成时提醒"
        hint="关闭后不再发送，也不会进入免打扰汇总"
      >
        <PreferenceSwitch
          :checked="taskDoneEnabled"
          @change="save({ taskDoneEnabled: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>

      <PreferenceRow
        data-field="notifications.taskDoneBackgroundOnly"
        label="仅主界面不在前台时提醒"
        hint="关闭后每次完成都提醒"
      >
        <PreferenceSwitch
          :checked="taskDoneBackgroundOnly"
          :disabled="!taskDoneEnabled"
          @change="save({ taskDoneBackgroundOnly: ($event.target as HTMLInputElement).checked })"
        />
      </PreferenceRow>
    </section>

    <section class="section-card" data-field="notifications.schedule">
      <h2 class="section-title">
        定时提醒<PreferenceHelp label="定时提醒" text="课前提醒需要课堂模式和课程表。" />
      </h2>

      <PreferenceRow
        data-field="automations.enabled"
        label="自动化总开关"
        inline-hint
        hint="关闭后暂停课前提醒及所有自建任务"
      >
        <PreferenceSwitch
          :checked="automationsEnabled"
          @change="saveAutomations(($event.target as HTMLInputElement).checked)"
        />
      </PreferenceRow>

      <template v-if="preClassReady && classroom !== null">
        <PreferenceRow
          data-field="modes.classroom.preClassReminder"
          label="课前提醒"
          hint="按上方默认提醒方式投递；勿扰时段内静默跳过"
        >
          <PreferenceSwitch
            :checked="classroom.preClassReminder"
            @change="
              saveClassroom({ preClassReminder: ($event.target as HTMLInputElement).checked })
            "
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="modes.classroom.preClassLeadMinutes"
          label="提前时间"
          unit="分钟"
          hint="提前 1～30 分钟，间隔过长可能同时提醒多节课"
        >
          <input
            class="input"
            type="number"
            min="1"
            max="30"
            step="1"
            :value="classroom.preClassLeadMinutes ?? 5"
            @change="
              saveClassroom({
                preClassLeadMinutes: Math.min(
                  30,
                  Math.max(1, Math.round(Number(($event.target as HTMLInputElement).value) || 5)),
                ),
              })
            "
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="modes.classroom.preClassOpenFolder"
          label="自动打开科目文件夹"
          hint="随课前提醒一起打开"
        >
          <PreferenceSwitch
            :checked="classroom.preClassOpenFolder"
            @change="
              saveClassroom({ preClassOpenFolder: ($event.target as HTMLInputElement).checked })
            "
          />
        </PreferenceRow>
      </template>
      <p v-else class="section-desc" data-empty="modes.classroom.preClassReminder">
        {{ preClassEmptyText }}
      </p>
    </section>

    <section class="section-card" data-field="notifications.quiet">
      <h2 class="section-title">勿扰时段</h2>
      <QuietRange
        field="advanced.quietHours"
        label="勿扰时段"
        hint="暂停课前提醒和敏感工具确认，清除任一时间即可停用"
        :value="settingsStore.settings?.advanced.quietHours"
        @change="saveQuiet"
      />
    </section>
  </section>
</template>

<style scoped>
/* 区组圆角 / 投影统一由 settings.css 提供。 */
.channel-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}
.channels {
  width: 100%;
  margin-bottom: 10px;
}
@container preferences (max-width:380px) {
  .channels {
    display: grid;
    grid-template-columns: 1fr 1fr;
  }
}
/* 非流光通道时整块「样式 / 声音」置灰，但仍可读（告诉用户这些项存在） */
.dormant :is(input, button) {
  opacity: 0.5;
}

.volume-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 220px;
}

/* 自定义音效行：文件名占满剩余宽度（超长省略，完整路径在 title），按钮靠右 */
.custom-sound-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 220px;
}

.custom-sound-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.volume-range {
  flex: 1;
  min-width: 120px;
  accent-color: var(--aurora-blue);
}

.volume-value,
.duration-value {
  flex: none;
  min-width: 48px;
  text-align: right;
  font-variant-numeric: var(--num-tabular);
}

.duration-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.duration-range {
  width: 160px;
  accent-color: var(--aurora-blue);
}

.quiet-hint-duration-row {
  justify-content: flex-end;
}

.quiet-hint-duration-value {
  min-width: 62px;
}

.quiet-hint-note {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.quiet-hint-note.is-warning {
  color: var(--status-error);
}
</style>
