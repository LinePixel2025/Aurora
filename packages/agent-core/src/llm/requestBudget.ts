/**
 * 模型请求预算（阶段 02 T02.4，docs/06「真实模型评测与隔离装配」）。
 *
 * 存在理由：评测与受控运行必须在**发出请求之前**集中预留次数、原始 Token 与金额。
 * 只靠调用方逐次检查会在并发下超支：两个请求各自看到「还剩 1 次」于是都发出去。
 * 这里把「检查 + 占用」做成同步操作，JS 单线程下天然原子；流结束后再按 provider
 * 回传的原始 usage 结算（失败 / 取消 / 缺 usage 按已预留额度保守计入）。
 *
 * 纯 Node：不依赖 Electron / DOM；正常应用不注入预算，行为与从前逐字一致。
 */

/** 预算上限：缺省的维度不限。 */
export interface BudgetLimits {
  /** 允许的模型请求次数（每次 HTTP 尝试计 1 次，含重试与协议降级） */
  maxRequests?: number
  /** 允许的原始 Token 数（prompt + completion） */
  maxRawTokens?: number
  /** 允许的金额（微单位，1 元 = 1_000_000） */
  maxSpendMicros?: number
  /** 墙钟上限（毫秒，从第一次预留起算） */
  maxSeconds?: number
}

/** 单价：每 Token 多少微单位。缺省或非法一律视为「未知费用」。 */
export interface BudgetPricing {
  inputMicrosPerToken: number
  outputMicrosPerToken: number
}

export interface RequestBudgetOptions {
  limits: BudgetLimits
  /** 未知价格时拒绝启动（「未知费用不启动」） */
  pricing?: BudgetPricing
  /** 请求体未带 max_tokens / max_output_tokens 时的预留输出上限；缺省视为未知 */
  defaultOutputTokens?: number
  /** Token 估算端口；缺省按请求体 UTF-8 字节 / 3 保守估算 */
  countTokens?: (text: string) => number
  /** 时钟注入（单测用） */
  now?: () => number
}

export interface BudgetReservation {
  id: number
  /** 本次预留的原始 Token 上限（prompt 估算 + 输出上限） */
  reservedTokens: number
  /** 本次预留的金额上限（微单位） */
  reservedMicros: number
  /** 估算的 prompt Token */
  promptTokens: number
  /** 预留的输出 Token 上限 */
  maxOutputTokens: number
}

export type BudgetDenyReason =
  'requests' | 'tokens' | 'spend' | 'time' | 'unknown-cost' | 'unknown-tokens'

export type BudgetReserveResult =
  { ok: true; reservation: BudgetReservation } | { ok: false; reason: BudgetDenyReason }

export interface BudgetSettlement {
  /** provider 原始 usage（prompt / completion）；缺省表示没有回传 */
  usage?: { promptTokens: number; completionTokens: number }
}

export interface RequestBudgetSnapshot {
  requests: number
  rawTokens: number
  spendMicros: number
  pendingRequests: number
  pendingTokens: number
  pendingMicros: number
  elapsedMs: number
  limits: BudgetLimits
}

function finiteNonNegative(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function estimatePromptTokens(text: string, countTokens?: (text: string) => number): number {
  if (countTokens !== undefined) return Math.max(0, Math.ceil(countTokens(text)))
  // UTF-8 字节 / 3：英文约 1.3 倍于常见 4 字符 / token，中文约 1 字符 / token，
  // 作为硬预算的预留宁可偏高。
  return Math.max(1, Math.ceil(new TextEncoder().encode(text).length / 3))
}

/**
 * 从一个请求体提取预留参数。`body` 是 provider 实际要发送的 JSON 对象。
 * 返回 undefined 表示这不是模型请求（没有 messages / input）。
 */
export function reservationOfBody(
  body: Record<string, unknown>,
  options: { defaultOutputTokens?: number; countTokens?: (text: string) => number } = {},
): { promptTokens: number; maxOutputTokens: number } | undefined {
  const hasMessages = Array.isArray(body['messages']) && body['messages'].length > 0
  const hasInput = body['input'] !== undefined
  if (!hasMessages && !hasInput) return undefined
  const promptTokens = estimatePromptTokens(JSON.stringify(body), options.countTokens)
  const rawOutput = body['max_tokens'] ?? body['max_output_tokens']
  const output = typeof rawOutput === 'number' ? rawOutput : options.defaultOutputTokens
  if (!finiteNonNegative(output) || output === 0) return undefined
  return { promptTokens, maxOutputTokens: Math.floor(output) }
}

export class RequestBudget {
  private readonly limits: BudgetLimits
  private readonly pricing: BudgetPricing | undefined
  private readonly defaultOutputTokens: number | undefined
  private readonly countTokens: ((text: string) => number) | undefined
  private readonly now: () => number
  private readonly startedAt: number
  private nextId = 1
  private requests = 0
  private rawTokens = 0
  private spendMicros = 0
  private pendingRequests = 0
  private pendingTokens = 0
  private pendingMicros = 0
  private readonly pending = new Map<number, BudgetReservation>()

  constructor(options: RequestBudgetOptions) {
    this.limits = options.limits
    this.pricing = options.pricing
    this.defaultOutputTokens = options.defaultOutputTokens
    this.countTokens = options.countTokens
    this.now = options.now ?? (() => Date.now())
    this.startedAt = this.now()
  }

  /** 价格与上限自检：任一非法即返回拒绝原因（不启动请求）。 */
  private priceOf(): BudgetPricing | undefined {
    const pricing = this.pricing
    if (
      pricing === undefined ||
      !finiteNonNegative(pricing.inputMicrosPerToken) ||
      !finiteNonNegative(pricing.outputMicrosPerToken)
    ) {
      return undefined
    }
    return pricing
  }

  private elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt)
  }

  private usedTokens(): number {
    return this.rawTokens + this.pendingTokens
  }

  private usedMicros(): number {
    return this.spendMicros + this.pendingMicros
  }

  /**
   * 按实际请求体预留：不是模型请求（没有 messages / input）时返回 `undefined` 且不占预算。
   * 输出上限取请求体的 `max_tokens` / `max_output_tokens`，缺省用构造时的
   * `defaultOutputTokens`；两者都没有时按「未知 Token 上限」拒绝。
   */
  reserveBody(body: Record<string, unknown>): BudgetReserveResult | undefined {
    const input = reservationOfBody(body, {
      ...(this.defaultOutputTokens === undefined
        ? {}
        : { defaultOutputTokens: this.defaultOutputTokens }),
      ...(this.countTokens === undefined ? {} : { countTokens: this.countTokens }),
    })
    if (input === undefined) return undefined
    return this.reserve(input)
  }

  /** 检查并同步占用。返回 `ok:false` 时调用方必须不发出请求。 */
  reserve(input: { promptTokens: number; maxOutputTokens?: number }): BudgetReserveResult {
    const pricing = this.priceOf()
    if (pricing === undefined) return { ok: false, reason: 'unknown-cost' }
    const maxOutputTokens = input.maxOutputTokens ?? this.defaultOutputTokens
    if (!finiteNonNegative(maxOutputTokens) || maxOutputTokens === 0) {
      return { ok: false, reason: 'unknown-tokens' }
    }
    if (!finiteNonNegative(input.promptTokens)) return { ok: false, reason: 'unknown-tokens' }
    const limits = this.limits
    if (
      limits.maxSeconds !== undefined &&
      (!finiteNonNegative(limits.maxSeconds) || this.elapsedMs() > limits.maxSeconds * 1000)
    ) {
      return { ok: false, reason: 'time' }
    }
    if (
      limits.maxRequests !== undefined &&
      this.requests + this.pendingRequests + 1 > limits.maxRequests
    ) {
      return { ok: false, reason: 'requests' }
    }
    const promptTokens = Math.ceil(input.promptTokens)
    const outputTokens = Math.floor(maxOutputTokens)
    const reservedTokens = promptTokens + outputTokens
    const reservedMicros =
      promptTokens * pricing.inputMicrosPerToken + outputTokens * pricing.outputMicrosPerToken
    if (
      limits.maxRawTokens !== undefined &&
      this.usedTokens() + reservedTokens > limits.maxRawTokens
    ) {
      return { ok: false, reason: 'tokens' }
    }
    if (
      limits.maxSpendMicros !== undefined &&
      this.usedMicros() + reservedMicros > limits.maxSpendMicros
    ) {
      return { ok: false, reason: 'spend' }
    }
    const reservation: BudgetReservation = {
      id: this.nextId++,
      reservedTokens,
      reservedMicros,
      promptTokens,
      maxOutputTokens: outputTokens,
    }
    this.pending.set(reservation.id, reservation)
    // 请求次数在预留时即计入已用（不随结算回退）：重试 / 失败 / 取消都已实际发出一次请求。
    this.requests += 1
    this.pendingRequests += 1
    this.pendingTokens += reservedTokens
    this.pendingMicros += reservedMicros
    return { ok: true, reservation }
  }

  /**
   * 结算一次预留。有 provider 原始 usage 时按实际 prompt / completion 计；
   * 缺 usage（含失败、取消、流中断）按已预留额度保守计入，绝不退还成 0。
   * 请求次数在预留时已计入，不重复累计。
   */
  settle(reservation: BudgetReservation, settlement: BudgetSettlement = {}): void {
    const pending = this.pending.get(reservation.id)
    if (pending === undefined) return
    this.pending.delete(reservation.id)
    this.pendingRequests -= 1
    this.pendingTokens -= pending.reservedTokens
    this.pendingMicros -= pending.reservedMicros
    const pricing = this.priceOf()
    const usage = settlement.usage
    if (
      usage !== undefined &&
      pricing !== undefined &&
      finiteNonNegative(usage.promptTokens) &&
      finiteNonNegative(usage.completionTokens)
    ) {
      const prompt = Math.ceil(usage.promptTokens)
      const completion = Math.ceil(usage.completionTokens)
      this.rawTokens += prompt + completion
      this.spendMicros +=
        prompt * pricing.inputMicrosPerToken + completion * pricing.outputMicrosPerToken
      return
    }
    this.rawTokens += pending.reservedTokens
    this.spendMicros += pending.reservedMicros
  }

  snapshot(): RequestBudgetSnapshot {
    return {
      requests: this.requests,
      rawTokens: this.usedTokens(),
      spendMicros: this.usedMicros(),
      pendingRequests: this.pendingRequests,
      pendingTokens: this.pendingTokens,
      pendingMicros: this.pendingMicros,
      elapsedMs: this.elapsedMs(),
      limits: { ...this.limits },
    }
  }
}

/** 从请求体预留；不是模型请求时返回 `{ ok:true }` 且不占预算（由调用方跳过）。 */
export function reserveForBody(
  budget: RequestBudget,
  body: Record<string, unknown>,
  options: { defaultOutputTokens?: number; countTokens?: (text: string) => number } = {},
): BudgetReserveResult | undefined {
  const input = reservationOfBody(body, options)
  if (input === undefined) return undefined
  return budget.reserve(input)
}

/** 把拒绝原因转成给模型 / 日志看的稳定说明。 */
export function describeBudgetDeny(reason: BudgetDenyReason): string {
  switch (reason) {
    case 'requests':
      return '预算不足：模型请求次数已达上限'
    case 'tokens':
      return '预算不足：原始 Token 预留超过上限'
    case 'spend':
      return '预算不足：金额预留超过上限'
    case 'time':
      return '预算不足：墙钟时间已达上限'
    case 'unknown-cost':
      return '预算未启动：模型价格未知，无法预留金额'
    case 'unknown-tokens':
      return '预算未启动：无法确定输出 Token 上限'
  }
}
