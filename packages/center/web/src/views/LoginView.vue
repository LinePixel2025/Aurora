<script setup lang="ts">
/**
 * 登录 / 注册卡片（docs/12 §3）。
 *
 * `embedded` 为真时去掉页级标题与外壳，供设备授权页内嵌（docs/12 §4.3：未登录先登录）。
 * 注册成功即登录（服务器返回与 login 同形状）；注册关闭时服务器回 403 + 提示码，
 * 这里翻译成一句人话。
 */
import { ref } from 'vue'
import { login, register } from '../state'
import { ArrowRight, BookOpenText, MonitorSmartphone, ShieldCheck } from '@aurora/shared/browser'

const props = defineProps<{ embedded?: boolean }>()

const mode = ref<'login' | 'register'>('login')
const username = ref('')
const password = ref('')
const confirm = ref('')
const error = ref('')
const busy = ref(false)

function describeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  if (raw.includes('E_REGISTRATION_DISABLED')) return '注册已关闭，请联系管理员创建账户'
  return raw
}

async function submit(): Promise<void> {
  if (busy.value) return
  if (username.value.trim() === '' || password.value === '') {
    error.value = '请输入用户名与密码'
    return
  }
  if (mode.value === 'register') {
    if (password.value.length < 6) {
      error.value = '密码至少 6 位'
      return
    }
    if (password.value !== confirm.value) {
      error.value = '两次输入的密码不一致'
      return
    }
  }
  busy.value = true
  error.value = ''
  try {
    if (mode.value === 'login') {
      await login(username.value.trim(), password.value)
    } else {
      await register(username.value.trim(), password.value)
    }
  } catch (err) {
    error.value = err instanceof Error ? describeError(err) : '操作失败，请稍后重试'
  } finally {
    busy.value = false
  }
}

function switchMode(): void {
  mode.value = mode.value === 'login' ? 'register' : 'login'
  error.value = ''
}
</script>

<template>
  <div class="login-wrap" :class="{ embedded: props.embedded }" data-panel="login">
    <section v-if="!props.embedded" class="login-intro">
      <p class="login-kicker ed-eyebrow">Vol. 01 · Aurora Control Plane</p>
      <h1>把设备状态、远程会话与自动化放在一张工作台上。</h1>
      <p class="login-lede">
        Center 只负责建立通道。真实文件、终端与项目边界仍在每一台装有 Aurora 的 Windows
        客户端上执行。
      </p>

      <ol class="login-points">
        <li>
          <span class="point-no ed-folio">01</span>
          <MonitorSmartphone :size="17" :stroke-width="1.7" aria-hidden="true" />
          <span>远程查看在线设备</span>
        </li>
        <li>
          <span class="point-no ed-folio">02</span>
          <BookOpenText :size="17" :stroke-width="1.7" aria-hidden="true" />
          <span>回放会话过程与结果</span>
        </li>
        <li>
          <span class="point-no ed-folio">03</span>
          <ShieldCheck :size="17" :stroke-width="1.7" aria-hidden="true" />
          <span>白名单配置与敏感确认</span>
        </li>
      </ol>

      <div class="login-device-note">
        <div>
          <p class="device-note-title">有设备授权码？</p>
          <p class="device-note-text">
            确认码由客户端「登录账户」生成并带入链接；确认页没有弹出时，可以在这里重新打开。
          </p>
        </div>
        <a class="device-note-link" href="#/device">
          打开设备确认页
          <ArrowRight :size="14" :stroke-width="1.8" aria-hidden="true" />
        </a>
      </div>
    </section>

    <form class="login-card" @submit.prevent="submit">
      <template v-if="!props.embedded">
        <p class="login-card-kicker ed-eyebrow">Welcome back</p>
        <h2 class="login-title">登录控制台</h2>
      </template>
      <p class="login-sub">
        {{ mode === 'login' ? '使用 Center 账号继续。' : '创建一个新的 Aurora Center 账户。' }}
      </p>

      <label class="field">
        <span class="field-label">用户名</span>
        <input
          v-model="username"
          class="input"
          type="text"
          autocomplete="username"
          placeholder="用户名"
          data-field="login.username"
        />
      </label>

      <label class="field">
        <span class="field-label">密码</span>
        <input
          v-model="password"
          class="input"
          type="password"
          :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
          :placeholder="mode === 'login' ? '密码' : '密码（至少 6 位）'"
          data-field="login.password"
        />
      </label>

      <label v-if="mode === 'register'" class="field">
        <span class="field-label">确认密码</span>
        <input
          v-model="confirm"
          class="input"
          type="password"
          autocomplete="new-password"
          placeholder="再输一次密码"
          data-field="login.confirm"
        />
      </label>

      <p v-if="error" class="login-error" data-field="login.error">{{ error }}</p>

      <button class="btn-primary" type="submit" :disabled="busy" data-action="login.submit">
        {{ busy ? '请稍候…' : mode === 'login' ? '登录' : '注册并登录' }}
      </button>

      <button class="btn-mode" type="button" data-action="login.switch-mode" @click="switchMode">
        {{ mode === 'login' ? '没有账户？注册一个' : '已有账户？返回登录' }}
      </button>

      <p v-if="!props.embedded" class="login-folio ed-folio">Aurora Center · Windows</p>
    </form>
  </div>
</template>

<style scoped>
.login-wrap {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(360px, 0.9fr);
  gap: clamp(44px, 7vw, 128px);
  align-items: center;
  min-height: calc(100vh - 64px);
  padding: clamp(52px, 7vw, 104px) clamp(20px, 6vw, 96px);
  background: var(--center-hero-bg);
}

.login-wrap.embedded {
  display: block;
  padding: var(--space-4) 0 0;
  min-height: 0;
  background: transparent;
}

.login-intro {
  max-width: 660px;
}

.login-kicker {
  margin: 0;
}

.login-intro h1 {
  margin: 20px 0 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(36px, 4.6vw, 62px);
  font-weight: 500;
  line-height: 1.1;
  letter-spacing: -0.025em;
}

.login-lede {
  max-width: 34em;
  margin: 22px 0 0;
  color: var(--text-secondary);
  font-size: var(--text-base);
  line-height: 1.85;
}

.login-points {
  display: grid;
  margin: 34px 0 0;
  padding: 0;
  border-top: 1px solid var(--ed-rule-strong);
  list-style: none;
}

.login-points li {
  display: grid;
  grid-template-columns: 40px 22px minmax(0, 1fr);
  gap: 12px;
  align-items: center;
  min-height: 52px;
  border-bottom: 1px solid var(--ed-rule);
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.point-no {
  color: var(--center-signal);
  font-size: 12px;
  letter-spacing: 0.08em;
}

.login-points svg {
  color: var(--center-signal);
}

.login-device-note {
  display: grid;
  gap: 10px;
  margin-top: 28px;
  padding: 16px 18px;
  border: 1px solid var(--ed-rule);
  background: var(--center-card);
}

.device-note-title {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 600;
}

.device-note-text {
  margin: 4px 0 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.7;
}

.device-note-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  justify-self: start;
  color: var(--center-signal);
  font-size: var(--text-sm);
  text-decoration: none;
  text-underline-offset: 4px;
}

.device-note-link:hover {
  text-decoration: underline;
}

.login-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: min(400px, 100%);
  justify-self: end;
  padding: clamp(26px, 3.4vw, 40px);
  border: 1px solid var(--ed-rule-strong);
  border-top: 2px solid var(--center-signal);
  border-radius: 2px;
  background: var(--center-auth-panel);
  box-shadow: var(--shadow-2);
}

.login-wrap.embedded .login-card {
  justify-self: stretch;
  width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
}

.login-card-kicker {
  margin: 0;
}

.login-title {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 28px;
  font-weight: 600;
  letter-spacing: -0.02em;
}

.login-sub {
  margin: 0 0 var(--space-1);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.7;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  color: var(--text-muted);
  font-size: 11px;
  letter-spacing: 0.12em;
}

.input {
  height: var(--control-h-md);
  padding: 0 12px;
  border: 1px solid var(--ed-rule-strong);
  border-radius: 2px;
  background: color-mix(in srgb, var(--bg-raised) 72%, transparent);
  color: var(--text-primary);
  font-family: inherit;
  font-size: var(--text-base);
  transition:
    border-color var(--transition-fast),
    box-shadow var(--transition-fast);
}

.input:focus {
  outline: none;
  border-color: var(--center-signal);
  box-shadow: 0 0 0 1px var(--accent-ring);
}

.login-error {
  margin: 0;
  padding-left: 10px;
  border-left: 2px solid var(--danger-text);
  color: var(--danger-text);
  font-size: var(--text-sm);
  line-height: 1.6;
}

.btn-primary {
  height: var(--control-h-md);
  border: none;
  border-radius: 2px;
  background: var(--center-signal);
  color: var(--center-signal-ink);
  font-size: var(--text-base);
  font-weight: 600;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    background var(--transition-fast),
    transform var(--dur-press) var(--ease-standard);
}

.btn-primary:hover:not(:disabled) {
  background: var(--center-signal-hover);
  transform: translateY(-1px);
}

.btn-primary:disabled {
  opacity: 0.6;
  cursor: default;
}

.btn-mode {
  min-height: var(--control-h-sm);
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  cursor: pointer;
  transition: color var(--transition-fast);
}

.btn-mode:hover {
  color: var(--text-primary);
  text-decoration: underline;
  text-underline-offset: 4px;
}

.login-folio {
  margin: 4px 0 0;
  color: var(--text-muted);
  font-size: 10px;
  letter-spacing: 0.2em;
  text-align: center;
}

@media (max-width: 480px) {
  .input,
  .btn-primary {
    min-height: var(--hit-target);
  }
}

@media (max-width: 900px) {
  .login-wrap {
    grid-template-columns: minmax(0, 1fr);
    min-height: auto;
    padding-block: clamp(40px, 8vw, 64px);
  }

  .login-intro {
    display: none;
  }

  .login-card {
    justify-self: center;
  }
}
</style>
