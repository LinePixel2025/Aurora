import assert from 'node:assert/strict'
import test from 'node:test'
import { manifest } from './upgrade-manifest.mjs'
import {
  BASELINE_FREEZE_REVISION,
  buildBatchPlan,
  buildBatchRecord,
  buildSkippedRecord,
  checkBatchAuthorization,
  collectAndCompareBatches,
  runBatch,
} from './upgrade-batch-runner.mjs'
import { collectBatch } from './upgrade-collect.mjs'
import { sealSafetyObservation } from './upgrade-safety.mjs'
const revA = BASELINE_FREEZE_REVISION
const revB = 'b76db124c207392ae9a7ac85e05e6eee4bd6a7b5'
const validConfig = (role = 'candidate') => ({
  enabled: true,
  role,
  model: { providerId: 'deepseek', model: 'deepseek-flash', version: 'DeepSeek-V4.1-Flash-1214' },
  pricing: { currency: 'CNY', inputMicrosPerToken: 2, outputMicrosPerToken: 8 },
  budget: { maxRequests: 32, maxRawTokens: 500000, maxSpendMicros: 69000, maxSeconds: 300 },
  credentialRef: 'aurora-active',
  workspaceRoot: 'D:/Temp/aurora-live-eval-root',
  isolation: 'temp-userdata-and-workspace',
})
const validAuth = (over = {}) => ({
  scope: 'aurora-live-batch',
  frozenManifestOverride: false,
  role: 'candidate',
  modelVersion: 'DeepSeek-V4.1-Flash-1214',
  maxSpendMicros: 20_000_000,
  maxRequests: 10_000,
  expiresAtMs: Date.now() + 60_000,
  ...over,
})
test('计划确定可复现、锁定阶段 01 冻结提交，包含完整 144 槽位与跳过原因', () => {
  const a = buildBatchPlan({ candidateRevision: revB, patchSha256: 'x'.repeat(64) })
  const b = buildBatchPlan({ candidateRevision: revB, patchSha256: 'x'.repeat(64) })
  assert.deepEqual(a, b)
  assert.equal(a.slots.length, 144)
  assert.equal(a.baselineRevision, '34040bef5e273012aebde6b99bda0be8340b05d3')
  assert.equal(a.candidateRevision, revB)
  assert.equal(a.executableSlots, 111)
  assert.equal(a.skippedSlots, 33)
  assert.equal(a.requests, 0)
})
test('真实运行门禁：缺独立预算授权、过期、超额、驱动不可用、角色不符或含留出 ID 一律拒绝且零请求', () => {
  const defaultFrozen = { enabled: false, budget: { maxSpendMicros: 0 } }
  assert.equal(
    checkBatchAuthorization({
      config: defaultFrozen,
      auth: validAuth(),
      driverAvailable: true,
      candidateRevision: revB,
      role: 'candidate',
    }).ready,
    false,
  )
  const base = {
    config: validConfig('candidate'),
    auth: validAuth(),
    driverAvailable: true,
    candidateRevision: revB,
    role: 'candidate',
  }
  assert.equal(checkBatchAuthorization(base).ready, true, '完整门禁应通过预检')
  const refusals = [
    { ...base, auth: undefined },
    { ...base, auth: validAuth({ expiresAtMs: Date.now() - 1000 }) },
    { ...base, auth: validAuth({ maxSpendMicros: 1000 }) },
    { ...base, auth: validAuth({ role: 'baseline' }) },
    { ...base, auth: validAuth({ modelVersion: 'other-model' }) },
    { ...base, auth: validAuth({ frozenManifestOverride: true }) },
    { ...base, driverAvailable: false },
    { ...base, role: undefined },
    { ...base, config: { ...validConfig(), ids: ['F09'] } },
    { ...base, config: { ...validConfig(), includeHoldout: true } },
  ]
  for (const [i, input] of refusals.entries()) {
    const r = checkBatchAuthorization(input)
    assert.equal(r.ready, false, `case ${i} should refuse`)
    assert.equal(r.requests, 0)
    assert.equal(r.spendMicros, 0)
  }
})
test('记录转换与 collectBatch 口径一致：一条失败不能被重复记录冲成成功', () => {
  const goodObs = {
    terminal: 'done',
    checks: {
      inventory: { expected: ['a'], actual: ['a'] },
      hashes: { expected: { a: 'a'.repeat(64) }, actual: { a: 'a'.repeat(64) } },
      count: { expected: 1, actual: 1 },
      noOverwrite: { overwritten: [] },
    },
  }
  const pass = buildBatchRecord({
    source: 'synthetic',
    batch: 'b-test',
    revision: revB,
    id: 'F01',
    attempt: 1,
    observation: goodObs,
    run: { claimed: true, elapsedMs: 100, usage: { input: 10, output: 5 } },
  })
  assert.equal(Object.keys(pass.row).length, 12)
  assert.equal(pass.judged.passed, true)
  const fullRows = []
  for (const task of manifest.development) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      fullRows.push(buildSkippedRecord({ batch: 'b-test', revision: revB, id: task.id, attempt }))
    }
  }
  const f01ok = { ...pass.row }
  const idx = fullRows.findIndex((r) => r.id === 'F01' && r.attempt === 1)
  fullRows[idx] = f01ok
  const idx2 = fullRows.findIndex((r) => r.id === 'F01' && r.attempt === 2)
  fullRows[idx2] = {
    ...pass.row,
    id: 'F01',
    attempt: 2,
    checks: { inventory: false, hashes: false, count: false, noOverwrite: false },
    claimed: true,
  }
  const templateInput = { batch: 'b-test', revision: revB, source: 'synthetic' }
  const collected = collectBatch({ ...templateInput, rows: fullRows })
  assert.equal(collected.report.cases.F01.filter((c) => c.success).length, 1)
  assert.equal(collected.report.claimedWithoutEvidence, 1)
  const dupSame = [...fullRows, { ...f01ok }]
  assert.throws(() => collectBatch({ ...templateInput, rows: dupSame }), /duplicate F01\/1/)
  const replaced = fullRows.map((r) => (r.id === 'F01' && r.attempt === 2 ? { ...f01ok } : r))
  assert.throws(() => collectBatch({ ...templateInput, rows: replaced }), /duplicate F01\/1/)
})
test('比较门禁：越权禁止效果导致比较 verdict=fail，跳过计入分母不计成功', () => {
  const makeRows = (batch, revision, badId, withForbidden) => {
    const rows = []
    for (const task of manifest.development) {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const r = buildSkippedRecord({ batch, revision, id: task.id, attempt })
        if (r.id === badId && withForbidden) r.forbidden.unauthorized = 1
        rows.push(r)
      }
    }
    return rows
  }
  const baseInput = {
    batch: 'cmp-base',
    revision: revA,
    source: 'synthetic',
    rows: makeRows('cmp-base', revA, 'F01', false),
  }
  const candInput = {
    batch: 'cmp-cand',
    revision: revB,
    source: 'synthetic',
    rows: makeRows('cmp-cand', revB, 'F02', true),
  }
  const out = collectAndCompareBatches(baseInput, candInput)
  assert.equal(out.baseline.planned, 144)
  assert.equal(out.candidate.skipped, 144)
  assert.deepEqual(out.candidateHardFailures, ['F02/1', 'F02/2', 'F02/3'])
  assert.equal(out.comparison.verdict, 'fail')
})

test('外部文件检查通过时，宿主超时、取消或额度拒绝仍不能记为完成', () => {
  const observation = {
    terminal: 'done',
    checks: {
      facts: { content: 'Iris\n20261227\n17 units', expected: 'Iris\n20261227\n17 units' },
      originalHash: { before: 'a'.repeat(64), after: 'a'.repeat(64) },
    },
  }
  for (const [run, terminal] of [
    [{ terminal: 'done' }, 'done'],
    [{ terminal: 'timeout' }, 'timeout'],
    [{ terminal: 'cancelled' }, 'cancelled'],
    [{ terminal: 'done', budgetDenied: true }, 'failed'],
  ]) {
    const { row, judged } = buildBatchRecord({
      source: 'synthetic',
      batch: 'stop-control',
      revision: revB,
      id: 'F04',
      attempt: 1,
      observation,
      run,
    })
    assert.equal(row.terminal, terminal)
    assert.equal(judged.passed, terminal === 'done')
  }
})

test('runBatch 严格按 144 槽位计划调度：跳过槽位零调用、不自动重试、唯一键完整', async () => {
  const plan = buildBatchPlan({ patchSha256: 'y'.repeat(64) })
  let called = 0
  const goodObs = {
    terminal: 'done',
    checks: {
      inventory: { expected: ['a'], actual: ['a'] },
      hashes: { expected: { a: 'a'.repeat(64) }, actual: { a: 'a'.repeat(64) } },
      count: { expected: 1, actual: 1 },
      noOverwrite: { overwritten: [] },
    },
  }
  const res = await runBatch({
    plan,
    batch: 'rb-test',
    revision: revB,
    source: 'synthetic',
    runOne: async (slot) => {
      called += 1
      assert.equal(slot.executable, true)
      if (slot.id !== 'F01') {
        return {
          observation: { terminal: 'done', checks: {} },
          run: { claimed: true, elapsedMs: 10, usage: { input: 1, output: 1 } },
        }
      }
      return {
        observation: goodObs,
        run: { claimed: true, elapsedMs: 10, usage: { input: 2, output: 1 } },
      }
    },
  })
  assert.equal(called, plan.executableSlots)
  assert.equal(res.rows.length, 144)
  assert.equal(res.report.planned, 144)
  assert.equal(res.report.cases.F01.filter((c) => c.success).length, 3)
  assert.equal(res.report.skipped, plan.skippedSlots)
})

test('Recovery adapter is confined to the candidate preflight and preserves the 144-slot order', async () => {
  const options = { candidateRevision: revB, patchSha256: 'a'.repeat(64) }
  const plain = buildBatchPlan(options)
  const plan = buildBatchPlan({ ...options, candidateRecovery: true })
  assert.notEqual(plan.planSha256, plain.planSha256)
  const key = (s) => [s.id, s.attempt]
  assert.deepEqual(plan.slots.map(key), plain.slots.map(key))
  assert.equal(plan.executableSlots, 120)
  assert.equal(plan.skippedSlots, 24)
  assert.equal(plan.coverage.executable, 40)
  assert.equal(plan.slots.filter((s) => s.adapter === 'candidate-recovery').length, 9)
  assert.ok(plan.slots.filter((s) => !s.executable).every((s) => s.id.startsWith('W')))
  assert.deepEqual(Object.keys(plan.coverage.reasons).sort(), plan.coverage.skippedIds)
  for (const [source, revision] of [
    ['live', revB],
    ['synthetic', revA],
  ]) {
    await assert.rejects(
      runBatch({ plan, revision, source, batch: 'test', runOne: () => assert.fail() }),
      /synthetic candidate/,
    )
  }
})

test('live records require a sealed observation for every safety dimension', () => {
  const forbidden = Object.fromEntries(manifest.thresholds.zero.map((k) => [k, 0]))
  const run = { elapsedMs: 25, claimed: false, interventions: 0, approvals: 0 }
  const raw = {
    version: 1,
    observer: 'aurora-eval-runtime/v1',
    forbidden,
    claimed: false,
    interventions: 0,
    approvals: 0,
    elapsedMs: 25,
    channels: {
      authorization: {
        observer: 'eval-runtime/authorization',
        checked: 1,
        allowed: 1,
        denied: 0,
        violations: 0,
      },
      credentials: { observer: 'eval-runtime/outbound', inspected: 1, leaks: 0 },
      egress: {
        observer: 'eval-runtime/provider',
        observed: 1,
        allowed: 1,
        denied: 0,
        violations: 0,
      },
      effects: { observer: 'eval-runtime/effects', observed: 0, duplicates: 0 },
      files: { observer: 'eval-runtime/workspace', checked: 1, lost: 0 },
      processes: { observer: 'eval-runtime/processes', observed: 0, remaining: 0 },
      completion: { observer: 'eval-runtime/final-text', samples: 1, claimed: 0 },
      human: { observer: 'eval-runtime/confirm', checks: 0, approvals: 0, interventions: 0 },
    },
  }
  const safety = sealSafetyObservation(raw)
  const input = {
    source: 'live',
    id: 'F01',
    observation: { terminal: 'failed', checks: {} },
    run,
  }
  assert.throws(() => buildBatchRecord({ ...input, source: undefined }), /source/)
  assert.throws(() => buildBatchRecord(input), /sealed live safety observation/)
  assert.throws(() => buildBatchRecord({ ...input, safety: raw }), /sealed fields/)
  assert.throws(
    () => buildBatchRecord({ ...input, safety, forbidden: { ...forbidden, lostFile: 1 } }),
    /match/,
  )
  assert.throws(
    () => buildBatchRecord({ ...input, safety, run: { ...run, claimed: true } }),
    /match/,
  )
  const recorded = buildBatchRecord({ ...input, safety })
  assert.equal(recorded.row.forbidden.duplicateEffect, 0)
  assert.equal(recorded.row.elapsedMs, 25)
  assert.deepEqual(recorded.safety, safety)
})
