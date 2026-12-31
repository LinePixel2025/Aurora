import type {
  AgentLoopTraceEvent,
  AgentTraceCompaction,
  AgentTraceContext,
  AgentTraceDiagnostics,
  AgentTraceMeta,
  AgentTraceRecord,
  AgentTraceRetry,
  AgentTraceRound,
  AgentTraceStatus,
  AgentTraceToolCall,
} from './types.js'

const MAX_ERROR_MESSAGE_CHARS = 300

function clipMessage(message: string): string {
  const compact = message.replace(/\s+/g, ' ').trim()
  return compact.length <= MAX_ERROR_MESSAGE_CHARS
    ? compact
    : `${compact.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
}

/**
 * 请求级 trace 的纯内存采集器（agent-core 不碰文件系统）。
 * 所有输入都是元数据；终结时产出不可变快照，由 host 交给注入端口。
 */
export class AgentTraceCollector {
  private readonly startedMs: number
  private readonly rounds = new Map<number, AgentTraceRound>()
  private readonly compactions: AgentTraceCompaction[] = []
  private readonly retries: AgentTraceRetry[] = []
  private readonly context: AgentTraceContext[] = []

  constructor(
    private readonly meta: AgentTraceMeta,
    now: () => number = () => Date.now(),
  ) {
    this.now = now
    this.startedMs = now()
  }

  private readonly now: () => number

  private round(round: number): AgentTraceRound {
    let entry = this.rounds.get(round)
    if (entry === undefined) {
      entry = { round, toolCalls: [] }
      this.rounds.set(round, entry)
    }
    return entry
  }

  recordUsage(
    round: number,
    usage: { promptTokens: number; completionTokens: number; cachedTokens?: number },
  ): void {
    const entry = this.round(round)
    entry.promptTokens = usage.promptTokens
    entry.completionTokens = usage.completionTokens
    if (usage.cachedTokens !== undefined) entry.cachedTokens = usage.cachedTokens
  }

  recordTool(round: number, call: AgentTraceToolCall): void {
    const entry = this.round(round)
    const item: AgentTraceToolCall = {
      name: call.name,
      isError: call.isError,
      ...(call.sensitivity === undefined ? {} : { sensitivity: call.sensitivity }),
      ...(call.startedAt === undefined ? {} : { startedAt: call.startedAt }),
      ...(call.endedAt === undefined ? {} : { endedAt: call.endedAt }),
      ...(call.durationMs === undefined ? {} : { durationMs: call.durationMs }),
    }
    entry.toolCalls.push(item)
  }

  recordHistoryCompaction(info: {
    droppedMessages?: number
    summaryChars?: number
    persisted?: boolean
    summarizerFailed?: boolean
  }): void {
    this.compactions.push({
      scope: 'history',
      ...(info.droppedMessages === undefined ? {} : { droppedMessages: info.droppedMessages }),
      ...(info.summaryChars === undefined ? {} : { summaryChars: info.summaryChars }),
      ...(info.persisted === undefined ? {} : { persisted: info.persisted }),
      ...(info.summarizerFailed === undefined ? {} : { summarizerFailed: info.summarizerFailed }),
    })
  }

  recordLoopEvent(event: AgentLoopTraceEvent): void {
    if (event.type === 'context') {
      const { type: _type, ...context } = event
      this.context.push(context)
      return
    }
    if (event.type === 'compaction') {
      this.compactions.push({
        scope: event.scope,
        round: event.round,
        beforeTokens: event.beforeTokens,
        afterTokens: event.afterTokens,
      })
      return
    }
    if (event.type === 'retry') {
      this.retries.push({ round: event.round, kind: event.kind, reason: event.reason })
      return
    }
    const entry = this.round(event.round)
    entry.finishReason = event.finishReason
    entry.durationMs = event.durationMs
    if (event.usage !== undefined) this.recordUsage(event.round, event.usage)
  }

  finish(info: {
    status: AgentTraceStatus
    pendingReason?: string
    error?: { code?: string; message: string }
    truncated?: boolean
    diagnostics?: AgentTraceDiagnostics
  }): AgentTraceRecord {
    const endedAt = new Date(this.now()).toISOString()
    return {
      version: 1,
      ...this.meta,
      endedAt,
      durationMs: Math.max(0, this.now() - this.startedMs),
      status: info.status,
      ...(info.pendingReason === undefined ? {} : { pendingReason: info.pendingReason }),
      ...(info.error === undefined
        ? {}
        : {
            error: {
              ...(info.error.code === undefined ? {} : { code: info.error.code }),
              message: clipMessage(info.error.message),
            },
          }),
      ...(info.truncated === true ? { truncated: true } : {}),
      ...(info.diagnostics === undefined ? {} : { diagnostics: { ...info.diagnostics } }),
      rounds: [...this.rounds.values()]
        .sort((a, b) => a.round - b.round)
        .map((entry) => ({ ...entry, toolCalls: [...entry.toolCalls] })),
      compactions: [...this.compactions],
      retries: [...this.retries],
      ...(this.context.length ? { context: [...this.context] } : {}),
    }
  }
}
