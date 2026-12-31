/**
 * 步骤记录器（docs/06 §4.1.1，阶段 03 T03.3）：把循环里的一次工具调用落成副作用日志。
 *
 * 面向 `AgentHost`：一次请求一个记录器，绑定 `(sessionId, jobId)` 与当前用户指令版本；
 * 每个可变更工具调用取一个 `EffectStepHandle`，按「意图 → 快照绑定 → 开始 → 结果」
 * 逐条等待追加日志持久确认。记录器只写元数据 / 摘要，不写命令原文、文件正文或首尾内容。
 */
import { createNoopLogger, type Logger } from '@aurora/shared'
import type { EffectLogWriter } from './effect-log.js'
import type { EffectSemantics } from './effects.js'

export interface EffectBeginInput {
  tool: string
  round: number
  callId: string
  toolCallId?: string
  semantics: Extract<EffectSemantics, 'verifiable-write' | 'opaque'>
  policyGeneration?: number
  targetDigest?: string
  expectedDigest?: string
}

export interface EffectStartSnapshot {
  snapshotId: string
  snapshotExists?: boolean
  snapshotBytes?: number
  snapshotDigest?: string
  postDigest?: string
}

export interface EffectResultMeta {
  summaryDigest?: string
  targetDigest?: string
  errorKind?: string
}

export interface EffectStepHandle {
  /** 是否已持久确认「开始」。 */
  readonly started: boolean
  /** 是否已持久确认「结果」。 */
  readonly finished: boolean
  /** 记录开始（可选同时绑定写前快照）。落盘失败会抛出，调用方不得继续执行可变更操作。 */
  start(snapshot?: EffectStartSnapshot): Promise<void>
  /** 记录结果；落盘失败会抛出（调用方按待核对处理）。 */
  finish(ok: boolean, meta?: EffectResultMeta): Promise<void>
  /** 结果未知：记 reconcile(unknown)，把步骤停在待核对。 */
  markUnknown(): Promise<void>
}

export interface EffectRecorder {
  beginStep(input: EffectBeginInput): Promise<EffectStepHandle>
  /** 账本写失败的可观测通知（不改变执行语义；宿主可据此记 trace / 日志）。 */
  onEffectFailure?(info: {
    tool: string
    round: number
    callId: string
    reason: 'intent-write-failed' | 'result-write-failed'
  }): void
}

export interface EffectLedgerRecorderOptions {
  sessionId: string
  jobId: string
  writer: EffectLogWriter
  /** 当前用户指令版本（运行中插话会递增）；每个步骤在开始时取一次快照。 */
  instructionVersion: () => string
  logger?: Logger
  now?: () => Date
}

export class EffectLedgerRecorder implements EffectRecorder {
  private readonly logger: Logger
  private readonly now: () => Date

  constructor(private readonly options: EffectLedgerRecorderOptions) {
    this.logger = options.logger ?? createNoopLogger()
    this.now = options.now ?? ((): Date => new Date())
  }

  async beginStep(input: EffectBeginInput): Promise<EffectStepHandle> {
    const ref = {
      sessionId: this.options.sessionId,
      jobId: this.options.jobId,
      instructionVersion: this.options.instructionVersion(),
      round: input.round,
      callId: input.callId,
      attempt: 1,
    }
    const at = this.now().toISOString()
    // 意图必须先持久确认；这里失败直接抛给调用方（其必须放弃执行）
    await this.options.writer.append({
      type: 'intent',
      ...ref,
      at,
      semantics: input.semantics,
      tool: input.tool,
      ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
      ...(input.policyGeneration === undefined ? {} : { policyGeneration: input.policyGeneration }),
      ...(input.targetDigest === undefined ? {} : { targetDigest: input.targetDigest }),
      ...(input.expectedDigest === undefined ? {} : { expectedDigest: input.expectedDigest }),
    })
    return new LoggedEffectStepHandle(this.options.writer, ref, this.now, this.logger)
  }
}

class LoggedEffectStepHandle implements EffectStepHandle {
  private snapshotBound = false
  private startedFlag = false
  private finishedFlag = false

  constructor(
    private readonly writer: EffectLogWriter,
    private readonly ref: {
      sessionId: string
      jobId: string
      instructionVersion: string
      round: number
      callId: string
      attempt: number
    },
    private readonly now: () => Date,
    private readonly logger: Logger,
  ) {}

  get started(): boolean {
    return this.startedFlag
  }

  get finished(): boolean {
    return this.finishedFlag
  }

  async start(snapshot?: EffectStartSnapshot): Promise<void> {
    if (this.startedFlag) {
      throw new Error('同一逻辑步骤不能重复开始')
    }
    const at = this.now().toISOString()
    if (snapshot !== undefined && snapshot.snapshotId !== '' && !this.snapshotBound) {
      await this.writer.append({
        type: 'snapshot',
        ...this.ref,
        at,
        snapshotId: snapshot.snapshotId,
        ...(snapshot.postDigest ? { postDigest: snapshot.postDigest } : {}),
        ...(snapshot.snapshotExists === undefined
          ? {}
          : { snapshotExists: snapshot.snapshotExists }),
        ...(snapshot.snapshotBytes === undefined ? {} : { snapshotBytes: snapshot.snapshotBytes }),
        ...(snapshot.snapshotDigest === undefined
          ? {}
          : { snapshotDigest: snapshot.snapshotDigest }),
      })
      this.snapshotBound = true
    }
    await this.writer.append({
      type: 'start',
      ...this.ref,
      at: this.now().toISOString(),
    })
    this.startedFlag = true
  }

  async finish(ok: boolean, meta: EffectResultMeta = {}): Promise<void> {
    if (!this.startedFlag) {
      this.logger.warn('未开始的步骤不能直接记结果，已忽略结果记录', {
        callId: this.ref.callId,
      })
      return
    }
    await this.writer.append({
      type: 'result',
      ...this.ref,
      at: this.now().toISOString(),
      ok,
      ...(meta.summaryDigest === undefined ? {} : { summaryDigest: meta.summaryDigest }),
      ...(meta.targetDigest === undefined ? {} : { targetDigest: meta.targetDigest }),
      ...(meta.errorKind === undefined ? {} : { errorKind: meta.errorKind }),
    })
    this.finishedFlag = true
  }

  async markUnknown(): Promise<void> {
    if (this.finishedFlag) return
    await this.writer.append({
      type: 'reconcile',
      ...this.ref,
      at: this.now().toISOString(),
      outcome: 'unknown',
    })
  }
}
