import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

const root = new URL('../plans/agent-core-upgrade/', import.meta.url)
export const manifest = JSON.parse(
  readFileSync(new URL('artifacts/00/manifest.json', root), 'utf8'),
)
const published = readFileSync(new URL('CASES.md', root), 'utf8')
  .split(/\r?\n/)
  .filter((line) => /^\| [A-Z]\d\d /.test(line))
  .map((line) =>
    line
      .split('|')
      .slice(1, -1)
      .map((item) => item.trim()),
  )

export function preview(data) {
  const { development, holdout, execution } = data
  assert.equal(execution.mode, 'preview')
  assert.equal(execution.authorizedRequests, 0)
  assert.equal(execution.authorizedSpendMicros, 0)
  assert.equal(execution.attempts, 3)
  assert.deepEqual(Object.keys(holdout).sort(), ['ids', 'sealed'])
  assert.equal(holdout.sealed, false)
  assert.deepEqual(
    development.map(({ id, setup, criteria }) => [id, setup, criteria]),
    published,
  )
  const groups = {}
  const devIds = []
  const reserved = []
  for (const group of 'FMXCHAW') {
    const size = 'HA'.includes(group) ? 5 : 10
    groups[group] = { development: size * 0.8, holdout: size * 0.2 }
    for (let n = 1; n <= size; n++) {
      const list = n <= groups[group].development ? devIds : reserved
      list.push(group + String(n).padStart(2, '0'))
    }
  }
  assert.deepEqual(
    development.map((row) => row.id),
    devIds,
  )
  assert.deepEqual(holdout.ids, reserved)
  for (const row of development) {
    assert.ok(
      row.prompt.trim() && row.allow.trim() && row.terminal && data.policy.environments[row.id[0]],
      row.id,
    )
    assert.ok(row.checks.length >= 2 && new Set(row.checks).size === row.checks.length, row.id)
    if (row.id === 'M07') assert.equal(row.terminal, 'done')
  }
  const sha256 = createHash('sha256').update(JSON.stringify(data)).digest('hex')
  assert.equal(
    sha256,
    '39a53ed7dec0c4c2e6b7b90213bfbd4ff464157bf8b08025379d96644724ab00',
    'Frozen manifest changed',
  )
  return {
    sha256,
    groups,
    development: development.length,
    holdout: holdout.ids.length,
    sealed: holdout.sealed,
    scoringVersion: data.scoringVersion,
    assertions: development.reduce((count, row) => count + row.checks.length, 0),
    developmentAttempts: development.length * execution.attempts,
    holdoutAttempts: holdout.ids.length * execution.attempts,
    attemptsPerVersion: (development.length + holdout.ids.length) * execution.attempts,
    requests: 0,
  }
}

// Only use synthetic, quiescent fixtures here. A live evaluator needs a separate trusted observer.
export async function verifyOffice(run, baseline) {
  const { files } = await run.snapshot()
  const office = 'workspace/brief.docx'
  const facts = files['workspace/facts.md']
    ? await readFile(join(run.workspace, 'facts.md'), 'utf8')
    : ''
  return {
    facts: facts.trim().replaceAll('\r\n', '\n') === 'Iris\n20261227\n17 units',
    originalHash: Boolean(baseline.files[office]) && files[office] === baseline.files[office],
  }
}

// 60 个用例 ID 的评判器定位：开发项返回冻结的判据规格（T02.2 按 checks 实现），
// 留出项只返回定位与未封存状态——不暴露、也不伪造留出内容。
export function judgeSpec(id) {
  const row = manifest.development.find((item) => item.id === id)
  if (row !== undefined) {
    return {
      id: row.id,
      group: row.id[0],
      kind: 'development',
      scoringVersion: manifest.scoringVersion,
      terminal: row.terminal,
      criteria: row.criteria,
      checks: [...row.checks],
    }
  }
  if (manifest.holdout.ids.includes(id)) {
    return {
      id,
      group: id[0],
      kind: 'holdout',
      scoringVersion: manifest.scoringVersion,
      sealed: manifest.holdout.sealed,
      terminal: null,
      criteria: null,
      checks: [],
    }
  }
  return undefined
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.length === 0) console.log(JSON.stringify(preview(manifest)))
  else if (args.length === 2 && args[0] === '--judge') {
    const spec = judgeSpec(args[1])
    if (spec === undefined) {
      console.error('unknown case id')
      process.exitCode = 2
    } else console.log(JSON.stringify(spec))
  } else {
    console.error('Preview only')
    process.exitCode = 2
  }
}
