<script setup lang="ts">
/**
 * 任务（Job）状态卡：一条长任务在会话流里的当前状态（docs/06 §4.1）。
 *
 * 长任务可能因「轮次用尽」（v34 起只剩这一种，且是内核的防失控上限）而暂停，
 * 也可能被用户取消 —— 这些都不体现在正文里，只有这张卡说得清：跑到第几轮、
 * 花了多少 token、做过多少步、为什么停下、最近一步是什么。
 *
 * 阶段 03 T03.6（docs/12 §6.6）起，暂停任务在**对端声明 `resumeJob` 能力**时可由网页
 * 发起受限续跑（`session.resumeJob`，走桌面与本地 IPC 共用的原子续跑服务）；无能力 /
 * 断线 / 待核对 / 会话运行中一律只给「回桌面处理」的提示，不渲染按钮。旧客户端 /
 * 旧网页仍按原有状态只读展示，不崩溃。
 */
import { computed, ref } from 'vue'
import type { ClientStatus, JobSummary } from '@aurora/shared'
import { jobStatusLabel, pendingReasonLabel } from '../../lib/format'
import { remoteResumeState } from '../../lib/job-resume'
import { resumeRemoteJob, showNotice, wsStatus, type SessionState } from '../../state'

const props = defineProps<{
  job: JobSummary
  /** 所属客户端 / 会话（远程续跑命令与提示文案需要；旧调用 / 历史回放可能不带） */
  clientId?: string
  sessionId?: string
  /** 所属会话状态（续跑成功后把新的 agentRequestId 记回会话） */
  session?: SessionState
  /** 对端最近一次状态快照（能力位 / 远程总闸从这里读） */
  status?: ClientStatus | null
  /** 对端是否在线（缺省 = 在线，兼容旧调用） */
  online?: boolean
  /** 会话当前是否正在运行（运行中不提供续跑，避免与已开始的请求打架） */
  sessionRunning?: boolean
}>()

/** 状态色调：结果态（完成 / 出错）用语义色，过程态（排队 / 运行 / 暂停）保持克制 */
const TONES: Record<string, string> = {
  queued: 'idle',
  running: 'running',
  paused: 'paused',
  done: 'done',
  error: 'error',
  aborted: 'muted',
}

const tone = computed(() => TONES[props.job.status] ?? 'idle')

/** 本页签是否已与 Center 断开（断线时不能把失败当成"任务状态变了"） */
const disconnected = computed(() => wsStatus.value !== 'open')

/** 续跑可用性（纯判定在 `lib/job-resume.ts`，单测覆盖） */
const resumeState = computed(() => {
  if (disconnected.value) {
    return { canResume: false, hint: '与 Center 的连接已断开，请恢复连接或回桌面继续' }
  }
  if (props.sessionRunning === true) {
    return { canResume: false, hint: '会话正在运行，请等待当前请求结束后再续跑' }
  }
  return remoteResumeState({
    job: props.job,
    status: props.status ?? null,
    online: props.online !== false,
  })
})

/** 暂停任务才展示续跑区（hint / 按钮）；其余状态维持只读卡 */
const showResumeArea = computed(() => props.job.status === 'paused')

const resuming = ref(false)

async function onResume(): Promise<void> {
  if (!resumeState.value.canResume || resuming.value) return
  const clientId = props.clientId ?? ''
  const sessionId = props.sessionId ?? ''
  if (clientId === '' || sessionId === '') {
    showNotice('远程续跑缺少会话信息，请回桌面处理')
    return
  }
  resuming.value = true
  try {
    const ok = await resumeRemoteJob(
      { clientId, sessionId, ...(props.session === undefined ? {} : { session: props.session }) },
      props.job.id,
    )
    // 成功时保持「正在续跑…」等桌面推回新的 job（running）；失败 / 不可续跑时恢复按钮
    if (!ok) resuming.value = false
  } catch {
    resuming.value = false
  }
}
</script>

<template>
  <article class="job-card" data-field="chat.job-card">
    <header class="head">
      <span class="title">任务清单</span>
      <span class="chip" :class="`tone-${tone}`" data-field="chat.job-status">
        {{ jobStatusLabel(job.status) }}
      </span>
      <span v-if="job.pendingReason" class="chip tone-paused">
        {{ pendingReasonLabel(job.pendingReason) }}
      </span>
    </header>

    <div class="meta">
      <span>第 {{ job.round }} / {{ job.maxRounds }} 轮</span>
      <span>Token {{ job.usedTokens }}</span>
      <span>已执行 {{ job.stepCount }} 步</span>
    </div>

    <p v-if="(job.lastStep ?? '') !== ''" class="last-step">
      第 {{ job.round }} 轮 · {{ job.lastStep }}
    </p>
    <p v-if="(job.error ?? '') !== ''" class="error">{{ job.error }}</p>

    <div v-if="showResumeArea" class="resume-row" data-field="chat.job-resume-area">
      <button
        v-if="resumeState.canResume"
        type="button"
        class="resume-btn"
        data-action="chat.job-resume"
        :disabled="resuming || disconnected"
        :title="resuming ? '正在请求桌面续跑…' : '由桌面端继续这条暂停的任务'"
        @click="onResume()"
      >
        {{ resuming ? '正在续跑…' : '继续' }}
      </button>
      <p v-else class="resume-hint" data-field="chat.job-resume-hint">
        {{ resumeState.hint }}
      </p>
    </div>
  </article>
</template>

<style scoped>
.job-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: var(--ed-paper);
}

.head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-2);
  min-width: 0;
  padding-bottom: var(--space-1);
  border-bottom: 1px solid var(--ed-rule);
}

.title {
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

/* 状态 = 细线小签：底色一律透明，靠字色与描边分档（纸面上不铺彩色块） */
.chip {
  flex: 0 0 auto;
  padding: 0 6px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 16px;
}

/* 进行中 = 朱砂；暂停 = 待跟进；完成 / 出错 = 结果语义色；中止 = 中性 */
.tone-running {
  border-color: color-mix(in srgb, var(--ed-accent) 45%, transparent);
  color: var(--accent-text);
}

.tone-paused {
  border-color: color-mix(in srgb, var(--status-unread) 45%, transparent);
  color: var(--status-unread);
}

.tone-done {
  border-color: color-mix(in srgb, var(--status-ok) 45%, transparent);
  color: var(--status-ok);
}

.tone-error {
  border-color: var(--danger-border);
  color: var(--status-error);
}

.tone-muted,
.tone-idle {
  color: var(--text-muted);
}

.meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-1) var(--space-2);
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-variant-numeric: var(--num-tabular);
}

/* 三格账目之间的细竖线（页脚统计的排法） */
.meta span + span {
  padding-left: var(--space-3);
  border-left: 1px solid var(--ed-rule);
}

.last-step {
  margin: 0;
  padding-left: var(--space-3);
  border-left: 1px solid var(--ed-rule-strong);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}

.error {
  margin: 0;
  padding-left: var(--space-3);
  border-left: 1px solid var(--danger-border);
  color: var(--error-text);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}

/* 续跑区：暂停任务才有的操作行；不可续跑时只留一句回桌面的提示 */
.resume-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-top: var(--space-1);
  border-top: 1px solid var(--ed-rule);
}

.resume-btn {
  flex: 0 0 auto;
  padding: 3px 12px;
  border: 1px solid var(--ed-rule-strong);
  border-radius: 2px;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-xs);
  line-height: 18px;
  cursor: pointer;
}

.resume-btn:hover:not(:disabled) {
  border-color: var(--ed-accent);
  color: var(--accent-text);
}

.resume-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.resume-hint {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
</style>
