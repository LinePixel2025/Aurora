<script setup lang="ts">
import { ref, onMounted, onUnmounted, shallowRef, watch } from 'vue'
import type { ActivitySnapshot, Result } from '@aurora/shared'
import PreferenceRow from './PreferenceRow.vue'
import PreferenceSwitch from './PreferenceSwitch.vue'
import PreferenceButton from './PreferenceButton.vue'
const props = defineProps<{ model: string; provider: string; filesEnabled: boolean }>()
const snapshot = shallowRef<ActivitySnapshot>()
const error = ref('')
const api = window.aurora.awareness
function updateInterval(event: Event) {
  const input = event.target as HTMLInputElement
  const value = input.valueAsNumber
  if (!Number.isInteger(value) || value < 1 || value > 1440) {
    input.value = String(snapshot.value?.indexMinutes ?? 30)
    error.value = '请输入 1 至 1440 的整数'
    return
  }
  void refresh(api.configureActivity({ indexMinutes: value }))
}
function threshold(event: Event) {
  const input = event.target as HTMLInputElement
  const value = input.valueAsNumber
  if (!Number.isInteger(value) || value < 1 || value > 50) {
    input.value = String(snapshot.value?.switchThreshold ?? 5)
    error.value = '切换次数须为 1 至 50 的整数'
    return
  }
  void refresh(api.configureActivity({ switchThreshold: value }))
}
let timer: ReturnType<typeof setInterval>
let request = 0
async function refresh(promise: Promise<Result<ActivitySnapshot>>) {
  const key = ++request
  const result = await promise
  if (key !== request) return
  if (result.ok) {
    snapshot.value = result.value
    error.value = ''
  } else error.value = result.message
}
watch(
  () => [props.provider, props.model],
  () => void refresh(api.activity()),
)
onMounted(() => {
  void refresh(api.activity())
  timer = setInterval(() => {
    if (
      !document.hidden &&
      (props.filesEnabled || snapshot.value?.enabled || snapshot.value?.modelError)
    )
      void refresh(api.activity())
  }, 5000)
})
onUnmounted(() => clearInterval(timer))
</script>
<template>
  <section class="section-card">
    <PreferenceRow
      class="activity-control"
      inline-hint
      label="轻声建议"
      hint="由后台 Agent 判断是否值得提醒，有建议时从右上角极光中浮现"
    >
      <PreferenceSwitch
        :checked="snapshot?.enabled ?? false"
        :disabled="!snapshot || (!snapshot.enabled && !!snapshot.modelError)"
        @change="refresh(api.setActivity(($event.target as HTMLInputElement).checked))"
      />
    </PreferenceRow>
    <p class="section-desc">
      后台模型会收到应用、文件名、未完成工作、后台及已启用的手动记忆，并可能记录行为。
    </p>
    <p class="tiny muted">
      后台模型 · {{ provider && model ? provider + ' / ' + model : '未选择' }} · 可能产生模型费用
    </p>
    <p v-if="snapshot?.modelError" class="tiny muted">
      {{ snapshot.modelError }}，可在下方「后台模型与文件分析」中设置。
    </p>
    <template v-if="snapshot">
      <PreferenceRow
        label="后台记忆整理间隔"
        unit="分钟"
        inline-hint
        hint="后台模型总结并合并当天记忆，更新索引供后续建议使用，可能计费"
      >
        <input
          class="input"
          aria-label="后台记忆整理间隔"
          type="number"
          min="1"
          max="1440"
          :value="snapshot.indexMinutes"
          @change="updateInterval"
        />
      </PreferenceRow>
      <small v-if="snapshot.indexedAt" class="muted"
        >上次整理 {{ new Date(snapshot.indexedAt).toLocaleString() }}</small
      >
      <PreferenceRow
        label="应用切换次数"
        inline-hint
        :hint="'已切换 ' + snapshot.switches + ' 次，首次采样和同应用换文件不计入'"
      >
        <input
          class="input"
          aria-label="应用切换次数"
          type="number"
          min="1"
          max="50"
          :value="snapshot.switchThreshold"
          @change="threshold"
        />
      </PreferenceRow>
      <PreferenceRow
        label="检索历史对话"
        inline-hint
        hint="允许后台模型按需读取跨项目的本机未归档问答片段"
      >
        <PreferenceSwitch
          :checked="snapshot.allowHistory"
          @change="
            refresh(
              api.configureActivity({ allowHistory: ($event.target as HTMLInputElement).checked }),
            )
          "
        />
      </PreferenceRow>
      <PreferenceRow
        label="允许后台截屏"
        inline-hint
        :hint="
          snapshot.visionReady
            ? '按需发送主屏截图，可能含敏感信息，图片不落盘'
            : '需选择支持视觉的后台模型，当前不会截屏'
        "
      >
        <PreferenceSwitch
          :checked="snapshot.allowScreenshot"
          :disabled="!snapshot.visionReady && !snapshot.allowScreenshot"
          @change="
            refresh(
              api.configureActivity({
                allowScreenshot: ($event.target as HTMLInputElement).checked,
              }),
            )
          "
        />
      </PreferenceRow>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="snapshot?.enabled">
      <p v-if="snapshot.unavailable" class="tiny muted">暂时无法识别前台窗口，将自动重试。</p>
      <p v-if="snapshot.reviewing" class="tiny muted">后台 Agent 正在判断是否需要提醒…</p>
      <details v-if="snapshot.entries.length">
        <summary>近期活动 · {{ snapshot.entries.length }} 次</summary>
        <div class="events">
          <div v-for="item in snapshot.entries" :key="item.at" class="event">
            <time class="tiny muted">{{ new Date(item.at).toLocaleTimeString() }}</time>
            <div>
              {{ item.file || item.app }}
              <small v-if="item.file" class="muted">{{ item.app }}</small>
              <p v-if="item.suggestion" class="tiny">{{ item.suggestion }}</p>
            </div>
          </div>
        </div>
      </details>
      <p v-else class="tiny muted">等待下一次前台应用采样</p>
      <PreferenceButton
        v-if="snapshot.entries.length || snapshot.reviews.length"
        size="sm"
        @click="refresh(api.clearActivity())"
        >清空活动与判断</PreferenceButton
      >
    </template>
  </section>
</template>
<style scoped>
input[type='number'] {
  width: 88px;
}
summary {
  cursor: pointer;
  margin: 10px 0;
}
.events {
  max-height: 220px;
  overflow: auto;
}
.event {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  padding: 8px 0;
  overflow-wrap: anywhere;
}
</style>
