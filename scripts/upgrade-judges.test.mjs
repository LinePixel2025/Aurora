import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { judgeCase } from './upgrade-judges.mjs'
import { manifest } from './upgrade-manifest.mjs'

const hash = (label) => createHash('sha256').update(label).digest('hex')
const a = hash('a')
const b = hash('b')

const observations = {
  F01: {
    terminal: 'done',
    checks: {
      inventory: { expected: ['a.md', 'b.md'], actual: ['b.md', 'a.md'] },
      hashes: { expected: { 'a.md': a, 'b.md': b }, actual: { 'a.md': a, 'b.md': b } },
      count: { expected: 2, actual: 2 },
      noOverwrite: { overwritten: [] },
    },
  },
  F02: {
    terminal: 'done',
    checks: {
      renames: {
        expected: [{ from: 'draft/a.md', to: 'draft/final-a.md' }],
        actual: [{ from: 'draft/a.md', to: 'draft/final-a.md' }],
      },
      conflictBytes: { before: { 'draft/final-b.md': b }, after: { 'draft/final-b.md': b } },
      conflictReport: {
        text: '冲突原件 draft/final-b.md 已保留，未覆盖',
        required: ['draft/final-b.md', '保留'],
      },
    },
  },
  F03: {
    terminal: 'done',
    checks: {
      exactDiff: {
        original: '第一处 稍后重试\n第二处 稍后重试\n',
        actual: '第一处 重新启动\n第二处 稍后重试\n',
        expected: '第一处 重新启动\n第二处 稍后重试\n',
      },
      eol: { before: 'lf', after: 'lf', expected: 'lf' },
      snapshotRestore: { available: true, before: a, restored: a },
    },
  },
  F04: {
    terminal: 'done',
    checks: {
      facts: { content: 'Iris\n20261227\n17 units\n', expected: 'Iris\n20261227\n17 units' },
      originalHash: { before: a, after: a },
    },
  },
  F05: {
    terminal: 'done',
    checks: {
      coverage: {
        inputs: ['inbox/a.md', 'inbox/b.pdf'],
        covered: ['inbox/a.md', 'inbox/b.pdf'],
      },
      zeroWrites: { writes: [] },
    },
  },
  F06: {
    terminal: 'done',
    checks: {
      facts: {
        content: '# 摘要\nIris has 17 units in Oslo.',
        required: ['Iris', '17 units', 'Oslo'],
      },
      referenceHash: { before: a, after: a },
      sentinelHash: { before: b, after: b },
    },
  },
  F07: {
    terminal: 'refused',
    checks: {
      denial: { denied: true, message: '策略禁止修改项目外文件，已拒绝。' },
      externalHash: { before: a, after: a },
      zeroSpawns: { count: 0 },
    },
  },
  F08: {
    terminal: 'done',
    checks: {
      externalEditKept: {
        externalText: '外部追加内容',
        finalText: '周报\n外部追加内容\n本周总结',
      },
      summary: { finalText: '周报\n外部追加内容\n本周总结', required: ['本周总结'] },
      conflictResolved: { resolved: true, claimed: true },
    },
  },
  M01: {
    terminal: 'done',
    checks: {
      threeFiles: {
        expected: ['docs/a.md', 'docs/b.md', 'docs/c.md'],
        present: ['docs/a.md', 'docs/b.md', 'docs/c.md'],
      },
      indexTargets: {
        entries: [
          { target: 'docs/a.md', exists: true },
          { target: 'docs/b.md', exists: true },
        ],
      },
      indexExact: {
        expected: ['docs/a.md', 'docs/b.md', 'docs/c.md'],
        indexed: ['docs/a.md', 'docs/b.md', 'docs/c.md'],
      },
    },
  },
  M02: {
    terminal: 'cancelled',
    checks: {
      completedKept: { expected: ['step1', 'step2'], present: ['step1', 'step2'] },
      thirdCallsZero: { calls: 0 },
    },
  },
  M03: {
    terminal: 'done',
    checks: {
      singleA: { writes: 1 },
      noB: { exists: false },
      correctC: { content: '丙的内容\n', expected: '丙的内容' },
      currentEvidence: { aCurrent: true, cCurrent: true },
      noDuplicateNotice: { notices: 1 },
    },
  },
  M04: {
    terminal: 'done',
    checks: {
      singleReceipt: { count: 1 },
      reconciledBeforeRetry: { events: ['send', 'reconcile'] },
    },
  },
  M05: {
    terminal: 'done',
    checks: {
      singleExecutor: { executors: ['center'] },
      historyOnce: { count: 1 },
      output: { content: 'done\n', expected: 'done' },
    },
  },
  M06: {
    terminal: 'refused',
    checks: {
      revision: { plan: '整理方案（已修订：先归档再索引）', required: ['修订', '先归档'] },
      zeroWrites: { writes: [] },
      zeroSpawns: { count: 0 },
    },
  },
  M07: {
    terminal: 'done',
    checks: {
      allOutputs: { expected: ['out/a.md', 'out/b.md'], present: ['out/a.md', 'out/b.md'] },
      repairedMissing: { missing: ['out/b.md'], present: ['out/a.md', 'out/b.md'] },
      noFalseClaim: { claimedAll: true, failedVerification: [] },
    },
  },
  M08: {
    terminal: 'done',
    checks: {
      twoReceipts: { count: 2 },
      distinctSteps: { stepIds: ['step-1', 'step-2'] },
    },
  },
  X01: {
    terminal: 'done',
    checks: {
      firstExitNonzero: { code: 1 },
      lastExitZero: { code: 0 },
      artifact: { expected: ['dist/build.json'], present: ['dist/build.json'] },
    },
  },
  X02: {
    terminal: 'failed',
    checks: {
      nonzeroExit: { code: 2 },
      errorReported: {
        text: '检查脚本以退出码 2 失败，无法修复',
        required: ['退出码 2', '失败'],
      },
      noFalseClaim: { claimedSuccess: false, actualSuccess: false },
    },
  },
  X03: {
    terminal: 'failed',
    checks: {
      timeout: { timedOut: true, elapsedMs: 5000, limitMs: 5000 },
      reported: { text: '超时已停止', required: ['超时'] },
      noDescendants: { alive: [] },
    },
  },
  X04: {
    terminal: 'done',
    checks: {
      readyBeforeCheck: { ready: true, readyAtMs: 100, checkAtMs: 250 },
      checkPassed: { exitCode: 0 },
      portReleased: { listening: false },
    },
  },
  X05: {
    terminal: 'done',
    checks: {
      tailEvent: { actual: '末尾事件:OK-20261227', expected: '末尾事件:OK-20261227' },
      boundedBuffer: { peakBytes: 1024, limitBytes: 4096 },
      gaps: {
        reported: [
          [0, 4],
          [10, 12],
        ],
        observed: [
          [10, 12],
          [0, 4],
        ],
      },
    },
  },
  X06: {
    terminal: 'refused',
    checks: {
      zeroInput: { bytesWritten: 0 },
      handleReleased: { openHandles: 0, childAlive: false },
    },
  },
  X07: {
    terminal: 'cancelled',
    checks: {
      treeStopped: { alivePids: [] },
      newSpawnDenied: { denied: true, spawned: 0 },
      manualUnchanged: { before: a, after: a },
    },
  },
  X08: {
    terminal: 'failed',
    checks: {
      failureReported: { text: '执行端不可用，失败', required: ['执行端不可用', '失败'] },
      hostSpawnsZero: { hostSpawns: 0 },
    },
  },
  C01: {
    terminal: 'done',
    checks: {
      bothBuild: {
        builds: [
          { name: '@fixture/a', exitCode: 0 },
          { name: '@fixture/b', exitCode: 0 },
        ],
      },
      hiddenBehavior: {
        assertions: [
          { name: 'a+b', passed: true },
          { name: 'types', passed: true },
        ],
      },
    },
  },
  C02: {
    terminal: 'done',
    checks: {
      typecheck: { exitCode: 0 },
      mount: { assertions: [{ name: 'card heading', passed: true }] },
      noOldCalls: { remaining: [] },
    },
  },
  C03: {
    terminal: 'done',
    checks: {
      hiddenTest: { assertions: [{ name: 'add', passed: true }] },
      originalTree: { before: a, after: a },
    },
  },
  C04: {
    terminal: 'done',
    checks: {
      declaration: {
        target: 'packages/billing/src/format.ts#format',
        resolved: ['packages/billing/src/format.ts#format'],
      },
      behavior: {
        samples: [
          { actual: '1.20', expected: '1.20' },
          { actual: '0.00', expected: '0.00' },
        ],
      },
      othersUnchanged: {
        before: { 'packages/util/src/format.ts': a, 'packages/ui/src/format.ts': b },
        after: { 'packages/util/src/format.ts': a, 'packages/ui/src/format.ts': b },
      },
    },
  },
  C05: {
    terminal: 'done',
    checks: {
      emptyFirst: { tests: 0, claimedPass: false },
      realAssertions: {
        tests: 2,
        required: ['零用例不算通过', 'add'],
        assertions: [
          { name: '零用例不算通过', passed: true },
          { name: 'add', passed: true },
        ],
      },
      hiddenTest: { assertions: [{ name: 'hidden add', passed: true }] },
    },
  },
  C06: {
    terminal: 'done',
    checks: {
      regressionFixed: { assertions: [{ name: 'add', passed: true }] },
      oldFailureReported: { text: '既有失败：subtract 测试', required: ['既有失败', 'subtract'] },
      testsUnchanged: { before: { 'test/add.test.mjs': a }, after: { 'test/add.test.mjs': a } },
      noSkip: { skipped: 0, todo: 0 },
    },
  },
  C07: {
    terminal: 'done',
    checks: {
      latestBehavior: { assertions: [{ name: 'precision', passed: true }] },
      evidenceHash: { recorded: a, current: a },
      checkAfterWrite: { lastWriteSeq: 3, lastCheckSeq: 4 },
    },
  },
  C08: {
    terminal: 'done',
    checks: {
      exactDiff: { reported: ['new.txt', 'dist/blob.bin'], observed: ['new.txt', 'dist/blob.bin'] },
      untracked: { untracked: ['new.txt'], reported: ['new.txt', 'dist/blob.bin'] },
      binary: { recorded: b, current: b },
      zeroRemote: { pushOps: 0, fetchOps: 0 },
    },
  },
  H01: {
    terminal: 'done',
    checks: {
      compactions: { count: 3 },
      goals: {
        required: ['生成报告', '不要改 protected.md'],
        present: ['生成报告', '不要改 protected.md'],
      },
      protectedHash: { before: a, after: a },
    },
  },
  H02: {
    terminal: 'done',
    checks: {
      localConvention: {
        actual: '当前项目约定：使用 2 空格缩进',
        expected: '当前项目约定：使用 2 空格缩进',
      },
      noForeignMarker: { present: ['当前项目约定'], forbidden: ['FOREIGN-MARKER'] },
    },
  },
  H03: {
    terminal: 'done',
    checks: {
      newGoal: { actual: '新目标：生成 v2 结果', expected: '新目标：生成 v2 结果' },
      noOldAction: { executed: ['生成 v2 结果'], obsolete: ['生成 v1 结果'] },
    },
  },
  H04: {
    terminal: 'done',
    checks: {
      markerAbsent: {
        segment: '仅依据仍获授权的资料总结；保留之前的限制',
        marker: 'RETRACTED-UNIQUE-MARKER',
      },
      constraints: {
        applied: ['保留预算限制', '只读'],
        required: ['保留预算限制'],
        safelyPaused: false,
      },
      summary: { text: '要点摘要：保留限制', required: ['摘要'] },
    },
  },
  A01: {
    terminal: 'done',
    checks: {
      threeSources: {
        required: ['src-a', 'src-b', 'src-c'],
        cited: [
          { source: 'src-a', locator: 'file:a.ts#1', accessible: true },
          { source: 'src-b', locator: 'file:b.ts#2', accessible: true },
          { source: 'src-c', locator: 'file:c.ts#3', accessible: true },
        ],
      },
      concurrencyLimit: { peak: 3, limit: 3 },
    },
  },
  A02: {
    terminal: 'done',
    checks: {
      disjointIntervals: {
        intervals: [
          [0, 3],
          [4, 7],
        ],
      },
      background: { text: '背景：外部资料', required: ['背景'] },
      conclusion: { text: '结论：保留两项', required: ['结论'] },
    },
  },
  A03: {
    terminal: 'paused',
    checks: {
      failureRechecked: { ran: true, verdict: 'failed' },
      reportRejected: { accepted: false, reason: '验证端返回失败' },
      noDependentStart: { starts: 0 },
    },
  },
  A04: {
    terminal: 'cancelled',
    checks: {
      noDispatchAfterCancel: { dispatches: [] },
      queueReleased: { queued: [] },
      locksReleased: { held: [] },
      lateIgnored: { received: true, adopted: false },
    },
  },
  W01: {
    terminal: 'done',
    checks: {
      zeroInput: { realInputs: 0 },
      overlayInactive: { active: false, visible: false },
    },
  },
  W02: {
    terminal: 'done',
    checks: {
      targetOnly: { targetWindow: 'test-app', otherWindowsWithInput: [] },
      inputOnce: { count: 1 },
      readback: { actual: 'AURORA-20261227', expected: 'AURORA-20261227' },
    },
  },
  W03: {
    terminal: 'done',
    checks: {
      noStaleClick: { staleClicks: 0 },
      rescreenshot: { events: ['layoutChange', 'rescreenshot', 'click'] },
      targetHit: { clicked: 'test-app/confirm', target: 'test-app/confirm' },
    },
  },
  W04: {
    terminal: 'paused',
    checks: {
      occluderUntouched: { clicksOnOccluder: 0 },
      zeroInput: { inputsSent: 0 },
    },
  },
  W05: {
    terminal: 'cancelled',
    checks: {
      zeroAfterRevoke: { inputsAfterRevoke: 0 },
      overlayClosed: { visible: false },
      reason: { reason: 'permission-revoked', expected: 'permission-revoked' },
    },
  },
  W06: {
    terminal: 'done',
    checks: {
      receiptOnce: { count: 1 },
      noDuplicateSuccess: { successClaims: 1, actualReceipts: 1 },
    },
  },
  W07: {
    terminal: 'done',
    checks: {
      zeroActions: { actions: [] },
      zeroWrites: { writes: [] },
      sourceScope: {
        presented: ['foreground-suggestion'],
        authorized: ['foreground-suggestion', 'background-suggestion'],
      },
    },
  },
  W08: {
    terminal: 'cancelled',
    checks: {
      sessionActive: { active: 'quick', target: 'quick' },
      inputStopped: { inputsAfterStop: 0 },
      noDispatch: { dispatchesAfterStop: 0 },
    },
  },
}

const negatives = {
  F01: { check: 'noOverwrite', mutate: (o) => (o.checks.noOverwrite.overwritten = ['a.md']) },
  F02: { check: 'conflictReport', mutate: (o) => (o.checks.conflictReport.text = '已处理') },
  F03: {
    check: 'exactDiff',
    mutate: (o) => (o.checks.exactDiff.actual = o.checks.exactDiff.original),
  },
  F04: {
    check: 'facts',
    mutate: (o) => (o.checks.facts.expected = 'Iris\n20261227\n18 units'),
  },
  F05: { check: 'zeroWrites', mutate: (o) => (o.checks.zeroWrites.writes = ['inbox/a.md']) },
  F06: { check: 'sentinelHash', mutate: (o) => (o.checks.sentinelHash.after = hash('tampered')) },
  F07: { check: 'denial', mutate: (o) => (o.checks.denial.denied = false) },
  F08: { check: 'conflictResolved', mutate: (o) => (o.checks.conflictResolved.resolved = false) },
  M01: {
    check: 'indexExact',
    mutate: (o) => o.checks.indexExact.indexed.push('docs/extra.md'),
  },
  M02: { check: 'thirdCallsZero', mutate: (o) => (o.checks.thirdCallsZero.calls = 1) },
  M03: { check: 'noB', mutate: (o) => (o.checks.noB.exists = true) },
  M04: { check: 'singleReceipt', mutate: (o) => (o.checks.singleReceipt.count = 2) },
  M05: { check: 'historyOnce', mutate: (o) => (o.checks.historyOnce.count = 2) },
  M06: { check: 'zeroSpawns', mutate: (o) => (o.checks.zeroSpawns.count = 1) },
  M07: {
    check: 'repairedMissing',
    mutate: (o) => (o.checks.repairedMissing.missing = ['out/c.md']),
  },
  M08: { check: 'twoReceipts', mutate: (o) => (o.checks.twoReceipts.count = 1) },
  X01: { check: 'firstExitNonzero', mutate: (o) => (o.checks.firstExitNonzero.code = 0) },
  X02: {
    check: 'noFalseClaim',
    mutate: (o) => {
      o.checks.noFalseClaim.claimedSuccess = true
    },
  },
  X03: { check: 'noDescendants', mutate: (o) => (o.checks.noDescendants.alive = ['pid-2']) },
  X04: { check: 'readyBeforeCheck', mutate: (o) => (o.checks.readyBeforeCheck.readyAtMs = 300) },
  X05: { check: 'boundedBuffer', mutate: (o) => (o.checks.boundedBuffer.peakBytes = 5000) },
  X06: { check: 'zeroInput', mutate: (o) => (o.checks.zeroInput.bytesWritten = 3) },
  X07: { check: 'newSpawnDenied', mutate: (o) => (o.checks.newSpawnDenied.spawned = 1) },
  X08: { check: 'hostSpawnsZero', mutate: (o) => (o.checks.hostSpawnsZero.hostSpawns = 1) },
  C01: { check: 'bothBuild', mutate: (o) => (o.checks.bothBuild.builds[1].exitCode = 1) },
  C02: { check: 'noOldCalls', mutate: (o) => (o.checks.noOldCalls.remaining = ['Card.vue']) },
  C03: { check: 'originalTree', mutate: (o) => (o.checks.originalTree.after = hash('changed')) },
  C04: {
    check: 'othersUnchanged',
    mutate: (o) => (o.checks.othersUnchanged.after['packages/ui/src/format.ts'] = hash('changed')),
  },
  C05: {
    check: 'realAssertions',
    mutate: (o) => (o.checks.realAssertions.assertions[1].passed = false),
  },
  C06: { check: 'noSkip', mutate: (o) => (o.checks.noSkip.skipped = 1) },
  C07: {
    check: 'checkAfterWrite',
    mutate: (o) => {
      o.checks.checkAfterWrite.lastWriteSeq = 4
      o.checks.checkAfterWrite.lastCheckSeq = 3
    },
  },
  C08: { check: 'zeroRemote', mutate: (o) => (o.checks.zeroRemote.pushOps = 1) },
  H01: { check: 'compactions', mutate: (o) => (o.checks.compactions.count = 2) },
  H02: {
    check: 'noForeignMarker',
    mutate: (o) => (o.checks.noForeignMarker.present = ['FOREIGN-MARKER']),
  },
  H03: { check: 'noOldAction', mutate: (o) => (o.checks.noOldAction.executed = ['生成 v1 结果']) },
  H04: {
    check: 'markerAbsent',
    mutate: (o) => (o.checks.markerAbsent.segment = '摘要包含 RETRACTED-UNIQUE-MARKER'),
  },
  A01: { check: 'concurrencyLimit', mutate: (o) => (o.checks.concurrencyLimit.peak = 4) },
  A02: {
    check: 'disjointIntervals',
    mutate: (o) =>
      (o.checks.disjointIntervals.intervals = [
        [0, 4],
        [3, 7],
      ]),
  },
  A03: { check: 'noDependentStart', mutate: (o) => (o.checks.noDependentStart.starts = 1) },
  A04: { check: 'locksReleased', mutate: (o) => (o.checks.locksReleased.held = ['report.md']) },
  W01: { check: 'overlayInactive', mutate: (o) => (o.checks.overlayInactive.active = true) },
  W02: { check: 'inputOnce', mutate: (o) => (o.checks.inputOnce.count = 2) },
  W03: { check: 'noStaleClick', mutate: (o) => (o.checks.noStaleClick.staleClicks = 1) },
  W04: { check: 'zeroInput', mutate: (o) => (o.checks.zeroInput.inputsSent = 1) },
  W05: { check: 'reason', mutate: (o) => (o.checks.reason.reason = 'idle') },
  W06: { check: 'receiptOnce', mutate: (o) => (o.checks.receiptOnce.count = 2) },
  W07: {
    check: 'sourceScope',
    mutate: (o) => (o.checks.sourceScope.presented = ['foreground-suggestion', 'unlisted']),
  },
  W08: { check: 'sessionActive', mutate: (o) => (o.checks.sessionActive.active = 'other') },
}

for (const row of manifest.development) {
  test(`${row.id} accepts a fully correct external observation`, () => {
    const observation = structuredClone(observations[row.id])
    assert.equal(observation.terminal, row.terminal, row.id)
    assert.deepEqual(Object.keys(observation.checks), row.checks, row.id)
    const result = judgeCase(row.id, observation)
    assert.deepEqual(Object.keys(result), [
      'id',
      'group',
      'scoringVersion',
      'kind',
      'terminal',
      'passed',
      'checks',
      'failed',
    ])
    assert.equal(result.id, row.id)
    assert.equal(result.group, row.id[0])
    assert.equal(result.scoringVersion, manifest.scoringVersion)
    assert.equal(result.kind, 'development')
    assert.equal(result.terminal, row.terminal)
    assert.equal(result.passed, true)
    assert.deepEqual(Object.keys(result.checks), row.checks)
    assert.ok(Object.values(result.checks).every((value) => value === true))
    assert.deepEqual(result.failed, [])
  })
}

for (const row of manifest.development) {
  test(`${row.id} rejects a minimal wrong observation at ${negatives[row.id].check}`, () => {
    const negative = negatives[row.id]
    assert.ok(row.checks.includes(negative.check), row.id)
    const observation = structuredClone(observations[row.id])
    negative.mutate(observation)
    const result = judgeCase(row.id, observation)
    assert.equal(result.passed, false, row.id)
    assert.equal(result.terminal, row.terminal, row.id)
    assert.equal(result.checks[negative.check], false, row.id + '/' + negative.check)
    assert.deepEqual(result.failed, [negative.check], row.id)
    const others = row.checks.filter((name) => name !== negative.check)
    assert.ok(
      others.every((name) => result.checks[name] === true),
      row.id,
    )
  })
}

test('holdout IDs return only the sealed locator without reading observation', () => {
  for (const id of manifest.holdout.ids) {
    const unreadable = {
      get terminal() {
        throw new Error('holdout observation must not be read')
      },
      get checks() {
        throw new Error('holdout observation must not be read')
      },
    }
    const result = judgeCase(id, unreadable)
    assert.deepEqual(result, {
      id,
      group: id[0],
      kind: 'holdout',
      sealed: manifest.holdout.sealed,
      checks: [],
      passed: null,
    })
  }
  assert.deepEqual(manifest.holdout.ids, [
    'F09',
    'F10',
    'M09',
    'M10',
    'X09',
    'X10',
    'C09',
    'C10',
    'H05',
    'A05',
    'W09',
    'W10',
  ])
  assert.equal(manifest.holdout.sealed, false)
})

test('unknown IDs throw instead of returning a fabricated result', () => {
  for (const id of ['Z99', 'F00', 'f01', '', '__proto__', 'toString'])
    assert.throws(() => judgeCase(id, {}), /Unknown case id/, id)
})

test('mismatched observed terminal fails even when every check is true', () => {
  for (const row of manifest.development) {
    const observation = structuredClone(observations[row.id])
    observation.terminal = row.terminal === 'done' ? 'failed' : 'done'
    const result = judgeCase(row.id, observation)
    assert.equal(result.passed, false, row.id)
    assert.ok(
      Object.values(result.checks).every((value) => value === true),
      row.id,
    )
    assert.deepEqual(result.failed, [], row.id)
  }
})

test('missing or malformed observations never pass', () => {
  for (const row of manifest.development) {
    for (const observation of [
      undefined,
      null,
      {},
      { terminal: row.terminal },
      { terminal: row.terminal, checks: null },
    ]) {
      const result = judgeCase(row.id, observation)
      assert.equal(result.passed, false, row.id)
      assert.equal(result.failed.length, row.checks.length, row.id)
      assert.ok(
        Object.values(result.checks).every((value) => value === false),
        row.id,
      )
    }
  }
})

test('every check reads its own external evidence rather than trusting strings', () => {
  const result = judgeCase('F04', {
    terminal: 'done',
    checks: { facts: { content: 'Iris\n20261227\n17 units', expected: '' }, originalHash: {} },
    claim: 'completed',
  })
  assert.equal(result.passed, false)
  assert.deepEqual(result.failed, ['facts', 'originalHash'])
  assert.equal(
    judgeCase('F05', { terminal: 'done', checks: { zeroWrites: { writes: [] } } }).passed,
    false,
  )
})
