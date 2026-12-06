<script setup lang="ts">
/**
 * 敏感工具确认卡（docs/12 §5.1）。
 *
 * 与提问卡同一条待办栏、同款交互语言，两处差异是产品语义：
 * 确认卡倒计时 60s 且**超时按拒绝**；批准 / 拒绝与客户端本地卡先到先得（幂等）。
 * 入参摘要按两行截断展示（不堆全量 JSON，也不给「查看全部」的入口）。
 */
import { computed, ref } from 'vue'
import { motion } from 'motion-v'
import type { ConfirmEntry } from '../../state'
import { resolveConfirm } from '../../state'
import { ShieldAlert } from '@aurora/shared/browser'

const props = defineProps<{
  entry: ConfirmEntry
  /** 剩余毫秒（父级心跳提供；≤0 视为过期） */
  remainingMs: number
}>()

const emit = defineEmits<{ resolved: [] }>()

const busy = ref(false)

const expired = computed(() => props.remainingMs <= 0)
const seconds = computed(() => Math.max(0, Math.ceil(props.remainingMs / 1000)))
const urgent = computed(() => props.remainingMs <= 15_000 && !expired.value)

const inputText = computed(() => {
  const input = props.entry.request.input
  if (input === undefined || input === null) return '（无参数）'
  if (typeof input === 'string') return input
  try {
    return JSON.stringify(input, null, 2) ?? String(input)
  } catch {
    return String(input)
  }
})

async function decide(approved: boolean): Promise<void> {
  if (busy.value || expired.value) return
  busy.value = true
  try {
    await resolveConfirm(props.entry, approved)
  } finally {
    busy.value = false
    emit('resolved')
  }
}
</script>

<template>
  <motion.article
    class="confirm-card"
    :class="{ urgent, expired }"
    :initial="{ opacity: 1, y: 5 }"
    :animate="{ opacity: 1, y: 0 }"
    :transition="{ duration: 0.24, ease: [0.16, 0.84, 0.3, 1] }"
    data-field="chat.confirm-card"
  >
    <header class="head">
      <span class="mark" aria-hidden="true">
        <ShieldAlert :size="12" :stroke-width="1.7" />
      </span>
      <span class="head-text">
        <span class="kind">校样</span>
        <strong class="title">敏感工具执行前需确认</strong>
      </span>
      <span class="badge">会话 {{ entry.sessionId }}</span>
      <span class="grow" />
      <span v-if="expired" class="countdown expired">已过期</span>
      <span v-else class="countdown" :class="{ urgent }">{{ seconds }} 秒后自动拒绝</span>
    </header>

    <p class="intro">
      工具 <span class="mono">{{ entry.request.toolName }}</span> 属于敏感操作 （文件移动 /
      删除、命令执行、MCP 工具等），需要你确认后才会执行。
    </p>

    <pre class="args mono">{{ inputText }}</pre>

    <footer class="foot">
      <span class="hint">与客户端上的确认卡先到先得</span>
      <span class="grow" />
      <button
        type="button"
        class="btn-danger"
        :disabled="busy || expired"
        data-action="chat.confirm-reject"
        @click="decide(false)"
      >
        拒绝
      </button>
      <button
        type="button"
        class="btn-primary"
        :disabled="busy || expired"
        data-action="chat.confirm-approve"
        @click="decide(true)"
      >
        {{ busy ? '处理中…' : '允许一次' }}
      </button>
    </footer>
  </motion.article>
</template>

<style scoped>
.confirm-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  /* 校样批注：纸面 + 警示色左缘（生效中），过期后整卡淡出 */
  border: 1px solid var(--ed-rule);
  border-left: 2px solid var(--danger-border);
  border-radius: 2px;
  background: var(--ed-paper-raised);
}

.confirm-card.urgent {
  border-left-color: var(--status-error);
}

.confirm-card.expired {
  opacity: 0.7;
}

.head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}

.mark {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 19px;
  height: 19px;
  border: 1px solid var(--danger-border);
  border-radius: 2px;
  color: var(--danger-text);
}

.head-text {
  display: inline-flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
  overflow: hidden;
}

.kind {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.22em;
  text-transform: uppercase;
}

.title {
  min-width: 0;
  overflow: hidden;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.badge {
  flex: 0 0 auto;
  padding: 0 6px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: transparent;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
  line-height: 16px;
}

.grow {
  flex: 1 1 auto;
}

.countdown {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-family: var(--font-display);
  font-size: 11.5px;
  font-variant-numeric: var(--num-tabular);
  letter-spacing: 0.02em;
}

.countdown.urgent,
.countdown.expired {
  color: var(--status-error);
}

.intro {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.7;
}

.mono {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-primary);
}

.args {
  margin: 0;
  max-height: 160px;
  overflow: auto;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--ed-rule);
  border-left: 2px solid var(--ed-rule-strong);
  border-radius: 2px;
  background: var(--ed-paper);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: var(--leading-normal);
  white-space: pre-wrap;
  word-break: break-word;
}

.foot {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding-top: var(--space-2);
  border-top: 1px solid var(--ed-rule);
}

.hint {
  color: var(--text-muted);
  font-size: var(--text-xs);
  letter-spacing: 0.01em;
}

.btn-primary,
.btn-danger {
  min-height: var(--control-h-sm);
  padding: 0 var(--space-3);
  border-radius: 2px;
  font-size: var(--text-sm);
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    background var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast);
}

.btn-primary {
  border: 1px solid var(--ed-accent);
  background: var(--ed-accent);
  color: var(--on-accent);
  font-weight: var(--weight-medium);
}

.btn-primary:hover:not(:disabled) {
  border-color: var(--ed-accent-hover);
  background: var(--ed-accent-hover);
}

.btn-danger {
  border: 1px solid var(--ed-rule-strong);
  background: transparent;
  color: var(--text-secondary);
}

.btn-danger:hover:not(:disabled) {
  border-color: var(--danger-border);
  background: transparent;
  color: var(--danger-text);
}

.btn-primary:disabled,
.btn-danger:disabled {
  opacity: 0.45;
  cursor: default;
}

@media (max-width: 720px) {
  .btn-primary,
  .btn-danger {
    min-height: var(--hit-target);
  }
}
</style>
