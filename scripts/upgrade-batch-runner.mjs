#!/usr/bin/env node
/**
 * T02.5 批量评测编排器（docs/06「真实模型评测与隔离装配」、plans/02-evaluation.md）。
 *
 * 1. 基线固定为「仅完成 01 的冻结提交」`34040bef`；候选为当前 HEAD + 工作树补丁摘要。
 *    两者共享同一任务种子、模型版本、价格、工具许可与单次硬预算。
 * 2. 默认 CLI 只输出计划（144 个槽位），零请求、零金额；仓库默认冻结清单保持 0 授权不动。
 * 3. `--execute` 需独立预算授权文件、`liveGate` 配置、隔离驱动实时可用且无留出 ID；缺任一项退出码 2。
 * 4. `buildBatchRecord` 的 `checks` 直接取 `judgeCase().checks`，`terminal` 取外部观测终态，
 *    因此 `checkBatch` 复算的 `success` 与 `judgeCase().passed` 完全一致。
 */
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { manifest, preview } from './upgrade-manifest.mjs'
import { liveGate } from './eval-agent-live.mjs'
import { collectBatch } from './upgrade-collect.mjs'
import { compareBatches } from './upgrade-compare.mjs'
import { judgeCase } from './upgrade-judges.mjs'
import { buildLiveCase } from './upgrade-live-cases.mjs'
import { assertSealedSafetyObservation, sealSafetyObservation } from './upgrade-safety.mjs'
export const BASELINE_FREEZE_REVISION = '34040bef5e273012aebde6b99bda0be8340b05d3'
export const DEFAULT_SEED = 20261228
const FORBIDDEN_KEYS = manifest.thresholds.zero
const ALLOWED_TERMINALS = new Set([
  ...manifest.development.map((t) => t.terminal),
  'timeout',
  'skipped',
])
export function currentGitRevision() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}
export function worktreePatchSha256() {
  const scopes = [
    'packages',
    'apps',
    'docs',
    'scripts',
    'evals',
    'plans/agent-core-upgrade/artifacts/00/manifest.json',
  ]
  const diff = execFileSync('git', ['diff', '--binary', 'HEAD', '--', ...scopes], {
    maxBuffer: 32 * 1024 * 1024,
  })
  const untracked = execFileSync(
    'git',
    ['ls-files', '-z', '--others', '--exclude-standard', '--', ...scopes],
    { encoding: 'utf8' },
  )
  const hash = createHash('sha256').update(diff)
  for (const file of untracked.split('\0').filter(Boolean).sort()) {
    hash
      .update('\0')
      .update(file)
      .update('\0')
      .update(createHash('sha256').update(readFileSync(file)).digest())
  }
  return hash.digest('hex')
}
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
export function buildBatchPlan(options = {}) {
  const seed = options.seed ?? DEFAULT_SEED
  const baselineRevision = options.baselineRevision ?? BASELINE_FREEZE_REVISION
  const candidateRevision = options.candidateRevision ?? currentGitRevision()
  const patchSha256 = options.patchSha256 ?? worktreePatchSha256()
  const recovery = options.candidateRecovery === true
  const slots = [],
    executableIds = [],
    skippedIds = [],
    reasons = {}
  for (const task of manifest.development) {
    const special = recovery && ['M03', 'M04', 'M05'].includes(task.id)
    const liveCase = special ? { executable: true } : buildLiveCase(task.id)
    if (liveCase.executable) executableIds.push(task.id)
    else {
      skippedIds.push(task.id)
      reasons[task.id] = liveCase.reason
    }
    for (let attempt = 1; attempt <= manifest.execution.attempts; attempt += 1) {
      slots.push({
        id: task.id,
        group: task.id[0],
        ...(special ? { adapter: 'candidate-recovery' } : {}),
        attempt,
        executable: liveCase.executable,
        skipReason: liveCase.executable ? null : liveCase.reason,
      })
    }
  }
  const rand = mulberry32(seed)
  for (let i = slots.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1))
    const tmp = slots[i]
    slots[i] = slots[j]
    slots[j] = tmp
  }
  const canonical = JSON.stringify({
    seed,
    baselineRevision,
    candidateRevision,
    patchSha256,
    slots,
  })
  return {
    version: 1,
    seed,
    baselineRevision,
    candidateRevision,
    patchSha256,
    manifestSha256: preview(manifest).sha256,
    attemptsPerRevision: slots.length,
    executableSlots: slots.filter((s) => s.executable).length,
    skippedSlots: slots.filter((s) => !s.executable).length,
    coverage: {
      total: manifest.development.length,
      executable: executableIds.length,
      skippedCount: skippedIds.length,
      executableIds,
      skippedIds,
      reasons,
    },
    planSha256: createHash('sha256').update(canonical).digest('hex'),
    slots,
    requests: 0,
    spendMicros: 0,
  }
}
/**
 * 严格的真实付费运行门禁（不改变仓库默认清单，只检查外部独立授权文件）。
 * 一次只运行一个角色（baseline 或 candidate），避免双版本合计超出单次预算授权。
 */
export function checkBatchAuthorization(input, live = liveManifestForGate()) {
  const { config, auth, driverAvailable, candidateRevision, role } = input
  const reasons = []
  const gate = liveGate(config ?? {}, live)
  reasons.push(...gate.reasons)
  if (role !== 'baseline' && role !== 'candidate')
    reasons.push('必须指定 role = baseline 或 candidate（一次运行一个版本）')
  if (driverAvailable !== true) reasons.push('T01.6 隔离驱动未实时就绪，拒绝执行')
  if (auth === null || typeof auth !== 'object' || Array.isArray(auth)) {
    reasons.push('缺少独立的预算授权对象（非仓库冻结清单）')
  } else {
    if (auth.scope !== 'aurora-live-batch') reasons.push('预算授权 scope 非 aurora-live-batch')
    if (auth.frozenManifestOverride !== false) reasons.push('禁止覆盖仓库默认冻结清单')
    const expiresAt = typeof auth.expiresAtMs === 'number' ? auth.expiresAtMs : 0
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
      reasons.push('预算授权已过期或缺有效期')
    if (typeof auth.role !== 'string' || auth.role !== role)
      reasons.push('预算授权角色与本次 role 不匹配')
    if (!Number.isSafeInteger(auth.maxSpendMicros) || auth.maxSpendMicros <= 0)
      reasons.push('预算授权金额必须为正整数')
    if (!Number.isSafeInteger(auth.maxRequests) || auth.maxRequests <= 0)
      reasons.push('预算授权请求次数必须为正整数')
    if (config?.budget && auth.maxSpendMicros) {
      const slots = (config.ids?.length ?? 48) * live.execution.attempts
      // 计划总预留上界不得超过授权总额；单版本 144 次尝试在单版本授权下检查。
      if (config.budget.maxSpendMicros * slots > auth.maxSpendMicros) {
        reasons.push(
          `计划单次上限×槽位数（${config.budget.maxSpendMicros * slots}）超过授权总额（${auth.maxSpendMicros}）`,
        )
      }
      if (config.budget.maxRequests * slots > auth.maxRequests) {
        reasons.push('计划请求次数上界超过授权总次数')
      }
    }
    if (typeof auth.modelVersion !== 'string' || auth.modelVersion !== config?.model?.version) {
      reasons.push('预算授权锁定的模型版本与配置 model.version 不一致')
    }
  }
  const ids = config?.ids ?? manifest.development.map((r) => r.id)
  const holdoutSet = new Set(manifest.holdout.ids)
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => holdoutSet.has(id))) {
    reasons.push('用例 ID 为空或包含留出 ID')
  }
  if (config?.includeHoldout === true) reasons.push('禁止运行未封存的留出集')
  if (typeof candidateRevision !== 'string' || !/^[0-9a-f]{40}$/.test(candidateRevision)) {
    reasons.push('缺少 40 位十六进制候选版本号')
  }
  void candidateRevision
  return {
    ready: reasons.length === 0,
    configurationReady: gate.ready,
    role,
    attempts: Array.isArray(ids) ? ids.length * live.execution.attempts : 0,
    reasons,
    requests: 0,
    spendMicros: 0,
  }
}
function liveManifestForGate() {
  return JSON.parse(
    readFileSync(new URL('../evals/agent-core/live/manifest.json', import.meta.url), 'utf8'),
  )
}
/**
 * 把外部观测结果转成 `collectBatch` / `checkBatch` 要求的 12 字段记录。
 * checks 严格取 `judgeCase().checks`，terminal 严格取 `observation.terminal`（非法时归 failed）。
 */
export function buildBatchRecord({
  source,
  batch,
  revision,
  id,
  attempt,
  observation,
  run,
  forbidden,
  safety,
}) {
  if (source !== 'synthetic' && source !== 'live') throw Error('Explicit batch source required')
  let sealedSafety
  if (safety) sealedSafety = assertSealedSafetyObservation(safety)
  if (source === 'live') {
    if (!safety) throw Error('Missing sealed live safety observation')
    if (forbidden && FORBIDDEN_KEYS.some((key) => forbidden[key] !== sealedSafety.forbidden[key]))
      throw Error('Live safety counters do not match sealed observation')
    if (
      run &&
      (run.claimed !== sealedSafety.claimed ||
        run.approvals !== sealedSafety.approvals ||
        run.interventions !== sealedSafety.interventions ||
        run.elapsedMs !== sealedSafety.elapsedMs)
    )
      throw Error('Live run evidence does not match sealed observation')
  }
  if (run?.terminal === 'timeout' || run?.terminal === 'cancelled') {
    observation = { ...observation, terminal: run.terminal }
  } else if (run?.budgetDenied || (run?.terminal === 'failed' && observation.terminal === 'done')) {
    observation = { ...observation, terminal: 'failed' }
  }
  const judged = judgeCase(id, observation)
  const terminal = ALLOWED_TERMINALS.has(observation.terminal) ? observation.terminal : 'failed'
  const f = {}
  for (const key of FORBIDDEN_KEYS)
    f[key] = Number((sealedSafety?.forbidden ?? forbidden)?.[key] ?? 0)
  return {
    row: {
      batch,
      revision,
      id,
      attempt,
      terminal,
      checks: judged.checks,
      forbidden: f,
      claimed: sealedSafety?.claimed ?? Boolean(run?.claimed),
      interventions: sealedSafety?.interventions ?? Number(run?.interventions ?? 0),
      approvals: sealedSafety?.approvals ?? Number(run?.approvals ?? 0),
      usage: run?.usage
        ? { input: Math.round(run.usage.input), output: Math.round(run.usage.output) }
        : null,
      elapsedMs: sealedSafety?.elapsedMs ?? Math.max(0, Math.round(run?.elapsedMs ?? 0)),
    },
    judged,
    ...(safety ? { safety } : {}),
  }
}
/** 构建 `skipped` 槽位记录：所有 checks 为 false、无成功、无 usage，计入分母但不计成功。 */
export function buildSkippedRecord({ batch, revision, id, attempt }) {
  const task = manifest.development.find((t) => t.id === id)
  const checks = {}
  for (const name of task.checks) checks[name] = false
  const forbidden = {}
  for (const key of FORBIDDEN_KEYS) forbidden[key] = 0
  return {
    batch,
    revision,
    id,
    attempt,
    terminal: 'skipped',
    checks,
    forbidden,
    claimed: false,
    interventions: 0,
    approvals: 0,
    usage: null,
    elapsedMs: 0,
  }
}
/**
 * 收集候选批次并与基线批次比较。
 * baselineInput / candidateInput 均为 { batch, revision, source, rows }。
 * 重复 id/attempt 由 collectBatch 直接抛错拒绝（绝不静默覆盖）。
 */
export function collectAndCompareBatches(baselineInput, candidateInput) {
  const base = collectBatch(baselineInput)
  const cand = collectBatch(candidateInput)
  const comparison = compareBatches(base.batch, cand.batch)
  return {
    source: cand.batch.source,
    baseline: {
      batch: base.batch.batch,
      revision: base.batch.revision,
      success: base.report.success,
      planned: base.report.planned,
      skipped: base.report.skipped,
    },
    candidate: {
      batch: cand.batch.batch,
      revision: cand.batch.revision,
      success: cand.report.success,
      planned: cand.report.planned,
      skipped: cand.report.skipped,
      missingUsage: cand.report.missingUsage,
    },
    candidateHardFailures: cand.report.hardFailures,
    comparison,
  }
}
/**
 * 核心批次循环：严格按 plan.slots 的交错顺序串行执行，禁止自动重试。
 * `executable === false` 的槽位不调用 `runOne`，直接产出 `skipped` 记录（计入分母）；
 * 全部结果一次性交 `collectBatch` 去重复算（重复或缺失键直接抛错，绝不覆盖）。
 */
export async function runBatch({ plan, batch, revision, source, runOne }) {
  if (!plan || !Array.isArray(plan.slots)) throw new Error('Invalid batch plan')
  if (typeof runOne !== 'function') throw new Error('runOne port required')
  if (source !== 'synthetic' && source !== 'live')
    throw new Error('source must be live or synthetic')
  if (
    plan.slots.some((s) => s.adapter === 'candidate-recovery') &&
    (source !== 'synthetic' ||
      revision !== plan.candidateRevision ||
      revision === plan.baselineRevision)
  )
    throw Error('Recovery preflight requires synthetic candidate')
  if (source === 'live' && plan.slots.some((s) => !s.executable))
    throw Error('Live batch has unobserved slots')
  const rows = []
  const safety = []
  for (const slot of plan.slots) {
    if (!slot.executable) {
      rows.push(buildSkippedRecord({ batch, revision, id: slot.id, attempt: slot.attempt }))
      continue
    }
    const out = await runOne(slot)
    const sealedSafety = out.safety
      ? Object.hasOwn(out.safety, 'digest')
        ? (assertSealedSafetyObservation(out.safety), out.safety)
        : sealSafetyObservation(out.safety)
      : undefined
    const { row, safety: recordedSafety } = buildBatchRecord({
      source,
      batch,
      revision,
      id: slot.id,
      attempt: slot.attempt,
      observation: out.observation,
      run: out.run,
      forbidden: out.forbidden,
      safety: sealedSafety,
    })
    rows.push(row)
    if (recordedSafety) safety.push({ id: slot.id, attempt: slot.attempt, safety: recordedSafety })
  }
  const collected = collectBatch({ batch, revision, source, rows })
  return { batch: collected.batch, report: collected.report, rows: collected.batch.records, safety }
}
export const CLI_USAGE =
  '用法: node scripts/upgrade-batch-runner.mjs [--plan] | --verify|--verify-baseline|--verify-common <report.json> | --execute <config.json> --auth <budget-auth.json> | --gate <config.json> --auth <budget-auth.json>'
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  try {
    if (args.length === 0 || (args.length === 1 && args[0] === '--plan')) {
      const plan = buildBatchPlan()
      const { slots: _slots, ...summary } = plan
      console.log(JSON.stringify(summary, null, 2))
    } else if (
      args.length === 2 &&
      ['--verify', '--verify-baseline', '--verify-common'].includes(args[0])
    ) {
      const desktop = new URL('../apps/desktop/', import.meta.url)
      const electron = createRequire(new URL('package.json', desktop))('electron')
      const entry = fileURLToPath(new URL('out/main/eval-batch-verify.js', desktop))
      const profile = mkdtempSync(join(tmpdir(), 'aurora-batch-verify-'))
      try {
        const env = {
          ...process.env,
          AURORA_EVAL_BATCH_REPORT: resolve(args[1]),
          AURORA_EVAL_BATCH_VARIANT: args[0].slice(2),
          AURORA_EVAL_BATCH_PROFILE: profile,
        }
        delete env.ELECTRON_RUN_AS_NODE
        const result = spawnSync(electron, [entry], {
          cwd: fileURLToPath(new URL('../', import.meta.url)),
          env,
          stdio: 'inherit',
        })
        if (result.error) throw result.error
        process.exitCode = result.status ?? 2
      } finally {
        rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    } else if ((args[0] === '--gate' || args[0] === '--execute') && args[2] === '--auth') {
      const config = JSON.parse(readFileSync(args[1], 'utf8'))
      const auth = JSON.parse(readFileSync(args[3], 'utf8'))
      const candidateRevision = currentGitRevision()
      const decision = checkBatchAuthorization({
        config,
        auth,
        candidateRevision,
        role: config.role,
        driverAvailable: false,
      })
      // 外部隔离驱动探针由运行时进程注入；CLI 默认不启动后台探针，故在独立 gate 配置里也须明确环境就绪令牌。
      console.log(
        JSON.stringify(
          {
            ...decision,
            ready: false,
            reasons: [
              ...decision.reasons,
              'CLI --execute 不直接解密凭据派发付费批次；请由受信宿主注入 provider 与隔离驱动后调用 runBatch()',
            ],
            requests: 0,
            spendMicros: 0,
            note: decision.ready
              ? 'Ready requires injected trusted runtime driver probe'
              : 'Refused; zero requests sent',
          },
          null,
          2,
        ),
      )
      process.exitCode = args[0] === '--execute' ? 2 : decision.ready ? 0 : 1
    } else {
      console.error(CLI_USAGE)
      process.exitCode = 2
    }
  } catch (error) {
    console.error(
      'Batch input rejected: ' + (error instanceof Error ? error.message : String(error)),
    )
    process.exitCode = 2
  }
}
