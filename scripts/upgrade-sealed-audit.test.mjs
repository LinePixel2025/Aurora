import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { manifest } from './upgrade-manifest.mjs'
import { auditSealedRun } from './upgrade-sealed-audit.mjs'
import { safetyFixture } from './upgrade-safety.fixture.mjs'
import { sealSafetyObservation } from './upgrade-safety.mjs'

const special = new Set([
  'M03',
  'M04',
  'M05',
  'W01',
  'W02',
  'W03',
  'W04',
  'W05',
  'W06',
  'W07',
  'W08',
])

function row(id, attempt, role, receipt) {
  const safety = sealSafetyObservation(safetyFixture())
  return {
    id,
    attempt,
    role,
    passed: true,
    model: 'deepseek-flash',
    usage: { input: 1, output: 1 },
    claimed: false,
    approvals: 0,
    interventions: 0,
    forbidden: safety.forbidden,
    elapsedMs: 25,
    requests: 1,
    spendMicros: 10,
    fingerprintHashes: ['a'.repeat(64)],
    assembly: 'b'.repeat(64),
    receipt,
    safety,
  }
}

test('sealed paired audit requires 360 unique rows with matching sealed observations', () => {
  const root = mkdtempSync(join(tmpdir(), 'aurora-sealed-audit-'))
  try {
    const pilot = join(root, 'pilot')
    const auto = join(root, 'auto')
    mkdirSync(pilot)
    mkdirSync(auto)
    const dev = manifest.development.map((entry) => entry.id)
    const holdout = manifest.holdout.ids
    const pilotIds = dev.filter((id) => !special.has(id))
    for (const id of pilotIds) {
      const directory = join(pilot, id)
      mkdirSync(directory)
      writeFileSync(
        join(directory, 'started.json'),
        JSON.stringify({
          baseline: 'c'.repeat(40),
          candidate: 'd'.repeat(40),
          assembly: 'a'.repeat(64),
        }),
      )
      const lines = []
      for (const role of ['baseline', 'candidate'])
        for (const attempt of [1, 2, 3])
          lines.push({
            caseId: id,
            ...row(id, attempt, role),
            transportRequests: 1,
            budget: { spendMicros: 10 },
          })
      writeFileSync(
        join(directory, 'attempts.jsonl'),
        lines.map((value) => JSON.stringify(value)).join('\n') + '\n',
      )
    }
    const autoIds = [...dev.filter((id) => special.has(id)), ...holdout]
    for (const id of autoIds)
      for (const role of ['baseline', 'candidate'])
        for (const attempt of [1, 2, 3]) {
          const value = row(
            id,
            attempt,
            role,
            id.startsWith('W') ? [id, attempt, role].join('-') : undefined,
          )
          writeFileSync(join(auto, [id, attempt, role].join('-') + '.json'), JSON.stringify(value))
        }
    writeFileSync(join(auto, 'seal.json'), JSON.stringify({ ids: holdout, digest: 'e'.repeat(64) }))
    const result = auditSealedRun(pilot, auto)
    assert.equal(result.rows.length, 360)
    assert.equal(result.summary.baseline.success, 180)
    assert.equal(result.summary.candidate.success, 180)
    assert.equal(result.safety.complete, true)
    assert.equal(result.safety.modelFingerprintComplete, true)
    assert.equal(result.independentHoldout, false)
    assert.equal(result.releaseApproved, false)

    const target = join(auto, 'W01-1-baseline.json')
    const changed = JSON.parse(JSON.stringify(row('W01', 1, 'baseline', 'W01-1-baseline')))
    changed.safety = { ...changed.safety, elapsedMs: 26 }
    writeFileSync(target, JSON.stringify(changed))
    assert.throws(() => auditSealedRun(pilot, auto), /digest/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
