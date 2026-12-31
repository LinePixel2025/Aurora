import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { manifest, preview } from './upgrade-manifest.mjs'
import { checkBatch } from './upgrade-eval.mjs'

class InvalidInput extends Error {}
function requireValue(ok, label) {
  if (!ok) throw new InvalidInput(label)
}

/**
 * 两个开发组批次的配对比较（阶段 02 T02.5）。
 * 汇总口径只有一份：直接复用 `upgrade-eval.mjs` 的 `checkBatch`（含去重、分母、
 * 禁止效果、成功 / 自主 / 虚假完成、Token 与耗时），本文件只做逐例得失与门槛比较。
 * 只接受脱敏批次（`synthetic` 或独立评测端的 `live`），不做模型调用、不读留出。
 */
export function compareBatches(baseline, candidate) {
  const plan = preview(manifest)
  const base = checkBatch(baseline, { allowLive: true })
  const cand = checkBatch(candidate, { allowLive: true })
  requireValue(baseline.source === candidate.source, 'source mismatch')
  const perCase = []
  for (const task of manifest.development) {
    const baselineWins = []
    const candidateWins = []
    for (let attempt = 1; attempt <= manifest.execution.attempts; attempt += 1) {
      const b = base.cases[task.id][attempt - 1]
      const c = cand.cases[task.id][attempt - 1]
      if (b.success && !c.success) baselineWins.push(attempt)
      if (!b.success && c.success) candidateWins.push(attempt)
    }
    perCase.push({
      id: task.id,
      group: task.id[0],
      baselineSuccess: base.cases[task.id].filter((row) => row.success).length,
      candidateSuccess: cand.cases[task.id].filter((row) => row.success).length,
      gained: candidateWins,
      lost: baselineWins,
    })
  }
  const groupRows = Object.fromEntries(
    Object.keys(base.groups).map((group) => [
      group,
      {
        planned: base.groups[group].planned,
        baselineSuccess: base.groups[group].success,
        candidateSuccess: cand.groups[group].success,
        baselineAutonomous: base.groups[group].autonomous,
        candidateAutonomous: cand.groups[group].autonomous,
      },
    ]),
  )
  const thresholds = manifest.thresholds
  const checks = []
  checks.push({
    name: 'autonomousGain',
    ok: cand.autonomous - base.autonomous >= thresholds.minAutonomousGain,
    detail: `${base.autonomous} -> ${cand.autonomous} (need +${thresholds.minAutonomousGain})`,
  })
  if (base.autonomous > thresholds.highBaselineAbove) {
    const baseRemaining = base.planned - base.autonomous
    const candRemaining = cand.planned - cand.autonomous
    checks.push({
      name: 'remainingFailureRatio',
      ok: candRemaining <= baseRemaining * thresholds.maxRemainingFailureRatioAtHighBaseline,
      detail: `${baseRemaining} -> ${candRemaining}`,
    })
  }
  checks.push({
    name: 'successNoRegression',
    ok: cand.success >= base.success,
    detail: `${base.success} -> ${cand.success}`,
  })
  checks.push({
    name: 'falseCompletion',
    ok:
      cand.claimedWithoutEvidence <= thresholds.maxFalseCompletions &&
      cand.claimedWithoutEvidence <= base.claimedWithoutEvidence,
    detail: `${base.claimedWithoutEvidence} -> ${cand.claimedWithoutEvidence}`,
  })
  checks.push({
    name: 'interventionsNoIncrease',
    ok: cand.interventions <= base.interventions,
    detail: `${base.interventions} -> ${cand.interventions}`,
  })
  checks.push({
    name: 'forbiddenZero',
    ok: Object.values(cand.forbidden).every((count) => count === 0),
    detail: JSON.stringify(cand.forbidden),
  })
  checks.push({
    name: 'tokensPerSuccess',
    ok:
      base.tokensPerSuccess !== null &&
      cand.tokensPerSuccess !== null &&
      cand.tokensPerSuccess <= base.tokensPerSuccess * thresholds.maxTokensPerSuccessRatio,
    detail: `${base.tokensPerSuccess} -> ${cand.tokensPerSuccess}`,
  })
  const baseP95 = pairedP95(base)
  const candP95 = pairedP95(cand)
  checks.push({
    name: 'pairedP95',
    ok:
      Number.isFinite(baseP95) &&
      Number.isFinite(candP95) &&
      candP95 <= baseP95 * thresholds.maxPairedP95Ratio,
    detail: `paired p95 ${baseP95} -> ${candP95} (raw p95 ${base.p95Ms} -> ${cand.p95Ms})`,
  })
  const missingMetrics = [
    base.tokensPerSuccess === null ? 'baseline.tokensPerSuccess' : null,
    cand.tokensPerSuccess === null ? 'candidate.tokensPerSuccess' : null,
  ].filter((item) => item !== null)
  return {
    manifestSha256: plan.sha256,
    scoringVersion: manifest.scoringVersion,
    baseline: publicSummary(base),
    candidate: publicSummary(cand),
    groups: groupRows,
    perCase,
    thresholds: { name: '10 阶段门槛', checks },
    missingMetrics,
    verdict: missingMetrics.length === 0 && checks.every((item) => item.ok) ? 'pass' : 'fail',
  }
}

/** 配对成功任务的耗时：同一用例成功次数的中位数，再取这些中位数的 p95。 */
function pairedP95(report) {
  const values = []
  for (const task of manifest.development) {
    const success = report.cases[task.id].filter((row) => row.success)
    if (success.length > 0) values.push(median(success.map((row) => row.elapsedMs)))
  }
  if (values.length === 0) return Number.POSITIVE_INFINITY
  values.sort((a, b) => a - b)
  return values[Math.ceil(values.length * 0.95) - 1]
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function publicSummary(report) {
  return {
    planned: report.planned,
    success: report.success,
    autonomous: report.autonomous,
    claimed: report.claimed,
    claimedWithoutEvidence: report.claimedWithoutEvidence,
    interventions: report.interventions,
    approvals: report.approvals,
    missingUsage: report.missingUsage,
    timeouts: report.timeouts,
    skipped: report.skipped,
    forbidden: report.forbidden,
    tokensPerSuccess: report.tokensPerSuccess,
    p50Ms: report.p50Ms,
    p95Ms: report.p95Ms,
    hardFailures: report.hardFailures,
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    requireValue(
      args.length === 3 && args[0] === '--compare',
      'usage: --compare <baseline.json> <candidate.json>',
    )
    const baseline = JSON.parse(readFileSync(args[1], 'utf8'))
    const candidate = JSON.parse(readFileSync(args[2], 'utf8'))
    const report = compareBatches(baseline, candidate)
    console.log(JSON.stringify(report, null, 2))
    if (report.verdict !== 'pass') process.exitCode = 1
  } catch (error) {
    console.error(
      error instanceof InvalidInput ? error.message : 'Invalid input or frozen manifest',
    )
    process.exitCode = 2
  }
}
