<script setup lang="ts">
/**
 * Aurora Center 局域网放行区组（docs/12 §7）。
 *
 * 局域网直传监听的是**随机端口**，Windows 默认拦入站，防火墙只能按程序放行。
 * 缺规则时启动会自动申请一次（弹 UAC）；这里展示现状，并提供重新申请 / 撤销。
 *
 * 「申请」与「撤销」都会弹 UAC —— 这是本轮唯一会打断用户的动作，
 * 所以两个按钮都明确标注，且失败时把主进程给出的原因原样透出。
 */
import { onMounted, ref } from 'vue'
import { ChevronRight } from '@aurora/shared/browser'
import type { CenterNetworkAccessStatus } from '@aurora/shared/browser'
import PreferenceButton from './PreferenceButton.vue'
import AppToast from '../../shared/components/AppToast.vue'

/** 区组折叠状态（默认展开：状态与按钮常在 DOM 里） */
const open = ref(true)

const status = ref<CenterNetworkAccessStatus | null>(null)
const busy = ref(false)
const message = ref<string | null>(null)
const error = ref<string | null>(null)
/** 查询失败（主进程查防火墙规则出错）：与「还在查」分开，别一直显示「查询中」 */
const failed = ref(false)

async function refresh(): Promise<void> {
  const result = await window.aurora.center.networkAccess()
  if (!result.ok) {
    failed.value = true
    error.value = result.message
    return
  }
  failed.value = false
  status.value = result.value
}

onMounted(() => {
  void refresh()
})

function summary(): string {
  const current = status.value
  if (current === null) return failed.value ? '查询失败' : '查询中'
  if (!current.supported) return '当前系统不支持'
  if (current.optedOut) return '已撤销'
  return current.granted ? '已放行' : '未放行'
}

async function ensure(): Promise<void> {
  busy.value = true
  message.value = null
  error.value = null
  const result = await window.aurora.center.networkAccessEnsure()
  busy.value = false
  if (!result.ok) {
    error.value = result.message
    return
  }
  status.value = result.value
  if (result.value.granted) {
    message.value = '已放行'
    return
  }
  error.value = result.value.lastError ?? '申请未成功，请稍后重试'
}

async function revoke(): Promise<void> {
  busy.value = true
  message.value = null
  error.value = null
  const result = await window.aurora.center.networkAccessRevoke()
  busy.value = false
  if (!result.ok) {
    error.value = result.message
    return
  }
  status.value = result.value
  message.value = '已撤销放行'
}
</script>

<template>
  <section class="group section-card">
    <button class="group-head" type="button" :aria-expanded="open" @click="open = !open">
      <ChevronRight
        class="chevron"
        :class="{ open }"
        :size="14"
        :stroke-width="1.8"
        aria-hidden="true"
      />
      <span class="section-title">局域网放行</span>
      <span class="group-summary tiny muted grow">{{ summary() }}</span>
    </button>

    <Transition name="collapse">
      <div v-if="open" class="group-body" data-field="center.networkAccess">
        <p class="section-desc">
          局域网直传走随机端口，需要一条防火墙入站放行规则，否则网页端可能连不上。
        </p>

        <AppToast v-if="message" tone="ok">{{ message }}</AppToast>
        <AppToast v-if="error" tone="error">{{ error }}</AppToast>

        <p class="tiny muted detail">
          规则名：{{ status?.ruleName ?? '—' }} · 仅放行本程序、TCP 入站、专用或域网络、本地子网
        </p>

        <footer class="row wrap card-actions">
          <PreferenceButton variant="primary" size="sm" :disabled="busy" @click="ensure">
            重新申请
          </PreferenceButton>
          <PreferenceButton variant="ghost" size="sm" :disabled="busy" @click="revoke">
            撤销放行
          </PreferenceButton>
          <span class="tiny muted">两个操作都会弹一次管理员授权</span>
        </footer>
      </div>
    </Transition>
  </section>
</template>

<style scoped>
.wrap {
  flex-wrap: wrap;
}

.detail {
  margin: 0;
}

.card-actions {
  margin-top: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--border-subtle);
}
</style>
