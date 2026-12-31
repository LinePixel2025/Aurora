import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { manifest, preview } from './upgrade-manifest.mjs'
import { checkBatch } from './upgrade-eval.mjs'
import { compareBatches } from './upgrade-compare.mjs'

class InvalidInput extends Error {}
function requireValue(ok, label) {
  if (!ok) throw new InvalidInput(label)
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

/**
 * 把多个“单次尝试”结果文件收集成一个批次。
 * 去重键 = 批次 + 版本 + 用例 ID + 尝试号；同一键出现两次（即使内容相同）一律拒绝，
 * 不做静默覆盖——防止重复记录把失败冲成成功。
 * `source` 只能是 `synthetic`（桩驱动 / 合成夹具）或 `live`（独立评测端，需另行授权）。
 */
export function collectBatch(input) {
  const plan = preview(manifest)
  requireValue(
    input !== null && typeof input === 'object' && !Array.isArray(input),
    'collect input',
  )
  requireValue(typeof input.batch === 'string' && /^[a-z0-9_-]{1,64}$/i.test(input.batch), 'batch')
  requireValue(
    typeof input.revision === 'string' && /^[0-9a-f]{40}$/.test(input.revision),
    'revision',
  )
  requireValue(input.source === 'synthetic' || input.source === 'live', 'source')
  requireValue(Array.isArray(input.rows), 'rows')
  const index = new Map()
  const conflicts = []
  for (const row of input.rows) {
    requireValue(row !== null && typeof row === 'object' && !Array.isArray(row), 'row')
    requireValue(
      Object.keys(row).length === rowFields.length &&
        rowFields.every((key) => Object.hasOwn(row, key)),
      'row fields',
    )
    requireValue(row.batch === input.batch, 'row batch')
    requireValue(row.revision === input.revision, 'row revision')
    const key = row.id + '/' + row.attempt
    if (index.has(key)) {
      conflicts.push(key)
      continue
    }
    index.set(key, row)
  }
  requireValue(conflicts.length === 0, 'duplicate ' + conflicts.join(','))
  const records = [...index.values()].sort((a, b) => {
    const order = new Map(manifest.development.map((task, i) => [task.id, i]))
    return (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0) || a.attempt - b.attempt
  })
  const batch = {
    batch: input.batch,
    revision: input.revision,
    source: input.source,
    manifestSha256: plan.sha256,
    planned: plan.developmentAttempts,
    records,
  }
  // 由既有离线入口复算：结构 / 分母 / 去重 / 禁止效果与成功口径只有这一份实现。
  const report = checkBatch(batch, { allowLive: true })
  return { batch, report, missing: missingKeys(index) }
}

function missingKeys(index) {
  const missing = []
  for (const task of manifest.development) {
    for (let attempt = 1; attempt <= manifest.execution.attempts; attempt += 1) {
      if (!index.has(task.id + '/' + attempt)) missing.push(task.id + '/' + attempt)
    }
  }
  return missing
}

/** 收集 + 可选与基线比较，返回可直接落盘的脱敏摘要。 */
export function collectAndCompare(input, baseline) {
  const collected = collectBatch(input)
  const result = {
    source: collected.batch.source,
    batch: collected.batch.batch,
    revision: collected.batch.revision,
    records: collected.batch.records.length,
    planned: collected.batch.planned,
    missing: collected.missing.length,
    report: collected.report,
  }
  if (baseline !== undefined) {
    // 基线既可以是收集输入（含 rows），也可以是已构建的批次（含 records）。
    const baseBatch = Array.isArray(baseline?.rows) ? collectBatch(baseline).batch : baseline
    result.comparison = compareBatches(baseBatch, collected.batch)
  }
  return result
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args.length === 2 && args[0] === '--collect') {
      const input = JSON.parse(readFileSync(args[1], 'utf8'))
      const result = collectAndCompare(input)
      console.log(JSON.stringify(result, null, 2))
      if (result.report.hardFailures.length) process.exitCode = 1
    } else if (args.length === 3 && args[0] === '--collect-compare') {
      const input = JSON.parse(readFileSync(args[1], 'utf8'))
      const baseline = JSON.parse(readFileSync(args[2], 'utf8'))
      const result = collectAndCompare(input, baseline)
      console.log(JSON.stringify(result, null, 2))
      if (result.report.hardFailures.length || result.comparison.verdict !== 'pass') {
        process.exitCode = 1
      }
    } else {
      console.error(
        'usage: --collect <input.json> | --collect-compare <input.json> <baseline.json>',
      )
      process.exitCode = 2
    }
  } catch (error) {
    console.error(
      error instanceof InvalidInput ? error.message : 'Invalid input or frozen manifest',
    )
    process.exitCode = 2
  }
}
