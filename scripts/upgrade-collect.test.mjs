import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { manifest, preview } from './upgrade-manifest.mjs'
import { collectAndCompare, collectBatch } from './upgrade-collect.mjs'

function rows(overrides = () => undefined) {
  const identity = { batch: 'run-01', revision: 'a'.repeat(40) }
  const data = manifest.development.flatMap(({ id, terminal, checks }) =>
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
  )
  overrides(data)
  return { ...identity, source: 'synthetic', rows: data }
}

test('collect builds the frozen batch, recomputes with the offline gate and sorts by manifest order', () => {
  const input = rows((data) => data.reverse())
  const { batch, report, missing } = collectBatch(input)
  assert.equal(batch.planned, 144)
  assert.equal(batch.records.length, 144)
  assert.equal(batch.source, 'synthetic')
  assert.equal(batch.manifestSha256, preview(manifest).sha256)
  assert.equal(missing.length, 0)
  assert.equal(report.success, 144)
  assert.equal(report.autonomous, 144)
  assert.deepEqual(
    batch.records.slice(0, 4).map((r) => r.id + '/' + r.attempt),
    ['F01/1', 'F01/2', 'F01/3', 'F02/1'],
  )
})

test('live envelope round trip rejects mixed evidence and incomplete batches', () => {
  const live = { ...rows(), source: 'live' }
  const result = collectBatch(live)
  assert.equal(result.batch.source, 'live')
  assert.equal(result.batch.records.length, 144)
  assert.throws(() => collectAndCompare(live, rows()), /source mismatch/)
  assert.throws(() => collectAndCompare(rows(), result.batch), /source mismatch/)
  live.rows.pop()
  assert.throws(() => collectBatch(live), /missing W08\/3/)
})

test('duplicate keys are rejected even when the duplicate has identical content', () => {
  const input = rows((data) => data.push({ ...data[0] }))
  assert.throws(() => collectBatch(input), /duplicate F01\/1/)
  const conflicting = rows((data) => {
    const copy = { ...data[0], checks: { ...data[0].checks, inventory: false } }
    data.push(copy)
  })
  assert.throws(() => collectBatch(conflicting), /duplicate F01\/1/)
})

test('missing attempts are rejected, never silently dropped from the denominator', () => {
  const input = rows((data) => data.pop())
  // 上游离线门禁在缺少记录时拒绝，不会给出缩小分母的成绩
  assert.throws(() => collectBatch(input), /missing W08\/3/)
  assert.throws(() => collectBatch({ ...input, planned: 143 }), /missing W08\/3|fields/)
})

test('collect rejects unknown fields, wrong batch, wrong source and bad identity', () => {
  for (const [name, mutate, pattern] of [
    ['unknown row field', (d) => (d[0].passed = true), /row fields/],
    ['wrong batch', (d) => (d[0].batch = 'other'), /row batch/],
    ['wrong revision', (d) => (d[0].revision = 'b'.repeat(40)), /row revision/],
  ]) {
    const input = rows(mutate)
    assert.throws(() => collectBatch(input), pattern, name)
  }
  assert.throws(() => collectBatch({ ...rows(), source: 'other' }), /source/)
  assert.throws(() => collectBatch({ ...rows(), batch: 'bad batch' }), /batch/)
  assert.throws(() => collectBatch({ ...rows(), revision: 'short' }), /revision/)
})

test('collectAndCompare adds the paired comparison against a baseline', async (t) => {
  const baseline = rows((data) => {
    for (const row of data) {
      if (['F01', 'F02', 'F03', 'F04'].includes(row.id)) {
        for (const name of Object.keys(row.checks)) row.checks[name] = false
      }
    }
  })
  const candidate = rows()
  const result = collectAndCompare(candidate, baseline)
  assert.equal(result.records, 144)
  assert.equal(result.report.success, 144)
  assert.equal(result.comparison.verdict, 'pass')
  assert.equal(result.comparison.candidate.autonomous, 144)
  assert.equal(result.comparison.baseline.autonomous, 132)
  // 两次收集得到相同摘要（可复算）
  const again = collectAndCompare(candidate, baseline)
  assert.deepEqual(result, again)
  // 临时目录不参与：这里只验证纯函数，不写任何文件
  const root = await mkdtemp(join(tmpdir(), 'aurora-collect-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'input.json')
  await writeFile(file, JSON.stringify(candidate))
  assert.equal(JSON.parse(JSON.stringify(result)).records, 144)
})
