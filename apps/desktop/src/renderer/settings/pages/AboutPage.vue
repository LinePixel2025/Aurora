<script setup lang="ts">
import PreferenceHelp from '../components/PreferenceHelp.vue'
import PreferenceSwitch from '../components/PreferenceSwitch.vue'
/**
 * 关于 Aurora（docs/07 §2.5、docs/08 §6、docs/09 §5）。
 *
 * 版本信息、版本更新与字体许可从「通用」页迁入；自动更新开关只控制启动后的
 * 静默检查，下载与安装仍由用户逐条确认。更新操作与开关即时生效，不依赖通用页保存。
 */
import { computed, onMounted, onUnmounted, watch } from 'vue'
import PreferenceButton from '../components/PreferenceButton.vue'
import AppToast from '../../shared/components/AppToast.vue'
import PreferenceRow from '../components/PreferenceRow.vue'
import UpdateNotes from '../../shared/components/UpdateNotes.vue'
import { useSettingsStore, useUpdateStore } from '../../shared/stores.js'

const settingsStore = useSettingsStore()
const update = useUpdateStore()

let detachUpdate: (() => void) | null = null

onUnmounted(() => {
  detachUpdate?.()
  detachUpdate = null
})

/** 更新状态 → 用户可读文案（docs/09 §5） */
const updateLabel = computed(() => {
  const state = update.state
  if (!state) return '正在读取…'
  switch (state.status) {
    case 'disabled':
      return '当前为开发模式 / 未打包运行，自动更新不可用'
    case 'idle':
      return '尚未检查'
    case 'checking':
      return '正在检查更新…'
    case 'up-to-date':
      return `已是最新版本（v${state.currentVersion}）`
    case 'available':
      return `发现新版本 v${state.availableVersion ?? ''}（当前 v${state.currentVersion}）`
    case 'downloading':
      return `正在下载 v${state.availableVersion ?? ''}（${state.progressPercent ?? 0}%）`
    case 'downloaded':
      return `v${state.availableVersion ?? ''} 已下载，重启后安装`
    case 'error':
      return state.error ?? '检查更新失败'
    default:
      return ''
  }
})

const updateTone = computed<'ok' | 'error' | 'info'>(() => {
  const status = update.state?.status
  if (status === 'error') return 'error'
  if (status === 'available' || status === 'downloaded') return 'ok'
  return 'info'
})

const releaseUrl = computed(() => update.state?.releaseUrl ?? '')
const showNotes = computed(() => {
  const status = update.state?.status
  return status === 'available' || status === 'downloading' || status === 'downloaded'
})
const autoCheckDisabled = computed(
  () =>
    update.state === null ||
    !update.state.enabled ||
    update.savingAutoCheck ||
    update.state.status === 'downloading',
)
function toggleAutoCheck(event: Event): void {
  const input = event.target as HTMLInputElement
  void update.setAutoCheck(input.checked)
}

onMounted(async () => {
  // 先订阅再加载：中间落下的广播不能丢（顺序硬口径同更新说明窗口）
  detachUpdate = update.bind()
  await update.load()
})

// 广播剥离了 releaseNotes：状态 / 版本一变就重新 getState 拉全量说明
watch(
  () => [update.state?.status, update.state?.availableVersion],
  () => {
    void update.load()
  },
)
</script>

<template>
  <section class="page about-page" data-field="about.page">
    <section class="section-card">
      <h2 class="section-title">版本信息</h2>

      <PreferenceRow label="当前版本" :hint="`更新来源：${update.state?.feed ?? 'Aurora Center'}`">
        <div class="column grow" data-field="about.version">
          <span class="mono tiny"
            >v{{ settingsStore.appInfo?.appVersion ?? update.state?.currentVersion ?? '—' }}</span
          >
        </div>
      </PreferenceRow>

      <PreferenceRow label="Electron 版本">
        <div class="column grow" data-field="about.electron">
          <span class="mono tiny">{{ settingsStore.appInfo?.electronVersion ?? '—' }}</span>
        </div>
      </PreferenceRow>
    </section>

    <section class="section-card">
      <h2 class="section-title">
        版本更新<PreferenceHelp
          label="版本更新"
          text="更新说明与安装包来自 Aurora Center；下载和安装由你确认。"
        />
      </h2>

      <PreferenceRow as="div" label="更新状态">
        <div class="column grow">
          <AppToast :tone="updateTone" data-field="about.update-status">{{ updateLabel }}</AppToast>
          <div
            v-if="update.state?.status === 'downloading'"
            class="progress"
            data-field="about.update-progress"
            role="progressbar"
            :aria-valuenow="update.state.progressPercent ?? 0"
            aria-valuemin="0"
            aria-valuemax="100"
          >
            <span :style="{ width: `${update.state.progressPercent ?? 0}%` }" />
          </div>
          <div class="row wrap">
            <PreferenceButton
              size="sm"
              data-field="about.check"
              :disabled="
                update.busy || !update.state?.enabled || update.state?.status === 'downloading'
              "
              @click="update.check()"
            >
              检查更新
            </PreferenceButton>
            <PreferenceButton
              v-if="update.state?.status === 'available'"
              size="sm"
              variant="primary"
              data-field="about.download"
              :disabled="update.busy"
              @click="update.download()"
            >
              下载更新
            </PreferenceButton>
            <PreferenceButton
              v-if="update.state?.status === 'downloaded'"
              size="sm"
              variant="primary"
              data-field="about.install"
              @click="update.install()"
            >
              安装并重启
            </PreferenceButton>
            <a
              v-if="releaseUrl !== ''"
              class="about-link"
              :href="releaseUrl"
              target="_blank"
              rel="noopener noreferrer nofollow"
              data-field="about.release-link"
            >
              在 Aurora Center 查看
            </a>
          </div>
          <p v-if="update.state?.enabled === false" class="tiny muted">
            自动更新只在安装版中可用；开发态可用
            <code class="mono">AURORA_UPDATE_FEED</code> 指向本地更新源验证。
          </p>
          <AppToast v-if="update.error" tone="error" data-field="about.update-error">
            {{ update.error }}
          </AppToast>
        </div>
      </PreferenceRow>

      <PreferenceRow v-if="showNotes" label="更新说明">
        <div class="about-notes" data-field="about.notes">
          <UpdateNotes :notes="update.state?.releaseNotes" :release-url="releaseUrl" />
        </div>
      </PreferenceRow>
      <PreferenceRow
        label="启动时检查更新"
        inline-hint
        :hint="update.savingAutoCheck ? '保存中…' : ''"
      >
        <PreferenceSwitch
          data-field="about.auto-check"
          :checked="update.state?.autoCheckEnabled === true"
          :disabled="autoCheckDisabled"
          :aria-label="update.state?.autoCheckEnabled === true ? '关闭自动更新' : '开启自动更新'"
          @change="toggleAutoCheck"
        />
      </PreferenceRow>
    </section>

    <section class="section-card">
      <h2 class="section-title">许可</h2>

      <PreferenceRow label="字体许可">
        <p class="tiny muted">
          HarmonyOS Sans Fonts © 2021 Huawei Device Co., Ltd.，依据 HarmonyOS Sans Fonts License
          Agreement 随 Aurora 内置分发。
        </p>
      </PreferenceRow>
    </section>
  </section>
</template>

<style scoped>
/* 页面骨架与区组样式由设置窗统一提供（settings.css）。 */

.about-page :is(.mono, .progress) {
  font-variant-numeric: var(--num-tabular);
}

.about-link {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  color: var(--accent-text);
  font-size: var(--text-sm);
  text-decoration: none;
}

.about-link:hover {
  text-decoration: underline;
}

.about-link:focus-visible {
  outline: 2px solid var(--accent-ring);
  outline-offset: 2px;
}

.progress {
  position: relative;
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--fill-2);
  overflow: hidden;
}

.progress span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--aurora-blue);
  transition: width 200ms var(--ease-standard);
}

.about-notes {
  max-height: 260px;
  overflow-y: auto;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-raised);
}

.about-notes :deep(.update-release-notes-md) {
  padding: 4px 16px 10px;
}
</style>
