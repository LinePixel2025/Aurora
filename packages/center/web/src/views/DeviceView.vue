<script setup lang="ts">
/**
 * 设备确认页（docs/12 §4.3）：客户端点「登录账户」后打开 `#/device?code=<userCode>`。
 *
 * 流程：userCode → `GET /api/client/device/info` 换 deviceCode（无需登录）→ 登录态下
 * 批准 / 拒绝 → `POST /api/client/device/authorize` → 客户端轮询自动拿到令牌。
 * 未登录时先内嵌登录 / 注册卡片，成功后自动回到确认流程（本页不跳转）。
 *
 * 五个相位：loading / invalid（码不存在或挑战已过期）/ ready / approved / denied。
 */
import { onMounted, ref } from 'vue'
import { currentUser } from '../state'
import { ApiError, api } from '../lib/api'
import { formatTime } from '../lib/format'
import { CircleCheck, CircleX, MonitorSmartphone } from '@aurora/shared/browser'
import LoginView from './LoginView.vue'

type Phase = 'loading' | 'ready' | 'invalid' | 'approved' | 'denied'

const phase = ref<Phase>('loading')
const userCode = ref('')
const deviceCode = ref('')
const expiresAt = ref('')
const error = ref('')
const busy = ref(false)

onMounted(async () => {
  const query = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
  userCode.value = (query.get('code') ?? '').trim()
  if (!userCode.value) {
    phase.value = 'invalid'
    return
  }
  try {
    const info = await api.deviceInfo(userCode.value)
    deviceCode.value = info.deviceCode
    expiresAt.value = info.expiresAt
    phase.value = 'ready'
  } catch {
    phase.value = 'invalid'
  }
})

async function authorize(approve: boolean): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await api.authorizeDevice(deviceCode.value, approve)
    phase.value = approve ? 'approved' : 'denied'
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      phase.value = 'invalid' // 挑战已过期 / 已消费
    } else if (err instanceof ApiError && err.status === 409) {
      error.value = '该客户端已绑定其他账户的有效令牌，无法授权到当前账户'
    } else {
      error.value = err instanceof Error ? err.message : '操作失败，请稍后重试'
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="device-wrap" data-panel="device">
    <div class="device-card">
      <template v-if="phase === 'loading'">
        <div class="center"><span class="spinner" aria-label="正在加载" /></div>
      </template>

      <template v-else-if="phase === 'invalid'">
        <p class="ed-eyebrow device-kicker">Device Authorization</p>
        <h1 class="device-title">链接无效</h1>
        <p class="device-desc">
          没有找到对应的登录请求 —— 确认码可能已过期或已被使用。请回到 Aurora
          客户端重新发起「登录账户」。
        </p>
        <a class="link" href="#/">返回控制台</a>
      </template>

      <template v-else-if="phase === 'approved'">
        <span class="device-mark ok" aria-hidden="true">
          <CircleCheck :size="24" :stroke-width="1.8" />
        </span>
        <p class="ed-eyebrow device-kicker">Device Authorization</p>
        <h1 class="device-title">已确认登录</h1>
        <p class="device-desc">
          客户端「{{ userCode }}」的登录请求已批准，几秒内它会自动登录你的账户。本页可以关闭。
        </p>
        <a class="link" href="#/">返回控制台</a>
      </template>

      <template v-else-if="phase === 'denied'">
        <span class="device-mark danger" aria-hidden="true">
          <CircleX :size="24" :stroke-width="1.8" />
        </span>
        <p class="ed-eyebrow device-kicker">Device Authorization</p>
        <h1 class="device-title">已拒绝</h1>
        <p class="device-desc">
          你已拒绝该客户端的登录请求，客户端不会登录任何账户。本页可以关闭。
        </p>
        <a class="link" href="#/">返回控制台</a>
      </template>

      <template v-else>
        <span class="device-mark" aria-hidden="true">
          <MonitorSmartphone :size="22" :stroke-width="1.7" />
        </span>
        <p class="ed-eyebrow device-kicker">Device Authorization</p>
        <h1 class="device-title">确认客户端登录</h1>
        <p class="device-desc">
          有一台 Aurora 客户端请求登录你的账户。请核对客户端屏幕上的确认码：
        </p>

        <div class="device-columns">
          <section class="device-col">
            <p class="col-label ed-eyebrow">客户端</p>
            <p class="device-code" data-field="device.code">{{ userCode }}</p>
            <p class="device-meta">确认码 {{ formatTime(expiresAt) }} 前有效</p>
          </section>

          <section class="device-col">
            <p class="col-label ed-eyebrow">账号</p>
            <template v-if="currentUser">
              <p class="account-name">{{ currentUser.username }}</p>
              <p class="device-meta">{{ currentUser.role === 'admin' ? '管理员' : '普通用户' }}</p>
            </template>
            <template v-else>
              <p class="account-name account-name--muted">未登录</p>
              <p class="device-meta">登录后继续确认</p>
            </template>
          </section>
        </div>

        <p v-if="error" class="device-error">{{ error }}</p>

        <template v-if="currentUser">
          <div class="device-actions">
            <button
              class="btn-ghost"
              type="button"
              :disabled="busy"
              data-action="device.reject"
              @click="authorize(false)"
            >
              {{ busy ? '处理中…' : '拒绝' }}
            </button>
            <button
              class="btn-primary"
              type="button"
              :disabled="busy"
              data-action="device.approve"
              @click="authorize(true)"
            >
              确认登录此客户端
            </button>
          </div>
        </template>
        <template v-else>
          <p class="device-hint">先登录（或注册）账户，登录后继续确认：</p>
          <LoginView embedded />
        </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
.device-wrap {
  display: grid;
  place-items: center;
  padding: var(--space-7) var(--space-4);
  flex: 1 1 auto;
}

.device-card {
  display: grid;
  gap: 14px;
  width: min(660px, 100%);
  padding: clamp(24px, 3.4vw, 40px);
  border: 1px solid var(--ed-rule-strong);
  border-top: 2px solid var(--center-signal);
  border-radius: 2px;
  background: var(--center-auth-panel);
  box-shadow: var(--shadow-2);
}

.center {
  display: grid;
  place-items: center;
  padding: var(--space-5);
}

.device-mark {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: var(--fill-1);
  color: var(--text-secondary);
}

.device-mark.ok {
  border-color: transparent;
  background: var(--ok-fill);
  color: var(--ok-text);
}

.device-mark.danger {
  border-color: transparent;
  background: var(--danger-fill);
  color: var(--danger-text);
}

.device-kicker {
  margin: 0;
}

.device-title {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(26px, 3.2vw, 34px);
  font-weight: 500;
  letter-spacing: -0.02em;
  line-height: 1.15;
}

.device-desc,
.device-hint {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.8;
}

.device-columns {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  margin-top: 4px;
  border-top: 1px solid var(--ed-rule-strong);
  border-bottom: 1px solid var(--ed-rule-strong);
}

.device-col {
  display: grid;
  gap: 6px;
  align-content: start;
  padding: 16px 0;
}

.device-col + .device-col {
  padding-left: clamp(16px, 2.4vw, 26px);
  border-left: 1px solid var(--ed-rule);
}

.col-label {
  margin: 0;
}

.device-code {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(27px, 4.4vw, 36px);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.1em;
  line-height: 1.15;
  word-break: break-all;
}

.account-name {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(18px, 2.2vw, 22px);
  font-weight: 600;
  line-height: 1.2;
  overflow-wrap: anywhere;
}

.account-name--muted {
  color: var(--text-muted);
}

.device-meta {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.7;
}

.device-error {
  margin: 0;
  padding-left: 10px;
  border-left: 2px solid var(--danger-text);
  color: var(--danger-text);
  font-size: var(--text-sm);
  line-height: 1.6;
}

.device-actions {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
  margin-top: 2px;
}

.btn-primary,
.btn-ghost {
  min-height: var(--control-h-md);
  padding: 0 var(--space-4);
  border-radius: 2px;
  font-size: var(--text-sm);
  font-weight: 600;
  letter-spacing: 0.02em;
  cursor: pointer;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast),
    transform var(--dur-press) var(--ease-standard);
}

.btn-primary {
  border: 1px solid transparent;
  background: var(--center-signal);
  color: var(--center-signal-ink);
}

.btn-primary:hover:not(:disabled) {
  background: var(--center-signal-hover);
  transform: translateY(-1px);
}

.btn-ghost {
  border: 1px solid var(--ed-rule-strong);
  background: transparent;
  color: var(--text-secondary);
  font-weight: 400;
}

.btn-ghost:hover:not(:disabled) {
  border-color: var(--text-secondary);
  background: var(--fill-1);
  color: var(--text-primary);
}

.btn-primary:disabled,
.btn-ghost:disabled {
  opacity: 0.6;
  cursor: default;
}

.link {
  justify-self: start;
  display: inline-flex;
  align-items: center;
  min-height: var(--control-h-sm);
  color: var(--center-signal);
  font-size: var(--text-sm);
  text-decoration: none;
  text-underline-offset: 4px;
}

.link:hover {
  text-decoration: underline;
}

@media (max-width: 560px) {
  .device-columns {
    grid-template-columns: minmax(0, 1fr);
  }

  .device-col + .device-col {
    padding-left: 0;
    border-left: 0;
    border-top: 1px solid var(--ed-rule);
  }

  .device-actions {
    flex-direction: column-reverse;
  }

  .btn-primary,
  .btn-ghost {
    width: 100%;
  }
}
</style>
