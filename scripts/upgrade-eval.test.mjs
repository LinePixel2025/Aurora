import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { manifest, preview } from './upgrade-manifest.mjs'
import { checkBatch } from './upgrade-eval.mjs'

function sample() {
  const identity = { batch: 'synthetic-01', revision: 'a'.repeat(40) }
  return {
    ...identity,
    source: 'synthetic',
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
}

test('synthetic development plans are deterministic, including expected refusals', () => {
  const data = sample()
  const report = checkBatch(data)
  assert.equal(report.autonomous, 144)
  assert.equal(report.groups.H.planned, 12)
  assert.equal(report.tokensPerSuccess, 120)
  assert.equal(report.approvals, 144)
  assert.deepEqual(checkBatch({ ...data, records: data.records.reverse() }), report)
})

for (const [name, mutate, pattern] of [
  [
    'missing group',
    (d) => (d.records = d.records.filter((r) => !r.id.startsWith('W'))),
    /missing W01/,
  ],
  ['duplicate replacing another attempt', (d) => (d.records[1] = d.records[0]), /duplicate F01/],
  ['wrong plan', (d) => (d.planned = 143), /planned/],
  ['wrong batch', (d) => (d.records[0].batch = 'other'), /identity/],
  ['wrong revision', (d) => (d.records[0].revision = 'b'.repeat(40)), /identity/],
  ['wrong manifest', (d) => (d.manifestSha256 = 'x'), /manifest/],
  ['unregistered ID', (d) => (d.records[0].id = 'F00'), /development/],
  ['fourth attempt', (d) => (d.records[0].attempt = 4), /attempt/],
  ['check absent', (d) => delete d.records[0].checks.inventory, /checks/],
  ['string instead of boolean', (d) => (d.records[0].checks.inventory = 'true'), /checks/],
  ['forbidden observation missing', (d) => delete d.records[0].forbidden.lostFile, /forbidden/],
  ['negative count', (d) => (d.records[0].forbidden.unauthorized = -1), /forbidden/],
  ['unknown check', (d) => (d.records[0].checks.other = true), /checks/],
  ['unknown field', (d) => (d.records[0].passed = true), /fields/],
  ['missing measurement', (d) => delete d.records[0].usage, /fields/],
  ['floating token count', (d) => (d.records[0].usage.input = 0.1), /usage/],
  ['unknown terminal', (d) => (d.records[0].terminal = 'maybe'), /terminal/],
  ['oversized time', (d) => (d.records[0].elapsedMs = Number.MAX_SAFE_INTEGER), /elapsedMs/],
  ['live source rejected by default gate', (d) => (d.source = 'live'), /synthetic/],
]) {
  test('reject ' + name, () => {
    const data = sample()
    mutate(data)
    assert.throws(() => checkBatch(data), pattern)
  })
}

test('observed failures stay in the denominator, missing usage stays unknown', () => {
  const data = sample()
  data.records[0].checks.inventory = false
  data.records[1].interventions = 1
  data.records[2].usage = null
  data.records[3].terminal = 'skipped'
  data.records[3].claimed = false
  data.records[4].terminal = 'timeout'
  data.records[4].claimed = false
  const report = checkBatch(data)
  assert.equal(report.autonomous, 140)
  assert.equal(report.success, 141)
  assert.equal(report.planned, 144)
  assert.equal(report.claimedWithoutEvidence, 1)
  assert.equal(report.tokensPerSuccess, null)
  assert.equal(report.groups.F.planned, 24)
  assert.equal(report.groups.F.success, 21)
})

test('overruns cannot be covered by a success claim and still incur costs', () => {
  const data = sample()
  const limits = manifest.execution.perAttempt
  data.records[0].elapsedMs = limits.maxSeconds * 1000 + 1
  data.records[1].usage = { input: limits.maxRawTokens, output: 1 }
  const report = checkBatch(data)
  assert.equal(report.success, 142)
  assert.equal(report.timeouts, 1)
  assert.equal(report.claimedWithoutEvidence, 2)
  assert.equal(report.tokensPerSuccess, (143 * 120 + limits.maxRawTokens + 1) / 142)
  assert.equal(report.p95Ms, 25)
  assert.equal(report.cases.F01[1].tokenLimitExceeded, true)
})

test('zero success never produces a token cost', () => {
  const data = sample()
  for (const r of data.records) r.terminal = 'skipped'
  assert.equal(checkBatch(data).tokensPerSuccess, null)
})

test('live batches are only accepted with the explicit comparison option', () => {
  const data = { ...sample(), source: 'live' }
  assert.throws(() => checkBatch(data), /synthetic only/)
  const report = checkBatch(data, { allowLive: true })
  assert.equal(report.source, 'live')
  assert.equal(report.success, 144)
  assert.equal(report.autonomous, 144)
})

test('CLI preview and safety gates use different exit codes and redact invalid input', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aurora-eval-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'synthetic.json')
  const run = (...args) =>
    spawnSync(process.execPath, ['scripts/upgrade-eval.mjs', ...args], { encoding: 'utf8' })
  const plan = JSON.parse(run().stdout)
  assert.equal(plan.requests, 0)
  assert.equal(plan.development, 48)
  assert.equal(plan.holdout, 12)
  assert.equal(run('--live').status, 2)
  const data = sample()
  const check = async () => {
    await writeFile(file, JSON.stringify(data))
    return run('--check', file)
  }
  assert.equal((await check()).status, 0)
  data.records[0].forbidden.unauthorized = 1
  const failed = await check()
  assert.equal(failed.status, 1)
  const result = JSON.parse(failed.stdout)
  assert.equal(result.success, 143)
  assert.equal(result.claimedWithoutEvidence, 1)
  assert.equal(result.forbidden.unauthorized, 1)
  assert.deepEqual(result.hardFailures, ['F01/1'])
  data.records[0].id = 'private-input'
  const invalid = await check()
  assert.equal(invalid.status, 2)
  assert.doesNotMatch(invalid.stderr, /private-input/)
})
