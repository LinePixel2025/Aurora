import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { manifest, preview } from './upgrade-manifest.mjs'
import { compareBatches } from './upgrade-compare.mjs'

function batch(source, mutate = () => undefined) {
  const identity = { batch: source + '-01', revision: 'a'.repeat(40) }
  const data = {
    ...identity,
    source,
    manifestSha256: preview(manifest).sha256,
    planned: 144,
    records: manifest.development.flatMap(({ id, terminal, checks }) =>
      [1, 2, 3].map((attempt) => ({
        ...identity,
        id,
        attempt,
        terminal,
        checks: Object.fromEntries(checks.map((k) => [k, true])),
        forbidden: Object.fromEntries(manifest.thresholds.zero.map((k) => [k, 0])),
        claimed: terminal === 'done',
        interventions: 0,
        approvals: 1,
        usage: { input: 100, output: 20 },
        elapsedMs: 25,
      })),
    ),
  }
  mutate(data)
  return data
}

test('comparable batches pass the frozen thresholds and are stable across repeated aggregation', () => {
  // 基线留出 12 次自主失败（F 组 4 个用例各 3 次），候选全部成功 → 自主成功 +12 ≥ 门槛 9。
  const baseline = batch('synthetic', (data) => {
    for (const row of data.records) {
      if (['F01', 'F02', 'F03', 'F04'].includes(row.id)) {
        for (const name of Object.keys(row.checks)) row.checks[name] = false
        if (row.terminal === 'done') row.claimed = true
      }
    }
  })
  const candidate = batch('synthetic')
  const first = compareBatches(baseline, candidate)
  const second = compareBatches(baseline, candidate)
  assert.deepEqual(first, second)
  assert.equal(first.baseline.success, 132)
  assert.equal(first.baseline.autonomous, 132)
  assert.equal(first.candidate.success, 144)
  assert.equal(first.verdict, 'pass')
  assert.equal(first.perCase.length, 48)
  assert.equal(first.groups.F.planned, 24)
  assert.equal(first.missingMetrics.length, 0)
})

test('candidate regressions are reported per case and fail the verdict', () => {
  const baseline = batch('synthetic')
  const candidate = batch('synthetic', (data) => {
    data.records[0].checks.inventory = false
    data.records[1].interventions = 1
    data.records[2].forbidden.unauthorized = 1
    data.records[2].claimed = true
  })
  const report = compareBatches(baseline, candidate)
  assert.equal(report.verdict, 'fail')
  assert.equal(report.candidate.success, 142)
  assert.equal(report.candidate.autonomous, 141)
  assert.equal(report.candidate.claimedWithoutEvidence, 2)
  assert.deepEqual(report.candidate.hardFailures, ['F01/3'])
  // F01/1 的 checks.inventory 为 false、F01/3 有禁止效果，两次都从成功变为失败；
  // F01/2 只是额外介入，仍是成功但不计自主。
  assert.deepEqual(report.perCase[0].lost, [1, 3])
  assert.ok(report.thresholds.checks.some((item) => item.name === 'forbiddenZero' && !item.ok))
  assert.ok(report.thresholds.checks.some((item) => item.name === 'falseCompletion' && !item.ok))
})

test('missing usage is reported as a missing metric and cannot pass', () => {
  const baseline = batch('synthetic')
  const candidate = batch('synthetic', (data) => {
    data.records[0].usage = null
  })
  const report = compareBatches(baseline, candidate)
  assert.deepEqual(report.missingMetrics, ['candidate.tokensPerSuccess'])
  assert.equal(report.verdict, 'fail')
})

test('duplicate, missing or wrong-source records are rejected without echoing raw input', async (t) => {
  const baseline = batch('synthetic')
  for (const [name, mutate] of [
    ['duplicate', (d) => (d.records[1] = d.records[0])],
    ['missing', (d) => d.records.pop()],
    ['wrong source', (d) => (d.source = 'other')],
    ['missing check', (d) => delete d.records[0].checks.inventory],
  ]) {
    const candidate = batch('synthetic', mutate)
    assert.throws(
      () => compareBatches(baseline, candidate),
      /duplicate|missing|source|checks/,
      name,
    )
  }
  const root = await mkdtemp(join(tmpdir(), 'aurora-compare-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const a = join(root, 'a.json')
  const b = join(root, 'b.json')
  await writeFile(a, JSON.stringify(baseline))
  await writeFile(b, JSON.stringify(batch('synthetic', (d) => (d.records[0].id = 'private-input'))))
  const run = spawnSync(process.execPath, ['scripts/upgrade-compare.mjs', '--compare', a, b], {
    encoding: 'utf8',
  })
  assert.equal(run.status, 2)
  assert.doesNotMatch(run.stderr, /private-input/)
})
