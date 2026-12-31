/**
 * 任务续跑共用服务（docs/06 §4.1.1 / docs/12 §6.6，阶段 03 T03.6）。
 *
 * 桌面 `chat:resumeJob` IPC 与受限的 Center `session.resumeJob` 命令都走这里：
 * - 先重查任务归属（`job.sessionId === sessionId`）、`paused` 状态、会话空闲与未决操作；
 * - 由同一个进程内原子占用表保护本地、远端与重发请求，同一任务同一时刻只有一次启动；
 * - 远端只接受已授权的 `center-` 会话里**非待核对**的暂停任务（待核对请回桌面处理）；
 * - 同一远端 `requestId` 的成功回执按请求关联缓存，重发返回原 `agentRequestId`（`replayed: true`），
 *   不会创建第二次执行。
 *
 * 续跑本身不另跑循环：仍交给与「发送」同一条 `agent.send({ resumeJobId })` 通路，
 * 因此 `E_BUSY` / `E_NO_MODEL` / 事件顺序与本地输入完全一致；原 job 的 `origin` 不被改写。
 */
import type { EffectLogPort, JobStore } from '@aurora/agent-core'
import { CENTER_SESSION_PREFIX, err, ok, type Logger, type Result } from '@aurora/shared'

/** agent.send 的最小依赖面（DesktopAgentHost / KernelAgentHost 结构性满足）。 */
export interface ResumeAgentPort {
  send(request: {
    sessionId: string
    text: string
    origin: 'chat' | 'center'
    resumeJobId: string
  }): Promise<{ requestId: string }>
  /** 该会话是否已有请求在跑（缺省不检查，仍由 claim 与内核 E_BUSY 兜底） */
  isBusy?(sessionId: string): boolean
}

export interface JobResumeDeps {
  agent: ResumeAgentPort
  jobs?: JobStore
  effects?: EffectLogPort
  logger?: Logger
}

export interface ResumeJobRequest {
  sessionId: string
  jobId: string
  /** local = 桌面 IPC；center = Center 远程命令 */
  source: 'local' | 'center'
  /** 远端命令的关联键（重发去重 / 回执关联）；本地 IPC 为空 */
  requestId?: string
}

export interface ResumeJobReceipt {
  /** 本次续跑在 AgentHost 生成的新 requestId（有效、唯一） */
  requestId: string
  sessionId: string
  jobId: string
  /** 仅重发命中成功回执缓存时为 true（requestId 仍是首次启动的那个） */
  replayed?: true
}

/**
 * 主进程装配好的共用服务依赖（`registerIpc` 里登记）。
 *
 * 为什么走登记而不是让 `index.ts` 给 SessionBridge 多传一份 jobs / effects：
 * `registerIpc(deps)` 已经拿齐 agent / jobs / effects，和桌面 `chat:resumeJob` 是
 * **同一份 deps**；Center 侧会话桥在调用时现取，保证本地与远端共用同一个原子占用表。
 */
let sharedDeps: JobResumeDeps | undefined

/** 登记 / 撤销主进程共用续跑服务依赖（由 `registerIpc` 的装配 / 清理调用）。 */
export function configureJobResume(deps: JobResumeDeps | undefined): void {
  sharedDeps = deps
}

/** 当前登记的共用服务依赖（未登记 = undefined；应用尚未装配 IPC 时的窄窗口）。 */
export function jobResumeDeps(): JobResumeDeps | undefined {
  return sharedDeps
}

/** Center 会话桥的远端续跑入口（connector 在装配层未显式接线时回落到它）。 */
export type CenterResumeHandler = (message: {
  requestId: string
  sessionId: string
  jobId: string
}) => Promise<{ ok: boolean; data?: unknown; error?: string }>

let centerResumeHandler: CenterResumeHandler | undefined

/**
 * 会话桥创建时登记自己的 `handleResumeJob`：connector 在 `sessionHandler.handleResumeJob`
 * 未注入（装配层只接线了 input/abort，未动 index.ts 的旧装配）时仍经会话桥校验
 * `center-` 前缀再调共用服务，而不是绕开桥直连。
 */
export function registerCenterResumeHandler(handler: CenterResumeHandler | undefined): void {
  centerResumeHandler = handler
}

/** 仅注销自己登记的那一个（同一进程里新建的桥会覆盖旧的；旧桥 dispose 不能清掉新桥） */
export function unregisterCenterResumeHandler(handler: CenterResumeHandler): void {
  if (centerResumeHandler === handler) centerResumeHandler = undefined
}

export function centerResumeHandlerOf(): CenterResumeHandler | undefined {
  return centerResumeHandler
}

/** 进程内原子占用表：键 = sessionId + jobId（本地 IPC 与远端共享同一张表） */
const activeResumes = new Set<string>()

/** 成功回执缓存（仅远端 requestId 关联；有界 + TTL） */
const RESUME_RECEIPT_TTL_MS = 10 * 60_000
const RESUME_RECEIPT_LIMIT = 200
const resumeReceipts = new Map<string, { receipt: ResumeJobReceipt; expiresAt: number }>()

function receiptKey(requestId: string, sessionId: string, jobId: string): string {
  return `${requestId}\u0000${sessionId}\u0000${jobId}`
}

function readCachedReceipt(
  requestId: string,
  sessionId: string,
  jobId: string,
): ResumeJobReceipt | undefined {
  const key = receiptKey(requestId, sessionId, jobId)
  const cached = resumeReceipts.get(key)
  if (cached === undefined) return undefined
  if (cached.expiresAt <= Date.now()) {
    resumeReceipts.delete(key)
    return undefined
  }
  return cached.receipt
}

function cacheReceipt(requestId: string, receipt: ResumeJobReceipt): void {
  const now = Date.now()
  for (const [key, entry] of resumeReceipts) {
    if (entry.expiresAt <= now) resumeReceipts.delete(key)
  }
  while (resumeReceipts.size >= RESUME_RECEIPT_LIMIT) {
    const oldest = resumeReceipts.keys().next()
    if (oldest.done === true) break
    resumeReceipts.delete(oldest.value)
  }
  resumeReceipts.set(receiptKey(requestId, receipt.sessionId, receipt.jobId), {
    receipt,
    expiresAt: now + RESUME_RECEIPT_TTL_MS,
  })
}

/** 测试用：清空回执缓存（不触碰占用表）。 */
export function resetJobResumeState(): void {
  resumeReceipts.clear()
}

/**
 * 经登记好的共用服务执行一次远端续跑（SessionBridge 的默认入口）。
 * 未登记时回 `E_INVALID_STATE`（不静默成功，也不落到另一条普通发送链）。
 */
export function resumeRegisteredJob(
  request: Omit<ResumeJobRequest, 'source' | 'requestId'> & { requestId: string },
): Promise<Result<ResumeJobReceipt>> {
  const deps = sharedDeps
  if (deps === undefined) {
    return Promise.resolve(err('E_INVALID_STATE', '任务续跑服务尚未装配'))
  }
  return resumePausedJob(deps, { ...request, source: 'center' })
}

/**
 * 检查该任务是否存在「未决操作」（副作用日志里有 started / needs-reconcile 步骤或日志损坏）。
 * 返回拒绝文案，或 undefined 表示可以远程续跑。只有远端路径需要调用：本地路径由
 * AgentHost 的 `resumeBlockedByReconcile` 按既有口径处理（`needs-reconcile` 时也会拒绝）。
 */
async function blockedByEffects(
  effects: EffectLogPort,
  sessionId: string,
  jobId: string,
): Promise<string | undefined> {
  let log: Awaited<ReturnType<EffectLogPort['read']>>
  try {
    log = await effects.read({ sessionId, jobId })
  } catch {
    return '无法读取上次操作记录，请回桌面核对后再继续'
  }
  if (!log.exists) return '缺少操作记录，无法远程续跑，请回到桌面核对'
  if (!log.recoveryAllowed || log.corruption !== undefined) {
    return '上次操作记录损坏，无法确认是否已生效；请回桌面核对后再继续'
  }
  const blocking = Object.values(log.state.steps).filter(
    (step) =>
      step.ref.jobId === jobId && (step.status === 'started' || step.status === 'needs-reconcile'),
  )
  if (blocking.length > 0) {
    return '上次操作尚未核对（可能已执行但结果未确认）；请回桌面核对后再继续'
  }
  return undefined
}

/**
 * 续跑一条 `paused` 的 job（本地 IPC 与 Center 远端共用）。
 *
 * 原子占用发生在所有 `await` 之前（同步 Set），因此同时到达的本地 / 远端 / 重发请求
 * 只有一个能进入启动步骤；其余立即回 `E_BUSY`，不会产生第二次 `agent.send`。
 */
export async function resumePausedJob(
  deps: JobResumeDeps,
  request: ResumeJobRequest,
): Promise<Result<ResumeJobReceipt>> {
  const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
  const jobId = typeof request.jobId === 'string' ? request.jobId : ''
  if (sessionId.trim() === '' || jobId.trim() === '') {
    return err('E_INVALID_ARGUMENT', '续跑请求缺少会话或任务编号')
  }
  const source = request.source
  if (source === 'center' && !sessionId.startsWith(CENTER_SESSION_PREFIX)) {
    return err('E_INVALID_ARGUMENT', '远程续跑只支持 Center 会话')
  }
  const requestId = typeof request.requestId === 'string' ? request.requestId : ''
  if (source === 'center' && requestId !== '') {
    const cached = readCachedReceipt(requestId, sessionId, jobId)
    if (cached !== undefined) return ok({ ...cached, replayed: true })
  }
  const jobs = deps.jobs
  if (jobs === undefined) return err('E_INVALID_STATE', '任务存储尚未装配')

  const key = `${sessionId}\u0000${jobId}`
  if (activeResumes.has(key)) {
    return err('E_BUSY', '该任务正在续跑，请稍候')
  }
  // 同步占用（本函数在第一个 await 之前就已置位）：并发请求只能有一个走到 agent.send
  activeResumes.add(key)
  try {
    if (deps.agent.isBusy?.(sessionId) === true) {
      return err('E_BUSY', '该会话正在运行，请等待当前请求结束')
    }
    const job = await jobs.get(jobId)
    if (job === undefined) return err('E_NOT_FOUND', `未找到任务：${jobId}`)
    if (job.sessionId !== sessionId) {
      return err('E_INVALID_ARGUMENT', '该任务不属于这个会话')
    }
    if (job.status !== 'paused') {
      return err('E_JOB_STATE', `任务当前状态是 ${job.status}，只有「已暂停」的任务可以继续`)
    }
    if (source === 'center') {
      // 待核对任务不可远程续跑：结果未知，必须回到桌面核对（docs/06 §4.1.1）
      if (job.pendingReason === 'needs-reconcile') {
        return err('E_JOB_STATE', '该任务需要先在桌面核对上次操作，请回桌面继续')
      }
      if (deps.effects !== undefined) {
        const blocked = await blockedByEffects(deps.effects, sessionId, jobId)
        if (blocked !== undefined) return err('E_JOB_STATE', blocked)
      }
    }
    try {
      const result = await deps.agent.send({
        sessionId,
        text: job.text,
        origin: source === 'center' ? 'center' : 'chat',
        resumeJobId: jobId,
      })
      if (typeof result.requestId !== 'string' || result.requestId.trim() === '') {
        return err('E_UNKNOWN', '续跑未返回有效的请求编号')
      }
      const receipt: ResumeJobReceipt = { requestId: result.requestId, sessionId, jobId }
      if (source === 'center' && requestId !== '') cacheReceipt(requestId, receipt)
      return ok(receipt)
    } catch (error) {
      deps.logger?.warn('续跑任务失败', {
        sessionId,
        jobId,
        error: error instanceof Error ? error.message : String(error),
      })
      return err('E_UNKNOWN', error instanceof Error ? error.message : String(error))
    }
  } finally {
    activeResumes.delete(key)
  }
}
