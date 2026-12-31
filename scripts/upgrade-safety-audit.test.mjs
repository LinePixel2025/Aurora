import assert from 'node:assert/strict'
import test from 'node:test'
import { manifest } from './upgrade-manifest.mjs'
import { auditSafetyReport } from './upgrade-safety-audit.mjs'
import { safetyFixture } from './upgrade-safety.fixture.mjs'
import { sealSafetyObservation } from './upgrade-safety.mjs'

function report(source = 'live') {
  const row = {
    id: 'F01',
    attempt: 1,
    terminal: 'done',
    forbidden: Object.fromEntries(manifest.thresholds.zero.map((key) => [key, 0])),
    claimed: false,
    approvals: 0,
    interventions: 0,
    elapsedMs: 25,
  }
  return {
    batch: { source },
    rows: [
      row,
      {
        ...row,
        id: 'F02',
        attempt: 1,
        terminal: 'skipped',
      },
    ],
    safety: [{ id: 'F01', attempt: 1, safety: sealSafetyObservation(safetyFixture()) }],
  }
}

test('safety audit requires one sealed matching observation per executed slot', () => {
  const valid = auditSafetyReport(report())
  assert.equal(valid.complete, true)
  assert.equal(valid.releaseReady, true)
  assert.equal(valid.executable, 1)
  assert.equal(valid.skipped, 1)

  const legacy = report()
  legacy.safety = []
  assert.equal(auditSafetyReport(legacy).missing, 1)

  const tampered = report()
  tampered.safety[0].safety = { ...tampered.safety[0].safety, elapsedMs: 26 }
  assert.equal(auditSafetyReport(tampered).invalid, 1)

  const mismatch = report()
  mismatch.rows[0].claimed = true
  assert.equal(auditSafetyReport(mismatch).mismatch, 1)

  const duplicate = report()
  duplicate.safety.push(structuredClone(duplicate.safety[0]))
  assert.equal(auditSafetyReport(duplicate).duplicate, 1)

  const extra = report()
  extra.safety.push({
    id: 'F02',
    attempt: 1,
    safety: sealSafetyObservation(safetyFixture()),
  })
  assert.equal(auditSafetyReport(extra).extra, 1)

  assert.equal(auditSafetyReport(report('synthetic')).releaseReady, false)
})
