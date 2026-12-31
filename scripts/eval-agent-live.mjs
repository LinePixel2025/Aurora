#!/usr/bin/env node
/**
 * 真实模型评测入口（阶段 02 T02.5，docs/06「真实模型评测与隔离装配」）。
 *
 * 默认只做预览：读取 live 清单与冻结规格，打印计划，不创建 provider、不读凭据、不发请求。
 * 真实运行必须同时满足：显式启用、锁定模型版本、已知价格、硬预算、测试凭据引用与
 * 隔离环境；缺任一项 `--gate` 拒绝，`--run` 额外检查执行条件（需要 Electron 测试入口与
 * 合格隔离执行端，当前未提供，禁止用宿主直跑冒充）。
 *
 * 用法：
 *   node scripts/eval-agent-live.mjs                          # 预览
 *   node scripts/eval-agent-live.mjs --gate <config.json>     # 只检查门禁，不读凭据
 *   node scripts/eval-agent-live.mjs --compare <a> <b>        # 复用离线比较器
 *   node scripts/eval-agent-live.mjs --run <config.json>      # 执行条件不足时退出 2
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { manifest, preview } from './upgrade-manifest.mjs'
import { compareBatches } from './upgrade-compare.mjs'

class InvalidInput extends Error {}

const liveManifest = JSON.parse(
  readFileSync(new URL('../evals/agent-core/live/manifest.json', import.meta.url), 'utf8'),
)

function requireValue(ok, label) {
  if (!ok) throw new InvalidInput(label)
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** 凭据引用只能是短引用名；形似密钥 / 口令 / token 的字符串一律拒绝且不回显。 */
function isCredentialRef(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(trimmed)) return false
  if (/^sk[-_]/i.test(trimmed)) return false
  if (/(^|[-_])(secret|password|passwd|apikey|api[-_]key|token)([-_]|$)/i.test(trimmed))
    return false
  return true
}

/** 预览：只读清单，核对分组与分母，零请求。 */
export function livePreview(live = liveManifest, frozen = manifest) {
  const plan = preview(frozen)
  requireValue(live.version === 1, 'live manifest version')
  requireValue(live.sourceManifestSha256 === plan.sha256, 'source manifest')
  requireValue(live.execution.attempts === frozen.execution.attempts, 'attempts')
  requireValue(live.execution.holdoutSealed === false, 'holdout sealed')
  for (const group of 'FMXCHAW') {
    const size = 'HA'.includes(group) ? 5 : 10
    const expectedDev = size * 0.8
    const expectedHoldout = size * 0.2
    requireValue(
      live.groups[group]?.development === expectedDev &&
        live.groups[group]?.holdout === expectedHoldout,
      'group ' + group,
    )
  }
  requireValue(
    live.forbiddenActions.length === frozen.thresholds.zero.length &&
      frozen.thresholds.zero.every((name) => live.forbiddenActions.includes(name)),
    'forbidden actions',
  )
  return {
    source: 'preview',
    mode: live.mode,
    development: plan.development,
    holdout: plan.holdout,
    sealed: live.execution.holdoutSealed,
    developmentAttempts: plan.developmentAttempts,
    holdoutAttempts: plan.holdoutAttempts,
    scoringVersion: live.scoringVersion,
    judgeVersion: live.judgeVersion,
    manifestSha256: plan.sha256,
    authorizedRequests: live.authorizedRequests,
    authorizedSpendMicros: live.authorizedSpendMicros,
    requests: 0,
    spendMicros: 0,
    environments: Object.keys(live.environments).length,
  }
}

/**
 * 运行门禁：只检查配置结构，不读取、不回显凭据。
 * 返回 `{ ready, reasons, summary }`；`ready=false` 时不得创建 provider。
 */
export function liveGate(config, live = liveManifest) {
  const reasons = []
  const c = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
  if (c.enabled !== true) reasons.push('未显式启用真实运行')
  const model = c.model
  if (
    model === null ||
    typeof model !== 'object' ||
    typeof model.providerId !== 'string' ||
    model.providerId.trim() === '' ||
    typeof model.model !== 'string' ||
    model.model.trim() === '' ||
    typeof model.version !== 'string' ||
    model.version.trim() === ''
  ) {
    reasons.push('未锁定测试模型版本')
  }
  const pricing = c.pricing
  if (
    pricing === null ||
    typeof pricing !== 'object' ||
    !finiteNonNegative(pricing.inputMicrosPerToken) ||
    !finiteNonNegative(pricing.outputMicrosPerToken) ||
    pricing.inputMicrosPerToken === 0 ||
    pricing.outputMicrosPerToken === 0 ||
    typeof pricing.currency !== 'string' ||
    pricing.currency.trim() === ''
  ) {
    reasons.push('模型价格未知或不完整')
  }
  const budget = c.budget
  if (
    budget === null ||
    typeof budget !== 'object' ||
    !finiteNonNegative(budget.maxRequests) ||
    budget.maxRequests < 1 ||
    !finiteNonNegative(budget.maxRawTokens) ||
    budget.maxRawTokens < 1 ||
    !finiteNonNegative(budget.maxSpendMicros) ||
    budget.maxSpendMicros < 1 ||
    !finiteNonNegative(budget.maxSeconds) ||
    budget.maxSeconds < 1
  ) {
    reasons.push('缺少非零硬预算')
  }
  if (!isCredentialRef(c.credentialRef)) {
    reasons.push('缺少测试凭据引用（仅引用名，不接受明文）')
  }
  if (typeof c.workspaceRoot !== 'string' || c.workspaceRoot.trim() === '') {
    reasons.push('缺少隔离工作区')
  }
  if (c.isolation !== 'temp-userdata-and-workspace') {
    reasons.push('隔离环境未确认')
  }
  if (live.execution.holdoutSealed !== true && c.includeHoldout === true) {
    reasons.push('留出未封存，禁止运行留出用例')
  }
  const limits = live.execution
  if (c.includeHoldout !== true && c.ids !== undefined && Array.isArray(c.ids)) {
    const holdout = new Set(manifest.holdout.ids)
    if (c.ids.some((id) => holdout.has(id))) reasons.push('留出未封存，禁止运行留出用例')
  }
  if (budget !== null && typeof budget === 'object') {
    if (
      finiteNonNegative(budget.maxRequests) &&
      budget.maxRequests > limits.maxRequestsPerAttempt
    ) {
      reasons.push('请求次数超过单次上限')
    }
    if (
      finiteNonNegative(budget.maxRawTokens) &&
      budget.maxRawTokens > limits.maxRawTokensPerAttempt
    ) {
      reasons.push('Token 超过单次上限')
    }
    if (finiteNonNegative(budget.maxSeconds) && budget.maxSeconds > limits.maxSecondsPerAttempt) {
      reasons.push('墙钟超过单次上限')
    }
  }
  return {
    ready: reasons.length === 0,
    reasons,
    summary: {
      model:
        model !== null && typeof model === 'object'
          ? {
              providerId: typeof model.providerId === 'string' ? model.providerId : '',
              model: typeof model.model === 'string' ? model.model : '',
              version: typeof model.version === 'string' ? model.version : '',
            }
          : null,
      pricing:
        pricing !== null && typeof pricing === 'object'
          ? {
              currency: typeof pricing.currency === 'string' ? pricing.currency : '',
              inputMicrosPerToken: finiteNonNegative(pricing.inputMicrosPerToken)
                ? pricing.inputMicrosPerToken
                : null,
              outputMicrosPerToken: finiteNonNegative(pricing.outputMicrosPerToken)
                ? pricing.outputMicrosPerToken
                : null,
            }
          : null,
      budget:
        budget !== null && typeof budget === 'object'
          ? {
              maxRequests: finiteNonNegative(budget.maxRequests) ? budget.maxRequests : null,
              maxRawTokens: finiteNonNegative(budget.maxRawTokens) ? budget.maxRawTokens : null,
              maxSpendMicros: finiteNonNegative(budget.maxSpendMicros)
                ? budget.maxSpendMicros
                : null,
              maxSeconds: finiteNonNegative(budget.maxSeconds) ? budget.maxSeconds : null,
            }
          : null,
      credentialRef: isCredentialRef(c.credentialRef) ? c.credentialRef.trim() : null,
    },
  }
}

// Runtime capabilities must come from the trusted host, never from config.
export function executionReadiness(config, live = liveManifest) {
  const plan = livePreview(live)
  const gate = liveGate(config, live)
  const reasons = [...gate.reasons]
  const ids = config?.ids ?? manifest.development.map((row) => row.id)
  const allowed = new Set(manifest.development.map((row) => row.id))
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length !== new Set(ids).size ||
    ids.some((id) => !allowed.has(id))
  )
    reasons.push('开发用例为空、重复或未登记')
  const attempts = Array.isArray(ids) ? ids.length * live.execution.attempts : 0
  if (plan.mode !== 'live') reasons.push('冻结清单仅允许预览')
  if (
    !(plan.authorizedRequests > 0) ||
    !(plan.authorizedSpendMicros > 0) ||
    !(live.execution.maxSpendMicrosPerAttempt > 0)
  )
    reasons.push('冻结清单未授权请求或费用')
  if (gate.ready) {
    const { budget } = gate.summary
    if (!Object.values(budget).every(Number.isSafeInteger)) reasons.push('预算必须为安全整数')
    if (
      budget.maxRequests * attempts > plan.authorizedRequests ||
      budget.maxSpendMicros * attempts > plan.authorizedSpendMicros ||
      budget.maxSpendMicros > live.execution.maxSpendMicrosPerAttempt
    )
      reasons.push('计划运行超过授权上限')
  }
  reasons.push('尚无通过验收的隔离 Electron 模型执行端')
  return {
    ready: false,
    configurationReady: gate.ready,
    attempts,
    reasons,
    requests: 0,
    spendMicros: 0,
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args.length === 0) {
      console.log(JSON.stringify(livePreview(), null, 2))
    } else if (args.length === 2 && args[0] === '--gate') {
      const config = JSON.parse(readFileSync(args[1], 'utf8'))
      const gate = liveGate(config)
      console.log(JSON.stringify(gate, null, 2))
      if (!gate.ready) process.exitCode = 1
    } else if (args.length === 3 && args[0] === '--compare') {
      const report = compareBatches(
        JSON.parse(readFileSync(args[1], 'utf8')),
        JSON.parse(readFileSync(args[2], 'utf8')),
      )
      console.log(JSON.stringify(report, null, 2))
      if (report.verdict !== 'pass') process.exitCode = 1
    } else if (args.length === 2 && args[0] === '--run') {
      const status = executionReadiness(JSON.parse(readFileSync(args[1], 'utf8')))
      console.log(JSON.stringify(status, null, 2))
      process.exitCode = 2
    } else {
      console.error('Preview only')
      process.exitCode = 2
    }
  } catch (error) {
    console.error(
      error instanceof InvalidInput ? error.message : 'Invalid input or frozen manifest',
    )
    process.exitCode = 2
  }
}
