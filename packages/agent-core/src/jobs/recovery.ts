/**
 * 重启恢复核对（docs/06 §4.1.1，阶段 03 T03.4）。
 *
 * 进程异常退出后：
 * - `jobs/<sessionId>.json` 里遗留的 `running` 任务不能继续「假装在跑」，也不能静默丢失；
 * - 每个任务有独立的副作用日志（`effect-log.ts`）：据此判断哪些步骤可以自动补投影、
 *   哪些必须停在「待核对（needs-reconcile）」；
 * - 会话历史里已经落盘的 assistant(tool_calls) 若缺少对应 tool 结果，必须补齐一一对应，
 *   否则下一次请求会因配对不完整被服务端 400。
 *
 * 本文件是纯函数集合：输入 job、会话消息、效果日志读取结果，输出「需要做什么」，
 * 真正写盘由 `AgentHost` 执行。**不自动续跑、不恢复授权、不覆盖第三方修改。**
 */
import type { AgentJob } from '@aurora/shared'
import type { EffectLogReadResult } from './effect-log.js'
import type { EffectStepRef } from './effects.js'
import type { StoredMessage, StoredToolCall } from '../session/types.js'

export type RecoveryAction =
  /** 可以按日志补记工具消息 / job 步骤（不重复执行） */
  | {
      kind: 'project'
      jobId: string
      callId: string
      tool: string
      ok: boolean
      /** 逻辑步骤身份（恢复补投影与效果日志的 projection 记录共用） */
      ref: EffectStepRef
      attempt: number
      /** 补写的工具结果文本（只来自日志确认结果，不编造外部成功） */
      content: string
    }
  /** 转成 paused + pendingReason='needs-reconcile'，等待人工核对 */
  | {
      kind: 'pause'
      jobId: string
      pendingReason: 'needs-reconcile'
      reason: string
    }

export interface RecoveryPlan {
  jobId: string
  actions: RecoveryAction[]
  /** 仍需人工核对的具体步骤（工具 + callId），用于提示与诊断 */
  reconcileSteps: Array<{ callId: string; tool: string; reason: string }>
  /** 可按日志补投影的步骤数 */
  projected: number
}

export interface RecoveryInput {
  job: AgentJob
  /** 该会话当前已持久化的消息（读取顺序） */
  messages: readonly StoredMessage[]
  /** 该 job 的副作用日志读取结果；不存在时 undefined（旧版无日志 job） */
  effects?: EffectLogReadResult
}

/**
 * 规划一个遗留 `running` 任务的恢复动作。
 *
 * 口径：
 * - 任务当前不处于 `running`：什么都不做（已完成 / 中止 / 已暂停）。
 * - 日志不存在（旧版无日志）、损坏（`recoveryAllowed=false` / corruption）：直接转待核对，
 *   不补投影、不执行。
 * - 已记结果（或已核对）且会话历史里有对应 assistant 调用、但缺 tool 结果的步骤：
 *   按逻辑步骤补一条 tool 投影，不重复执行。
 * - 已开始但无结果 / 待核对 / 仅意图未启动：列入待核对，不自动继续、不补「成功」。
 * - 无论是否可补投影，遗留的 `running` 任务最终都转成可见暂停（不自动续跑）。
 */
export function planJobRecovery(input: RecoveryInput): RecoveryPlan {
  const { job, messages, effects } = input
  if (job.status !== 'running') {
    return { jobId: job.id, actions: [], reconcileSteps: [], projected: 0 }
  }

  const unresolved = collectUnresolvedToolCalls(messages)
  const callsById = new Map(collectAssistantToolCalls(messages).map((call) => [call.id, call]))
  const existingToolResults = collectToolResultIds(messages)
  const pause = (reason: string): RecoveryAction => ({
    kind: 'pause',
    jobId: job.id,
    pendingReason: 'needs-reconcile',
    reason,
  })

  // 旧版无日志：不能证明任何步骤是否发生 → 待核对
  if (effects === undefined || !effects.exists) {
    return {
      jobId: job.id,
      actions: [pause('no-effect-log')],
      reconcileSteps: unresolved.map((call) => ({
        callId: call.id,
        tool: call.name,
        reason: 'no-effect-log',
      })),
      projected: 0,
    }
  }

  // 日志损坏：停止恢复，转待核对
  if (!effects.recoveryAllowed || effects.corruption !== undefined) {
    return {
      jobId: job.id,
      actions: [pause(`effect-log-corrupt:${effects.corruption?.kind ?? 'invalid'}`)],
      reconcileSteps: unresolved.map((call) => ({
        callId: call.id,
        tool: call.name,
        reason: 'effect-log-corrupt',
      })),
      projected: 0,
    }
  }

  const actions: RecoveryAction[] = []
  const reconcileSteps: Array<{ callId: string; tool: string; reason: string }> = []
  const steps = Object.values(effects.state.steps).filter((step) => step.ref.jobId === job.id)
  let projected = 0

  for (const step of steps) {
    const callId = step.ref.callId
    const call = callsById.get(callId)
    if (step.status === 'result' || step.status === 'verified') {
      if (step.projectedToolMessageId !== undefined) continue
      if (existingToolResults.has(callId)) continue
      if (call === undefined) {
        // 日志称有结果，但会话历史没有这条 assistant 调用：无法配对，必须人工核对
        reconcileSteps.push({ callId, tool: step.tool, reason: 'missing-tool-call' })
        continue
      }
      const ok = step.result?.ok === true
      actions.push({
        kind: 'project',
        jobId: job.id,
        callId,
        tool: step.tool,
        ok,
        ref: step.ref,
        attempt: step.attempt,
        content: ok
          ? `工具 "${step.tool}" 之前的执行结果已由副作用日志确认（未重复执行）。`
          : `工具 "${step.tool}" 之前的执行失败，已由副作用日志确认（未重复执行）。`,
      })
      projected += 1
      continue
    }
    if (step.status === 'started' || step.status === 'needs-reconcile') {
      reconcileSteps.push({
        callId,
        tool: step.tool,
        reason: step.status === 'started' ? 'started-without-result' : 'needs-reconcile',
      })
      continue
    }
    // intent / snapshot（仅确认意图，未开始）或差点未启动：需要重新授权，不能自动续跑
    reconcileSteps.push({ callId, tool: step.tool, reason: 'not-started' })
  }

  // 会话历史里仍缺 tool 结果的调用：日志里没有已确认结果的，一律列入待核对
  for (const call of unresolved) {
    if (reconcileSteps.some((item) => item.callId === call.id)) continue
    const known = steps.find((step) => step.ref.callId === call.id)
    if (known !== undefined && (known.status === 'result' || known.status === 'verified')) continue
    reconcileSteps.push({ callId: call.id, tool: call.name, reason: 'unconfirmed-tool-call' })
  }

  // 无论是否有可补投影的步骤，遗留任务都转为可见暂停：
  // - 有未核对步骤 → 待核对；
  // - 只有可确认的已结果步骤 → 补投影后暂停，等待用户决定是否继续（不自动续跑）。
  const reason =
    reconcileSteps.length > 0
      ? (reconcileSteps.find(
          (item) =>
            item.reason === 'started-without-result' || item.reason === 'unconfirmed-tool-call',
        )?.reason ??
        reconcileSteps[0]?.reason ??
        'unconfirmed')
      : projected > 0
        ? 'interrupted-with-projected-results'
        : 'interrupted'
  actions.push(pause(reason))

  return { jobId: job.id, actions, reconcileSteps, projected }
}

/** 会话历史里所有 assistant 发起过的工具调用（含已结算）。 */
export function collectAssistantToolCalls(messages: readonly StoredMessage[]): StoredToolCall[] {
  const calls: StoredToolCall[] = []
  for (const message of messages) {
    if (message.role !== 'assistant' || message.toolCalls === undefined) continue
    calls.push(...message.toolCalls)
  }
  return calls
}

/** 会话历史里缺对应 tool 结果的工具调用（无论卡片状态是 running 还是已结算）。 */
export function collectUnresolvedToolCalls(messages: readonly StoredMessage[]): StoredToolCall[] {
  const results = collectToolResultIds(messages)
  return collectAssistantToolCalls(messages).filter((call) => !results.has(call.id))
}

/** 已有 tool 结果消息的 toolCallId 集合。 */
export function collectToolResultIds(messages: readonly StoredMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.role === 'tool' && typeof message.toolCallId === 'string') {
      ids.add(message.toolCallId)
    }
  }
  return ids
}
