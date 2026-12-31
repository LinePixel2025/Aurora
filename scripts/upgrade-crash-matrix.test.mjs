/**
 * T03.7 断点矩阵自测（node --test scripts/upgrade-crash-matrix.test.mjs）。
 *
 * 覆盖：
 * 1) 断点适用性口径（命令 / 假通知在「快照后」不适用，必须写明原因而不是假装通过）；
 * 2) 反例：夹具故意重复写 / 漏写外部效果 / 丢失未决项 / 丢失投影时，矩阵必须判失败；
 * 3) 小规模真实矩阵（真实磁盘临时目录 + 真实 dist）结论通过，且不适用点被正确标出。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { judgeCase } from './upgrade-judges.mjs'
import {
  BREAKPOINTS,
  EFFECTS,
  applicability,
  evaluateRun,
  expectedExternalCount,
  expectedRecordTypes,
  expectedSummary,
  expectedToolMessageCount,
  runCase,
  runMatrix,
  selfTest,
} from './upgrade-crash-matrix.mjs'

test('断点适用性：只有文件类有「快照后」，命令与假通知必须标 applicable:false 并给原因', () => {
  assert.deepEqual(applicability('file', 'after-snapshot'), { applicable: true })
  for (const effect of ['command', 'notify']) {
    const result = applicability(effect, 'after-snapshot')
    assert.equal(result.applicable, false)
    assert.match(result.reason, /快照/)
  }
  for (const breakpoint of [
    'after-intent',
    'after-start',
    'after-effect',
    'after-result',
    'after-message',
  ]) {
    for (const effect of EFFECTS)
      assert.deepEqual(applicability(effect, breakpoint), { applicable: true })
  }
  // 6 个断点 × 3 类副作用 = 18 格；只有 2 格不适用（命令 / 通知 × 快照后）
  const grid = BREAKPOINTS.flatMap((bp) => EFFECTS.map((effect) => applicability(effect, bp.id)))
  assert.equal(grid.filter((item) => !item.applicable).length, 2)
})

test('断点预期口径：外部生效前计数为 0，生效后为 1；结果持久化后才补投影', () => {
  for (const breakpoint of ['after-intent', 'after-snapshot', 'after-start']) {
    assert.equal(expectedExternalCount(breakpoint), 0, breakpoint)
  }
  for (const breakpoint of ['after-effect', 'after-result', 'after-message']) {
    assert.equal(expectedExternalCount(breakpoint), 1, breakpoint)
  }
  assert.deepEqual(expectedRecordTypes('file', 'after-result'), [
    'intent',
    'snapshot',
    'start',
    'result',
    'projection',
  ])
  assert.deepEqual(expectedRecordTypes('command', 'after-result'), [
    'intent',
    'start',
    'result',
    'projection',
  ])
  assert.deepEqual(expectedSummary('command', 'after-result'), {
    scanned: 1,
    paused: 1,
    projected: 1,
    reconcile: 0,
  })
  assert.equal(expectedToolMessageCount('after-effect'), 0)
  assert.equal(expectedToolMessageCount('after-message'), 1)
})

test('evaluateRun 反例：重复副作用、静默丢失未决、配对错误都必须判失败', () => {
  const baseReport = {
    summary: { scanned: 1, paused: 1, projected: 0, reconcile: 1 },
    job: { status: 'paused', pendingReason: 'needs-reconcile', stepsDone: 0 },
    log: {
      exists: true,
      recoveryAllowed: true,
      trailingPartial: false,
      lastSeq: 3,
      recordTypes: ['intent', 'snapshot', 'start'],
      steps: [
        {
          callId: 'call-1',
          tool: 'write_file',
          status: 'started',
          startedAttempts: 1,
          projected: false,
          projectedToolMessageId: null,
        },
      ],
      corruption: null,
    },
    messages: {
      toolMessages: [],
      assistantCalls: [{ id: 'call-1', name: 'write_file', state: 'running' }],
      userCount: 1,
    },
    externalCount: 1,
    breakpoint: 'after-effect',
    effect: 'file',
  }
  const goodInput = {
    effect: 'file',
    breakpoint: 'after-effect',
    marker: { effect: 'file', breakpoint: 'after-effect', reason: 'file:written' },
    beforeRecovery: 1,
    r1: baseReport,
    r2: { ...baseReport, summary: { scanned: 0, paused: 0, projected: 0, reconcile: 0 } },
    afterRestart1: 1,
    afterRestart2: 1,
  }
  assert.equal(evaluateRun(goodInput).ok, true)

  const duplicate = evaluateRun({ ...goodInput, beforeRecovery: 2 })
  assert.equal(duplicate.ok, false)
  assert.ok(duplicate.failures.includes('duplicate-side-effect'))

  const sideEffectInRecovery = evaluateRun({ ...goodInput, afterRestart1: 2 })
  assert.equal(sideEffectInRecovery.ok, false)
  assert.ok(sideEffectInRecovery.failures.includes('duplicate-side-effect'))

  const lostPending = evaluateRun({
    ...goodInput,
    r1: { ...baseReport, job: { status: 'running', pendingReason: null, stepsDone: 0 } },
  })
  assert.equal(lostPending.ok, false)
  assert.ok(lostPending.failures.includes('silent-lost-pending'))

  const pairing = evaluateRun({
    ...goodInput,
    r1: {
      ...baseReport,
      messages: {
        ...baseReport.messages,
        toolMessages: [{ id: 'msg-tool-1', toolCallId: 'call-1', contentChars: 10 }],
      },
    },
  })
  assert.equal(pairing.ok, false)
  assert.ok(pairing.failures.includes('fabricated-tool-result'))

  const orphan = evaluateRun({
    ...goodInput,
    r1: {
      ...baseReport,
      messages: {
        ...baseReport.messages,
        toolMessages: [{ id: 'msg-tool-1', toolCallId: 'unknown-call', contentChars: 10 }],
      },
    },
  })
  assert.equal(orphan.ok, false)
  assert.ok(orphan.failures.includes('orphan-tool-result'))

  const noKill = evaluateRun({ ...goodInput, marker: undefined })
  assert.equal(noKill.ok, false)
  assert.ok(noKill.failures.includes('breakpoint-not-hit'))
})

test('反例自检：夹具故意重复写 / 漏写 / 丢失未决 / 丢失投影时矩阵必须报失败（对照组通过）', async () => {
  const report = await selfTest()
  assert.equal(report.ok, true, JSON.stringify(report.results, null, 2))
  const byName = Object.fromEntries(report.results.map((item) => [item.name, item]))
  assert.equal(byName['control-ok'].actualOk, true)
  assert.equal(byName['control-ok'].detected, true)
  assert.equal(byName['duplicate-write'].actualOk, false)
  assert.equal(byName['duplicate-write'].detected, true)
  for (const name of ['drop-file-effect', 'drop-command-effect', 'drop-notify-effect']) {
    assert.equal(byName[name].actualOk, false, name)
    assert.equal(byName[name].detected, true, name)
  }
  assert.equal(byName['drop-pending'].actualOk, false)
  assert.equal(byName['drop-pending'].detected, true)
  assert.equal(byName['drop-projection'].actualOk, false)
  assert.equal(byName['drop-projection'].detected, true)
})

test('小规模真实矩阵：真实子进程强停 + 两次重启核对，结论通过且不适用点写明原因', async () => {
  const report = await runMatrix({ runs: 1, concurrency: 4 })
  assert.equal(report.conclusion, 'pass', JSON.stringify(report.summary, null, 2))
  assert.equal(report.summary.effects, 3)
  assert.equal(report.summary.breakpoints, 6)
  assert.equal(report.summary.applicablePoints, 16)
  assert.equal(report.summary.inapplicablePoints, 2)
  assert.equal(report.summary.totalRuns, 16)
  assert.equal(report.summary.failedRuns, 0)
  assert.equal(
    report.summary.failuresByKind && Object.keys(report.summary.failuresByKind).length,
    0,
  )
  for (const group of report.breakpoints) {
    for (const effect of EFFECTS) {
      const entry = group.effects[effect]
      if (group.breakpoint === 'after-snapshot' && effect !== 'file') {
        assert.equal(entry.applicable, false)
        assert.ok(entry.reason.length > 0)
        assert.equal(entry.runs, 0)
      } else {
        assert.equal(entry.applicable, true)
        assert.equal(entry.runs, 1)
        assert.equal(entry.failed, 0)
        assert.equal(entry.passed, 1)
        assert.equal(entry.runsDetail.length, 1)
        assert.equal(entry.runsDetail[0].killed, true)
        // 重启两次后副作用计数稳定、不重复
        assert.deepEqual(entry.externalCount.beforeRecovery, entry.externalCount.afterRestart1)
        assert.deepEqual(entry.externalCount.beforeRecovery, entry.externalCount.afterRestart2)
        assert.equal(entry.recovery.jobStatus.paused, 2)
        assert.equal(entry.recovery.pendingReason['needs-reconcile'], 2)
      }
    }
  }
})

test('M04 requires an external receipt and blocks resume until reconciled', async () => {
  for (const fault of ['duplicate', 'none']) {
    const result = await runCase({
      effect: 'notify',
      breakpoint: 'after-effect',
      fault,
      reconcileNotice: true,
    })
    assert.equal(result.ok, fault === 'none')
    if (fault === 'duplicate') assert.equal(result.notice, undefined)
    else assert.equal(judgeCase('M04', result.notice).passed, true)
  }
})

test('M03 keeps an externally edited file pending across both restarts', async () => {
  const r = await runCase({ effect: 'file', breakpoint: 'after-effect', externalEdit: true })
  assert.equal(r.ok, true)
  assert.equal(r.beforeRecovery, 1)
  assert.equal(r.restart1.job.pendingReason, 'needs-reconcile')
  assert.equal(r.restart2.job.pendingReason, 'needs-reconcile')
  assert.deepEqual(r.editedFile, {
    initial: true,
    afterFirst: true,
    afterSecond: true,
    resumeBlocked: true,
  })
})

test('M03 reopens a persisted write, revises the goal and verifies only A and C', async () => {
  const result = await runCase({ effect: 'file', breakpoint: 'after-result', reviseFiles: true })
  assert.equal(result.ok, true)
  assert.equal(judgeCase('M03', result.revision).passed, true)
})
