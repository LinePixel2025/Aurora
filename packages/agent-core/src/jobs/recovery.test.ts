/**
 * 恢复核对规划单测（docs/06 §4.1.1，阶段 03 T03.4）。
 */
import { describe, expect, it } from 'vitest'
import type { AgentJob } from '@aurora/shared'
import { collectUnresolvedToolCalls, planJobRecovery, type RecoveryAction } from './recovery.js'
import type { EffectLogReadResult } from './effect-log.js'
import { applyEffectRecord, createEffectLedger, type EffectLogRecord } from './effects.js'
import type { StoredMessage } from '../session/types.js'

const JOB_ID = 'job-1'
const SESSION_ID = 's1'

function job(status: AgentJob['status'] = 'running'): AgentJob {
  return {
    id: JOB_ID,
    sessionId: SESSION_ID,
    status,
    origin: 'chat',
    text: '写文件',
    round: 0,
    maxRounds: 512,
    stepsDone: [],
    todos: [],
    cursor: { nextRound: 0 },
    budget: { usedTokens: 0 },
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
  }
}

function assistantCall(
  callId: string,
  state: 'running' | 'success' | 'error' = 'running',
): StoredMessage {
  return {
    id: `msg-${callId}`,
    role: 'assistant',
    content: '',
    createdAt: '2026-12-27T00:00:00.000Z',
    toolCalls: [{ id: callId, name: 'write_file', arguments: '{}', state }],
  }
}

function toolResult(callId: string): StoredMessage {
  return {
    id: `tool-${callId}`,
    role: 'tool',
    content: 'ok',
    toolCallId: callId,
    createdAt: '2026-12-27T00:00:01.000Z',
  }
}

function stepRef(callId: string): EffectLogRecord {
  return {
    type: 'intent',
    sessionId: SESSION_ID,
    jobId: JOB_ID,
    instructionVersion: 'instr-1',
    round: 0,
    callId,
    attempt: 1,
    at: '2026-12-27T00:00:00.000Z',
    semantics: 'verifiable-write',
    tool: 'write_file',
  }
}

function logWith(
  records: EffectLogRecord[],
  overrides: Partial<EffectLogReadResult> = {},
): EffectLogReadResult {
  let state = createEffectLedger()
  for (const record of records) {
    const next = applyEffectRecord(state, record)
    if (!next.ok) throw new Error(`test fixture invalid: ${next.reason}`)
    state = next.state
  }
  return {
    exists: true,
    records,
    state,
    rejected: [],
    trailingPartial: false,
    recoveryAllowed: true,
    lastSeq: records.length,
    lines: records.length + 1,
    ...overrides,
  }
}

function pauseAction(plan: ReturnType<typeof planJobRecovery>): RecoveryAction | undefined {
  return plan.actions.find((action) => action.kind === 'pause')
}

describe('planJobRecovery', () => {
  it('非 running 任务不做任何恢复动作', () => {
    for (const status of ['done', 'paused', 'aborted', 'error'] as const) {
      const plan = planJobRecovery({ job: job(status), messages: [], effects: undefined })
      expect(plan.actions).toEqual([])
      expect(plan.reconcileSteps).toEqual([])
      expect(plan.projected).toBe(0)
    }
  })

  it('旧版无日志 running 任务 → 暂停待核对、证据不足、不补投影', () => {
    const plan = planJobRecovery({
      job: job(),
      messages: [assistantCall('c1')],
      effects: undefined,
    })
    expect(plan.projected).toBe(0)
    expect(plan.actions).toEqual([
      { kind: 'pause', jobId: JOB_ID, pendingReason: 'needs-reconcile', reason: 'no-effect-log' },
    ])
    expect(plan.reconcileSteps).toEqual([
      { callId: 'c1', tool: 'write_file', reason: 'no-effect-log' },
    ])
  })

  it('日志损坏 → 暂停待核对，不补投影', () => {
    const corrupt = logWith([stepRef('c1')], {
      corruption: { kind: 'mid-file', line: 2, message: '坏行' },
      recoveryAllowed: false,
    })
    const plan = planJobRecovery({ job: job(), messages: [assistantCall('c1')], effects: corrupt })
    expect(plan.actions).toEqual([
      {
        kind: 'pause',
        jobId: JOB_ID,
        pendingReason: 'needs-reconcile',
        reason: 'effect-log-corrupt:mid-file',
      },
    ])
    expect(plan.projected).toBe(0)
  })

  it('已落结果但缺 tool 消息：按逻辑步骤补投影一次，不重复执行', () => {
    const effects = logWith([
      stepRef('c1'),
      {
        type: 'snapshot',
        sessionId: SESSION_ID,
        jobId: JOB_ID,
        instructionVersion: 'instr-1',
        round: 0,
        callId: 'c1',
        attempt: 1,
        at: '2026-12-27T00:00:01.000Z',
        snapshotId: 'snap-1',
      },
      {
        type: 'start',
        sessionId: SESSION_ID,
        jobId: JOB_ID,
        instructionVersion: 'instr-1',
        round: 0,
        callId: 'c1',
        attempt: 1,
        at: '2026-12-27T00:00:02.000Z',
      },
      {
        type: 'result',
        sessionId: SESSION_ID,
        jobId: JOB_ID,
        instructionVersion: 'instr-1',
        round: 0,
        callId: 'c1',
        attempt: 1,
        at: '2026-12-27T00:00:03.000Z',
        ok: true,
      },
    ])
    const plan = planJobRecovery({ job: job(), messages: [assistantCall('c1')], effects })
    expect(plan.projected).toBe(1)
    const project = plan.actions.find((action) => action.kind === 'project')
    expect(project).toMatchObject({ kind: 'project', callId: 'c1', tool: 'write_file', ok: true })
    expect(project?.kind === 'project' ? project.content : '').toContain('已由副作用日志确认')
    expect(plan.reconcileSteps).toEqual([])
    // 补投影后仍转可见暂停，不自动续跑
    expect(pauseAction(plan)).toMatchObject({ pendingReason: 'needs-reconcile' })
  })

  it('已落结果且已有 tool 消息 + 投影记录：不重复补投影（重复重启一致）', () => {
    const effects = logWith([
      stepRef('c1'),
      {
        type: 'start',
        sessionId: SESSION_ID,
        jobId: JOB_ID,
        instructionVersion: 'instr-1',
        round: 0,
        callId: 'c1',
        attempt: 1,
        at: '2026-12-27T00:00:02.000Z',
      },
      {
        type: 'result',
        sessionId: SESSION_ID,
        jobId: JOB_ID,
        instructionVersion: 'instr-1',
        round: 0,
        callId: 'c1',
        attempt: 1,
        at: '2026-12-27T00:00:03.000Z',
        ok: true,
      },
      {
        type: 'projection',
        sessionId: SESSION_ID,
        jobId: JOB_ID,
        instructionVersion: 'instr-1',
        round: 0,
        callId: 'c1',
        attempt: 1,
        at: '2026-12-27T00:00:04.000Z',
        toolMessageId: 'msg-tool-1',
        stepDone: true,
      },
    ])
    const plan = planJobRecovery({
      job: job(),
      messages: [assistantCall('c1', 'success'), toolResult('c1')],
      effects,
    })
    expect(plan.actions.filter((action) => action.kind === 'project')).toEqual([])
    expect(plan.projected).toBe(0)
    expect(plan.reconcileSteps).toEqual([])
  })

  it('只有意图 / 已开始无结果 / 待核对：列入待核对，不补成功', () => {
    const intentOnly = logWith([stepRef('c1')])
    const plan1 = planJobRecovery({
      job: job(),
      messages: [assistantCall('c1')],
      effects: intentOnly,
    })
    expect(plan1.actions.some((action) => action.kind === 'project')).toBe(false)
    expect(plan1.reconcileSteps).toEqual([
      { callId: 'c1', tool: 'write_file', reason: 'not-started' },
    ])

    const started = logWith([
      stepRef('c1'),
      {
        type: 'start',
        sessionId: SESSION_ID,
        jobId: JOB_ID,
        instructionVersion: 'instr-1',
        round: 0,
        callId: 'c1',
        attempt: 1,
        at: '2026-12-27T00:00:02.000Z',
      },
    ])
    const plan2 = planJobRecovery({ job: job(), messages: [assistantCall('c1')], effects: started })
    expect(plan2.reconcileSteps[0]?.reason).toBe('started-without-result')
    expect(pauseAction(plan2)?.kind === 'pause' ? pauseAction(plan2)?.reason : '').toBe(
      'started-without-result',
    )
  })

  it('会话历史缺 tool 结果的调用即使未被日志覆盖也列入待核对', () => {
    const effects = logWith([])
    const plan = planJobRecovery({ job: job(), messages: [assistantCall('c9')], effects })
    expect(plan.reconcileSteps).toEqual([
      { callId: 'c9', tool: 'write_file', reason: 'unconfirmed-tool-call' },
    ])
  })

  it('collectUnresolvedToolCalls 以配对（assistant vs tool 结果）为准，不看卡片状态', () => {
    const messages = [
      assistantCall('c1', 'success'),
      assistantCall('c2', 'running'),
      toolResult('c1'),
    ]
    expect(collectUnresolvedToolCalls(messages).map((call) => call.id)).toEqual(['c2'])
  })
})
