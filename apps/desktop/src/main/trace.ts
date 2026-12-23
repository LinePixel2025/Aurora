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
const TRACE_FILE_PATTERN = /^trace-\d{4}-\d{2}-\d{2}\.jsonl$/
const MAX_TRACE_TEXT_CHARS = 300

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
  return {
    version: 1,
    requestId: sanitizeTraceText(record.requestId, 120),
    sessionId: sanitizeTraceText(record.sessionId, 120),
    origin: sanitizeTraceText(record.origin, 80),
    model: sanitizeTraceText(record.model, 160),
    providerId: sanitizeTraceText(record.providerId, 120),
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    durationMs: Math.max(0, record.durationMs),
    status: record.status,
    ...(record.pendingReason === undefined
      ? {}
      : { pendingReason: sanitizeTraceText(record.pendingReason, 80) }),
    ...(record.error === undefined
      ? {}
      : {
          error: {
            ...(record.error.code === undefined
              ? {}
              : { code: sanitizeTraceText(record.error.code, 80) }),
            message: sanitizeTraceText(record.error.message),
          },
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
        name: sanitizeTraceText(call.name, 120),
        isError: call.isError,
        ...(call.sensitivity === undefined
          ? {}
          : { sensitivity: sanitizeTraceText(call.sensitivity, 40) }),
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
      reason: sanitizeTraceText(item.reason, 120),
    })),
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
