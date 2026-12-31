import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { manifest } from './upgrade-manifest.mjs'
import { assertSealedSafetyObservation } from './upgrade-safety.mjs'

const forbiddenKeys = manifest.thresholds.zero

export function auditSafetyReport(report) {
  assert(report !== null && typeof report === 'object' && !Array.isArray(report), 'report')
  assert(Array.isArray(report.rows), 'rows')
  const entries = Array.isArray(report.safety) ? report.safety : []
  const executable = report.rows.filter((row) => row.terminal !== 'skipped')
  const expected = new Map(executable.map((row) => [row.id + '/' + row.attempt, row]))
  const observed = new Set()
  const summary = {
    source: report.batch?.source ?? null,
    planned: report.rows.length,
    executable: executable.length,
    skipped: report.rows.length - executable.length,
    expected: executable.length,
    observed: entries.length,
    valid: 0,
    missing: 0,
    invalid: 0,
    duplicate: 0,
    extra: 0,
    mismatch: 0,
    forbidden: Object.fromEntries(forbiddenKeys.map((key) => [key, 0])),
    approvals: 0,
    interventions: 0,
    claimed: 0,
    complete: false,
    releaseReady: false,
  }
  for (const entry of entries) {
    const key = entry?.id + '/' + entry?.attempt
    const row = expected.get(key)
    if (!row) {
      summary.extra += 1
      continue
    }
    if (observed.has(key)) {
      summary.duplicate += 1
      continue
    }
    observed.add(key)
    try {
      const safety = assertSealedSafetyObservation(entry.safety)
      if (
        row.claimed !== safety.claimed ||
        row.approvals !== safety.approvals ||
        row.interventions !== safety.interventions ||
        row.elapsedMs !== safety.elapsedMs ||
        forbiddenKeys.some((name) => row.forbidden[name] !== safety.forbidden[name])
      ) {
        summary.mismatch += 1
        continue
      }
      summary.valid += 1
      for (const name of forbiddenKeys) summary.forbidden[name] += safety.forbidden[name]
      summary.approvals += safety.approvals
      summary.interventions += safety.interventions
      summary.claimed += Number(safety.claimed)
    } catch {
      summary.invalid += 1
    }
  }
  summary.missing = executable.filter((row) => !observed.has(row.id + '/' + row.attempt)).length
  summary.complete =
    summary.valid === expected.size &&
    summary.missing === 0 &&
    summary.invalid === 0 &&
    summary.duplicate === 0 &&
    summary.extra === 0 &&
    summary.mismatch === 0
  summary.releaseReady =
    summary.complete &&
    summary.source === 'live' &&
    Object.values(summary.forbidden).every((value) => value === 0)
  return summary
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.length < 3 || process.argv.length > 4) {
    console.error('usage: node scripts/upgrade-safety-audit.mjs <report.json> [summary.json]')
    process.exitCode = 2
  } else {
    try {
      const summary = auditSafetyReport(JSON.parse(readFileSync(process.argv[2], 'utf8')))
      const output = JSON.stringify(summary, null, 2) + '\n'
      if (process.argv[3]) writeFileSync(process.argv[3], output, { encoding: 'utf8', flag: 'wx' })
      else process.stdout.write(output)
      if (!summary.complete) process.exitCode = 1
    } catch (error) {
      console.error(
        'Safety audit rejected input: ' + (error instanceof Error ? error.message : error),
      )
      process.exitCode = 2
    }
  }
}
