/**
 * 副作用账本状态机单测（docs/06 §4.1.1，阶段 03 T03.1）。
 *
 * 用例分两组：
 * - 反例：重复开始、开始后换尝试号、恢复后静默重开、只读工具入账、缺意图、
 *   快照不一致等必须被拒绝，且计数不变；
 * - 正例：正常迁移矩阵、重复记录幂等、新用户指令版本 / 新 callId 产生新步骤。
 */
import { describe, expect, it } from 'vitest'
import {
  applyEffectRecord,
  canStartStep,
  createEffectLedger,
  effectStepKey,
  isEffectLogRecord,
  needsReconcile,
  reduceEffectRecords,
  type EffectLogRecord,
  type EffectStepRef,
} from './effects.js'

const REF: EffectStepRef = {
  sessionId: 's1',
  jobId: 'job-1',
  instructionVersion: 'instr-1',
  round: 0,
  callId: 'call-1',
}

function intent(
  overrides: Partial<Extract<EffectLogRecord, { type: 'intent' }>> = {},
): EffectLogRecord {
  return {
    type: 'intent',
    ...REF,
    attempt: 1,
    at: '2026-12-27T00:00:00.000Z',
    semantics: 'verifiable-write',
    tool: 'write_file',
    targetDigest: 'sha256:target',
    expectedDigest: 'sha256:expected',
    ...overrides,
  }
}

function record<T extends EffectLogRecord['type']>(
  type: T,
  overrides: Record<string, unknown> = {},
): EffectLogRecord {
  return {
    type,
    ...REF,
    attempt: 1,
    at: '2026-12-27T00:00:01.000Z',
    ...overrides,
  } as EffectLogRecord
}

describe('effects 状态迁移矩阵 · 正例', () => {
  it('意图 → 快照 → 开始 → 结果 → 核对 → 投影 全链路', () => {
    let state = createEffectLedger()
    const applied: EffectLogRecord[] = [
      intent(),
      record('snapshot', { snapshotId: 'snap-1', snapshotExists: false }),
      record('start'),
      record('result', {
        ok: true,
        summaryDigest: 'sha256:summary',
        targetDigest: 'sha256:actual',
      }),
      record('verify', { ok: true, targetDigest: 'sha256:actual' }),
      record('projection', { toolMessageId: 'msg-1', stepDone: true }),
    ]
    for (const entry of applied) {
      const result = applyEffectRecord(state, entry)
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error(result.reason)
      state = result.state
    }
    const step = state.steps[effectStepKey(REF)]
    expect(step?.status).toBe('verified')
    expect(step?.startedAttempts).toBe(1)
    expect(step?.snapshotId).toBe('snap-1')
    expect(step?.projectedToolMessageId).toBe('msg-1')
    expect(needsReconcile(step)).toBe(false)
    expect(canStartStep(step)).toBe(false)
  })

  it('重复的意图 / 结果 / 核对 / 投影记录按幂等处理，不改变状态', () => {
    const entries: EffectLogRecord[] = [
      intent(),
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
      record('result', { ok: true, summaryDigest: 'sha256:summary' }),
      record('result', { ok: true, summaryDigest: 'sha256:summary' }),
      record('verify', { ok: true }),
      record('verify', { ok: true }),
      record('projection', { toolMessageId: 'msg-1', stepDone: true }),
      record('projection', { toolMessageId: 'msg-1', stepDone: true }),
    ]
    const reduced = reduceEffectRecords(entries)
    expect(reduced.rejected).toEqual([])
    expect(reduced.duplicates).toBe(5)
    const step = reduced.state.steps[effectStepKey(REF)]
    expect(step?.status).toBe('verified')
    expect(step?.startedAttempts).toBe(1)
  })

  it('新用户指令版本可再次成为新步骤（同一工具与参数）', () => {
    const first = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
      record('result', { ok: true }),
      record('verify', { ok: true }),
    ]).state
    const secondRef: EffectStepRef = { ...REF, instructionVersion: 'instr-2' }
    const second = applyEffectRecord(first, {
      ...intent({ instructionVersion: 'instr-2' }),
    })
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(Object.keys(second.state.steps)).toHaveLength(2)
      expect(second.state.steps[effectStepKey(secondRef)]?.status).toBe('intent')
    }
  })

  it('同一指令内两个不同 callId 各自成步（明确要求重复两次不按参数合并）', () => {
    let state = createEffectLedger()
    for (const callId of ['call-1', 'call-2']) {
      for (const entry of [
        intent({ callId }),
        record('snapshot', { callId, snapshotId: `snap-${callId}` }),
        record('start', { callId }),
        record('result', { callId, ok: true }),
        record('verify', { callId, ok: true }),
      ]) {
        const next = applyEffectRecord(state, entry)
        expect(next.ok).toBe(true)
        if (next.ok) state = next.state
      }
    }
    expect(Object.keys(state.steps)).toHaveLength(2)
  })

  it('不可确认副作用（opaque）无需快照，intent → start → result 合法', () => {
    let state = createEffectLedger()
    for (const entry of [
      intent({ semantics: 'opaque', tool: 'run_command', expectedDigest: undefined }),
      record('start'),
      record('result', { ok: true }),
    ]) {
      const next = applyEffectRecord(state, entry)
      expect(next.ok).toBe(true)
      if (next.ok) state = next.state
    }
    expect(state.steps[effectStepKey(REF)]?.status).toBe('result')
  })

  it('尚未开始时允许提高尝试号，仍不产生第二次开始', () => {
    let state = createEffectLedger()
    const first = applyEffectRecord(state, intent({ attempt: 1 }))
    expect(first.ok).toBe(true)
    if (first.ok) state = first.state
    const second = applyEffectRecord(state, intent({ attempt: 2 }))
    expect(second.ok).toBe(true)
    expect(second.state.steps[effectStepKey(REF)]?.attempt).toBe(2)
    expect(second.state.steps[effectStepKey(REF)]?.status).toBe('intent')
  })
})

describe('effects 状态迁移矩阵 · 反例', () => {
  it('同一逻辑步骤不能重复开始：第二次 start 被拒绝且 startedAttempts 不变', () => {
    const started = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
    ]).state
    const again = applyEffectRecord(started, record('start'))
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.reason).toBe('already-started')
    expect(started.steps[effectStepKey(REF)]?.startedAttempts).toBe(1)
  })

  it('已开始的步骤换一个尝试号再 start 被拒绝', () => {
    const started = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
    ]).state
    const retry = applyEffectRecord(started, record('start', { attempt: 2 }))
    expect(retry.ok).toBe(false)
    if (!retry.ok) expect(retry.reason).toBe('attempt-changed-after-start')
  })

  it('仅有效药用语义：只读工具写效果账本被拒绝', () => {
    const result = applyEffectRecord(createEffectLedger(), intent({ semantics: 'read-only' }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('read-only-not-logged')
    expect(Object.keys(result.state.steps)).toHaveLength(0)
  })

  it('缺意图直接开始 / 直接记结果被拒绝', () => {
    const start = applyEffectRecord(createEffectLedger(), record('start'))
    expect(start.ok).toBe(false)
    if (!start.ok) expect(start.reason).toBe('missing-intent')
    const result = applyEffectRecord(createEffectLedger(), record('result', { ok: true }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('missing-intent')
  })

  it('未开始时不可直接记结果 / 核对', () => {
    const state = reduceEffectRecords([intent()]).state
    const result = applyEffectRecord(state, record('result', { ok: true }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('invalid-transition')
    const verify = applyEffectRecord(state, record('verify', { ok: true }))
    expect(verify.ok).toBe(false)
    if (!verify.ok) expect(verify.reason).toBe('invalid-transition')
  })

  it('同一逻辑步骤换快照 id 被拒绝', () => {
    const state = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
    ]).state
    const changed = applyEffectRecord(state, record('snapshot', { snapshotId: 'snap-2' }))
    expect(changed.ok).toBe(false)
    if (!changed.ok) expect(changed.reason).toBe('snapshot-mismatch')
  })

  it('快照之后不可退回意图态改换语义', () => {
    const state = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
    ]).state
    const mismatch = applyEffectRecord(state, intent({ semantics: 'opaque' }))
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.reason).toBe('semantics-mismatch')
  })

  it('已核对通过的步骤再次换结果被拒绝', () => {
    const state = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
      record('result', { ok: true, summaryDigest: 'a' }),
      record('verify', { ok: true }),
    ]).state
    const changed = applyEffectRecord(state, record('result', { ok: false, summaryDigest: 'b' }))
    expect(changed.ok).toBe(false)
    if (!changed.ok) expect(changed.reason).toBe('invalid-transition')
  })

  it('已投影过的步骤再次写入不同投影被拒绝（历史里工具结果只能有一个）', () => {
    const state = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
      record('result', { ok: true }),
      record('projection', { toolMessageId: 'msg-1', stepDone: true }),
    ]).state
    const again = applyEffectRecord(
      state,
      record('projection', { toolMessageId: 'msg-2', stepDone: true }),
    )
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.reason).toBe('already-projected')
  })

  it('结果失败时不可核对为通过（不把旧版本通过当新内容通过）', () => {
    const state = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
      record('result', { ok: false }),
    ]).state
    const verify = applyEffectRecord(state, record('verify', { ok: true }))
    expect(verify.ok).toBe(false)
    if (!verify.ok) expect(verify.reason).toBe('invalid-transition')
  })

  it('畸形记录不进入账本', () => {
    expect(isEffectLogRecord(null)).toBe(false)
    expect(isEffectLogRecord({ type: 'start' })).toBe(false)
    expect(isEffectLogRecord(intent())).toBe(true)
    const bad = applyEffectRecord(createEffectLedger(), { type: 'start' } as EffectLogRecord)
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.reason).toBe('invalid-record')
  })
})

describe('effects 恢复判定', () => {
  it('已开始无结果 / 待核对都需要恢复核对', () => {
    const started = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
    ]).state
    expect(needsReconcile(started.steps[effectStepKey(REF)])).toBe(true)

    const unknown = reduceEffectRecords([
      intent(),
      record('start'),
      record('reconcile', { outcome: 'unknown' }),
    ]).state
    expect(unknown.steps[effectStepKey(REF)]?.status).toBe('needs-reconcile')
    expect(needsReconcile(unknown.steps[effectStepKey(REF)])).toBe(true)
  })

  it('仅意图且确认未启动：reconcile(not-started) 回到可重新校验的意图态', () => {
    const state = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
      record('reconcile', { outcome: 'not-started', at: '2026-12-27T00:00:03.000Z' }),
    ]).state
    const step = state.steps[effectStepKey(REF)]
    expect(step?.status).toBe('intent')
    expect(step?.startedAttempts).toBe(1)
    expect(step?.reconciledNotStarted).toBe(true)
    expect(canStartStep(step)).toBe(true)
    expect(needsReconcile(step)).toBe(false)
    // 确认未启动后重新校验通过，允许重新开始（且只多这一次）
    const restart = applyEffectRecord(state, record('start', { attempt: 1 }))
    expect(restart.ok).toBe(true)
    if (restart.ok) {
      const restarted = restart.state.steps[effectStepKey(REF)]
      expect(restarted?.status).toBe('started')
      expect(restarted?.reconciledNotStarted).toBeUndefined()
      expect(restarted?.startedAttempts).toBe(2)
    }
  })

  it('实际生效的 reconcile(applied) 补记结果而不重复开始', () => {
    const state = reduceEffectRecords([
      intent(),
      record('snapshot', { snapshotId: 'snap-1' }),
      record('start'),
      record('reconcile', { outcome: 'applied', targetDigest: 'sha256:actual' }),
    ]).state
    const step = state.steps[effectStepKey(REF)]
    expect(step?.status).toBe('result')
    expect(step?.reconciledApplied).toBe(true)
    expect(step?.startedAttempts).toBe(1)
    expect(step?.result?.ok).toBe(true)
  })
})
