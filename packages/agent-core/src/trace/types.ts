import type { FinishReason, TokenUsage } from '../llm/types.js'

/** 一次请求的最终状态；与 job 终态同口径。 */
export type AgentTraceStatus = 'done' | 'paused' | 'aborted' | 'error'

export interface AgentTraceToolCall {
  name: string
  sensitivity?: string
  isError: boolean
  startedAt?: string
  endedAt?: string
  durationMs?: number
}

export interface AgentTraceRound {
  round: number
  promptTokens?: number
  completionTokens?: number
  cachedTokens?: number
  finishReason?: FinishReason
  durationMs?: number
  toolCalls: AgentTraceToolCall[]
}

/**
 * 压缩记录：只留规模与结果，不落摘要正文。
 * `history` 是循环开始前的历史摘要压缩；`in-round` 是轮内工具结果裁剪；
 * `overflow` 是服务端报上下文溢出后的强制压缩。
 */
export interface AgentTraceCompaction {
  scope: 'history' | 'in-round' | 'overflow'
  round?: number
  beforeTokens?: number
  afterTokens?: number
  droppedMessages?: number
  summaryChars?: number
  persisted?: boolean
  summarizerFailed?: boolean
}

export interface AgentTraceRetry {
  round: number
  kind: 'stream' | 'overflow'
  reason: string
}

export interface AgentTraceContext {
  round: number
  fits: boolean
  toolTokens: number
  outputTokens: number
  fixedTokens: number
  historyTokens: number
  droppedHistoryTokens: number
  memoryTokens: number
  droppedMemoryTokens: number
  candidates: number
  selected: number
}

export interface AgentTraceDiagnostics {
  objectiveVersion?: number
  repairs?: number
  unresolvedEffects?: number
  modelWindow?: number
  outputLimit?: number
  modelProfileVersion?: 'output-1024-v1'
  modelFallback?: boolean
  parentJobId?: string
}

/**
 * 一条请求级 trace。刻意只含元数据：不含用户 / 模型正文、工具入参 / 结果原值或凭据。
 * 工具名与错误消息（截断脱敏后）用于定位工具选择与失败原因。
 */
export interface AgentTraceRecord {
  version: 1 | 2
  requestId: string
  sessionId: string
  origin: string
  model: string
  providerId: string
  startedAt: string
  endedAt: string
  durationMs: number
  status: AgentTraceStatus
  pendingReason?: string
  error?: { code?: string; message: string }
  truncated?: boolean
  rounds: AgentTraceRound[]
  compactions: AgentTraceCompaction[]
  retries: AgentTraceRetry[]
  context?: AgentTraceContext[]
  diagnostics?: AgentTraceDiagnostics
}

export interface AgentTraceMeta {
  requestId: string
  sessionId: string
  origin: string
  model: string
  providerId: string
  startedAt: string
}

/** 循环内采集点（只在开启 trace 时由 host 注入；未注入时全部为空操作）。 */
export type AgentLoopTraceEvent =
  | ({ type: 'context' } & AgentTraceContext)
  | {
      type: 'compaction'
      scope: 'in-round' | 'overflow'
      round: number
      beforeTokens: number
      afterTokens: number
    }
  | { type: 'retry'; round: number; kind: 'stream' | 'overflow'; reason: string }
  | {
      type: 'round-end'
      round: number
      finishReason: FinishReason
      durationMs: number
      usage?: TokenUsage
      error?: { code: string; message: string }
    }

export type AgentTraceSink = (record: AgentTraceRecord) => void
