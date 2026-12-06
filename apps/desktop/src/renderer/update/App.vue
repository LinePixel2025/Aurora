<script setup lang="ts">
/**
 * 更新说明窗口（docs/07 §2.2.4、docs/09 §5）。
 *
 * 独立内部窗口（构建入口 `update`），发现新版本时自动弹出 / 托盘重开：
 * - 展示 electron-updater 归一的 `releaseNotes`（`renderMarkdown` 安全管线，html:false）；
 * - 下载 / 立即重启安装走既有 `update:download` / `update:install`；
 * - 「稍后」「忽略此版本」经 `update:noticeAck` 回主进程（主进程校验版本后落盘并关窗）；
 * - 说明文本只随 `getState` 全量返回：广播里没有 notes，状态 / 版本变化时重新 load。
 *
 * `?preview=1`：截图核对用的固定示例（长说明，按钮 inert），不依赖真实更新状态。
 */
import { computed, onMounted, onUnmounted, watch } from 'vue'
import type { UpdateState } from '@aurora/shared'
import { Sparkles, X, renderMarkdown } from '@aurora/shared/browser'
import AppButton from '../shared/components/AppButton.vue'
import { useUpdateStore } from '../shared/stores.js'

const params = new URLSearchParams(window.location.search)
const preview = params.has('preview')

/** 预览用固定内容：长度刻意超过窗口高度，截图探针据此断言「说明区可滚动」 */
const PREVIEW_NOTES = `# Aurora v9.9.9

本版聚焦「更新说明弹窗」与「流光提醒重构」两项体验升级。

## 一、更新说明弹窗
- 发现新版本时自动弹窗展示本次更新内容，每个版本只自动弹一次。
- 支持下载更新、立即重启安装、稍后提醒与忽略此版本。
- 下载进度实时展示，安装完成后自动重启。

## 二、流光提醒重构
- 卡片升级为「极光玻璃」质感：语义色柔光、顶部高光与细渐变描边。
- 标题逐字浮现、正文逐词上浮；翻页方向滑移，并伴有一道光泽扫过。
- 长文本自动分页（最多 8 页、每页至少停留 2.8 秒），页码点可手动翻页。
- 光带新增第二条错速流光层与入场「极光扫开」。

## 三、修复
- 托盘菜单在更新状态变化后立即刷新，不再停留在旧文案。
- 修复个别情况下更新说明与当前版本不一致的问题。

## 四、兼容性与升级提示
- 配置 Schema 版本不变，升级后无需任何手动迁移。
- 旧版本保存的提醒偏好、自定义音效与 TTS 设置会原样保留。
- 首次打开更新说明窗口时，若更新源未附带说明，会显示发布页入口。
- 下载完成后可以随时从设置页或托盘安装，安装过程会自动重启 Aurora。
- 遇到网络异常时更新检查会自动降级为静默失败，不影响正常使用。

## 五、已知限制
- Center 自建更新源的清单若未携带 releaseNotes，说明窗口只显示「在浏览器查看发布页」。
- 自动弹窗每个版本仅一次；忽略某个版本后，该版本不再自动弹出，新版本会重新提示。

> 提示：这是一段用于截图验收的固定示例内容，不会真正下载或安装。
`

const PREVIEW_STATE: UpdateState = {
  status: 'available',
  currentVersion: '0.8.4',
  availableVersion: '9.9.9',
  enabled: true,
  checkedAt: '2026-12-06T10:00:00.000Z',
  releaseDate: '2026-12-06T08:00:00.000Z',
  releaseNotes: PREVIEW_NOTES,
}

const update = useUpdateStore()
const state = computed<UpdateState | null>(() => (preview ? PREVIEW_STATE : update.state))

const availableVersion = computed(() => state.value?.availableVersion ?? '')
const notesHtml = computed(() => renderMarkdown(state.value?.releaseNotes ?? ''))
const releaseUrl = computed(() =>
  availableVersion.value === ''
    ? 'https://github.com/LinePixel2025/Aurora/releases'
    : `https://github.com/LinePixel2025/Aurora/releases/tag/v${encodeURIComponent(availableVersion.value)}`,
)
const progressPercent = computed(() =>
  Math.min(100, Math.max(0, Math.round(state.value?.progressPercent ?? 0))),
)
const downloading = computed(() => state.value?.status === 'downloading')

const title = computed(() => {
  if (preview) return `发现新版本 v${availableVersion.value}`
  const status = state.value?.status
  if (status === 'up-to-date') return '已是最新版本'
  if (status === 'disabled') return '当前版本不支持自动更新'
  if (availableVersion.value === '') return '检查更新'
  return state.value?.status === 'downloaded'
    ? `新版本 v${availableVersion.value} 已就绪`
    : `发现新版本 v${availableVersion.value}`
})

const statusText = computed(() => {
  if (preview) return '每个版本只自动弹出一次；可随时从托盘重新打开。'
  const status = state.value?.status
  if (status === 'downloading') return `正在下载更新：${progressPercent.value}%`
  if (status === 'downloaded') return '更新已下载，安装时将自动重启 Aurora。'
  if (status === 'error') return state.value?.error ?? update.error ?? '更新失败，请稍后重试。'
  if (status === 'checking') return '正在检查更新…'
  if (status === 'up-to-date') return '当前已是最新版本。'
  if (status === 'disabled') return '开发态 / 未打包运行时不提供自动更新。'
  return '下载后可随时安装；稍后也能从托盘重新打开本窗口。'
})

const primaryLabel = computed(() => {
  const status = state.value?.status
  if (status === 'downloaded') return '立即重启安装'
  if (status === 'downloading') return `下载中 ${progressPercent.value}%`
  if (status === 'available' || status === 'error') return '下载更新'
  return '检查更新'
})
const primaryDisabled = computed(() => state.value === null || downloading.value)

let offBind: (() => void) | null = null

function closeNow(): void {
  // 未回执成功（如当前已无可用更新）时的兜底：直接关掉本窗口
  if (!preview) window.close()
}

async function later(): Promise<void> {
  if (preview) return
  if (!(await update.ackNotice(false))) closeNow()
}

async function ignore(): Promise<void> {
  if (preview) return
  if (!(await update.ackNotice(true))) closeNow()
}

async function primary(): Promise<void> {
  if (preview) return
  const status = state.value?.status
  if (status === 'downloaded') {
    await update.install()
    return
  }
  if (status === 'available' || status === 'error') {
    await update.download()
    return
  }
  await update.check()
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  void later()
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  if (preview) return
  // 先订阅再加载（顺序硬口径同 bootstrapApp：中间落下的广播不能丢）
  offBind = update.bind()
  await update.load()
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  offBind?.()
  offBind = null
})

// 广播剥离了 releaseNotes：状态 / 版本一变就重新 getState 拉全量说明
watch(
  () => [update.state?.status, update.state?.availableVersion],
  () => {
    if (preview) return
    void update.load()
  },
)
</script>

<template>
  <div class="update-root" data-field="update.root">
    <header class="update-titlebar">
      <div class="update-brand">
        <span class="update-brand-mark" aria-hidden="true">
          <Sparkles :size="15" :stroke-width="1.8" />
        </span>
        <span class="update-brand-name">Aurora 更新</span>
      </div>
      <button
        class="update-close"
        type="button"
        aria-label="关闭"
        data-field="update.close"
        @click="later"
      >
        <X :size="15" :stroke-width="1.8" aria-hidden="true" />
      </button>
    </header>

    <main class="update-body">
      <section class="update-head">
        <div class="update-titles">
          <h1 class="update-title" data-field="update.title">{{ title }}</h1>
          <p class="update-versions" data-field="update.versions">
            当前版本 v{{ state?.currentVersion ?? '—' }}
            <template v-if="availableVersion !== ''"> → 新版本 v{{ availableVersion }}</template>
          </p>
        </div>
        <p
          class="update-status"
          :data-status="state?.status ?? 'unknown'"
          data-field="update.status"
        >
          {{ statusText }}
        </p>
        <div
          v-if="downloading"
          class="update-progress"
          data-field="update.progress"
          role="progressbar"
          :aria-valuenow="progressPercent"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <span class="update-progress-fill" :style="{ width: `${progressPercent}%` }" />
        </div>
      </section>

      <section class="update-notes" data-field="update.notes">
        <!-- 安全说明：先 renderMarkdown 转义再套白名单结构，禁止裸 HTML -->
        <!-- eslint-disable-next-line vue/no-v-html -- renderMarkdown 输出（html:false） -->
        <div v-if="notesHtml !== ''" class="md update-notes-md" v-html="notesHtml"></div>
        <div v-else class="update-notes-empty" data-field="update.notes-empty">
          <p>本次更新未提供更新说明。</p>
          <a :href="releaseUrl" target="_blank" rel="noopener noreferrer nofollow">
            在浏览器查看发布页
          </a>
        </div>
      </section>
    </main>

    <footer class="update-foot">
      <a
        class="update-link"
        :href="releaseUrl"
        target="_blank"
        rel="noopener noreferrer nofollow"
        data-field="update.release-link"
      >
        查看发布页
      </a>
      <div class="update-actions">
        <AppButton variant="ghost" data-field="update.ignore" @click="ignore">
          忽略此版本
        </AppButton>
        <AppButton variant="secondary" data-field="update.later" @click="later">稍后</AppButton>
        <AppButton
          variant="primary"
          data-field="update.primary"
          :disabled="primaryDisabled"
          @click="primary"
        >
          {{ primaryLabel }}
        </AppButton>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.update-root {
  display: flex;
  flex-direction: column;
  height: 100vh;
  background: var(--bg-base);
  color: var(--text-primary);
}

.update-titlebar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 46px;
  padding: 0 10px 0 16px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-raised);
  -webkit-app-region: drag;
}

.update-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.update-brand-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-xs);
  background: var(--fill-2);
  color: var(--accent-text);
}

.update-brand-name {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.2px;
}

.update-close {
  -webkit-app-region: no-drag;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition:
    background-color 160ms var(--ease-standard),
    color 160ms var(--ease-standard);
}

.update-close:hover {
  background: var(--fill-2);
  color: var(--text-primary);
}

.update-close:focus-visible {
  outline: 2px solid var(--accent-ring);
  outline-offset: 1px;
}

.update-body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px 22px 0;
}

.update-head {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.update-title {
  margin: 0;
  font-size: 20px;
  font-weight: 650;
  line-height: 1.3;
}

.update-versions {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.update-status {
  margin: 2px 0 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.update-status[data-status='error'] {
  color: var(--status-error);
}

.update-progress {
  margin-top: 4px;
  height: 4px;
  border-radius: var(--radius-pill);
  background: var(--fill-2);
  overflow: hidden;
}

.update-progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--aurora-blue);
  transition: width 220ms var(--ease-standard);
}

.update-notes {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-raised);
}

.update-notes-md {
  padding: 6px 20px 14px;
}

.update-notes-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  height: 100%;
  padding: 24px;
  color: var(--text-secondary);
  font-size: 13px;
}

.update-notes-empty a,
.update-link {
  color: var(--accent-text);
  text-decoration: none;
}

.update-notes-empty a:hover,
.update-link:hover {
  text-decoration: underline;
}

.update-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 22px 16px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-raised);
}

.update-link {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 0 2px;
  font-size: 12.5px;
}

.update-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

@media (prefers-reduced-motion: reduce) {
  .update-close,
  .update-progress-fill {
    transition: none;
  }
}
</style>
