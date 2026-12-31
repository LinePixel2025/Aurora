/**
 * 副作用账本状态机（docs/06 §4.1.1，阶段 03 T03.1）。
 *
 * 纯逻辑：不碰文件系统、不依赖 Electron；只定义「一条逻辑步骤从意图到核对」的合法迁移，
 * 以及判定同一逻辑步骤能否再次开始的矩阵。追加日志端口（`effect-log.ts`）与循环 / 恢复
 * 路径都消费这里的结果，避免三处各写一套判定。
 *
 * 身份口径：
 * - 逻辑步骤 = `(sessionId, jobId, instructionVersion, round, callId)`；
 * - `attempt`（尝试号）只允许在步骤**尚未开始**前递增（纯读取重试不写效果账本）；
 *   一旦 `started`，任何尝试号变化的记录一律拒绝 —— 已经开始的副作用不得盲重试；
 * - 用户发出新指令会得到新的 `instructionVersion`，因此同样参数可以再次成为新步骤；
 *   同一指令内两次独立调用有不同的模型 `callId`，各自成步，绝不按参数永久去重。
 */
import type { SnapshotRef } from '@aurora/shared'

/** 工具语义（独立于 `sensitivity`，不得由权限档推断可重试性）。 */
export type EffectSemantics = 'read-only' | 'verifiable-write' | 'opaque'

/** 步骤状态：意图 → 快照绑定 → 已开始 → 结果已落盘 → 已核对；或停在待核对。 */
export type EffectStepStatus =
  'intent' | 'snapshot' | 'started' | 'result' | 'verified' | 'needs-reconcile'

/** 一条逻辑步骤的身份。`attempt` 不进身份键：同一逻辑步骤的重试共享同一个键。 */
export interface EffectStepRef {
  sessionId: string
  jobId: string
  instructionVersion: string
  round: number
  callId: string
}

export interface EffectLogRecordBase extends EffectStepRef {
  attempt: number
  /** 可能缺省仅出现在 intent 之后；后续记录必须与步骤上已存的一致。 */
  at: string
}

export interface EffectIntentRecord extends EffectLogRecordBase {
  type: 'intent'
  semantics: EffectSemantics
  tool: string
  toolCallId?: string
  policyGeneration?: number
  /** 目标摘要（脱敏；不得是路径 / 命令原文）。 */
  targetDigest?: string
  /** 预期写后摘要（可核对写入用）。 */
  expectedDigest?: string
}

export interface EffectSnapshotRecord extends EffectLogRecordBase {
  type: 'snapshot'
  /** 写前快照引用 id（绑定实际写入前的文件状态）。 */
  snapshotId: string
  snapshotExists?: boolean
  snapshotDigest?: string
  postDigest?: string
  snapshotBytes?: number
}

export interface EffectStartRecord extends EffectLogRecordBase {
  type: 'start'
}

export interface EffectResultRecord extends EffectLogRecordBase {
  type: 'result'
  ok: boolean
  summaryDigest?: string
  targetDigest?: string
  errorKind?: string
}

export interface EffectVerifyRecord extends EffectLogRecordBase {
  type: 'verify'
  ok: boolean
  targetDigest?: string
}

export interface EffectReconcileRecord extends EffectLogRecordBase {
  type: 'reconcile'
  outcome: 'applied' | 'not-started' | 'unknown'
  targetDigest?: string
}

/** 工具消息 / job 步骤投影记录（恢复时按逻辑步骤只补一次）。 */
export interface EffectProjectionRecord extends EffectLogRecordBase {
  type: 'projection'
  toolMessageId?: string
  stepDone?: boolean
}

export type EffectLogRecord =
  | EffectIntentRecord
  | EffectSnapshotRecord
  | EffectStartRecord
  | EffectResultRecord
  | EffectVerifyRecord
  | EffectReconcileRecord
  | EffectProjectionRecord

export type EffectLogRecordType = EffectLogRecord['type']

export interface EffectStep {
  key: string
  ref: EffectStepRef
  attempt: number
  semantics: EffectSemantics
  tool: string
  status: EffectStepStatus
  policyGeneration?: number
  toolCallId?: string
  targetDigest?: string
  expectedDigest?: string
  snapshotId?: string
  snapshotExists?: boolean
  snapshotDigest?: string
  postDigest?: string
  result?: {
    ok: boolean
    summaryDigest?: string
    targetDigest?: string
    errorKind?: string
  }
  verified?: boolean
  reconciledApplied?: boolean
  /** 已开始但被恢复核对确认为「执行端确定未启动」：重新校验后可再次开始。 */
  reconciledNotStarted?: boolean
  projectedToolMessageId?: string
  projectedStepDone?: boolean
  startedAt?: string
  finalizedAt?: string
  /** 成功接受过的 `start` 次数（重复开始必须被拒绝，因此恒为 0 或 1）。 */
  startedAttempts: number
}

export interface EffectLedgerState {
  steps: Record<string, EffectStep>
}

export type EffectApplyResult =
  | { ok: true; state: EffectLedgerState; duplicate: boolean; step: EffectStep }
  | { ok: false; state: EffectLedgerState; reason: EffectRejectReason; step?: EffectStep }

export type EffectRejectReason =
  | 'invalid-record'
  | 'missing-intent'
  | 'already-started'
  | 'read-only-not-logged'
  | 'attempt-changed-after-start'
  | 'invalid-transition'
  | 'semantics-mismatch'
  | 'snapshot-mismatch'
  | 'already-projected'

const STEP_ID_SEPARATOR = '\u0000'

export function createEffectLedger(): EffectLedgerState {
  return { steps: {} }
}

/** 逻辑步骤键：含会话 / 任务 / 指令版本 / 轮次 / 模型 callId，不含尝试号。 */
export function effectStepKey(ref: EffectStepRef): string {
  return [ref.sessionId, ref.jobId, ref.instructionVersion, String(ref.round), ref.callId].join(
    STEP_ID_SEPARATOR,
  )
}

export function isEffectLogRecord(value: unknown): value is EffectLogRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const types: readonly EffectLogRecordType[] = [
    'intent',
    'snapshot',
    'start',
    'result',
    'verify',
    'reconcile',
    'projection',
  ]
  if (typeof record['type'] !== 'string') return false
  if (!(types as readonly string[]).includes(record['type'])) return false
  for (const field of ['sessionId', 'jobId', 'instructionVersion', 'callId', 'at'] as const) {
    if (typeof record[field] !== 'string' || record[field] === '') return false
  }
  if (typeof record['round'] !== 'number' || !Number.isInteger(record['round'])) return false
  if (record['round'] < 0) return false
  if (typeof record['attempt'] !== 'number' || !Number.isInteger(record['attempt'])) return false
  if (record['attempt'] < 1) return false
  if (record['type'] === 'intent') {
    if (typeof record['tool'] !== 'string' || record['tool'] === '') return false
    if (!isSemantics(record['semantics'])) return false
  }
  if (record['type'] === 'snapshot' && typeof record['snapshotId'] !== 'string') return false
  if (record['type'] === 'result' && typeof record['ok'] !== 'boolean') return false
  if (record['type'] === 'verify' && typeof record['ok'] !== 'boolean') return false
  if (
    record['type'] === 'reconcile' &&
    record['outcome'] !== 'applied' &&
    record['outcome'] !== 'not-started' &&
    record['outcome'] !== 'unknown'
  ) {
    return false
  }
  return true
}

function isSemantics(value: unknown): value is EffectSemantics {
  return value === 'read-only' || value === 'verifiable-write' || value === 'opaque'
}

/**
 * 应用一条日志记录。
 *
 * 纯函数：返回新状态（不修改传入的 `state`）；同一逻辑步骤的重复意图 / 重复结果 /
 * 重复核对 / 重复投影按幂等处理（`duplicate: true`），**重复 `start` 永远拒绝**。
 */
export function applyEffectRecord(
  state: EffectLedgerState,
  record: EffectLogRecord,
): EffectApplyResult {
  if (!isEffectLogRecord(record)) {
    return { ok: false, state, reason: 'invalid-record' }
  }
  const key = effectStepKey(record)
  const existing = state.steps[key]
  const base = {
    ...state,
    steps: { ...state.steps },
  }

  if (existing === undefined) {
    if (record.type !== 'intent') {
      return { ok: false, state, reason: 'missing-intent' }
    }
    if (record.semantics === 'read-only') {
      return { ok: false, state, reason: 'read-only-not-logged' }
    }
    const step = createStepFromIntent(key, record)
    base.steps[key] = step
    return { ok: true, state: base, duplicate: false, step }
  }

  // 尝试号在步骤开始后不得变化（T03.1 的反例：同一逻辑步骤不能凭新尝试号再来一遍）
  if (
    (existing.status === 'started' ||
      existing.status === 'result' ||
      existing.status === 'verified' ||
      existing.status === 'needs-reconcile') &&
    record.attempt !== existing.attempt
  ) {
    return { ok: false, state, reason: 'attempt-changed-after-start', step: existing }
  }

  switch (record.type) {
    case 'intent': {
      if (record.semantics === 'read-only') {
        return { ok: false, state, reason: 'read-only-not-logged', step: existing }
      }
      if (record.semantics !== existing.semantics) {
        return { ok: false, state, reason: 'semantics-mismatch', step: existing }
      }
      if (record.tool !== existing.tool) {
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      if (existing.status === 'intent' && record.attempt !== existing.attempt) {
        // 尚未开始：允许提高尝试号（副作用开始前的一次重试）
        if (record.attempt < existing.attempt) {
          return { ok: false, state, reason: 'invalid-transition', step: existing }
        }
        const next: EffectStep = {
          ...existing,
          attempt: record.attempt,
          ...(record.policyGeneration === undefined
            ? {}
            : { policyGeneration: record.policyGeneration }),
          ...(record.targetDigest === undefined ? {} : { targetDigest: record.targetDigest }),
          ...(record.expectedDigest === undefined ? {} : { expectedDigest: record.expectedDigest }),
          ...(record.toolCallId === undefined ? {} : { toolCallId: record.toolCallId }),
        }
        base.steps[key] = next
        return { ok: true, state: base, duplicate: false, step: next }
      }
      // 同尝试号重复意图：幂等（恢复 / 重放时可能出现）
      if (record.attempt === existing.attempt) {
        return { ok: true, state, duplicate: true, step: existing }
      }
      return { ok: false, state, reason: 'invalid-transition', step: existing }
    }

    case 'snapshot': {
      if (existing.semantics === 'read-only') {
        return { ok: false, state, reason: 'read-only-not-logged', step: existing }
      }
      if (record.attempt !== existing.attempt) {
        return { ok: false, state, reason: 'attempt-changed-after-start', step: existing }
      }
      if (existing.status !== 'intent' && existing.status !== 'snapshot') {
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      if (existing.snapshotId !== undefined && existing.snapshotId !== record.snapshotId) {
        return { ok: false, state, reason: 'snapshot-mismatch', step: existing }
      }
      if (existing.status === 'snapshot' && existing.snapshotId === record.snapshotId) {
        return { ok: true, state, duplicate: true, step: existing }
      }
      const next: EffectStep = {
        ...existing,
        status: 'snapshot',
        snapshotId: record.snapshotId,
        ...(record.postDigest ? { postDigest: record.postDigest } : {}),
        ...(record.snapshotExists === undefined ? {} : { snapshotExists: record.snapshotExists }),
        ...(record.snapshotDigest === undefined ? {} : { snapshotDigest: record.snapshotDigest }),
      }
      base.steps[key] = next
      return { ok: true, state: base, duplicate: false, step: next }
    }

    case 'start': {
      if (existing.semantics === 'read-only') {
        return { ok: false, state, reason: 'read-only-not-logged', step: existing }
      }
      if (existing.status === 'intent' || existing.status === 'snapshot') {
        if (record.attempt !== existing.attempt) {
          return { ok: false, state, reason: 'attempt-changed-after-start', step: existing }
        }
        const next: EffectStep = {
          ...existing,
          status: 'started',
          startedAttempts: existing.startedAttempts + 1,
          startedAt: record.at,
        }
        delete next.reconciledNotStarted
        base.steps[key] = next
        return { ok: true, state: base, duplicate: false, step: next }
      }
      return { ok: false, state, reason: 'already-started', step: existing }
    }

    case 'result': {
      if (record.attempt !== existing.attempt) {
        return { ok: false, state, reason: 'attempt-changed-after-start', step: existing }
      }
      if (existing.status === 'result' || existing.status === 'verified') {
        if (
          existing.result !== undefined &&
          existing.result.ok === record.ok &&
          existing.result.summaryDigest === record.summaryDigest &&
          existing.result.targetDigest === record.targetDigest &&
          existing.result.errorKind === record.errorKind
        ) {
          return { ok: true, state, duplicate: true, step: existing }
        }
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      if (existing.status !== 'started') {
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      const next: EffectStep = {
        ...existing,
        status: 'result',
        finalizedAt: record.at,
        result: {
          ok: record.ok,
          ...(record.summaryDigest === undefined ? {} : { summaryDigest: record.summaryDigest }),
          ...(record.targetDigest === undefined ? {} : { targetDigest: record.targetDigest }),
          ...(record.errorKind === undefined ? {} : { errorKind: record.errorKind }),
        },
      }
      base.steps[key] = next
      return { ok: true, state: base, duplicate: false, step: next }
    }

    case 'verify': {
      if (record.attempt !== existing.attempt) {
        return { ok: false, state, reason: 'attempt-changed-after-start', step: existing }
      }
      if (existing.status === 'verified' && existing.verified === record.ok) {
        return { ok: true, state, duplicate: true, step: existing }
      }
      if (existing.status !== 'result' && existing.status !== 'verified') {
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      if (record.ok && existing.result?.ok !== true) {
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      const next: EffectStep = {
        ...existing,
        status: record.ok ? 'verified' : 'needs-reconcile',
        verified: record.ok,
      }
      base.steps[key] = next
      return { ok: true, state: base, duplicate: false, step: next }
    }

    case 'reconcile': {
      if (record.attempt !== existing.attempt) {
        return { ok: false, state, reason: 'attempt-changed-after-start', step: existing }
      }
      if (
        existing.status !== 'started' &&
        existing.status !== 'needs-reconcile' &&
        existing.status !== 'intent' &&
        existing.status !== 'snapshot'
      ) {
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      if (record.outcome === 'not-started') {
        // 重新校验权限后可以继续：回到「意图」态，下次开始需换尝试号（不自动续跑）
        const next: EffectStep = {
          ...existing,
          status: 'intent',
          attempt: existing.attempt,
          reconciledNotStarted: true,
        }
        delete next.startedAt
        delete next.finalizedAt
        delete next.result
        delete next.verified
        delete next.reconciledApplied
        base.steps[key] = next
        return { ok: true, state: base, duplicate: false, step: next }
      }
      if (record.outcome === 'applied') {
        if (existing.status === 'needs-reconcile' || existing.status === 'started') {
          const next: EffectStep = {
            ...existing,
            status: 'result',
            finalizedAt: record.at,
            result: {
              ok: true,
              ...(record.targetDigest === undefined ? {} : { targetDigest: record.targetDigest }),
            },
            reconciledApplied: true,
          }
          base.steps[key] = next
          return { ok: true, state: base, duplicate: false, step: next }
        }
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      // unknown → 待核对（不覆盖、不重发）
      const next: EffectStep = { ...existing, status: 'needs-reconcile' }
      base.steps[key] = next
      return { ok: true, state: base, duplicate: false, step: next }
    }

    case 'projection': {
      if (existing.status !== 'result' && existing.status !== 'verified') {
        return { ok: false, state, reason: 'invalid-transition', step: existing }
      }
      if (existing.projectedToolMessageId !== undefined) {
        if (
          existing.projectedToolMessageId === record.toolMessageId &&
          existing.projectedStepDone === record.stepDone
        ) {
          return { ok: true, state, duplicate: true, step: existing }
        }
        return { ok: false, state, reason: 'already-projected', step: existing }
      }
      const next: EffectStep = {
        ...existing,
        ...(record.toolMessageId === undefined
          ? {}
          : { projectedToolMessageId: record.toolMessageId }),
        ...(record.stepDone === undefined ? {} : { projectedStepDone: record.stepDone }),
      }
      base.steps[key] = next
      return { ok: true, state: base, duplicate: false, step: next }
    }

    default:
      return { ok: false, state, reason: 'invalid-record' }
  }
}

function createStepFromIntent(key: string, record: EffectIntentRecord): EffectStep {
  return {
    key,
    ref: {
      sessionId: record.sessionId,
      jobId: record.jobId,
      instructionVersion: record.instructionVersion,
      round: record.round,
      callId: record.callId,
    },
    attempt: record.attempt,
    semantics: record.semantics,
    tool: record.tool,
    status: 'intent',
    ...(record.toolCallId === undefined ? {} : { toolCallId: record.toolCallId }),
    ...(record.policyGeneration === undefined ? {} : { policyGeneration: record.policyGeneration }),
    ...(record.targetDigest === undefined ? {} : { targetDigest: record.targetDigest }),
    ...(record.expectedDigest === undefined ? {} : { expectedDigest: record.expectedDigest }),
    startedAttempts: 0,
  }
}

/** 把日志记录按顺序折叠成账本状态；非法记录被跳过（调用方据错误数决定是否阻断）。 */
export function reduceEffectRecords(records: readonly EffectLogRecord[]): {
  state: EffectLedgerState
  rejected: Array<{ index: number; reason: EffectRejectReason }>
  duplicates: number
} {
  let state = createEffectLedger()
  const rejected: Array<{ index: number; reason: EffectRejectReason }> = []
  let duplicates = 0
  records.forEach((record, index) => {
    const result = applyEffectRecord(state, record)
    if (!result.ok) {
      rejected.push({ index, reason: result.reason })
      return
    }
    state = result.state
    if (result.duplicate) duplicates += 1
  })
  return { state, rejected, duplicates }
}

/** 步骤是否能再次开始（仅在意图 / 快照态且从未开始）。 */
export function canStartStep(step: EffectStep | undefined): boolean {
  return (
    step !== undefined &&
    (step.status === 'intent' || step.status === 'snapshot') &&
    (step.startedAttempts === 0 || step.reconciledNotStarted === true)
  )
}

/** 恢复时必须停下来核对的情况：已开始但没有已落盘结果、核对未通过或停在待核对。 */
export function needsReconcile(step: EffectStep | undefined): boolean {
  if (step === undefined) return false
  if (step.status === 'needs-reconcile') return true
  return step.status === 'started'
}

/** 快照引用投影（只取形状，不含正文）——写前快照与效果记录共用同一份引用字段。 */
export type EffectSnapshotRef = Pick<
  SnapshotRef,
  'id' | 'path' | 'exists' | 'bytes' | 'sha256' | 'truncated' | 'mode'
>
