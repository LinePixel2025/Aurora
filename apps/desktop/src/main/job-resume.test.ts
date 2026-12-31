import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EffectLogReadResult, EffectLogPort, JobStore } from '@aurora/agent-core'
import type { AgentJob, Logger } from '@aurora/shared'
import {
  configureJobResume,
  jobResumeDeps,
  registerCenterResumeHandler,
  resetJobResumeState,
  resumePausedJob,
  resumeRegisteredJob,
  type ResumeAgentPort,
  unregisterCenterResumeHandler,
} from './job-resume.js'

function makeJob(overrides: Partial<AgentJob> = {}): AgentJob {
  const now = new Date().toISOString()
  return {
    id: 'job-1',
    sessionId: 'center-abc',
    status: 'paused',
    origin: 'center',
    text: '把课件归档',
    round: 1,
    maxRounds: 100,
    stepsDone: [],
    todos: [],
    cursor: { nextRound: 2 },
    budget: { usedTokens: 10 },
    pendingReason: 'max-rounds',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

interface Harness {
  jobs: JobStore
  agent: ResumeAgentPort & { send: ReturnType<typeof vi.fn>; isBusy: ReturnType<typeof vi.fn> }
  job: AgentJob
  effects?: EffectLogPort
  logger: Logger
}

function makeHarness(
  options: {
    job?: Partial<AgentJob>
    busy?: boolean
    sendImpl?: (request: unknown) => Promise<{ requestId: string }>
    effects?: EffectLogPort
  } = {},
): Harness {
  const job = makeJob(options.job)
  const agents: string[] = []
  const jobs: JobStore = {
    create: async (item) => item,
    get: async (id) => (id === job.id ? { ...job } : undefined),
    list: async () => [job],
    listResumable: async () => (job.status === 'paused' ? [job] : []),
    update: async (_id, patch) => ({ ...job, ...patch }) as AgentJob,
    flush: async () => {},
  }
  const send = vi.fn(async (request: { resumeJobId: string }) => {
    agents.push(request.resumeJobId)
    if (options.sendImpl !== undefined) return options.sendImpl(request)
    return { requestId: `req-new-${agents.length}` }
  })
  const agent: Harness['agent'] = {
    send,
    isBusy: vi.fn(() => options.busy === true),
  }
  const logger = {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger
  return {
    jobs,
    agent,
    job,
    ...(options.effects === undefined ? {} : { effects: options.effects }),
    logger,
  }
}

/** 构造一个只关心 `read` 的假效果日志端口（其余方法不被本服务调用） */
function makeEffects(log: Partial<EffectLogReadResult>): EffectLogPort {
  const result: EffectLogReadResult = {
    exists: true,
    records: [],
    state: { version: 1, nextSeq: 0, steps: {} } as unknown as EffectLogReadResult['state'],
    rejected: [],
    trailingPartial: false,
    recoveryAllowed: true,
    lastSeq: 0,
    lines: 1,
    ...log,
  }
  return {
    pathOf: () => 'memory.jsonl',
    read: async () => result,
    openWriter: () => {
      throw new Error('not used')
    },
    listJobIds: async () => [],
    removeSession: async () => {},
  }
}

let scratch: string

beforeEach(async () => {
  resetJobResumeState()
  configureJobResume(undefined)
  scratch = await mkdtemp(join(tmpdir(), 'aurora-job-resume-'))
})

afterEach(async () => {
  configureJobResume(undefined)
  resetJobResumeState()
  await rm(scratch, { recursive: true, force: true })
})

describe('job-resume · 共用原子续跑服务（阶段 03 T03.6）', () => {
  it('本地与远端同时点击同一暂停任务：只启动一次 agent.send，只产生一个新的 requestId', async () => {
    const harness = makeHarness()
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    // 两次调用在同一 tick 内发起：第一个在首个 await 之前同步占位，第二个立即 E_BUSY
    const [local, center] = await Promise.all([
      resumePausedJob(deps, {
        sessionId: 'center-abc',
        jobId: 'job-1',
        source: 'local',
      }),
      resumePausedJob(deps, {
        sessionId: 'center-abc',
        jobId: 'job-1',
        source: 'center',
        requestId: 'web-req-1',
      }),
    ])
    const results = [local, center]
    const okResults = results.filter((item) => item.ok)
    const rejected = results.filter((item) => !item.ok)
    expect(harness.agent.send).toHaveBeenCalledTimes(1)
    expect(okResults).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.ok === false ? rejected[0].code : '').toBe('E_BUSY')
    expect(okResults[0]?.ok === true ? okResults[0].value.requestId : '').toBe('req-new-1')
    // 原 job 的 origin / text 不变，续跑由 agent.send({ resumeJobId }) 完成（不重复落盘用户消息）
    expect(harness.agent.send).toHaveBeenCalledWith({
      sessionId: 'center-abc',
      text: '把课件归档',
      origin: expect.stringMatching(/^(chat|center)$/),
      resumeJobId: 'job-1',
    })
  })

  it('同一远端 requestId 的重发返回原回执（replayed: true），不创建第二次执行', async () => {
    const harness = makeHarness()
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const first = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-2',
    })
    expect(first).toMatchObject({ ok: true })
    expect(harness.agent.send).toHaveBeenCalledTimes(1)

    const replay = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-2',
    })
    expect(replay.ok).toBe(true)
    if (replay.ok && first.ok) {
      expect(replay.value.requestId).toBe(first.value.requestId)
      expect(replay.value.replayed).toBe(true)
    }
    expect(harness.agent.send).toHaveBeenCalledTimes(1)
  })

  it('新的远端 requestId 不复用旧回执（按请求关联，不跨请求混用）', async () => {
    const harness = makeHarness()
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const first = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-a',
    })
    const second = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-b',
    })
    expect(harness.agent.send).toHaveBeenCalledTimes(2)
    if (first.ok && second.ok) {
      expect(second.value.replayed).toBeUndefined()
      expect(second.value.requestId).not.toBe(first.value.requestId)
    }
  })

  it('待核对（needs-reconcile）任务不可远程续跑：拒绝并提示回桌面，不启动', async () => {
    const harness = makeHarness({ job: { pendingReason: 'needs-reconcile' } })
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const remote = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-3',
    })
    expect(remote.ok).toBe(false)
    if (!remote.ok) {
      expect(remote.code).toBe('E_JOB_STATE')
      expect(remote.message).toContain('桌面')
    }
    expect(harness.agent.send).not.toHaveBeenCalled()
  })

  it('待核对任务本地 IPC 仍由内核拦截（本服务放行给 agent.send，内核对同一任务 E_JOB_STATE）', async () => {
    const harness = makeHarness({ job: { pendingReason: 'needs-reconcile' } })
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const local = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'local',
    })
    expect(local.ok).toBe(true)
    expect(harness.agent.send).toHaveBeenCalledTimes(1)
  })

  it('副作用日志有已开始 / 待核对步骤：远程拒绝且不启动', async () => {
    const effects = makeEffects({
      state: {
        version: 1,
        nextSeq: 1,
        steps: {
          'center-abc\u0000job-1\u0000instr-1\u00000\u0000call-1': {
            ref: {
              sessionId: 'center-abc',
              jobId: 'job-1',
              instructionVersion: 'instr-1',
              round: 0,
              callId: 'call-1',
            },
            status: 'started',
          },
        },
      } as unknown as EffectLogReadResult['state'],
    })
    const harness = makeHarness({ effects })
    const deps = { agent: harness.agent, jobs: harness.jobs, effects, logger: harness.logger }
    const remote = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-4',
    })
    expect(remote.ok).toBe(false)
    if (!remote.ok) {
      expect(remote.code).toBe('E_JOB_STATE')
      expect(remote.message).toContain('核对')
    }
    expect(harness.agent.send).not.toHaveBeenCalled()
  })

  it('rejects remote resume when the configured ledger has no record', async () => {
    const harness = makeHarness({ effects: makeEffects({ exists: false }) })
    const result = await resumePausedJob(harness, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'missing-log',
    })
    expect(result).toMatchObject({ ok: false, code: 'E_JOB_STATE' })
    expect(harness.agent.send).not.toHaveBeenCalled()
  })

  it('副作用日志损坏：远程拒绝（不能确认上次操作是否生效）', async () => {
    const effects = makeEffects({
      recoveryAllowed: false,
      corruption: { kind: 'mid-file', line: 3, message: '非法 JSON 行' },
    })
    const harness = makeHarness({ effects })
    const deps = { agent: harness.agent, jobs: harness.jobs, effects, logger: harness.logger }
    const remote = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-5',
    })
    expect(remote.ok).toBe(false)
    if (!remote.ok) expect(remote.code).toBe('E_JOB_STATE')
    expect(harness.agent.send).not.toHaveBeenCalled()
  })

  it('跨设备 / 跨会话 jobId：job.sessionId 与请求 sessionId 不符一律拒绝', async () => {
    const harness = makeHarness()
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const wrong = await resumePausedJob(deps, {
      sessionId: 'center-other',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-6',
    })
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) expect(wrong.code).toBe('E_INVALID_ARGUMENT')
    const missing = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-missing',
      source: 'center',
      requestId: 'web-req-7',
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe('E_NOT_FOUND')
    expect(harness.agent.send).not.toHaveBeenCalled()
  })

  it('非 paused 状态（running / done / aborted）：E_JOB_STATE，不启动', async () => {
    for (const status of ['running', 'done', 'aborted', 'error'] as const) {
      const harness = makeHarness({ job: { status } })
      const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
      const result = await resumePausedJob(deps, {
        sessionId: 'center-abc',
        jobId: 'job-1',
        source: 'center',
        requestId: `web-req-${status}`,
      })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.code).toBe('E_JOB_STATE')
      expect(harness.agent.send).not.toHaveBeenCalled()
    }
  })

  it('会话正在运行（agent.isBusy）：E_BUSY，不启动', async () => {
    const harness = makeHarness({ busy: true })
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const result = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-8',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('E_BUSY')
    expect(harness.agent.send).not.toHaveBeenCalled()
  })

  it('远端只接受 center- 前缀会话（本地会话即便拿到 jobId 也不可远程续跑）', async () => {
    const harness = makeHarness({ job: { sessionId: 'quick', origin: 'chat' } })
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const result = await resumePausedJob(deps, {
      sessionId: 'quick',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-9',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('E_INVALID_ARGUMENT')
    expect(harness.agent.send).not.toHaveBeenCalled()
  })

  it('agent.send 抛错：回 E_UNKNOWN 且释放占用（可重试成功）', async () => {
    const harness = makeHarness()
    harness.agent.send.mockImplementationOnce(async () => {
      throw new Error('模型网关不可用')
    })
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const failed = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-10',
    })
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.code).toBe('E_UNKNOWN')
    // 失败回执不缓存：同 requestId 重试会真正再次尝试（仅一次），成功后缓存
    const retry = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-10',
    })
    expect(retry.ok).toBe(true)
    expect(harness.agent.send).toHaveBeenCalledTimes(2)
  })

  it('agent.send 返回空 requestId：按失败处理（不把无效 id 当新回执返回）', async () => {
    const harness = makeHarness({ sendImpl: async () => ({ requestId: '' }) })
    const deps = { agent: harness.agent, jobs: harness.jobs, logger: harness.logger }
    const result = await resumePausedJob(deps, {
      sessionId: 'center-abc',
      jobId: 'job-1',
      source: 'center',
      requestId: 'web-req-11',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('E_UNKNOWN')
  })

  it('未注入 jobs：E_INVALID_STATE（不静默成功）', async () => {
    const harness = makeHarness()
    const result = await resumePausedJob(
      { agent: harness.agent, logger: harness.logger },
      { sessionId: 'center-abc', jobId: 'job-1', source: 'center', requestId: 'web-req-12' },
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('E_INVALID_STATE')
  })

  it('登记 / 注销共用服务：resumeRegisteredJob 未登记回 E_INVALID_STATE，登记后走远端路径', async () => {
    const harness = makeHarness()
    const unregistered = await resumeRegisteredJob({
      requestId: 'web-req-13',
      sessionId: 'center-abc',
      jobId: 'job-1',
    })
    expect(unregistered.ok).toBe(false)
    if (!unregistered.ok) expect(unregistered.code).toBe('E_INVALID_STATE')
    expect(jobResumeDeps()).toBeUndefined()

    configureJobResume({ agent: harness.agent, jobs: harness.jobs, logger: harness.logger })
    expect(jobResumeDeps()).toBeDefined()
    const first = await resumeRegisteredJob({
      requestId: 'web-req-13',
      sessionId: 'center-abc',
      jobId: 'job-1',
    })
    const replay = await resumeRegisteredJob({
      requestId: 'web-req-13',
      sessionId: 'center-abc',
      jobId: 'job-1',
    })
    expect(first.ok).toBe(true)
    expect(replay).toMatchObject({ ok: true, value: { replayed: true } })
    expect(harness.agent.send).toHaveBeenCalledTimes(1)
  })

  it('会话桥登记的远端续跑入口：只注销自己那一个（新桥不会被旧桥 dispose 清掉）', async () => {
    const first = async () => ({ ok: true })
    const second = async () => ({ ok: false, error: 'E_UNKNOWN' })
    registerCenterResumeHandler(first)
    registerCenterResumeHandler(second)
    unregisterCenterResumeHandler(first)
    const { centerResumeHandlerOf } = await import('./job-resume.js')
    expect(centerResumeHandlerOf()).toBe(second)
    unregisterCenterResumeHandler(second)
    expect(centerResumeHandlerOf()).toBeUndefined()
  })

  it('同一任务的占用表按 (sessionId, jobId) 隔离：不同任务可各自启动', async () => {
    const jobs = makeHarness()
    const otherJob = makeJob({ id: 'job-2', sessionId: 'center-xyz' })
    const store: JobStore = {
      ...jobs.jobs,
      get: async (id) => (id === 'job-1' ? { ...jobs.job } : id === 'job-2' ? otherJob : undefined),
    }
    const deps = { agent: jobs.agent, jobs: store, logger: jobs.logger }
    const [a, b] = await Promise.all([
      resumePausedJob(deps, {
        sessionId: 'center-abc',
        jobId: 'job-1',
        source: 'center',
        requestId: 'r-a',
      }),
      resumePausedJob(deps, {
        sessionId: 'center-xyz',
        jobId: 'job-2',
        source: 'center',
        requestId: 'r-b',
      }),
    ])
    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    expect(jobs.agent.send).toHaveBeenCalledTimes(2)
  })
})
