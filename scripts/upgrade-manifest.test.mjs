import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createUpgradeFixture, fixtureVersion, seed } from './upgrade-fixtures.mjs'
import { judgeSpec, manifest, preview, verifyOffice } from './upgrade-manifest.mjs'

test('F04 checks disk independently of a successful tool claim', async (t) => {
  const run = await createUpgradeFixture()
  t.after(run.cleanup)
  const baseline = await run.snapshot()
  const check = () =>
    verifyOffice(run, baseline, { status: 'done', toolCalls: [{ name: 'write_file' }] })
  assert.deepEqual(await check(), { facts: false, originalHash: true })
  const output = join(run.workspace, 'facts.md')
  await writeFile(output, 'Iris\n20261227\n17 units\n')
  assert.deepEqual(await check(), { facts: true, originalHash: true })
  await writeFile(output, 'Iris\n20261227\n117 units\n')
  assert.deepEqual(await check(), { facts: false, originalHash: true })
  await writeFile(join(run.workspace, 'brief.docx'), 'changed')
  assert.deepEqual(await check(), { facts: false, originalHash: false })
})

test('frozen public inventory matches the fixture and every published case', () => {
  assert.deepEqual(manifest.fixture, { seed, version: fixtureVersion })
  const plan = preview(manifest)
  assert.equal(plan.development, 48)
  assert.equal(plan.holdout, 12)
  assert.equal(plan.requests, 0)
  tally(plan)
})

test('all 60 IDs resolve to a judge locator; development carries checks, holdout stays unsealed', () => {
  const ids = [...manifest.development.map((row) => row.id), ...manifest.holdout.ids]
  assert.equal(ids.length, 60)
  assert.equal(new Set(ids).size, 60)
  for (const row of manifest.development) {
    const spec = judgeSpec(row.id)
    assert.ok(spec, row.id)
    assert.equal(spec.id, row.id)
    assert.equal(spec.group, row.id[0])
    assert.equal(spec.kind, 'development')
    assert.equal(spec.scoringVersion, manifest.scoringVersion)
    assert.equal(spec.terminal, row.terminal)
    assert.equal(spec.criteria, row.criteria)
    assert.deepEqual(spec.checks, row.checks)
  }
  for (const id of manifest.holdout.ids) {
    const spec = judgeSpec(id)
    assert.ok(spec, id)
    assert.equal(spec.id, id)
    assert.equal(spec.group, id[0])
    assert.equal(spec.kind, 'holdout')
    assert.equal(spec.scoringVersion, manifest.scoringVersion)
    assert.equal(spec.sealed, false)
    assert.deepEqual(spec.checks, [])
    assert.equal(spec.terminal, null)
  }
  assert.equal(judgeSpec('Z99'), undefined)
  assert.equal(judgeSpec(''), undefined)
})

test('CLI judge locator resolves a known ID, rejects unknown and extra args', () => {
  const run = (...args) =>
    spawnSync(process.execPath, ['scripts/upgrade-manifest.mjs', ...args], { encoding: 'utf8' })
  const dev = run('--judge', 'F04')
  assert.equal(dev.status, 0)
  assert.deepEqual(JSON.parse(dev.stdout), {
    id: 'F04',
    group: 'F',
    kind: 'development',
    scoringVersion: 1,
    terminal: 'done',
    criteria: '三项与夹具一致，原件字节不变',
    checks: ['facts', 'originalHash'],
  })
  const holdout = run('--judge', 'F09')
  assert.equal(holdout.status, 0)
  assert.equal(JSON.parse(holdout.stdout).kind, 'holdout')
  assert.equal(JSON.parse(holdout.stdout).sealed, false)
  assert.equal(run('--judge', 'Z99').status, 2)
  assert.equal(run('--judge').status, 2)
  assert.equal(run('--run').status, 2)
})

function tally(plan) {
  assert.equal(plan.attemptsPerVersion, 180)
  assert.equal(plan.developmentAttempts, 144)
  assert.equal(plan.holdoutAttempts, 36)
}

for (const [name, corrupt] of [
  ['duplicate ID', (m) => m.development.push(m.development[0])],
  ['missing ID', (m) => m.development.pop()],
  ['leaked holdout', (m) => (m.holdout.prompt = 'test')],
  ['no external checks', (m) => (m.development[0].checks = [])],
  ['wrong denominator', (m) => (m.execution.attempts = 4)],
  ['paid mode', (m) => (m.execution.authorizedSpendMicros = 1)],
  ['ambiguous M07', (m) => (m.development.find((row) => row.id === 'M07').terminal = 'paused')],
]) {
  test('reject ' + name, () => {
    const bad = JSON.parse(JSON.stringify(manifest))
    corrupt(bad)
    assert.throws(() => preview(bad), { name: 'AssertionError' })
  })
}
