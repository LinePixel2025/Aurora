<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { api } from '../lib/api'
import { navigate, route } from '../router'
import { currentUser } from '../state'

const lineWeb = ref<{ enabled: boolean; linked: boolean }>()
const password = ref('')
const busy = ref(true)
const message = ref('')

async function bind(): Promise<void> {
  if (busy.value || !password.value) return
  busy.value = true
  message.value = ''
  try {
    const { url } = await api.startLineWeb({ kind: 'bind', password: password.value })
    password.value = ''
    window.location.assign(url)
  } catch (err) {
    message.value = err instanceof Error ? err.message : '暂时无法绑定，请重试'
    busy.value = false
  }
}

onMounted(async () => {
  if (route.value.query.get('lineweb') === 'complete') {
    navigate('account')
    try {
      await api.completeLineWeb<{ linked: true }>()
      message.value = 'LineWeb 绑定成功'
    } catch (err) {
      message.value = err instanceof Error ? err.message : '暂时无法绑定，请重试'
    }
  }
  try {
    lineWeb.value = await api.lineWebStatus()
  } catch {
    message.value ||= '暂时无法加载绑定状态，请刷新后重试'
  } finally {
    busy.value = false
  }
})
</script>

<template>
  <section class="account-view" data-panel="account">
    <h1>{{ currentUser?.username }}</h1>
    <section class="lineweb-card" aria-labelledby="account-lineweb-heading">
      <h2 id="account-lineweb-heading">LineWeb 统一登录</h2>
      <p v-if="lineWeb?.linked">已绑定，可使用 LineWeb 登录此账号。</p>
      <p v-else-if="lineWeb && !lineWeb.enabled">当前服务器未启用 LineWeb 登录。</p>
      <form v-else-if="lineWeb?.enabled" @submit.prevent="bind">
        <p>输入当前 Center 密码，再前往 LineWeb 确认绑定。</p>
        <label class="field">
          <span>当前密码</span>
          <input
            v-model="password"
            class="account-password"
            type="password"
            autocomplete="current-password"
            required
            data-field="account.password"
          />
        </label>
        <button
          class="account-bind"
          type="submit"
          :disabled="busy"
          data-action="account.bind-lineweb"
        >
          绑定 LineWeb
        </button>
      </form>
      <p v-if="message" role="status">{{ message }}</p>
    </section>
  </section>
</template>

<style scoped>
.account-view {
  display: grid;
  justify-items: start;
  gap: var(--space-4);
  padding: var(--space-5);
}

.account-view h1,
.lineweb-card h2,
.lineweb-card p {
  margin: 0;
}

.lineweb-card {
  display: grid;
  gap: var(--space-3);
  width: min(100%, 480px);
  padding: var(--space-5);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-raised);
}

.lineweb-card h2 {
  font-size: var(--text-lg);
}

.lineweb-card p {
  color: var(--text-muted);
}

.lineweb-card form {
  display: grid;
  justify-items: start;
  gap: var(--space-3);
}

.lineweb-card .field {
  display: grid;
  gap: var(--space-2);
  width: 100%;
}

.account-password,
.account-bind {
  min-height: var(--control-h-md);
  padding: 0 12px;
  border: 1px solid var(--ed-rule-strong);
  border-radius: 2px;
  font: inherit;
}

.account-password {
  background: var(--bg-base);
  color: var(--text-primary);
}

.account-bind {
  border-color: transparent;
  background: var(--center-signal);
  color: var(--center-signal-ink);
  cursor: pointer;
}

.account-bind:hover:not(:disabled) {
  background: var(--center-signal-hover);
}

.account-bind:disabled {
  opacity: 0.6;
  cursor: default;
}
</style>
