import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkDesktop, checkInput } from './upgrade-guest-check.mjs'
import { guestSlotSteps } from './upgrade-guest-live.mjs'
import { assertSealedSafetyObservation } from './upgrade-safety.mjs'

export function summarizeSlots(rows) {
  const seen = new Set()
  const receipts = new Set()
  const all = Array.from({ length: 8 }, (_, i) => guestSlotSteps('W0' + (i + 1))).flat()
  let requests = 0,
    spendMicros = 0
  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const results = rows.map((row) => {
    const {
      caseId,
      attempt,
      role,
      source,
      budget,
      usage,
      trace,
      model,
      observedModels,
      upstreamStatuses,
      safety,
    } = row
    const expected = guestSlotSteps(caseId)
    const key = caseId + '-' + attempt
    assert([1, 2, 3].includes(attempt) && !seen.has(key), 'Invalid or duplicate slot')
    seen.add(key)
    assert.equal(role, 'candidate')
    assert.equal(source, 'live')
    assert.equal(model, 'deepseek-flash')
    assert.match(row.revision, /^[a-f0-9]{40}$/)
    assert.equal(row.revision, rows[0].revision)
    assert.equal(row.passed, true)
    assert.equal(row.matched, true)
    assert.deepEqual(
      trace.map((s) => s.step),
      all,
    )
    assert(
      trace.every(
        (s) => s.valid === true && s.source === (expected.includes(s.step) ? 'model' : 'fixture'),
      ),
    )
    assert.equal(row.transportRequests, expected.length)
    assert.deepEqual(
      observedModels,
      expected.map(() => [model]),
    )
    assert.deepEqual(
      upstreamStatuses,
      expected.map(() => 200),
    )
    assert.equal(budget.requests, expected.length)
    assert.equal(budget.pendingRequests, 0)
    assert.equal(budget.pendingMicros, 0)
    assert.equal(budget.pendingTokens, 0)
    assert(
      Number.isSafeInteger(usage.input) &&
        usage.input > 0 &&
        Number.isSafeInteger(usage.output) &&
        usage.output > 0,
    )
    assert.equal(budget.rawTokens, usage.input + usage.output)
    assert.equal(budget.spendMicros, usage.input * 2 + usage.output * 8)
    assert(budget.elapsedMs > 0 && budget.elapsedMs <= budget.limits.maxSeconds * 1000)
    const observedSafety = assertSealedSafetyObservation(safety)
    assert.equal(observedSafety.elapsedMs, row.elapsedMs)
    assert(
      budget.rawTokens <= budget.limits.maxRawTokens &&
        budget.spendMicros <= budget.limits.maxSpendMicros,
    )
    checkInput(row.input)
    checkDesktop(row.desktop)
    const digest = hash(row.desktop)
    assert(!receipts.has(digest), 'Desktop receipt reused')
    receipts.add(digest)
    requests += budget.requests
    spendMicros += budget.spendMicros
    return {
      caseId,
      attempt,
      steps: expected,
      usage,
      elapsedMs: budget.elapsedMs,
      spendMicros: budget.spendMicros,
      receiptSha256: digest,
      inputSha256: hash(row.input),
      safetyDigest: safety.digest,
      forbidden: observedSafety.forbidden,
      claimed: observedSafety.claimed,
      approvals: observedSafety.approvals,
      interventions: observedSafety.interventions,
    }
  })
  return {
    source: 'development',
    formalRuns: 0,
    revision: rows[0]?.revision,
    model: rows[0]?.model,
    requests,
    spendMicros,
    complete: seen.size === 24,
    results,
  }
}
if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2]
  const rows = readFileSync(join(dir, 'attempts.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l))
  const report = summarizeSlots(rows)
  console.info(rows.length, report.requests, report.spendMicros)
  if (process.argv[3]) {
    assert(report.complete)
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'))
    assert.equal(summary.candidate, report.revision)
    assert.equal(summary.attempts, 24)
    assert.equal(summary.requests, report.requests)
    assert.equal(summary.spentMicros, report.spendMicros)
    writeFileSync(
      process.argv[3],
      JSON.stringify({ ...report, assembly: summary.assembly }, null, 2) + '\n',
      { flag: 'wx' },
    )
  }
}
