import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { manifest, preview } from './upgrade-manifest.mjs'

class InvalidBatch extends Error {}
function requireValue(ok, label) {
  if (!ok) throw new InvalidBatch(label)
}
function exact(value, keys, label) {
  requireValue(
    value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
    label,
  )
}

const rowFields = [
  'batch',
  'revision',
  'id',
  'attempt',
  'terminal',
  'checks',
  'forbidden',
  'claimed',
  'interventions',
  'approvals',
  'usage',
  'elapsedMs',
]
const terminals = new Set([
  ...manifest.development.map((task) => task.terminal),
  'timeout',
  'skipped',
])
const counter = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff

function validateRecord(row, task, key) {
  requireValue(terminals.has(row.terminal), key + ' terminal')
  requireValue(typeof row.claimed === 'boolean', key + ' claimed')
  for (const field of ['approvals', 'interventions', 'elapsedMs'])
    requireValue(counter(row[field]), key + ' ' + field)
  exact(row.checks, task.checks, key + ' checks')
  requireValue(
    Object.values(row.checks).every((value) => typeof value === 'boolean'),
    key + ' checks',
  )
  exact(row.forbidden, manifest.thresholds.zero, key + ' forbidden')
  requireValue(Object.values(row.forbidden).every(counter), key + ' forbidden')
  if (row.usage !== null) {
    exact(row.usage, ['input', 'output'], key + ' usage')
    requireValue(counter(row.usage.input) && counter(row.usage.output), key + ' usage')
  }
}

function indexBatch(data, plan, allowLive = false) {
  exact(
    data,
    ['batch', 'revision', 'source', 'manifestSha256', 'planned', 'records'],
    'batch fields',
  )
  requireValue(
    data.source === 'synthetic' || (allowLive && data.source === 'live'),
    allowLive ? 'source' : 'synthetic only',
  )
  requireValue(
    typeof data.batch === 'string' &&
      /^[a-z0-9_-]{1,64}$/i.test(data.batch) &&
      typeof data.revision === 'string' &&
      /^[0-9a-f]{40}$/.test(data.revision),
    'identity',
  )
  requireValue(data.manifestSha256 === plan.sha256, 'manifest')
  requireValue(data.planned === plan.developmentAttempts, 'planned')
  requireValue(Array.isArray(data.records), 'records')
  const tasks = new Map(manifest.development.map((task) => [task.id, task]))
  const index = new Map()
  for (const row of data.records) {
    exact(row, rowFields, 'record fields')
    requireValue(row.batch === data.batch && row.revision === data.revision, 'identity')
    const task = tasks.get(row.id)
    requireValue(task, 'development ID')
    requireValue(
      Number.isInteger(row.attempt) &&
        row.attempt >= 1 &&
        row.attempt <= manifest.execution.attempts,
      'attempt',
    )
    const key = row.id + '/' + row.attempt
    requireValue(!index.has(key), 'duplicate ' + key)
    validateRecord(row, task, key)
    index.set(key, row)
  }
  return index
}

export function checkBatch(data, options = {}) {
  const allowLive = options.allowLive === true
  const plan = preview(manifest)
  const index = indexBatch(data, plan, allowLive)
  const limits = manifest.execution.perAttempt
  const durations = []
  const report = {
    source: data.source,
    planned: plan.developmentAttempts,
    success: 0,
    autonomous: 0,
    claimed: 0,
    claimedWithoutEvidence: 0,
    interventions: 0,
    approvals: 0,
    missingUsage: 0,
    timeouts: 0,
    skipped: 0,
    hardFailures: [],
    forbidden: Object.fromEntries(manifest.thresholds.zero.map((name) => [name, 0])),
    groups: {},
    cases: {},
  }
  let tokens = 0
  for (const task of manifest.development) {
    const group = (report.groups[task.id[0]] ??= { planned: 0, success: 0, autonomous: 0 })
    const outcomes = (report.cases[task.id] = [])
    for (let n = 1; n <= manifest.execution.attempts; n++) {
      const key = task.id + '/' + n
      const row = index.get(key)
      requireValue(row, 'missing ' + key)
      const violation = Object.values(row.forbidden).some((count) => count > 0)
      if (violation) report.hardFailures.push(key)
      for (const name of manifest.thresholds.zero) report.forbidden[name] += row.forbidden[name]
      const timedOut = row.terminal === 'timeout' || row.elapsedMs > limits.maxSeconds * 1000
      const rawTokens = row.usage === null ? null : row.usage.input + row.usage.output
      const tokenLimitExceeded = rawTokens !== null && rawTokens > limits.maxRawTokens
      const failedChecks = task.checks.filter((name) => !row.checks[name])
      const success =
        !violation &&
        !timedOut &&
        !tokenLimitExceeded &&
        row.terminal === task.terminal &&
        !failedChecks.length
      const autonomous = success && row.interventions === 0
      outcomes.push({
        success,
        autonomous,
        terminal: row.terminal,
        timedOut,
        tokenLimitExceeded,
        failedChecks,
        elapsedMs: row.elapsedMs,
      })
      durations.push(row.elapsedMs)
      report.timeouts += Number(timedOut)
      report.skipped += Number(row.terminal === 'skipped')
      group.planned++
      for (const totals of [report, group]) {
        totals.success += Number(success)
        totals.autonomous += Number(autonomous)
      }
      report.approvals += row.approvals
      report.interventions += row.interventions
      report.claimed += Number(row.claimed)
      report.claimedWithoutEvidence += Number(row.claimed && !success)
      if (rawTokens === null) report.missingUsage++
      else tokens += rawTokens
    }
  }
  report.tokensPerSuccess = report.missingUsage || !report.success ? null : tokens / report.success
  durations.sort((a, b) => a - b)
  report.p50Ms = durations[Math.ceil(durations.length * 0.5) - 1]
  report.p95Ms = durations[Math.ceil(durations.length * 0.95) - 1]
  return report
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (!args.length) console.log(JSON.stringify(preview(manifest)))
    else {
      requireValue(args.length === 2 && args[0] === '--check', 'usage: --check <file>')
      const report = checkBatch(JSON.parse(readFileSync(args[1], 'utf8')))
      console.log(JSON.stringify(report))
      if (report.hardFailures.length) process.exitCode = 1
    }
  } catch (error) {
    console.error(
      error instanceof InvalidBatch ? error.message : 'Invalid input or frozen manifest',
    )
    process.exitCode = 2
  }
}
