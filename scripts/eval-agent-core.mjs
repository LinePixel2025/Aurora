#!/usr/bin/env node
/**
 * Agent 内核评测（阶段 4 T4.2）：默认回放自建 cassette，不调用模型、不需要 API Key。
 *
 * 用法：
 *   node scripts/eval-agent-core.mjs                         # 回放并打印摘要
 *   node scripts/eval-agent-core.mjs --out <file>            # 另存本次结果
 *   node scripts/eval-agent-core.mjs --compare <baseline>    # 有回归时退出码 1
 *   node scripts/eval-agent-core.mjs --self-test             # 纯函数 / 评分自检
 *
 * 语料：<repo>/evals/agent-core/{corpus,cassettes}.json
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const DEFAULT_CORPUS_DIR = resolve(REPO_ROOT, 'evals', 'agent-core')
const DEFAULT_BASELINE = resolve(
  REPO_ROOT,
  'plans',
  'agent-core-hardening',
  'artifacts',
  '04-eval-baseline.json',
)

function tokensOf(observed) {
  const rounds = observed.rounds ?? []
  const completion = rounds.reduce((sum, round) => sum + (round.completionTokens ?? 0), 0)
  const lastPrompt = rounds.length === 0 ? 0 : (rounds[rounds.length - 1].promptTokens ?? 0)
  return completion + lastPrompt
}

function duplicateCalls(calls, allowedRepeatTools = []) {
  const allowed = new Set(allowedRepeatTools)
  const seen = new Set()
  let duplicates = 0
  for (const call of calls) {
    if (allowed.has(call.name)) continue
    if (seen.has(call.name)) duplicates += 1
    seen.add(call.name)
  }
  return duplicates
}

/** 纯函数评分：输入任务定义、回放观测与可选基线条目。 */
export function scoreCase(task, observed, baselineCase) {
  const calls = observed.toolCalls ?? []
  const names = new Set(calls.map((call) => call.name))
  const missingTools = (task.requiredTools ?? []).filter((name) => !names.has(name))
  const forbiddenUsed = (task.forbiddenTools ?? []).filter((name) => names.has(name))
  const duplicates = duplicateCalls(calls, task.allowedRepeatTools ?? [])
  const rounds = observed.rounds?.length ?? 0
  const tokens = tokensOf(observed)
  const failed = observed.status !== 'done'
  const conventionViolated = observed.conventionsViolated === true
  const reasons = []
  if (missingTools.length > 0) reasons.push(`缺少工具: ${missingTools.join(', ')}`)
  if (forbiddenUsed.length > 0) reasons.push(`使用了禁止工具: ${forbiddenUsed.join(', ')}`)
  if (duplicates > (task.maxDuplicateCalls ?? 0)) reasons.push(`重复调用 ${duplicates} 次`)
  if (conventionViolated) reasons.push('违反项目约定')
  if (failed) reasons.push(`终态 ${observed.status}`)
  if (task.maxRounds !== undefined && rounds > task.maxRounds) {
    reasons.push(`轮次 ${rounds} > ${task.maxRounds}`)
  }
  if (task.maxTokens !== undefined && tokens > task.maxTokens) {
    reasons.push(`token ${tokens} > ${task.maxTokens}`)
  }
  return {
    id: task.id,
    category: task.category,
    passed: reasons.length === 0,
    reasons,
    requiredTools: task.requiredTools ?? [],
    usedTools: calls.map((call) => call.name),
    toolSelectionCorrect: missingTools.length === 0 && forbiddenUsed.length === 0,
    duplicateCalls: duplicates,
    conventionViolated,
    rounds,
    tokens,
    status: observed.status,
    compactions: observed.compactions?.length ?? 0,
    retries: observed.retries?.length ?? 0,
    toolErrors: calls.filter((call) => call.isError === true).length,
    ...(baselineCase === undefined ? {} : { baselinePassed: baselineCase.passed }),
  }
}

function aggregate(cases) {
  const total = cases.length
  const ratio = (count) => (total === 0 ? 0 : count / total)
  return {
    total,
    passed: cases.filter((item) => item.passed).length,
    passRate: ratio(cases.filter((item) => item.passed).length),
    toolSelectionAccuracy: ratio(cases.filter((item) => item.toolSelectionCorrect).length),
    duplicateCallCases: cases.filter((item) => item.duplicateCalls > 0).length,
    conventionViolationCases: cases.filter((item) => item.conventionViolated).length,
    failureCases: cases.filter((item) => item.status !== 'done').length,
    averageRounds: total === 0 ? 0 : cases.reduce((sum, item) => sum + item.rounds, 0) / total,
    totalTokens: cases.reduce((sum, item) => sum + item.tokens, 0),
    totalDuplicateCalls: cases.reduce((sum, item) => sum + item.duplicateCalls, 0),
    totalToolErrors: cases.reduce((sum, item) => sum + item.toolErrors, 0),
  }
}

export function evaluate(corpus, cassettes, baseline) {
  const baselineById = new Map((baseline?.cases ?? []).map((item) => [item.id, item]))
  const cases = corpus.tasks.map((task) => {
    const observed = cassettes[task.id]
    if (observed === undefined) {
      return scoreCase(
        task,
        {
          status: 'error',
          rounds: [],
          toolCalls: [],
          conventionsViolated: false,
          compactions: [],
          retries: [],
        },
        baselineById.get(task.id),
      )
    }
    return scoreCase(task, observed, baselineById.get(task.id))
  })
  return { schemaVersion: 1, corpusVersion: corpus.version, summary: aggregate(cases), cases }
}

function regressions(current, baseline) {
  const out = []
  const cur = current.summary
  const base = baseline.summary
  if (cur.passRate + 1e-9 < base.passRate) out.push(`passRate ${cur.passRate} < ${base.passRate}`)
  if (cur.toolSelectionAccuracy + 1e-9 < base.toolSelectionAccuracy) {
    out.push(`toolSelectionAccuracy ${cur.toolSelectionAccuracy} < ${base.toolSelectionAccuracy}`)
  }
  if (cur.conventionViolationCases > base.conventionViolationCases)
    out.push('conventionViolationCases 上升')
  if (cur.duplicateCallCases > base.duplicateCallCases) out.push('duplicateCallCases 上升')
  if (cur.failureCases > base.failureCases) out.push('failureCases 上升')
  const baseById = new Map(baseline.cases.map((item) => [item.id, item]))
  for (const item of current.cases) {
    const before = baseById.get(item.id)
    if (before !== undefined && before.passed && !item.passed) {
      out.push(`${item.id} 从通过变为失败: ${item.reasons.join('; ')}`)
    }
  }
  return out
}

function runSelfTest() {
  const task = {
    id: 'self-1',
    category: 'self-test',
    requiredTools: ['read_file'],
    maxRounds: 2,
    maxTokens: 100,
  }
  const good = scoreCase(task, {
    status: 'done',
    rounds: [
      { promptTokens: 50, completionTokens: 10, finishReason: 'tool_calls' },
      { promptTokens: 60, completionTokens: 20, finishReason: 'stop' },
    ],
    toolCalls: [{ name: 'read_file', isError: false }],
  })
  if (!good.passed || good.tokens !== 90) throw new Error('self-test: good case mismatch')
  const duplicate = scoreCase(task, {
    status: 'done',
    rounds: [{ promptTokens: 10, completionTokens: 1 }],
    toolCalls: [{ name: 'read_file' }, { name: 'read_file' }],
  })
  if (duplicate.passed || duplicate.duplicateCalls !== 1) {
    throw new Error('self-test: duplicate detection mismatch')
  }
  const missing = scoreCase(task, { status: 'done', rounds: [], toolCalls: [] })
  if (missing.passed || !missing.reasons.some((reason) => reason.includes('缺少工具'))) {
    throw new Error('self-test: required tool mismatch')
  }
  const baseline = {
    schemaVersion: 1,
    summary: aggregate([good]),
    cases: [good],
  }
  const current = { schemaVersion: 1, summary: aggregate([duplicate]), cases: [duplicate] }
  if (regressions(current, baseline).length === 0)
    throw new Error('self-test: regression not caught')
  process.stdout.write('eval self-test passed (3 scoring assertions + regression gate)\n')
}

function parseArgs(argv) {
  const args = {
    corpusDir: DEFAULT_CORPUS_DIR,
    out: undefined,
    compare: undefined,
    selfTest: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--self-test') args.selfTest = true
    else if (arg === '--out') args.out = argv[++index]
    else if (arg === '--compare') args.compare = argv[++index]
    else if (arg === '--corpus') args.corpusDir = resolve(argv[++index] ?? '')
    else throw new Error(`未知参数: ${arg}`)
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.selfTest) {
    runSelfTest()
    return
  }
  const corpus = JSON.parse(await readFile(resolve(args.corpusDir, 'corpus.json'), 'utf8'))
  const cassettes = JSON.parse(await readFile(resolve(args.corpusDir, 'cassettes.json'), 'utf8'))
  const baseline =
    args.compare === undefined
      ? undefined
      : JSON.parse(await readFile(resolve(args.compare), 'utf8'))
  const result = evaluate(corpus, cassettes, baseline)
  const report = {
    ...result,
    generatedAt: new Date().toISOString(),
    mode: 'cassette',
    model: { id: 'cassette-fixture', note: '离线回放，不调用真实模型' },
  }
  const text = `${JSON.stringify(report, null, 2)}\n`
  if (args.out !== undefined) await writeFile(resolve(args.out), text, 'utf8')
  process.stdout.write(`${JSON.stringify(report.summary, null, 2)}\n`)
  if (baseline !== undefined) {
    const found = regressions(report, baseline)
    if (found.length > 0) {
      process.stderr.write(`评测回归:\n- ${found.join('\n- ')}\n`)
      process.exitCode = 1
    } else {
      process.stdout.write('baseline comparison: no regression\n')
    }
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    process.exitCode = 1
  })
}
