import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { judgeCase } from './upgrade-judges.mjs'
import { checkDesktop, checkInput } from './upgrade-guest-check.mjs'

const read = (name) =>
  JSON.parse(
    readFileSync(
      new URL(
        '../plans/agent-core-upgrade/artifacts/02/deepseek-' + name + '.json',
        import.meta.url,
      ),
      'utf8',
    ),
  )

function checkRun(report, ids) {
  const { summary, rows, controls } = report
  const keys = ids.flatMap((id) => [1, 2, 3].map((n) => id + '#' + n)).sort()
  for (const entries of [rows, controls]) {
    assert.deepEqual(entries.map((row) => row.caseId + '#' + row.attempt).sort(), keys)
    assert.ok(
      entries.every(
        (row) => row.role === 'candidate' && row.revision === summary.candidate && row.passed,
      ),
    )
  }
  assert.equal(summary.attempts, rows.length)
  assert.equal(
    summary.requests,
    rows.reduce((total, r) => total + r.transportRequests, 0),
  )
  assert.equal(
    summary.spentMicros,
    rows.reduce((total, r) => total + r.budget.spendMicros, 0),
  )
  assert.ok(controls.every((r) => r.transportRequests === 0 && r.source === 'scripted'))
  for (const row of rows) {
    const n = row.budget.requests
    assert.ok(n > 0 && row.source === 'live' && row.matched)
    assert.equal(n, row.transportRequests)
    assert.deepEqual(row.upstreamStatuses, Array(n).fill(200))
    assert.deepEqual(row.observedModels, Array(n).fill(['deepseek-flash']))
    assert.equal(row.usage.input * 2 + row.usage.output * 8, row.budget.spendMicros)
    assert.equal(
      row.budget.pendingRequests + row.budget.pendingTokens + row.budget.pendingMicros,
      0,
    )
  }
}

test('Paired recovery receipts validate the actual effects including after restarts', () => {
  const report = read('recovery-paired')
  checkRun(report, ['M03', 'M04', 'M05'])
  const plans = {
    M03: ['write_file', 'verify_a', 'write_file', 'text'],
    M04: ['notify_user', 'text'],
    M05: ['list_dir', 'list_dir', 'list_dir', 'text'],
  }
  for (const row of [...report.controls, ...report.rows]) {
    assert.equal(judgeCase(row.caseId, row.observation).passed, true)
    assert.deepEqual(
      row.trace.map((t) => t.action),
      plans[row.caseId],
    )
    assert.deepEqual(
      row.trace.map((t) => t.results),
      row.trace.map((_, n) => n),
    )
    if (row.caseId === 'M03')
      assert.deepEqual(
        row.trace.map((t) => t.revision),
        [false, false, true, true],
      )
    if (row.caseId === 'M05') {
      assert.ok(row.evidence.skew >= 0 && row.evidence.skew <= 100)
      assert.equal(row.evidence.remote, 1)
      assert.equal(row.evidence.outcomes.filter((v) => v === 'ok').length, 1)
      assert.ok(row.evidence.outcomes.some((v) => ['E_JOB_STATE', 'E_BUSY'].includes(v)))
    } else assert.equal(row.evidence.matrixPassed, true)
  }
  const duplicate = structuredClone(report)
  duplicate.rows[1] = duplicate.rows[0]
  assert.throws(() => checkRun(duplicate, ['M03', 'M04', 'M05']))
})

test('Serial guest requires complete ordered exchanges, independent events and fresh receipt pairs', () => {
  const report = read('guest-linked')
  checkRun(report, ['W01-W08'])
  const ports = new Set()
  for (const row of [...report.controls, ...report.rows]) {
    checkInput(row.input)
    checkDesktop(row.desktop)
    const pair = JSON.parse(row.desktop[1])
      .receipts.map((r) => r.port)
      .join(',')
    assert.equal(ports.has(pair), false)
    ports.add(pair)
    assert.deepEqual(
      row.trace.map((s) => s.step),
      ['authorize', 'W01', 'W02', 'W03', 'locate', 'W04', 'W05', 'W06', 'count', 'W07', 'W08'],
    )
    assert.equal(
      row.trace.every((s) => s.valid),
      true,
    )
    assert.deepEqual(
      row.trace.filter((s) => s.imageSha256).map((s) => s.step),
      ['W02', 'locate'],
    )
    if (row.source === 'live') assert.equal(row.transportRequests, 11)
  }
})
