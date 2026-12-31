/**
 * 结构化 trace 落盘（docs/06 §30）：只在 `advanced.trace.enabled` 为真时写
 * `<userData>/traces/trace-YYYY-MM-DD.jsonl`，按天轮转并保留 7 份。
 * 写盘串行异步、失败只告警，绝不阻塞或打断 Agent 请求。
 */
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { AgentTraceRecord } from '@aurora/agent-core'
import type { Logger } from '@aurora/shared'
import { formatDay } from './logger.js'

export const TRACE_RETENTION_FILES = 7
export const TRACE_FILE_PATTERN = /^trace-\d{4}-\d{2}-\d{2}\.jsonl$/
const MAX_TRACE_TEXT_CHARS = 300

const TRACE_ERROR_CODES = new Set([
  'E_AUTH',
  'E_TIMEOUT',
  'E_NETWORK',
  'E_RATE_LIMIT',
  'E_BAD_REQUEST',
  'E_SERVER',
  'E_NO_MODEL',
  'E_CONTEXT_OVERFLOW',
  'E_BUDGET',
  'E_STREAM_INTERRUPTED',
  'E_ABORTED',
  'E_UNKNOWN',
])

export function traceIdentifier(value: unknown, maxChars = 120): string {
  if (typeof value !== 'string' || value.length > maxChars) return 'unknown'
  const cleaned = sanitizeTraceText(value, maxChars)
  return /^[\p{L}\p{N}_][\p{L}\p{N}._:@-]*$/u.test(cleaned) ? cleaned : 'unknown'
}

export function traceModel(value: unknown): string {
  if (typeof value !== 'string' || value.length > 160 || /^[a-z]:[/\\]/i.test(value))
    return 'unknown'
  const parts = value.split('/')
  return parts.every((part) => part !== 'unknown' && traceIdentifier(part, 160) === part)
    ? value
    : 'unknown'
}

export function traceErrorCode(code: unknown): string {
  return typeof code === 'string' && TRACE_ERROR_CODES.has(code) ? code : 'E_UNKNOWN'
}

function traceCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function traceDiagnostics(
  record: AgentTraceRecord['diagnostics'],
): AgentTraceRecord['diagnostics'] {
  if (!record || typeof record !== 'object') return undefined
  const objectiveVersion = traceCount(record.objectiveVersion)
  const repairs = traceCount(record.repairs)
  const unresolvedEffects = traceCount(record.unresolvedEffects)
  const modelWindow = traceCount(record.modelWindow)
  const outputLimit = traceCount(record.outputLimit)
  const parentJobId = traceIdentifier(record.parentJobId)
  return {
    ...(objectiveVersion === undefined ? {} : { objectiveVersion }),
    ...(repairs === undefined ? {} : { repairs }),
    ...(unresolvedEffects === undefined ? {} : { unresolvedEffects }),
    ...(modelWindow === undefined ? {} : { modelWindow }),
    ...(outputLimit === undefined ? {} : { outputLimit }),
    ...(record.modelProfileVersion === 'output-1024-v1'
      ? { modelProfileVersion: record.modelProfileVersion }
      : {}),
    ...(record.modelFallback === true ? { modelFallback: true } : {}),
    ...(parentJobId === 'unknown' ? {} : { parentJobId }),
  }
}

export interface TraceWriterOptions {
  dir: string
  enabled: () => boolean
  logger?: Logger
  now?: () => Date
}

/** 脱敏 + 截断：trace 本身只含元数据，这里防御错误消息等字符串偶然带入凭据。 */
export function sanitizeTraceText(value: string, maxChars = MAX_TRACE_TEXT_CHARS): string {
  const redacted = value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '***')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*([:=])\s*[^\s,;]+/gi, '$1$2***')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, maxChars)}…`
}

function sanitizeRecord(record: AgentTraceRecord): AgentTraceRecord {
  const diagnostics = traceDiagnostics(record.diagnostics)
  return {
    version: 2,
    requestId: traceIdentifier(record.requestId),
    sessionId: traceIdentifier(record.sessionId),
    origin: traceIdentifier(record.origin, 80),
    model: traceModel(record.model),
    providerId: traceIdentifier(record.providerId),
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    durationMs: Math.max(0, record.durationMs),
    status: record.status,
    ...(record.pendingReason === undefined
      ? {}
      : { pendingReason: traceIdentifier(record.pendingReason, 80) }),
    ...(record.error === undefined
      ? {}
      : {
          error: { code: traceErrorCode(record.error.code), message: 'Request failed' },
        }),
    ...(record.truncated === true ? { truncated: true } : {}),
    rounds: record.rounds.map((round) => ({
      round: round.round,
      ...(round.promptTokens === undefined ? {} : { promptTokens: round.promptTokens }),
      ...(round.completionTokens === undefined ? {} : { completionTokens: round.completionTokens }),
      ...(round.cachedTokens === undefined ? {} : { cachedTokens: round.cachedTokens }),
      ...(round.finishReason === undefined ? {} : { finishReason: round.finishReason }),
      ...(round.durationMs === undefined ? {} : { durationMs: round.durationMs }),
      toolCalls: round.toolCalls.map((call) => ({
        name: traceIdentifier(call.name),
        isError: call.isError,
        ...(call.sensitivity === undefined
          ? {}
          : { sensitivity: traceIdentifier(call.sensitivity, 40) }),
        ...(call.startedAt === undefined ? {} : { startedAt: call.startedAt }),
        ...(call.endedAt === undefined ? {} : { endedAt: call.endedAt }),
        ...(call.durationMs === undefined ? {} : { durationMs: call.durationMs }),
      })),
    })),
    compactions: record.compactions.map((item) => ({
      scope: item.scope,
      ...(item.round === undefined ? {} : { round: item.round }),
      ...(item.beforeTokens === undefined ? {} : { beforeTokens: item.beforeTokens }),
      ...(item.afterTokens === undefined ? {} : { afterTokens: item.afterTokens }),
      ...(item.droppedMessages === undefined ? {} : { droppedMessages: item.droppedMessages }),
      ...(item.summaryChars === undefined ? {} : { summaryChars: item.summaryChars }),
      ...(item.persisted === undefined ? {} : { persisted: item.persisted }),
      ...(item.summarizerFailed === undefined ? {} : { summarizerFailed: item.summarizerFailed }),
    })),
    retries: record.retries.map((item) => ({
      round: item.round,
      kind: item.kind,
      reason: item.kind === 'overflow' ? 'context-overflow' : 'stream-interrupted',
    })),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(record.context === undefined
      ? {}
      : {
          context: record.context.map((item) => ({
            round: item.round,
            fits: item.fits,
            toolTokens: item.toolTokens,
            outputTokens: item.outputTokens,
            fixedTokens: item.fixedTokens,
            historyTokens: item.historyTokens,
            droppedHistoryTokens: item.droppedHistoryTokens,
            memoryTokens: item.memoryTokens,
            droppedMemoryTokens: item.droppedMemoryTokens,
            candidates: item.candidates,
            selected: item.selected,
          })),
        }),
  }
}

export class TraceWriter {
  private readonly logger: Logger | undefined
  private readonly now: () => Date
  private queue: Promise<void> = Promise.resolve()
  private readonly prunedDays = new Set<string>()

  constructor(private readonly options: TraceWriterOptions) {
    this.logger = options.logger
    this.now = options.now ?? (() => new Date())
  }

  /** 只入队不等待；开关关闭时直接返回且不触碰文件系统。 */
  write(record: AgentTraceRecord): void {
    if (!this.options.enabled()) return
    const now = this.now()
    const day = formatDay(now)
    const line = JSON.stringify(sanitizeRecord(record))
    this.queue = this.queue
      .catch(() => undefined)
      .then(async () => {
        if (!this.options.enabled()) return
        try {
          await fs.mkdir(this.options.dir, { recursive: true })
          await fs.appendFile(join(this.options.dir, `trace-${day}.jsonl`), `${line}\n`, 'utf8')
          if (!this.prunedDays.has(day)) {
            this.prunedDays.add(day)
            await this.pruneOld()
          }
        } catch (error) {
          this.logger?.warn('结构化 trace 写入失败', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })
  }

  /** 等待已入队记录写完（退出前调用）；不会抛出。 */
  async close(): Promise<void> {
    await this.queue.catch(() => undefined)
  }

  private async pruneOld(): Promise<void> {
    try {
      const files = (await fs.readdir(this.options.dir))
        .filter((name) => TRACE_FILE_PATTERN.test(name))
        .sort()
      while (files.length > TRACE_RETENTION_FILES) {
        const oldest = files.shift()
        if (oldest !== undefined) {
          await fs.rm(join(this.options.dir, oldest), { force: true })
        }
      }
    } catch {
      /* 清理失败不影响写入 */
    }
  }
}
